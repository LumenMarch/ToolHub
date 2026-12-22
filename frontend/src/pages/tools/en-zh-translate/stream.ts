import { postSse, SseHttpError } from '../../../lib/sse'
import type { LlmErrorPayload } from '../../../types/llm'

export type TranslateDirection = 'auto' | 'en-zh' | 'zh-en'
export type ResolvedDirection = 'en-zh' | 'zh-en'

export class TranslateRequestError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(payload: LlmErrorPayload) {
    super(payload.message)
    this.name = 'TranslateRequestError'
    this.code = payload.code
    this.retryable = payload.retryable
  }
}

export interface TranslateResult {
  text: string
  direction: ResolvedDirection
  model: string
  provider: string
  cached: boolean
  elapsedMs: number
}

interface StreamOptions {
  text: string
  direction: TranslateDirection
  onDelta?: (text: string) => void
  signal?: AbortSignal
}

function safeParse(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

function toTranslateError(err: SseHttpError): TranslateRequestError {
  const detail = err.detail as Partial<LlmErrorPayload> | null
  if (detail && typeof detail.code === 'string') {
    return new TranslateRequestError({
      code: detail.code,
      message: typeof detail.message === 'string' ? detail.message : err.message,
      retryable: Boolean(detail.retryable),
    })
  }
  return new TranslateRequestError({
    code: `http_${err.status}`,
    message: err.message,
    retryable: err.status === 429 || err.status >= 500,
  })
}

/** 消费后端英汉互译 SSE 流；done 事件返回完整译文与方向元数据。 */
export async function streamEnZhTranslate(options: StreamOptions): Promise<TranslateResult> {
  const { text, direction, onDelta, signal } = options
  const pieces: string[] = []
  const outcome: {
    result?: TranslateResult
    failure?: LlmErrorPayload
  } = {}

  try {
    await postSse('/tools/en-zh-translate/stream', {
      body: { text, direction },
      signal,
      onEvent: (event) => {
        const data = safeParse(event.data)
        if (event.event === 'delta') {
          const delta = typeof data?.text === 'string' ? data.text : ''
          if (delta) {
            pieces.push(delta)
            onDelta?.(delta)
          }
          return
        }
        if (event.event === 'done') {
          const resolved = data?.direction === 'zh-en' ? 'zh-en' : 'en-zh'
          outcome.result = {
            text: pieces.join(''),
            direction: resolved,
            model: String(data?.model ?? ''),
            provider: String(data?.provider ?? ''),
            cached: Boolean(data?.cached),
            elapsedMs: Number(data?.elapsedMs ?? 0),
          }
          return
        }
        if (event.event === 'error') {
          outcome.failure = {
            code: String(data?.code ?? 'llm_error'),
            message: String(data?.message ?? '翻译服务调用失败'),
            retryable: Boolean(data?.retryable),
          }
        }
      },
    })
  } catch (err) {
    if (err instanceof SseHttpError) throw toTranslateError(err)
    throw err
  }

  if (outcome.failure) throw new TranslateRequestError(outcome.failure)
  if (!outcome.result) {
    throw new TranslateRequestError({
      code: 'llm_bad_response',
      message: '翻译服务未返回完整结果，请重试',
      retryable: true,
    })
  }
  if (!outcome.result.text) {
    throw new TranslateRequestError({
      code: 'llm_empty_response',
      message: '翻译服务未返回译文，请重试',
      retryable: true,
    })
  }
  return outcome.result
}
