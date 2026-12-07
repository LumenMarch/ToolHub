"""格式矩阵与转换路径规划。

引擎分工：
- LibreOffice：Office 文档/表格/演示之间互转与 PDF 导出；
- Pandoc：Markdown 与 docx/odt/html/txt/rtf 之间互转；
- pdf2docx / PyMuPDF：PDF 转 Word 与纯文本。

多步转换（如 md→pdf）由 conversion_plan 给出中间格式序列。
"""

from __future__ import annotations

from pathlib import PurePath

MAX_INPUT_BYTES = 100 * 1024 * 1024

FAMILY_LABELS = {
    "doc": "文档",
    "sheet": "表格",
    "slides": "演示",
    "pdf": "PDF",
}

SOURCE_FAMILIES = {
    "doc": "doc",
    "docx": "doc",
    "odt": "doc",
    "rtf": "doc",
    "txt": "doc",
    "html": "doc",
    "md": "doc",
    "xls": "sheet",
    "xlsx": "sheet",
    "ods": "sheet",
    "csv": "sheet",
    "ppt": "slides",
    "pptx": "slides",
    "odp": "slides",
    "pdf": "pdf",
}

TARGETS = {
    "doc": ("pdf", "docx", "doc", "odt", "rtf", "txt", "html", "md"),
    "sheet": ("pdf", "xlsx", "xls", "ods", "csv"),
    "slides": ("pdf", "pptx", "ppt", "odp"),
    "pdf": ("docx", "txt", "png", "jpg"),
}

# (family, target) → LibreOffice --convert-to 过滤器
CONVERT_FILTERS = {
    ("doc", "docx"): "docx:MS Word 2007 XML",
    ("doc", "doc"): "doc:MS Word 97",
    ("doc", "odt"): "odt:writer8",
    ("doc", "rtf"): "rtf:Rich Text Format",
    ("doc", "txt"): "txt:Text (encoded):UTF8",
    ("doc", "html"): "html:HTML (StarWriter)",
    ("doc", "pdf"): "pdf:writer_pdf_Export",
    ("sheet", "xlsx"): "xlsx:Calc MS Excel 2007 XML",
    ("sheet", "xls"): "xls:MS Excel 97",
    ("sheet", "ods"): "ods:calc8",
    ("sheet", "csv"): "csv:Text - txt - csv (StarCalc):44,34,76",
    ("sheet", "pdf"): "pdf:calc_pdf_Export",
    ("slides", "pptx"): "pptx:Impress MS PowerPoint 2007 XML",
    ("slides", "ppt"): "ppt:MS PowerPoint 97",
    ("slides", "odp"): "odp:impress8",
    ("slides", "pdf"): "pdf:impress_pdf_Export",
}

# 服务端生成输入/输出文件名时只使用映射里的字面量后缀，避免拼接用户输入
SOURCE_SUFFIXES = {"." + ext: "." + ext for ext in SOURCE_FAMILIES}

TARGET_SUFFIXES = {
    "pdf": ".pdf",
    "doc": ".doc",
    "docx": ".docx",
    "odt": ".odt",
    "rtf": ".rtf",
    "txt": ".txt",
    "html": ".html",
    "md": ".md",
    "xls": ".xls",
    "xlsx": ".xlsx",
    "ods": ".ods",
    "csv": ".csv",
    "ppt": ".ppt",
    "pptx": ".pptx",
    "odp": ".odp",
    # PDF 逐页导出图片时统一打包为 ZIP
    "png": ".zip",
    "jpg": ".zip",
}

# Pandoc 能直接读写的格式
PANDOC_FORMATS = {"md", "docx", "odt", "html", "txt", "rtf"}


def extension_of(filename: str) -> str:
    return PurePath(filename).suffix.lower().lstrip(".")


def detect_family(filename: str) -> str | None:
    return SOURCE_FAMILIES.get(extension_of(filename))


def allowed_targets(filename: str) -> tuple[str, ...]:
    family = detect_family(filename)
    if family is None:
        return ()
    source = extension_of(filename)
    return tuple(ext for ext in TARGETS[family] if ext != source)


def convert_filter(family: str, target: str) -> str:
    return CONVERT_FILTERS[(family, target)]


def conversion_plan(source_ext: str, target: str) -> tuple[str, ...]:
    """返回中间格式序列，最后一项即目标格式。

    - PDF→docx/txt：单一专用引擎；
    - 目标为 md：Pandoc 直读源格式，否则先用 LibreOffice 转 docx；
    - 源为 md：docx/odt/html/txt/rtf 由 Pandoc 直出，pdf/doc 需先转 docx；
    - 其余：LibreOffice 一步完成。
    """
    source_ext = source_ext.lower()
    if source_ext == "pdf":
        return (target,)
    if target == "md":
        if source_ext in PANDOC_FORMATS:
            return ("md",)
        return ("docx", "md")
    if source_ext == "md":
        if target in {"docx", "odt", "html", "txt", "rtf"}:
            return (target,)
        return ("docx", target)
    return (target,)
