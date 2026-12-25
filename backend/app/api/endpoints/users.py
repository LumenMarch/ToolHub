from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.api import deps
from app.core.auth import get_current_user
from app.core.security import verify_password
from app.crud.crud_role import get_user_permissions
from app.crud.crud_session import get_user_sessions
from app.crud.crud_user import (
    get_user_direct_tool_permissions,
    update_user,
)
from app.models.user import User
from app.schemas.user import PasswordChangeRequest, UserResponse, UserUpdate
from app.schemas.user_session import UserSessionResponse
from app.services.audit import log_action
from app.services.realtime.sessions import revoke_user_sessions

router = APIRouter()


@router.get("/me", response_model=UserResponse)
def read_users_me(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(deps.get_db),
):
    """返回当前用户信息，含角色、权限列表与当前会话标识。"""
    from app.crud.crud_session import is_user_online

    return {
        "id": current_user.id,
        "username": current_user.username,
        "is_active": current_user.is_active,
        "status": current_user.status,
        "current_session_id": current_user.current_session_id,
        # 能走到这里说明当前会话有效，在线判定恒为 True
        "online": is_user_online(db, int(current_user.id)),
        "created_at": current_user.created_at,
        "last_login_at": current_user.last_login_at,
        "roles": [role.name for role in current_user.roles],
        "permissions": sorted(get_user_permissions(db, current_user)),
        "direct_tool_permissions": get_user_direct_tool_permissions(db, current_user),
    }


@router.get("/me/sessions", response_model=list[UserSessionResponse])
def read_my_sessions(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(deps.get_db),
):
    """当前用户自己的会话列表（含已吊销），用于"当前设备"标识。"""
    return get_user_sessions(db, int(current_user.id))


@router.post("/me/password")
def change_my_password(
    payload: PasswordChangeRequest,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(deps.get_db),
):
    """当前用户自助修改密码；成功后吊销全部旧会话并要求重新登录。"""
    if not verify_password(payload.current_password, current_user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="当前密码不正确",
        )
    if payload.new_password == current_user.username:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="账号密码不能一样",
        )
    if payload.new_password == payload.current_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="新密码不能与当前密码相同",
        )

    updated = update_user(
        db,
        current_user,
        UserUpdate(password=payload.new_password),
    )
    log_action(
        db,
        request=request,
        user=current_user,
        action="user.password_change",
        target_type="user",
        target_id=current_user.id,
        detail={"sessionsRevoked": True},
    )
    revoke_user_sessions(db, updated)
    return {"status": "ok"}
