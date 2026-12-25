"""反馈提交代理端点。

浏览器不能直接跨域调用远端 HWTE 反馈服务，这里由后端代为转发，
并补充当前登录用户信息与附件校验。
"""

from __future__ import annotations

import json
import uuid
from typing import Any, Literal
from urllib.parse import quote

import httpx
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
    status,
)
from loguru import logger
from pydantic import BaseModel, Field, ValidationError, field_validator
from sqlalchemy.orm import Session

from app.api import deps
from app.core.auth import get_current_user
from app.core.config import settings
from app.models.user import User
from app.services.feedback_client import (
    FeedbackUpstreamError,
    feedback_headers,
    feedback_install_id,
    fetch_feedback_mine,
    upstream_error,
)
from app.services.feedback_sync import mark_feedback_reply_seen

router = APIRouter()

MAX_ATTACHMENTS = 3
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024
ALLOWED_ATTACHMENT_TYPES = {"image/png", "image/jpeg", "image/webp"}


class FeedbackSubmitPayload(BaseModel):
    category: Literal["bug", "feature", "improvement", "question"]
    module: str = Field(default="tools", min_length=1, max_length=64)
    severity: Literal["blocker", "normal", "minor", "suggestion"] = "normal"
    title: str = Field(min_length=1, max_length=120)
    body: str = Field(min_length=1, max_length=4000)
    appVersion: str = Field(default="1.0.0", max_length=120)
    buildCommit: str | None = Field(default=None, max_length=120)
    osVersion: str | None = Field(default=None, max_length=120)
    osArch: str | None = Field(default=None, max_length=120)
    installId: str | None = Field(default=None, max_length=120)
    clientRequestId: str | None = Field(default=None, max_length=120)
    diagnostics: dict[str, Any] | None = None

    @field_validator("title", "body")
    @classmethod
    def _strip_required(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("内容不能为空")
        return stripped


class FeedbackReplyPayload(BaseModel):
    body: str = Field(min_length=1, max_length=4000)

    @field_validator("body")
    @classmethod
    def _strip_reply(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("回复内容不能为空")
        return stripped


def _validate_attachments(
    attachments: list[UploadFile],
) -> list[tuple[str, tuple[str, bytes, str]]]:
    if len(attachments) > MAX_ATTACHMENTS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"最多上传 {MAX_ATTACHMENTS} 个附件",
        )

    result: list[tuple[str, tuple[str, bytes, str]]] = []
    total_bytes = 0
    for upload in attachments:
        content_type = (upload.content_type or "").split(";", 1)[0].strip().lower()
        if content_type not in ALLOWED_ATTACHMENT_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="附件仅支持 PNG、JPEG、WebP 图片",
            )
        content = upload.file.read()
        if len(content) > MAX_ATTACHMENT_BYTES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="单个附件不能超过 10 MB",
            )
        total_bytes += len(content)
        if total_bytes > MAX_TOTAL_ATTACHMENT_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="附件总大小不能超过 25 MB",
            )
        filename = upload.filename or f"attachment-{len(result) + 1}"
        result.append(("attachments", (filename, content, content_type)))
    return result


@router.post("/submit")
def submit_feedback(
    payload: str = Form(...),
    attachments: list[UploadFile] | None = File(default=None),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """转发反馈工单到 HWTE 服务（toolhub 应用）。"""
    try:
        parsed = FeedbackSubmitPayload.model_validate(json.loads(payload))
    except (json.JSONDecodeError, ValidationError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="反馈内容格式不正确",
        ) from exc

    files = _validate_attachments(attachments or [])
    data = parsed.model_dump(exclude_none=True)
    data["username"] = current_user.username
    data["displayName"] = current_user.username
    data["installId"] = feedback_install_id(current_user)
    data.setdefault("clientRequestId", str(uuid.uuid4()))

    headers = feedback_headers()

    try:
        with httpx.Client(timeout=settings.FEEDBACK_TIMEOUT_SECONDS) as client:
            if files:
                response = client.post(
                    settings.FEEDBACK_UPSTREAM_URL,
                    data={"payload": json.dumps(data, ensure_ascii=False)},
                    files=files,
                    headers=headers,
                )
            else:
                response = client.post(
                    settings.FEEDBACK_UPSTREAM_URL,
                    json=data,
                    headers=headers,
                )
    except httpx.TimeoutException as exc:
        logger.warning("反馈提交超时: {}", settings.FEEDBACK_UPSTREAM_URL)
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="反馈服务响应超时，请稍后重试",
        ) from exc
    except httpx.HTTPError as exc:
        logger.warning("反馈提交请求失败: {}", exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="反馈服务暂时不可用，请稍后重试",
        ) from exc

    if response.status_code >= 400:
        error = upstream_error(response)
        logger.warning(
            "反馈上游返回错误 status={} error={}",
            response.status_code,
            error,
        )
        status_code = (
            response.status_code
            if response.status_code in {400, 401, 404, 413, 429}
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(status_code=status_code, detail=error)

    try:
        result = response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="反馈服务返回了无法解析的响应",
        ) from exc

    if not isinstance(result, dict):
        return {"ok": True}
    return result


@router.get("/mine")
def list_my_feedback(
    limit: int = Query(default=50, ge=1, le=100),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """查询当前用户在 HWTE toolhub 应用下的反馈进度与回复时间线。"""
    try:
        result = fetch_feedback_mine(current_user, limit=limit)
    except FeedbackUpstreamError as exc:
        logger.warning(
            "反馈进度上游返回错误 status={} error={}",
            exc.status_code,
            exc.detail,
        )
        raise HTTPException(
            status_code=exc.status_code,
            detail=exc.detail,
        ) from exc
    return result


@router.post("/{ticket_id}/replies")
def reply_to_feedback(
    ticket_id: str,
    payload: FeedbackReplyPayload,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(deps.get_db),
) -> dict[str, Any]:
    """当前用户对自己名下的反馈工单继续回复。"""
    try:
        mine = fetch_feedback_mine(current_user, limit=100)
    except FeedbackUpstreamError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=exc.detail,
        ) from exc
    items = mine.get("items")
    owned = isinstance(items, list) and any(
        isinstance(item, dict) and str(item.get("id")) == ticket_id for item in items
    )
    if not owned:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="反馈工单不存在",
        )

    url = (
        f"{settings.FEEDBACK_UPSTREAM_URL.rstrip('/')}/"
        f"{quote(ticket_id, safe='')}/replies"
    )
    headers = feedback_headers()
    try:
        with httpx.Client(timeout=settings.FEEDBACK_TIMEOUT_SECONDS) as client:
            response = client.post(
                url,
                json={
                    "body": payload.body,
                    "installId": feedback_install_id(current_user),
                    "username": current_user.username,
                    "displayName": current_user.username,
                },
                headers=headers,
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="反馈服务响应超时，请稍后重试",
        ) from exc
    except httpx.HTTPError as exc:
        logger.warning("反馈回复请求失败: {}", exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="反馈服务暂时不可用，请稍后重试",
        ) from exc

    if response.status_code >= 400:
        error = upstream_error(response)
        logger.warning(
            "反馈回复上游返回错误 status={} error={}",
            response.status_code,
            error,
        )
        status_code = (
            response.status_code
            if response.status_code in {400, 401, 403, 404, 429}
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(status_code=status_code, detail=error)

    try:
        result = response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="反馈服务返回了无法解析的响应",
        ) from exc

    reply_id = ""
    if isinstance(result, dict):
        reply = result.get("reply")
        if isinstance(reply, dict) and reply.get("id"):
            reply_id = str(reply["id"])
        if result.get("replyId"):
            reply_id = str(result["replyId"])
    if reply_id:
        mark_feedback_reply_seen(
            db,
            user_id=int(current_user.id),
            ticket_id=ticket_id,
            reply_id=reply_id,
        )
    return result if isinstance(result, dict) else {"ok": True}
