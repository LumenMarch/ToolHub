from fastapi import APIRouter

from app.api.endpoints import (
    admin_audit,
    admin_llm,
    admin_roles,
    admin_stats,
    admin_tools,
    admin_users,
    asset_comparison,
    atlas_merge,
    attendance,
    auth,
    box_plot,
    cpk_charts,
    en_zh_translate,
    feedback,
    format_convert,
    image_to_pdf,
    internal_hwte,
    llm,
    notifications,
    qrcode_tools,
    realtime,
    retest_rate,
    tools_meta,
    tt_time,
    upload,
    users,
)

# Unified API Router
api_router = APIRouter()

# Register core endpoints
api_router.include_router(auth.router, prefix="/auth", tags=["auth"])
api_router.include_router(users.router, prefix="/users", tags=["users"])

# 实时通知 WebSocket（登录后单一通道，事件仅通知）
api_router.include_router(realtime.router, prefix="/realtime", tags=["realtime"])

# 通知中心（登录即可）
api_router.include_router(
    notifications.router, prefix="/notifications", tags=["notifications"]
)

# 反馈提交（登录即可，后端代理到 HWTE toolhub 应用）
api_router.include_router(feedback.router, prefix="/feedback", tags=["feedback"])

# Register Tool endpoints dynamically
# To add a new tool, import its router and include it here
api_router.include_router(
    qrcode_tools.router, prefix="/tools/qrcode", tags=["qrcode_tools"]
)
api_router.include_router(
    asset_comparison.router, prefix="/tools/asset", tags=["asset_comparison"]
)
api_router.include_router(
    attendance.router, prefix="/tools/attendance", tags=["attendance"]
)
api_router.include_router(
    atlas_merge.router, prefix="/tools/atlas-merge", tags=["atlas_merge"]
)
api_router.include_router(
    cpk_charts.router, prefix="/tools/cpk-charts", tags=["cpk_charts"]
)
api_router.include_router(
    en_zh_translate.router,
    prefix="/tools/en-zh-translate",
    tags=["en_zh_translate"],
)
api_router.include_router(
    format_convert.router,
    prefix="/tools/format-convert",
    tags=["format_convert"],
)
api_router.include_router(
    image_to_pdf.router,
    prefix="/tools/image-to-pdf",
    tags=["image_to_pdf"],
)
api_router.include_router(box_plot.router, prefix="/tools/box-plot", tags=["box_plot"])
api_router.include_router(tt_time.router, prefix="/tools/tt-time", tags=["tt_time"])
api_router.include_router(
    retest_rate.router, prefix="/tools/retest-rate", tags=["retest_rate"]
)

# 工具元数据（已登录用户可读，主控台用）
api_router.include_router(tools_meta.router, prefix="/tools-meta", tags=["tools_meta"])

# hwte-server 内部集成（HMAC 认证的服务间调用，不走用户会话）
api_router.include_router(
    internal_hwte.router, prefix="/internal/hwte", tags=["internal_hwte"]
)

# 模型服务状态（登录即可，工具页据此门控「生成建议」按钮）
api_router.include_router(llm.router, prefix="/llm", tags=["llm"])

# 管理员 endpoints（需 admin 角色）
api_router.include_router(
    admin_users.router, prefix="/admin/users", tags=["admin_users"]
)
api_router.include_router(
    admin_audit.router, prefix="/admin/audit", tags=["admin_audit"]
)
api_router.include_router(
    admin_tools.router, prefix="/admin/tools", tags=["admin_tools"]
)
api_router.include_router(
    admin_stats.router, prefix="/admin/stats", tags=["admin_stats"]
)
api_router.include_router(admin_roles.router, prefix="/admin", tags=["admin_roles"])
api_router.include_router(admin_llm.router, prefix="/admin/llm", tags=["admin_llm"])

# 上传端点（tus 协议 — 基础设施）
api_router.include_router(upload.router, prefix="/upload", tags=["upload"])
