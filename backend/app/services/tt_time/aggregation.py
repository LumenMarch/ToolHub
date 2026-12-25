"""按追问问题动态聚合 TT 数据，避免把原始明细发送给大模型。"""

from __future__ import annotations

from typing import Any

import polars as pl

from app.services.tt_time.summary import _percentile

MAX_GROUP_ROWS = 200

_STATION_HINTS = ("station", "机台", "台机", "哪台", "站点", "工位", "台")
_STATUS_HINTS = ("fail", "pass", "不良", "良品", "状态", "status")


def _detect_dimensions(question: str) -> list[str]:
    lower = question.lower()
    dims: list[str] = []
    if any(hint in lower for hint in _STATION_HINTS):
        dims.append("stationId")
    if any(hint in lower for hint in _STATUS_HINTS):
        dims.append("status")
    return dims


def _detect_sort_metric(question: str) -> str:
    lower = question.lower()
    if any(hint in lower for hint in ("异常", "长尾", "超阈值", "离群")):
        return "longTailCount"
    if any(hint in lower for hint in ("总数", "总和", "总测试时间", "总耗时")):
        return "total"
    if any(hint in lower for hint in ("平均", "均值")):
        return "mean"
    if any(hint in lower for hint in ("中值", "中位")):
        return "median"
    if any(hint in lower for hint in ("最大", "最长", "最慢")):
        return "max"
    if "p99" in lower:
        return "p99"
    return "mean"


def aggregate_for_question(
    df: pl.DataFrame,
    question: str,
    *,
    station_filter: str = "all",
    exclude_fail: bool = True,
) -> dict[str, Any] | None:
    """按问题中的分组意图聚合当前筛选数据。

    当前 TT 数据只包含 stationId、tt、status 三个维度，所以仅支持按机台、
    状态或二者组合聚合；不把原始行发给模型。
    """
    dims = _detect_dimensions(question)
    if not dims:
        return None

    current = df
    if exclude_fail:
        current = current.filter(
            pl.col("status").is_null()
            | (pl.col("status").str.to_uppercase() == "PASS")
            | (pl.col("status") == "")
        )
    if station_filter and station_filter != "all":
        current = current.filter(pl.col("stationId") == station_filter)
    if current.is_empty():
        return None

    tts = sorted(current["tt"].to_list())
    q1 = round(_percentile(tts, 0.25), 1)
    q3 = round(_percentile(tts, 0.75), 1)
    threshold = round(q3 + 1.5 * (q3 - q1), 1)

    if "status" in dims:
        current = current.with_columns(pl.col("status").fill_null("(空)").cast(pl.Utf8))
    group_cols = dims
    grouped = (
        current.group_by(group_cols)
        .agg(
            [
                pl.len().alias("count"),
                pl.col("tt").sum().round(1).alias("total"),
                pl.col("tt").mean().round(3).alias("mean"),
                pl.col("tt").min().round(1).alias("min"),
                pl.col("tt")
                .quantile(0.25, interpolation="linear")
                .round(1)
                .alias("q1"),
                pl.col("tt")
                .quantile(0.5, interpolation="linear")
                .round(1)
                .alias("median"),
                pl.col("tt")
                .quantile(0.75, interpolation="linear")
                .round(1)
                .alias("q3"),
                pl.col("tt")
                .quantile(0.95, interpolation="linear")
                .round(1)
                .alias("p95"),
                pl.col("tt")
                .quantile(0.99, interpolation="linear")
                .round(1)
                .alias("p99"),
                pl.col("tt").max().round(1).alias("max"),
                (pl.col("tt") > threshold).sum().alias("longTailCount"),
            ]
        )
        .to_dicts()
    )
    for row in grouped:
        count = int(row.get("count") or 0)
        long_tail = int(row.get("longTailCount") or 0)
        row["longTailPercent"] = round(long_tail / count * 100.0, 1) if count else 0.0

    sort_by = _detect_sort_metric(question)
    grouped.sort(
        key=lambda row: (
            -float(row.get(sort_by) or 0),
            *(str(row.get(dim) or "") for dim in dims),
        )
    )
    total_groups = len(grouped)
    return {
        "groupBy": dims,
        "threshold": threshold,
        "sortBy": sort_by,
        "stationFilter": station_filter,
        "excludeFail": exclude_fail,
        "totalGroups": total_groups,
        "rows": grouped[:MAX_GROUP_ROWS],
    }
