import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download, RefreshCw } from 'lucide-react'

import api from '@/api/axios'
import FileDropZone from '@/components/FileDropZone'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { useTusUpload } from '@/hooks/useTusUpload'

interface FormatsResponse {
  families: Record<string, string>
  targets: Record<string, string[]>
  max_bytes: number
}

interface ConvertJob {
  job_id: string
  status: 'running' | 'done' | 'failed'
  phase: string
  target: string
  download_name: string
  size?: number
  message?: string
}

const ACCEPT =
  '.doc,.docx,.odt,.rtf,.txt,.html,.md,.xls,.xlsx,.ods,.csv,.ppt,.pptx,.odp,.pdf'
const UPLOADING_STATUSES = new Set([
  'hashing',
  'cache-checking',
  'uploading',
  'confirming',
])

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

const formatBytes = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

const FormatConvert: React.FC = () => {
  const upload = useTusUpload()
  const [file, setFile] = useState<File | null>(null)
  const [target, setTarget] = useState('')
  const [jobId, setJobId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [downloading, setDownloading] = useState(false)

  const formatsQuery = useQuery({
    queryKey: ['format-convert-formats'],
    queryFn: async () => {
      const response = await api.get<FormatsResponse>('/tools/format-convert/formats')
      return response.data
    },
    staleTime: 5 * 60 * 1000,
  })

  const jobQuery = useQuery({
    queryKey: ['format-convert-job', jobId],
    queryFn: async () => {
      const response = await api.get<ConvertJob>(`/tools/format-convert/jobs/${jobId}`)
      return response.data
    },
    enabled: Boolean(jobId),
    refetchInterval: (query) =>
      query.state.data?.status === 'running' ? 1000 : false,
  })

  const job = jobQuery.data ?? null
  const uploading = UPLOADING_STATUSES.has(upload.status)
  const converting = job?.status === 'running'
  const busy = uploading || converting || downloading
  const ext = file ? extensionOf(file.name) : ''
  const targets = formatsQuery.data?.targets[ext] ?? []

  const reset = () => {
    upload.reset()
    setFile(null)
    setTarget('')
    setJobId(null)
    setError('')
  }

  const handleSelect = async (nextFile: File) => {
    reset()
    const nextExt = extensionOf(nextFile.name)
    const formats = formatsQuery.data
    if (!formats || !formats.targets[nextExt]) {
      setError('不支持的文件格式，请选择 Word / Excel / PPT / PDF / Markdown 等常用文件')
      return
    }
    if (nextFile.size > formats.max_bytes) {
      setError(`文件超过 ${formatBytes(formats.max_bytes)} 上限`)
      return
    }
    setFile(nextFile)
    const options = formats.targets[nextExt]
    // PDF 是最常用的目标格式，存在时优先选中
    setTarget(options.includes('pdf') ? 'pdf' : (options[0] ?? ''))
    try {
      await upload.upload({ file: nextFile, metadata: { filename: nextFile.name } })
    } catch {
      // 错误通过 upload.error 展示
    }
  }

  const handleConvert = async () => {
    if (!upload.uploadId || !target) return
    setError('')
    setJobId(null)
    try {
      const response = await api.post<{ job_id: string }>('/tools/format-convert/jobs', {
        upload_id: upload.uploadId,
        target,
      })
      setJobId(response.data.job_id)
    } catch (err: unknown) {
      const detail =
        typeof err === 'object' &&
        err !== null &&
        'response' in err &&
        typeof err.response === 'object' &&
        err.response !== null &&
        'data' in err.response &&
        typeof err.response.data === 'object' &&
        err.response.data !== null &&
        'detail' in err.response.data &&
        typeof err.response.data.detail === 'string'
          ? err.response.data.detail
          : null
      setError(detail || '创建转换任务失败')
    }
  }

  const handleDownload = async () => {
    if (!job) return
    setDownloading(true)
    setError('')
    try {
      const response = await api.get<Blob>(`/tools/format-convert/jobs/${job.job_id}/file`, {
        responseType: 'blob',
      })
      const url = URL.createObjectURL(response.data)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = job.download_name
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    } catch {
      setError('下载失败，请重试')
    } finally {
      setDownloading(false)
    }
  }

  const uploadError = upload.error
  const jobError = job?.status === 'failed' ? job.message || '转换失败' : ''
  const message = error || uploadError || jobError

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent className="flex flex-col gap-5">
          <Field>
            <FieldLabel htmlFor="format-convert-file">源文件</FieldLabel>
            <FileDropZone
              id="format-convert-file"
              label="选择或拖入文件"
              description="Word / Excel / PPT / PDF / Markdown 等常用格式，最大 100 MB"
              accept={ACCEPT}
              file={file}
              disabled={busy}
              onSelect={(nextFile) => void handleSelect(nextFile)}
              onClear={reset}
            />
          </Field>

          {uploading ? (
            <div className="flex flex-col gap-1">
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300"
                  style={{ width: `${upload.progress}%` }}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {upload.status === 'hashing'
                  ? '正在计算文件校验值…'
                  : upload.status === 'cache-checking'
                    ? '正在检查缓存…'
                    : `正在上传 ${upload.progress}%`}
              </p>
            </div>
          ) : null}

          <div className="grid gap-4 md:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="format-convert-target">目标格式</FieldLabel>
              <Select
                value={target}
                onValueChange={setTarget}
                disabled={!upload.uploadId || busy || targets.length === 0}
              >
                <SelectTrigger id="format-convert-target">
                  <SelectValue placeholder="选择目标格式" />
                </SelectTrigger>
                <SelectContent>
                  {targets.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option.toUpperCase()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldDescription>
                {formatsQuery.isPending
                  ? '正在读取支持的格式…'
                  : targets.length > 0
                    ? `可转换为：${targets.map((item) => item.toUpperCase()).join('、')}`
                    : '先选择源文件'}
              </FieldDescription>
            </Field>

            <Field>
              <FieldLabel>转换</FieldLabel>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  onClick={() => void handleConvert()}
                  disabled={!upload.uploadId || !target || busy}
                >
                  {converting ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <RefreshCw data-icon="inline-start" />
                  )}
                  {converting ? '转换中…' : '开始转换'}
                </Button>
                {job?.status === 'done' ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleDownload()}
                    disabled={downloading}
                  >
                    {downloading ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <Download data-icon="inline-start" />
                    )}
                    下载 {job.download_name}
                  </Button>
                ) : null}
              </div>
              <FieldDescription>
                {converting
                  ? '服务端转换中，复杂文档可能需要几十秒'
                  : job?.status === 'done' && job.size
                    ? `已完成，文件大小 ${formatBytes(job.size)}`
                    : '转换完成后可下载'}
              </FieldDescription>
            </Field>
          </div>

          {message ? (
            <Alert variant="destructive">
              <AlertDescription>{message}</AlertDescription>
            </Alert>
          ) : null}

          {formatsQuery.isError ? (
            <Alert variant="destructive">
              <AlertDescription>无法读取支持的格式列表，请刷新重试</AlertDescription>
            </Alert>
          ) : null}

          <FieldGroup>
            <p className="text-xs text-muted-foreground">
              文件仅用于本次转换，任务产物保留 2 小时；扫描版 PDF 转 Word 以页面图片保留版面，
              PNG/JPG 按页打包为 ZIP。
            </p>
          </FieldGroup>
        </CardContent>
      </Card>
    </div>
  )
}

export default FormatConvert
