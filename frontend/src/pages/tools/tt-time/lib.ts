import Papa from 'papaparse';
import * as XLSX from 'xlsx';

import { formatStationNumber } from '@/lib/station-number';

/**
 * TT 时间计算 — 数据解析与统计（纯函数，便于单元验证）。
 *
 * 输入 CSV 来自测试工站导出（如 Export-ID-*.csv），结构约定：
 * - 文件头若干行为元数据（标题 / 列头 / Display Name / PDCA 等）；
 * - 含 "Station ID" 的那一行是真实列头；
 * - 数据行：Station ID、StartTime、EndTime 均非空才视为有效。
 * 测试时间 = EndTime − StartTime，单位秒。
 */

export interface TestRow {
  /** 机台 ID（Station ID 列） */
  stationId: string;
  /** 测试时间（秒，EndTime − StartTime） */
  tt: number;
  /** 测试状态（Test Pass/Fail Status 列，如 PASS / FAIL / 空） */
  status?: string;
}

export interface ParseResult {
  rows: TestRow[];
  /** 被跳过的元数据/无效行数 */
  skipped: number;
  /** 解析失败（时间格式非法或 TT 非正）的行数 */
  invalid: number;
}

export interface Stats {
  count: number;
  min: number;
  max: number;
  q1: number;
  /** 中位数（Q2） */
  q2: number;
  q3: number;
}

export interface Bin {
  label: string;
  /** 桶下界（秒，含） */
  lo: number;
  /** 桶上界（秒，不含；最后一桶含） */
  hi: number;
  count: number;
  /** 占比（0-100） */
  percent: number;
}

export interface StationBoxGroup {
  stationId: string;
  count: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  iqr: number;
  whiskerLow: number;
  whiskerHigh: number;
  outliers: number[];
  mean?: number;
  p95?: number;
  p99?: number;
  longTailCount?: number;
  longTailPercent?: number;
}

export interface StationYAxisRange {
  min: number;
  max: number;
}

/**
 * 箱线图 Y 轴范围：数据极值与 lockdown TT 都纳入计算，
 * 上限额外留出空间，保证最大测试值（含离群点）不会被坐标轴裁掉。
 */
export const computeStationYAxisRange = (
  groups: Array<Pick<StationBoxGroup, 'min' | 'max'>>,
  lockdownTT?: number | null,
): StationYAxisRange => {
  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (const group of groups) {
    dataMin = Math.min(dataMin, group.min);
    dataMax = Math.max(dataMax, group.max);
  }
  if (typeof lockdownTT === 'number' && Number.isFinite(lockdownTT)) {
    dataMin = Math.min(dataMin, lockdownTT);
    dataMax = Math.max(dataMax, lockdownTT);
  }
  if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) {
    return { min: 0, max: 100 };
  }
  const span = dataMax - dataMin || 10;
  return {
    min: Math.floor(Math.max(0, dataMin - span * 0.1)),
    max: Math.ceil(dataMax + Math.max(1, span * 0.15)),
  };
};

/** 按照 Station ID 计算每个机台的箱线图统计指标（包含 Tukey 离群点） */
export const computeStationBoxGroups = (
  rows: TestRow[],
): StationBoxGroup[] => {
  const stationMap: Record<string, number[]> = {};
  for (const r of rows) {
    (stationMap[r.stationId] ||= []).push(r.tt);
  }
  // 先按完整 Station ID 自然排序，保证同一前缀（如 01B）的机台排完后再进入下一前缀（如 02B），
  // 同一前缀内再按数字段升序排列（如 2 排在 10 前面）。
  const sortedStations = Object.keys(stationMap).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }),
  );

  const groups: StationBoxGroup[] = [];
  for (const stationId of sortedStations) {
    const vals = stationMap[stationId];
    if (!vals || vals.length === 0) continue;
    const sorted = vals.toSorted((a, b) => a - b);
    const n = sorted.length;
    const min = sorted[0];
    const max = sorted[n - 1];
    const q1 = percentile(sorted, 0.25);
    const median = percentile(sorted, 0.5);
    const q3 = percentile(sorted, 0.75);
    const iqr = q3 - q1;
    const fenceLow = q1 - 1.5 * iqr;
    const fenceHigh = q3 + 1.5 * iqr;

    const inliers = sorted.filter((v) => v >= fenceLow && v <= fenceHigh);
    const whiskerLow = inliers.length > 0 ? inliers[0] : min;
    const whiskerHigh = inliers.length > 0 ? inliers[inliers.length - 1] : max;
    const outliers = sorted.filter((v) => v < fenceLow || v > fenceHigh);

    groups.push({
      stationId,
      count: n,
      min: Number(min.toFixed(1)),
      q1: Number(q1.toFixed(1)),
      median: Number(median.toFixed(1)),
      q3: Number(q3.toFixed(1)),
      max: Number(max.toFixed(1)),
      iqr: Number(iqr.toFixed(1)),
      whiskerLow: Number(whiskerLow.toFixed(1)),
      whiskerHigh: Number(whiskerHigh.toFixed(1)),
      outliers: outliers.map((v) => Number(v.toFixed(1))),
    });
  }
  return groups;
};

/**
 * 匹配本地时间串：YYYY/M/D 或 YYYY-MM-DD，时间部分 H:mm[:ss[.fff]]。
 * 兼容旧导出（斜杠、无秒）与新导出（短线、带秒/毫秒）。
 */
const TIME_RE =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/** 手动解析本地时间，兼容字符串、Date 对象及 Excel 日期 */
export const parseTestTimestamp = (raw: unknown): number => {
  if (raw == null) return NaN;
  if (raw instanceof Date) {
    return raw.getTime();
  }
  if (typeof raw === 'number') {
    // Excel 序列号日期 (1900 日期系统，例如 25569 对应 1970-01-01)
    if (raw > 25569 && raw < 100000) {
      return Math.round((raw - 25569) * 86400 * 1000);
    }
    // Unix 毫秒时间戳
    if (raw > 1000000000000) return raw;
    // Unix 秒时间戳
    if (raw > 1000000000) return raw * 1000;
  }
  const str = String(raw).trim();
  const m = TIME_RE.exec(str);
  if (m) {
    const [, y, mo, d, h, mi, sec, ms] = m;
    return new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(sec ?? 0),
      Number((ms ?? '').padEnd(3, '0') || 0),
    ).getTime();
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : NaN;
};

/** 解析测试日志网格数据（通用二维数组） */
export const parseTestGrid = (grid: unknown[][]): ParseResult => {
  if (!grid || grid.length === 0) {
    return { rows: [], skipped: 0, invalid: 0 };
  }

  // 定位真实列头行（含 Station ID 的那一行）
  let headerIdx = -1;
  for (let i = 0; i < Math.min(grid.length, 20); i++) {
    const row = grid[i];
    if (
      Array.isArray(row) &&
      row.some((cell) => String(cell ?? '').trim() === 'Station ID')
    ) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) {
    return { rows: [], skipped: grid.length, invalid: 0 };
  }

  const header = (grid[headerIdx] || []).map((c) => String(c ?? '').trim());
  const stationCol = header.indexOf('Station ID');
  const startCol = header.indexOf('StartTime');
  const endCol = header.indexOf('EndTime');
  const statusCol = header.indexOf('Test Pass/Fail Status');
  if (stationCol < 0 || startCol < 0 || endCol < 0) {
    return { rows: [], skipped: grid.length, invalid: 0 };
  }

  const rows: TestRow[] = [];
  let invalid = 0;
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const cells = grid[i];
    if (!cells) continue;
    const station = String(cells[stationCol] ?? '').trim();
    const startRaw = cells[startCol];
    const endRaw = cells[endCol];
    const status =
      statusCol >= 0 && cells[statusCol] != null
        ? String(cells[statusCol]).trim()
        : undefined;
    // 元数据行（PDCA / Upper Limit 等）只有首列有值，直接跳过
    if (
      !station ||
      startRaw == null ||
      endRaw == null ||
      String(startRaw).trim() === '' ||
      String(endRaw).trim() === ''
    ) {
      continue;
    }
    const start = parseTestTimestamp(startRaw);
    const end = parseTestTimestamp(endRaw);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      invalid++;
      continue;
    }
    const tt = (end - start) / 1000;
    if (!(tt > 0)) {
      invalid++;
      continue;
    }
    rows.push({ stationId: station, tt, status });
  }
  return { rows, skipped: headerIdx, invalid };
};

/** 解析测试日志 CSV 文本，返回有效测试行与统计 */
export const parseTestRows = (text: string): ParseResult => {
  const result = Papa.parse<unknown[]>(text, {
    skipEmptyLines: 'greedy',
  });
  return parseTestGrid(result.data);
};

/** 解析 Excel (XLSX / XLS) 二进制缓冲，返回有效测试行与统计 */
export const parseExcelBuffer = (
  buffer: ArrayBuffer | Uint8Array | number[],
): ParseResult => {
  const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
  const firstSheetName = wb.SheetNames[0];
  if (!firstSheetName) {
    return { rows: [], skipped: 0, invalid: 0 };
  }
  const sheet = wb.Sheets[firstSheetName];
  if (!sheet) {
    return { rows: [], skipped: 0, invalid: 0 };
  }
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: '',
    blankrows: false,
  });
  return parseTestGrid(grid);
};

/** 统一根据文件类型自动解析 CSV、XLSX 或 XLS 文件 */
export const parseTestFile = async (file: File): Promise<ParseResult> => {
  const name = file.name.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
    const buf = await file.arrayBuffer();
    return parseExcelBuffer(buf);
  }
  try {
    const text = await file.text();
    const res = parseTestRows(text);
    if (res.rows.length > 0) return res;
  } catch {
    // text 读取失败尝试二进制解析
  }
  try {
    const buf = await file.arrayBuffer();
    return parseExcelBuffer(buf);
  } catch {
    return { rows: [], skipped: 0, invalid: 0 };
  }
};

/** 线性插值分位数（PERCENTILE.INC 语义），输入需已排序 */
const percentile = (sorted: number[], p: number): number => {
  if (sorted.length === 0) return NaN;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
};

/** 单台机台的样本条数（用于 LLM 机台对比） */
export interface AnalysisStationCount {
  id: string;
  count: number;
}

/** 传给 LLM 的分机台统计：用于回答机台排序、异常最多等问题。 */
export interface AnalysisStationStat {
  id: string;
  count: number;
  mean: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  p95: number;
  p99: number;
  longTailCount: number;
  longTailPercent: number;
}

/**
 * 发送给后端做 LLM 分析的结构化上下文。
 * 只含统计结果与关键百分位，不含原始 CSV 数据。
 */
export interface AnalysisContext {
  fileName: string;
  stationFilter: string;
  uploadId: string;
  excludeFail: boolean;
  totalRows: number;
  stats: Stats & { mean: number };
  distribution: { label: string; count: number; percent: number }[];
  percentiles: { p50: number; p90: number; p95: number; p99: number };
  /** 基于真实样本算出的长尾统计（Q3+1.5×IQR 阈值与超过它的真实占比） */
  tail: {
    iqrThreshold: number;
    outlierCount: number;
    outlierPercent: number;
  };
  stations: AnalysisStationCount[];
  /** 分机台统计（阈值异常数按全工站长尾阈值统计） */
  stationStats: AnalysisStationStat[];
}

export const formatStationNumericName = formatStationNumber;

export interface StationComparisonTableRow {
  label: '最大值' | 'Q3' | 'Med' | 'Q1' | '最小值';
  values: Record<string, number>;
}

export interface StationComparisonTable {
  stations: string[];
  rows: StationComparisonTableRow[];
}

/** 构造机台数据对比的五数表格数据（最大值、Q3、Med、Q1、最小值） */
export const buildStationComparisonTable = (
  groups: StationBoxGroup[],
): StationComparisonTable => {
  const stations = groups.map((g) => g.stationId);
  const maxRow: StationComparisonTableRow = { label: '最大值', values: {} };
  const q3Row: StationComparisonTableRow = { label: 'Q3', values: {} };
  const medRow: StationComparisonTableRow = { label: 'Med', values: {} };
  const q1Row: StationComparisonTableRow = { label: 'Q1', values: {} };
  const minRow: StationComparisonTableRow = { label: '最小值', values: {} };

  for (const g of groups) {
    maxRow.values[g.stationId] = g.max;
    q3Row.values[g.stationId] = g.q3;
    medRow.values[g.stationId] = g.median;
    q1Row.values[g.stationId] = g.q1;
    minRow.values[g.stationId] = g.min;
  }

  return {
    stations,
    rows: [maxRow, q3Row, medRow, q1Row, minRow],
  };
};

export interface StationQ3ComparisonData {
  stations: string[];
  q3Values: number[];
  details: Record<string, StationBoxGroup>;
}

/** 提取各机台的 Q3 序列用于机台对比折线图 */
export const getStationQ3ComparisonData = (
  groups: StationBoxGroup[],
): StationQ3ComparisonData => {
  const stations: string[] = [];
  const q3Values: number[] = [];
  const details: Record<string, StationBoxGroup> = {};

  for (const g of groups) {
    stations.push(g.stationId);
    q3Values.push(g.q3);
    details[g.stationId] = g;
  }

  return { stations, q3Values, details };
};

/** 自定义参考线/阈值线定义 */
export interface ComparisonReferenceLine {
  id: string;
  value: number;
  label: string;
  color?: string;
}
