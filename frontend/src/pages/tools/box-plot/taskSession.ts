// 箱线图任务模式：把当前上传与配置持久化到 sessionStorage，退出页面后再次进入可直接恢复。
import type { WhiskerMode } from './chart'

export type BoxPlotQuartileMethod = 'R7' | 'JMP'
export type BoxPlotTimeUnit = 'day' | 'shift' | 'hour'
export type BoxPlotDisplayMode = 'all' | 'single'

export interface BoxPlotTaskSnapshot {
  uploadId: string
  valueColumn: string
  groupColumn: string
  timeUnit: BoxPlotTimeUnit
  selectedGroupValues: string[]
  quartileMethod: BoxPlotQuartileMethod
  whiskerMode: WhiskerMode
  excludeFail: boolean
  showFences: boolean
  showValues: boolean
  stationsPerGroup: number
  displayMode: BoxPlotDisplayMode
  selectedChunkIndex: number
}

const STORAGE_KEY = 'boxPlotActiveTask'
const DEFAULT_STATIONS_PER_GROUP = 10
const MAX_GROUPS = 200
const TIME_UNITS: readonly BoxPlotTimeUnit[] = ['day', 'shift', 'hour']
const DISPLAY_MODES: readonly BoxPlotDisplayMode[] = ['all', 'single']

/** 读取并校验上次任务；字段类型不对时尽量回退默认值，损坏 JSON 直接丢弃。 */
export function readBoxPlotTask(): BoxPlotTaskSnapshot | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<BoxPlotTaskSnapshot>
    if (typeof parsed.uploadId !== 'string' || !parsed.uploadId) return null
    const stationsRaw = Number(parsed.stationsPerGroup)
    const stationsPerGroup =
      Number.isFinite(stationsRaw) && stationsRaw >= 1
        ? Math.min(Math.floor(stationsRaw), MAX_GROUPS)
        : DEFAULT_STATIONS_PER_GROUP
    const chunkIndexRaw = Number(parsed.selectedChunkIndex)
    return {
      uploadId: parsed.uploadId,
      valueColumn: typeof parsed.valueColumn === 'string' ? parsed.valueColumn : '',
      groupColumn:
        typeof parsed.groupColumn === 'string' ? parsed.groupColumn : '__none__',
      timeUnit: TIME_UNITS.includes(parsed.timeUnit as BoxPlotTimeUnit)
        ? (parsed.timeUnit as BoxPlotTimeUnit)
        : 'day',
      selectedGroupValues: Array.isArray(parsed.selectedGroupValues)
        ? parsed.selectedGroupValues.filter((value): value is string => typeof value === 'string')
        : [],
      quartileMethod: parsed.quartileMethod === 'R7' ? 'R7' : 'JMP',
      whiskerMode: parsed.whiskerMode === 'minmax' ? 'minmax' : 'tukey',
      excludeFail: parsed.excludeFail !== false,
      showFences: parsed.showFences === true,
      showValues: parsed.showValues === true,
      stationsPerGroup,
      displayMode: DISPLAY_MODES.includes(parsed.displayMode as BoxPlotDisplayMode)
        ? (parsed.displayMode as BoxPlotDisplayMode)
        : 'all',
      selectedChunkIndex:
        Number.isFinite(chunkIndexRaw) && chunkIndexRaw >= 0
          ? Math.floor(chunkIndexRaw)
          : 0,
    }
  } catch {
    return null
  }
}

export function writeBoxPlotTask(task: BoxPlotTaskSnapshot): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(task))
  } catch {
    // sessionStorage 不可用时只失去跨路由恢复能力，当前页面仍可正常使用。
  }
}

export function clearBoxPlotTask(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // 同上。
  }
}
