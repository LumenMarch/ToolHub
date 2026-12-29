"""通知中心 CRUD。"""

import json
from datetime import datetime
from typing import Any

from sqlalchemy import delete, func, select, text, update
from sqlalchemy.orm import Session

from app.models.notification import Notification


def create_notification(
    db: Session,
    *,
    user_id: int,
    type: str,
    title: str,
    payload: dict[str, Any] | None = None,
    dedupe_key: str | None = None,
) -> Notification:
    """写一条站内通知。dedupe_key 可空；非空时同用户同 key 只能存在一条。"""
    notification = Notification(
        user_id=user_id,
        type=type,
        title=title,
        payload=json.dumps(payload or {}, ensure_ascii=False),
        dedupe_key=dedupe_key,
    )
    db.add(notification)
    db.commit()
    db.refresh(notification)
    return notification


def create_notifications(
    db: Session, entries: list[dict[str, Any]]
) -> list[Notification]:
    """批量写通知：一次 add_all + 一次 commit（通知 fan-out 场景）。

    entries 形如 [{"user_id": int, "type": str, "title": str, "payload": dict}]，
    可选带 "dedupe_key": str | None（不带即 NULL，不受唯一索引约束）。
    单次事务避免逐条 commit 的 N 次往返；任一失败整体回滚（调用方决定
    是否容错）。命中 dedupe_key 唯一约束会抛 IntegrityError —— 需要幂等时
    改用 create_notifications_idempotent。
    """
    notifications = [
        Notification(
            user_id=entry["user_id"],
            type=entry["type"],
            title=entry["title"],
            payload=json.dumps(entry.get("payload") or {}, ensure_ascii=False),
            dedupe_key=entry.get("dedupe_key"),
        )
        for entry in entries
    ]
    db.add_all(notifications)
    db.commit()
    return notifications


def create_notifications_idempotent(db: Session, entries: list[dict[str, Any]]) -> int:
    """批量写通知（幂等）：命中 (user_id, dedupe_key) 的行直接跳过，返回新增行数。

    entries 同 create_notifications，额外支持 "read_at" / "created_at"。
    去重交给数据库的部分唯一索引 uq_notifications_user_dedupe_key 与
    ON CONFLICT DO NOTHING：多 worker（uvicorn --workers N）同时写同一条通知时，
    只有先到者插入成功，后到者被静默跳过，既不重复也不抛 IntegrityError。
    dedupe_key 为 None 的行不受该索引约束，仍按普通插入处理。
    """
    if not entries:
        return 0

    now = datetime.utcnow()
    rows = [
        {
            "user_id": entry["user_id"],
            "type": entry["type"],
            "title": entry["title"],
            "payload": json.dumps(entry.get("payload") or {}, ensure_ascii=False),
            "dedupe_key": entry.get("dedupe_key"),
            "read_at": entry.get("read_at"),
            "created_at": entry.get("created_at") or now,
        }
        for entry in entries
    ]

    dialect_name = getattr(getattr(db.get_bind(), "dialect", None), "name", "")
    if dialect_name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as dialect_insert
    elif dialect_name == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as dialect_insert
    else:
        # 本项目只用 PostgreSQL / SQLite；其它方言退回普通写入（无幂等保证）
        create_notifications(db, entries)
        return len(entries)

    statement = dialect_insert(Notification).values(rows)
    statement = statement.on_conflict_do_nothing(
        index_elements=["user_id", "dedupe_key"],
        index_where=text("dedupe_key IS NOT NULL"),
    )
    result = db.execute(statement)
    db.commit()
    return int(result.rowcount or 0)


def get_notification_by_id(db: Session, notification_id: int) -> Notification | None:
    return db.scalars(
        select(Notification).where(Notification.id == notification_id)
    ).first()


def get_notifications(
    db: Session,
    user_id: int,
    skip: int = 0,
    limit: int = 50,
    unread_only: bool = False,
) -> tuple[list[Notification], int]:
    """当前用户通知列表（创建时间倒序），返回 (items, total)。"""
    query = select(Notification).where(
        Notification.user_id == user_id,
        Notification.type != "feedback.reply.self",
    )
    if unread_only:
        query = query.where(Notification.read_at.is_(None))
    total = db.scalar(select(func.count()).select_from(query.subquery()))
    items = db.scalars(
        query.order_by(Notification.created_at.desc()).offset(skip).limit(limit)
    ).all()
    return items, total


def get_unread_notification_count(db: Session, user_id: int) -> int:
    return db.scalar(
        select(func.count())
        .select_from(Notification)
        .where(
            Notification.user_id == user_id,
            Notification.read_at.is_(None),
            Notification.type != "feedback.reply.self",
        )
    )


def mark_notification_read(db: Session, notification: Notification) -> Notification:
    """标记单条已读（幂等）。"""
    if notification.read_at is None:
        notification.read_at = datetime.utcnow()
        db.add(notification)
        db.commit()
        db.refresh(notification)
    return notification


def mark_all_notifications_read(db: Session, user_id: int) -> int:
    """标记当前用户全部通知已读，返回受影响行数。"""
    result = db.execute(
        update(Notification)
        .where(
            Notification.user_id == user_id,
            Notification.read_at.is_(None),
        )
        .values({"read_at": datetime.utcnow()}),
        execution_options={"synchronize_session": False},
    )
    db.commit()
    return result.rowcount


def delete_expired_notifications(db: Session, cutoff: datetime) -> int:
    """删除 read_at 早于 cutoff 的已读通知，返回受影响行数。"""
    result = db.execute(
        delete(Notification).where(
            Notification.read_at.isnot(None),
            Notification.read_at < cutoff,
        ),
        execution_options={"synchronize_session": False},
    )
    db.commit()
    return result.rowcount
