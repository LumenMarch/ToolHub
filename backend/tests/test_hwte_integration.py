"""hwte-server 集成测试：子路径前缀、HMAC 内部端点、反馈回复强制同步。

本文件全程使用内存 SQLite，不依赖 PostgreSQL（覆盖 conftest 的 PG 隔离夹具），
因此可以在没有数据库的机器上单独跑：
    uv run pytest tests/test_hwte_integration.py -q
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from cachetools import TTLCache
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.requests import Request
from starlette.responses import Response

import app.models  # noqa: F401 - 确保全部模型注册到 Base.metadata
from app.api import deps
from app.api.endpoints import auth as auth_endpoints
from app.api.endpoints import internal_hwte
from app.api.endpoints import upload as upload_endpoints
from app.core.config import Settings, settings
from app.crud.crud_notification import create_notifications_idempotent
from app.db.base_class import Base
from app.main import app
from app.models.audit_log import AuditLog
from app.models.notification import Notification
from app.models.tool_meta import ToolMeta
from app.models.user import USER_STATUS_APPROVED, USER_STATUS_PENDING, User
from app.seed import TOOL_CATALOG, TOOL_IDS
from app.services import feedback_sync
from app.services.feedback_client import feedback_install_id

HMAC_SECRET = "hwte-shared-secret"
SUMMARY_URL = "/api/v1/internal/hwte/summary"
FEEDBACK_EVENTS_URL = "/api/v1/internal/hwte/feedback-events"


@pytest.fixture(autouse=True)
def _isolate_state():
    """覆盖 conftest 的 PostgreSQL 隔离夹具：本文件只用内存 SQLite。"""
    yield


@pytest.fixture
def sqlite_db():
    """内存 SQLite 会话（StaticPool：同一连接，多线程共享）。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    session = session_factory()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


@pytest.fixture
def client(sqlite_db):
    """把 FastAPI 的 get_db 依赖换成内存 SQLite，避免连 PostgreSQL。"""

    def _override_get_db():
        yield sqlite_db

    app.dependency_overrides[deps.get_db] = _override_get_db
    try:
        # 不用 with：不触发 lifespan（启动会连 DB / Redis 并引导初始管理员）
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(deps.get_db, None)


@pytest.fixture(autouse=True)
def _reset_feedback_sync_state():
    """清掉 feedback_sync 的进程级节流表，保证用例间互不影响。"""
    feedback_sync._last_sync.clear()
    yield
    feedback_sync._last_sync.clear()


# ----------------------------------------------------------------- 辅助函数


def _sign_headers(
    secret: str,
    body: str = "",
    *,
    timestamp: int | None = None,
) -> dict[str, str]:
    """按 hwte-server 的约定签名：sha256=hex(HMAC(secret, f"{ts}.{body}"))。"""
    ts = str(int(time.time()) if timestamp is None else timestamp)
    digest = hmac.new(
        secret.encode("utf-8"),
        f"{ts}.{body}".encode(),
        hashlib.sha256,
    ).hexdigest()
    return {"X-HWTE-Timestamp": ts, "X-HWTE-Signature": f"sha256={digest}"}


def _make_request(path: str, headers: dict[str, str] | None = None) -> Request:
    raw_headers = [
        (key.lower().encode("latin-1"), value.encode("latin-1"))
        for key, value in (headers or {}).items()
    ]
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": path,
            "headers": raw_headers,
            "query_string": b"",
        }
    )


def _create_user(
    db,
    username: str,
    *,
    status: str = USER_STATUS_APPROVED,
    last_login_at: datetime | None = None,
    is_active: bool = True,
) -> User:
    user = User(
        username=username,
        hashed_password="not-a-real-hash",
        status=status,
        is_active=is_active,
        last_login_at=last_login_at,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _ticket(reply_id: str = "reply-1", body: str = "已处理") -> dict[str, Any]:
    return {
        "id": "fb-1",
        "title": "反馈工单",
        "status": "open",
        "replies": [
            {
                "id": reply_id,
                "authorRole": "admin",
                "author": "hwte-admin",
                "body": body,
                "createdAt": "2026-01-01T00:00:00Z",
            }
        ],
    }


# ------------------------------------------------------- 1. PUBLIC_BASE_PATH


def test_public_base_path_normalization(monkeypatch):
    cases = {
        "": "",
        "/": "",
        "tool": "/tool",
        "/tool/": "/tool",
        "  /tool/  ": "/tool",
        "a/b": "/a/b",
    }
    for raw, expected in cases.items():
        monkeypatch.setenv("PUBLIC_BASE_PATH", raw)
        assert Settings(_env_file=None).PUBLIC_BASE_PATH == expected, raw


@pytest.mark.parametrize("raw", ["../etc", "/../tool", "tu b", "/tool /x"])
def test_public_base_path_rejects_invalid(monkeypatch, raw: str):
    monkeypatch.setenv("PUBLIC_BASE_PATH", raw)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


# --------------------------------------------- 2. 前缀在 Cookie / tus 上的生效


def test_public_api_prefix_default_and_subpath(monkeypatch):
    monkeypatch.setenv("PUBLIC_BASE_PATH", "")
    assert Settings(_env_file=None).public_api_prefix == "/api/v1"
    monkeypatch.setenv("PUBLIC_BASE_PATH", "/tool")
    assert Settings(_env_file=None).public_api_prefix == "/tool/api/v1"


def test_session_cookie_path_follows_public_base_path(monkeypatch):
    monkeypatch.setattr(settings, "PUBLIC_BASE_PATH", "")
    root_cookie = Response()
    auth_endpoints._set_session_cookie(root_cookie, "token")
    assert "Path=/api/v1" in root_cookie.headers["set-cookie"]

    monkeypatch.setattr(settings, "PUBLIC_BASE_PATH", "/tool")
    tool_cookie = Response()
    auth_endpoints._set_session_cookie(tool_cookie, "token")
    set_cookie = tool_cookie.headers["set-cookie"]
    assert "Path=/tool/api/v1" in set_cookie
    # 与宿主站点（hwte-server）的 Cookie 作用域隔离
    assert "Path=/;" not in set_cookie


def test_tus_location_header_follows_public_base_path(monkeypatch):
    monkeypatch.setattr(
        upload_endpoints.store,
        "create",
        lambda *_args, **_kwargs: "up-123",
    )
    user = SimpleNamespace(id=7)

    monkeypatch.setattr(settings, "PUBLIC_BASE_PATH", "")
    response = asyncio.run(
        upload_endpoints.tus_create(
            _make_request("/api/v1/upload/tus", {"Upload-Length": "12"}),
            current_user=user,
        )
    )
    assert response.headers["location"] == "/api/v1/upload/tus/up-123"

    monkeypatch.setattr(settings, "PUBLIC_BASE_PATH", "/tool")
    response = asyncio.run(
        upload_endpoints.tus_create(
            _make_request("/api/v1/upload/tus", {"Upload-Length": "12"}),
            current_user=user,
        )
    )
    assert response.headers["location"] == "/tool/api/v1/upload/tus/up-123"


# ------------------------------------------------------ 3. HMAC 签名校验


def test_internal_endpoint_returns_503_when_secret_unset(client, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", "")
    response = client.get(SUMMARY_URL, headers=_sign_headers("whatever"))
    assert response.status_code == 503
    assert response.json()["detail"] == (
        "HWTE internal integration secret is not configured"
    )


def test_internal_endpoint_rejects_missing_headers(client, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    assert client.get(SUMMARY_URL).status_code == 401
    # 只带时间戳、缺签名同样拒绝
    headers = _sign_headers(HMAC_SECRET)
    headers.pop("X-HWTE-Signature")
    assert client.get(SUMMARY_URL, headers=headers).status_code == 401


def test_internal_endpoint_rejects_bad_signature(client, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    headers = _sign_headers("another-secret")
    assert client.get(SUMMARY_URL, headers=headers).status_code == 401
    # 非数值时间戳
    headers = {"X-HWTE-Timestamp": "not-a-number", "X-HWTE-Signature": "sha256=x"}
    assert client.get(SUMMARY_URL, headers=headers).status_code == 401


def test_internal_endpoint_rejects_stale_timestamp(client, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    stale = int(time.time()) - settings.HWTE_INTERNAL_MAX_SKEW_SECONDS - 60
    response = client.get(
        SUMMARY_URL, headers=_sign_headers(HMAC_SECRET, timestamp=stale)
    )
    assert response.status_code == 401


def test_internal_endpoint_accepts_valid_signature(client, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    response = client.get(SUMMARY_URL, headers=_sign_headers(HMAC_SECRET))
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True


# ------------------------------------------------------ 4. feedback-events


def test_feedback_event_matches_username_and_install_id(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    user = _create_user(sqlite_db, "alice")
    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {"ok": True, "items": [_ticket()]},
    )

    payload = {
        "event": "feedback.replied",
        "appId": "toolhub",
        "feedbackId": "fb-1",
        "replyId": "reply-1",
        "installId": feedback_install_id(user),
        "username": "alice",
    }
    body = json.dumps(payload)
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "matched": True, "synced": 1}
    notifications = sqlite_db.scalars(
        select(Notification).where(Notification.user_id == user.id)
    ).all()
    assert len(notifications) == 1
    assert notifications[0].type == "feedback.reply"


def test_feedback_event_matches_install_id_only(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    user = _create_user(sqlite_db, "bob")
    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {"ok": True, "items": [_ticket("reply-9")]},
    )

    body = (
        '{"event":"feedback.replied","installId":"' + feedback_install_id(user) + '"}'
    )
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "matched": True, "synced": 1}


def test_feedback_event_unknown_user_returns_not_matched(
    client, sqlite_db, monkeypatch
):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    body = '{"event":"feedback.replied","username":"ghost","installId":"deadbeef"}'
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "matched": False, "synced": 0}


def test_feedback_event_rejects_mismatched_install_id(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    _create_user(sqlite_db, "carol")
    body = '{"event":"feedback.replied","username":"carol","installId":"wrong-install"}'
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "matched": False, "synced": 0}


def test_feedback_event_ignores_unknown_event_type(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    user = _create_user(sqlite_db, "dave")
    body = (
        '{"event":"feedback.created","username":"dave","installId":"'
        + (feedback_install_id(user))
        + '"}'
    )
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "ignored": True}


def test_feedback_event_forces_sync_past_throttle(client, sqlite_db, monkeypatch):
    """节流窗口内也要立刻同步（force=True），这正是实时推送的关键。"""
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    user = _create_user(sqlite_db, "erin")
    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {"ok": True, "items": [_ticket("reply-42")]},
    )
    # 模拟 1 秒前刚轮询过：非 force 调用此刻必定被节流
    feedback_sync._last_sync[int(user.id)] = time.monotonic() - 1.0

    body = '{"event":"feedback.replied","username":"erin"}'
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "matched": True, "synced": 1}


def test_feedback_event_passes_force_flag(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    _create_user(sqlite_db, "frank")
    calls: list[bool] = []

    def _spy(_db, _user, *, force: bool = False) -> int:
        calls.append(force)
        return 3

    monkeypatch.setattr(internal_hwte, "sync_feedback_reply_notifications", _spy)

    body = '{"event":"feedback.replied","username":"frank"}'
    headers = {**_sign_headers(HMAC_SECRET, body), "Content-Type": "application/json"}
    response = client.post(FEEDBACK_EVENTS_URL, content=body, headers=headers)

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "matched": True, "synced": 3}
    assert calls == [True]


# ------------------------------------------------------------ 5. summary


def test_summary_returns_expected_schema(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    now = datetime.now(UTC).replace(tzinfo=None)
    _create_user(sqlite_db, "active", last_login_at=now - timedelta(days=1))
    _create_user(sqlite_db, "pending", status=USER_STATUS_PENDING)

    sqlite_db.add_all(
        [ToolMeta(tool_id=f"tool-{i}", enabled=True, sort_order=i) for i in range(3)]
    )
    sqlite_db.add_all(
        [
            AuditLog(action="tool.tt_time.analyze", created_at=now),
            AuditLog(action="tool.tt_time.analyze", created_at=now),
            AuditLog(
                action="tool.tt_time.analyze", created_at=now - timedelta(days=30)
            ),
            AuditLog(action="user.login", created_at=now),
        ]
    )
    sqlite_db.commit()

    response = client.get(SUMMARY_URL, headers=_sign_headers(HMAC_SECRET))
    assert response.status_code == 200, response.text
    body = response.json()

    # 工具目录单独断言（见下方工具目录用例），这里只校验其它字段严格不变
    tools = body.pop("tools")
    assert body == {
        "ok": True,
        "totalUsers": 2,
        "activeUsers7d": 1,
        "pendingUsers": 1,
        "totalTools": 3,
        # 今日全部审计日志（两条 tt_time 调用 + 一条登录），30 天前那条不计
        "auditLogsToday": 3,
        # 30 天前那条不在 days=7 窗口内
        "topTools": [{"action": "tool.tt_time.analyze", "count": 2}],
    }
    # 目录骨架 11 条 + 存量库里目录外的 3 条 ToolMeta（防漏）
    assert [tool["id"] for tool in tools] == [*TOOL_IDS, "tool-0", "tool-1", "tool-2"]


def test_summary_caps_top_tools_at_ten(client, sqlite_db, monkeypatch):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    now = datetime.now(UTC).replace(tzinfo=None)
    logs: list[AuditLog] = []
    for i in range(12):
        logs.extend(
            AuditLog(action=f"tool.t{i}.run", created_at=now) for _ in range(i + 1)
        )
    sqlite_db.add_all(logs)
    sqlite_db.commit()

    response = client.get(f"{SUMMARY_URL}?days=30", headers=_sign_headers(HMAC_SECRET))
    assert response.status_code == 200, response.text
    top_tools = response.json()["topTools"]
    assert len(top_tools) == 10
    # 按调用次数降序，取前 10
    assert top_tools[0] == {"action": "tool.t11.run", "count": 12}
    assert [item["count"] for item in top_tools] == list(range(12, 2, -1))


@pytest.mark.parametrize("days", [0, 91])
def test_summary_validates_days_range(client, monkeypatch, days: int):
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    response = client.get(
        f"{SUMMARY_URL}?days={days}", headers=_sign_headers(HMAC_SECRET)
    )
    assert response.status_code == 422


# ------------------------------- 6. sync_feedback_reply_notifications(force=)


def test_force_sync_bypasses_throttle_and_dedups(sqlite_db, monkeypatch):
    user = _create_user(sqlite_db, "grace")
    tickets: list[dict[str, Any]] = [_ticket("reply-1")]
    calls: list[str] = []

    def _fake_fetch(fetched_user, limit=50, *, timeout=None):
        calls.append(fetched_user.username)
        return {"ok": True, "items": list(tickets)}

    monkeypatch.setattr(feedback_sync, "fetch_feedback_mine", _fake_fetch)

    # 首次同步：写入 1 条通知
    assert feedback_sync.sync_feedback_reply_notifications(sqlite_db, user) == 1
    assert len(calls) == 1

    # 15 秒内非 force 调用：被节流，不请求上游
    assert feedback_sync.sync_feedback_reply_notifications(sqlite_db, user) == 0
    assert len(calls) == 1

    # force：绕过节流重新拉取，但同一 reply 已通知过 → 不重复写通知
    assert (
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)
        == 0
    )
    assert len(calls) == 2
    assert len(_notifications_of(sqlite_db, user)) == 1

    # 新回复到达后 force：仍然只补写新增的那条
    tickets.append(_ticket("reply-2", body="补充回复"))
    assert (
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)
        == 1
    )
    assert len(calls) == 3
    assert len(_notifications_of(sqlite_db, user)) == 2


def test_force_sync_is_idempotent_on_repeated_events(sqlite_db, monkeypatch):
    user = _create_user(sqlite_db, "heidi")
    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {"ok": True, "items": [_ticket("reply-7")]},
    )

    for _ in range(3):
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)

    notifications = _notifications_of(sqlite_db, user)
    assert len(notifications) == 1
    assert notifications[0].type == "feedback.reply"


def _notifications_of(db, user: User) -> list[Notification]:
    return list(
        db.scalars(select(Notification).where(Notification.user_id == user.id)).all()
    )


# ------------------------------- 7. 有界并发：锁分片 + TTLCache 节流表 (1A)


def test_user_sync_lock_uses_fixed_stripes():
    """按用户的串行锁分片到固定条带：用户再多，锁表也不增长。"""
    assert feedback_sync.USER_LOCK_STRIPE_COUNT == 64
    assert len(feedback_sync._USER_LOCK_STRIPES) == 64
    # 旧的按用户建锁的 dict 已删除（它随用户数无界增长）
    assert not hasattr(feedback_sync, "_user_locks")

    stripes = feedback_sync._USER_LOCK_STRIPES
    for user_id in range(1000):
        assert feedback_sync._user_sync_lock(user_id) is stripes[user_id % 64]

    # 200 个不同用户只落到 64 把锁上：不同用户共享分片，不新建锁对象
    locks = {id(feedback_sync._user_sync_lock(uid)) for uid in range(200)}
    assert len(locks) == 64


def test_last_sync_cache_is_bounded():
    """节流表是 TTLCache：容量与 TTL 都有上限，不会随用户数无界增长。"""
    cache = feedback_sync._last_sync
    assert isinstance(cache, TTLCache)
    assert feedback_sync.SYNC_CACHE_MAXSIZE == 2048
    assert cache.maxsize == feedback_sync.SYNC_CACHE_MAXSIZE
    assert cache.ttl == feedback_sync.SYNC_MIN_INTERVAL_SECONDS

    now = time.monotonic()
    total = feedback_sync.SYNC_CACHE_MAXSIZE + 500
    for user_id in range(total):
        cache[user_id] = now
    # 超出容量按 LRU 淘汰：条目数收敛在 maxsize，最近写入的仍可命中
    assert len(cache) <= feedback_sync.SYNC_CACHE_MAXSIZE
    assert cache.get(total - 1) == now


def test_last_sync_cache_expires_by_ttl(sqlite_db, monkeypatch):
    """TTL 到期的条目自动失效：越过节流窗口后重新请求上游。"""
    user = _create_user(sqlite_db, "ttl-user")
    fetches: list[int] = []

    def _fake_fetch(fetched_user, limit=50, *, timeout=None):
        fetches.append(int(fetched_user.id))
        return {"ok": True, "items": []}

    monkeypatch.setattr(feedback_sync, "fetch_feedback_mine", _fake_fetch)

    # 用可控时钟驱动 TTL（缓存里的值仍是真实 monotonic 时间，节流算术不变）
    clock = {"now": 1000.0}
    cache: TTLCache[int, float] = TTLCache(
        maxsize=feedback_sync.SYNC_CACHE_MAXSIZE,
        ttl=feedback_sync.SYNC_MIN_INTERVAL_SECONDS,
        timer=lambda: clock["now"],
    )
    monkeypatch.setattr(feedback_sync, "_last_sync", cache)

    # 首次同步：写节流表 + 请求上游
    assert feedback_sync.sync_feedback_reply_notifications(sqlite_db, user) == 0
    assert len(fetches) == 1
    assert len(cache) == 1

    # 节流窗口内：命中节流，不再请求上游
    assert feedback_sync.sync_feedback_reply_notifications(sqlite_db, user) == 0
    assert len(fetches) == 1

    # 时钟越过 TTL：条目自动淘汰，下一次同步重新请求上游
    clock["now"] += feedback_sync.SYNC_MIN_INTERVAL_SECONDS + 1
    assert len(cache) == 0
    assert feedback_sync.sync_feedback_reply_notifications(sqlite_db, user) == 0
    assert len(fetches) == 2
    assert len(cache) == 1


# ---------------------------- 8. DB 级幂等写入：跨 worker 不重复 (1C)


def _entry(user_id: int, reply_id: str, **extra: Any) -> dict[str, Any]:
    return {
        "user_id": user_id,
        "type": "feedback.reply",
        "title": f"回复 {reply_id}",
        "payload": {"reply_id": reply_id},
        "dedupe_key": feedback_sync.feedback_reply_dedupe_key(reply_id),
        **extra,
    }


def _spy_publish(monkeypatch) -> list[dict[str, Any]]:
    """拦下实时推送，记录每次 publish 的事件。"""
    published: list[dict[str, Any]] = []

    def _publish(event, *, user_id=None):
        published.append({"event": event, "user_id": user_id})

    monkeypatch.setattr(feedback_sync.realtime_hub, "publish", _publish)
    return published


def test_create_notifications_idempotent_empty_entries(sqlite_db):
    assert create_notifications_idempotent(sqlite_db, []) == 0


def test_create_notifications_idempotent_dedupes_by_user_and_key(sqlite_db):
    """同 (user_id, dedupe_key) 重复写只落一行：返回 1 然后 0，不抛 IntegrityError。"""
    alice = _create_user(sqlite_db, "alice")
    bob = _create_user(sqlite_db, "bob")
    entry = _entry(int(alice.id), "reply-1")

    assert create_notifications_idempotent(sqlite_db, [entry]) == 1
    # 重复写：被部分唯一索引挡下，静默跳过
    assert create_notifications_idempotent(sqlite_db, [entry]) == 0
    # 同一批次内的重复 key 也只落一行
    assert create_notifications_idempotent(sqlite_db, [entry, entry]) == 0

    # 不同用户的同名 dedupe_key 互不影响（各自都要收到通知）
    assert (
        create_notifications_idempotent(sqlite_db, [_entry(int(bob.id), "reply-1")])
        == 1
    )

    rows = sqlite_db.scalars(select(Notification)).all()
    assert len(rows) == 2
    assert {(row.user_id, row.dedupe_key) for row in rows} == {
        (int(alice.id), "feedback.reply:reply-1"),
        (int(bob.id), "feedback.reply:reply-1"),
    }


def test_create_notifications_idempotent_rowcount_counts_new_rows_only(sqlite_db):
    """混合批次（部分冲突、部分新增）：rowcount 只计真正插入的行。"""
    user = _create_user(sqlite_db, "mixed")
    user_id = int(user.id)

    assert (
        create_notifications_idempotent(
            sqlite_db, [_entry(user_id, "a"), _entry(user_id, "b")]
        )
        == 2
    )
    # a、b 已存在（跳过），c、d 新增 → 返回 2
    assert (
        create_notifications_idempotent(
            sqlite_db,
            [
                _entry(user_id, "a"),
                _entry(user_id, "c"),
                _entry(user_id, "b"),
                _entry(user_id, "d"),
            ],
        )
        == 2
    )
    assert len(_notifications_of(sqlite_db, user)) == 4


def test_create_notifications_idempotent_allows_null_dedupe_keys(sqlite_db):
    """dedupe_key 为空的行不受部分唯一索引约束（历史数据与普通通知）。"""
    user = _create_user(sqlite_db, "nulls")
    entries = [
        {
            "user_id": int(user.id),
            "type": "user.pending",
            "title": "待审批",
            "payload": {},
        },
        {
            "user_id": int(user.id),
            "type": "user.pending",
            "title": "待审批",
            "payload": {},
        },
    ]

    assert create_notifications_idempotent(sqlite_db, entries) == 2
    assert create_notifications_idempotent(sqlite_db, entries) == 2

    rows = _notifications_of(sqlite_db, user)
    assert len(rows) == 4
    assert all(row.dedupe_key is None for row in rows)


def test_sync_publishes_only_for_newly_inserted_rows(sqlite_db, monkeypatch):
    """两个 worker 同时同步：预检查都没命中时，DB 唯一索引兜底，只推一次事件。"""
    user = _create_user(sqlite_db, "ivan")
    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {"ok": True, "items": [_ticket("reply-race")]},
    )
    # 模拟跨 worker 竞态：两边各自读到空的已有 reply 集合
    monkeypatch.setattr(feedback_sync, "_existing_reply_ids", lambda _db, _uid: set())
    published = _spy_publish(monkeypatch)

    assert (
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)
        == 1
    )
    assert (
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)
        == 0
    )

    notifications = _notifications_of(sqlite_db, user)
    assert len(notifications) == 1
    assert notifications[0].dedupe_key == "feedback.reply:reply-race"
    assert notifications[0].type == "feedback.reply"
    # 只有插入成功的那次推送了实时事件
    assert len(published) == 1


def test_mark_feedback_reply_seen_is_idempotent(sqlite_db, monkeypatch):
    """自己刚提交的回复标记两次也只落一行，且不会在同步时变成提醒。"""
    user = _create_user(sqlite_db, "judy")
    for _ in range(2):
        feedback_sync.mark_feedback_reply_seen(
            sqlite_db,
            user_id=int(user.id),
            ticket_id="fb-1",
            reply_id="reply-self",
        )

    markers = _notifications_of(sqlite_db, user)
    assert len(markers) == 1
    assert markers[0].type == "feedback.reply.self"
    assert markers[0].dedupe_key == feedback_sync.feedback_reply_dedupe_key(
        "reply-self"
    )
    assert markers[0].read_at is not None

    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {"ok": True, "items": [_ticket("reply-self")]},
    )
    assert (
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)
        == 0
    )
    assert len(_notifications_of(sqlite_db, user)) == 1


def test_legacy_null_dedupe_rows_still_deduped_by_payload(sqlite_db, monkeypatch):
    """历史行 dedupe_key 为 NULL：仍按 payload.reply_id 去重，且多行并存不报错。"""
    user = _create_user(sqlite_db, "kate")
    sqlite_db.add_all(
        [
            Notification(
                user_id=user.id,
                type="feedback.reply",
                title="旧通知 A",
                payload=json.dumps({"reply_id": "reply-1"}),
            ),
            Notification(
                user_id=user.id,
                type="feedback.reply",
                title="旧通知 B",
                payload=json.dumps({"reply_id": "reply-2"}),
            ),
        ]
    )
    sqlite_db.commit()
    # 部分唯一索引不约束 NULL：同用户的多条历史行合法共存
    legacy = _notifications_of(sqlite_db, user)
    assert len(legacy) == 2
    assert all(row.dedupe_key is None for row in legacy)

    monkeypatch.setattr(
        feedback_sync,
        "fetch_feedback_mine",
        lambda *_args, **_kwargs: {
            "ok": True,
            "items": [
                _ticket("reply-1"),
                _ticket("reply-2"),
                _ticket("reply-3"),
            ],
        },
    )
    # reply-1 / reply-2 由 _existing_reply_ids 按 payload 命中；只补写 reply-3
    assert (
        feedback_sync.sync_feedback_reply_notifications(sqlite_db, user, force=True)
        == 1
    )

    rows = _notifications_of(sqlite_db, user)
    assert len(rows) == 3
    assert {json.loads(row.payload)["reply_id"] for row in rows} == {
        "reply-1",
        "reply-2",
        "reply-3",
    }


# ------------------------------ 9. 内部概览：规范工具目录 (2B)


def test_summary_exposes_tool_catalog_with_meta_overrides(
    client, sqlite_db, monkeypatch
):
    """概览下发 seed.TOOL_CATALOG，并叠加 ToolMeta 的名称/启用/排序覆盖。"""
    monkeypatch.setattr(settings, "HWTE_INTERNAL_SECRET", HMAC_SECRET)
    sqlite_db.add_all(
        [
            ToolMeta(
                tool_id="qrcode",
                enabled=False,
                sort_order=99,
                custom_name="  扫码工具  ",
            ),
            ToolMeta(tool_id="box-plot", enabled=True, sort_order=-5),
            ToolMeta(
                tool_id="legacy-tool",
                enabled=True,
                sort_order=3,
                custom_name="历史工具",
            ),
        ]
    )
    sqlite_db.commit()

    response = client.get(SUMMARY_URL, headers=_sign_headers(HMAC_SECRET))
    assert response.status_code == 200, response.text
    tools = response.json()["tools"]

    by_id = {tool["id"]: tool for tool in tools}
    # 目录骨架 + 目录之外的存量 ToolMeta（防御性追加，不漏工具）
    assert set(by_id) == {*TOOL_IDS, "legacy-tool"}
    # custom_name 覆盖（两端空白被 strip）
    assert by_id["qrcode"] == {"id": "qrcode", "name": "扫码工具", "enabled": False}
    # 只有 enabled/sort_order 覆盖时，名字回落到目录默认显示名
    assert by_id["box-plot"] == {"id": "box-plot", "name": "箱线图", "enabled": True}
    # 没有 ToolMeta 行的工具也下发：默认显示名 + 默认启用
    assert by_id["tt-time"] == {
        "id": "tt-time",
        "name": "测试时间分析",
        "enabled": True,
    }
    assert by_id["legacy-tool"] == {
        "id": "legacy-tool",
        "name": "历史工具",
        "enabled": True,
    }

    # sort_order 生效：-5 排最前，未覆盖的按目录顺序，99 垫底，目录外的追加最后
    assert [tool["id"] for tool in tools] == [
        "box-plot",
        "asset-comparison",
        "attendance-organizer",
        "atlas-merge",
        "cpk-charts",
        "en-zh-translate",
        "image-to-pdf",
        "tt-time",
        "retest-rate",
        "format-convert",
        "qrcode",
        "legacy-tool",
    ]


def test_tool_catalog_matches_frontend_tools_config():
    """后端 TOOL_CATALOG 与前端 tools.ts 的 (id, name) 集合保持一致（防漂移）。"""
    tools_ts = (
        Path(__file__).resolve().parents[2] / "frontend" / "src" / "config" / "tools.ts"
    )
    if not tools_ts.exists():
        pytest.skip("前端源码不在当前检出中")

    # toolsConfig 里每个条目按 id → name 顺序各出现一次（4 空格缩进）
    fields = re.findall(
        r"^ {4}(id|name): '([^']*)',$", tools_ts.read_text(encoding="utf-8"), re.M
    )
    frontend: dict[str, str] = {}
    for index in range(0, len(fields) - 1, 2):
        (key, tool_id), (next_key, tool_name) = fields[index : index + 2]
        if key == "id" and next_key == "name":
            frontend[tool_id] = tool_name

    assert frontend == dict(TOOL_CATALOG)
