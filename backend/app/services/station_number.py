"""机台 / Station ID 数字提取工具，供箱线图与测试时间分析共用。"""

from __future__ import annotations

import re


def format_station_number(station_id: str) -> str:
    """将机台名称提取为纯数字格式。"""
    trimmed = str(station_id).strip()
    if not trimmed:
        return ""

    if trimmed.isdigit():
        return str(int(trimmed))

    # 1. 优先按分隔符切分，寻找完全由纯数字组成的独立段
    segments = re.split(r"[_/\\|:,\s]+", trimmed)
    pure_nums = [s for s in segments if s.isdigit()]

    if len(pure_nums) == 1:
        return str(int(pure_nums[0]))

    if len(pure_nums) > 1:
        non_year = [
            s
            for s in pure_nums
            if not (len(s) == 4 and (s.startswith("20") or s.startswith("19")))
        ]
        if non_year:
            return str(int(non_year[-1]))
        return str(int(pure_nums[0]))

    # 2. 匹配 ST/Station 等前缀后紧随的数字
    prefix_m = re.search(
        r"(?:ST|Station|Unit|Pos|Slot|#|No|机台)[-_ ]*(\d+)", trimmed, re.I
    )
    if prefix_m:
        return str(int(prefix_m.group(1)))

    # 3. 独立单词数字
    word_m = re.search(r"\b(\d+)\b", trimmed)
    if word_m:
        return str(int(word_m.group(1)))

    # 4. 兜底匹配数字
    all_nums = re.findall(r"\d+", trimmed)
    if all_nums:
        return str(int(all_nums[-1]))

    return trimmed


def station_sort_key(station_id: str) -> tuple[tuple[tuple[int, int | str], ...], str]:
    """按完整 Station ID 自然排序：先比较前缀，再比较数字段。"""
    trimmed = str(station_id).strip()
    parts: list[tuple[int, int | str]] = []
    for part in re.split(r"(\d+)", trimmed):
        if not part:
            continue
        if part.isdigit():
            parts.append((1, int(part)))
        else:
            parts.append((0, part.casefold()))
    return tuple(parts), trimmed.casefold()
