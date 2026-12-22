"""英汉互译专用 MiMo LLM 网关实例。

复用全局网关的并发闸门、重试、缓存、指标与 OpenAI 兼容协议实现，
但配置解析走独立的第 2 行配置，避免影响测试时间分析等其它工具。
"""

from __future__ import annotations

from app.services.llm.gateway import LlmGateway
from app.services.llm.settings import resolve_en_zh_mimo_profile_async

en_zh_mimo_gateway = LlmGateway(
    profile_resolver=resolve_en_zh_mimo_profile_async,
)
