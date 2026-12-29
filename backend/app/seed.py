"""数据库初始化 — 首次启动时写入默认权限和角色。

仅在 permissions 表为空时执行（幂等）。
"""

from loguru import logger
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.db.session import SessionLocal
from app.models.permission import Permission
from app.models.role import Role
from app.models.tool_meta import ToolMeta
from app.models.user import USER_STATUS_APPROVED, User

# 工具目录的唯一真相源：工具 id + 默认显示名，与前端 src/config/tools.ts 的
# toolsConfig 一一对应（同名同序）。权限 codename、工具 id 集合与 hwte 内部
# 概览下发的工具清单都由它派生，新增工具只需在这里加一行。
TOOL_CATALOG: tuple[tuple[str, str], ...] = (
    ("qrcode", "二维码生成"),
    ("asset-comparison", "资产核对"),
    ("attendance-organizer", "出勤资料整理"),
    ("atlas-merge", "AtlasLog Merge"),
    ("cpk-charts", "OPP"),
    ("en-zh-translate", "英汉互译"),
    ("image-to-pdf", "图片转 PDF"),
    ("box-plot", "箱线图"),
    ("tt-time", "测试时间分析"),
    ("retest-rate", "重测率统计"),
    ("format-convert", "格式转换"),
)

# 工具 id → 默认显示名（ToolMeta.custom_name 为空时的兜底名称）
TOOL_DEFAULT_NAMES = dict(TOOL_CATALOG)

TOOL_PERMISSION_PREFIX = "tool:"
TOOL_PERMISSION_SUFFIX = ":use"

# 每个工具一条 tool:<id>:use（由 TOOL_CATALOG 派生）：
# 细粒度授权后，工具使用权限不再由粗粒度的 tool:use 控制。
# 铺量播种（run_seed）、存量库补齐（migrate_per_tool_permissions）
# 与已下线工具残留清理（migrate_retired_tools）都以它为准。
TOOL_PERMISSIONS = [
    (f"{TOOL_PERMISSION_PREFIX}{tool_id}{TOOL_PERMISSION_SUFFIX}", f"使用{name}工具")
    for tool_id, name in TOOL_CATALOG
]

TOOL_PERMISSION_CODENAMES = [codename for codename, _ in TOOL_PERMISSIONS]

# 工具 id 与 TOOL_CATALOG / 前端 toolsConfig 的 id 一致
TOOL_IDS = [tool_id for tool_id, _ in TOOL_CATALOG]

PERMISSIONS = [
    ("user:read", "查看用户列表与详情"),
    ("user:write", "创建/修改/删除用户，分配角色"),
    ("audit:read", "查看审计日志"),
    ("tool_meta:read", "查看工具元数据"),
    ("tool_meta:write", "修改工具元数据（启用/禁用/排序）"),
    ("stats:read", "查看统计面板"),
    ("role:read", "查看角色与权限定义"),
    ("role:write", "创建/编辑/删除角色，分配权限"),
    ("llm_config:read", "查看模型服务配置与运行状态"),
    ("llm_config:write", "修改模型服务配置（地址/模型/并发/超时）"),
    *TOOL_PERMISSIONS,
]

# 角色名 → 权限 codename 列表
ROLES = {
    "超级管理员": [
        "user:read",
        "user:write",
        "audit:read",
        "tool_meta:read",
        "tool_meta:write",
        "stats:read",
        "role:read",
        "role:write",
        "llm_config:read",
        "llm_config:write",
        *TOOL_PERMISSION_CODENAMES,
    ],
    "用户管理员": ["user:read", "user:write", "role:read"],
    "工具管理员": ["tool_meta:read", "tool_meta:write"],
    "工具使用者": TOOL_PERMISSION_CODENAMES,
}

# 已下线的内置角色：启动时从存量库删除，避免老库继续展示/分配。
# 删除后，仅持有这些角色的用户会失去 audit:read / stats:read；
# 需要单权限时由管理员改用自定义角色，而不是重新引入内置单权限角色。
RETIRED_ROLE_NAMES = ("审计员", "统计查看者")


def _seed_all(db: Session) -> None:
    """写入权限和角色（同一事务，失败时整体回滚）。"""
    # 写入权限
    perm_map: dict[str, Permission] = {}
    for codename, description in PERMISSIONS:
        perm = Permission(codename=codename, description=description)
        db.add(perm)
        perm_map[codename] = perm

    # 写入角色并挂权限
    for name, perm_names in ROLES.items():
        role = Role(name=name)
        role.permissions = [perm_map[p] for p in perm_names]
        db.add(role)

    db.commit()


def run_seed() -> None:
    """如果权限表为空则写入初始数据。同一事务保证权限和角色同时写入或同时回滚。"""
    db = SessionLocal()
    try:
        if db.scalars(select(Permission)).first() is not None:
            return
        _seed_all(db)
    finally:
        db.close()


def migrate_per_tool_permissions() -> None:
    """存量库数据迁移：粗粒度 tool:use → tool:<id>:use，并让工具全量角色跟进新工具。

    run_seed 仅在 permissions 表为空时播种，存量库（permissions 非空）不会自动
    获得新 codename，因此启动时额外执行本函数：
    1. 补齐缺失的 tool:<id>:use 权限（含"表内无任何工具权限"的边角情况）；
    2. 把**任何**持有 tool:use 的角色替换为全部工具权限——语义等价：
       以前能用所有工具，迁移后也能用所有工具（覆盖自定义角色）；
    3. 删除 permissions 表中无角色引用的残留 tool:use 记录；
    4. 工具目录新增后，内置工具角色（ROLES 声明全量工具权限的角色：
       超级管理员/工具使用者）自动补齐缺失的工具权限（幂等）；
       自定义角色不受影响，需管理员手动分配。
    重复执行无副作用（所有步骤均为 no-op）。
    """
    db = SessionLocal()
    try:
        perms = db.scalars(select(Permission)).all()
        perm_map = {p.codename: p for p in perms}

        # 1) 补齐缺失的工具权限 codename
        for codename, description in TOOL_PERMISSIONS:
            if codename not in perm_map:
                perm = Permission(codename=codename, description=description)
                db.add(perm)
                perm_map[codename] = perm

        # 2) 替换所有持有 tool:use 的角色（含自定义角色，语义等价）
        roles = db.scalars(select(Role)).all()
        replaced = False
        for role in roles:
            codenames = [p.codename for p in role.permissions]
            if "tool:use" not in codenames:
                continue
            role.permissions = [perm_map[c] for c in codenames if c != "tool:use"] + [
                perm_map[c] for c in TOOL_PERMISSION_CODENAMES
            ]
            replaced = True

        # 3) 清理无角色引用的残留 tool:use 记录
        old = perm_map.get("tool:use")
        if old is not None:
            referencing = any(
                any(p.codename == "tool:use" for p in role.permissions)
                for role in roles
            )
            if not referencing:
                db.delete(old)

        # 4) 内置工具角色跟进：声明全量工具权限的角色（超级管理员/工具使用者）
        #    自动补齐工具目录新增的权限（幂等）；自定义角色不受影响
        caught_up = False
        for role_name, role_codenames in ROLES.items():
            if not set(TOOL_PERMISSION_CODENAMES) <= set(role_codenames):
                continue
            role = next((r for r in roles if r.name == role_name), None)
            if role is None:
                continue
            codenames = {p.codename for p in role.permissions}
            missing = [c for c in TOOL_PERMISSION_CODENAMES if c not in codenames]
            if missing:
                role.permissions = list(role.permissions) + [
                    perm_map[c] for c in missing
                ]
                caught_up = True

        db.commit()
        if replaced or old is not None or caught_up:
            logger.info(
                "per-tool permission migration applied: tool:use → {} 条 tool:<id>:use"
                "（内置工具角色补齐 {} 条）",
                len(TOOL_PERMISSIONS),
                len(TOOL_PERMISSION_CODENAMES),
            )
    finally:
        db.close()


def migrate_admin_permissions() -> None:
    """补齐存量库缺失的非工具权限，并让内置角色回到声明的权限集合（幂等）。

    run_seed 只在 permissions 表为空时播种，因此新增的管理权限（如
    llm_config:read/write）不会自动进入存量库；migrate_per_tool_permissions
    只管 tool:<id>:use。本函数负责其余权限的补齐与内置角色的权限跟进。

    只动 ROLES 里声明的内置角色：它们「应有什么权限」是代码定义的；
    管理员自定义的角色一律不碰，需要时由管理员手工分配。重复执行 no-op。
    """
    db = SessionLocal()
    try:
        perms = db.scalars(select(Permission)).all()
        perm_map = {p.codename: p for p in perms}

        added = 0
        for codename, description in PERMISSIONS:
            if codename in perm_map:
                continue
            perm = Permission(codename=codename, description=description)
            db.add(perm)
            perm_map[codename] = perm
            added += 1

        roles = db.scalars(select(Role).options(selectinload(Role.permissions))).all()
        granted = 0
        for role_name, declared in ROLES.items():
            role = next((r for r in roles if r.name == role_name), None)
            if role is None:
                continue
            held = {p.codename for p in role.permissions}
            missing = [c for c in declared if c not in held and c in perm_map]
            if missing:
                role.permissions = list(role.permissions) + [
                    perm_map[c] for c in missing
                ]
                granted += len(missing)

        if added or granted:
            db.commit()
            logger.info(
                "权限补齐完成：新增权限 {} 条，内置角色补授 {} 条", added, granted
            )
    finally:
        db.close()


def migrate_retired_tools() -> None:
    """清理已下线工具在库中的残留数据（幂等）。

    run_seed / migrate_per_tool_permissions 只补齐、不删除。工具从
    TOOL_PERMISSIONS 移除后，存量库会残留对应的 tool:<id>:use 权限行、
    角色/用户直接授权与工具元数据行。TOOL_PERMISSIONS 是工具目录的唯一真相源，
    启动时直接比对：凡不在目录内的工具数据一律清理，无需维护额外白名单。
    无残留时为 no-op；同一事务提交，失败整体回滚。

    清理是永久的：工具重新上线后不会自动恢复既往授权，需管理员重新分配。
    """
    db = SessionLocal()
    try:
        retired_perms = db.scalars(
            select(Permission)
            .where(
                Permission.codename.like(
                    f"{TOOL_PERMISSION_PREFIX}%{TOOL_PERMISSION_SUFFIX}"
                )
            )
            .where(Permission.codename.not_in(TOOL_PERMISSION_CODENAMES))
        ).all()
        retired_metas = db.scalars(
            select(ToolMeta).where(ToolMeta.tool_id.not_in(TOOL_IDS))
        ).all()
        if not retired_perms and not retired_metas:
            return

        retired_ids = {perm.id for perm in retired_perms}
        retired_codenames = sorted(perm.codename for perm in retired_perms)

        roles = db.scalars(select(Role).options(selectinload(Role.permissions))).all()
        for role in roles:
            kept = [perm for perm in role.permissions if perm.id not in retired_ids]
            if len(kept) != len(role.permissions):
                role.permissions = kept

        users = db.scalars(
            select(User).options(selectinload(User.direct_permissions))
        ).all()
        for user in users:
            kept = [
                perm for perm in user.direct_permissions if perm.id not in retired_ids
            ]
            if len(kept) != len(user.direct_permissions):
                user.direct_permissions = kept

        for perm in retired_perms:
            db.delete(perm)
        for meta in retired_metas:
            db.delete(meta)

        db.commit()
        logger.info(
            "已清理下线工具数据：权限 {} 条（{}），元数据 {} 条",
            len(retired_perms),
            "、".join(retired_codenames) or "-",
            len(retired_metas),
        )
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def migrate_retired_roles() -> None:
    """删除已下线的内置角色及其用户/权限关联（幂等）。

    与 migrate_retired_tools 同理：run_seed 只补齐、不删除，存量库会保留
    已从 ROLES 移除的角色。启动时按 RETIRED_ROLE_NAMES 清理，用户绑定与
    权限绑定随角色一并删除；权限 codename 本身保留（超级管理员等仍在使用）。
    无残留时为 no-op；同一事务提交，失败整体回滚。
    """
    db = SessionLocal()
    try:
        roles = db.scalars(select(Role).where(Role.name.in_(RETIRED_ROLE_NAMES))).all()
        if not roles:
            return
        removed = sorted(role.name for role in roles)
        for role in roles:
            db.delete(role)
        db.commit()
        logger.info("已删除下线角色：{}", "、".join(removed))
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def _has_approved_administrator(db: Session) -> bool:
    """是否存在持有 user:write 且已审批通过的用户。"""
    from app.crud.crud_role import get_user_ids_with_permission

    admin_ids = get_user_ids_with_permission(db, "user:write")
    if not admin_ids:
        return False
    approved_id = db.scalar(
        select(User.id)
        .where(User.id.in_(admin_ids), User.status == USER_STATUS_APPROVED)
        .limit(1)
    )
    return approved_id is not None


def ensure_initial_admin() -> str | None:
    """用户表没有任何已审批管理员时引导创建初始管理员；返回错误信息或 None。

    判定依据是「是否存在持有 user:write 且 approved 的用户」，而不是用户表
    是否为空：匿名注册产生的 pending 行不能让引导被永久跳过。若配置的
    初始管理员用户名已被占用（例如该 pending 用户），返回持久错误信息，
    使健康检查保持 503，直到管理员处理冲突或修正配置。

    - 已存在 approved 且持有 user:write 的用户：返回 None；
    - 没有此类用户且 INITIAL_ADMIN_USERNAME / INITIAL_ADMIN_PASSWORD
      均配置：创建 approved 用户并分配"超级管理员"+"工具使用者"角色；
    - 仅配置其中一项：视为配置错误，返回错误信息；
    - 均未配置：返回错误信息（系统将无法审批新注册用户），
      由 main.py 记录 ERROR 日志并使健康检查返回 503。

    与 run_seed 职责互补：run_seed 负责权限/角色种子数据，
    本函数负责引导首个管理员账号。
    """
    from sqlalchemy.exc import IntegrityError

    from app.core.config import settings
    from app.core.security import get_password_hash
    from app.crud.crud_role import get_role_by_name

    db = SessionLocal()
    try:
        if _has_approved_administrator(db):
            return None

        username = (settings.INITIAL_ADMIN_USERNAME or "").strip()
        password = settings.INITIAL_ADMIN_PASSWORD or ""
        if username and not password:
            return (
                "配置错误：INITIAL_ADMIN_USERNAME 已设置但 INITIAL_ADMIN_PASSWORD 为空"
            )
        if not username and password:
            return (
                "配置错误：INITIAL_ADMIN_PASSWORD 已设置但 INITIAL_ADMIN_USERNAME 为空"
            )
        if not username:
            return (
                "未配置初始管理员：INITIAL_ADMIN_USERNAME / "
                "INITIAL_ADMIN_PASSWORD 未设置，系统将无法审批新注册用户"
            )
        if len(password) < 8 or password.strip().lower() == username.strip().lower():
            return (
                "配置错误：INITIAL_ADMIN_PASSWORD 至少 8 位，"
                "且不得与 INITIAL_ADMIN_USERNAME 相同"
            )

        super_admin = get_role_by_name(db, "超级管理员")
        tool_user = get_role_by_name(db, "工具使用者")
        if super_admin is None or tool_user is None:
            return (
                "配置错误：权限种子数据缺失（超级管理员/工具使用者角色），"
                "请确认 run_seed 已执行"
            )

        admin = User(
            username=username,
            hashed_password=get_password_hash(password),
            is_active=True,
            status=USER_STATUS_APPROVED,
            roles=[super_admin, tool_user],
        )
        db.add(admin)
        try:
            db.commit()
        except IntegrityError:
            # 多 worker 并发启动竞态：两个实例同时看到空表并插入同名用户，
            # 后提交者命中唯一约束。按软失败契约返回错误信息，不中断启动。
            db.rollback()
            return (
                "配置错误：初始管理员创建失败（并发启动竞态或用户名冲突），"
                "请重试启动或更换 INITIAL_ADMIN_USERNAME"
            )
        logger.warning(
            "初始管理员引导完成：username={} status=approved "
            "roles=[超级管理员, 工具使用者]",
            username,
        )
        return None
    finally:
        db.close()
