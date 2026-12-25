"""轮询同步远端反馈回复到站内通知中心。"""

from __future__ import annotations

import json
import threading
import time
from typing import Any

from loguru import logger
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.crud.crud_notification import create_notifications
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
_last_sync: dict[int, float] = {}


def _existing_reply_ids(db: Session, user_id: int) -> set[str]:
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
    """记录用户自己刚提交的回复，避免后续同步误提醒给自己。"""
    from datetime import datetime

    marker = Notification(
        user_id=user_id,
        type="feedback.reply.self",
        title="",
        payload=json.dumps(
            {"ticket_id": ticket_id, "reply_id": reply_id},
            ensure_ascii=False,
        ),
        read_at=datetime.utcnow(),
    )
    db.add(marker)
    db.commit()


def sync_feedback_reply_notifications(db: Session, user: User) -> int:
    """把远端反馈的新回复同步成站内通知；返回新建通知条数。"""
    user_id = int(user.id)
    now = time.monotonic()
    with _sync_lock:
        last = _last_sync.get(user_id)
        if last is not None and now - last < SYNC_MIN_INTERVAL_SECONDS:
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
        create_notifications(db, entries)
    except Exception:
        logger.exception("写入反馈回复通知失败 user_id={}", user_id)
        return 0

    realtime_hub.publish(
        notification_created_event(
            user_id=user_id,
            notification_type="feedback.reply",
        ),
        user_id=user_id,
    )
    return len(entries)
