import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import api from '@/api/axios'
import { useTusUpload } from '@/hooks/useTusUpload'

export interface FormatsResponse {
  families: Record<string, string>
  targets: Record<string, string[]>
  max_bytes: number
}

export interface ConvertJob {
  job_id: string
  status: 'running' | 'done' | 'failed'
  phase: string
  target: string
  download_name: string
  size?: number
  message?: string
}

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

const apiDetail = (err: unknown): string | null => {
  if (typeof err !== 'object' || err === null || !('response' in err)) return null
  const response = err.response
  if (typeof response !== 'object' || response === null || !('data' in response)) {
    return null
  }
  const data = response.data
  if (typeof data !== 'object' || data === null || !('detail' in data)) return null
  return typeof data.detail === 'string' ? data.detail : null
}

/** 上传、格式矩阵、转换任务与下载的状态编排。 */
export function useFormatConvert() {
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
  const targets = formatsQuery.data?.targets[file ? extensionOf(file.name) : ''] ?? []

  const reset = () => {
    upload.reset()
    setFile(null)
    setTarget('')
    setJobId(null)
    setError('')
  }

  const selectFile = async (nextFile: File) => {
    reset()
    const formats = formatsQuery.data
    const ext = extensionOf(nextFile.name)
    if (!formats || !formats.targets[ext]) {
      setError('不支持的文件格式，请选择 Word / Excel / PPT / PDF / Markdown 等常用文件')
      return
    }
    if (nextFile.size > formats.max_bytes) {
      setError(`文件超过 ${Math.round(formats.max_bytes / (1024 * 1024))} MB 上限`)
      return
    }
    setFile(nextFile)
    const options = formats.targets[ext]
    // PDF 是最常用的目标格式，存在时优先选中
    setTarget(options.includes('pdf') ? 'pdf' : (options[0] ?? ''))
    try {
      await upload.upload({ file: nextFile, metadata: { filename: nextFile.name } })
    } catch {
      // 错误通过 upload.error 展示
    }
  }

  const convert = async () => {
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
      setError(apiDetail(err) || '创建转换任务失败')
    }
  }

  const download = async () => {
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
      setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch {
      setError('下载失败，请重试')
    } finally {
      setDownloading(false)
    }
  }

  const jobError = job?.status === 'failed' ? job.message || '转换失败' : ''
  return {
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
    message: error || upload.error || jobError,
    selectFile,
    convert,
    download,
    reset,
  }
}
