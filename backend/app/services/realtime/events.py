"""实时通知事件载荷构造（仅 type + 标识，客户端再 REST 拉取）。"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any


def _at() -> str:
    """UTC ISO-8601 时间戳（秒精度）。"""
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def job_updated_event(
    *,
    tool: str,
    job_id: str,
    user_id: int,
    status: str | None = None,
) -> dict[str, Any]:
    """任务状态/阶段变更通知；tool 标识业务工具。"""
    event: dict[str, Any] = {
        "type": "job.updated",
        "tool": tool,
        "job_id": job_id,
        "user_id": user_id,
        "at": _at(),
    }
    if status is not None:
        event["status"] = status
    return event


def job_terminal_event(
    *,
    tool: str,
    job_id: str,
    user_id: int,
    status: str,
) -> dict[str, Any]:
    """任务到达终态。"""
    return {
        "type": "job.terminal",
        "tool": tool,
        "job_id": job_id,
        "user_id": user_id,
        "status": status,
        "at": _at(),
    }


def tools_meta_updated_event() -> dict[str, Any]:
    """管理员变更工具元数据后的广播通知。"""
    return {
        "type": "tools_meta.updated",
        "at": _at(),
    }


def llm_config_updated_event() -> dict[str, Any]:
    """管理员变更模型服务配置后的广播通知；工具页应重新 GET /llm/status。"""
    return {
        "type": "llm_config.updated",
        "at": _at(),
    }


def permissions_updated_event(*, user_id: int) -> dict[str, Any]:
    """用户角色/权限变更通知；客户端应重新 GET /users/me。"""
    return {
        "type": "permissions.updated",
        "user_id": user_id,
        "at": _at(),
    }


def session_revoked_event(*, user_id: int, sid: str | None = None) -> dict[str, Any]:
    """会话吊销通知（token_version 已递增 / 会话已标记 revoked）；客户端应登出。

    sid 为被吊销会话的 jti；**省略该键**表示该用户全部会话被吊销。
    客户端比对 UserResponse.current_session_id：事件不含 sid（全局吊销）
    或 sid 等于本设备会话 id 时执行登出。
    """
    event: dict[str, Any] = {
        "type": "session.revoked",
        "user_id": user_id,
        "at": _at(),
    }
    if sid is not None:
        event["sid"] = sid
    return event


def user_status_updated_event(*, user_id: int, status: str) -> dict[str, Any]:
    """用户审批状态变更通知（定向推送目标用户）；客户端刷新 /users/me。"""
    return {
        "type": "user.status.updated",
        "user_id": user_id,
        "status": status,
        "at": _at(),
    }


def user_pending_event(*, user_id: int) -> dict[str, Any]:
    """新注册待审批通知（广播；管理员端据此刷新待审批计数）。

    注：hub 不区分角色推送，前端自行过滤处理。
    """
    return {
        "type": "user.pending",
        "user_id": user_id,
        "at": _at(),
    }


def notification_created_event(
    *, user_id: int, notification_type: str
) -> dict[str, Any]:
    """站内通知已创建（定向推送；客户端失效通知查询）。"""
    return {
        "type": "notification.created",
        "user_id": user_id,
        "notification_type": notification_type,
        "at": _at(),
    }
