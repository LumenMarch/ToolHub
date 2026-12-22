import asyncio
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta
from pathlib import Path

import redis as redis_lib
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from loguru import logger
from sqlalchemy import text
from starlette.formparsers import MultiPartParser

from app.api.api_router import api_router
from app.core.config import settings
from app.core.constants import MAX_UPLOAD_BYTES
from app.db.locks import advisory_lock
from app.db.session import SessionLocal
from app.services.en_zh_translate_document import (
    cleanup_expired_document_jobs,
    shutdown_document_jobs,
    start_document_jobs,
)

# 单个 multipart part 与 tus 单文件共用同一上限（当前实现仅用 tus，
# 这里保持一致，避免未来新增 multipart 端点时出现第二套限制）。
MultiPartParser.max_part_size = MAX_UPLOAD_BYTES  # 1 GiB

# 单个 JSON 请求体上限：图片类工具最大允许 80MB base64，再留少量信封余量
MAX_JSON_BODY_BYTES = 96 * 1024 * 1024

# schema 由 Alembic 管理；种子与存量数据迁移由 app.bootstrap 在启动前执行。


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
    # startup 顺序（与原注册顺序一致）
    await bind_realtime_hub_loop()
    await start_task_artifact_cleanup()
    await bootstrap_initial_admin()
    await start_unapproved_user_cleanup()
    await recover_asset_comparison_jobs()
    await start_llm_gateway()
    await start_document_jobs()
    yield
    # shutdown 顺序（与原注册顺序一致）
    await shutdown_document_jobs()
    await shutdown_llm_gateway()
    await shutdown_asset_comparison_jobs()
    await shutdown_realtime_redis()
    await shutdown_task_artifact_cleanup()
    await shutdown_unapproved_user_cleanup()


app = FastAPI(
    title="ToolHub API",
    openapi_url="/api/v1/openapi.json",
    lifespan=lifespan,
)

# Configure CORS
origins = [
    origin.strip()
    for origin in settings.CORS_ALLOWED_ORIGINS.split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=[
        "Content-Disposition",
        "Location",
        "Tus-Resumable",
        "Upload-Offset",
    ],
)


@app.middleware("http")
async def limit_json_body(request: Request, call_next):
    """在 JSON 解码前按 Content-Length 拒绝超大请求体。"""
    if request.headers.get("content-type", "").startswith("application/json"):
        length = request.headers.get("content-length")
        if length is not None:
            try:
                too_large = int(length) > MAX_JSON_BODY_BYTES
            except ValueError:
                too_large = True
            if too_large:
                return JSONResponse({"detail": "请求体超过限制"}, status_code=413)
    return await call_next(request)


# Mount all API routes from the single API aggregator
app.include_router(api_router, prefix="/api/v1")

# ===== 前端构建产物托管（可选挂载） =====
# 源码布局：backend/app/main.py 的 ../.. 是仓库根，其下 frontend/dist；
# 容器布局：/app/backend/app/main.py 的 ../.. 是 /app，其下 frontend/dist。
FRONTEND_DIST_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"
HAS_FRONTEND_BUILD = FRONTEND_DIST_DIR.is_dir()

if HAS_FRONTEND_BUILD:
    # 低优先级挂载：普通 path operation（含 /api/v1/*）优先，
    # fallback="auto" 使 SPA 路由回退到 index.html。
    app.frontend("/", directory=FRONTEND_DIST_DIR)

artifact_cleanup_task: asyncio.Task[None] | None = None
unapproved_user_cleanup_task: asyncio.Task[None] | None = None
# 初始管理员引导结果；非 None 表示引导失败（详见 ensure_initial_admin），
# /healthz 据此返回 503 与原因
initial_admin_bootstrap_error: str | None = None


def cleanup_task_artifacts() -> None:
    """清理过期上传、任务产物，并按 TTL 和容量限制回收缓存。"""
    from app.api.endpoints.asset_comparison import asset_comparison_job_manager
    from app.api.endpoints.cpk_charts import OPP_CACHE_DIR
    from app.services.atlas_merge.jobs import atlas_merge_jobs
    from app.services.cpk_charts import parser as opp_parser
    from app.services.task_artifacts import task_artifact_store
    from app.services.upload.store import UploadStore

    asset_comparison_job_manager.cleanup()
    removed_atlas_jobs = atlas_merge_jobs.cleanup_expired()
    cleanup_expired_document_jobs()
    UploadStore().cleanup_expired(max_age_hours=24)
    opp_parser.cleanup(OPP_CACHE_DIR, max_age_hours=24 * 3)
    result = task_artifact_store.cleanup()
    logger.info(
        "task artifacts cleaned: expired_tasks={} expired_blobs={} "
        "capacity_blobs={} evicted_bytes={} cache_bytes={} cache_budget_bytes={} "
        "atlas_jobs={}",
        result.expired_tasks,
        result.expired_blobs,
        result.capacity_blobs,
        result.evicted_bytes,
        result.cache_bytes,
        result.cache_budget_bytes,
        removed_atlas_jobs,
    )


async def cleanup_task_artifacts_periodically() -> None:
    from app.core.config import settings

    interval_seconds = settings.TASK_ARTIFACT_CLEANUP_INTERVAL_HOURS * 3600
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await asyncio.to_thread(cleanup_task_artifacts)
        except Exception:
            logger.exception("task artifact periodic cleanup failed")


def cleanup_expired_unapproved_users() -> int:
    """删除超过 TTL 仍 pending/rejected 的注册用户，返回删除数量。

    删除前先吊销会话（递增 token_version + 推送 session.revoked），
    与管理员删除用户的语义一致；随后物理删除。
    """
    from sqlalchemy import delete

    from app.core.config import settings
    from app.crud.crud_user import get_unapproved_users_older_than
    from app.models.user import (
        USER_STATUS_PENDING,
        USER_STATUS_REJECTED,
        User,
    )
    from app.services.realtime.sessions import revoke_user_sessions

    db = SessionLocal()
    try:
        # created_at 由模型写入 naive UTC（datetime.utcnow），保持同基准比较
        cutoff = datetime.utcnow() - timedelta(
            days=settings.REGISTRATION_PENDING_TTL_DAYS
        )
        users = get_unapproved_users_older_than(db, cutoff)
        removed = 0
        for user in users:
            # TOCTOU 防护：SELECT 与删除之间用户可能已被管理员审批通过。
            # 删除前强制重读状态（refresh 绕过身份映射的旧值），
            # 并仅当仍为 pending/rejected 时执行条件删除。
            current = db.get(User, user.id)
            if current is None:
                continue
            db.refresh(current)
            if current.status not in (USER_STATUS_PENDING, USER_STATUS_REJECTED):
                continue
            revoke_user_sessions(db, current)
            deleted = db.execute(
                delete(User).where(
                    User.id == current.id,
                    User.status.in_([USER_STATUS_PENDING, USER_STATUS_REJECTED]),
                ),
                execution_options={"synchronize_session": False},
            )
            db.commit()
            removed += deleted.rowcount
        if removed:
            logger.info(
                "cleaned {} expired unapproved users (ttl_days={})",
                removed,
                settings.REGISTRATION_PENDING_TTL_DAYS,
            )
        return removed
    finally:
        db.close()


async def cleanup_unapproved_users_periodically() -> None:
    """周期清理：待审批用户 + 过期会话/通知（与任务产物清理同节奏）。"""
    from app.core.config import settings

    interval_seconds = settings.TASK_ARTIFACT_CLEANUP_INTERVAL_HOURS * 3600
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await asyncio.to_thread(cleanup_expired_unapproved_users)
            await asyncio.to_thread(cleanup_expired_sessions_and_notifications)
        except Exception:
            logger.exception("periodic cleanup failed")


def cleanup_expired_sessions_and_notifications() -> int:
    """清理过期会话与已读过期通知，返回删除总数。

    - 会话：revoked_at 超过 SESSION_REVOKED_RETENTION_DAYS（已吊销且长期下线）；
      或未吊销但 last_seen_at（无则 created_at）早于
      ACCESS_TOKEN_EXPIRE_MINUTES —— token 早已过期且无活动的死会话；
    - 通知：read_at 超过 NOTIFICATION_RETENTION_DAYS 天的已读通知。
    """
    from sqlalchemy import delete, func

    from app.core.config import settings
    from app.crud.crud_notification import delete_expired_notifications
    from app.models.user_session import UserSession

    db = SessionLocal()
    try:
        now = datetime.utcnow()
        revoked_cutoff = now - timedelta(days=settings.SESSION_REVOKED_RETENTION_DAYS)
        token_ttl = timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
        removed = 0
        removed += db.execute(
            delete(UserSession).where(
                UserSession.revoked_at.isnot(None),
                UserSession.revoked_at < revoked_cutoff,
            ),
            execution_options={"synchronize_session": False},
        ).rowcount
        removed += db.execute(
            delete(UserSession).where(
                UserSession.revoked_at.is_(None),
                func.coalesce(UserSession.last_seen_at, UserSession.created_at)
                < now - token_ttl,
            ),
            execution_options={"synchronize_session": False},
        ).rowcount
        db.commit()
        removed += delete_expired_notifications(
            db, now - timedelta(days=settings.NOTIFICATION_RETENTION_DAYS)
        )
        if removed:
            logger.info("cleaned {} expired sessions/notifications", removed)
        return removed
    finally:
        db.close()


async def bind_realtime_hub_loop() -> None:
    """绑定实时 hub 到主事件循环，并尝试启用可选 Redis fan-out。"""
    from app.core.config import settings
    from app.services.realtime.hub import realtime_hub

    realtime_hub.set_event_loop(asyncio.get_running_loop())
    if settings.REDIS_URL:
        await realtime_hub.start_redis(
            settings.REDIS_URL,
            channel=settings.REALTIME_REDIS_CHANNEL,
        )


async def start_task_artifact_cleanup() -> None:
    """启动清理任务并定期回收缓存空间。"""
    global artifact_cleanup_task

    await asyncio.to_thread(cleanup_task_artifacts)
    artifact_cleanup_task = asyncio.create_task(
        cleanup_task_artifacts_periodically(),
        name="task-artifact-cleanup",
    )


async def bootstrap_initial_admin() -> None:
    """用户表为空时引导创建初始管理员；失败则记录 ERROR 并标记健康检查失败。

    多副本启动时只让持有 advisory lock 的进程执行，避免并发创建同一账号。
    """
    global initial_admin_bootstrap_error

    from app.seed import ensure_initial_admin

    with advisory_lock("toolhub:initial-admin") as acquired:
        if not acquired:
            logger.info("初始管理员引导由其它实例执行，跳过")
            return
        initial_admin_bootstrap_error = await asyncio.to_thread(ensure_initial_admin)
    if initial_admin_bootstrap_error:
        logger.error("初始管理员引导失败：{}", initial_admin_bootstrap_error)
    else:
        logger.info("初始管理员引导完成")


async def start_unapproved_user_cleanup() -> None:
    """启动周期清理（先立即执行一次，再按周期调度）。

    清理范围：待审批用户 + 过期会话/通知。
    """
    global unapproved_user_cleanup_task

    try:
        await asyncio.to_thread(cleanup_expired_unapproved_users)
        await asyncio.to_thread(cleanup_expired_sessions_and_notifications)
    except Exception:
        # 首轮清理失败不应阻断启动，与周期路径保持一致
        logger.exception("initial cleanup failed")
    unapproved_user_cleanup_task = asyncio.create_task(
        cleanup_unapproved_users_periodically(),
        name="unapproved-user-cleanup",
    )


async def recover_asset_comparison_jobs() -> None:
    """恢复资产核对任务状态并清理过期产物。

    多副本启动时只让一个进程执行恢复与重新入队，避免重复堆叠 RQ 任务。
    """
    from app.api.endpoints.asset_comparison import asset_comparison_job_manager

    with advisory_lock("toolhub:job-recovery") as acquired:
        if not acquired:
            return
        asset_comparison_job_manager.recover_interrupted()


async def start_llm_gateway() -> None:
    """启动全局 LLM 网关与英汉互译专用 MiMo 网关（连接池 + 闸门预热）。"""
    from app.services.en_zh_translate_llm import en_zh_mimo_gateway
    from app.services.llm import llm_gateway

    await llm_gateway.startup()
    await en_zh_mimo_gateway.startup()


async def shutdown_llm_gateway() -> None:
    """关闭全局 LLM 网关与英汉互译专用 MiMo 网关的连接池。"""
    from app.services.en_zh_translate_llm import en_zh_mimo_gateway
    from app.services.llm import llm_gateway

    await llm_gateway.shutdown()
    await en_zh_mimo_gateway.shutdown()


async def shutdown_asset_comparison_jobs() -> None:
    """停止资产核对后台执行器。"""
    from app.api.endpoints.asset_comparison import asset_comparison_job_manager

    asset_comparison_job_manager.shutdown()


async def shutdown_realtime_redis() -> None:
    """关闭可选 Redis Pub/Sub 订阅。"""
    from app.services.realtime.hub import realtime_hub

    await realtime_hub.stop_redis()


async def shutdown_task_artifact_cleanup() -> None:
    """停止任务产物周期清理。"""
    global artifact_cleanup_task

    if artifact_cleanup_task is None:
        return
    artifact_cleanup_task.cancel()
    with suppress(asyncio.CancelledError):
        await artifact_cleanup_task
    artifact_cleanup_task = None


async def shutdown_unapproved_user_cleanup() -> None:
    """停止待审批用户周期清理。"""
    global unapproved_user_cleanup_task

    if unapproved_user_cleanup_task is None:
        return
    unapproved_user_cleanup_task.cancel()
    with suppress(asyncio.CancelledError):
        await unapproved_user_cleanup_task
    unapproved_user_cleanup_task = None


@app.get("/healthz")
def healthz():
    """就绪检查：数据库、Redis 与初始管理员引导任一失败即返回 503。"""
    if initial_admin_bootstrap_error:
        return JSONResponse(
            status_code=503,
            content={
                "status": "degraded",
                "reason": initial_admin_bootstrap_error,
            },
        )
    try:
        with SessionLocal() as db:
            db.execute(text("SELECT 1"))
    except Exception:
        logger.exception("healthz: database check failed")
        return JSONResponse(
            status_code=503,
            content={"status": "degraded", "reason": "database unavailable"},
        )
    if settings.REDIS_URL:
        client = None
        try:
            client = redis_lib.Redis.from_url(
                settings.REDIS_URL,
                socket_connect_timeout=1,
                socket_timeout=1,
            )
            client.ping()
        except Exception:
            logger.exception("healthz: redis check failed")
            return JSONResponse(
                status_code=503,
                content={"status": "degraded", "reason": "redis unavailable"},
            )
        finally:
            if client is not None:
                client.close()
    return {"status": "ok"}


@app.get("/")
def read_root():
    if HAS_FRONTEND_BUILD:
        # 存在前端构建产物时直接返回入口页内容（而非 307 重定向到 /index.html）：
        # 重定向会让浏览器地址栏停在 /index.html，而 React Router（BrowserRouter）
        # 路由表里没有该路径，导致 "No routes matched" 白屏。
        return FileResponse(FRONTEND_DIST_DIR / "index.html")
    return {"message": "Welcome to ToolHub API"}
