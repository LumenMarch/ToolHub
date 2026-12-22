"""格式转换：格式矩阵、soffice 命令与后台任务。"""

from __future__ import annotations

import subprocess
import time
from pathlib import Path

import pytest

from app.services.format_convert import converter, jobs
from app.services.format_convert.formats import (
    allowed_targets,
    conversion_plan,
    convert_filter,
    detect_family,
    extension_of,
)


def test_format_matrix_detects_family_and_targets() -> None:
    assert detect_family("report.DOCX") == "doc"
    assert detect_family("sheet.xlsx") == "sheet"
    assert detect_family("slides.PPTX") == "slides"
    assert detect_family("archive.zip") is None
    assert extension_of("a.b.CSV") == "csv"

    assert allowed_targets("report.docx") == (
        "pdf",
        "doc",
        "odt",
        "rtf",
        "txt",
        "html",
        "md",
    )
    assert allowed_targets("data.csv") == ("pdf", "xlsx", "xls", "ods")
    assert allowed_targets("deck.pptx") == ("pdf", "ppt", "odp")
    assert allowed_targets("readme.md") == (
        "pdf",
        "docx",
        "doc",
        "odt",
        "rtf",
        "txt",
        "html",
    )
    assert allowed_targets("scan.pdf") == ("docx", "txt", "png", "jpg")
    assert allowed_targets("unknown.bin") == ()


def test_conversion_plan_chains_engines() -> None:
    assert conversion_plan("docx", "md") == ("md",)
    assert conversion_plan("doc", "md") == ("docx", "md")
    assert conversion_plan("md", "pdf") == ("docx", "pdf")
    assert conversion_plan("md", "docx") == ("docx",)
    assert conversion_plan("pdf", "docx") == ("docx",)
    assert conversion_plan("xlsx", "ods") == ("ods",)


def test_build_pandoc_command_uses_reader_and_writer(tmp_path: Path) -> None:
    command = converter.build_pandoc_command(
        input_path=tmp_path / "notes.md",
        target="docx",
        output_path=tmp_path / "notes.docx",
    )
    assert command[0] == "pandoc"
    assert command[command.index("--from") + 1] == "gfm"
    assert command[command.index("--to") + 1] == "docx"
    assert str(tmp_path / "notes.docx") == command[command.index("--output") + 1]


def test_build_command_uses_filter_and_isolated_profile(tmp_path: Path) -> None:
    command = converter.build_command(
        input_path=tmp_path / "input.docx",
        target="pdf",
        family="doc",
        out_dir=tmp_path / "out",
        profile_dir=tmp_path / "profile",
    )
    assert command[0] == "soffice"
    assert "--headless" in command
    assert convert_filter("doc", "pdf") in command
    assert "--outdir" in command
    assert str(tmp_path / "input.docx") == command[-1]
    assert any(part.startswith("-env:UserInstallation=") for part in command)


def test_convert_file_reports_missing_output(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "input.docx"
    source.write_bytes(b"fake")

    def fake_run(*args, **kwargs):
        return subprocess.CompletedProcess(
            args=[], returncode=1, stdout="", stderr="boom"
        )

    monkeypatch.setattr(converter.subprocess, "run", fake_run)
    with pytest.raises(converter.ConversionError, match="转换失败"):
        converter.convert_file(
            source=source,
            target="pdf",
            work_dir=tmp_path / "work",
        )


def test_convert_file_returns_generated_output(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "input.docx"
    source.write_bytes(b"fake")

    def fake_run(command, **kwargs):
        out_dir = Path(command[command.index("--outdir") + 1])
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "input.pdf").write_bytes(b"%PDF-1.4")
        return subprocess.CompletedProcess(
            args=command, returncode=0, stdout="", stderr=""
        )

    monkeypatch.setattr(converter.subprocess, "run", fake_run)
    output = converter.convert_file(
        source=source,
        target="pdf",
        work_dir=tmp_path / "work",
    )
    assert output.read_bytes() == b"%PDF-1.4"


def test_job_runs_conversion_and_exposes_download(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "季度报表.xlsx"
    source.write_bytes(b"fake-xlsx")

    def fake_convert(*, source: Path, target: str, work_dir: Path) -> Path:
        out_dir = work_dir / "out"
        out_dir.mkdir(parents=True, exist_ok=True)
        output = out_dir / f"{source.stem}.{target}"
        output.write_bytes(b"%PDF-1.4 fake")
        return output

    monkeypatch.setattr(jobs, "convert_file", fake_convert)

    started = jobs.start_conversion(
        user_id=1,
        source_path=source,
        source_name=source.name,
        target="pdf",
    )
    deadline = time.monotonic() + 10
    status = jobs.get_job(started["job_id"], 1)
    while status["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.05)
        status = jobs.get_job(started["job_id"], 1)

    assert status["status"] == "done"
    assert status["download_name"] == "季度报表.pdf"
    path = jobs.job_file_path(started["job_id"], 1)
    assert path.read_bytes() == b"%PDF-1.4 fake"


def test_job_rejects_path_like_id() -> None:
    for job_id in ("../../etc/passwd", "..", "not-a-job"):
        with pytest.raises(jobs.FormatJobNotFoundError):
            jobs.get_job(job_id, 1)


def test_build_unoconvert_command(tmp_path: Path) -> None:
    command = converter.build_unoconvert_command(
        input_path=tmp_path / "input.docx",
        target="pdf",
        output_path=tmp_path / "out" / "input.pdf",
    )
    assert command[0] == "unoconvert"
    assert command[command.index("--convert-to") + 1] == "pdf"
    assert command[-2] == str(tmp_path / "input.docx")
    assert command[-1] == str(tmp_path / "out" / "input.pdf")


def test_libreoffice_falls_back_when_unoserver_fails(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("ENABLE_UNOSERVER", "1")
    source = tmp_path / "input.docx"
    source.write_bytes(b"fake")
    calls: list[str] = []

    def fake_run(command, **kwargs):
        calls.append(command[0])
        if command[0] == "unoconvert":
            return subprocess.CompletedProcess(
                args=command, returncode=1, stdout="", stderr="down"
            )
        out_dir = Path(command[command.index("--outdir") + 1])
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "input.pdf").write_bytes(b"%PDF-1.4")
        return subprocess.CompletedProcess(
            args=command, returncode=0, stdout="", stderr=""
        )

    monkeypatch.setattr(converter.subprocess, "run", fake_run)
    output = converter.convert_file(
        source=source,
        target="pdf",
        work_dir=tmp_path / "work",
    )
    assert output.read_bytes() == b"%PDF-1.4"
    assert calls[0] == "unoconvert"
    assert "soffice" in calls


def test_pdf_text_extraction_uses_pypdf(tmp_path: Path) -> None:
    from reportlab.pdfgen import canvas as pdf_canvas

    source = tmp_path / "input.pdf"
    pdf = pdf_canvas.Canvas(str(source))
    pdf.drawString(72, 720, "hello from pdf")
    pdf.save()

    output = converter.convert_file(
        source=source,
        target="txt",
        work_dir=tmp_path / "work",
    )
    assert "hello from pdf" in output.read_text(encoding="utf-8")


def test_scanned_pdf_detection(tmp_path: Path) -> None:
    from PIL import Image
    from reportlab.pdfgen import canvas as pdf_canvas

    text_pdf = tmp_path / "text.pdf"
    pdf = pdf_canvas.Canvas(str(text_pdf))
    pdf.drawString(72, 720, "readable text layer")
    pdf.save()
    assert converter.is_scanned_pdf(text_pdf) is False

    image_path = tmp_path / "scan.png"
    Image.new("RGB", (200, 100), "white").save(image_path)
    image_pdf = tmp_path / "scan.pdf"
    pdf = pdf_canvas.Canvas(str(image_pdf))
    pdf.drawImage(str(image_path), 72, 600, width=200, height=100)
    pdf.save()
    assert converter.is_scanned_pdf(image_pdf) is True


def test_pdf_to_docx_falls_back_when_pdf2docx_is_empty(
    tmp_path: Path, monkeypatch
) -> None:
    import sys
    import types

    from docx import Document
    from reportlab.pdfgen import canvas as pdf_canvas

    source = tmp_path / "input.pdf"
    pdf = pdf_canvas.Canvas(str(source))
    pdf.drawString(72, 720, "fallback text survives")
    pdf.save()

    class FakeConverter:
        def __init__(self, _path: str) -> None:
            pass

        def convert(self, output: str) -> None:
            Document().save(output)

        def close(self) -> None:
            pass

    monkeypatch.setitem(
        sys.modules, "pdf2docx", types.SimpleNamespace(Converter=FakeConverter)
    )
    output = converter.convert_file(
        source=source,
        target="docx",
        work_dir=tmp_path / "work",
    )
    text = "\n".join(p.text for p in Document(output).paragraphs)
    assert "fallback text survives" in text


def test_pdf_to_docx_keeps_table_only_output(tmp_path: Path, monkeypatch) -> None:
    import sys
    import types

    from docx import Document
    from reportlab.pdfgen import canvas as pdf_canvas

    source = tmp_path / "input.pdf"
    pdf = pdf_canvas.Canvas(str(source))
    pdf.drawString(72, 720, "fallback text survives")
    pdf.save()

    class FakeConverter:
        def __init__(self, _path: str) -> None:
            pass

        def convert(self, output: str) -> None:
            document = Document()
            document.add_table(rows=1, cols=1).cell(0, 0).text = "table content"
            document.save(output)

        def close(self) -> None:
            pass

    monkeypatch.setitem(
        sys.modules, "pdf2docx", types.SimpleNamespace(Converter=FakeConverter)
    )
    output = converter.convert_file(
        source=source,
        target="docx",
        work_dir=tmp_path / "work",
    )
    assert Document(output).tables[0].cell(0, 0).text == "table content"


def test_pdf_to_images_zip(tmp_path: Path) -> None:
    import zipfile

    from reportlab.pdfgen import canvas as pdf_canvas

    source = tmp_path / "input.pdf"
    pdf = pdf_canvas.Canvas(str(source))
    pdf.drawString(72, 720, "page one")
    pdf.showPage()
    pdf.drawString(72, 720, "page two")
    pdf.save()

    output = converter.convert_file(
        source=source,
        target="png",
        work_dir=tmp_path / "work",
    )
    assert output.suffix == ".zip"
    with zipfile.ZipFile(output) as archive:
        names = archive.namelist()
        assert names == ["page-001.png", "page-002.png"]
        assert archive.read("page-001.png").startswith(b"\x89PNG")


def test_scanned_pdf_to_docx_keeps_page_images(tmp_path: Path) -> None:
    from docx import Document
    from PIL import Image
    from reportlab.pdfgen import canvas as pdf_canvas

    image_path = tmp_path / "scan.png"
    Image.new("RGB", (300, 150), "white").save(image_path)
    source = tmp_path / "scan.pdf"
    pdf = pdf_canvas.Canvas(str(source))
    pdf.drawImage(str(image_path), 72, 500, width=300, height=150)
    pdf.save()

    output = converter.convert_file(
        source=source,
        target="docx",
        work_dir=tmp_path / "work",
    )
    document = Document(output)
    assert len(document.inline_shapes) == 1
    assert all(not p.text.strip() for p in document.paragraphs)


def test_pdf_image_jobs_download_as_zip(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "扫描件.pdf"
    source.write_bytes(b"%PDF-1.4 fake")

    def fake_convert(*, source: Path, target: str, work_dir: Path) -> Path:
        output = work_dir / f"{source.stem}.zip"
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"PK\x03\x04")
        return output

    monkeypatch.setattr(jobs, "convert_file", fake_convert)
    started = jobs.start_conversion(
        user_id=1,
        source_path=source,
        source_name=source.name,
        target="png",
    )
    status = jobs.get_job(started["job_id"], 1)
    assert status["download_name"] == "扫描件.zip"
