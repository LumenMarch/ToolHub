// CPK 统计引擎：均值 / 标准差 / Cpu / Cpl / Cpk / 直方图分箱
// 公式与产线测试系统一致：Cpu=(USL-mean)/(3σ)  Cpl=(mean-LSL)/(3σ)  Cpk=min(Cpu,Cpl)
/** 单次遍历求极值：避免对大样本数组使用展开参数导致超出调用栈上限。 */
export function minMax(values: number[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

export interface TestColumn {
  /** 测试项完整名称（CSV 列名） */
  name: string;
  /** 测量单位（KHz / dBm / % / mV / mA ...），NA 表示无单位 */
  unit: string;
  /** 上规格限，null 表示未定义 */
  upper: number | null;
  /** 下规格限，null 表示未定义 */
  lower: number | null;
}

export interface ColumnStat {
  /** 有效数值样本数 */
  count: number;
  /** NA / 非数值个数 */
  naCount: number;
  /** 超出规格限的样本数 */
  failureCount: number;
  /** 失败率 % */
  failureRate: number;
  max: number;
  min: number;
  mean: number;
  /** 样本标准差（ddof=1） */
  stdDev: number;
  cpu: number | null;
  cpl: number | null;
  cpk: number | null;
}

export interface HistogramBin {
  x0: number;
  x1: number;
  count: number;
  /** 相对频率 % */
  percent: number;
}

export interface ColumnAnalysis {
  column: TestColumn;
  values: number[];
  stat: ColumnStat;
  bins: HistogramBin[];
  /** 绘图域 [lo, hi]，已包含规格限并向外留白 */
  domain: [number, number];
  /** 设置面板 Upper/Lower Range 显示的域（floor(min)-1 ~ ceil(max)+1，Show Limits 开启时并入规格限，手动 Range 覆盖） */
  dataDomain: [number, number];
  /** 规格限是否落在绘图域内（决定是否绘制红线） */
  hasLimits: boolean;
}

/** 后端下发的列数据：values 中的 NaN 表示该单元没有可解析数值。 */
export interface ColumnValues {
  values: Float64Array;
  /** 1 = 该行有内容且不是精确的 "NA"（直方图统计计入） */
  nonEmpty: Uint8Array;
  /** 1 = 原始单元格长度非 0（相关图沿用 OPP 的 GroupDataItem 语义） */
  rawPresent: Uint8Array;
}

interface ParsedValues {
  values: number[];
  naCount: number;
}

/** OPP 的 maxDisplayDatum 默认值（General_maxDatum 缺省 1e15）。 */
const MAX_DISPLAY_DATUM = 1e15;

/** 按状态掩码过滤后，把列数据拆成“有效数值 / NA 计数”；与 OPP 的 multiset 语义一致。 */
function prepareValues(data: ColumnValues, includeMask: Uint8Array | null): ParsedValues {
  const values: number[] = [];
  let naCount = 0;
  for (let i = 0; i < data.values.length; i += 1) {
    if (includeMask !== null && includeMask[i] === 0) continue;
    if (data.nonEmpty[i] === 0) {
      naCount += 1;
      continue;
    }
    const v = data.values[i];
    if (Number.isFinite(v) && v <= MAX_DISPLAY_DATUM && v >= -MAX_DISPLAY_DATUM) {
      values.push(v);
    }
  }
  return { values, naCount };
}

const NA_UNIT_TOKENS: Record<string, true> = {
  '': true,
  na: true,
  'n/a': true,
  none: true,
  null: true,
};
const NUMERIC_CHARSET = /^[0-9.+-]+$/;
const NUMERIC_PREFIX = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/;

/** 近似 NSString doubleValue：取开头十进制数值前缀，无合法前缀返回 0。 */
function leadingDouble(value: string): number {
  const match = NUMERIC_PREFIX.exec(value);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** OPP isNumeric：去空白后非空，且每个字符都属于 "0123456789.-+"；通过后再走 doubleValue。 */
export function parseCell(raw: string): number | null {
  const v = raw.trim();
  if (v.length === 0 || !NUMERIC_CHARSET.test(v)) return null;
  return leadingDouble(v);
}

/** 测试项列定义（字符串规格限 → 数值）。 */
export function makeColumn(name: string, unit: string, upper: string, lower: string): TestColumn {
  return {
    name,
    unit: unit && !NA_UNIT_TOKENS[unit.toLowerCase()] ? unit : '',
    upper: parseCell(upper),
    lower: parseCell(lower),
  };
}

export function mean(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** 标准差（ddof=1）：对齐 OPP，平方和按 float32 逐步累加。 */
export function stdDev(values: number[], m: number): number {
  if (values.length === 0) return 0;
  if (values.length === 1) return Number.NaN;
  let acc = 0;
  for (const v of values) {
    const d = v - m;
    acc = Math.fround(d * d + acc);
  }
  return Math.sqrt(acc / (values.length - 1));
}

interface HistogramFrame {
  empty: boolean;
  dataDomain: [number, number];
  domain: [number, number];
  binWidth: number;
  binCount: number;
  idxOffset: number;
}

/**
 * 解析直方图显示域(对齐 OPP histogramBinsGenerateWithReturnSet:):
 * - 未启用自定义 Range 时:floor(min)-1 ~ ceil(max)+1;Show Limits 开启时并入规格限;
 * - 启用自定义 Range 时:直接使用手动范围,且不并入规格限;
 * - dataDomain 是此规则下 updateHistogramRange 写回设置面板的 Upper/Lower Range;
 * - 之后按 binCount 计算 binWidth(仅 binWidth==0 时做 max×1.1 / min×0.9 并整体 +1 bin)。
 */
function resolveHistogramFrame(
  values: number[],
  upper: number | null,
  lower: number | null,
  binCount: number | null,
  rangeLo: number | null,
  rangeHi: number | null,
  displayLimits: boolean,
): HistogramFrame {
  const emptyFrame = (): HistogramFrame => ({
    empty: true,
    dataDomain: [-0.5, 0.5],
    domain: [-0.5, 0.5],
    binWidth: 1,
    binCount: 1,
    idxOffset: 0,
  });
  if (values.length === 0) return emptyFrame();
  const [rawLo, rawHi] = minMax(values);
  const autoLo = Math.floor(rawLo) - 1;
  const autoHi = Math.ceil(rawHi) + 1;
  const customRange = rangeLo !== null || rangeHi !== null;
  let lo = customRange ? (rangeLo ?? autoLo) : autoLo;
  let hi = customRange ? (rangeHi ?? autoHi) : autoHi;
  if (!customRange && displayLimits) {
    // 远侧规格限会把数据挤成一根柱；只并入距离数据范围不超过一个数据跨度的规格限
    const span = Math.max(rawHi - rawLo, 1);
    const nearLo = rawLo - span;
    const nearHi = rawHi + span;
    if (lower !== null && lower >= nearLo && lower <= nearHi && lower < lo) lo = lower;
    if (upper !== null && upper >= nearLo && upper <= nearHi && upper > hi) hi = upper;
  }
  if (!(hi > lo)) return emptyFrame();
  // 对齐 OPP histogramBinsGenerateWithReturnSet: + updateHistogramRange：
  // Range 输入框显示合并 Show Limits 之后的 histogramMin/Max。
  const dataDomain: [number, number] = [lo, hi];
  const safeCount =
    typeof binCount === 'number' && Number.isFinite(binCount) && binCount > 0
      ? binCount
      : 75;
  let binWidth = (hi - lo) / safeCount;
  let idxOffset = 0;
  if (binWidth === 0) {
    hi *= 1.1;
    lo *= 0.9;
    if (!(hi > lo)) {
      // OPP 对全 0 常量没有保护；这里保留 ±1 扩展避免坐标轴退化。
      lo = Math.floor(rawLo) - 1;
      hi = lo + 2;
    } else {
      idxOffset = 1;
    }
    binWidth = (hi - lo) / safeCount;
  }
  return {
    empty: false,
    dataDomain,
    domain: [lo, lo + safeCount * binWidth],
    binWidth,
    binCount: safeCount,
    idxOffset,
  };
}

/** 按 OPP 的 (int)((v - lo) / binWidth) 截断分箱：比例在 (-1,0) 的越界样本会落入 0 号柱。 */
function binHistogram(
  values: number[],
  frame: HistogramFrame,
): { bins: HistogramBin[]; domain: [number, number] } {
  if (frame.empty) {
    const x0 = -0.5;
    return {
      bins: [{ x0, x1: x0 + 1, count: 0, percent: 0 }],
      domain: [-0.5, 0.5],
    };
  }
  const [lo] = frame.domain;
  const counts = new Array<number>(frame.binCount).fill(0);
  for (const v of values) {
    const ratio = (v - lo) / frame.binWidth;
    if (!Number.isFinite(ratio)) continue;
    const idx = Math.trunc(ratio) + frame.idxOffset;
    if (idx < 0 || idx >= frame.binCount) continue;
    counts[idx] += 1;
  }
  let total = 0;
  for (const c of counts) total += c;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < frame.binCount; i += 1) {
    bins.push({
      x0: lo + i * frame.binWidth,
      x1: lo + (i + 1) * frame.binWidth,
      count: counts[i],
      percent: total > 0 ? (counts[i] / total) * 100 : 0,
    });
  }
  return { bins, domain: frame.domain };
}

/** OPP 直方图分箱：自动域 floor(min)-1 ~ ceil(max)+1 + 规格限并入，手动 Range 覆盖且不并入规格限。 */
export function computeBins(
  values: number[],
  upper: number | null,
  lower: number | null,
  binCount: number | null = 75,
  rangeLo: number | null = null,
  rangeHi: number | null = null,
  displayLimits: boolean = true,
): { bins: HistogramBin[]; domain: [number, number]; dataDomain: [number, number] } {
  const frame = resolveHistogramFrame(
    values,
    upper,
    lower,
    binCount,
    rangeLo,
    rangeHi,
    displayLimits,
  );
  const { bins, domain } = binHistogram(values, frame);
  return { bins, domain, dataDomain: frame.dataDomain };
}

/** OPP 直方图 Count 模式自动 Y 轴上限：maxCount < 5 先 +1，再加 floor(base × 0.1)。 */
export function histogramAutoYMax(bins: HistogramBin[]): number {
  let maxCount = 0;
  for (const b of bins) {
    if (b.count > maxCount) maxCount = b.count;
  }
  const baseMax = maxCount < 5 ? maxCount + 1 : maxCount;
  return Math.max(1, baseMax + Math.floor(baseMax * 0.1));
}

/** 单列统计(对齐 OPP histogramBinsGenerateWithReturnSet:)。 */
function computeColumnStat(column: TestColumn, values: number[], naCount: number): ColumnStat {
  const n = values.length;
  if (n === 0) {
    return {
      count: 0,
      naCount,
      failureCount: 0,
      failureRate: 0,
      max: 0,
      min: 0,
      mean: Number.NaN,
      stdDev: 0,
      cpu: null,
      cpl: null,
      cpk: null,
    };
  }
  // OPP 用 multiset 排序后的顺序累加均值与平方和。
  const sorted = values.toSorted((a, b) => a - b);
  const m = mean(sorted);
  const s = stdDev(sorted, m);
  let failureCount = 0;
  for (const v of sorted) {
    if (
      (column.lower !== null && v < column.lower) ||
      (column.upper !== null && v > column.upper)
    ) {
      failureCount += 1;
    }
  }
  const cpu = column.upper !== null ? (column.upper - m) / (3 * s) : null;
  const cpl = column.lower !== null ? (m - column.lower) / (3 * s) : null;
  let cpk: number | null = null;
  if (cpu !== null && cpl !== null) cpk = Math.min(cpu, cpl);
  else if (cpu !== null) cpk = cpu;
  else if (cpl !== null) cpk = cpl;
  // OPP 失败率：先按 float32 做除法再乘 100。
  const failureRate =
    Math.fround(Math.fround(failureCount) / Math.fround(n)) * 100;
  return {
    count: n,
    naCount,
    failureCount,
    failureRate,
    max: sorted[n - 1],
    min: sorted[0],
    mean: m,
    stdDev: s,
    cpu,
    cpl,
    cpk,
  };
}

/**
 * 为 AB 对比计算共享 X 轴域与分箱，使得两图刻度完全一致、公用一套设置。
 * 域 = 合并样本的 floor(min)-1~ceil(max)+1 ∪ 手动 Range ∪ 合并规格限；
 * 分箱数与 bin 宽在共享 span 上统一，保证柱位一一对齐。
 */
export function analyzeColumnPair(
  columnA: TestColumn,
  dataA: ColumnValues,
  maskA: Uint8Array | null,
  columnB: TestColumn,
  dataB: ColumnValues,
  maskB: Uint8Array | null,
  binCount: number | null = 75,
  rangeLo: number | null = null,
  rangeHi: number | null = null,
  displayLimits: boolean = true,
): { a: ColumnAnalysis; b: ColumnAnalysis } {
  const effUpper = (() => {
    const ua = columnA.upper, ub = columnB.upper;
    if (ua !== null && ub !== null) return Math.max(ua, ub);
    return ua ?? ub;
  })();
  const effLower = (() => {
    const la = columnA.lower, lb = columnB.lower;
    if (la !== null && lb !== null) return Math.min(la, lb);
    return la ?? lb;
  })();

  const pA = prepareValues(dataA, maskA);
  const pB = prepareValues(dataB, maskB);

  // 共享域沿用单图的 OPP 规则：自动 floor(min)-1 ~ ceil(max)+1；手动 Range 覆盖且不并入规格限。
  const combinedValues = [...pA.values, ...pB.values];
  const sharedFrame = resolveHistogramFrame(
    combinedValues,
    effUpper,
    effLower,
    binCount,
    rangeLo,
    rangeHi,
    displayLimits,
  );

  const buildOne = (
    column: TestColumn,
    parsed: ParsedValues,
  ): ColumnAnalysis => {
    const { values, naCount } = parsed;
    const stat = computeColumnStat(column, values, naCount);
    const { bins, domain } = binHistogram(values, sharedFrame);
    return {
      column,
      values,
      stat,
      bins,
      domain,
      dataDomain: sharedFrame.dataDomain,
      hasLimits: column.upper !== null || column.lower !== null,
    };
  };

  const a = buildOne(columnA, pA);
  const b = buildOne(columnB, pB);
  // hasLimits 取并集，保证红线在两侧一致可见
  const sharedHasLimits = a.hasLimits || b.hasLimits;
  a.hasLimits = sharedHasLimits;
  b.hasLimits = sharedHasLimits;
  return { a, b };
}

/** 单测试项全量分析。 */
export function analyzeColumn(
  column: TestColumn,
  data: ColumnValues,
  includeMask: Uint8Array | null,
  binCount: number | null = 75,
  rangeLo: number | null = null,
  rangeHi: number | null = null,
  displayLimits: boolean = true,
): ColumnAnalysis {
  const { values, naCount } = prepareValues(data, includeMask);
  const stat = computeColumnStat(column, values, naCount);
  const { bins, domain, dataDomain } = computeBins(
    values,
    column.upper,
    column.lower,
    binCount,
    rangeLo,
    rangeHi,
    displayLimits,
  );
  return {
    column,
    values,
    stat,
    bins,
    domain,
    dataDomain,
    hasLimits: column.upper !== null || column.lower !== null,
  };
}

/** 按规格限过滤数据：超出有效上下限的有限数值行在掩码中置 0；NaN/空值行保持原状态由 prepareValues 处理。 */
export function filterValuesByLimits(
  values: Float64Array,
  baseMask: Uint8Array | null,
  upper: number | null,
  lower: number | null,
): Uint8Array | null {
  if ((upper === null && lower === null) || values.length === 0) return baseMask;
  let result = baseMask;
  for (let i = 0; i < values.length; i += 1) {
    if (baseMask !== null && baseMask[i] === 0) continue;
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if ((upper !== null && v > upper) || (lower !== null && v < lower)) {
      if (result === null) result = new Uint8Array(values.length).fill(1);
      else if (result === baseMask) result = baseMask.slice();
      result[i] = 0;
    }
  }
  return result;
}

/** 规格限格式化：整数/小数统一去尾零，空限制显示为 —。 */
export function formatSpecLimit(value: number | null): string {
  return value === null ? '—' : String(Number(value.toFixed(6)));
}

/**
 * 测量值格式化 — 对齐 OPP 直方图：Max/Min/Mean/Std.Dev 固定 4 位小数（%.4f）。
 * X 轴刻度用 formatTick（整数时省略小数点）。
 */
export function formatValue(v: number): string {
  if (Number.isNaN(v)) return 'nan';
  if (v === Number.POSITIVE_INFINITY) return 'inf';
  if (v === Number.NEGATIVE_INFINITY) return '-inf';
  return v.toFixed(4);
}

/**
 * 指数（Cpu/Cpl/Cpk）格式化，对齐 OPP：4 位小数（%.4f）；
 * 无规格限/无法计算（OPP 哨兵值 -1）或结果 <= -1 时显示 N/A。
 */
export function formatIndex(v: number | null): string {
  if (v === null || v <= -1) return 'N/A';
  if (Number.isNaN(v)) return 'nan';
  if (v === Number.POSITIVE_INFINITY) return 'inf';
  if (v === Number.NEGATIVE_INFINITY) return '-inf';
  return v.toFixed(4);
}

/** X 轴刻度：整数显示不补小数位，其余按量级取 2~4 位。 */
export function formatTick(v: number): string {
  if (!Number.isFinite(v)) return '';
  if (Number.isInteger(v)) return String(v);
  const abs = Math.abs(v);
  if (abs >= 100) return v.toFixed(2);
  if (abs >= 1) return v.toFixed(3);
  return v.toFixed(4);
}

/** 对齐 OPP numbersForPlot 的 CDF 数据序列（Y 为 0~1 累计概率）。 */
export function computeCdfSeries(
  values: number[],
  type: 'cdf' | 'ccdf' | 'folded' = 'cdf',
): Array<{ x: number; y: number }> {
  if (values.length === 0) return [];
  const sorted = values.toSorted((a, b) => a - b);
  const n = sorted.length;
  const ys = sorted.map((_, i) => i / n);
  if (type === 'ccdf') {
    // OPP cdfDataReverse：X 升序，Y 为反向的 i/n 序列。
    return sorted.map((x, i) => ({ x, y: ys[n - 1 - i] }));
  }
  if (type === 'folded') {
    const half = Math.floor(n / 2);
    const reversed = ys.toReversed();
    const folded = [...ys.slice(0, half), ...reversed.slice(half, half + half)];
    return sorted.slice(0, folded.length).map((x, i) => ({ x, y: folded[i] }));
  }
  return sorted.map((x, i) => ({ x, y: ys[i] }));
}

/** 人类可读的测试项简称（去除冗余前缀，用于列表展示）。 */
export function shortName(name: string): string {
  return name.replace(/^Power /, '').replace(/^DUTInfo /, '').replace(/^Process /, '');
}

/**
 * Pearson 相关系数 + 线性回归（对齐 OPP generatePearsonCorrelationCoefficient）：
 * - 均值/样本标准差按行序计算，平方和按 float32 累加；
 * - r = (Σ(dx·dy) / n) / (sample stdX × sample stdY)（OPP 原始公式）；
 * - 回归斜率/截距按原始和式 (nΣxy-ΣxΣy)/(nΣx²-(Σx)²)、(Σy-slope·Σx)/n。
 */
export function pearsonCorrelation(
  xs: number[],
  ys: number[],
): { r: number | null; slope: number; intercept: number; n: number } {
  const pairs: Array<[number, number]> = [];
  const n0 = Math.min(xs.length, ys.length);
  for (let i = 0; i < n0; i += 1) {
    const x = xs[i];
    const y = ys[i];
    if (Number.isFinite(x) && Number.isFinite(y)) pairs.push([x, y]);
  }
  const n = pairs.length;
  if (n < 2) return { r: null, slope: 0, intercept: 0, n };
  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of pairs) {
    sumX += x;
    sumY += y;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let varX = 0;
  let varY = 0;
  for (const [x, y] of pairs) {
    const dx = x - meanX;
    const dy = y - meanY;
    varX = Math.fround(dx * dx + varX);
    varY = Math.fround(dy * dy + varY);
  }
  const stdX = Math.sqrt(varX / (n - 1));
  const stdY = Math.sqrt(varY / (n - 1));
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let centered = 0;
  for (const [x, y] of pairs) {
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
    centered += (x - meanX) * (y - meanY);
  }
  const denom = sxx * n - sx * sx;
  const slope = denom === 0 ? Number.NaN : (sxy * n - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  const rVal = stdX * stdY === 0 ? Number.NaN : (centered / n) / (stdX * stdY);
  return { r: Number.isFinite(rVal) ? rVal : null, slope, intercept, n };
}

/** 相关散点数据：values/rawPresent 按行对齐，includeMask 用于状态过滤。 */
export interface CorrelationPair {
  xName: string;
  yName: string;
  valuesX: Float64Array;
  valuesY: Float64Array;
  rawPresentX: Uint8Array;
  rawPresentY: Uint8Array;
  includeMask: Uint8Array | null;
  xUpper: number | null;
  xLower: number | null;
  yUpper: number | null;
  yLower: number | null;
}

/**
 * 取出可用于回归/散点的 (x, y) 配对样本：对齐 OPP GroupDataItem，
 * 仅跳过状态过滤与原始空单元格；非空单元格的 "NA" 在 OPP 中按 doubleValue=0 参与。
 */
export function correlationPoints(pair: CorrelationPair): { xs: number[]; ys: number[] } {
  const n = Math.min(pair.valuesX.length, pair.valuesY.length);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (pair.includeMask !== null && pair.includeMask[i] === 0) continue;
    if (pair.rawPresentX[i] === 0 || pair.rawPresentY[i] === 0) continue;
    const xRaw = pair.valuesX[i];
    const yRaw = pair.valuesY[i];
    const x = Number.isFinite(xRaw) ? xRaw : 0;
    const y = Number.isFinite(yRaw) ? yRaw : 0;
    xs.push(x);
    ys.push(y);
  }
  return { xs, ys };
}

/** 图表显示设置（对齐 OPP 直方图设置面板）。 */
export interface ChartSettings {
  /** 显示标题 */
  showTitle: boolean;
  /** 显示统计块 */
  showStats: boolean;
  /** 显示规格限红线 */
  showLimits: boolean;
  /** 柱顶显示数量 */
  showCounts: boolean;
  /** Y 轴用百分比（true）而非数量（false） */
  showPercentage: boolean;
  /** 柱子描边（outline） */
  showOutlines: boolean;
  /** bin 数量（null=默认 75） */
  binCount: number | null;
  /** Y 轴上限（null=自动） */
  yUpper: number | null;
  /** 手动上规格限（null=沿用 CSV / 不设置） */
  upperLimit: number | null;
  /** 手动下规格限（null=沿用 CSV / 不设置） */
  lowerLimit: number | null;
  /** 去除更新 limits 后超出规格限范围的数据（按有效 Upper/Lower Limit 过滤样本） */
  excludeLimitFail: boolean;
  /** 手动显示范围上限（X 轴，null=自动） */
  upperRange: number | null;
  /** 手动显示范围下限（X 轴，null=自动） */
  lowerRange: number | null;
  /** CDF：X 轴用对数刻度 */
  cdfLog: boolean;
  /** CDF：曲线下方填充 */
  cdfFill: boolean;
  /** Time Series：显示均值虚线 */
  tsMean: boolean;
  /** Time Series：折线下方区域填充（Show Fill 复选框，对齐 OPP displayFill） */
  tsFill: boolean;
  /** Time Series：显示数据点（旧布尔，已由 dataSymbol 取代，保留兼容） */
  tsPoints: boolean;
  /** Time Series：显示折线（Show Lines 复选框，对齐 OPP displayLines） */
  tsLines: boolean;
  /** 图例是否显示 */
  legendEnabled: boolean;
  /** 图例位置（OPP：None/TopRight/BottomRight/TopLeft/BottomLeft） */
  legendPosition: 'none' | 'topright' | 'bottomright' | 'topleft' | 'bottomleft';
  /** 图例中显示计数 */
  legendCounts: boolean;
  /** CDF：概率显示百分位（Show Hundredths） */
  cdfShowHundredths: boolean;
  /** CDF：类型（CDF/CCDF/Folded） */
  cdfType: 'cdf' | 'ccdf' | 'folded';
  /** TimeSeries / Data：线宽（None/Thin/Med/Thick） */
  lineWidth: 'none' | 'thin' | 'med' | 'thick';
  /** TimeSeries / Data：数据点符号（None/O/+/x） */
  dataSymbol: 'none' | 'circle' | 'plus' | 'cross';
  /** Correlation：显示正方形（等距 X/Y） */
  corrSquare: boolean;
  /** Correlation：显示回归线 */
  corrRegression: boolean;
  /** Correlation：高亮离群点 */
  corrHighlightOutliers: boolean;
  /** Correlation：离群点 σ 阈值 */
  corrOutlierSigma: number | null;
}

/**
 * 规格限是否并入 X 轴绘图域。
 * 仅由 Show Limits 控制；过滤开关只过滤超限样本，不再改变坐标轴范围。
 * 远侧规格限会在 resolveHistogramFrame 中被排除，避免把柱子挤到坐标轴一端。
 */
export function mergeLimitsIntoDomain(
  settings: Pick<ChartSettings, 'showLimits' | 'excludeLimitFail'>,
): boolean {
  return settings.showLimits;
}

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  showTitle: true,
  showStats: true,
  showLimits: true,
  showCounts: true,
  showPercentage: false,
  showOutlines: true,
  binCount: 75,
  yUpper: null,
  upperLimit: null,
  lowerLimit: null,
  excludeLimitFail: false,
  upperRange: null,
  lowerRange: null,
  cdfLog: false,
  cdfFill: false,
  tsMean: true,
  tsFill: false,
  tsPoints: true,
  tsLines: true,
  legendEnabled: false,
  legendPosition: 'bottomright',
  legendCounts: false,
  cdfShowHundredths: false,
  cdfType: 'cdf',
  lineWidth: 'med',
  dataSymbol: 'none',
  corrSquare: false,
  corrRegression: true,
  corrHighlightOutliers: false,
  corrOutlierSigma: 3,
};


/** 统计块展示行：页面左侧标签、底部统计卡片、导出 SVG 共用同一份字段与顺序。 */
export interface StatDisplayRow {
  label: string;
  value: string;
  emphasize?: boolean;
  failure?: boolean;
}

export function buildStatRows(
  stat: ColumnStat,
  extraStats: Array<{ label: string; value: string }> = [],
): StatDisplayRow[] {
  return [
    { label: 'Data Count', value: String(stat.count) },
    { label: 'NA Count', value: String(stat.naCount) },
    {
      label: 'Failure Count',
      value: `${stat.failureCount} (${stat.failureRate.toFixed(2)}%)`,
      failure: stat.failureCount > 0,
    },
    { label: 'Max', value: formatValue(stat.max) },
    { label: 'Min', value: formatValue(stat.min) },
    { label: 'Mean', value: formatValue(stat.mean) },
    { label: 'Std. Dev.', value: formatValue(stat.stdDev) },
    { label: 'Cpu', value: formatIndex(stat.cpu) },
    { label: 'Cpl', value: formatIndex(stat.cpl) },
    { label: 'Cpk', value: formatIndex(stat.cpk), emphasize: true },
    ...extraStats.map((item) => ({ label: item.label, value: item.value })),
  ];
}

/** 当前列存在上下规格限时追加的 Upper/Lower 行（与图表左侧标签共用）。 */
export function limitStatRows(
  column: Pick<TestColumn, 'upper' | 'lower'> | null | undefined,
): Array<{ label: string; value: string }> {
  if (!column || (column.upper === null && column.lower === null)) return [];
  return [
    { label: 'Upper', value: formatSpecLimit(column.upper) },
    { label: 'Lower', value: formatSpecLimit(column.lower) },
  ];
}

/** 累加模式追加图的命名：测试项_(lower-xxx_upper-xxx)。 */
export function accumulatedLimitName(
  baseName: string,
  upper: number | null,
  lower: number | null,
): string {
  return `${baseName}_(lower-${formatSpecLimit(lower)}_upper-${formatSpecLimit(upper)})`;
}

/** 按累加模式的一组 limits 计算分析结果（自动使用该组 limits 命名、过滤和绘图域规则）。 */
export function analyzeAccumulatedLimit(
  column: TestColumn,
  values: ColumnValues,
  baseMask: Uint8Array | null,
  upper: number | null,
  lower: number | null,
  settings: ChartSettings,
): ColumnAnalysis {
  const columnEff: TestColumn = {
    ...column,
    name: accumulatedLimitName(column.name, upper, lower),
    upper,
    lower,
  };
  const mask = settings.excludeLimitFail
    ? filterValuesByLimits(values.values, baseMask, upper, lower)
    : baseMask;
  return analyzeColumn(
    columnEff,
    values,
    mask,
    settings.binCount,
    settings.lowerRange,
    settings.upperRange,
    mergeLimitsIntoDomain(settings),
  );
}

/**
 * 直方图柱顶标签格式化：
 * - 百分比模式 (showPercentage=true)：四舍五入为整数，若为 0 则返回空串（不显示在柱子上）；
 * - 数量模式 (showPercentage=false)：显示样本实际数量。
 */
export function formatHistogramTopLabel(
  count: number,
  percent: number,
  showPercentage: boolean,
): string {
  if (showPercentage) {
    const p = Math.round(percent);
    return p > 0 ? String(p) : '';
  }
  return String(count);
}