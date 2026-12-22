"""英汉互译：方向识别与翻译提示词构造。

翻译模型由英汉互译专用 MiMo 网关调用，本模块只负责翻译领域规则：
- 英→中 / 中→英 / 自动方向识别
- 只输出译文的约束提示词
- 输出长度估算（参考 Ace-Translate 的翻译 prompt 与分段思路）
"""

from __future__ import annotations

import json
import re

from app.services.llm import ChatMessage, LlmRequest

MAX_INPUT_CHARS = 6000

_DIRECTION_ALIASES = {
    "auto": "auto",
    "en-zh": "en-zh",
    "zh-en": "zh-en",
}

_HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_LATIN_RE = re.compile(r"[A-Za-z]")

SYSTEM_PROMPT = (
    "你是一个只做英汉互译的翻译引擎。"
    "严格按用户指定的方向翻译，只输出译文，不解释、不备注、不添加原文或序号，"
    "保留原文的换行、段落结构、符号、编号、标点、目录点线和页码。"
)


class TranslationValidationError(ValueError):
    """请求文本或方向不满足翻译约束。"""


def normalize_direction(direction: str) -> str:
    normalized = (direction or "auto").strip().lower()
    if normalized not in _DIRECTION_ALIASES:
        raise TranslationValidationError("不支持的翻译方向")
    return normalized


def detect_direction(text: str) -> str:
    """根据中英文字符占比判断翻译方向。

    中文语句里常混有英文术语，只要存在一定比例汉字就判为中→英；
    纯英文或仅少量汉字（如英文句子里的一个中文词）判为英→中。
    """
    han_count = len(_HAN_RE.findall(text))
    latin_count = len(_LATIN_RE.findall(text))
    if han_count == 0:
        return "en-zh"
    if latin_count == 0:
        return "zh-en"
    # 英文句子中偶发单个汉字仍按英文处理；中文句子中的英文缩写不影响方向。
    if han_count >= 2 and han_count / (han_count + latin_count) >= 0.1:
        return "zh-en"
    return "en-zh"


def resolve_direction(text: str, direction: str) -> str:
    normalized = normalize_direction(direction)
    return detect_direction(text) if normalized == "auto" else normalized


def target_language_name(direction: str) -> str:
    if direction == "en-zh":
        return "中文"
    if direction == "zh-en":
        return "英语"
    raise TranslationValidationError("不支持的翻译方向")


def build_translation_request(text: str, direction: str) -> LlmRequest:
    """构造一次英汉互译请求。

    prompt 参考 Ace-Translate 的极简译文约束，显式要求只输出译文，
    并限制 max_tokens 以避免长文本被截断。
    """
    target = target_language_name(direction)
    user_prompt = (
        f"请将下面文本翻译成{target}。\n"
        "只输出译文，不要解释、不要备注、不要添加原文或序号。\n"
        "保留原文的段落、换行、符号、编号、标点、目录点线和页码。\n\n"
        f"原文：\n{text}\n\n译文："
    )
    # 思考 token 与译文共用 max_tokens 预算；为 low 模式思考预留足够空间。
    max_tokens = min(32768, max(4096, len(text) * 2))
    return LlmRequest(
        messages=(
            ChatMessage(role="system", content=SYSTEM_PROMPT),
            ChatMessage(role="user", content=user_prompt),
        ),
        source="en-zh-translate",
        max_tokens=max_tokens,
        temperature=0.1,
    )


def build_batch_translation_request(texts: list[str], direction: str) -> LlmRequest:
    """构造文档批量翻译请求：一次翻译多个段落并返回 JSON 字符串数组。"""
    target = target_language_name(direction)
    system_prompt = (
        "你是一个只做英汉互译的翻译引擎。"
        "用户会提供 JSON 字符串数组，请逐项翻译成目标语言，"
        "只输出 JSON 字符串数组，顺序和长度必须与输入一致，"
        "不要解释、不要备注、不要添加原文或序号；"
        "保留原文中的符号、编号、标点、目录点线和页码。"
    )
    user_prompt = (
        f"请将下面 JSON 数组中的每一项翻译成{target}。\n"
        "只输出 JSON 字符串数组，不要使用 Markdown 代码块，不要解释。\n\n"
        f"{json.dumps(texts, ensure_ascii=False)}"
    )
    total_chars = sum(len(text) for text in texts)
    max_tokens = min(32768, max(4096, total_chars * 2))
    return LlmRequest(
        messages=(
            ChatMessage(role="system", content=system_prompt),
            ChatMessage(role="user", content=user_prompt),
        ),
        source="en-zh-translate-document",
        max_tokens=max_tokens,
        temperature=0.1,
    )
