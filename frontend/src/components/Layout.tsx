import { useContext, useEffect, useState } from 'react'
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { LogOut, MessageSquarePlus, Shield, UserRound } from 'lucide-react'
import { toast } from 'sonner'

import { BrandMark } from '@/components/BrandMark'
import { NotificationBell } from '@/components/NotificationBell'
import { PageHeader } from '@/components/PageHeader'
import { SkipLink } from '@/components/SkipLink'
import { ThemeToggle } from '@/components/ThemeToggle'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import { toolsConfig } from '@/config/tools'
import { AuthContext } from '@/context/AuthContext'
import { ADMIN_PERMISSIONS } from '@/hooks/use-permission'
import { useVisibleTools } from '@/hooks/useToolsMeta'
import {
  captureModuleFeedbackAttachments,
  clearPendingFeedbackAttachments,
  setPendingFeedbackAttachments,
  setPendingFeedbackToolId,
} from '@/lib/feedbackAttachments'
import { pageTitle } from '@/lib/title'

const Layout: React.FC = () => {
  const { user, logout } = useContext(AuthContext)
  const navigate = useNavigate()
  const location = useLocation()
  const { visibleTools } = useVisibleTools()
  const [capturingFeedback, setCapturingFeedback] = useState(false)

  const activeTool = visibleTools.find(
    (tool) =>
      location.pathname === tool.path ||
      location.pathname.startsWith(`${tool.path}/`),
  )
  const isToolRoute = toolsConfig.some(
    (tool) =>
      location.pathname === tool.path ||
      location.pathname.startsWith(`${tool.path}/`),
  )
  const routeTool =
    activeTool ??
    toolsConfig.find(
      (tool) =>
        location.pathname === tool.path ||
        location.pathname.startsWith(`${tool.path}/`),
    )

  const isDashboard = location.pathname === '/'
  const isFeedbackRoute = location.pathname === '/feedback'
  const isAccountRoute = location.pathname === '/account'

  useEffect(() => {
    // 未知路由（star 路由渲染 NotFound）时标题给出明确提示
    document.title = pageTitle(
      activeTool?.name ??
        (isDashboard
          ? undefined
          : isFeedbackRoute
            ? '提交反馈'
            : isAccountRoute
              ? '个人账号'
              : '页面不存在'),
    )
    return () => {
      document.title = pageTitle()
    }
  }, [activeTool, isDashboard, isFeedbackRoute, isAccountRoute])

  const handleFeedbackClick = async () => {
    if (capturingFeedback) return
    if (isFeedbackRoute) {
      // 直接打开反馈页时没有站内上一页，回退到首页
      if (location.key === 'default') {
        navigate('/')
      } else {
        navigate(-1)
      }
      return
    }
    if (isToolRoute && routeTool) {
      setCapturingFeedback(true)
      try {
        const attachments = await captureModuleFeedbackAttachments({
          id: routeTool.id,
        })
        setPendingFeedbackAttachments(attachments)
        setPendingFeedbackToolId(routeTool.id)
      } catch {
        clearPendingFeedbackAttachments()
        toast.error('自动截图失败，请手动上传截图')
      } finally {
        setCapturingFeedback(false)
      }
    } else {
      clearPendingFeedbackAttachments()
    }
    navigate('/feedback')
  }

  const handleLogout = async () => {
    try {
      await logout()
    } finally {
      navigate('/login')
    }
  }

  const canOpenAdmin = Boolean(
    user?.permissions.some((permission) => ADMIN_PERMISSIONS.includes(permission)),
  )

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <header className="sticky top-0 z-40 border-b border-border-subtle bg-background/95 backdrop-blur-sm">
        <SkipLink targetId="main-content" />
        <div className="mx-auto flex h-12 w-full max-w-[var(--ds-content-max)] items-center gap-2.5 px-3 sm:px-6">
          <Link to="/" className="shrink-0" aria-label="返回工具台">
            <BrandMark />
          </Link>
          {isToolRoute && activeTool ? (
            <>
              <Separator orientation="vertical" className="hidden h-3.5 sm:block" />
              <span className="hidden truncate text-sm text-muted-foreground sm:inline">
                {activeTool.name}
              </span>
            </>
          ) : null}
          <div className="ml-auto flex items-center gap-0.5">
            <ThemeToggle />
            <NotificationBell />
            <Button
              variant={isFeedbackRoute ? 'secondary' : 'ghost'}
              size="sm"
              aria-label={
                isFeedbackRoute
                  ? '返回上一页'
                  : capturingFeedback
                    ? '正在生成页面截图'
                    : '提交反馈'
              }
              aria-current={isFeedbackRoute ? 'page' : undefined}
              aria-busy={capturingFeedback}
              title={isFeedbackRoute ? '返回上一页' : undefined}
              disabled={capturingFeedback}
              onClick={() => void handleFeedbackClick()}
            >
              {capturingFeedback ? (
                <Spinner className="size-4" />
              ) : (
                <MessageSquarePlus data-icon="inline-start" />
              )}
              <span className="hidden sm:inline">
                {capturingFeedback ? '正在截图…' : '提交反馈'}
              </span>
            </Button>
            {user?.username ? (
              <Button
                variant={isAccountRoute ? 'secondary' : 'ghost'}
                size="sm"
                asChild
              >
                <Link
                  to="/account"
                  aria-label="个人账号管理"
                  aria-current={isAccountRoute ? 'page' : undefined}
                >
                  <UserRound data-icon="inline-start" />
                  <span className="hidden lg:inline">{user.username}</span>
                </Link>
              </Button>
            ) : null}
            {canOpenAdmin ? (
              <Button variant="ghost" size="sm" asChild>
                <Link to="/admin">
                  <Shield data-icon="inline-start" />
                  控制台
                </Link>
              </Button>
            ) : null}
            <Button variant="outline" size="sm" onClick={() => void handleLogout()}>
              <LogOut data-icon="inline-start" />
              退出
            </Button>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-[var(--ds-content-max)] flex-1 flex-col gap-5 p-4 sm:p-6">
          {isToolRoute ? (
            <>
              {activeTool ? (
                <PageHeader
                  title={activeTool.name}
                  description={activeTool.description}
                />
              ) : null}
              <Outlet />
            </>
          ) : (
            <Outlet />
          )}
        </div>
      </main>
    </div>
  )
}

export default Layout
