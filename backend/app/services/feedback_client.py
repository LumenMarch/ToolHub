"""HWTE 反馈服务客户端辅助。"""

from __future__ import annotations

import hashlib
import hmac
from typing import Any

import httpx

from app.core.config import settings
from app.models.user import User


class FeedbackUpstreamError(Exception):
    """反馈上游错误，携带对前端有意义的 HTTP 状态码和错误文本。"""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def feedback_install_id(user: User) -> str:
    """按用户生成稳定、不可猜测的反馈 installId。"""
    return hmac.new(
        settings.SECRET_KEY.encode("utf-8"),
        f"toolhub-feedback:{user.id}:{user.username}".encode(),
        hashlib.sha256,
    ).hexdigest()[:32]


def feedback_headers() -> dict[str, str]:
    headers: dict[str, str] = {}
    if settings.FEEDBACK_UPSTREAM_TOKEN:
        headers["X-App-Token"] = settings.FEEDBACK_UPSTREAM_TOKEN
    return headers


def upstream_error(response: httpx.Response) -> str:
    try:
        body = response.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        error = body.get("error") or body.get("detail")
        if isinstance(error, str) and error.strip():
            return error.strip()
    return f"反馈服务返回 HTTP {response.status_code}"


def fetch_feedback_mine(
    user: User,
    limit: int = 50,
    *,
    timeout: float | None = None,
) -> dict[str, Any]:
    """查询当前用户对应 installId 的远端反馈工单。"""
    url = f"{settings.FEEDBACK_UPSTREAM_URL.rstrip('/')}/mine"
    try:
        with httpx.Client(
            timeout=(
                timeout if timeout is not None else settings.FEEDBACK_TIMEOUT_SECONDS
            )
        ) as client:
            response = client.get(
                url,
                params={
                    "installId": feedback_install_id(user),
                    "limit": str(limit),
                },
                headers=feedback_headers(),
            )
    except httpx.TimeoutException as exc:
        raise FeedbackUpstreamError(504, "反馈服务响应超时，请稍后重试") from exc
    except httpx.HTTPError as exc:
        raise FeedbackUpstreamError(502, "反馈服务暂时不可用，请稍后重试") from exc

    if response.status_code >= 400:
        status_code = (
            response.status_code
            if response.status_code in {400, 401, 404, 429}
            else 502
        )
        raise FeedbackUpstreamError(status_code, upstream_error(response))

    try:
        result = response.json()
    except ValueError as exc:
        raise FeedbackUpstreamError(502, "反馈服务返回了无法解析的响应") from exc

    if not isinstance(result, dict):
        return {"ok": True, "items": []}
    return result
