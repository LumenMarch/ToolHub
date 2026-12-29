import { Download, RefreshCw } from 'lucide-react'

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
import { useFormatConvert } from './useFormatConvert'

const ACCEPT =
  '.doc,.docx,.odt,.rtf,.txt,.html,.md,.xls,.xlsx,.ods,.csv,.ppt,.pptx,.odp,.pdf'

const formatBytes = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

const uploadLabel = (status: string, progress: number) => {
  if (status === 'hashing') return '正在计算文件校验值…'
  if (status === 'cache-checking') return '正在检查缓存…'
  return `正在上传 ${progress}%`
}

const UploadProgress: React.FC<{ status: string; progress: number }> = ({
  status,
  progress,
}) => (
  <div className="flex flex-col gap-1">
    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
      <div
        className="h-full rounded-full bg-primary transition-[width] duration-300"
        style={{ width: `${progress}%` }}
      />
    </div>
    <p className="text-xs text-muted-foreground">{uploadLabel(status, progress)}</p>
  </div>
)

const TargetHint: React.FC<{ pending: boolean; targets: string[] }> = ({
  pending,
  targets,
}) => {
  if (pending) return <>正在读取支持的格式…</>
  if (targets.length === 0) return <>先选择源文件</>
  return <>可转换为：{targets.map((item) => item.toUpperCase()).join('、')}</>
}

const ConvertActions: React.FC<{
  canConvert: boolean
  converting: boolean
  downloadName: string | null
  downloading: boolean
  onConvert: () => void
  onDownload: () => void
}> = ({ canConvert, converting, downloadName, downloading, onConvert, onDownload }) => (
  <div className="flex flex-wrap items-center gap-2">
    <Button type="button" onClick={onConvert} disabled={!canConvert}>
      {converting ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <RefreshCw data-icon="inline-start" />
      )}
      {converting ? '转换中…' : '开始转换'}
    </Button>
    {downloadName ? (
      <Button type="button" variant="outline" onClick={onDownload} disabled={downloading}>
        {downloading ? (
          <Spinner data-icon="inline-start" />
        ) : (
          <Download data-icon="inline-start" />
        )}
        下载 {downloadName}
      </Button>
    ) : null}
  </div>
)

const ConvertHint: React.FC<{ converting: boolean; size?: number }> = ({
  converting,
  size,
}) => {
  if (converting) return <>服务端转换中，复杂文档可能需要几十秒</>
  if (size) return <>已完成，文件大小 {formatBytes(size)}</>
  return <>转换完成后可下载</>
}

const FormatConvert: React.FC = () => {
  const convert = useFormatConvert()
  const {
    formatsQuery,
    upload,
    file,
    target,
    setTarget,
    job,
    uploading,
    converting,
    busy,
    targets,
    downloading,
    message,
  } = convert
  const maxMb = Math.round(
    (formatsQuery.data?.max_bytes ?? 500 * 1024 * 1024) / (1024 * 1024),
  )

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent className="flex flex-col gap-5">
          <Field>
            <FieldLabel htmlFor="format-convert-file">源文件</FieldLabel>
            <FileDropZone
              id="format-convert-file"
              label="选择或拖入文件"
              description={`Word / Excel / PPT / PDF / Markdown 等常用格式，最大 ${maxMb} MB`}
              accept={ACCEPT}
              file={file}
              disabled={busy}
              onSelect={(nextFile) => void convert.selectFile(nextFile)}
              onClear={convert.reset}
            />
          </Field>

          {uploading ? (
            <UploadProgress status={upload.status} progress={upload.progress} />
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
                <TargetHint pending={formatsQuery.isPending} targets={targets} />
              </FieldDescription>
            </Field>

            <Field>
              <FieldLabel>转换</FieldLabel>
              <ConvertActions
                canConvert={Boolean(upload.uploadId && target && !busy)}
                converting={converting}
                downloadName={job?.status === 'done' ? job.download_name : null}
                downloading={downloading}
                onConvert={() => void convert.convert()}
                onDownload={() => void convert.download()}
              />
              <FieldDescription>
                <ConvertHint converting={converting} size={job?.size} />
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
