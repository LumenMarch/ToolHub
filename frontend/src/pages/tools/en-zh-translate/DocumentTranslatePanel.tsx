import { useEffect, useState } from 'react'
import { isAxiosError } from 'axios'
import { Download, FileText } from 'lucide-react'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import FileDropZone from '@/components/FileDropZone'
import { useTusUpload } from '@/hooks/useTusUpload'
import {
  createDocumentJob,
  documentPreviewUrl,
  downloadDocument,
  getApiErrorDetail,
  getDocumentJob,
  type BatchDirection,
  type DocumentJob,
} from './document'

const ACCEPT = '.pdf,.docx,.doc,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword'
const MAX_FILE_BYTES = 50 * 1024 * 1024
const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.doc']
const UPLOADING_STATUSES: Record<string, true> = {
  hashing: true,
  'cache-checking': true,
  uploading: true,
  confirming: true,
}

interface DocumentTranslatePanelProps {
  direction: BatchDirection
}

const PHASE_LABELS: Record<string, string> = {
  converting: '正在将 PDF / Word 转换为可翻译 Word…',
  parsing: '正在解析文档段落结构…',
  translating: '正在逐段翻译…',
  writing: '正在生成译文 Word 文档…',
  rendering: '正在生成文档预览…',
  done: '翻译完成',
  failed: '翻译失败',
}

const DocumentTranslatePanel: React.FC<DocumentTranslatePanelProps> = ({
  direction,
}) => {
  const upload = useTusUpload()
  const [file, setFile] = useState<File | null>(null)
  const [job, setJob] = useState<DocumentJob | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [downloading, setDownloading] = useState<'translated' | 'original' | null>(null)
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')

  const uploading = Boolean(UPLOADING_STATUSES[upload.status])
  const running = job?.status === 'running'
  const busy = starting || uploading || running

  useEffect(() => {
    if (!jobId) return
    let cancelled = false
    let timer: number | null = null
    let delay = 350

    const poll = async () => {
      try {
        const next = await getDocumentJob(jobId)
        if (cancelled) return
        setJob(next)
        setPollError('')
        delay = 350
        if (next.status === 'running') {
          timer = window.setTimeout(() => void poll(), 350)
        }
      } catch (err) {
        if (cancelled) return
        const message = getApiErrorDetail(err) || '获取文档翻译进度失败'
        const status = isAxiosError(err) ? err.response?.status : undefined
        if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          setJob(null)
          setJobId(null)
          setError(message)
          setPollError('')
          return
        }
        setPollError(`${message}，正在重试…`)
        delay = Math.min(delay * 2, 5000)
        timer = window.setTimeout(() => void poll(), delay)
      }
    }

    timer = window.setTimeout(() => void poll(), 350)
    return () => {
      cancelled = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [jobId])

  const resetJob = () => {
    upload.reset()
    setFile(null)
    setJob(null)
    setJobId(null)
    setError('')
    setPollError('')
  }

  const handleSelect = async (nextFile: File) => {
    resetJob()
    const lowerName = nextFile.name.toLowerCase()
    const ext = ALLOWED_EXTENSIONS.find((item) => lowerName.endsWith(item))
    if (!ext) {
      setError('仅支持导入 PDF、DOC、DOCX 文件')
      return
    }
    if (nextFile.size > MAX_FILE_BYTES) {
      setError(`文件超过 ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB 上限`)
      return
    }
    setFile(nextFile)
    setStarting(true)
    try {
      const uploadId = await upload.upload({
        file: nextFile,
        metadata: { filename: nextFile.name },
      })
      const created = await createDocumentJob(uploadId, direction)
      setJob(created)
      setJobId(created.job_id)
    } catch (err) {
      setError(getApiErrorDetail(err) || '文件处理失败，请重试')
    } finally {
      setStarting(false)
    }
  }

  const handleDownload = async (kind: 'translated' | 'original') => {
    if (!job) return
    setDownloading(kind)
    setError('')
    try {
      const filename =
        kind === 'translated' ? job.translated_name : job.original_name
      await downloadDocument(job.job_id, kind, filename)
    } catch (err) {
      setError(getApiErrorDetail(err) || '下载失败，请重试')
    } finally {
      setDownloading(null)
    }
  }

  const progressPercent =
    job && job.progress.total > 0
      ? Math.min(100, Math.round((job.progress.done / job.progress.total) * 100))
      : 0

  const phaseLabel = job ? PHASE_LABELS[job.phase] ?? job.phase : ''
  const uploadPercent = Math.max(0, Math.min(100, Math.round(upload.progress)))

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileText className="size-4" />
            导入 PDF / Word
          </CardTitle>
          <CardDescription>
            PDF 会自动转换为 Word 后逐段翻译；支持 DOCX / DOC。译文以 Word 文档形式保留原文结构。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <FileDropZone
            id="en-zh-document-file"
            accept={ACCEPT}
            label="选择 PDF / Word 文件"
            description="拖放或选择 PDF / DOCX / DOC 文件"
            file={file}
            onSelect={(nextFile) => void handleSelect(nextFile)}
            onClear={() => {
              if (!busy) resetJob()
            }}
            disabled={busy}
          />

          {uploading ? (
            <div className="flex flex-col gap-1">
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-200"
                  style={{ width: `${uploadPercent}%` }}
                />
              </div>
              <p className="text-xs text-muted-foreground">正在上传文件 {uploadPercent}%</p>
            </div>
          ) : null}

          {starting ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner data-icon="inline-start" />
              正在创建翻译任务…
            </p>
          ) : null}

          {job ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-sm font-medium">
                  {running ? <Spinner data-icon="inline-start" /> : null}
                  {phaseLabel}
                  {job.phase === 'translating' && job.progress.total > 0
                    ? ` ${job.progress.done}/${job.progress.total}`
                    : ''}
                </p>
                <span className="text-xs text-muted-foreground">
                  方向：
                  {job.direction === 'zh-en'
                    ? '中 → 英'
                    : job.direction === 'en-zh'
                      ? '英 → 中'
                      : '自动识别'}
                </span>
              </div>
              {running && job.progress.total > 0 ? (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-200"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              ) : null}
              {running ? (
                <p className="text-xs text-muted-foreground">
                  {job.phase === 'rendering'
                    ? '正在生成译文页面预览。完成后仅显示译文页面；查看原文请下载原文 Word。'
                    : '翻译完成后仅显示译文页面；查看原文请下载原文 Word。'}
                </p>
              ) : null}
              {job.status === 'failed' && job.error ? (
                <Alert variant="destructive">
                  <AlertDescription>{job.error}</AlertDescription>
                </Alert>
              ) : null}
              {job.status === 'done' && job.blocks.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleDownload('translated')}
                    disabled={downloading !== null}
                  >
                    {downloading === 'translated' ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <Download data-icon="inline-start" />
                    )}
                    下载译文 Word
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleDownload('original')}
                    disabled={downloading !== null}
                  >
                    {downloading === 'original' ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <Download data-icon="inline-start" />
                    )}
                    下载原文 Word
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {job && job.status === 'done' && job.preview?.ready ? (
            <div className="overflow-hidden rounded-xl border bg-muted/30">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2.5">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <FileText className="size-4" />
                  {job.source_name}
                </div>
                <span className="text-xs text-muted-foreground">
                  仅显示译文 · 滚轮浏览
                </span>
              </div>
              <div className="max-h-[75vh] overflow-y-auto overscroll-contain p-4 sm:p-6">
                <div className="flex flex-col items-center gap-6">
                  {Array.from(
                    { length: job.preview.translatedPages },
                    (_, index) => index + 1,
                  ).map((page) => (
                    <div key={page} className="w-full max-w-4xl">
                      <div className="mb-2 text-xs font-medium text-muted-foreground">
                        译文 · 第 {page} 页
                      </div>
                      <img
                        src={documentPreviewUrl(job.job_id, 'translated', page)}
                        alt={`译文第 ${page} 页`}
                        className="w-full rounded-sm border border-border bg-white shadow-sm"
                        loading="lazy"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : job && job.status === 'done' ? (
            <Alert>
              <AlertDescription>
                文档预览生成失败，请直接下载原文或译文 Word 查看。
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      {error || pollError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{error || pollError}</span>
            {file && !busy ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleSelect(file)}
              >
                重新开始
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}

export default DocumentTranslatePanel
