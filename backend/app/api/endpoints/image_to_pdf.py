"""图片转 PDF：图片逐张上传到任务目录，后端合成 A4 PDF。"""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api import deps
from app.core.auth import require_tool_permission
from app.models.user import User
from app.services.audit import log_action
from app.services.image_to_pdf import (
    MAX_TOTAL_BYTES,
    ImagePdfJobNotFoundError,
    ImagePdfJobNotReadyError,
    ImagePdfJobStateError,
    ImagePdfTooLargeError,
    add_job_file,
    create_job,
    get_job,
    job_file_path,
    start_job_run,
)
from app.services.upload.store import (
    UploadNotCompleteError,
    UploadNotFoundError,
    UploadOwnershipError,
    UploadStore,
)

router = APIRouter()
store = UploadStore()

ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".avif"}


class AddImageRequest(BaseModel):
    upload_id: str = Field(min_length=1, max_length=128)


def _resolve_owned_upload(upload_id: str, user_id: int) -> tuple[Path, str, int]:
    try:
        info = store.get_owned_info(upload_id, user_id)
    except UploadOwnershipError:
        raise HTTPException(status_code=403, detail="无权访问此上传") from None
    except UploadNotFoundError:
        raise HTTPException(status_code=404, detail="上传不存在") from None

    if not info["completed"]:
        raise HTTPException(status_code=400, detail="上传尚未完成")
    filename = info["filename"] or f"image-{upload_id[:8]}"
    if Path(filename).suffix.lower() not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的图片格式：{filename}",
        )
    try:
        path = store.get_owned_file_path(upload_id, user_id)
    except UploadNotCompleteError:
        raise HTTPException(status_code=400, detail="上传尚未完成") from None
    return path, filename, int(info["size"])


@router.post("/jobs", status_code=202)
def create_image_pdf_job(
    current_user: User = Depends(require_tool_permission("image-to-pdf")),
):
    return create_job(user_id=current_user.id)


@router.post("/jobs/{job_id}/images")
def add_image_to_pdf_job(
    job_id: str,
    req: AddImageRequest,
    current_user: User = Depends(require_tool_permission("image-to-pdf")),
):
    try:
        job = get_job(job_id, current_user.id)
    except ImagePdfJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None
    if job.get("status") != "running" or job.get("phase") != "collecting":
        raise HTTPException(status_code=409, detail="任务已开始处理，无法继续添加图片")

    path, filename, size = _resolve_owned_upload(req.upload_id, current_user.id)
    try:
        if int(job.get("total_bytes") or 0) + size > MAX_TOTAL_BYTES:
            raise ImagePdfTooLargeError(
                f"图片总大小超过 {MAX_TOTAL_BYTES // (1024 * 1024)} MB 上限"
            )
        return add_job_file(job_id, current_user.id, path, filename)
    except ImagePdfJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None
    except ImagePdfJobStateError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except ImagePdfTooLargeError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from None
    finally:
        # 任务目录已持有硬链接/副本，及时释放上传句柄，避免多图时触发句柄配额。
        try:
            store.delete_owned(req.upload_id, current_user.id)
        except (UploadOwnershipError, UploadNotFoundError):
            pass


@router.post("/jobs/{job_id}/start")
def start_image_pdf_job(
    job_id: str,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(require_tool_permission("image-to-pdf")),
):
    try:
        status = start_job_run(job_id, current_user.id)
    except ImagePdfJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None
    except ImagePdfJobStateError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    log_action(
        db,
        request=request,
        user=current_user,
        action="tool.image_to_pdf.convert",
        target_type="tool",
        target_id="image-to-pdf",
        detail={
            "images": int(status.get("total") or 0),
            "bytes": int(status.get("total_bytes") or 0),
        },
    )
    return status


@router.get("/jobs/{job_id}")
def read_image_pdf_job(
    job_id: str,
    current_user: User = Depends(require_tool_permission("image-to-pdf")),
):
    try:
        return get_job(job_id, current_user.id)
    except ImagePdfJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None


@router.get("/jobs/{job_id}/file")
def download_image_pdf_file(
    job_id: str,
    current_user: User = Depends(require_tool_permission("image-to-pdf")),
):
    try:
        status = get_job(job_id, current_user.id)
        path = job_file_path(job_id, current_user.id)
    except ImagePdfJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None
    except ImagePdfJobNotReadyError:
        raise HTTPException(status_code=409, detail="转换尚未完成") from None
    return FileResponse(
        path,
        media_type="application/pdf",
        filename=status["download_name"],
    )
