"""图片转 PDF 后台任务：PyMuPDF + Pillow 合成 A4 PDF。"""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

import pymupdf
from loguru import logger
from PIL import Image, ImageOps, UnidentifiedImageError

from app.core.config import settings
from app.core.constants import MAX_UPLOAD_BYTES

JOBS_DIRNAME = "image-to-pdf-jobs"
JOB_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")
JOB_TTL_SECONDS = 2 * 60 * 60
STALE_RUNNING_SECONDS = 600

MAX_TOTAL_BYTES = MAX_UPLOAD_BYTES
MAX_IMAGE_DIMENSION = 16384
A4_PORTRAIT = (595.28, 841.89)
A4_LANDSCAPE = (841.89, 595.28)
PAGE_MARGIN = 32.0
DIRECT_IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png"}

# 单边上限与前端一致；限制解码后的总像素，避免异常图片耗尽内存。
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION


class ImagePdfJobNotFoundError(LookupError):
    """任务不存在或不属于当前用户。"""


class ImagePdfJobNotReadyError(RuntimeError):
    """任务尚未完成。"""


class ImagePdfJobStateError(RuntimeError):
    """任务当前阶段不允许该操作。"""


class ImagePdfTooLargeError(ValueError):
    """图片总大小超过上限。"""


class _InvalidImageError(ValueError):
    """单张图片无法转换时使用的可展示错误。"""


def _jobs_root() -> Path:
    return Path(settings.TASK_ARTIFACT_ROOT) / JOBS_DIRNAME


def _status_path(job_dir: Path) -> Path:
    return job_dir / "status.json"


def _write_status(job_dir: Path, status: dict[str, Any]) -> None:
    status["updated_at"] = time.time()
    temp_path = job_dir / "status.json.tmp"
    temp_path.write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
    os.replace(temp_path, _status_path(job_dir))


def _read_status(job_dir: Path) -> dict[str, Any]:
    return json.loads(_status_path(job_dir).read_text(encoding="utf-8"))


def _cleanup_expired(root: Path) -> None:
    if not root.is_dir():
        return
    cutoff = time.time() - JOB_TTL_SECONDS
    for entry in root.iterdir():
        if not entry.is_dir() or not JOB_ID_PATTERN.fullmatch(entry.name):
            continue
        try:
            status_path = _status_path(entry)
            updated_at = (
                status_path.stat().st_mtime
                if status_path.exists()
                else entry.stat().st_mtime
            )
            if updated_at < cutoff:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            continue


def _job_dir(job_id: str) -> Path:
    """从已有任务目录解析，避免把请求参数拼接进文件系统路径。"""
    if not JOB_ID_PATTERN.fullmatch(job_id):
        raise ImagePdfJobNotFoundError(job_id)
    root = _jobs_root()
    if not root.is_dir():
        raise ImagePdfJobNotFoundError(job_id)
    for entry in root.iterdir():
        if entry.name == job_id and entry.is_dir():
            return entry
    raise ImagePdfJobNotFoundError(job_id)


def _error_message(exc: BaseException) -> str:
    if isinstance(exc, _InvalidImageError):
        return str(exc)
    if isinstance(exc, UnidentifiedImageError):
        return "无法识别图片格式"
    if isinstance(exc, Image.DecompressionBombError):
        return "图片像素过大，无法转换"
    if isinstance(exc, OSError):
        return "读取图片失败"
    return "图片解析失败"


def _convert_with_pillow(source: Path, target: Path) -> tuple[int, int]:
    """把 WebP / GIF / BMP 等格式统一转成 PNG，保留透明通道。"""
    try:
        with Image.open(source) as image:
            image.seek(0)
            width, height = image.size
            if max(width, height) > MAX_IMAGE_DIMENSION:
                raise _InvalidImageError(
                    f"图片边长 {max(width, height)}px 超过上限 {MAX_IMAGE_DIMENSION}px，无法转换"
                )
            oriented = ImageOps.exif_transpose(image)
            if oriented.mode in ("RGBA", "LA") or (
                oriented.mode == "P" and "transparency" in oriented.info
            ):
                converted = oriented.convert("RGBA")
            else:
                converted = oriented.convert("RGB")
            converted.save(target, "PNG")
            return converted.size
    except _InvalidImageError:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError):
        raise
    except Exception as exc:  # Pillow 对损坏图片可能抛出多种异常
        raise _InvalidImageError("图片解析失败") from exc


def _image_size(source: Path) -> tuple[int, int]:
    try:
        with Image.open(source) as image:
            image.seek(0)
            return image.size
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError):
        raise
    except Exception as exc:
        raise _InvalidImageError("图片解析失败") from exc


def _insert_image(
    doc: pymupdf.Document,
    source: Path,
    *,
    width: int,
    height: int,
) -> None:
    portrait = height >= width
    page_w, page_h = A4_PORTRAIT if portrait else A4_LANDSCAPE
    scale = min(
        (page_w - 2 * PAGE_MARGIN) / width,
        (page_h - 2 * PAGE_MARGIN) / height,
    )
    draw_w = width * scale
    draw_h = height * scale
    x = (page_w - draw_w) / 2
    y = (page_h - draw_h) / 2
    page = doc.new_page(width=page_w, height=page_h)
    try:
        page.insert_image(
            pymupdf.Rect(x, y, x + draw_w, y + draw_h),
            filename=str(source),
            keep_proportion=False,
        )
    except Exception:
        doc.delete_page(-1)
        raise


def _append_image_page(
    doc: pymupdf.Document,
    source: Path,
    suffix: str,
    work_dir: Path,
    index: int,
) -> None:
    width, height = _image_size(source)
    max_side = max(width, height)
    if max_side > MAX_IMAGE_DIMENSION:
        raise _InvalidImageError(
            f"图片边长 {max_side}px 超过上限 {MAX_IMAGE_DIMENSION}px，无法转换"
        )

    if suffix in DIRECT_IMAGE_SUFFIXES:
        try:
            _insert_image(doc, source, width=width, height=height)
            return
        except Exception:
            # pdf 库对少量 PNG 子类型支持有限，回退而成统一 PNG 转换。
            pass

    converted_path = work_dir / f".converted-{index}.png"
    try:
        converted_width, converted_height = _convert_with_pillow(source, converted_path)
        _insert_image(
            doc,
            converted_path,
            width=converted_width,
            height=converted_height,
        )
    finally:
        converted_path.unlink(missing_ok=True)


def _run_job(job_dir: Path, files: list[tuple[str, str]]) -> None:
    status = _read_status(job_dir)
    failures: list[str] = []
    page_count = 0
    output_path = job_dir / "output.pdf"
    temp_output = job_dir / "output.pdf.tmp"

    doc = pymupdf.open()
    try:
        for index, (source_name, filename) in enumerate(files):
            status.update(
                phase="processing",
                done=index,
                current=filename,
                page_count=page_count,
                failures=failures,
            )
            _write_status(job_dir, status)
            try:
                suffix = Path(filename).suffix.lower()
                _append_image_page(
                    doc,
                    job_dir / source_name,
                    suffix,
                    job_dir,
                    index,
                )
                page_count += 1
            except Exception as exc:  # 单张失败不影响其他图片
                failures.append(f"{filename}: {_error_message(exc)}")
            status.update(
                done=index + 1,
                page_count=page_count,
                failures=failures,
            )
            _write_status(job_dir, status)

        if page_count == 0:
            temp_output.unlink(missing_ok=True)
            status.update(
                status="failed",
                phase="failed",
                done=len(files),
                current="",
                page_count=0,
                failures=failures,
                message="所有图片均处理失败，未生成 PDF",
            )
            _write_status(job_dir, status)
            return

        doc.save(temp_output, garbage=3, deflate=True)
        temp_output.replace(output_path)
        status.update(
            status="done",
            phase="done",
            done=len(files),
            current="",
            page_count=page_count,
            size=output_path.stat().st_size,
            failures=failures,
        )
        _write_status(job_dir, status)
    except Exception as exc:  # noqa: BLE001 - 后台线程需写回失败状态
        logger.exception(f"image-to-pdf job failed: job_dir={job_dir} error={exc}")
        temp_output.unlink(missing_ok=True)
        output_path.unlink(missing_ok=True)
        status.update(
            status="failed",
            phase="failed",
            current="",
            message="生成 PDF 中断，请重试",
        )
        _write_status(job_dir, status)
    finally:
        doc.close()


def _manifest_path(job_dir: Path) -> Path:
    return job_dir / "manifest.json"


def _read_manifest(job_dir: Path) -> dict[str, Any]:
    path = _manifest_path(job_dir)
    if not path.is_file():
        return {"files": []}
    return json.loads(path.read_text(encoding="utf-8"))


def _write_manifest(job_dir: Path, manifest: dict[str, Any]) -> None:
    temp_path = job_dir / "manifest.json.tmp"
    temp_path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    os.replace(temp_path, _manifest_path(job_dir))


def create_job(*, user_id: int) -> dict[str, Any]:
    """创建收集阶段任务；图片通过 add_job_file 逐张加入，避免占用大量上传句柄。"""
    root = _jobs_root()
    root.mkdir(parents=True, exist_ok=True)
    _cleanup_expired(root)

    job_id = uuid.uuid4().hex
    job_dir = root / job_id
    job_dir.mkdir()
    _write_manifest(job_dir, {"files": []})

    status: dict[str, Any] = {
        "job_id": job_id,
        "user_id": user_id,
        "status": "running",
        "phase": "collecting",
        "done": 0,
        "total": 0,
        "total_bytes": 0,
        "current": "",
        "page_count": 0,
        "size": 0,
        "failures": [],
        "download_name": f"图片转PDF-{datetime.now().strftime('%Y%m%d-%H%M%S')}.pdf",
        "created_at": time.time(),
    }
    _write_status(job_dir, status)
    return status


def add_job_file(
    job_id: str,
    user_id: int,
    source_path: Path,
    filename: str,
) -> dict[str, Any]:
    """把一张图片复制/硬链接进任务目录；源上传句柄可立即释放。"""
    job_dir = _job_dir(job_id)
    status = get_job(job_id, user_id)
    if status.get("status") != "running" or status.get("phase") != "collecting":
        raise ImagePdfJobStateError("任务已开始处理，无法继续添加图片")

    manifest = _read_manifest(job_dir)
    index = len(manifest.get("files") or [])
    suffix = Path(filename).suffix.lower() or Path(source_path).suffix.lower() or ".img"
    local_name = f"input-{index:04d}{suffix}"
    destination = job_dir / local_name
    try:
        os.link(source_path, destination)
    except OSError:
        shutil.copyfile(source_path, destination)

    size = destination.stat().st_size
    total_bytes = int(status.get("total_bytes") or 0) + size
    if total_bytes > MAX_TOTAL_BYTES:
        destination.unlink(missing_ok=True)
        raise ImagePdfTooLargeError(
            f"图片总大小超过 {MAX_TOTAL_BYTES // (1024 * 1024)} MB 上限"
        )

    manifest.setdefault("files", []).append([local_name, filename])
    _write_manifest(job_dir, manifest)
    status.update(
        total=len(manifest["files"]),
        total_bytes=total_bytes,
        done=0,
    )
    _write_status(job_dir, status)
    return status


def start_job_run(job_id: str, user_id: int) -> dict[str, Any]:
    """结束收集阶段并在后台线程开始合成 PDF。"""
    job_dir = _job_dir(job_id)
    status = get_job(job_id, user_id)
    if status.get("status") != "running" or status.get("phase") != "collecting":
        raise ImagePdfJobStateError("任务已经开始或已结束")
    files = _read_manifest(job_dir).get("files") or []
    if not files:
        raise ImagePdfJobStateError("请至少添加一张图片")

    status.update(
        phase="queued",
        done=0,
        total=len(files),
        current="",
        page_count=0,
        failures=[],
    )
    _write_status(job_dir, status)
    thread = threading.Thread(
        target=_run_job,
        args=(job_dir, [(str(local_name), filename) for local_name, filename in files]),
        name=f"image-to-pdf-{job_id[:8]}",
        daemon=True,
    )
    thread.start()
    return status


def start_job(
    *,
    user_id: int,
    files: list[tuple[Path, str]],
) -> dict[str, Any]:
    """便捷入口：创建任务、加入全部图片并立即开始。"""
    if not files:
        raise ValueError("请至少添加一张图片")
    status = create_job(user_id=user_id)
    job_id = status["job_id"]
    for path, filename in files:
        add_job_file(job_id, user_id, path, filename)
    return start_job_run(job_id, user_id)


def get_job(job_id: str, user_id: int) -> dict[str, Any]:
    job_dir = _job_dir(job_id)
    if not _status_path(job_dir).is_file():
        raise ImagePdfJobNotFoundError(job_id)
    status = _read_status(job_dir)
    if status.get("user_id") != user_id:
        raise ImagePdfJobNotFoundError(job_id)
    if (
        status.get("status") == "running"
        and time.time() - float(status.get("updated_at") or 0) > STALE_RUNNING_SECONDS
    ):
        return {
            **status,
            "status": "failed",
            "message": "转换超时或服务已重启，请重试",
        }
    return status


def job_file_path(job_id: str, user_id: int) -> Path:
    status = get_job(job_id, user_id)
    if status.get("status") != "done":
        raise ImagePdfJobNotReadyError(job_id)
    path = _job_dir(job_id) / "output.pdf"
    if not path.is_file():
        raise ImagePdfJobNotReadyError(job_id)
    return path
