"""LLM 服务地址校验：内网 HTTP 可直接使用，公网必须 HTTPS。"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.core.config import settings
from app.schemas.llm import LlmConfigUpdate


def test_private_http_is_accepted_without_whitelist(monkeypatch) -> None:
    monkeypatch.setattr(settings, "LLM_ALLOWED_HOSTS", "")
    payload = LlmConfigUpdate(base_url="http://192.168.1.5:11434/v1")
    assert payload.base_url == "http://192.168.1.5:11434/v1"


def test_public_http_requires_https(monkeypatch) -> None:
    monkeypatch.setattr(settings, "LLM_ALLOWED_HOSTS", "")
    with pytest.raises(ValidationError, match="公网模型服务地址必须使用 https"):
        LlmConfigUpdate(base_url="http://8.8.8.8/v1")


def test_link_local_address_is_rejected(monkeypatch) -> None:
    monkeypatch.setattr(settings, "LLM_ALLOWED_HOSTS", "")
    with pytest.raises(ValidationError, match="链路本地"):
        LlmConfigUpdate(base_url="http://169.254.169.254/latest")


def test_allowed_hosts_accepts_private_http(monkeypatch) -> None:
    monkeypatch.setattr(settings, "LLM_ALLOWED_HOSTS", "192.168.1.5:11434")
    payload = LlmConfigUpdate(base_url="http://192.168.1.5:11434/v1")
    assert payload.base_url == "http://192.168.1.5:11434/v1"


def test_loopback_http_is_allowed_without_whitelist(monkeypatch) -> None:
    monkeypatch.setattr(settings, "LLM_ALLOWED_HOSTS", "")
    payload = LlmConfigUpdate(base_url="http://127.0.0.1:8080/v1")
    assert payload.base_url == "http://127.0.0.1:8080/v1"
