from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo


def _business_tz() -> ZoneInfo:
    """业务展示时区：固定 Asia/Shanghai，不依赖容器/宿主机 TZ 环境变量。

    惰性解析，由 tzdata 依赖兜底，避免缺少系统 IANA 时区库时 import 失败。
    """
    return ZoneInfo("Asia/Shanghai")


def now_local() -> datetime:
    """返回业务本地时区的当前时间（带 tzinfo）。"""
    return datetime.now(_business_tz())
