import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Download,
  FolderOpen,
  ImageIcon,
  Images,
  Trash2,
  X,
} from 'lucide-react'

import api from '@/api/axios'
import FileDropZone from '@/components/FileDropZone'
import LoadingOverlay from '@/components/LoadingOverlay'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty'
import { animateRowRemoval, useFlipList } from '@/hooks/useFlipList'
import { useTusUpload } from '@/hooks/useTusUpload'

/*
 * 图片转 PDF — 后端合成:
 * - 图片按列表顺序上传到服务器，由后端 PyMuPDF + Pillow 合成 PDF
 * - 每张图片一个页面,A4 按图片宽高比自动选竖版/横版,图片 contain 居中
 * - 任务异步执行，前端轮询进度并显示处理动画
 * - 任务产物与上传缓存按服务端 TTL 清理
 */

interface ImageItem {
  file: File
  /** 缩略图 data URL(生成失败时为 null,以图标占位) */
  thumb: string | null
}

interface ReadyState {
  url: string
  name: string
  pageCount: number
  size: number
  failures: string[]
}

interface ConvertJob {
  job_id: string
  status: 'running' | 'done' | 'failed'
  phase: string
  done: number
  total: number
  current: string
  page_count: number
  size: number
  failures: string[]
  download_name: string
  message?: string
}

interface ConvertProgress {
  stage: 'uploading' | 'submitting' | 'processing' | 'downloading'
  done: number
  total: number
  percent: number
  name: string
}

type Phase = 'upload' | 'processing' | 'ready'

/** 单张图片边长上限,与后端限制保持一致 */
const MAX_IMAGE_DIMENSION = 16384
/** 新增行的入场交错：间隔与总延迟上限（不按 index 线性铺开） */
const ROW_STAGGER_MS = 30
const ROW_STAGGER_CAP_MS = 180

const MERGE_RULES = [
  '每张图片一个页面,按列表顺序合并',
  '可拖入图片或文件夹(含子目录),文件夹按路径排序后合并',
  '页面自动选择 A4 竖版 / 横版,图片等比居中适配',
  '支持 jpg / png / webp / bmp / gif 等常见图片格式',
  '同名同大小文件视为重复,自动去重',
  '图片会上传到服务器处理后端合成,任务产物保留 2 小时',
  `单张图片边长上限 ${MAX_IMAGE_DIMENSION}px,超出将提示失败`,
]

const isImageFile = (file: File): boolean =>
  file.type.startsWith('image/') ||
  /\.(jpe?g|png|webp|bmp|gif|avif)$/i.test(file.name)

const itemKey = (file: File): string => `${file.name}:${file.size}`

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/** 生成 160px 宽的 JPEG 缩略图 data URL;任何失败(超大图/解码失败)返回 null。 */
const generateThumb = async (file: File): Promise<string | null> => {
  try {
    const bitmap = await createImageBitmap(file, { resizeWidth: 160 })
    try {
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(bitmap, 0, 0)
      return canvas.toDataURL('image/jpeg', 0.85)
    } finally {
      bitmap.close()
    }
  } catch {
    return null
  }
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

const wait = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  window.setTimeout(resolve, ms)
  return promise
}

const errorMessage = (err: unknown): string => {
  const detail = apiDetail(err)
  if (detail) return detail
  return err instanceof Error ? err.message : String(err)
}

const Metric: React.FC<{ label: string; value: string | number }> = ({
  label,
  value,
}) => (
  <div className="flex flex-col gap-1">
    <p className="text-xs text-muted-foreground">{label}</p>
    <p className="text-lg font-semibold tabular-nums">{value}</p>
  </div>
)

const ImageToPdf: React.FC = () => {
  const upload = useTusUpload()
  const abortUpload = upload.abort
  const [phase, setPhase] = useState<Phase>('upload')
  const [items, setItems] = useState<ImageItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [progress, setProgress] = useState<ConvertProgress | null>(null)
  const [ready, setReady] = useState<ReadyState | null>(null)
  const urlRef = useRef<string | null>(null)
  // 事件处理器同步读取的镜像:避免闭包捕获过期 items 导致追加丢失/覆盖。
  const itemsRef = useRef<ImageItem[]>([])
  // 每次转换的唯一令牌：重置/卸载后让仍在运行的异步步骤静默退出。
  const runTokenRef = useRef(0)
  const directoryInputRef = useRef<HTMLInputElement>(null)
  // 列表重排补间 + 移除淡出（见 hooks/useFlipList）
  const listRef = useFlipList<HTMLUListElement>()
  // 淡出中的行 key：挡住淡出期间的重复点击，避免同一行被删两次
  const removingRef = useRef(new Set<string>())

  // 组件卸载时中止上传并释放下载 object URL。
  useEffect(() => {
    return () => {
      runTokenRef.current += 1
      abortUpload()
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    }
  }, [abortUpload])

  /** 统一的状态更新入口:updater 是纯函数(只读 ref 计算 next),ref 写入发生在函数体而非 updater 回调内。 */
  const updateItems = (updater: (prev: ImageItem[]) => ImageItem[]) => {
    const next = updater(itemsRef.current)
    itemsRef.current = next
    setItems(next)
  }

  const handleSelectMultiple = (files: File[]) => {
    const images = files.filter(isImageFile)
    const rejected = files.length - images.length
    const prev = itemsRef.current
    const existing = new Set(prev.map((item) => itemKey(item.file)))
    const added = images.filter((file) => !existing.has(itemKey(file)))
    const duplicateCount = images.length - added.length
    const ignored = rejected + duplicateCount

    if (added.length === 0) {
      if (ignored > 0) {
        setNotice(`已忽略 ${ignored} 个文件(重复或非图片)`)
      }
      return
    }

    setError(null)
    setNotice(ignored > 0 ? `已忽略 ${ignored} 个文件(重复或非图片)` : null)
    updateItems((p) => [...p, ...added.map((file) => ({ file, thumb: null }))])
    for (const file of added) {
      void generateThumb(file).then((thumb) => {
        updateItems((p) => {
          const index = p.findIndex((item) => item.file === file)
          if (index === -1) return p
          const next = [...p]
          next[index] = { ...next[index], thumb }
          return next
        })
      })
    }
  }

  const handleDirectoryChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : []
    event.target.value = ''
    if (files.length === 0) return
    // 文件夹选择:webkitRelativePath 已含子目录路径,按路径排序保证确定性顺序。
    const sorted = [...files].sort((a, b) =>
      (a.webkitRelativePath || a.name).localeCompare(
        b.webkitRelativePath || b.name,
        undefined,
        { numeric: true, sensitivity: 'base' },
      ),
    )
    handleSelectMultiple(sorted)
  }

  const moveItem = (index: number, delta: -1 | 1) => {
    updateItems((p) => {
      const target = index + delta
      if (target < 0 || target >= p.length) return p
      const next = [...p]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  // 按 key 删除而非按下标：淡出期间列表可能已被其它操作改过，下标会删错行。
  const removeItem = (index: number) => {
    const target = itemsRef.current[index]
    if (!target) return
    const key = itemKey(target.file)
    if (removingRef.current.has(key)) return
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-flip-key="${CSS.escape(key)}"]`,
    )
    const drop = () => {
      removingRef.current.delete(key)
      updateItems((p) => p.filter((item) => itemKey(item.file) !== key))
    }
    if (!row) {
      drop()
      return
    }
    removingRef.current.add(key)
    animateRowRemoval(row, drop)
  }

  const handleReset = () => {
    runTokenRef.current += 1
    upload.abort()
    upload.reset()
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
    setReady(null)
    setProgress(null)
    removingRef.current.clear()
    updateItems(() => [])
    setError(null)
    setNotice(null)
    setPhase('upload')
  }

  const handleConvert = async () => {
    if (items.length === 0 || phase === 'processing') return
    const token = ++runTokenRef.current
    upload.reset()
    setPhase('processing')
    setError(null)
    setNotice(null)
    setReady(null)
    setProgress({
      stage: 'uploading',
      done: 0,
      total: items.length,
      percent: 0,
      name: items[0].file.name,
    })

    try {
      const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
      setProgress({
        stage: 'submitting',
        done: 0,
        total: items.length,
        percent: 0,
        name: '',
      })
      const created = await api.post<{ job_id: string }>(
        '/tools/image-to-pdf/jobs',
      )
      const jobId = created.data.job_id
      let uploadedBytes = 0

      for (let i = 0; i < items.length; i += 1) {
        if (runTokenRef.current !== token) return
        const item = items[i]
        const percent =
          totalBytes > 0 ? (uploadedBytes / totalBytes) * 100 : 0
        setProgress({
          stage: 'uploading',
          done: i,
          total: items.length,
          percent,
          name: item.file.name,
        })
        const uploadId = await upload.upload({
          file: item.file,
          metadata: { filename: item.file.name },
          onProgress: (sent) => {
            if (runTokenRef.current !== token) return
            const nextPercent =
              totalBytes > 0
                ? Math.min(100, ((uploadedBytes + sent) / totalBytes) * 100)
                : 0
            setProgress({
              stage: 'uploading',
              done: i,
              total: items.length,
              percent: nextPercent,
              name: item.file.name,
            })
          },
        })
        if (runTokenRef.current !== token) return
        setProgress({
          stage: 'uploading',
          done: i,
          total: items.length,
          percent: totalBytes > 0 ? (uploadedBytes / totalBytes) * 100 : 0,
          name: item.file.name,
        })
        await api.post<ConvertJob>(
          `/tools/image-to-pdf/jobs/${jobId}/images`,
          { upload_id: uploadId },
        )
        uploadedBytes += item.file.size
        setProgress({
          stage: 'uploading',
          done: i + 1,
          total: items.length,
          percent:
            totalBytes > 0
              ? Math.min(100, (uploadedBytes / totalBytes) * 100)
              : 100,
          name: item.file.name,
        })
      }

      if (runTokenRef.current !== token) return
      setProgress({
        stage: 'submitting',
        done: items.length,
        total: items.length,
        percent: 100,
        name: '',
      })
      await api.post<ConvertJob>(`/tools/image-to-pdf/jobs/${jobId}/start`)

      let job: ConvertJob | null = null
      for (;;) {
        if (runTokenRef.current !== token) return
        const response = await api.get<ConvertJob>(
          `/tools/image-to-pdf/jobs/${jobId}`,
        )
        const next = response.data
        if (next.status === 'failed') {
          throw new Error(next.message || '生成 PDF 失败')
        }
        if (next.status === 'done') {
          job = next
          break
        }
        setProgress({
          stage: 'processing',
          done: next.done,
          total: next.total || items.length,
          percent:
            next.total > 0
              ? Math.min(100, (next.done / next.total) * 100)
              : 0,
          name: next.current,
        })
        await wait(400)
      }

      setProgress({
        stage: 'downloading',
        done: items.length,
        total: items.length,
        percent: 100,
        name: job.download_name,
      })
      const fileResponse = await api.get<Blob>(
        `/tools/image-to-pdf/jobs/${jobId}/file`,
        { responseType: 'blob' },
      )
      if (runTokenRef.current !== token) return
      const url = URL.createObjectURL(fileResponse.data)
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
      urlRef.current = url
      setReady({
        url,
        name: job.download_name,
        pageCount: job.page_count,
        size: job.size || fileResponse.data.size,
        failures: job.failures ?? [],
      })
      setPhase('ready')
    } catch (err) {
      if (runTokenRef.current !== token) return
      setError(errorMessage(err) || '生成 PDF 失败')
      setPhase('upload')
    } finally {
      if (runTokenRef.current === token) setProgress(null)
    }
  }

  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
  const jpegCount = items.filter((item) =>
    /^image\/jpe?g$/i.test(item.file.type),
  ).length

  const progressDetail = (() => {
    if (!progress) return '准备中'
    if (progress.stage === 'uploading') {
      const action =
        upload.status === 'hashing'
          ? '正在校验'
          : upload.status === 'cache-checking'
            ? '正在检查缓存'
            : '正在上传'
      return `${action} ${Math.min(progress.done + 1, progress.total)}/${progress.total} · ${progress.name}`
    }
    if (progress.stage === 'submitting') return '正在创建后端任务…'
    if (progress.stage === 'processing') {
      return `后端处理中 ${Math.min(progress.done, progress.total)}/${progress.total}${progress.name ? ` · ${progress.name}` : ''}`
    }
    return '正在获取生成的 PDF…'
  })()

  const overlayProgress =
    phase !== 'processing'
      ? null
      : !progress
        ? null
        : progress.stage === 'uploading' &&
            (upload.status === 'hashing' || upload.status === 'cache-checking')
          ? null
          : Math.max(0, Math.min(1, progress.percent / 100))

  return (
    <div className="flex flex-col gap-6">
      {phase !== 'ready' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>选择图片</CardTitle>
              <CardDescription>
                {items.length > 0
                  ? `${items.length} 个文件 · ${formatBytes(totalBytes)}`
                  : '支持 jpg / png / webp 等常见图片格式。'}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <FileDropZone
                id="image-files"
                label="图片文件"
                description="支持 jpg / png / webp 等常见图片格式；可拖入图片或文件夹(含子目录)。"
                accept="image/*"
                multiple
                file={items[0]?.file ?? null}
                onSelect={(file) => handleSelectMultiple([file])}
                onSelectMultiple={handleSelectMultiple}
                onClear={handleReset}
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <input
                  ref={directoryInputRef}
                  type="file"
                  className="sr-only"
                  multiple
                  // @ts-expect-error webkitdirectory 是非标准属性,用于文件夹选择
                  webkitdirectory=""
                  onChange={handleDirectoryChange}
                  aria-label="选择图片文件夹"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => directoryInputRef.current?.click()}
                >
                  <FolderOpen data-icon="inline-start" />
                  选择文件夹
                </Button>
                <span className="text-xs text-muted-foreground">
                  自动递归收集子目录图片
                </span>
              </div>

              {items.length > 0 ? (
                <>
                  <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
                    <Metric label="图片数" value={items.length} />
                    <Metric label="总大小" value={formatBytes(totalBytes)} />
                    <Metric label="JPEG 直通" value={jpegCount} />
                    <Metric label="预估页数" value={items.length} />
                  </div>
                  <ul ref={listRef} className="flex flex-col gap-2">
                    {items.map((item, index) => (
                      <li
                        key={itemKey(item.file)}
                        data-flip-key={itemKey(item.file)}
                        className="flex animate-in fade-in-0 items-center gap-3 rounded-lg border p-2 animation-duration-150 fill-mode-backwards ease-out-strong"
                        style={{
                          animationDelay: `${Math.min(index * ROW_STAGGER_MS, ROW_STAGGER_CAP_MS)}ms`,
                        }}
                      >
                        {item.thumb ? (
                          <img
                            src={item.thumb}
                            alt=""
                            className="size-14 shrink-0 rounded-md bg-muted object-cover"
                          />
                        ) : (
                          <span className="flex size-14 shrink-0 items-center justify-center rounded-md bg-muted">
                            <ImageIcon className="size-4 text-muted-foreground" />
                          </span>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm">
                            {index + 1}. {item.file.name}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {formatBytes(item.file.size)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => moveItem(index, -1)}
                            disabled={index === 0}
                            aria-label={`上移 ${item.file.name}`}
                          >
                            <ArrowUp />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => moveItem(index, 1)}
                            disabled={index === items.length - 1}
                            aria-label={`下移 ${item.file.name}`}
                          >
                            <ArrowDown />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => removeItem(index)}
                            aria-label={`移除 ${item.file.name}`}
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>尚未选择图片</EmptyTitle>
                    <EmptyDescription>
                      请先选择至少一张图片。
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}

              <div className="flex flex-col gap-3">
                <Button
                  type="button"
                  onClick={() => void handleConvert()}
                  disabled={items.length === 0}
                >
                  <ImageIcon data-icon="inline-start" />
                  合并为 PDF
                </Button>
                {notice ? (
                  <Alert>
                    <AlertDescription>{notice}</AlertDescription>
                  </Alert>
                ) : null}
                {error ? (
                  <Alert variant="destructive">
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                ) : null}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>合并规则</CardTitle>
              <CardDescription>
                图片会上传到服务器处理，任务产物保留 2 小时。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-col gap-2 text-sm text-muted-foreground">
                {MERGE_RULES.map((rule) => (
                  <li key={rule} className="rounded-lg border bg-muted/30 px-3 py-2">
                    {rule}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        </div>
      ) : null}

      <LoadingOverlay
        loading={phase === 'processing'}
        progress={overlayProgress}
        message="正在生成 PDF"
        detail={progressDetail}
      />

      {phase === 'ready' && ready ? (
        <>
          <div className="grid animate-in fade-in-0 slide-in-from-bottom-1 grid-cols-1 gap-6 animation-duration-200 fill-mode-backwards ease-out-strong lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>PDF 已生成</CardTitle>
                <CardDescription>
                  {ready.pageCount} 页 · {formatBytes(ready.size)} ·{' '}
                  {items.length} 张图片
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2">
                <Button asChild>
                  <a href={ready.url} download={ready.name}>
                    <Download data-icon="inline-start" />
                    下载 PDF
                  </a>
                </Button>
                <Button type="button" variant="outline" onClick={handleReset}>
                  <X data-icon="inline-start" />
                  重新开始
                </Button>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>页面清单</CardTitle>
                <CardDescription>共 {ready.pageCount} 页</CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="flex flex-col gap-2">
                  {items.map((item, index) => (
                    <li
                      key={itemKey(item.file)}
                      className="flex items-center gap-3 rounded-lg border p-2"
                    >
                      {item.thumb ? (
                        <img
                          src={item.thumb}
                          alt=""
                          className="size-8 shrink-0 rounded-md object-cover"
                        />
                      ) : (
                        <Images className="size-8 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 truncate text-sm">
                        {index + 1} · {item.file.name}
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </div>

          {ready.failures.length > 0 ? (
            <Alert variant="destructive">
              <AlertTitle>部分图片处理失败</AlertTitle>
              <AlertDescription>
                <ul className="flex flex-col gap-1">
                  {ready.failures.map((failure) => (
                    <li key={failure}>{failure}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export default ImageToPdf
