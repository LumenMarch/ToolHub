import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import {
  Ban,
  BarChart3,
  FileCode,
  ImageIcon,
  RefreshCw,
} from 'lucide-react'

import api from '@/api/axios'
import FileDropZone from '@/components/FileDropZone'
import { LoadingSignal } from '@/components/LoadingSignal'
import { useTusUpload } from '@/hooks/useTusUpload'
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  LazyBoxPlotChart,
  type BoxGroup,
  type BoxPlotChartHandle,
  type WhiskerMode,
} from './chart'
import { SearchableMultiSelect } from './searchable-multi-select'
import { SearchableSelect } from './searchable-select'
import {
  clearBoxPlotTask,
  readBoxPlotTask,
  writeBoxPlotTask,
  type BoxPlotDisplayMode as ImageDisplayMode,
  type BoxPlotQuartileMethod as QuartileMethod,
  type BoxPlotTaskSnapshot,
  type BoxPlotTimeUnit as TimeUnit,
} from './taskSession'

/*
 * API 契约：
 *   POST /tools/box-plot/columns    body { upload_id } → 列类型 + 前 5 行预览
 *   POST /tools/box-plot/analyze    body { upload_id, value_col, group_col? }
 *                                    → 各分组统计量（同步，无轮询）
 * 图表渲染与 SVG/PNG 导出均在客户端完成。
 *
 * 交互设计（对照 Apple HIG）：
 * - 选文件后自动上传并预填默认列（减少决策）——Direct manipulation；
 * - 上传中可取消（Progress: allow halting）；
 * - 图表直接显示在下方，更改列后自动刷新；
 * - 「更换文件」重置上传。
 */

interface ColumnMeta {
  name: string
  kind: 'numeric' | 'text' | 'datetime' | 'other'
  nonNullCount: number
  // 采样行内的唯一值数量（含空值）
  distinctCount: number
}

interface ColumnsResponse {
  filename: string
  rows: number
  sampled: boolean
  columns: ColumnMeta[]
  previewColumns: string[]
  previewRows: string[][]
  excludedRows: number
}

interface AnalyzeResponse {
  filename: string
  valueColumn: string
  groupColumn: string | null
  groupTimeUnit: TimeUnit | null
  quartileMethod: string
  whisker: 'tukey'
  totalRows: number
  usedRows: number
  skippedRows: number
  excludedFailRows: number
  failColumn: string | null
  groups: BoxGroup[]
}

type Phase = 'upload' | 'restoring' | 'configure'

const NG_GROUP = '__none__'
const MAX_GROUPS = 200
const DEFAULT_STATIONS_PER_GROUP = 10
const TIME_UNIT_LABELS: Record<TimeUnit, string> = {
  day: '按日',
  shift: '按 8 小时班次',
  hour: '按小时',
}

const toCamel = <T extends Record<string, unknown>>(record: T): Record<string, unknown> => {
  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    const camel = key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
    output[camel] = value
  }
  return output
}

const readErrorMessage = (error: unknown): string => {
  const response = (error as { response?: { data?: { detail?: string } } })?.response
  return response?.data?.detail || '处理失败，请稍后重试'
}

const readHttpStatus = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } })?.response?.status

const uploadStateLabel = (status: string): string => {
  switch (status) {
    case 'hashing':
      return '正在校验内容'
    case 'cache-checking':
      return '查找缓存'
    case 'uploading':
      return '正在上传'
    case 'confirming':
      return '完成中'
    case 'completed':
      return '已完成'
    case 'error':
      return '上传失败'
    default:
      return '准备中'
  }
}

const BoxPlotTool: React.FC = () => {
  const chartHandlesRef = useRef<Record<number, BoxPlotChartHandle | null>>({})

  // 任务模式：首次渲染时读取上次任务的 uploadId 与全部展示配置
  const [initialTask] = useState<BoxPlotTaskSnapshot | null>(() => readBoxPlotTask())
  const [restoringSnapshot, setRestoringSnapshot] = useState<BoxPlotTaskSnapshot | null>(
    initialTask,
  )
  const [phase, setPhase] = useState<Phase>(initialTask ? 'restoring' : 'upload')
  const [taskUploadId, setTaskUploadId] = useState(initialTask?.uploadId ?? '')
  const [file, setFile] = useState<File | null>(null)
  const [columns, setColumns] = useState<ColumnsResponse | null>(null)
  const [valueColumn, setValueColumn] = useState(initialTask?.valueColumn ?? '')
  const [groupColumn, setGroupColumn] = useState<string>(
    initialTask?.groupColumn ?? NG_GROUP,
  )
  const [timeUnit, setTimeUnit] = useState<TimeUnit>(initialTask?.timeUnit ?? 'day')
  const [groupValueOptions, setGroupValueOptions] = useState<string[]>([])
  const [groupValueTotal, setGroupValueTotal] = useState(0)
  const [groupValuesTruncated, setGroupValuesTruncated] = useState(false)
  const [groupValuesError, setGroupValuesError] = useState(false)
  // 已加载分组值选项对应的参数键；分析必须等待当前勾选条件下的选项就绪
  const [groupValuesReadyKey, setGroupValuesReadyKey] = useState('')
  const [selectedGroupValues, setSelectedGroupValues] = useState<string[]>(
    initialTask?.selectedGroupValues ?? [],
  )
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null)
  const [whiskerMode, setWhiskerMode] = useState<WhiskerMode>(
    initialTask?.whiskerMode ?? 'tukey',
  )
  const [quartileMethod, setQuartileMethod] = useState<QuartileMethod>(
    initialTask?.quartileMethod ?? 'JMP',
  )
  const [excludeFail, setExcludeFail] = useState(initialTask?.excludeFail ?? true)
  const [showFences, setShowFences] = useState(initialTask?.showFences ?? false)
  const [showValues, setShowValues] = useState(initialTask?.showValues ?? false)
  // 图片展示分组：每组包含多少个 Station / 分组值，以及只显示单图还是全部图片
  // 输入框用 draft，失焦或回车后才提交并重绘图表，避免逐字输入时反复重算/重建 ECharts
  const [stationsPerGroup, setStationsPerGroup] = useState(
    initialTask?.stationsPerGroup ?? DEFAULT_STATIONS_PER_GROUP,
  )
  const [stationsPerGroupDraft, setStationsPerGroupDraft] = useState(
    String(initialTask?.stationsPerGroup ?? DEFAULT_STATIONS_PER_GROUP),
  )
  const [isGroupingPending, startGroupingTransition] = useTransition()
  const [displayMode, setDisplayMode] = useState<ImageDisplayMode>(
    initialTask?.displayMode ?? 'all',
  )
  const [selectedChunkIndex, setSelectedChunkIndex] = useState(
    initialTask?.selectedChunkIndex ?? 0,
  )
  const [error, setError] = useState('')
  const [analyzing, setAnalyzing] = useState(false)
  const [exporting, setExporting] = useState(false)
  // 请求代际计数：换文件/重置/新请求会使旧代际失效，过期响应不得提交状态
  const columnsGenRef = useRef(0)
  const analyzeGenRef = useRef(0)
  const groupValuesGenRef = useRef(0)

  const upload = useTusUpload({
    onSuccess: (uploadId) => {
      setTaskUploadId(uploadId)
      setRestoringSnapshot(null)
      void loadColumns(uploadId)
    },
  })

  const loadColumns = useCallback(async (
    uploadId: string,
    restoredTask?: BoxPlotTaskSnapshot,
  ) => {
    const gen = ++columnsGenRef.current
    try {
      const response = await api.post<Record<string, unknown> & ColumnsResponse>(
        '/tools/box-plot/columns',
        { upload_id: uploadId },
      )
      if (gen !== columnsGenRef.current) return // 已被更新的选择/重置取代
      const raw = toCamel(response.data) as unknown as Record<string, unknown>
      // 嵌套数组需深层转换（columns / previewRows 等仍为 snake_case）
      if (Array.isArray(raw.columns)) {
        raw.columns = (raw.columns as Record<string, unknown>[]).map((c) => toCamel(c))
      }
      const cameled = raw as unknown as ColumnsResponse
      if (cameled.columns.length === 0) {
        setError('数据文件没有任何列')
        return
      }
      const numericNames = cameled.columns
        .filter((column) => column.kind === 'numeric')
        .map((column) => column.name)
      let nextValue = ''
      let nextGroup = NG_GROUP
      let nextTimeUnit: TimeUnit = 'day'
      if (restoredTask) {
        nextValue = numericNames.includes(restoredTask.valueColumn)
          ? restoredTask.valueColumn
          : (numericNames[0] ?? '')
        const groupCandidate = cameled.columns.find(
          (column) => column.name === restoredTask.groupColumn,
        )
        const groupIsValid =
          restoredTask.groupColumn === NG_GROUP ||
          Boolean(
            groupCandidate &&
              groupCandidate.name !== nextValue &&
              groupCandidate.nonNullCount > 0 &&
              (groupCandidate.kind === 'datetime' ||
                (groupCandidate.distinctCount > 1 &&
                  groupCandidate.distinctCount <= MAX_GROUPS)),
          )
        if (groupIsValid) {
          nextGroup = restoredTask.groupColumn
        } else {
          const defaultGroup = cameled.columns.find(
            (column) =>
              column.name !== nextValue &&
              column.kind === 'text' &&
              column.distinctCount > 1 &&
              column.distinctCount <= MAX_GROUPS,
          )
          nextGroup = defaultGroup?.name ?? NG_GROUP
        }
        nextTimeUnit = restoredTask.timeUnit
      } else if (numericNames.length > 0) {
        nextValue = numericNames[0]
        const defaultGroup = cameled.columns.find(
          (column) =>
            column.name !== nextValue &&
            column.kind === 'text' &&
            column.distinctCount > 1 &&
            column.distinctCount <= MAX_GROUPS,
        )
        nextGroup = defaultGroup?.name ?? NG_GROUP
      }
      setValueColumn(nextValue)
      setGroupColumn(nextGroup)
      setTimeUnit(nextTimeUnit)
      setColumns(cameled)
      setPhase('configure')
    } catch (err) {
      if (gen !== columnsGenRef.current) return
      if (restoredTask) {
        const status = readHttpStatus(err)
        if (status === 404 || status === 409 || status === 410) {
          clearBoxPlotTask()
          setTaskUploadId('')
          setRestoringSnapshot(null)
          setColumns(null)
          setAnalysis(null)
          setPhase('upload')
          setError('上次任务文件已失效，请重新选择文件')
          return
        }
        // 网络等临时错误：保留任务快照与 uploadId，允许在提示条上重试恢复
        setError(readErrorMessage(err))
        setPhase('upload')
        return
      }
      // 保留上传文件与 uploadId，停留当前阶段并允许重试解析
      setError(readErrorMessage(err))
    }
  }, [])

  /** 更换文件/重制任务时释放旧的后台上传句柄（共享内容缓存不删除）。 */
  const releaseTaskUpload = useCallback((uploadId: string) => {
    if (!uploadId) return
    void api.delete(`/upload/tus/${encodeURIComponent(uploadId)}`).catch(() => undefined)
  }, [])

  const handleFileSelect = useCallback(
    async (selected: File) => {
      const previousUploadId = taskUploadId
      columnsGenRef.current += 1 // 使在途的旧列解析响应失效
      analyzeGenRef.current += 1
      groupValuesGenRef.current += 1
      // 新文件开始新任务：清理旧任务快照并释放旧上传句柄
      clearBoxPlotTask()
      setRestoringSnapshot(null)
      setTaskUploadId('')
      if (previousUploadId) releaseTaskUpload(previousUploadId)
      setFile(selected)
      setError('')
      setColumns(null)
      setAnalysis(null)
      setValueColumn('')
      setGroupColumn(NG_GROUP)
      setTimeUnit('day')
      setGroupValueOptions([])
      setGroupValuesError(false)
      setGroupValuesReadyKey('')
      setSelectedGroupValues([])
      setQuartileMethod('JMP')
      setWhiskerMode('tukey')
      setExcludeFail(true)
      setShowFences(false)
      setShowValues(false)
      setStationsPerGroup(DEFAULT_STATIONS_PER_GROUP)
      setStationsPerGroupDraft(String(DEFAULT_STATIONS_PER_GROUP))
      setDisplayMode('all')
      setSelectedChunkIndex(0)
      setPhase('upload')
      try {
        await upload.upload({ file: selected, metadata: { filename: selected.name } })
      } catch {
        // 错误状态已由 useTusUpload 写入
      }
    },
    [releaseTaskUpload, taskUploadId, upload],
  )

  const handleCancelUpload = useCallback(() => {
    columnsGenRef.current += 1 // 取消后丢弃在途解析响应
    analyzeGenRef.current += 1
    groupValuesGenRef.current += 1
    setAnalyzing(false) // 代际失效后旧请求 finally 不再收尾，需在此清除加载态
    upload.abort()
    clearBoxPlotTask()
    setRestoringSnapshot(null)
    setTaskUploadId('')
    setFile(null)
    setGroupValuesError(false)
    setGroupValuesReadyKey('')
    setError('')
  }, [upload])

  /** 更换文件 / 重新制作任务：释放旧任务，恢复默认配置并回到上传阶段。 */
  const handleReset = useCallback(() => {
    columnsGenRef.current += 1
    analyzeGenRef.current += 1
    groupValuesGenRef.current += 1
    setAnalyzing(false) // 同上：防止分析中重置后"统计计算中…"卡住
    const previousUploadId = taskUploadId
    upload.reset()
    clearBoxPlotTask()
    setRestoringSnapshot(null)
    setTaskUploadId('')
    if (previousUploadId) releaseTaskUpload(previousUploadId)
    setFile(null)
    setColumns(null)
    setAnalysis(null)
    setValueColumn('')
    setGroupColumn(NG_GROUP)
    setTimeUnit('day')
    setGroupValueOptions([])
    setGroupValuesError(false)
    setGroupValuesReadyKey('')
    setSelectedGroupValues([])
    setQuartileMethod('JMP')
    setWhiskerMode('tukey')
    setExcludeFail(true)
    setShowFences(false)
    setShowValues(false)
    setStationsPerGroup(DEFAULT_STATIONS_PER_GROUP)
    setStationsPerGroupDraft(String(DEFAULT_STATIONS_PER_GROUP))
    setDisplayMode('all')
    setSelectedChunkIndex(0)
    setError('')
    setPhase('upload')
  }, [releaseTaskUpload, taskUploadId, upload])

  const numericColumns = useMemo(
    () => (columns?.columns ?? []).filter((column) => column.kind === 'numeric'),
    [columns],
  )

  const groupColumnMeta = useMemo(
    () => columns?.columns.find((column) => column.name === groupColumn),
    [columns, groupColumn],
  )
  const isTimeGroup = groupColumnMeta?.kind === 'datetime'
  // 普通分组不传 time_unit；只有时间列才按所选粒度聚合
  const effectiveTimeUnit = isTimeGroup ? timeUnit : null

  // 分组值选项与「去除不良」勾选状态、分组列、时间粒度共同决定
  const groupValuesKey =
    groupColumn !== NG_GROUP
      ? `${taskUploadId}|${groupColumn}|${effectiveTimeUnit ?? ''}|${excludeFail ? '1' : '0'}`
      : ''
  // 当前参数对应的分组值选项尚未返回时视为加载中（由 readyKey 推导，无需额外状态）
  const groupValuesLoading =
    phase === 'configure' &&
    Boolean(taskUploadId) &&
    groupColumn !== NG_GROUP &&
    groupValuesReadyKey !== groupValuesKey

  const groupSummary = analysis?.groupColumn
    ? `${analysis.groupColumn}${
        analysis.groupTimeUnit
          ? ` · ${TIME_UNIT_LABELS[analysis.groupTimeUnit]}`
          : ''
      }`
    : '单箱对比'

  // 只在用户完成编辑（回车或失焦）时提交分组数量，期间不改动图表
  const commitStationsPerGroup = useCallback(() => {
    const parsed = Number.parseInt(stationsPerGroupDraft.trim(), 10)
    const next =
      Number.isFinite(parsed) && parsed >= 1
        ? Math.min(parsed, MAX_GROUPS)
        : stationsPerGroup
    setStationsPerGroupDraft(String(next))
    if (next !== stationsPerGroup) {
      startGroupingTransition(() => {
        setStationsPerGroup(next)
      })
    }
  }, [stationsPerGroup, stationsPerGroupDraft, startGroupingTransition])

  const isStationIdGroup =
    analysis?.groupColumn?.trim().toLowerCase() === 'station id'

  // 按配置的 Station 数量把后端返回的分组统计切分为展示分组（图片）
  const displayGroupChunks = useMemo(() => {
    const groups = analysis?.groups ?? []
    const chunks: BoxGroup[][] = []
    for (let i = 0; i < groups.length; i += stationsPerGroup) {
      chunks.push(groups.slice(i, i + stationsPerGroup))
    }
    return chunks
  }, [analysis?.groups, stationsPerGroup])

  const activeChunkIndex =
    displayGroupChunks.length === 0
      ? 0
      : Math.min(selectedChunkIndex, displayGroupChunks.length - 1)

  const visibleChunks = useMemo(() => {
    if (displayMode === 'all') {
      return displayGroupChunks.map((groups, index) => ({ index, groups }))
    }
    const groups = displayGroupChunks[activeChunkIndex]
    return groups ? [{ index: activeChunkIndex, groups }] : []
  }, [displayGroupChunks, displayMode, activeChunkIndex])

  const displayedGroups = useMemo(
    () => visibleChunks.flatMap((chunk) => chunk.groups),
    [visibleChunks],
  )

  // 分组列候选：排除当前数值列、全空列与高基数列；
  // 时间列始终保留（通过日/班次/小时聚合把基数压下来）
  const groupColumnOptions = useMemo(() => {
    const available = (columns?.columns ?? []).filter((column) => {
      if (column.name === valueColumn) return false
      if (column.nonNullCount === 0) return false
      if (column.kind === 'datetime') return true
      return column.distinctCount > 1 && column.distinctCount <= MAX_GROUPS
    })
    return [
      { value: NG_GROUP, label: '不分组（单箱对比）' },
      ...available.map((column) => ({
        value: column.name,
        label:
          column.kind === 'datetime'
            ? `${column.name}（时间）`
            : `${column.name}（${column.distinctCount}）`,
      })),
    ]
  }, [columns, valueColumn])

  const loadGroupValues = useCallback(
    async (
      uploadId: string,
      groupCol: string,
      requestKey: string,
      excludeFailEnabled: boolean,
      timeUnit?: TimeUnit,
    ) => {
      const gen = ++groupValuesGenRef.current
      setGroupValuesError(false)
      setError('')
      try {
        const response = await api.post<{
          values: string[]
          total: number
          truncated: boolean
        }>('/tools/box-plot/group-values', {
          upload_id: uploadId,
          group_col: groupCol,
          exclude_fail: excludeFailEnabled,
          ...(timeUnit ? { time_unit: timeUnit } : {}),
        })
        if (gen !== groupValuesGenRef.current) return
        const values = response.data.values
        setGroupValueOptions(values)
        setGroupValueTotal(response.data.total)
        setGroupValuesTruncated(response.data.truncated)
        // 勾选的分组值若在当前条件下已不存在，自动取消勾选，避免提交空分组
        const available = new Set(values)
        setSelectedGroupValues((prev) => {
          const next = prev.filter((value) => available.has(value))
          return next.length === prev.length ? prev : next
        })
        setGroupValuesReadyKey(requestKey)
      } catch (err) {
        if (gen !== groupValuesGenRef.current) return
        setGroupValueOptions([])
        setGroupValueTotal(0)
        setGroupValuesTruncated(false)
        setSelectedGroupValues((prev) => (prev.length === 0 ? prev : []))
        setError(readErrorMessage(err))
        setGroupValuesError(true)
        setGroupValuesReadyKey(requestKey)
      } finally {
        }
    },
    [],
  )

  const doAnalyze = useCallback(async (
    valueCol: string,
    groupCol: string,
    method: QuartileMethod,
    groupValues: string[],
    excludeFailEnabled: boolean,
    timeUnit: TimeUnit | null,
  ) => {
    if (!taskUploadId || !valueCol) return
    const gen = ++analyzeGenRef.current
    setError('')
    setAnalyzing(true)
    try {
      const response = await api.post<Record<string, unknown> & AnalyzeResponse>(
        '/tools/box-plot/analyze',
        {
          upload_id: taskUploadId,
          value_col: valueCol,
          group_col: groupCol === NG_GROUP ? null : groupCol,
          quartile_method: method,
          group_values:
            groupCol !== NG_GROUP && groupValues.length > 0 ? groupValues : null,
          time_unit: timeUnit,
          exclude_fail: excludeFailEnabled,
        },
      )
      if (gen !== analyzeGenRef.current) return // 已有更新的分析请求，丢弃过期响应
      const rawAnalyze = toCamel(response.data) as unknown as Record<string, unknown>
      if (Array.isArray(rawAnalyze.groups)) {
        rawAnalyze.groups = (rawAnalyze.groups as Record<string, unknown>[]).map((g) => toCamel(g))
      }
      const cameled = rawAnalyze as unknown as AnalyzeResponse
      if (cameled.groups.length === 0) {
        setError('没有可绘制的数据')
        setAnalysis(null) // 无可绘数据时使旧图失效
        return
      }
      setAnalysis(cameled)
    } catch (err) {
      if (gen === analyzeGenRef.current) {
        setError(readErrorMessage(err))
        setAnalysis(null) // 失败时使旧图失效，避免展示与新选择不符的结果
      }
    } finally {
      // 仅最新一代请求有权收尾，避免旧请求提前关闭新请求的加载态
      if (gen === analyzeGenRef.current) setAnalyzing(false)
    }
  }, [taskUploadId])

  useEffect(() => {
    if (phase !== 'configure' || !taskUploadId || groupColumn === NG_GROUP) {
      groupValuesGenRef.current += 1
      setGroupValueOptions([])
      setGroupValueTotal(0)
      setGroupValuesTruncated(false)
      setGroupValuesError(false)
      setGroupValuesReadyKey('')
      return
    }
    void loadGroupValues(
      taskUploadId,
      groupColumn,
      groupValuesKey,
      excludeFail,
      effectiveTimeUnit ?? undefined,
    )
  }, [
    phase,
    taskUploadId,
    groupColumn,
    effectiveTimeUnit,
    excludeFail,
    groupValuesKey,
    loadGroupValues,
  ])

  // 列、分位或分组筛选变更后自动刷新箱线图（无需点击生成按钮）
  useEffect(() => {
    if (phase !== 'configure' || !columns || !valueColumn) return
    if (numericColumns.length === 0) return
    const grouping = groupColumn !== NG_GROUP
    if (grouping) {
      // 等待当前勾选状态/分组列对应的分组值选项返回后再分析，避免用过期的勾选项
      if (groupValuesReadyKey !== groupValuesKey) return
      if (groupValuesError) {
        setAnalysis(null)
        return
      }
      if (groupValueTotal === 0 && groupValueOptions.length === 0) {
        setAnalysis(null)
        setError('当前筛选条件下没有可显示的分组值')
        return
      }
    }
    const selectedCount = selectedGroupValues.length
    if (grouping && selectedCount === 0 && groupValueTotal > MAX_GROUPS) {
      setAnalysis(null)
      setError(
        isTimeGroup
          ? `时间分组共 ${groupValueTotal} 个，超过 ${MAX_GROUPS} 上限，请改用更粗的粒度或筛选分组值`
          : `分组共 ${groupValueTotal} 个，超过 ${MAX_GROUPS} 上限，请先筛选分组值`,
      )
      return
    }
    if (grouping && selectedCount > MAX_GROUPS) {
      setAnalysis(null)
      setError(`最多选择 ${MAX_GROUPS} 个分组值`)
      return
    }
    void doAnalyze(
      valueColumn,
      groupColumn,
      quartileMethod,
      selectedGroupValues,
      excludeFail,
      effectiveTimeUnit,
    )
  }, [
    phase,
    columns,
    valueColumn,
    groupColumn,
    quartileMethod,
    selectedGroupValues,
    excludeFail,
    groupValueTotal,
    groupValueOptions.length,
    groupValuesError,
    groupValuesReadyKey,
    groupValuesKey,
    numericColumns.length,
    isTimeGroup,
    effectiveTimeUnit,
    doAnalyze,
  ])

  // 任务模式：挂载时按 sessionStorage 里的 uploadId 恢复上次任务（不重新上传文件）
  useEffect(() => {
    if (!initialTask) return
    void loadColumns(initialTask.uploadId, initialTask)
  }, [initialTask, loadColumns])

  // 任务模式下持续保存当前上传与展示配置；退出页面后再次进入可恢复
  useEffect(() => {
    if (!taskUploadId) {
      clearBoxPlotTask()
      return
    }
    if (phase !== 'configure' || !columns) return
    writeBoxPlotTask({
      uploadId: taskUploadId,
      valueColumn,
      groupColumn,
      timeUnit,
      selectedGroupValues,
      quartileMethod,
      whiskerMode,
      excludeFail,
      showFences,
      showValues,
      stationsPerGroup,
      displayMode,
      selectedChunkIndex,
    })
  }, [
    taskUploadId,
    phase,
    columns,
    valueColumn,
    groupColumn,
    timeUnit,
    selectedGroupValues,
    quartileMethod,
    whiskerMode,
    excludeFail,
    showFences,
    showValues,
    stationsPerGroup,
    displayMode,
    selectedChunkIndex,
  ])

  // 离开页面时使在途请求的结果失效（任务快照保留）
  useEffect(
    () => () => {
      columnsGenRef.current += 1
      analyzeGenRef.current += 1
      groupValuesGenRef.current += 1
    },
    [],
  )

  const handleExport = useCallback(
    async (chunkIndex: number, format: 'svg' | 'png') => {
      const handle = chartHandlesRef.current[chunkIndex]
      if (!analysis || !handle) return
      const suffix =
        displayGroupChunks.length > 1 ? `-group${chunkIndex + 1}` : ''
      const baseName = `${(analysis.filename || 'boxplot').replace(/\.[^.]+$/, '')}-boxplot${suffix}`
      setExporting(true)
      try {
        if (format === 'svg') {
          handle.exportSvg(baseName)
        } else {
          await handle.exportPng(baseName)
        }
      } catch {
        setError('导出失败，请稍后重试')
      } finally {
        setExporting(false)
      }
    },
    [analysis, displayGroupChunks.length],
  )

  const isUploadBusy = [
    'hashing',
    'cache-checking',
    'uploading',
    'confirming',
  ].includes(upload.status)
  const isUploadDone = upload.status === 'completed' && upload.uploadId !== null

  return (
    <div className="flex flex-col gap-6">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
          {phase === 'upload' &&
          restoringSnapshot &&
          taskUploadId &&
          !isUploadBusy &&
          upload.status === 'idle' ? (
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setError('')
                  setPhase('restoring')
                  void loadColumns(taskUploadId, restoringSnapshot)
                }}
              >
                重试恢复
              </Button>
            </AlertAction>
          ) : isUploadDone && phase === 'upload' ? (
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void loadColumns(upload.uploadId!)
                }}
              >
                重试解析
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      ) : null}

      {phase === 'restoring' ? (
        <Card>
          <CardHeader>
            <CardTitle>恢复上次任务</CardTitle>
            <CardDescription>
              正在读取上次上传的数据文件与列配置，无需重新上传。
            </CardDescription>
            <CardAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleReset}
              >
                <RefreshCw data-icon="inline-start" />
                更换文件
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex min-h-56 items-center justify-center">
            <LoadingSignal
              ariaLabel="正在恢复上次箱线图任务"
              meta="Box / Restore"
              label="恢复任务 · 进行中"
              detail="读取上传文件并还原列配置与参数"
            />
          </CardContent>
        </Card>
      ) : null}

      {phase === 'upload' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>{isUploadDone ? '上传完成' : '上传数据文件'}</CardTitle>
              <CardDescription>CSV / XLSX / XLS，UTF-8 或 GB18030。</CardDescription>
              {isUploadBusy ? (
                <CardAction>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleCancelUpload}
                  >
                    <Ban data-icon="inline-start" />
                    取消上传
                  </Button>
                </CardAction>
              ) : null}
            </CardHeader>
            <CardContent>
              <FileDropZone
                id="box-plot-file"
                label="数据文件 (CSV / XLSX / XLS)"
                description="每行一条记录；数值列可含文本脏值（自动跳过）；支持 UTF-8 与 GB18030 编码"
                accept=".csv,.xlsx,.xls"
                file={file}
                onSelect={(selected) => {
                  void handleFileSelect(selected)
                }}
                onClear={isUploadBusy ? undefined : handleReset}
                disabled={isUploadBusy}
              />
            </CardContent>
          </Card>

          <Card>
            <CardContent className="flex min-h-72 flex-col items-center justify-center">
              {isUploadBusy ? (
                <LoadingSignal
                  ariaLabel="数据文件上传中"
                  meta="Box / Upload"
                  label={`数据文件 · ${uploadStateLabel(upload.status)}`}
                  detail={
                    upload.status === 'uploading'
                      ? `${Math.round(upload.progress)}% · ${upload.bytesSent} / ${upload.bytesTotal} 字节`
                      : '正在传输数据文件'
                  }
                />
              ) : isUploadDone && phase === 'upload' ? (
                <LoadingSignal
                  ariaLabel="正在解析列"
                  meta="Box / Columns"
                  label="正在解析列类型"
                  detail="读取表头并推断数值列"
                />
              ) : upload.status === 'error' && upload.error ? (
                <Alert variant="destructive">
                  <AlertDescription>{upload.error}</AlertDescription>
                </Alert>
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>等待数据</EmptyTitle>
                    <EmptyDescription>
                      上传 CSV 或 Excel 后将自动解析列类型。
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </CardContent>
          </Card>
        </div>
      ) : null}

      {phase === 'configure' && columns ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>列配置</CardTitle>
              <CardDescription>
                {columns.filename} · {columns.rows.toLocaleString('zh-CN')} 行
                {columns.sampled ? ' · 列类型基于前 10,000 行推断' : ''}
                {columns.excludedRows > 0
                  ? ` · 已自动排除 ${columns.excludedRows} 行规格行（上限/下限/单位）`
                  : ''}
                {taskUploadId ? ' · 任务已自动保存，退出后再次进入可恢复' : ''}
              </CardDescription>
              <CardAction>
                <Button type="button" variant="outline" size="sm" onClick={handleReset}>
                  <RefreshCw data-icon="inline-start" />
                  更换文件
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <div className="grid gap-6 md:grid-cols-2">
                  <Field>
                    <FieldLabel>数值列</FieldLabel>
                    <SearchableSelect
                      value={valueColumn}
                      onValueChange={(value) => {
                        setValueColumn(value)
                        if (value === groupColumn) {
                          setGroupColumn(NG_GROUP)
                          setSelectedGroupValues([])
                        }
                      }}
                      options={numericColumns.map((c) => ({ value: c.name, label: c.name }))}
                      placeholder="选择数值列"
                      searchPlaceholder="搜索数值列..."
                      emptyText="无匹配数值列"
                      ariaLabel="数值列"
                    />
                    {numericColumns.length === 0 ? (
                      <Alert variant="destructive">
                        <AlertDescription>未检测到数值列</AlertDescription>
                      </Alert>
                    ) : null}
                  </Field>
                  <Field>
                    <FieldLabel>分组列（可选）</FieldLabel>
                    <SearchableSelect
                      value={groupColumn}
                      onValueChange={(value) => {
                        setGroupColumn(value)
                        setAnalysis(null)
                        setSelectedGroupValues([])
                        setGroupValueOptions([])
                        setGroupValueTotal(0)
                        setGroupValuesTruncated(false)
                                          setGroupValuesError(false)
                        setGroupValuesReadyKey('')
                      }}
                      options={groupColumnOptions}
                      placeholder="选择分组列"
                      searchPlaceholder="搜索分组列..."
                      emptyText="无匹配分组列"
                      ariaLabel="分组列"
                    />
                    {isTimeGroup ? (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span
                          id="boxplot-time-unit"
                          className="text-sm text-muted-foreground"
                        >
                          时间粒度
                        </span>
                        <ToggleGroup
                          type="single"
                          size="sm"
                          variant="outline"
                          spacing={0}
                          value={timeUnit}
                          onValueChange={(value) => {
                            if (
                              value === 'day' ||
                              value === 'shift' ||
                              value === 'hour'
                            ) {
                              setTimeUnit(value)
                              setAnalysis(null)
                              setSelectedGroupValues([])
                              setGroupValueOptions([])
                              setGroupValueTotal(0)
                              setGroupValuesTruncated(false)
                                                      setGroupValuesError(false)
                              setGroupValuesReadyKey('')
                            }
                          }}
                          aria-labelledby="boxplot-time-unit"
                        >
                          <ToggleGroupItem value="day">日</ToggleGroupItem>
                          <ToggleGroupItem value="shift">8 小时班次</ToggleGroupItem>
                          <ToggleGroupItem value="hour">小时</ToggleGroupItem>
                        </ToggleGroup>
                      </div>
                    ) : null}
                    <p className="text-sm text-muted-foreground">
                      仅显示唯一值 ≤ {MAX_GROUPS} 的列；时间列支持按日/班次/小时聚合。
                    </p>
                  </Field>
                  {groupColumn !== NG_GROUP ? (
                    <Field className="md:col-span-2">
                      <FieldLabel>分组值筛选</FieldLabel>
                      <SearchableMultiSelect
                        values={selectedGroupValues}
                        onValuesChange={setSelectedGroupValues}
                        options={groupValueOptions.map((value) => ({
                          value,
                          label: value,
                        }))}
                        placeholder={
                          groupValuesLoading
                            ? '正在加载分组值…'
                            : `全部（${groupValueTotal.toLocaleString('zh-CN')} 个）`
                        }
                        searchPlaceholder="搜索分组值..."
                        emptyText="无匹配分组值"
                        ariaLabel="分组值筛选"
                        disabled={groupValuesLoading || groupValueOptions.length === 0}
                      />
                      {groupValuesTruncated ? (
                        <p className="text-sm text-muted-foreground">
                          仅列出前 {groupValueOptions.length} 个唯一值（共{' '}
                          {groupValueTotal.toLocaleString('zh-CN')}）。
                        </p>
                      ) : null}
                    </Field>
                  ) : null}
                </div>
              </FieldGroup>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>分布对比</CardTitle>
              {analysis ? (
                <CardDescription>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 text-muted-foreground">文件</span>
                      <span
                        className="min-w-0 truncate font-medium text-foreground"
                        title={analysis.filename}
                      >
                        {analysis.filename}
                      </span>
                    </div>
                    <dl className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <dt className="text-muted-foreground">数值列</dt>
                        <dd
                          className="max-w-[22rem] truncate font-medium text-foreground"
                          title={analysis.valueColumn}
                        >
                          {analysis.valueColumn}
                        </dd>
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <dt className="text-muted-foreground">分组</dt>
                        <dd
                          className="max-w-[22rem] truncate font-medium text-foreground"
                          title={groupSummary}
                        >
                          {groupSummary}
                        </dd>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <dt className="text-muted-foreground">有效行</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {analysis.usedRows.toLocaleString('zh-CN')} /{' '}
                          {analysis.totalRows.toLocaleString('zh-CN')}
                        </dd>
                      </div>
                      {analysis.skippedRows > 0 ? (
                        <div className="flex items-center gap-1.5">
                          <dt className="text-muted-foreground">跳过</dt>
                          <dd className="font-medium tabular-nums text-foreground">
                            {analysis.skippedRows.toLocaleString('zh-CN')}
                          </dd>
                        </div>
                      ) : null}
                      {analysis.excludedFailRows > 0 ? (
                        <div className="flex items-center gap-1.5">
                          <dt className="text-muted-foreground">排除 Fail</dt>
                          <dd className="font-medium tabular-nums text-foreground">
                            {analysis.excludedFailRows.toLocaleString('zh-CN')}
                          </dd>
                        </div>
                      ) : null}
                      <div className="flex items-center gap-1.5">
                        <dt className="text-muted-foreground">分位数</dt>
                        <dd className="font-medium text-foreground">
                          {analysis.quartileMethod}
                        </dd>
                      </div>
                    </dl>
                    {excludeFail && !analysis.failColumn ? (
                      <p className="text-xs text-status-warning-foreground">
                        未检测到 Test Pass/Fail Status 状态列，去除不良未生效。
                      </p>
                    ) : null}
                  </div>
                </CardDescription>
              ) : null}
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {(analyzing || isGroupingPending || groupValuesLoading) && !analysis ? (
                <div className="flex min-h-48 items-center justify-center">
                  <LoadingSignal
                    ariaLabel={
                      groupValuesLoading
                        ? '正在加载分组值'
                        : isGroupingPending
                          ? '正在刷新分组'
                          : '箱线图统计计算中'
                    }
                    meta="Box / Statistics"
                    label={
                      groupValuesLoading
                        ? '加载分组值 · 进行中'
                        : isGroupingPending
                          ? '刷新分组 · 进行中'
                          : '统计计算 · 进行中'
                    }
                    detail={
                      groupValuesLoading
                        ? '按当前勾选条件读取可用的分组值'
                        : '按分组计算五数概括与离群点'
                    }
                  />
                </div>
              ) : analysis ? (
                <>
                  <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
                    <Field className="w-fit gap-1.5">
                      <FieldLabel id="boxplot-quartile">分位</FieldLabel>
                      <ToggleGroup
                        type="single"
                        size="sm"
                        variant="outline"
                        spacing={0}
                        value={quartileMethod}
                        onValueChange={(value) => {
                          if (value === 'R7' || value === 'JMP') {
                            setQuartileMethod(value)
                          }
                        }}
                        aria-labelledby="boxplot-quartile"
                      >
                        <ToggleGroupItem value="JMP">JMP Type 6</ToggleGroupItem>
                        <ToggleGroupItem value="R7">R7（Excel）</ToggleGroupItem>
                      </ToggleGroup>
                    </Field>
                    <Separator orientation="vertical" className="hidden h-10 sm:block" />
                    <div className="flex items-center gap-2 pb-1.5">
                      <Checkbox
                        id="boxplot-exclude-fail"
                        checked={excludeFail}
                        onCheckedChange={(checked) => setExcludeFail(Boolean(checked))}
                      />
                      <label
                        htmlFor="boxplot-exclude-fail"
                        className="cursor-pointer select-none text-sm text-muted-foreground transition-colors hover:text-foreground"
                        title="去除 Test Pass/Fail Status 不为 PASS 的行（空值与 PASS 保留）"
                      >
                        去除不良品数据 (Test Pass/Fail Status != PASS)
                      </label>
                    </div>
                    <Separator orientation="vertical" className="hidden h-10 sm:block" />
                    <Field className="w-fit gap-1.5">
                      <FieldLabel id="boxplot-whisker">须线</FieldLabel>
                      <ToggleGroup
                        type="single"
                        size="sm"
                        variant="outline"
                        spacing={0}
                        value={whiskerMode}
                        onValueChange={(value) => {
                          if (value === 'tukey' || value === 'minmax') {
                            setWhiskerMode(value)
                          }
                        }}
                        aria-labelledby="boxplot-whisker"
                      >
                        <ToggleGroupItem value="tukey">Tukey</ToggleGroupItem>
                        <ToggleGroupItem value="minmax">Min-Max</ToggleGroupItem>
                      </ToggleGroup>
                    </Field>
                    <Separator orientation="vertical" className="hidden h-10 sm:block" />
                    <Field className="w-fit gap-1.5">
                      <FieldLabel id="boxplot-display">显示</FieldLabel>
                      <ToggleGroup
                        type="multiple"
                        size="sm"
                        variant="outline"
                        spacing={0}
                        value={[
                          ...(showFences ? ['fences'] : []),
                          ...(showValues ? ['labels'] : []),
                        ]}
                        onValueChange={(values) => {
                          setShowFences(values.includes('fences'))
                          setShowValues(values.includes('labels'))
                        }}
                        aria-labelledby="boxplot-display"
                      >
                        <ToggleGroupItem value="fences">围栏</ToggleGroupItem>
                        <ToggleGroupItem value="labels">数值</ToggleGroupItem>
                      </ToggleGroup>
                    </Field>
                  </div>
                  <div className="flex flex-wrap items-end gap-x-6 gap-y-3 rounded-lg border bg-muted/20 p-3">
                    <Field className="w-fit gap-1.5">
                      <FieldLabel htmlFor="boxplot-stations-per-group">
                        每组 Station 数
                      </FieldLabel>
                      <Input
                        id="boxplot-stations-per-group"
                        type="number"
                        min={1}
                        max={MAX_GROUPS}
                        step={1}
                        value={stationsPerGroupDraft}
                        onChange={(event) => setStationsPerGroupDraft(event.target.value)}
                        onBlur={commitStationsPerGroup}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            event.currentTarget.blur()
                          }
                        }}
                        className="h-8 w-24"
                        title="输入 1 表示每个 Station 单独一张图；回车或失焦后刷新图片"
                      />
                    </Field>
                    <Separator orientation="vertical" className="hidden h-10 sm:block" />
                    <Field className="w-fit gap-1.5">
                      <FieldLabel id="boxplot-image-display-mode">图片显示方式</FieldLabel>
                      <ToggleGroup
                        type="single"
                        size="sm"
                        variant="outline"
                        spacing={0}
                        value={displayMode}
                        onValueChange={(value) => {
                          if (value === 'all' || value === 'single') {
                            setDisplayMode(value)
                          }
                        }}
                        aria-labelledby="boxplot-image-display-mode"
                      >
                        <ToggleGroupItem value="all">全部显示</ToggleGroupItem>
                        <ToggleGroupItem value="single">仅显示 1 张</ToggleGroupItem>
                      </ToggleGroup>
                    </Field>
                    {displayMode === 'single' && displayGroupChunks.length > 1 ? (
                      <>
                        <Separator orientation="vertical" className="hidden h-10 sm:block" />
                        <Field className="w-fit gap-1.5">
                          <FieldLabel htmlFor="boxplot-single-chunk">显示分组</FieldLabel>
                          {displayGroupChunks.length <= 10 ? (
                            <div className="flex flex-wrap gap-1.5">
                              {displayGroupChunks.map((chunk, index) => (
                                <Button
                                  key={chunk[0]?.name ?? 'empty-chunk'}
                                  type="button"
                                  size="sm"
                                  variant={activeChunkIndex === index ? 'default' : 'outline'}
                                  onClick={() => setSelectedChunkIndex(index)}
                                >
                                  第 {index + 1} 组
                                </Button>
                              ))}
                            </div>
                          ) : (
                            <Select
                              value={String(activeChunkIndex)}
                              onValueChange={(value) => setSelectedChunkIndex(Number(value))}
                            >
                              <SelectTrigger id="boxplot-single-chunk" className="h-8 w-44">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {displayGroupChunks.map((chunk, index) => (
                                  <SelectItem
                                    key={chunk[0]?.name ?? 'empty-chunk'}
                                    value={String(index)}
                                  >
                                    第 {index + 1} 组（{chunk.length} 个）
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                        </Field>
                      </>
                    ) : null}
                    <p className="ml-auto text-xs text-muted-foreground">
                      共 {analysis.groups.length} 个分组 · 每组 {stationsPerGroup} 个 →{' '}
                      {displayGroupChunks.length} 张图
                      {displayMode === 'single' && displayGroupChunks.length > 1
                        ? `，当前第 ${activeChunkIndex + 1} 张`
                        : ''}
                      {stationsPerGroupDraft.trim() !== String(stationsPerGroup)
                        ? ' · 回车或失焦后刷新'
                        : ''}
                    </p>
                  </div>
                  {displayedGroups.some(
                    (group) => group.outlierCount > group.outliers.length,
                  ) ? (
                    <p className="text-sm text-muted-foreground">
                      部分组离群点超过 100 个，图上只绘制前 100 个；完整数量见统计表。
                    </p>
                  ) : null}
                  <div className="relative flex flex-col gap-6">
                    {visibleChunks.map(({ index, groups }) => (
                      <div
                        key={groups[0]?.name ?? 'empty-chunk'}
                        className="flex flex-col gap-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-foreground">
                              {displayGroupChunks.length > 1
                                ? `第 ${index + 1} 组`
                                : '分组箱线图'}
                            </p>
                            <p
                              className="truncate text-xs text-muted-foreground"
                              title={
                                groups.length > 0
                                  ? `${groups[0].name} ~ ${groups[groups.length - 1].name}`
                                  : ''
                              }
                            >
                              {groups.length > 0
                                ? `${groups[0].name} ~ ${groups[groups.length - 1].name}（${groups.length} 个）`
                                : ''}
                            </p>
                          </div>
                          <div className="flex gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                void handleExport(index, 'svg')
                              }}
                              disabled={exporting}
                            >
                              <FileCode data-icon="inline-start" />
                              SVG
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                void handleExport(index, 'png')
                              }}
                              disabled={exporting}
                            >
                              <ImageIcon data-icon="inline-start" />
                              PNG
                            </Button>
                          </div>
                        </div>
                        <LazyBoxPlotChart
                          ref={(el) => {
                            if (el) chartHandlesRef.current[index] = el
                            else delete chartHandlesRef.current[index]
                          }}
                          groups={groups}
                          whiskerMode={whiskerMode}
                          showFences={showFences}
                          showValues={showValues}
                          stationNumericLabels={isStationIdGroup}
                        />
                      </div>
                    ))}
                    {analyzing || isGroupingPending || groupValuesLoading ? (
                      <div
                        className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md bg-background/60 backdrop-blur-[1px]"
                        role="status"
                        aria-live="polite"
                      >
                        <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 shadow-sm">
                          <Spinner
                            aria-label={
                              isGroupingPending
                                ? '正在刷新分组'
                                : groupValuesLoading
                                  ? '正在加载分组值'
                                  : '正在刷新统计'
                            }
                            className="size-4"
                          />
                          <span className="text-sm text-muted-foreground">
                            {isGroupingPending
                              ? '正在刷新分组…'
                              : groupValuesLoading
                                ? '正在加载分组值…'
                                : '刷新中…'}
                          </span>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <Table className="min-w-[40rem] tabular-nums">
                    <TableHeader>
                      <TableRow>
                        <TableHead>分组</TableHead>
                        <TableHead>n</TableHead>
                        <TableHead>MIN</TableHead>
                        <TableHead>Q1</TableHead>
                        <TableHead>MEDIAN</TableHead>
                        <TableHead>Q3</TableHead>
                        <TableHead>MAX</TableHead>
                        <TableHead>IQR</TableHead>
                        <TableHead>离群点</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {displayedGroups.map((group) => (
                        <TableRow key={group.name}>
                          <TableCell
                            className="max-w-64 truncate font-medium"
                            title={group.name}
                          >
                            {group.name}
                          </TableCell>
                          <TableCell>{group.count}</TableCell>
                          <TableCell>{group.min}</TableCell>
                          <TableCell>{group.q1}</TableCell>
                          <TableCell className="text-primary">{group.median}</TableCell>
                          <TableCell>{group.q3}</TableCell>
                          <TableCell>{group.max}</TableCell>
                          <TableCell>{group.iqr}</TableCell>
                          <TableCell>
                            {group.outlierCount > 0 ? group.outlierCount : '·'}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    <BarChart3 className="size-4" />
                    悬停箱体查看精确统计 · 导出前请确认数据不含敏感信息
                  </p>
                </>
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>等待统计</EmptyTitle>
                    <EmptyDescription>
                      选择数值列后将自动计算箱线图。
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  )
}

export default BoxPlotTool
