"""英汉互译端点：MiMo 流式英中/中英翻译与 PDF/Word 文档翻译。"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from loguru import logger
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sse_starlette.sse import EventSourceResponse

from app.api import deps
from app.core.auth import require_tool_permission
from app.models.user import User
from app.services.audit import log_action
from app.services.en_zh_translate import (
    MAX_INPUT_CHARS,
    TranslationValidationError,
    build_translation_request,
    resolve_direction,
)
from app.services.en_zh_translate_document import (
    ALLOWED_DOCUMENT_SUFFIXES,
    DOCX_MEDIA_TYPE,
    DocumentImportError,
    DocumentJobBusyError,
    DocumentJobNotFoundError,
    DocumentJobNotReadyError,
    create_document_job,
    document_file_path,
    document_preview_path,
    get_document_job,
)
from app.services.en_zh_translate_llm import en_zh_mimo_gateway
from app.services.llm import LlmError, LlmResult
from app.services.upload.store import (
    UploadNotCompleteError,
    UploadNotFoundError,
    UploadOwnershipError,
    UploadStore,
)

router = APIRouter()
store = UploadStore()


class EnZhTranslateRequest(BaseModel):
    text: str = ""
    direction: Literal["auto", "en-zh", "zh-en"] = "auto"


class DocumentTranslateRequest(BaseModel):
    upload_id: str
    direction: Literal["auto", "en-zh", "zh-en"] = "auto"


def _audit_translate(
    request: Request,
    user: User,
    *,
    direction: str,
    chars: int,
    ok: bool,
    elapsed_ms: int,
    result: LlmResult | None = None,
    error: LlmError | None = None,
) -> None:
    """流式翻译结束后用独立短会话写审计，不记录原文内容。"""
    from app.db.session import SessionLocal

    detail: dict[str, object] = {
        "ok": ok,
        "direction": direction,
        "chars": chars,
        "elapsed_ms": elapsed_ms,
    }
    if result is not None:
        detail.update(
            {
                "model": result.model,
                "provider": result.provider,
                "cached": result.cached,
            }
        )
    if error is not None:
        detail.update({"code": error.code, "reason": error.message})

    db = SessionLocal()
    try:
        log_action(
            db,
            request=request,
            user=user,
            action="tool.en_zh_translate.translate",
            target_type="tool",
            target_id="en-zh-translate",
            detail=detail,
        )
    finally:
        db.close()


@router.post("/stream")
async def stream_en_zh_translate(
    req: EnZhTranslateRequest,
    request: Request,
    current_user: User = Depends(require_tool_permission("en-zh-translate")),
) -> EventSourceResponse:
    """流式英汉互译：SSE 返回 delta / done / error 事件。"""
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="请输入要翻译的文本")
    if len(text) > MAX_INPUT_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"单次最多翻译 {MAX_INPUT_CHARS} 个字符，请分段后重试",
        )

    try:
        direction = resolve_direction(text, req.direction)
    except TranslationValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    llm_request = build_translation_request(text, direction)

    async def events() -> AsyncIterator[dict[str, str]]:
        started = time.monotonic()
        try:
            async for chunk in en_zh_mimo_gateway.stream(llm_request):
                if chunk.delta:
                    yield {
                        "event": "delta",
                        "data": json.dumps({"text": chunk.delta}, ensure_ascii=False),
                    }
                if not chunk.is_final or chunk.result is None:
                    continue
                result = chunk.result
                elapsed_ms = int((time.monotonic() - started) * 1000)
                _audit_translate(
                    request,
                    current_user,
                    direction=direction,
                    chars=len(text),
                    ok=True,
                    elapsed_ms=elapsed_ms,
                    result=result,
                )
                yield {
                    "event": "done",
                    "data": json.dumps(
                        {
                            "direction": direction,
                            "model": result.model,
                            "provider": result.provider,
                            "cached": result.cached,
                            "elapsedMs": elapsed_ms,
                        },
                        ensure_ascii=False,
                    ),
                }
        except asyncio.CancelledError:
            raise
        except LlmError as exc:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            _audit_translate(
                request,
                current_user,
                direction=direction,
                chars=len(text),
                ok=False,
                elapsed_ms=elapsed_ms,
                error=exc,
            )
            yield {
                "event": "error",
                "data": json.dumps(
                    {
                        "code": exc.code,
                        "message": exc.message,
                        "retryable": exc.retryable,
                    },
                    ensure_ascii=False,
                ),
            }
        except Exception as exc:  # noqa: BLE001 - SSE 已开始，错误必须通过事件返回
            logger.exception(f"en-zh translate stream failed: {exc}")
            yield {
                "event": "error",
                "data": json.dumps(
                    {
                        "code": "translate_failed",
                        "message": "翻译服务异常，请稍后重试",
                        "retryable": True,
                    },
                    ensure_ascii=False,
                ),
            }

    return EventSourceResponse(events(), ping=10)


@router.post("/document/jobs", status_code=202)
def create_document_translate_job(
    req: DocumentTranslateRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(require_tool_permission("en-zh-translate")),
) -> dict:
    """上传文件转换为 DOCX 后后台逐段翻译。"""
    try:
        info = store.get_owned_info(req.upload_id, current_user.id)
    except UploadOwnershipError as exc:
        raise HTTPException(status_code=403, detail="无权访问此上传") from exc
    except UploadNotFoundError as exc:
        raise HTTPException(status_code=404, detail="上传不存在") from exc
    if not info.get("completed"):
        raise HTTPException(status_code=400, detail="上传尚未完成")

    filename = info.get("filename") or f"upload{req.upload_id[:8]}"
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_DOCUMENT_SUFFIXES:
        raise HTTPException(status_code=400, detail="仅支持导入 PDF、DOC、DOCX 文件")
    try:
        source_path = store.get_owned_file_path(req.upload_id, current_user.id)
    except UploadNotCompleteError as exc:
        raise HTTPException(status_code=400, detail="上传尚未完成") from exc

    try:
        job = create_document_job(
            user_id=current_user.id,
            source_path=source_path,
            source_name=filename,
            direction=req.direction,
        )
    except DocumentJobBusyError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except (DocumentImportError, TranslationValidationError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    log_action(
        db,
        request=request,
        user=current_user,
        action="tool.en_zh_translate.document",
        target_type="tool",
        target_id="en-zh-translate",
        detail={
            "ok": True,
            "source_ext": suffix,
            "direction": req.direction,
            "size": int(info.get("size") or 0),
        },
    )
    return job


@router.get("/document/jobs/{job_id}")
def read_document_translate_job(
    job_id: str,
    current_user: User = Depends(require_tool_permission("en-zh-translate")),
) -> dict:
    try:
        return get_document_job(job_id, current_user.id)
    except DocumentJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail="文档翻译任务不存在") from exc


@router.get("/document/jobs/{job_id}/download")
def download_document_translate_file(
    job_id: str,
    kind: Literal["translated", "original"] = "translated",
    current_user: User = Depends(require_tool_permission("en-zh-translate")),
) -> FileResponse:
    try:
        path, filename = document_file_path(job_id, current_user.id, kind)
    except DocumentJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail="文档翻译任务不存在") from exc
    except DocumentJobNotReadyError as exc:
        raise HTTPException(status_code=409, detail="文档尚未翻译完成") from exc
    except DocumentImportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return FileResponse(path, media_type=DOCX_MEDIA_TYPE, filename=filename)


@router.get("/document/jobs/{job_id}/preview/{kind}/{page}")
def get_document_translate_preview(
    job_id: str,
    kind: Literal["original", "translated"],
    page: int,
    current_user: User = Depends(require_tool_permission("en-zh-translate")),
) -> FileResponse:
    """返回原文或译文 Word 的逐页预览图片。"""
    try:
        path = document_preview_path(job_id, current_user.id, kind, page)
    except DocumentJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail="文档预览不存在") from exc
    except DocumentJobNotReadyError as exc:
        raise HTTPException(status_code=409, detail="文档尚未翻译完成") from exc
    except DocumentImportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return FileResponse(path, media_type="image/png")
