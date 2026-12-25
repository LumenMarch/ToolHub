import { useContext, useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import axios from 'axios';
import {
  ChevronDown,
  KeyRound,
  MessageSquare,
  RefreshCw,
  Send,
} from 'lucide-react';
import { toast } from 'sonner';

import api from '@/api/axios';
import { PageHeader } from '@/components/PageHeader';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
} from '@/components/ui/collapsible';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { AuthContext } from '@/context/AuthContext';
import { cn } from '@/lib/utils';

interface FeedbackReply {
  id: string;
  author?: string;
  authorRole?: 'admin' | 'user' | string;
  body?: string;
  statusFrom?: string | null;
  statusTo?: string | null;
  createdAt: string;
}

interface FeedbackTicket {
  id: string;
  title: string;
  body: string;
  status: string;
  category?: string;
  module?: string;
  severity?: string;
  appVersion?: string;
  attachmentCount?: number;
  createdAt: string;
  updatedAt?: string;
  replies?: FeedbackReply[];
}

interface FeedbackMineResponse {
  items?: FeedbackTicket[];
}

type StatusVariant = 'warning' | 'info' | 'success' | 'secondary';

const STATUS_META: Record<string, { label: string; variant: StatusVariant }> = {
  new: { label: '待处理', variant: 'warning' },
  triaged: { label: '已确认', variant: 'info' },
  done: { label: '已完成', variant: 'success' },
  wontfix: { label: '不处理', variant: 'secondary' },
};

const CATEGORY_LABELS: Record<string, string> = {
  bug: 'Bug',
  feature: '功能建议',
  improvement: '体验优化',
  question: '使用疑问',
};

function formatDateTime(value?: string): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (axios.isAxiosError(error)) {
    const detail = error.response?.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    if (!error.response) return '无法连接服务，请稍后重试';
  }
  return error instanceof Error ? error.message : fallback;
}

function StatusBadge({ status }: { status: string }) {
  const meta = STATUS_META[status] ?? {
    label: status || '未知',
    variant: 'secondary' as const,
  };
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}

function FeedbackTicketCard({
  ticket,
  defaultOpen,
  onReplied,
}: {
  ticket: FeedbackTicket;
  defaultOpen: boolean;
  onReplied: () => Promise<void>;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [replyText, setReplyText] = useState('');
  const [replyError, setReplyError] = useState('');
  const [replying, setReplying] = useState(false);
  const replies = ticket.replies ?? [];

  const handleReply = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = replyText.trim();
    if (!body || replying) return;
    setReplying(true);
    setReplyError('');
    try {
      await api.post(`/feedback/${encodeURIComponent(ticket.id)}/replies`, {
        body,
      });
      toast.success('回复已提交');
      setReplyText('');
      await onReplied();
    } catch (error) {
      setReplyError(getErrorMessage(error, '回复提交失败，请稍后重试'));
    } finally {
      setReplying(false);
    }
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-lg border border-border bg-card"
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="flex w-full items-start gap-2 p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <ChevronDown
          className={cn(
            'mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform',
            open && 'rotate-180',
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium">
            {ticket.title}
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-mono">{ticket.id}</span>
            {ticket.category ? (
              <span>{CATEGORY_LABELS[ticket.category] ?? ticket.category}</span>
            ) : null}
            <span>{formatDateTime(ticket.createdAt)}</span>
            {ticket.attachmentCount ? (
              <span>附件 {ticket.attachmentCount}</span>
            ) : null}
          </span>
        </span>
        <StatusBadge status={ticket.status} />
      </button>

      <CollapsibleContent>
        <div className="flex flex-col gap-3 border-t border-border-subtle px-4 pt-3 pb-4">
          {ticket.body ? (
            <p className="break-words whitespace-pre-wrap text-sm text-muted-foreground">
              {ticket.body}
            </p>
          ) : null}

          {replies.length > 0 ? (
            <div className="flex flex-col gap-2">
              {replies.map((reply) => {
                const isUserReply = reply.authorRole === 'user';
                return (
                  <div
                    key={reply.id}
                    className={cn(
                      'rounded-md border px-3 py-2',
                      isUserReply
                        ? 'border-primary/20 bg-primary/5'
                        : 'border-border-subtle bg-muted/40',
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {reply.author || (isUserReply ? '用户' : '管理员')}
                      </span>
                      <Badge variant={isUserReply ? 'outline' : 'secondary'}>
                        {isUserReply ? '用户' : '管理员'}
                      </Badge>
                      <span>{formatDateTime(reply.createdAt)}</span>
                      {reply.statusTo ? (
                        <StatusBadge status={reply.statusTo} />
                      ) : null}
                    </div>
                    {reply.body ? (
                      <p className="mt-1 break-words whitespace-pre-wrap text-sm">
                        {reply.body}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">暂无回复</p>
          )}

          <form
            className="flex flex-col gap-2 border-t border-border-subtle pt-3"
            onSubmit={(event) => void handleReply(event)}
          >
            <Textarea
              value={replyText}
              onChange={(event) => setReplyText(event.target.value)}
              placeholder="继续回复此工单…"
              rows={3}
              maxLength={4000}
              disabled={replying}
            />
            {replyError ? (
              <Alert variant="destructive">
                <AlertDescription>{replyError}</AlertDescription>
              </Alert>
            ) : null}
            <div className="flex justify-end">
              <Button
                type="submit"
                size="sm"
                disabled={!replyText.trim() || replying}
              >
                {replying ? (
                  <>
                    <Spinner className="size-3.5" />
                    回复中…
                  </>
                ) : (
                  <>
                    <Send data-icon="inline-start" />
                    回复
                  </>
                )}
              </Button>
            </div>
          </form>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 个人账号管理：修改密码与查看反馈工单进度。 */
export default function Account() {
  const { user, logout } = useContext(AuthContext);
  const navigate = useNavigate();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  const feedbackQuery = useQuery({
    queryKey: ['feedback-mine'],
    queryFn: async () => {
      const response = await api.get<FeedbackMineResponse>('/feedback/mine');
      return response.data.items ?? [];
    },
    retry: 1,
  });
  const feedbackTickets = feedbackQuery.data ?? [];

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (changingPassword) return;
    setPasswordError('');
    if (!currentPassword) {
      setPasswordError('请输入当前密码');
      return;
    }
    if (newPassword.length < 6) {
      setPasswordError('新密码长度至少 6 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('两次输入的新密码不一致');
      return;
    }
    if (user?.username === newPassword) {
      setPasswordError('账号密码不能一样');
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError('新密码不能与当前密码相同');
      return;
    }

    setChangingPassword(true);
    try {
      await api.post('/users/me/password', {
        current_password: currentPassword,
        new_password: newPassword,
      });
      toast.success('密码已修改，请使用新密码重新登录');
      try {
        await logout();
      } catch {
        // 后端已吊销当前会话，本地退出可能因 401 报错，无需阻断跳转
      }
      navigate('/login', { replace: true });
    } catch (error) {
      setPasswordError(getErrorMessage(error, '修改密码失败，请稍后重试'));
    } finally {
      setChangingPassword(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="个人账号"
        description="管理你的登录密码，并查看已提交反馈的处理进度与管理员回复。"
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)] lg:items-start">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="size-4" />
              修改密码
            </CardTitle>
            <CardDescription>
              修改成功后所有旧会话会失效，需要使用新密码重新登录。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => void handleChangePassword(event)}
            >
              {user ? (
                <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                  <p className="text-xs text-muted-foreground">当前账号</p>
                  <p className="mt-0.5 text-sm font-medium">{user.username}</p>
                  {user.roles.length > 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {user.roles.join(' · ')}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <Field>
                <FieldLabel htmlFor="account-current-password">
                  当前密码
                </FieldLabel>
                <Input
                  id="account-current-password"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  disabled={changingPassword}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="account-new-password">新密码</FieldLabel>
                <Input
                  id="account-new-password"
                  type="password"
                  autoComplete="new-password"
                  placeholder="至少 6 位"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  disabled={changingPassword}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="account-confirm-password">
                  确认新密码
                </FieldLabel>
                <Input
                  id="account-confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  disabled={changingPassword}
                />
              </Field>

              {passwordError ? (
                <Alert variant="destructive">
                  <AlertDescription>{passwordError}</AlertDescription>
                </Alert>
              ) : null}

              <Button type="submit" disabled={changingPassword}>
                {changingPassword ? (
                  <>
                    <Spinner className="size-4" />
                    修改中…
                  </>
                ) : (
                  '修改密码'
                )}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <MessageSquare className="size-4" />
              反馈进度
            </CardTitle>
            <CardDescription>
              查看提交到 HWTE 服务 toolhub 应用的反馈工单与管理员回复。
            </CardDescription>
            <CardAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={feedbackQuery.isFetching}
                onClick={() => void feedbackQuery.refetch()}
              >
                <RefreshCw
                  data-icon="inline-start"
                  className={cn(feedbackQuery.isFetching && 'animate-spin')}
                />
                刷新
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {feedbackQuery.isPending ? (
              <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Spinner className="size-3.5" />
                正在加载反馈进度…
              </p>
            ) : feedbackQuery.isError ? (
              <Alert variant="destructive">
                <AlertDescription>
                  {getErrorMessage(
                    feedbackQuery.error,
                    '加载反馈进度失败，请稍后重试',
                  )}
                </AlertDescription>
              </Alert>
            ) : feedbackTickets.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                暂无反馈记录。提交反馈后可在此查看处理进度。
              </p>
            ) : (
              <div className="flex max-h-[32rem] flex-col gap-3 overflow-y-auto pr-1">
                {feedbackTickets.map((ticket, index) => (
                  <FeedbackTicketCard
                    key={ticket.id}
                    ticket={ticket}
                    defaultOpen={index === 0}
                    onReplied={async () => {
                      await feedbackQuery.refetch();
                    }}
                  />
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
