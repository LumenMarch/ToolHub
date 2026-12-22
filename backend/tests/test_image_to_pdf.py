"""图片转 PDF 后台任务：A4 页面方向、图片格式兼容与失败汇总。"""

from __future__ import annotations

import time
from pathlib import Path

import pymupdf
import pytest
from PIL import Image

from app.services import image_to_pdf


def _wait_for_job(job_id: str, user_id: int = 1, timeout: float = 5.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        status = image_to_pdf.get_job(job_id, user_id)
        if status["status"] != "running":
            return status
        time.sleep(0.02)
    raise AssertionError("图片转 PDF 任务超时")


def _save_image(path: Path, size: tuple[int, int], fmt: str) -> Path:
    Image.new("RGB", size, (255, 0, 0)).save(path, fmt)
    return path


def test_creates_a4_pdf_with_ordered_pages(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(image_to_pdf.settings, "TASK_ARTIFACT_ROOT", str(tmp_path))
    portrait = _save_image(tmp_path / "portrait.jpg", (800, 1200), "JPEG")
    landscape = _save_image(tmp_path / "landscape.webp", (1200, 800), "WEBP")

    job = image_to_pdf.start_job(
        user_id=1,
        files=[(portrait, "portrait.jpg"), (landscape, "landscape.webp")],
    )
    status = _wait_for_job(job["job_id"])

    assert status["status"] == "done"
    assert status["page_count"] == 2
    assert status["failures"] == []

    output = image_to_pdf.job_file_path(job["job_id"], 1)
    with pymupdf.open(output) as pdf:
        assert len(pdf) == 2
        assert pdf[0].rect.width == pytest.approx(595.28, abs=0.1)
        assert pdf[0].rect.height == pytest.approx(841.89, abs=0.1)
        assert pdf[1].rect.width == pytest.approx(841.89, abs=0.1)
        assert pdf[1].rect.height == pytest.approx(595.28, abs=0.1)


def test_keeps_going_when_one_image_fails(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(image_to_pdf.settings, "TASK_ARTIFACT_ROOT", str(tmp_path))
    valid = _save_image(tmp_path / "ok.png", (400, 300), "PNG")
    too_wide = _save_image(tmp_path / "wide.png", (20000, 1), "PNG")

    job = image_to_pdf.start_job(
        user_id=1,
        files=[(too_wide, "wide.png"), (valid, "ok.png")],
    )
    status = _wait_for_job(job["job_id"])

    assert status["status"] == "done"
    assert status["page_count"] == 1
    assert len(status["failures"]) == 1
    assert "wide.png" in status["failures"][0]


def test_fails_when_no_image_can_be_converted(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(image_to_pdf.settings, "TASK_ARTIFACT_ROOT", str(tmp_path))
    broken = tmp_path / "broken.jpg"
    broken.write_bytes(b"not an image")

    job = image_to_pdf.start_job(user_id=1, files=[(broken, "broken.jpg")])
    status = _wait_for_job(job["job_id"])

    assert status["status"] == "failed"
    assert status["message"]


def test_job_is_only_visible_to_owner(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(image_to_pdf.settings, "TASK_ARTIFACT_ROOT", str(tmp_path))
    image = _save_image(tmp_path / "ok.png", (100, 100), "PNG")
    job = image_to_pdf.start_job(user_id=1, files=[(image, "ok.png")])

    with pytest.raises(image_to_pdf.ImagePdfJobNotFoundError):
        image_to_pdf.get_job(job["job_id"], 2)


def test_supports_more_than_twenty_images(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(image_to_pdf.settings, "TASK_ARTIFACT_ROOT", str(tmp_path))
    files: list[tuple[Path, str]] = []
    for index in range(25):
        path = tmp_path / f"{index:02d}.png"
        Image.new("RGB", (64, 48), (index, 80, 160)).save(path, "PNG")
        files.append((path, path.name))

    job = image_to_pdf.start_job(user_id=1, files=files)
    status = _wait_for_job(job["job_id"], timeout=10)

    assert status["status"] == "done"
    assert status["page_count"] == 25
    assert status["failures"] == []


def test_http_job_flow_creates_and_downloads_pdf(admin_client) -> None:
    import io

    from tests.conftest import auth_header, tus_upload

    client, token = admin_client
    headers = auth_header(token)
    created = client.post(
        "/api/v1/tools/image-to-pdf/jobs",
        headers=headers,
    )
    assert created.status_code == 202, created.text
    job_id = created.json()["job_id"]

    for name, fmt in (("one.png", "PNG"), ("two.jpg", "JPEG")):
        buffer = io.BytesIO()
        Image.new("RGB", (240, 120), (0, 120, 255)).save(buffer, fmt)
        upload_id = tus_upload(client, token, name, buffer.getvalue())
        added = client.post(
            f"/api/v1/tools/image-to-pdf/jobs/{job_id}/images",
            json={"upload_id": upload_id},
            headers=headers,
        )
        assert added.status_code == 200, added.text

    started = client.post(
        f"/api/v1/tools/image-to-pdf/jobs/{job_id}/start",
        headers=headers,
    )
    assert started.status_code == 200, started.text

    deadline = time.monotonic() + 10
    status: dict = {}
    while time.monotonic() < deadline:
        poll = client.get(f"/api/v1/tools/image-to-pdf/jobs/{job_id}", headers=headers)
        assert poll.status_code == 200, poll.text
        status = poll.json()
        if status["status"] != "running":
            break
        time.sleep(0.05)

    assert status["status"] == "done"
    assert status["page_count"] == 2
    download = client.get(
        f"/api/v1/tools/image-to-pdf/jobs/{job_id}/file",
        headers=headers,
    )
    assert download.status_code == 200
    assert download.headers["content-type"] == "application/pdf"
    assert download.content.startswith(b"%PDF")
