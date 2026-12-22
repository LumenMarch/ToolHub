import asyncio
import os
import threading
import time
from io import BytesIO

import pytest
from docx import Document
from docx.oxml.ns import qn
from PIL import Image

from app.services import en_zh_translate_document as jobs


def test_paragraph_fallback_preserves_run_styles_and_controls():
    paragraph = Document().add_paragraph()
    paragraph.add_run("Total ")
    bold = paragraph.add_run("count ")
    bold.bold = True
    paragraph.add_run("12")
    paragraph.add_run("!")
    controls = paragraph.add_run()
    controls.add_tab()
    controls.add_break()
    image = BytesIO()
    Image.new("RGB", (1, 1)).save(image, format="PNG")
    image.seek(0)
    controls.add_picture(image)
    paragraph.add_run("≈")

    assert jobs._set_paragraph_text(paragraph, "总计数量12!")
    assert paragraph.text == "总计数量12!\t\n≈"
    assert bold.bold and bold.text == "数量"
    assert controls._r.find(qn("w:tab")) is not None
    assert controls._r.find(qn("w:br")) is not None
    assert controls._r.find(qn("w:drawing")) is not None


def test_cell_fallback_skips_symbol_only_paragraph_before_inserting():
    cell = Document().add_table(rows=1, cols=1).cell(0, 0)
    cell.paragraphs[0].add_run("123")
    target = cell.add_paragraph()
    target.add_run("Label").bold = True

    jobs._set_cell_text(cell, "123 标签")

    assert not cell.paragraphs[0].text
    assert target.text == "123 标签"
    assert target.runs[0].bold


def test_expired_job_is_unavailable_before_cleanup(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "_jobs_root", lambda: tmp_path)
    job_id = "a" * 32
    job_dir = tmp_path / job_id
    preview = job_dir / "preview" / "translated" / "page-001.png"
    preview.parent.mkdir(parents=True)
    preview.touch()
    (job_dir / "translated.docx").touch()
    status = {"job_id": job_id, "user_id": 1, "status": "done"}
    original_time = time.time() - jobs.JOB_TTL_SECONDS - 1
    with monkeypatch.context() as clock:
        clock.setattr(jobs.time, "time", lambda: original_time)
        jobs._write_status(job_dir, status)
    os.utime(job_dir / "status.json", (original_time, original_time))

    with pytest.raises(jobs.DocumentJobNotFoundError):
        jobs.get_document_job(job_id, 1)
    with pytest.raises(jobs.DocumentJobNotFoundError):
        jobs.document_file_path(job_id, 1, "translated")
    with pytest.raises(jobs.DocumentJobNotFoundError):
        jobs.document_preview_path(job_id, 1, "translated", 1)
    assert preview.exists()
    jobs.cleanup_expired_document_jobs()
    assert not job_dir.exists()


def test_document_executor_bounds_pending_jobs(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "_jobs_root", lambda: tmp_path / "jobs")
    monkeypatch.setattr(jobs.settings, "EN_ZH_TRANSLATE_MIMO_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(jobs.settings, "EN_ZH_TRANSLATE_MIMO_MAX_QUEUED", 1)
    source = tmp_path / "input.docx"
    source.write_bytes(b"test input")
    release = threading.Event()
    started = threading.Event()
    finished = threading.Event()
    processed = []

    def run(worker, job_dir, input_path, direction):
        started.set()
        assert release.wait(5)
        processed.append(job_dir.name)
        if len(processed) == 2:
            finished.set()

    monkeypatch.setattr(jobs, "_run_document_job", run)

    def submit():
        return jobs.create_document_job(
            user_id=1, source_path=source, source_name=source.name, direction="en-zh"
        )

    async def exercise():
        await jobs.start_document_jobs()
        try:
            first = submit()
            assert await asyncio.to_thread(started.wait, 5)
            # 模拟另一 API 进程的执行器：两个实例共用任务目录和席位。
            first_worker = jobs._worker
            second_worker = jobs._DocumentWorker()
            monkeypatch.setattr(jobs, "_worker", second_worker)
            try:
                second = submit()
                with pytest.raises(jobs.DocumentJobBusyError):
                    submit()
                assert not processed
                release.set()
                assert await asyncio.to_thread(finished.wait, 5)
            finally:
                release.set()
                await jobs.shutdown_document_jobs()
                monkeypatch.setattr(jobs, "_worker", first_worker)
            assert processed == [first["job_id"], second["job_id"]]
            assert {path.name for path in jobs._jobs_root().iterdir()} == {
                first["job_id"],
                second["job_id"],
                ".slots",
            }
        finally:
            release.set()
            await jobs.shutdown_document_jobs()

    asyncio.run(exercise())
