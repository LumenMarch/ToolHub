"""轮询同步远端反馈回复到站内通知中心。"""

from __future__ import annotations

import json
import threading
import time
from datetime import datetime
from typing import Any

from cachetools import TTLCache
from loguru import logger
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.crud.crud_notification import create_notifications_idempotent
from app.models.notification import Notification
from app.models.user import User
from app.services.feedback_client import (
    FeedbackUpstreamError,
    fetch_feedback_mine,
)
from app.services.realtime.events import notification_created_event
from app.services.realtime.hub import realtime_hub

# 同一用户短时间内不重复请求远端，避免通知列表 / 未读计数并发打爆上游。
SYNC_MIN_INTERVAL_SECONDS = 15.0
_sync_lock = threading.Lock()

# 按用户的串行锁：force 事件与轮询可能并发进入同一用户，串行后后到者能看到
# 先到者写入的通知，再由 _existing_reply_ids 去重，重复通知不会出现。
# 锁按 user_id 取模分片到固定数量的条带上（进程内锁表有界，用户再多也不增长）；
# 极少数不同用户落到同一分片只会多等一次同步，不影响正确性。
USER_LOCK_STRIPE_COUNT = 64
_USER_LOCK_STRIPES: tuple[threading.Lock, ...] = tuple(
    threading.Lock() for _ in range(USER_LOCK_STRIPE_COUNT)
)

# 最近一次同步时间：TTLCache 自带容量上限与 TTL 淘汰，用户量再大也不会无界增长，
# 过期条目在访问时自动失效（等价于「超过节流窗口即可重新同步」）。
SYNC_CACHE_MAXSIZE = 2048
_last_sync: TTLCache[int, float] = TTLCache(
    maxsize=SYNC_CACHE_MAXSIZE,
    ttl=SYNC_MIN_INTERVAL_SECONDS,
    timer=time.monotonic,
)


def _user_sync_lock(user_id: int) -> threading.Lock:
    """取用户所在分片的串行锁（固定条带，不会按用户新建锁对象）。"""
    return _USER_LOCK_STRIPES[user_id % USER_LOCK_STRIPE_COUNT]


def feedback_reply_dedupe_key(reply_id: str) -> str:
    """反馈回复通知的幂等键：同一用户的同一回复只允许一条通知。"""
    return f"feedback.reply:{reply_id}"


def _existing_reply_ids(db: Session, user_id: int) -> set[str]:
    """已通知过的 reply_id 集合：按 payload 解析，历史行（dedupe_key 为空）同样命中。

    只做插入前的快速预筛；跨 worker 的漏网重复由数据库部分唯一索引兜底。
    """
    rows = db.scalars(
        select(Notification).where(
            Notification.user_id == user_id,
            Notification.type.in_(["feedback.reply", "feedback.reply.self"]),
        )
    ).all()
    reply_ids: set[str] = set()
    for row in rows:
        try:
            payload = json.loads(row.payload or "{}")
        except (TypeError, ValueError):
            continue
        if isinstance(payload, dict) and payload.get("reply_id"):
            reply_ids.add(str(payload["reply_id"]))
    return reply_ids


def _build_notification_entries(
    user_id: int,
    items: list[Any],
    existing_reply_ids: set[str],
) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    seen = set(existing_reply_ids)

    for ticket in items:
        if not isinstance(ticket, dict):
            continue
        ticket_id = str(ticket.get("id") or "")
        ticket_title = str(ticket.get("title") or "反馈工单").strip()
        replies = ticket.get("replies")
        if not isinstance(replies, list):
            continue
        for reply in replies:
            if not isinstance(reply, dict):
                continue
            reply_id = str(reply.get("id") or "")
            if not reply_id or reply_id in seen:
                continue
            seen.add(reply_id)
            author_role = reply.get("authorRole") or reply.get("author_role")
            if author_role == "user":
                continue
            body = str(reply.get("body") or "").strip()
            status_to = reply.get("statusTo") or reply.get("status_to")
            title = (
                f"反馈有新回复：{ticket_title[:60]}"
                if body
                else f"反馈状态已更新：{ticket_title[:60]}"
            )
            entries.append(
                {
                    "user_id": user_id,
                    "type": "feedback.reply",
                    "title": title,
                    "dedupe_key": feedback_reply_dedupe_key(reply_id),
                    "payload": {
                        "ticket_id": ticket_id,
                        "reply_id": reply_id,
                        "ticket_title": ticket_title,
                        "author": reply.get("author") or "",
                        "body": body,
                        "status_to": status_to,
                        "reply_created_at": reply.get("createdAt") or "",
                        "ticket_status": ticket.get("status") or "",
                    },
                }
            )
    return entries


def mark_feedback_reply_seen(
    db: Session,
    *,
    user_id: int,
    ticket_id: str,
    reply_id: str,
) -> None:
    """记录用户自己刚提交的回复，避免后续同步误提醒给自己。

    走幂等写入：同一 (user_id, reply_id) 重复标记（含并发重复提交）只落一行，
    不会因唯一索引冲突抛 IntegrityError。
    """
    create_notifications_idempotent(
        db,
        [
            {
                "user_id": user_id,
                "type": "feedback.reply.self",
                "title": "",
                "dedupe_key": feedback_reply_dedupe_key(reply_id),
                "payload": {"ticket_id": ticket_id, "reply_id": reply_id},
                "read_at": datetime.utcnow(),
            }
        ],
    )


def sync_feedback_reply_notifications(
    db: Session, user: User, *, force: bool = False
) -> int:
    """把远端反馈的新回复同步成站内通知；返回新建通知条数。

    force=True 时跳过 SYNC_MIN_INTERVAL_SECONDS 节流（供 hwte-server 的实时
    事件端点调用，回复后立即推送）；仍会刷新 _last_sync，并把「同一用户」
    整个同步过程串行化，因此重复事件不会写出重复通知。

    跨 worker 的重复由数据库部分唯一索引兜底（见 create_notifications_idempotent）：
    只有真正插入了新行的那次调用才推送实时事件。
    """
    with _user_sync_lock(int(user.id)):
        return _sync_feedback_reply_notifications(db, user, force=force)


def _sync_feedback_reply_notifications(db: Session, user: User, *, force: bool) -> int:
    """同步主体：节流判定 + 拉取远端 + 去重落库 + 实时推送。"""
    user_id = int(user.id)
    now = time.monotonic()
    with _sync_lock:
        last = _last_sync.get(user_id)
        if not force and last is not None and now - last < SYNC_MIN_INTERVAL_SECONDS:
            return 0
        _last_sync[user_id] = now

    try:
        result = fetch_feedback_mine(
            user,
            limit=100,
            timeout=min(settings.FEEDBACK_TIMEOUT_SECONDS, 5.0),
        )
    except FeedbackUpstreamError as exc:
        with _sync_lock:
            _last_sync.pop(user_id, None)
        logger.warning("同步反馈回复失败 user_id={} error={}", user_id, exc.detail)
        return 0

    items = result.get("items")
    if not isinstance(items, list) or not items:
        return 0

    entries = _build_notification_entries(
        user_id,
        items,
        _existing_reply_ids(db, user_id),
    )
    if not entries:
        return 0

    try:
        inserted = create_notifications_idempotent(db, entries)
    except Exception:
        logger.exception("写入反馈回复通知失败 user_id={}", user_id)
        return 0

    if inserted <= 0:
        # 另一个 worker 抢先写入（或历史数据已覆盖）：不重复推送实时事件
        return 0

    realtime_hub.publish(
        notification_created_event(
            user_id=user_id,
            notification_type="feedback.reply",
        ),
        user_id=user_id,
    )
    return inserted
