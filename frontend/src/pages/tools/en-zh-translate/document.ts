import api from '@/api/axios'
import { apiUrl } from '@/lib/base-path'

export type BatchDirection = 'auto' | 'en-zh' | 'zh-en'

export interface DocumentBlock {
  id: number
  kind: 'heading' | 'paragraph' | 'table_cell'
  text: string
  translated: string
  status: 'pending' | 'translating' | 'done' | 'skipped' | 'error'
}

export interface DocumentJob {
  job_id: string
  status: 'running' | 'done' | 'failed'
  phase: string
  direction: 'en-zh' | 'zh-en' | null
  source_name: string
  progress: { done: number; total: number }
  blocks: DocumentBlock[]
  error: string
  translated_name: string
  original_name: string
  preview?: {
    ready: boolean
    translatedPages: number
  }
}

export function getApiErrorDetail(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || !('response' in err)) return null
  const response = err.response
  if (typeof response !== 'object' || response === null || !('data' in response)) {
    return null
  }
  const data = response.data
  if (typeof data !== 'object' || data === null || !('detail' in data)) return null
  return typeof data.detail === 'string' ? data.detail : null
}

export async function createDocumentJob(
  uploadId: string,
  direction: BatchDirection,
): Promise<DocumentJob> {
  const response = await api.post<DocumentJob>('/tools/en-zh-translate/document/jobs', {
    upload_id: uploadId,
    direction,
  })
  return response.data
}

export async function getDocumentJob(jobId: string): Promise<DocumentJob> {
  const response = await api.get<DocumentJob>(
    `/tools/en-zh-translate/document/jobs/${jobId}`,
  )
  return response.data
}

export async function downloadDocument(
  jobId: string,
  kind: 'translated' | 'original',
  filename: string,
): Promise<void> {
  const response = await api.get<Blob>(
    `/tools/en-zh-translate/document/jobs/${jobId}/download`,
    { params: { kind }, responseType: 'blob' },
  )
  const url = URL.createObjectURL(response.data)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}


export function documentPreviewUrl(
  jobId: string,
  kind: 'original' | 'translated',
  page: number,
): string {
  return apiUrl(
    `/tools/en-zh-translate/document/jobs/${jobId}/preview/${kind}/${page}`,
  )
}
