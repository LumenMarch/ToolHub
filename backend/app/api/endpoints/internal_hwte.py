"""hwte-server 内部集成端点（服务间调用，HMAC 认证而非用户会话）。

hwte-server 的 ToolHub 插件用它做两件事：
  - GET  /api/v1/internal/hwte/summary          概览统计（用户/工具/今日审计/热门工具/工具目录）
  - POST /api/v1/internal/hwte/feedback-events  反馈回复事件 → 立即强制同步站内通知

认证：请求头 X-HWTE-Timestamp（unix 秒）+ X-HWTE-Signature（sha256=<hex>），
签名消息为 f"{timestamp}.{raw_body}"，密钥为 settings.HWTE_INTERNAL_SECRET，与
hwte-server 侧逐字节一致。未配置密钥时整个端点返回 503（不是放行）。
"""

from __future__ import annotations

import hashlib
import hmac
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api import deps
from app.core.config import settings
from app.crud.crud_audit_log import count_logs_since, count_tool_calls_by_action
from app.crud.crud_tool_meta import get_metas_map
from app.crud.crud_user import count_users, get_user_by_username
from app.models.tool_meta import ToolMeta
from app.models.user import USER_STATUS_PENDING, User
from app.seed import TOOL_CATALOG
from app.services.feedback_client import feedback_install_id
from app.services.feedback_sync import sync_feedback_reply_notifications

router = APIRouter()

# 「反馈有新回复」事件名（hwte-server 侧事件总线发出的事件名）
FEEDBACK_REPLIED_EVENT = "feedback.replied"
# 概览里的热门工具最多返回条数
TOP_TOOLS_LIMIT = 10


async def _verify_internal_signature(request: Request) -> None:
    """校验 hwte-server 内部调用的 HMAC-SHA256 签名与时间戳窗口。"""
    secret = settings.HWTE_INTERNAL_SECRET
    if not secret:
        # 未配置共享密钥：整体拒绝，避免「没配密钥就等于放行」
        raise HTTPException(
            status_code=503,
            detail="HWTE internal integration secret is not configured",
        )

    timestamp_str = request.headers.get("X-HWTE-Timestamp") or ""
    signature = request.headers.get("X-HWTE-Signature") or ""
    if not timestamp_str or not signature:
        raise HTTPException(status_code=401, detail="缺少内部调用签名头")
    try:
        timestamp = int(timestamp_str)
    except ValueError:
        raise HTTPException(status_code=401, detail="内部调用时间戳非法") from None
    if abs(int(time.time()) - timestamp) > settings.HWTE_INTERNAL_MAX_SKEW_SECONDS:
        raise HTTPException(status_code=401, detail="内部调用时间戳已过期")

    try:
        raw_body = (await request.body()).decode("utf-8")
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="请求体不是合法的 UTF-8") from None
    expected = (
        "sha256="
        + hmac.new(
            secret.encode("utf-8"),
            f"{timestamp_str}.{raw_body}".encode(),
            hashlib.sha256,
        ).hexdigest()
    )
    if not hmac.compare_digest(signature, expected):
        raise HTTPException(status_code=401, detail="内部调用签名不匹配")


class HwteSummaryTopTool(BaseModel):
    action: str
    count: int


class HwteCatalogTool(BaseModel):
    """工具目录项：hwte-server 侧用它同步工具清单（id + 显示名 + 启用状态）。"""

    id: str
    name: str
    enabled: bool = True


class HwteSummaryResponse(BaseModel):
    """概览统计（字段名与 hwte-server 的 ToolHub 插件契约一致，camelCase）。"""

    ok: bool = True
    totalUsers: int
    activeUsers7d: int
    pendingUsers: int
    totalTools: int
    auditLogsToday: int
    topTools: list[HwteSummaryTopTool]
    tools: list[HwteCatalogTool]


class HwteFeedbackEventPayload(BaseModel):
    """hwte-server 事件总线推来的反馈事件（无事件名以外的字段也允许）。"""

    event: str
    appId: str = "toolhub"
    feedbackId: str = ""
    replyId: str = ""
    installId: str = ""
    username: str = ""
    status: str = ""
    statusFrom: str = ""
    statusTo: str = ""
    hasBody: bool = False
    at: str = ""


def _build_catalog_tools(metas: dict[str, ToolMeta]) -> list[HwteCatalogTool]:
    """工具目录：seed.TOOL_CATALOG 为骨架，ToolMeta 覆盖层提供名称/启用/排序。

    目录内但还没有 ToolMeta 行的工具同样下发（默认启用、按目录顺序），
    这样 hwte-server 第一次拉概览就能拿到完整清单；
    存量库里目录之外的历史 ToolMeta 行追加在后面（防御性，避免漏掉管理员
    手工登记过的工具）。
    """
    ordered = sorted(
        enumerate(TOOL_CATALOG),
        key=lambda item: (
            metas[item[1][0]].sort_order if item[1][0] in metas else item[0],
            item[0],
        ),
    )
    tools: list[HwteCatalogTool] = []
    for _, (tool_id, default_name) in ordered:
        meta = metas.get(tool_id)
        name = (meta.custom_name or "").strip() if meta is not None else ""
        tools.append(
            HwteCatalogTool(
                id=tool_id,
                name=name or default_name,
                enabled=bool(meta.enabled) if meta is not None else True,
            )
        )

    known_ids = {tool_id for tool_id, _ in TOOL_CATALOG}
    extras = sorted(
        (
            meta
            for tool_id, meta in metas.items()
            if tool_id and tool_id not in known_ids
        ),
        key=lambda meta: (meta.sort_order, meta.tool_id),
    )
    tools.extend(
        HwteCatalogTool(
            id=meta.tool_id,
            name=(meta.custom_name or "").strip() or meta.tool_id,
            enabled=bool(meta.enabled),
        )
        for meta in extras
    )
    return tools


@router.get("/summary", dependencies=[Depends(_verify_internal_signature)])
def get_summary(
    days: int = Query(default=7, ge=1, le=90),
    db: Session = Depends(deps.get_db),
) -> HwteSummaryResponse:
    """概览统计：用户数、7 日活跃、待审批、工具数、今日审计、热门工具与工具目录。"""
    now = datetime.now(UTC)
    seven_days_ago = now - timedelta(days=7)
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)

    total_users = count_users(db) or 0
    active_users_7d = (
        db.scalar(
            select(func.count())
            .select_from(User)
            .where(
                User.last_login_at.isnot(None),
                User.last_login_at >= seven_days_ago,
            )
        )
        or 0
    )
    pending_users = (
        db.scalar(
            select(func.count())
            .select_from(User)
            .where(User.status == USER_STATUS_PENDING)
        )
        or 0
    )
    total_tools = db.scalar(select(func.count()).select_from(ToolMeta)) or 0
    audit_logs_today = count_logs_since(db, today_start) or 0
    rows = count_tool_calls_by_action(db, since=now - timedelta(days=days))
    top_tools = [
        HwteSummaryTopTool(action=str(action), count=int(count))
        for action, count in rows[:TOP_TOOLS_LIMIT]
    ]
    catalog_tools = _build_catalog_tools(get_metas_map(db))

    return HwteSummaryResponse(
        totalUsers=int(total_users),
        activeUsers7d=int(active_users_7d),
        pendingUsers=int(pending_users),
        totalTools=int(total_tools),
        auditLogsToday=int(audit_logs_today),
        topTools=top_tools,
        tools=catalog_tools,
    )


def _resolve_feedback_user(
    db: Session, payload: HwteFeedbackEventPayload
) -> User | None:
    """按用户名（优先）或 installId 找到反馈工单归属的 ToolHub 用户。

    installId 由 feedback_install_id 依 SECRET_KEY 计算，只能逐用户比对，
    无法走 SQL 条件；先用 username 精确定位，缺用户名时才遍历活跃用户。
    """
    username = payload.username.strip()
    install_id = payload.installId.strip()
    if username:
        user = get_user_by_username(db, username=username)
        if user is None:
            return None
        # 同时带了 installId 就复核一遍：用户名被复用时不把通知发给新人
        if install_id and feedback_install_id(user) != install_id:
            return None
        return user
    if not install_id:
        return None
    candidates = db.scalars(select(User).where(User.is_active.is_(True))).all()
    for candidate in candidates:
        if feedback_install_id(candidate) == install_id:
            return candidate
    return None


@router.post("/feedback-events", dependencies=[Depends(_verify_internal_signature)])
def receive_feedback_event(
    payload: HwteFeedbackEventPayload,
    db: Session = Depends(deps.get_db),
) -> dict[str, Any]:
    """接收 hwte-server 反馈事件：feedback.replied 时立即强制同步站内通知。"""
    if payload.event != FEEDBACK_REPLIED_EVENT:
        return {"ok": True, "ignored": True}

    user = _resolve_feedback_user(db, payload)
    if user is None:
        return {"ok": True, "matched": False, "synced": 0}

    synced = sync_feedback_reply_notifications(db, user, force=True)
    return {"ok": True, "matched": True, "synced": synced}
