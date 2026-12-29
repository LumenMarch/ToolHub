"""多引擎转换器：unoserver/LibreOffice / Pandoc / pdf2docx / pypdf / OCR。"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

from loguru import logger

from app.services.format_convert.formats import (
    SOURCE_FAMILIES,
    TARGET_SUFFIXES,
    conversion_plan,
    convert_filter,
)

SOFFICE_BINARY = "soffice"
UNOCONVERT_BINARY = "unoconvert"
PANDOC_BINARY = "pandoc"
OCRMYPDF_BINARY = "ocrmypdf"
CONVERT_TIMEOUT_SECONDS = 600
PANDOC_TIMEOUT_SECONDS = 300
OCR_TIMEOUT_SECONDS = 600
# 平均每页可抽取字符少于此值视为扫描件，先 OCR 再转换
OCR_CHARS_PER_PAGE_THRESHOLD = 10
OCR_MAX_SAMPLE_PAGES = 5

# Pandoc 的读写器名称与扩展名不完全一致
PANDOC_READERS = {
    "md": "gfm",
    "docx": "docx",
    "odt": "odt",
    "html": "html",
    "txt": "markdown",
    "rtf": "rtf",
}
PANDOC_WRITERS = {
    "md": "gfm",
    "docx": "docx",
    "odt": "odt",
    "html": "html",
    "txt": "plain",
    "rtf": "rtf",
}


class ConversionError(RuntimeError):
    """转换失败（引擎缺失、超时或输出缺失）。"""


def _suffix(target: str) -> str:
    suffix = TARGET_SUFFIXES.get(target)
    if suffix is None:
        raise ConversionError("不支持的目标格式")
    return suffix


def _family_for(source_ext: str) -> str:
    return SOURCE_FAMILIES.get(source_ext, "doc")


# 这些目标格式的默认导出过滤器即可满足要求；csv/txt/html 需要额外过滤参数，
# 继续走 soffice，避免两套参数语义不一致
UNOSERVER_TARGETS = {
    "pdf",
    "docx",
    "doc",
    "odt",
    "rtf",
    "xlsx",
    "xls",
    "ods",
    "pptx",
    "ppt",
    "odp",
}


def build_unoconvert_command(
    *,
    input_path: Path,
    target: str,
    output_path: Path,
) -> list[str]:
    """构造 unoserver 客户端命令；未启用服务时调用方会回退 soffice。"""
    return [
        UNOCONVERT_BINARY,
        "--host",
        os.environ.get("UNOSERVER_HOST", "127.0.0.1"),
        "--port",
        os.environ.get("UNOSERVER_PORT", "2003"),
        "--convert-to",
        target,
        str(input_path),
        str(output_path),
    ]


def build_command(
    *,
    input_path: Path,
    target: str,
    family: str,
    out_dir: Path,
    profile_dir: Path,
) -> list[str]:
    """构造 soffice 命令行；单独成函数便于测试过滤器和路径。"""
    return [
        SOFFICE_BINARY,
        f"-env:UserInstallation={profile_dir.resolve().as_uri()}",
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--nodefault",
        "--convert-to",
        convert_filter(family, target),
        "--outdir",
        str(out_dir),
        str(input_path),
    ]


def build_pandoc_command(
    *, input_path: Path, target: str, output_path: Path
) -> list[str]:
    reader = PANDOC_READERS.get(input_path.suffix.lower().lstrip("."))
    writer = PANDOC_WRITERS.get(target)
    if reader is None or writer is None:
        raise ConversionError("Pandoc 不支持该格式组合")
    command = [
        PANDOC_BINARY,
        str(input_path),
        "--from",
        reader,
        "--to",
        writer,
        "--output",
        str(output_path),
    ]
    if target == "html":
        command.append("--standalone")
    return command


def _run_libreoffice(source: Path, target: str, step_dir: Path) -> Path:
    family = _family_for(source.suffix.lower().lstrip("."))
    out_dir = step_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    output = out_dir / f"{source.stem}{_suffix(target)}"

    if os.environ.get("ENABLE_UNOSERVER") == "1" and target in UNOSERVER_TARGETS:
        command = build_unoconvert_command(
            input_path=source,
            target=target,
            output_path=output,
        )
        try:
            completed = subprocess.run(
                command,
                capture_output=True,
                text=True,
                timeout=CONVERT_TIMEOUT_SECONDS,
                check=False,
            )
            if completed.returncode == 0 and output.is_file():
                return output
        except (FileNotFoundError, subprocess.TimeoutExpired):
            pass
        # 常驻服务不可用时回退到独立 soffice（转换结果二选一，不重复输出）

    profile_dir = step_dir / "lo-profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    command = build_command(
        input_path=source,
        target=target,
        family=family,
        out_dir=out_dir,
        profile_dir=profile_dir,
    )
    env = {**os.environ, "HOME": str(profile_dir)}
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=CONVERT_TIMEOUT_SECONDS,
            check=False,
            env=env,
        )
    except FileNotFoundError:
        raise ConversionError("服务器未安装 LibreOffice（soffice 不存在）") from None
    except subprocess.TimeoutExpired:
        raise ConversionError("转换超时，请尝试减小文件或改用其他格式") from None

    if completed.returncode != 0 or not output.is_file():
        detail = (completed.stderr or completed.stdout or "").strip()
        raise ConversionError(
            f"转换失败（退出码 {completed.returncode}）"
            + (f"：{detail[-300:]}" if detail else "")
        )
    return output


def _run_pandoc(source: Path, target: str, step_dir: Path) -> Path:
    step_dir.mkdir(parents=True, exist_ok=True)
    output = step_dir / f"{source.stem}{_suffix(target)}"
    command = build_pandoc_command(
        input_path=source,
        target=target,
        output_path=output,
    )
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=PANDOC_TIMEOUT_SECONDS,
            check=False,
        )
    except FileNotFoundError:
        raise ConversionError("服务器未安装 Pandoc（pandoc 不存在）") from None
    except subprocess.TimeoutExpired:
        raise ConversionError("Markdown 转换超时，请尝试减小文件") from None
    if completed.returncode != 0 or not output.is_file():
        detail = (completed.stderr or completed.stdout or "").strip()
        raise ConversionError(
            f"转换失败（退出码 {completed.returncode}）"
            + (f"：{detail[-300:]}" if detail else "")
        )
    return output


def _pdf_text_chars(source: Path) -> tuple[int, int]:
    """采样前几页，返回 (可抽取字符数, 页数)。"""
    from pypdf import PdfReader

    reader = PdfReader(str(source))
    pages = reader.pages[:OCR_MAX_SAMPLE_PAGES]
    chars = 0
    for page in pages:
        try:
            chars += len((page.extract_text() or "").strip())
        except Exception:  # noqa: BLE001 - 单页解析失败不阻止 OCR 判定
            continue
    return chars, len(pages)


def is_scanned_pdf(source: Path) -> bool:
    try:
        chars, pages = _pdf_text_chars(source)
    except Exception:  # noqa: BLE001 - 解析失败交给后续引擎报错
        return False
    if pages == 0:
        return False
    return chars / pages < OCR_CHARS_PER_PAGE_THRESHOLD


def _ocr_pdf(source: Path, step_dir: Path) -> Path:
    out_dir = step_dir / "ocr"
    out_dir.mkdir(parents=True, exist_ok=True)
    output = out_dir / f"{source.stem}.pdf"
    command = [
        OCRMYPDF_BINARY,
        "--skip-text",
        "--output-type",
        "pdf",
        "--language",
        "chi_sim+eng",
        "--jobs",
        "2",
        str(source),
        str(output),
    ]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=OCR_TIMEOUT_SECONDS,
            check=False,
        )
    except FileNotFoundError:
        raise ConversionError("扫描版 PDF 需要 OCR，但服务器未安装 ocrmypdf") from None
    except subprocess.TimeoutExpired:
        raise ConversionError("PDF OCR 超时，请拆分文件后重试") from None
    if completed.returncode != 0 or not output.is_file():
        detail = (completed.stderr or completed.stdout or "").strip()
        raise ConversionError("PDF OCR 失败" + (f"：{detail[-300:]}" if detail else ""))
    return output


def _docx_text_length(path: Path) -> int:
    from docx import Document
    from docx.oxml.ns import qn

    document = Document(path)
    return sum(
        len((node.text or "").strip()) for node in document.element.body.iter(qn("w:t"))
    )


def _flatten_pdf_docx_sections(path: Path) -> None:
    """消除 pdf2docx 每页一个分节导致的空白页。

    pdf2docx 会为每个 PDF 页面创建 NEW_PAGE 分节并写入各自的页边距。
    Word/LibreOffice 重排时，只要该页内容轻微溢出，溢出的内容会先占一页，
    随后分节符又强制下一页，最终出现只有页眉/页脚的空白页。
    合并为单节并移除空分节段落后按自然流排版，避免产生强制分节空白页。
    """
    from docx import Document
    from docx.oxml.ns import qn

    document = Document(str(path))
    sections = document.sections
    if len(sections) <= 1:
        return

    first = sections[0]
    target = sections[-1]
    target.page_width = first.page_width
    target.page_height = first.page_height
    target.orientation = first.orientation
    target.left_margin = first.left_margin
    target.right_margin = first.right_margin
    target.top_margin = first.top_margin
    target.bottom_margin = first.bottom_margin
    target.header_distance = first.header_distance
    target.footer_distance = first.footer_distance

    body = document.element.body
    content_tags = (
        "w:t",
        "w:drawing",
        "w:pict",
        "w:object",
        "w:br",
        "w:tab",
        "w:fldChar",
        "w:instrText",
    )
    for paragraph in list(body.findall(qn("w:p"))):
        p_pr = paragraph.find(qn("w:pPr"))
        if p_pr is None:
            continue
        section_props = p_pr.find(qn("w:sectPr"))
        if section_props is None:
            continue
        p_pr.remove(section_props)
        if len(p_pr) == 0:
            paragraph.remove(p_pr)
        has_content = any(paragraph.findall(f".//{qn(tag)}") for tag in content_tags)
        if not has_content:
            body.remove(paragraph)
    document.save(str(path))


def _build_text_docx(source: Path, output: Path) -> None:
    """OCR 文本层无法被 pdf2docx 识别时，退化为按页文本生成 Word。"""
    from docx import Document
    from pypdf import PdfReader

    reader = PdfReader(str(source))
    document = Document()
    for index, page in enumerate(reader.pages):
        if index > 0:
            document.add_page_break()
        for line in (page.extract_text() or "").splitlines():
            if line.strip():
                document.add_paragraph(line.strip())
    document.save(str(output))


def _pdf_pages_to_images(source: Path, image_format: str, dpi: int = 150):
    import pymupdf

    document = pymupdf.open(str(source))
    try:
        for page in document:
            pixmap = page.get_pixmap(dpi=dpi)
            yield page.number, pixmap.tobytes("png" if image_format == "png" else "jpg")
    finally:
        document.close()


def _pdf_to_images_zip(source: Path, target: str, output: Path) -> None:
    import zipfile

    with zipfile.ZipFile(output, "w", zipfile.ZIP_STORED) as archive:
        for page_index, data in _pdf_pages_to_images(source, target):
            archive.writestr(f"page-{page_index + 1:03d}.{target}", data)


def _pdf_to_docx_images(source: Path, output: Path, dpi: int = 150) -> None:
    """扫描件转 Word：每页以图片保留原版面（避免 OCR 文本破坏版式）。"""
    import io

    import pymupdf
    from docx import Document
    from docx.shared import Pt

    document = Document()
    section = document.sections[0]
    section.left_margin = section.right_margin = 0
    section.top_margin = section.bottom_margin = 0

    pdf = pymupdf.open(str(source))
    try:
        for index, page in enumerate(pdf):
            width_pt = page.rect.width
            height_pt = page.rect.height
            section.page_width = Pt(width_pt)
            section.page_height = Pt(height_pt)
            pixmap = page.get_pixmap(dpi=dpi)
            paragraph = document.add_paragraph()
            paragraph.paragraph_format.space_before = Pt(0)
            paragraph.paragraph_format.space_after = Pt(0)
            run = paragraph.add_run()
            # 留出 2% 余量，避免整页图片加行框高度溢出后与分页符叠加产生空白页
            run.add_picture(
                io.BytesIO(pixmap.tobytes("png")),
                width=Pt(width_pt * 0.98),
            )
            if index < len(pdf) - 1:
                document.add_page_break()
    finally:
        pdf.close()
    document.save(str(output))


def convert_pdf_to_translatable_docx(source: Path, work_dir: Path) -> Path:
    """PDF → 可翻译 Word：扫描件先 OCR，再生成带文本层的 DOCX。

    与通用 PDF→Word 不同，这里不会生成纯图片 DOCX，保证后续能够提取段落翻译。
    """
    work_dir.mkdir(parents=True, exist_ok=True)
    pdf_source = source
    if is_scanned_pdf(source):
        pdf_source = _ocr_pdf(source, work_dir)

    output = work_dir / f"{pdf_source.stem}.docx"
    try:
        from pdf2docx import Converter
    except ImportError:
        raise ConversionError("服务器缺少 PDF→Word 组件") from None
    try:
        converter = Converter(str(pdf_source))
        converter.convert(str(output))
        converter.close()
    except Exception as exc:  # noqa: BLE001 - 第三方库异常统一转换提示
        raise ConversionError(f"PDF 转 Word 失败：{exc}") from None
    try:
        _flatten_pdf_docx_sections(output)
    except Exception as exc:  # noqa: BLE001 - 后处理失败不阻断已生成文档
        logger.warning(f"PDF Word 分节后处理失败，保留原始排版: {exc}")

    try:
        empty = _docx_text_length(output) == 0
    except Exception:  # noqa: BLE001 - 输出损坏时同样走兜底
        empty = True
    if empty and _pdf_text_chars(pdf_source)[0] > 0:
        _build_text_docx(pdf_source, output)
    if not output.is_file():
        raise ConversionError("PDF 转 Word 未生成输出文件")
    return output


def _run_pdf(source: Path, target: str, step_dir: Path) -> Path:
    step_dir.mkdir(parents=True, exist_ok=True)
    scanned = is_scanned_pdf(source)
    if target in {"png", "jpg"}:
        output = step_dir / f"{source.stem}{_suffix(target)}"
        _pdf_to_images_zip(source, target, output)
        return output
    output = step_dir / f"{source.stem}{_suffix(target)}"
    if target == "docx" and scanned:
        _pdf_to_docx_images(source, output)
        return output
    if target == "txt" and scanned:
        source = _ocr_pdf(source, step_dir)
        output = step_dir / f"{source.stem}{_suffix(target)}"
    if target == "docx":
        try:
            from pdf2docx import Converter
        except ImportError:
            raise ConversionError("服务器缺少 PDF→Word 组件") from None
        try:
            converter = Converter(str(source))
            converter.convert(str(output))
            converter.close()
        except Exception as exc:  # noqa: BLE001 - 第三方库异常统一转换提示
            raise ConversionError(f"PDF 转 Word 失败：{exc}") from None
        try:
            _flatten_pdf_docx_sections(output)
        except Exception as exc:  # noqa: BLE001 - 后处理失败不阻断已生成文档
            logger.warning(f"PDF Word 分节后处理失败，保留原始排版: {exc}")
        # pdf2docx 对 OCR 生成的文本层可能判定为 0 词，此时用文本通道兜底
        try:
            empty = _docx_text_length(output) == 0
        except Exception:  # noqa: BLE001 - 输出损坏时同样走兜底
            empty = True
        if empty and _pdf_text_chars(source)[0] > 0:
            _build_text_docx(source, output)
    elif target == "txt":
        try:
            from pypdf import PdfReader
        except ImportError:
            raise ConversionError("服务器缺少 PDF 解析组件") from None
        try:
            reader = PdfReader(str(source))
            text = "\n".join((page.extract_text() or "") for page in reader.pages)
            output.write_text(text, encoding="utf-8")
        except Exception as exc:  # noqa: BLE001
            raise ConversionError(f"PDF 提取文本失败：{exc}") from None
    else:
        raise ConversionError("不支持从 PDF 转换到该格式")
    if not output.is_file():
        raise ConversionError("转换未生成输出文件")
    return output


def _run_step(source: Path, target: str, step_dir: Path) -> Path:
    source_ext = source.suffix.lower().lstrip(".")
    if source_ext == "pdf":
        return _run_pdf(source, target, step_dir)
    if target == "md" and source_ext in PANDOC_READERS:
        return _run_pandoc(source, target, step_dir)
    if source_ext == "md" and target in PANDOC_WRITERS:
        return _run_pandoc(source, target, step_dir)
    return _run_libreoffice(source, target, step_dir)


def convert_file(
    *,
    source: Path,
    target: str,
    work_dir: Path,
) -> Path:
    """按 conversion_plan 逐步转换，返回最终输出路径。

    work_dir 内为每一步创建独立目录与 LibreOffice profile，避免并发争用。
    """
    source_ext = source.suffix.lower().lstrip(".")
    plan = conversion_plan(source_ext, target)
    current = source
    for index, step_target in enumerate(plan):
        current = _run_step(current, step_target, work_dir / f"step-{index}")
    return current


def remove_work_dir(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)
