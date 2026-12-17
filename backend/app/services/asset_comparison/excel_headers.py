from __future__ import annotations

from collections.abc import Iterable, Sequence
from typing import Any

import polars as pl


def unique_header_names(values: Sequence[Any]) -> list[str]:
    """将表头行规整为唯一列名。

    去除首尾空白；空表头使用 col_i；重复表头（如 12 月财务表新增的第二个
    次部_ID）追加 _1、_2 后缀，避免 DataFrame 重命名或字典键被覆盖。
    """
    names: list[str] = []
    used: set[str] = set()
    for index, value in enumerate(values):
        base = str(value).strip() if value is not None else ""
        base = base or f"col_{index}"
        name = base
        suffix = 1
        while name in used:
            name = f"{base}_{suffix}"
            suffix += 1
        used.add(name)
        names.append(name)
    return names


def find_header_row(
    df: pl.DataFrame,
    required_columns: Iterable[str],
    max_rows: int = 5,
) -> int | None:
    """在前 max_rows 行中查找包含任一必需列的表头行。"""
    required = set(required_columns)
    for index in range(min(max_rows, len(df))):
        row_values = df.row(index)
        clean_columns = {str(col).strip() for col in row_values if col is not None}
        if required.intersection(clean_columns):
            return index
    return None


def rename_with_header(
    df: pl.DataFrame,
    header_values: Sequence[Any],
) -> pl.DataFrame:
    """使用表头行重命名 DataFrame，并自动消解重复列名。"""
    new_columns = unique_header_names(header_values)
    return df.rename(dict(zip(df.columns, new_columns, strict=False)))
