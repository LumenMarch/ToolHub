"""英汉互译文档任务：PDF/Word → 可翻译 DOCX → 逐段流式翻译 → 译文 DOCX。

任务状态保存在共享任务目录的 status.json，前端轮询读取增量译文。
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from docx import Document
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph
from loguru import logger
from portalocker import BoundedSemaphore

from app.core.config import settings
from app.services.en_zh_translate import (
    TranslationValidationError,
    build_batch_translation_request,
    build_translation_request,
    detect_direction,
    normalize_direction,
)
from app.services.en_zh_translate_llm import en_zh_mimo_gateway
from app.services.format_convert.converter import (
    ConversionError,
    convert_file,
    convert_pdf_to_translatable_docx,
)
from app.services.format_convert.formats import MAX_INPUT_BYTES
from app.services.format_convert.jobs import safe_download_stem
from app.services.llm import LlmError

JOBS_DIRNAME = "en-zh-translate-jobs"
JOB_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")
JOB_TTL_SECONDS = 2 * 60 * 60
STALE_RUNNING_SECONDS = 1800
ALLOWED_DOCUMENT_SUFFIXES = {".pdf", ".docx", ".doc"}
DOCX_MEDIA_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
)
MAX_DOCUMENT_BYTES = min(MAX_INPUT_BYTES, 50 * 1024 * 1024)
PROGRESS_WRITE_INTERVAL_SECONDS = 0.2


class DocumentJobNotFoundError(LookupError):
    """任务不存在或不属于当前用户。"""


class DocumentJobNotReadyError(RuntimeError):
    """任务尚未完成。"""


class DocumentJobBusyError(RuntimeError):
    """文档翻译队列已满或正在关闭。"""


class DocumentImportError(ValueError):
    """文件格式或内容不允许导入翻译。"""


@dataclass
class TextUnit:
    kind: str
    paragraph: Paragraph | None
    cell: Any | None
    text: str


class _DocumentWorker:
    def __init__(self) -> None:
        self.concurrency = settings.EN_ZH_TRANSLATE_MIMO_MAX_CONCURRENCY
        self.capacity = self.concurrency + settings.EN_ZH_TRANSLATE_MIMO_MAX_QUEUED
        self.lock_dir = _jobs_root() / ".slots"
        self.lock_dir.mkdir(parents=True, exist_ok=True)
        self.loop = asyncio.get_running_loop()
        self.local_model_slots = asyncio.Semaphore(self.concurrency)
        self.stopping = threading.Event()
        self.executor = ThreadPoolExecutor(
            max_workers=self.concurrency, thread_name_prefix="en-zh-document"
        )

    def slots(self, name: str, capacity: int) -> BoundedSemaphore:
        # API 进程共享任务目录，文件锁随持有它的进程退出而释放。
        return BoundedSemaphore(capacity, name=name, directory=str(self.lock_dir))

    @asynccontextmanager
    async def model_slot(self) -> AsyncIterator[None]:
        async with self.local_model_slots:
            slot = self.slots("model", self.concurrency)
            while slot.acquire(timeout=0, fail_when_locked=False) is None:
                await asyncio.sleep(0.1)
            try:
                yield
            finally:
                slot.release()


_worker: _DocumentWorker | None = None


async def start_document_jobs() -> None:
    global _worker
    _worker = _DocumentWorker()


async def shutdown_document_jobs() -> None:
    global _worker
    worker, _worker = _worker, None
    if worker is not None:
        worker.stopping.set()
        await asyncio.to_thread(worker.executor.shutdown, cancel_futures=True)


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


def cleanup_expired_document_jobs() -> None:
    root = _jobs_root()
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
            if updated_at <= cutoff:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            continue


def _job_dir(job_id: str) -> Path:
    if not JOB_ID_PATTERN.fullmatch(job_id):
        raise DocumentJobNotFoundError(job_id)
    root = _jobs_root()
    if not root.is_dir():
        raise DocumentJobNotFoundError(job_id)
    for entry in root.iterdir():
        if entry.name == job_id and entry.is_dir():
            return entry
    raise DocumentJobNotFoundError(job_id)


def _iter_text_units(document: Document) -> Iterator[TextUnit]:
    """按文档顺序产出段落与表格单元格，表格合并单元格只产出一次。"""
    for child in document.element.body.iterchildren():
        if child.tag == qn("w:p"):
            paragraph = Paragraph(child, document)
            style_name = (paragraph.style.name if paragraph.style else "") or ""
            kind = (
                "heading"
                if style_name.lower().startswith(("heading", "title"))
                or style_name.startswith(("标题", "題目"))
                else "paragraph"
            )
            yield TextUnit(kind, paragraph, None, paragraph.text)
        elif child.tag == qn("w:tbl"):
            table = Table(child, document)
            seen_cells: set[Any] = set()
            for row_idx, row in enumerate(table.rows):
                for cell in row.cells:
                    if cell._tc in seen_cells:
                        continue
                    seen_cells.add(cell._tc)
                    text = "\n".join(p.text for p in cell.paragraphs)
                    kind = "heading" if row_idx == 0 else "table_cell"
                    yield TextUnit(kind, None, cell, text)


def _parse_blocks(document: Document) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    for unit_index, unit in enumerate(_iter_text_units(document)):
        text = unit.text.strip()
        if not text:
            continue
        blocks.append(
            {
                "id": len(blocks),
                "unit_index": unit_index,
                "kind": unit.kind,
                "text": text,
                "translated": "",
                "status": "pending",
            }
        )
    return blocks


def _public_blocks(blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "id": block["id"],
            "kind": block["kind"],
            "text": block["text"],
            "translated": block.get("translated", ""),
            "status": block.get("status", "pending"),
        }
        for block in blocks
    ]


def _public_status(status: dict[str, Any]) -> dict[str, Any]:
    total = len(status.get("blocks") or [])
    done = sum(
        1
        for block in status.get("blocks") or []
        if block.get("status") in {"done", "skipped"}
    )
    return {
        "job_id": status["job_id"],
        "status": status["status"],
        "phase": status.get("phase", ""),
        "direction": status.get("direction"),
        "source_name": status.get("source_name", ""),
        "progress": {"done": done, "total": total},
        "blocks": _public_blocks(status.get("blocks") or []),
        "error": status.get("error", ""),
        "translated_name": status.get("translated_name", ""),
        "original_name": status.get("original_name", ""),
        "preview": status.get("preview") or {"ready": False, "translatedPages": 0},
    }


_XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"
_TRANSLATABLE_RE = re.compile(r"[A-Za-z\u3400-\u4dbf\u4e00-\u9fff]")


def _text_nodes(paragraph: Paragraph) -> list[Any]:
    return list(paragraph._p.iter(qn("w:t")))


def _is_translatable(text: str) -> bool:
    return bool(_TRANSLATABLE_RE.search(text))


def _split_segments(text: str) -> list[str]:
    """按制表符/换行拆分译文，用于映射回原段落中的多个文本节点。"""
    return [part.strip() for part in re.split(r"[\t\r\n]+", text) if part.strip()]


def _set_paragraph_text(paragraph: Paragraph, text: str) -> bool:
    """替换段落文本，保留段落样式、run 格式、图片、tab 和换行结构。

    优先把译文按原段落中的文本节点数量逐段映射，避免译文里的换行/制表符
    与原文已有的 w:br / w:tab 叠加导致分页错位。
    """
    nodes = _text_nodes(paragraph)
    remaining = sum(_is_translatable(node.text or "") for node in nodes)
    if not remaining or not text.strip():
        return False
    segments = _split_segments(text)
    if len(segments) == len(nodes):
        for node, segment in zip(nodes, segments, strict=True):
            # 纯符号/数字节点保持原文，避免项目符号、页码、点线被翻译改写
            if not _is_translatable(node.text or ""):
                continue
            node.text = segment
            node.set(_XML_SPACE, "preserve")
        return True

    normalized = re.sub(r"[\t\r\n]+", " ", text).strip()
    # 原样出现在译文里的数字和符号用作边界；其余译文按原 run 的长度分配。
    cursor = 0
    pending = []
    last_anchor = None
    claimed: list[tuple[int, int]] = []

    def write_span(span: str) -> None:
        if not pending:
            if last_anchor is not None:
                last_anchor.text += span
            return
        total = sum(len(node.text) for node in pending)
        offset = 0
        weight = 0
        for index, node in enumerate(pending):
            weight += len(node.text)
            end = round(len(span) * weight / total)
            if len(span) >= len(pending):
                end = min(max(offset + 1, end), len(span) - (len(pending) - index - 1))
            node.text = span[offset:end]
            node.set(_XML_SPACE, "preserve")
            offset = end
        pending.clear()

    for node in nodes:
        original = node.text or ""
        if _is_translatable(original):
            pending.append(node)
            remaining -= 1
            continue
        literal = original.strip()
        if not literal:
            continue
        # 不把 12 当成 123 中已翻译的数字。
        pattern = re.escape(literal)
        if literal[0].isdigit():
            pattern = r"(?<!\d)" + pattern
        if literal[-1].isdigit():
            pattern += r"(?!\d)"
        matches = [
            m
            for m in re.finditer(pattern, normalized)
            if not any(start < m.end() and m.start() < end for start, end in claimed)
        ]
        match = next((m for m in matches if m.start() >= cursor), None)
        if match is None:
            if matches:
                # 译文调整了顺序：保留译文原位置，并清空对应原文节点。
                claimed.append(matches[0].span())
                node.text = ""
            continue
        claimed.append(match.span())
        before = normalized[cursor : match.start()]
        after = normalized[match.end() :]
        if (
            (pending and not before.strip())
            or (remaining and not after.strip())
            or (remaining and not pending and before.strip())
        ):
            # 数字/符号换了位置，保留其在译文中的位置，避免把译文放进符号 run。
            node.text = ""
            continue
        write_span(before)
        node.text = match.group()
        node.set(_XML_SPACE, "preserve")
        last_anchor = node
        cursor = match.end()
    write_span(normalized[cursor:])
    return True


def _set_cell_text(cell: Any, text: str) -> None:
    """替换表格单元格文本，保留单元格内图片与段落格式。"""
    text_paragraphs = [p for p in cell.paragraphs if _text_nodes(p)]
    if not text_paragraphs:
        return
    segments = [part.strip() for part in re.split(r"[\r\n]+", text) if part.strip()]
    if len(segments) == len(text_paragraphs):
        for paragraph, segment in zip(text_paragraphs, segments, strict=True):
            _set_paragraph_text(paragraph, segment)
        return
    target = next(
        (
            paragraph
            for paragraph in text_paragraphs
            if _set_paragraph_text(paragraph, text)
        ),
        None,
    )
    if target is None:
        return
    for extra in text_paragraphs:
        if extra is target:
            continue
        for node in _text_nodes(extra):
            parent = node.getparent()
            if parent is not None:
                parent.remove(node)


def _apply_translations(
    document: Document, blocks: list[dict[str, Any]], output_path: Path
) -> None:
    translations = {
        block["unit_index"]: block.get("translated", block["text"]) for block in blocks
    }
    # 先收集再修改，避免原地改文本影响迭代顺序
    units = list(_iter_text_units(document))
    for unit_index, unit in enumerate(units):
        if unit_index not in translations:
            continue
        translation = translations[unit_index]
        if unit.paragraph is not None:
            _set_paragraph_text(unit.paragraph, translation)
        elif unit.cell is not None:
            _set_cell_text(unit.cell, translation)
    document.save(str(output_path))


def _split_text_chunks(text: str, limit: int = 1800) -> list[str]:
    """长段落按句子/换行拆段，避免单次模型请求超出输出长度。"""
    if len(text) <= limit:
        return [text]
    pieces = re.split(r"(?<=[。！？!?.;；])\s*|\n+", text)
    chunks: list[str] = []
    current = ""
    for piece in pieces:
        if not piece:
            continue
        if len(current) + len(piece) + 1 <= limit:
            current = f"{current} {piece}".strip()
        else:
            if current:
                chunks.append(current)
            while len(piece) > limit:
                chunks.append(piece[:limit])
                piece = piece[limit:]
            current = piece
    if current:
        chunks.append(current)
    return chunks or [text[:limit]]


async def _translate_chunk(chunk: str, direction: str, worker: _DocumentWorker) -> str:
    """翻译单个文本块；并发数由信号量统一控制。"""
    async with worker.model_slot():
        request = build_translation_request(chunk, direction)
        result = await en_zh_mimo_gateway.complete(request)
        return result.content.strip()


async def _translate_block(
    block: dict[str, Any],
    direction: str,
    worker: _DocumentWorker,
    on_progress: Callable[[], None],
) -> None:
    text = block["text"]
    # 纯数字/符号块不调用模型，直接沿用原文
    if not re.search(r"[A-Za-z\u3400-\u4dbf\u4e00-\u9fff]", text):
        block["translated"] = text
        block["status"] = "skipped"
        on_progress()
        return
    chunks = _split_text_chunks(text)
    # 同一段落拆出的多个 chunk 也并发翻译，结果按原顺序拼接
    results = await asyncio.gather(
        *(_translate_chunk(chunk, direction, worker) for chunk in chunks),
        return_exceptions=True,
    )
    outputs: list[str] = []
    for result in results:
        if isinstance(result, BaseException):
            raise result
        outputs.append(result)
    block["translated"] = "\n".join(outputs)
    block["status"] = "done"
    on_progress()


def _parse_batch_translations(content: str, expected: int) -> list[str] | None:
    """解析批量翻译返回的 JSON 字符串数组；格式不符时返回 None 触发回退。"""
    text = content.strip()
    parsed: Any
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("[")
        end = text.rfind("]")
        if start < 0 or end <= start:
            return None
        try:
            parsed = json.loads(text[start : end + 1])
        except json.JSONDecodeError:
            return None
    if (
        isinstance(parsed, list)
        and len(parsed) == expected
        and all(isinstance(item, str) and item.strip() for item in parsed)
    ):
        return parsed
    return None


def _batch_blocks(
    blocks: list[dict[str, Any]],
    *,
    max_chars: int = 4000,
    max_blocks: int = 20,
) -> list[list[dict[str, Any]]]:
    """把可翻译段落按长度和数量打包，减少 MiMo 请求次数。"""
    batches: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    current_chars = 0
    for block in blocks:
        text = block["text"]
        if not re.search(r"[A-Za-z\u3400-\u4dbf\u4e00-\u9fff]", text):
            continue
        if current and (
            len(current) >= max_blocks or current_chars + len(text) > max_chars
        ):
            batches.append(current)
            current = []
            current_chars = 0
        current.append(block)
        current_chars += len(text)
    if current:
        batches.append(current)
    return batches


async def _translate_batch(
    blocks: list[dict[str, Any]],
    direction: str,
    worker: _DocumentWorker,
    on_progress: Callable[[], None],
) -> None:
    """一次请求翻译多个段落；失败或返回格式异常时回退为逐段翻译。"""
    if len(blocks) == 1:
        await _translate_block(blocks[0], direction, worker, on_progress)
        return
    texts = [block["text"] for block in blocks]
    translations: list[str] | None = None
    try:
        async with worker.model_slot():
            result = await en_zh_mimo_gateway.complete(
                build_batch_translation_request(texts, direction)
            )
        translations = _parse_batch_translations(result.content, len(blocks))
    except LlmError:
        translations = None
    if translations is None:
        results = await asyncio.gather(
            *(
                _translate_block(block, direction, worker, on_progress)
                for block in blocks
            ),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result
        return
    for block, translated in zip(blocks, translations, strict=True):
        block["translated"] = translated.strip()
        block["status"] = "done"
    on_progress()


def _render_docx_preview(docx_path: Path, out_dir: Path, work_dir: Path) -> int:
    """将 DOCX 转成 PDF 并逐页渲染为 PNG，保留 Word 原有排版与图片。"""
    out_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = convert_file(source=docx_path, target="pdf", work_dir=work_dir)
    import pymupdf

    document = pymupdf.open(str(pdf_path))
    try:
        for page_index, page in enumerate(document, start=1):
            pixmap = page.get_pixmap(dpi=110)
            pixmap.save(str(out_dir / f"page-{page_index:03d}.png"))
        return document.page_count
    finally:
        document.close()


def _run_document_job(
    worker: _DocumentWorker, job_dir: Path, source_path: Path, requested_direction: str
) -> None:
    status = _read_status(job_dir)
    try:
        status["phase"] = "converting"
        _write_status(job_dir, status)

        source_ext = source_path.suffix.lower()
        original_path = job_dir / "original.docx"
        if source_ext == ".docx":
            shutil.copyfile(source_path, original_path)
        elif source_ext == ".pdf":
            converted = convert_pdf_to_translatable_docx(
                source_path, job_dir / "convert"
            )
            shutil.copyfile(converted, original_path)
        elif source_ext == ".doc":
            converted = convert_file(
                source=source_path, target="docx", work_dir=job_dir / "convert"
            )
            shutil.copyfile(converted, original_path)
        else:
            raise DocumentImportError("仅支持导入 PDF、DOC、DOCX 文件")

        status["phase"] = "parsing"
        _write_status(job_dir, status)
        document = Document(str(original_path))
        blocks = _parse_blocks(document)
        if not blocks:
            raise TranslationValidationError("文档中没有可翻译的文本内容")
        all_text = "\n".join(block["text"] for block in blocks)
        direction = (
            detect_direction(all_text)
            if requested_direction == "auto"
            else requested_direction
        )

        status.update(
            direction=direction,
            phase="translating",
            blocks=blocks,
            error="",
        )
        _write_status(job_dir, status)

        last_write = time.monotonic()

        def on_progress() -> None:
            nonlocal last_write
            now = time.monotonic()
            if now - last_write >= PROGRESS_WRITE_INTERVAL_SECONDS:
                _write_status(job_dir, status)
                last_write = now

        async def translate_all() -> None:
            for block in blocks:
                block["status"] = "translating"
            _write_status(job_dir, status)
            # 纯数字/符号块直接跳过，不占用模型请求
            skipped = [
                block
                for block in blocks
                if not re.search(r"[A-Za-z\u3400-\u4dbf\u4e00-\u9fff]", block["text"])
            ]
            for block in skipped:
                block["translated"] = block["text"]
                block["status"] = "skipped"
            batches = _batch_blocks(blocks)
            results = await asyncio.gather(
                *(
                    _translate_batch(batch, direction, worker, on_progress)
                    for batch in batches
                ),
                return_exceptions=True,
            )
            for result in results:
                if isinstance(result, BaseException):
                    raise result

        asyncio.run_coroutine_threadsafe(translate_all(), worker.loop).result()

        status["phase"] = "writing"
        _write_status(job_dir, status)
        document = Document(str(original_path))
        translated_path = job_dir / "translated.docx"
        _apply_translations(document, blocks, translated_path)

        status["phase"] = "rendering"
        _write_status(job_dir, status)
        try:
            translated_pages = _render_docx_preview(
                translated_path,
                job_dir / "preview" / "translated",
                job_dir / "preview" / "translated-work",
            )
            preview = {
                "ready": True,
                "translatedPages": translated_pages,
            }
        except Exception as exc:  # noqa: BLE001 - 预览失败不阻断译文下载
            logger.exception(f"en-zh translate document preview failed: {exc}")
            preview = {
                "ready": False,
                "translatedPages": 0,
            }
        status.update(phase="done", status="done", blocks=blocks, preview=preview)
        _write_status(job_dir, status)
    except (ConversionError, TranslationValidationError, DocumentImportError) as exc:
        status.update(status="failed", phase="failed", error=str(exc))
        _write_status(job_dir, status)
    except LlmError as exc:
        status.update(status="failed", phase="failed", error=f"翻译失败：{exc.message}")
        _write_status(job_dir, status)
    except Exception as exc:  # noqa: BLE001 - 后台线程兜底写回失败状态
        logger.exception(f"en-zh translate document job failed: {exc}")
        status.update(status="failed", phase="failed", error="文档翻译失败，请重试")
        _write_status(job_dir, status)


def _run_admitted_job(
    worker: _DocumentWorker, job_dir: Path, source_path: Path, direction: str
) -> None:
    active = worker.slots("active", worker.concurrency)
    while not worker.stopping.is_set():
        if active.acquire(timeout=0, fail_when_locked=False) is None:
            worker.stopping.wait(0.1)
            continue
        try:
            _run_document_job(worker, job_dir, source_path, direction)
        finally:
            active.release()
        return
    _mark_job_interrupted(job_dir)


def _mark_job_interrupted(job_dir: Path) -> None:
    status = _read_status(job_dir)
    status.update(status="failed", phase="failed", error="服务已重启，请重新导入")
    _write_status(job_dir, status)


def create_document_job(
    *,
    user_id: int,
    source_path: Path,
    source_name: str,
    direction: str,
) -> dict[str, Any]:
    normalized_direction = normalize_direction(direction)
    suffix = Path(source_name).suffix.lower()
    if suffix not in ALLOWED_DOCUMENT_SUFFIXES:
        raise DocumentImportError("仅支持导入 PDF、DOC、DOCX 文件")
    # 使用常量后缀构造任务输入路径，避免用户可控文件名参与路径表达式。
    safe_suffix = {
        ".pdf": ".pdf",
        ".docx": ".docx",
        ".doc": ".doc",
    }[suffix]
    if source_path.stat().st_size > MAX_DOCUMENT_BYTES:
        raise DocumentImportError(
            f"文件超过 {MAX_DOCUMENT_BYTES // (1024 * 1024)} MB 上限"
        )

    worker = _worker
    if worker is None:
        raise DocumentJobBusyError("文档翻译服务繁忙，请稍后重试")
    admission = worker.slots("admitted", worker.capacity)
    if admission.acquire(timeout=0, fail_when_locked=False) is None:
        raise DocumentJobBusyError("文档翻译服务繁忙，请稍后重试")

    job_id = uuid.uuid4().hex
    job_dir = _jobs_root() / job_id
    try:
        job_dir.mkdir(parents=True)
        input_path = job_dir / f"input{safe_suffix}"
        shutil.copyfile(source_path, input_path)
        stem = safe_download_stem(source_name)
        status: dict[str, Any] = {
            "job_id": job_id,
            "user_id": user_id,
            "status": "running",
            "phase": "converting",
            "direction": None,
            "source_name": source_name,
            "translated_name": f"{stem}_译文.docx",
            "original_name": f"{stem}_原文.docx",
            "blocks": [],
            "error": "",
            "created_at": time.time(),
        }
        _write_status(job_dir, status)
        public_status = _public_status(status)
        future = worker.executor.submit(
            _run_admitted_job, worker, job_dir, input_path, normalized_direction
        )
    except Exception:
        shutil.rmtree(job_dir, ignore_errors=True)
        admission.release()
        raise

    def release_slot(completed: Future[None]) -> None:
        try:
            if completed.cancelled():
                _mark_job_interrupted(job_dir)
            elif error := completed.exception():
                logger.error(f"en-zh translate document worker failed: {error}")
        finally:
            admission.release()

    future.add_done_callback(release_slot)
    return public_status


def get_document_job(job_id: str, user_id: int) -> dict[str, Any]:
    job_dir = _job_dir(job_id)
    try:
        status = _read_status(job_dir)
    except FileNotFoundError as exc:
        raise DocumentJobNotFoundError(job_id) from exc
    age = time.time() - float(status.get("updated_at") or 0)
    if status.get("user_id") != user_id or age >= JOB_TTL_SECONDS:
        raise DocumentJobNotFoundError(job_id)
    if status.get("status") == "running" and age > STALE_RUNNING_SECONDS:
        status.update(
            status="failed",
            phase="failed",
            error="文档翻译超时或服务已重启，请重新导入",
        )
    return _public_status(status)


def document_file_path(job_id: str, user_id: int, kind: str) -> tuple[Path, str]:
    if kind not in {"translated", "original"}:
        raise DocumentImportError("不支持的下载类型")
    status = get_document_job(job_id, user_id)
    if status["status"] != "done":
        raise DocumentJobNotReadyError(job_id)
    job_dir = _job_dir(job_id)
    path = job_dir / ("translated.docx" if kind == "translated" else "original.docx")
    if not path.is_file():
        raise DocumentJobNotFoundError(job_id)
    filename = (
        status.get(f"{kind}_name")
        if kind == "translated"
        else status.get("original_name")
    )
    return path, filename or f"{status['source_name']}.docx"


def document_preview_path(job_id: str, user_id: int, kind: str, page: int) -> Path:
    """返回文档预览页 PNG 路径；仅允许已完成任务访问。"""
    if kind not in {"original", "translated"}:
        raise DocumentImportError("不支持的预览类型")
    if page < 1:
        raise DocumentImportError("预览页码无效")
    status = get_document_job(job_id, user_id)
    if status["status"] != "done":
        raise DocumentJobNotReadyError(job_id)
    job_dir = _job_dir(job_id)
    path = job_dir / "preview" / kind / f"page-{page:03d}.png"
    if not path.is_file():
        raise DocumentJobNotFoundError(job_id)
    return path
