"""格式转换后台任务：状态与产物放在共享任务目录，供多 worker 轮询/下载。"""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from loguru import logger

from app.core.config import settings
from app.services.format_convert.converter import ConversionError, convert_file
from app.services.format_convert.formats import SOURCE_SUFFIXES, TARGET_SUFFIXES

JOBS_DIRNAME = "format-convert-jobs"
JOB_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")
JOB_TTL_SECONDS = 2 * 60 * 60
STALE_RUNNING_SECONDS = 600

INVALID_NAME_CHARS = re.compile(r'[\\/:*?"<>|]')
RESERVED_NAMES = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.IGNORECASE)
_STATUS_LOCK = threading.Lock()


class FormatJobNotFoundError(LookupError):
    """任务不存在或不属于当前用户。"""


class FormatJobNotReadyError(RuntimeError):
    """任务尚未完成。"""


def _jobs_root() -> Path:
    return Path(settings.TASK_ARTIFACT_ROOT) / JOBS_DIRNAME


def _status_path(job_dir: Path) -> Path:
    return job_dir / "status.json"


def _write_status(job_dir: Path, status: dict[str, Any]) -> None:
    status["updated_at"] = time.time()
    temp_path = job_dir / "status.json.tmp"
    with _STATUS_LOCK:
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
            if entry.stat().st_mtime < cutoff:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            continue


def _job_dir(job_id: str) -> Path:
    """从已有任务目录解析，避免把请求参数拼接进文件系统路径。"""
    if not JOB_ID_PATTERN.fullmatch(job_id):
        raise FormatJobNotFoundError(job_id)
    root = _jobs_root()
    if not root.is_dir():
        raise FormatJobNotFoundError(job_id)
    for entry in root.iterdir():
        if entry.name == job_id and entry.is_dir():
            return entry
    raise FormatJobNotFoundError(job_id)


def safe_download_stem(source_name: str) -> str:
    """按原文件名生成下载名主干：去路径/非法字符、限长、避开保留名。"""
    stem = Path(source_name).stem if source_name else ""
    cleaned = "".join(char for char in stem if ord(char) >= 0x20 and ord(char) != 0x7F)
    cleaned = INVALID_NAME_CHARS.sub("_", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    cleaned = re.sub(r"^\.+", "", cleaned)
    cleaned = re.sub(r"[. ]+$", "", cleaned)
    base = cleaned[:60] or "converted"
    if RESERVED_NAMES.fullmatch(base):
        base = f"{base}-"
    return base


def start_conversion(
    *,
    user_id: int,
    source_path: Path,
    source_name: str,
    target: str,
) -> dict[str, Any]:
    """复制上传文件到任务目录并启动转换线程，立即返回任务号。"""
    root = _jobs_root()
    root.mkdir(parents=True, exist_ok=True)
    _cleanup_expired(root)

    job_id = uuid.uuid4().hex
    job_dir = root / job_id
    job_dir.mkdir()
    raw_suffix = Path(source_name).suffix.lower() or source_path.suffix.lower()
    suffix = SOURCE_SUFFIXES.get(raw_suffix, ".bin")
    input_path = job_dir / f"input{suffix}"
    shutil.copyfile(source_path, input_path)

    status: dict[str, Any] = {
        "job_id": job_id,
        "user_id": user_id,
        "status": "running",
        "phase": "converting",
        "target": target,
        "source_name": source_name,
        "download_name": (
            f"{safe_download_stem(source_name)}"
            f"{TARGET_SUFFIXES.get(target, '.' + target)}"
        ),
        "created_at": time.time(),
    }
    _write_status(job_dir, status)

    thread = threading.Thread(
        target=_run_conversion,
        args=(job_dir, input_path, target),
        name=f"format-convert-{job_id[:8]}",
        daemon=True,
    )
    thread.start()
    return {"job_id": job_id, "status": "running"}


def _run_conversion(
    job_dir: Path,
    input_path: Path,
    target: str,
) -> None:
    status = _read_status(job_dir)
    stop_heartbeat = threading.Event()

    def heartbeat() -> None:
        while not stop_heartbeat.wait(10):
            if not stop_heartbeat.is_set():
                _write_status(job_dir, status)

    hb = threading.Thread(
        target=heartbeat,
        name=f"format-convert-hb-{job_dir.name[:8]}",
        daemon=True,
    )
    hb.start()
    try:
        output = convert_file(
            source=input_path,
            target=target,
            work_dir=job_dir,
        )
        suffix = TARGET_SUFFIXES[target]
        final_path = job_dir / f"output{suffix}"
        output.replace(final_path)
        stop_heartbeat.set()
        status.update(
            status="done",
            phase="done",
            size=final_path.stat().st_size,
        )
        _write_status(job_dir, status)
    except ConversionError as exc:
        stop_heartbeat.set()
        status.update(status="failed", phase="failed", message=str(exc))
        _write_status(job_dir, status)
    except Exception as exc:  # noqa: BLE001 - 线程需兜底并写回失败状态
        logger.exception(f"format convert job failed: job_dir={job_dir} error={exc}")
        stop_heartbeat.set()
        status.update(
            status="failed",
            phase="failed",
            message="转换中断，请重试",
        )
        _write_status(job_dir, status)
    finally:
        stop_heartbeat.set()
        hb.join(timeout=1)


def get_job(job_id: str, user_id: int) -> dict[str, Any]:
    job_dir = _job_dir(job_id)
    if not _status_path(job_dir).is_file():
        raise FormatJobNotFoundError(job_id)
    status = _read_status(job_dir)
    if status.get("user_id") != user_id:
        raise FormatJobNotFoundError(job_id)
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
        raise FormatJobNotReadyError(job_id)
    suffix = TARGET_SUFFIXES.get(status.get("target", ""))
    if suffix is None:
        raise FormatJobNotFoundError(job_id)
    path = _job_dir(job_id) / f"output{suffix}"
    if not path.is_file():
        raise FormatJobNotFoundError(job_id)
    return path
