import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, Languages, RefreshCw, Trash2 } from 'lucide-react'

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
import { Textarea } from '@/components/ui/textarea'
import DocumentTranslatePanel from './DocumentTranslatePanel'
import {
  streamEnZhTranslate,
  TranslateRequestError,
  type ResolvedDirection,
  type TranslateDirection,
  type TranslateResult,
} from './stream'

const MAX_CHARS = 6000

const DIRECTION_OPTIONS: Array<{ value: TranslateDirection; label: string }> = [
  { value: 'auto', label: '自动识别' },
  { value: 'en-zh', label: '英 → 中' },
  { value: 'zh-en', label: '中 → 英' },
]

const directionLabel = (direction: ResolvedDirection | null, requested: TranslateDirection): string => {
  if (requested === 'en-zh') return '英 → 中'
  if (requested === 'zh-en') return '中 → 英'
  if (direction === 'zh-en') return '中 → 英'
  if (direction === 'en-zh') return '英 → 中'
  return '自动识别'
}

const errorMessage = (err: unknown): string => {
  if (err instanceof TranslateRequestError) return err.message
  if (err instanceof Error && err.message) return err.message
  return '翻译失败，请稍后重试'
}

const EnZhTranslateTool: React.FC = () => {
  const [mode, setMode] = useState<'text' | 'document'>('text')
  const [input, setInput] = useState('')
  const [direction, setDirection] = useState<TranslateDirection>('auto')
  const [result, setResult] = useState('')
  const [meta, setMeta] = useState<TranslateResult | null>(null)
  const [translating, setTranslating] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const translateTimerRef = useRef<number | null>(null)

  const clearTranslateTimer = useCallback(() => {
    if (translateTimerRef.current !== null) {
      window.clearTimeout(translateTimerRef.current)
      translateTimerRef.current = null
    }
  }, [])

  useEffect(
    () => () => {
      abortRef.current?.abort()
      abortRef.current = null
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    [],
  )

  const stopTranslation = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setTranslating(false)
  }, [])

  const runTranslate = useCallback(
    async (text: string) => {
      if (!text) return
      if (text.length > MAX_CHARS) {
        setError(`单次最多翻译 ${MAX_CHARS} 个字符，请分段后重试`)
        return
      }

      stopTranslation()
      const controller = new AbortController()
      abortRef.current = controller
      setTranslating(true)
      setError('')
      setResult('')
      setMeta(null)
      setCopied(false)

      try {
        const translated = await streamEnZhTranslate({
          text,
          direction,
          signal: controller.signal,
          onDelta: (delta) => {
            if (abortRef.current === controller) setResult((prev) => prev + delta)
          },
        })
        if (abortRef.current !== controller) return
        setResult(translated.text)
        setMeta(translated)
      } catch (err) {
        if (abortRef.current !== controller) return
        setError(errorMessage(err))
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
          setTranslating(false)
        }
      }
    },
    [direction, stopTranslation],
  )

  // 输入或翻译方向变化后自动翻译；500ms 防抖避免每个按键都请求模型
  useEffect(() => {
    const text = input.trim()
    if (mode !== 'text' || !text) return
    translateTimerRef.current = window.setTimeout(() => {
      translateTimerRef.current = null
      void runTranslate(text)
    }, 500)
    return () => {
      if (translateTimerRef.current !== null) {
        window.clearTimeout(translateTimerRef.current)
        translateTimerRef.current = null
      }
    }
  }, [mode, input, runTranslate])

  const handleTranslate = () => {
    clearTranslateTimer()
    if (mode !== 'text' || abortRef.current) return
    void runTranslate(input.trim())
  }

  const handleClear = () => {
    clearTranslateTimer()
    stopTranslation()
    setInput('')
    setResult('')
    setMeta(null)
    setError('')
    setCopied(false)
  }

  const handleCopy = async () => {
    if (!result) return
    try {
      await navigator.clipboard.writeText(result)
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setError('复制失败，请手动选择译文复制')
    }
  }

  const canTranslate = Boolean(input.trim()) && !translating
  const activeDirection = directionLabel(meta?.direction ?? null, direction)

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 rounded-lg border p-1">
          <Button
            type="button"
            size="sm"
            variant={mode === 'text' ? 'default' : 'ghost'}
            onClick={() => setMode('text')}
          >
            文本翻译
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === 'document' ? 'default' : 'ghost'}
            onClick={() => {
              clearTranslateTimer()
              stopTranslation()
              setMode('document')
            }}
          >
            PDF / Word 翻译
          </Button>
        </div>
        <div className="flex items-center gap-1 rounded-lg border p-1">
          {DIRECTION_OPTIONS.map((option) => (
            <Button
              key={option.value}
              type="button"
              size="sm"
              variant={direction === option.value ? 'default' : 'ghost'}
              onClick={() => {
                if (direction === option.value) return
                clearTranslateTimer()
                stopTranslation()
                setDirection(option.value)
              }}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>

      <div className={mode === 'text' ? 'flex flex-col gap-4' : 'hidden'}>
        <Card>
          <CardHeader>
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2">
                <Languages className="size-4" />
                英汉互译
              </CardTitle>
              <CardDescription>
                输入或粘贴英文/中文文本后自动翻译，译文流式输出。
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent className="grid gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">原文</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {input.length} / {MAX_CHARS}
                </span>
              </div>
              <Textarea
                aria-label="待翻译文本"
                value={input}
                onChange={(event) => {
                  const next = event.target.value
                  clearTranslateTimer()
                  stopTranslation()
                  setInput(next)
                  if (!next.trim()) {
                    setResult('')
                    setMeta(null)
                    setError('')
                  }
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    void handleTranslate()
                  }
                }}
                placeholder="输入或粘贴要翻译的英文/中文内容，自动翻译"
                className="min-h-[320px] resize-y text-sm leading-6"
                maxLength={MAX_CHARS}
                spellCheck={false}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" onClick={() => void handleTranslate()} disabled={!canTranslate}>
                  {translating ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <RefreshCw data-icon="inline-start" />
                  )}
                  {translating ? '翻译中…' : '立即翻译'}
                </Button>
                {translating ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={stopTranslation}
                  >
                    停止
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" onClick={handleClear}>
                  <Trash2 data-icon="inline-start" />
                  清空
                </Button>
                <span className="ml-auto text-xs text-muted-foreground">
                  方向：{activeDirection}
                </span>
              </div>
            </div>

            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">译文</span>
                <div className="flex items-center gap-2">
                  {meta ? (
                    <span className="hidden text-xs text-muted-foreground sm:inline">
                      {meta.model} · {meta.elapsedMs} ms
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleCopy()}
                    disabled={!result}
                  >
                    {copied ? (
                      <Check data-icon="inline-start" />
                    ) : (
                      <Copy data-icon="inline-start" />
                    )}
                    {copied ? '已复制' : '复制译文'}
                  </Button>
                </div>
              </div>
              <div
                aria-label="翻译结果"
                aria-live="polite"
                className="min-h-[320px] flex-1 overflow-auto rounded-md border bg-muted/20 p-3 text-sm leading-6 whitespace-pre-wrap break-words"
              >
                {result || (
                  <span className="text-muted-foreground">
                    {translating ? '正在翻译…' : '译文会在这里实时显示'}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                翻译由 MiMo 模型服务完成；长文本可分段翻译以提升速度与完整度。
              </p>
            </div>
          </CardContent>
        </Card>

        {error ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{error}</span>
              {!translating && input.trim() ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleTranslate()}
                >
                  重试
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      <div className={mode === 'document' ? '' : 'hidden'}>
        <DocumentTranslatePanel direction={direction} />
      </div>
    </div>
  )
}

export default EnZhTranslateTool
