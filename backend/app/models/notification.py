"""通知中心模型 — 站内通知（WebSocket 事件仅通知，REST 拉取详情）。

WebSocket 事件只负责提醒客户端"有新通知/状态变更"，
通知详情统一走 GET /notifications 读取；本表是通知的持久化真相源。
"""

from datetime import datetime

from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)

from app.db.base_class import Base


class Notification(Base):
    __tablename__ = "notifications"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # 事件类型（与 WS 事件 type 对齐：user.status.updated / user.pending / job.terminal）
    type = Column(String, nullable=False)
    title = Column(String, nullable=False)
    # JSON 字符串；API 返回时解析为对象
    payload = Column(Text, nullable=False, default="{}")
    # 幂等写入键（如 feedback.reply:<reply_id>）：同一用户同一 key 只允许一行。
    # 历史行为 NULL，不受下列部分唯一索引约束。
    dedupe_key = Column(String(128), nullable=True)
    read_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)

    # 部分唯一索引：只约束 dedupe_key 非空的行，历史数据（NULL）零风险。
    # PostgreSQL 与 SQLite 都支持 WHERE 子句的（部分）唯一索引，故两方言各声明一份，
    # 让 Base.metadata.create_all（测试用 SQLite）与线上 PG 的索引语义完全一致。
    __table_args__ = (
        Index(
            "uq_notifications_user_dedupe_key",
            "user_id",
            "dedupe_key",
            unique=True,
            postgresql_where=text("dedupe_key IS NOT NULL"),
            sqlite_where=text("dedupe_key IS NOT NULL"),
        ),
    )
