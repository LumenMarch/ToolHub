"""格式转换：Office 格式互转与 PDF 导出（LibreOffice headless）。"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api import deps
from app.core.auth import require_tool_permission
from app.models.user import User
from app.services.audit import log_action
from app.services.format_convert.formats import (
    FAMILY_LABELS,
    MAX_INPUT_BYTES,
    SOURCE_FAMILIES,
    allowed_targets,
    detect_family,
    extension_of,
)
from app.services.format_convert.jobs import (
    FormatJobNotFoundError,
    FormatJobNotReadyError,
    get_job,
    job_file_path,
    start_conversion,
)
from app.services.upload.store import (
    UploadNotCompleteError,
    UploadNotFoundError,
    UploadOwnershipError,
    UploadStore,
)

router = APIRouter()
store = UploadStore()

MEDIA_TYPES = {
    "pdf": "application/pdf",
    "png": "application/zip",
    "jpg": "application/zip",
    "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "odt": "application/vnd.oasis.opendocument.text",
    "rtf": "application/rtf",
    "txt": "text/plain; charset=utf-8",
    "html": "text/html; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "xls": "application/vnd.ms-excel",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ods": "application/vnd.oasis.opendocument.spreadsheet",
    "csv": "text/csv; charset=utf-8",
    "ppt": "application/vnd.ms-powerpoint",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "odp": "application/vnd.oasis.opendocument.presentation",
}


class ConvertJobRequest(BaseModel):
    upload_id: str = Field(min_length=1, max_length=128)
    target: str = Field(min_length=1, max_length=10)


class ConvertJobResponse(BaseModel):
    job_id: str
    status: str


@router.get("/formats")
def list_formats(
    current_user: User = Depends(require_tool_permission("format-convert")),
):
    """返回支持的源格式及每种源格式可用的目标格式。"""
    return {
        "families": FAMILY_LABELS,
        "targets": {
            ext: list(allowed_targets(f"sample.{ext}")) for ext in SOURCE_FAMILIES
        },
        "max_bytes": MAX_INPUT_BYTES,
    }


@router.post("/jobs", response_model=ConvertJobResponse)
def create_convert_job(
    request: Request,
    req: ConvertJobRequest,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(require_tool_permission("format-convert")),
):
    try:
        info = store.get_owned_info(req.upload_id, current_user.id)
    except UploadOwnershipError:
        raise HTTPException(status_code=403, detail="无权访问此上传") from None
    except UploadNotFoundError:
        raise HTTPException(status_code=404, detail="上传不存在") from None

    try:
        if not info["completed"]:
            raise UploadNotCompleteError(req.upload_id)
        source_path = store.get_owned_file_path(req.upload_id, current_user.id)
    except UploadNotCompleteError:
        raise HTTPException(status_code=400, detail="上传尚未完成") from None

    if info["size"] > MAX_INPUT_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"文件超过 {MAX_INPUT_BYTES // (1024 * 1024)} MB 上限",
        )

    filename = info["filename"]
    if detect_family(filename) is None:
        raise HTTPException(status_code=400, detail="不支持的文件格式")
    target = req.target.lower()
    if target not in allowed_targets(filename):
        raise HTTPException(status_code=400, detail="不支持的目标格式")

    job = start_conversion(
        user_id=current_user.id,
        source_path=source_path,
        source_name=filename,
        target=target,
    )
    log_action(
        db,
        request=request,
        user=current_user,
        action="tool.format_convert.convert",
        target_type="tool",
        target_id="format-convert",
        # 只记录格式，不落文件名与内容
        detail={
            "source_ext": extension_of(filename),
            "target": target,
            "size": info["size"],
        },
    )
    return {"job_id": job["job_id"], "status": job["status"]}


@router.get("/jobs/{job_id}")
def read_convert_job(
    job_id: str,
    current_user: User = Depends(require_tool_permission("format-convert")),
):
    try:
        return get_job(job_id, current_user.id)
    except FormatJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None


@router.get("/jobs/{job_id}/file")
def download_convert_file(
    job_id: str,
    current_user: User = Depends(require_tool_permission("format-convert")),
):
    try:
        status = get_job(job_id, current_user.id)
        path = job_file_path(job_id, current_user.id)
    except FormatJobNotFoundError:
        raise HTTPException(status_code=404, detail="转换任务不存在") from None
    except FormatJobNotReadyError:
        raise HTTPException(status_code=409, detail="转换尚未完成") from None
    return FileResponse(
        path,
        media_type=MEDIA_TYPES.get(status["target"], "application/octet-stream"),
        filename=status["download_name"],
    )
