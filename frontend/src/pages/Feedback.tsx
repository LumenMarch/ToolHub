import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Bug,
  Check,
  FileText,
  ImagePlus,
  Lightbulb,
  MessageSquare,
  Paperclip,
  X,
  type LucideIcon,
} from 'lucide-react';
import axios from 'axios';
import { toast } from 'sonner';

import api from '@/api/axios';
import { PageHeader } from '@/components/PageHeader';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useVisibleTools } from '@/hooks/useToolsMeta';
import {
  clearPendingFeedbackAttachments,
  createFeedbackAttachment,
  peekPendingFeedbackAttachments,
  peekPendingFeedbackToolId,
  readImagePreviewUrl,
  type FeedbackAttachment,
  type FeedbackAttachmentSource,
} from '@/lib/feedbackAttachments';
import { cn } from '@/lib/utils';

type FeedbackType = 'bug' | 'feature' | 'app';

interface FeedbackTypeOption {
  value: FeedbackType;
  label: string;
  description: string;
  icon: LucideIcon;
}

interface FeedbackToolOption {
  id: string;
  name: string;
  description: string;
  icon: LucideIcon;
}

const FEEDBACK_TYPES: FeedbackTypeOption[] = [
  {
    value: 'bug',
    label: 'Bug提交',
    description: '工具报错、结果异常或页面无法正常使用',
    icon: Bug,
  },
  {
    value: 'feature',
    label: '新增需求',
    description: '希望新增功能、调整流程或扩展使用场景',
    icon: Lightbulb,
  },
  {
    value: 'app',
    label: '应用反馈',
    description: '对界面、交互或使用效率提出建议',
    icon: MessageSquare,
  },
];

const SOURCE_LABELS: Record<FeedbackAttachmentSource, string> = {
  file: '文件',
  screenshot: '截图',
  'auto-screenshot': '自动截图',
};

const CATEGORY_BY_TYPE: Record<
  FeedbackType,
  'bug' | 'feature' | 'improvement'
> = {
  bug: 'bug',
  feature: 'feature',
  app: 'improvement',
};

const ALLOWED_ATTACHMENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);
const MAX_ATTACHMENTS = 3;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/**
 * 反馈工单的 module 字段：能归到具体工具就填工具 id（工单可按工具筛选）。
 * 任何反馈类型（含「应用反馈」）都要求选择工具，因此只要有选中的工具就保留其 id，
 * 让「应用反馈」也能按工具筛选；反馈类型已由 category='improvement' 与
 * diagnostics.feedbackType='app' 表达。仅未选工具时归到 'general'。
 *
 * selectedTool 直接来自 toolsConfig / useVisibleTools，前端不再维护工具白名单：
 * hwte-server 接受任意动态的 module slug，并通过内部概览接口
 * （GET /api/v1/internal/hwte/summary 的 tools 字段）自动同步工具目录。
 */
function resolveFeedbackModule(tool: { id: string } | null): string {
  return tool?.id?.trim() || 'general';
}

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `toolhub-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface NavigatorHighEntropyValues {
  architecture?: string;
  bitness?: string;
  platform?: string;
  platformVersion?: string;
}

interface NavigatorUADataLike {
  getHighEntropyValues?: (
    hints: string[],
  ) => Promise<NavigatorHighEntropyValues>;
}

async function detectOsInfo(): Promise<{
  osVersion?: string;
  osArch?: string;
}> {
  const ua = navigator.userAgent;
  const platform = navigator.platform || '';
  const nav = navigator as Navigator & { userAgentData?: NavigatorUADataLike };

  let high: NavigatorHighEntropyValues | null = null;
  try {
    high = (await nav.userAgentData?.getHighEntropyValues?.([
      'architecture',
      'bitness',
      'platform',
      'platformVersion',
    ])) ?? null;
  } catch {
    high = null;
  }

  let family = 'web';
  let platformLabel = '';
  let rawVersion = '';
  const highPlatform = (high?.platform || '').toLowerCase();
  if (
    highPlatform.includes('mac') ||
    /Mac OS X|Macintosh/.test(ua) ||
    /Mac/i.test(platform)
  ) {
    family = 'darwin';
    platformLabel = 'macOS';
    const match = ua.match(/Mac OS X ([\d_]+)/);
    rawVersion =
      high?.platformVersion ||
      (match ? match[1].replaceAll('_', '.') : '');
  } else if (
    highPlatform.includes('win') ||
    /Windows/.test(ua) ||
    /Win/i.test(platform)
  ) {
    family = 'windows';
    platformLabel = 'Windows';
    const match = ua.match(/Windows NT ([\d.]+)/);
    rawVersion = high?.platformVersion || match?.[1] || '';
  } else if (/Linux/.test(ua) || /Linux/i.test(platform)) {
    family = 'linux';
    platformLabel = 'Linux';
    rawVersion = high?.platformVersion || '';
  } else if (high?.platform) {
    platformLabel = high.platform;
    rawVersion = high.platformVersion || '';
  }
  const osVersion =
    platformLabel && rawVersion
      ? `${platformLabel} ${rawVersion}`
      : platformLabel || rawVersion;

  let arch = '';
  if (high?.architecture === 'arm') {
    arch = 'arm64';
  } else if (high?.architecture === 'x86') {
    arch = high.bitness === '64' ? 'amd64' : '386';
  } else if (/arm64|aarch64/i.test(ua)) {
    arch = 'arm64';
  } else if (/Win64|x86_64|WOW64/i.test(ua) || /x64/i.test(ua)) {
    arch = 'amd64';
  }

  return {
    osVersion: osVersion || undefined,
    osArch: family ? (arch ? `${family}-${arch}` : family) : undefined,
  };
}

function getSubmitErrorMessage(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const detail = error.response?.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    if (error.code === 'ECONNABORTED') return '反馈提交超时，请稍后重试';
    if (!error.response) return '无法连接反馈服务，请稍后重试';
  }
  return error instanceof Error ? error.message : '反馈提交失败，请稍后重试';
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function AttachmentRow({
  attachment,
  onRemove,
  onPreview,
}: {
  attachment: FeedbackAttachment;
  onRemove: (id: string) => void;
  onPreview: (attachment: FeedbackAttachment) => void;
}) {
  const { file, source, previewUrl } = attachment;

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-2.5">
      {previewUrl ? (
        <button
          type="button"
          aria-label={`预览 ${file.name}`}
          onClick={() => onPreview(attachment)}
          className="size-12 shrink-0 overflow-hidden rounded-md border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <img
            src={previewUrl}
            alt={file.name}
            className="size-full object-cover"
          />
        </button>
      ) : (
        <span className="flex size-12 shrink-0 items-center justify-center rounded-md bg-muted">
          <FileText className="size-5 text-muted-foreground" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{file.name}</span>
          <Badge
            variant={source.startsWith('auto-') ? 'secondary' : 'outline'}
            className="shrink-0"
          >
            {SOURCE_LABELS[source]}
          </Badge>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {formatFileSize(file.size)}
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`移除 ${file.name}`}
        onClick={() => onRemove(attachment.id)}
      >
        <X />
      </Button>
    </div>
  );
}

function AttachmentList({
  attachments,
  onRemove,
  onPreview,
}: {
  attachments: FeedbackAttachment[];
  onRemove: (id: string) => void;
  onPreview: (attachment: FeedbackAttachment) => void;
}) {
  if (attachments.length === 0) return null;

  return (
    <div className="grid gap-2" aria-label="已添加附件">
      {attachments.map((attachment) => (
        <AttachmentRow
          key={attachment.id}
          attachment={attachment}
          onRemove={onRemove}
          onPreview={onPreview}
        />
      ))}
    </div>
  );
}

function FeedbackTypePicker({
  selectedType,
  onSelect,
}: {
  selectedType: FeedbackType | null;
  onSelect: (value: FeedbackType) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>反馈类型</CardTitle>
        <CardDescription>默认选择 Bug提交，也可以切换为其他类型。</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-3 sm:grid-cols-3" role="group" aria-label="反馈类型">
          {FEEDBACK_TYPES.map((item) => {
            const Icon = item.icon;
            const selected = item.value === selectedType;
            return (
              <button
                key={item.value}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelect(item.value)}
                className={cn(
                  'flex items-start gap-3 rounded-lg border p-4 text-left transition-colors outline-none hover:bg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50',
                  selected
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-card',
                )}
              >
                <span
                  className={cn(
                    'flex size-9 shrink-0 items-center justify-center rounded-md',
                    selected
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-foreground',
                  )}
                >
                  <Icon className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {item.label}
                    {selected ? <Check className="size-3.5 text-primary" /> : null}
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {item.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

function FeedbackToolPicker({
  tools,
  isPending,
  selectedToolId,
  onSelect,
}: {
  tools: FeedbackToolOption[];
  isPending: boolean;
  selectedToolId: string | null;
  onSelect: (toolId: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>选择工具</CardTitle>
        <CardDescription>
          从工具页面进入时会自动选择当前工具。
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isPending ? (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Spinner className="size-3.5" />
            正在加载工具列表…
          </p>
        ) : tools.length > 0 ? (
          <div
            className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3"
            role="group"
            aria-label="选择工具"
          >
            {tools.map((tool) => {
              const Icon = tool.icon;
              const selected = tool.id === selectedToolId;
              return (
                <button
                  key={tool.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSelect(tool.id)}
                  className={cn(
                    'flex min-w-0 items-start gap-3 rounded-lg border p-3 text-left transition-colors outline-none hover:bg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50',
                    selected
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-card',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-8 shrink-0 items-center justify-center rounded-md',
                      selected
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-foreground',
                    )}
                  >
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      {tool.name}
                      {selected ? (
                        <Check className="size-3.5 text-primary" />
                      ) : null}
                    </span>
                    <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                      {tool.description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="py-4 text-sm text-muted-foreground">
            当前账号暂无可选择的工具。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function FeedbackContentCard({
  detail,
  onDetailChange,
  feedbackType,
  selectedTool,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  onPreviewAttachment,
}: {
  detail: string;
  onDetailChange: (value: string) => void;
  feedbackType: FeedbackTypeOption | null;
  selectedTool: { name: string } | null;
  attachments: FeedbackAttachment[];
  onAddFiles: (files: File[], source: FeedbackAttachmentSource) => void;
  onRemoveAttachment: (id: string) => void;
  onPreviewAttachment: (attachment: FeedbackAttachment) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const screenshotInputRef = useRef<HTMLInputElement>(null);

  return (
    <Card>
      <CardHeader>
        <CardTitle>反馈内容</CardTitle>
        <CardDescription>
          请尽量描述具体场景、操作步骤或期望结果，可同时上传文件或截图。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Field>
          <FieldLabel htmlFor="feedback-detail">问题描述</FieldLabel>
          <Textarea
            id="feedback-detail"
            value={detail}
            onChange={(event) => onDetailChange(event.target.value)}
            placeholder={
              feedbackType && selectedTool
                ? `请描述在「${selectedTool.name}」中遇到的${feedbackType.label}…`
                : '请填写具体的问题、场景或建议…'
            }
            maxLength={2000}
            rows={6}
          />
        </Field>

        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip data-icon="inline-start" />
              上传文件
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => screenshotInputRef.current?.click()}
            >
              <ImagePlus data-icon="inline-start" />
              上传截图
            </Button>
            <span className="text-xs text-muted-foreground">
              在工具页面点击反馈会自动附带当前页面截图；附件仅支持 PNG / JPEG / WebP 图片，最多 3 个、单个 10 MB、总计 25 MB。
            </span>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            className="sr-only"
            aria-label="上传文件"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              onAddFiles(files, 'file');
            }}
          />
          <input
            ref={screenshotInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            className="sr-only"
            aria-label="上传截图"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              onAddFiles(files, 'screenshot');
            }}
          />
          <AttachmentList
            attachments={attachments}
            onRemove={onRemoveAttachment}
            onPreview={onPreviewAttachment}
          />
        </div>
      </CardContent>
    </Card>
  );
}

/** 提交反馈页面：提交成功后返回来源页面。 */
export default function Feedback() {
  const navigate = useNavigate();
  const location = useLocation();
  const { visibleTools, isPending } = useVisibleTools();
  const [selectedType, setSelectedType] = useState<FeedbackType | null>('bug');
  const [selectedToolId, setSelectedToolId] = useState<string | null>(() =>
    peekPendingFeedbackToolId(),
  );
  const [detail, setDetail] = useState('');
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>(() =>
    peekPendingFeedbackAttachments(),
  );
  const [previewAttachment, setPreviewAttachment] =
    useState<FeedbackAttachment | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const clientRequestIdRef = useRef<string | null>(null);

  useEffect(() => {
    // 自动截图与自动工具选择已复制到页面状态，清空一次性传递数据
    clearPendingFeedbackAttachments();
  }, []);

  const feedbackType =
    FEEDBACK_TYPES.find((item) => item.value === selectedType) ?? null;
  const selectedTool =
    visibleTools.find((tool) => tool.id === selectedToolId) ?? null;
  const canSubmit = Boolean(feedbackType && selectedTool && detail.trim());

  const addAttachments = async (
    files: File[],
    source: FeedbackAttachmentSource,
  ) => {
    if (files.length === 0) return;

    let totalBytes = attachments.reduce(
      (sum, item) => sum + item.file.size,
      0,
    );
    const accepted: File[] = [];
    for (const file of files) {
      if (attachments.length + accepted.length >= MAX_ATTACHMENTS) {
        toast.error(`最多上传 ${MAX_ATTACHMENTS} 个附件`);
        break;
      }
      if (!ALLOWED_ATTACHMENT_TYPES.has(file.type)) {
        toast.error(`${file.name} 格式不支持，仅支持 PNG / JPEG / WebP 图片`);
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(`${file.name} 超过单个附件 10 MB 的限制`);
        continue;
      }
      if (totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        toast.error('附件总大小不能超过 25 MB');
        break;
      }
      totalBytes += file.size;
      accepted.push(file);
    }
    if (accepted.length === 0) return;

    const next = await Promise.all(
      accepted.map(async (file) => {
        const previewUrl = await readImagePreviewUrl(file);
        return createFeedbackAttachment(file, source, previewUrl);
      }),
    );
    setAttachments((prev) => [...prev, ...next]);
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || submitting || !feedbackType || !selectedTool) return;

    setSubmitting(true);
    setSubmitError('');
    const requestId = clientRequestIdRef.current ?? createRequestId();
    clientRequestIdRef.current = requestId;
    try {
      const osInfo = await detectOsInfo();
      const firstLine = detail.trim().split(/\r?\n/, 1)[0].trim();
      const titleSource = firstLine
        ? `[${feedbackType.label}][${selectedTool.name}] ${firstLine}`
        : `${feedbackType.label} - ${selectedTool.name}`;
      const payload = {
        category: CATEGORY_BY_TYPE[feedbackType.value],
        module: resolveFeedbackModule(selectedTool),
        severity: 'normal',
        title: titleSource.slice(0, 120),
        body: detail.trim(),
        appVersion: '1.0.0',
        buildCommit: import.meta.env.VITE_BUILD_COMMIT || undefined,
        ...osInfo,
        clientRequestId: requestId,
        diagnostics: {
          source: 'toolhub',
          feedbackType: feedbackType.value,
          tool: {
            id: selectedTool.id,
            name: selectedTool.name,
            path: selectedTool.path,
          },
          pageUrl: window.location.href,
          userAgent: navigator.userAgent,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
        },
      };
      const formData = new FormData();
      formData.append('payload', JSON.stringify(payload));
      for (const attachment of attachments) {
        formData.append('attachments', attachment.file, attachment.file.name);
      }

      const response = await api.post('/feedback/submit', formData, {
        timeout: 30_000,
      });
      const ticketId =
        typeof response.data?.id === 'string' ? response.data.id : '';
      toast.success(
        ticketId ? `反馈已提交，工单号 ${ticketId}` : '反馈已提交',
      );
      setDetail('');
      setAttachments([]);
      setPreviewAttachment(null);
      clientRequestIdRef.current = null;
      if (location.key === 'default') {
        navigate('/');
      } else {
        navigate(-1);
      }
    } catch (error) {
      const message = getSubmitErrorMessage(error);
      setSubmitError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="提交反馈"
        description="选择反馈类型和对应工具，描述你遇到的问题或建议。提交后将进入 HWTE 服务管理后台的反馈工单。"
      />

      <form className="flex flex-col gap-5" onSubmit={handleSubmit}>
        <FeedbackTypePicker
          selectedType={selectedType}
          onSelect={setSelectedType}
        />

        <FeedbackToolPicker
          tools={visibleTools}
          isPending={isPending}
          selectedToolId={selectedToolId}
          onSelect={setSelectedToolId}
        />

        <FeedbackContentCard
          detail={detail}
          onDetailChange={setDetail}
          feedbackType={feedbackType}
          selectedTool={selectedTool}
          attachments={attachments}
          onAddFiles={(files, source) => void addAttachments(files, source)}
          onRemoveAttachment={removeAttachment}
          onPreviewAttachment={setPreviewAttachment}
        />

        {submitError ? (
          <Alert variant="destructive">
            <AlertDescription>{submitError}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Check className="size-3.5" />
            提交后将发送到 HWTE 服务 toolhub 应用，可在该服务后台查看工单。
          </p>
          <Button type="submit" disabled={!canSubmit || submitting}>
            {submitting ? (
              <>
                <Spinner className="size-4" />
                提交中…
              </>
            ) : (
              '提交反馈'
            )}
          </Button>
        </div>
      </form>

      <Dialog
        open={previewAttachment !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewAttachment(null);
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="truncate pr-8">
              {previewAttachment?.file.name}
            </DialogTitle>
            <DialogDescription>
              {previewAttachment
                ? `${SOURCE_LABELS[previewAttachment.source]} · ${formatFileSize(previewAttachment.file.size)}`
                : ''}
            </DialogDescription>
          </DialogHeader>
          {previewAttachment?.previewUrl ? (
            <div className="flex max-h-[70vh] items-center justify-center overflow-auto rounded-lg border border-border bg-muted/20">
              <img
                src={previewAttachment.previewUrl}
                alt={previewAttachment.file.name}
                className="max-h-[70vh] w-auto max-w-full object-contain"
              />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
