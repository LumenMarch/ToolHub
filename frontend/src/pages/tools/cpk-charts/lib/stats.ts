// CPK 统计引擎：均值 / 标准差 / Cpu / Cpl / Cpk / 直方图分箱
// 公式与产线测试系统一致：Cpu=(USL-mean)/(3σ)  Cpl=(mean-LSL)/(3σ)  Cpk=min(Cpu,Cpl)
import { cptNiceNum } from './layout';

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

/** 由极值构造 stat 的 max/min 字段（空样本时为 0）。 */
function mmToStat(values: number[], n: number): { max: number; min: number } {
  if (n === 0) return { max: 0, min: 0 };
  const [lo, hi] = minMax(values);
  return { max: hi, min: lo };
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
  /** 数据范围 [lo, hi]（floor(min)-1 ~ ceil(max)+1，不含规格限并入；含手动 Range 覆盖） */
  dataDomain: [number, number];
  /** 规格限是否落在绘图域内（决定是否绘制红线） */
  hasLimits: boolean;
}

/** 后端下发的列数据：values 中的 NaN 表示该单元没有可解析数值。 */
export interface ColumnValues {
  values: Float64Array;
  /** 1 = 该行有内容且不是 NA 标记（Data Count 依据） */
  nonEmpty: Uint8Array;
}

interface ParsedValues {
  values: number[];
  binValues: number[];
  naCount: number;
  valueCount: number;
}

/** 按状态掩码过滤后，把列数据拆成“有效数值 / 空值 / 有内容无值”三类计数。 */
function prepareValues(data: ColumnValues, includeMask: Uint8Array | null): ParsedValues {
  const values: number[] = [];
  let naCount = 0;
  let valueCount = 0;
  for (let i = 0; i < data.values.length; i += 1) {
    if (includeMask !== null && includeMask[i] === 0) continue;
    if (data.nonEmpty[i] === 0) {
      naCount += 1;
      continue;
    }
    valueCount += 1;
    const v = data.values[i];
    if (Number.isFinite(v)) values.push(v);
  }
  const binValues =
    values.length > 0
      ? values
      : valueCount > 0
        ? new Array<number>(valueCount).fill(0)
        : values;
  return { values, binValues, naCount, valueCount };
}

const NA_TOKENS = new Set(['', 'na', 'n/a', 'none', 'null']);

/** 解析单元格：非数值返回 null。 */
export function parseCell(raw: string): number | null {
  const v = raw.trim();
  if (v.length === 0) return null;
  if (NA_TOKENS.has(v.toLowerCase())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 测试项列定义（字符串规格限 → 数值）。 */
export function makeColumn(name: string, unit: string, upper: string, lower: string): TestColumn {
  return {
    name,
    unit: unit && !NA_TOKENS.has(unit.toLowerCase()) ? unit : '',
    upper: parseCell(upper),
    lower: parseCell(lower),
  };
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function stdDev(values: number[], m: number): number {
  if (values.length < 2) return 0;
  let acc = 0;
  for (const v of values) {
    const d = v - m;
    acc += d * d;
  }
  return Math.sqrt(acc / (values.length - 1));
}

/**
 * 直方图分箱（对齐 OPP histogramBinsGenerateWithReturnSet: 反编译实现）：
 * - 默认域 = 数据范围两侧按 nice 值自适应留白（约 5%），避免固定 ±1 在窄区间下左右空白过多；
 *   常量数据改为 max×1.1 / min×0.9 且整体偏移 1 bin；
 * - 手动 Range 覆盖；规格限仅在其显示开启时并入域（OPP 受 displayLimits 控制）；
 * - 越界样本丢弃（不入任何柱，OPP 分箱越界时同样丢弃）；
 * - percent 分母 = 计入柱的样本总数（OPP generateDataWithCounts 的累加总数）。
 */
export function computeBins(
  values: number[],
  upper: number | null,
  lower: number | null,
  binCount: number | null = 75,
  rangeLo: number | null = null,
  rangeHi: number | null = null,
  displayLimits: boolean = true,
): { bins: HistogramBin[]; domain: [number, number]; dataDomain: [number, number] } {
  const empty = (): { bins: HistogramBin[]; domain: [number, number]; dataDomain: [number, number] } => {
    // 无有效数值：仍生成一个 0 高度柱位，让 X 轴有柱、Y 高度为 0
    const x0 = -0.5;
    return {
      bins: [{ x0, x1: x0 + 1, count: 0, percent: 0 }],
      domain: [-0.5, 0.5],
      dataDomain: [-0.5, 0.5],
    };
  };
  if (values.length === 0) return empty();
  let [lo, hi] = minMax(values);
  // 对齐 OPP：binSize==0（常量数据）时 max×1.1、min×0.9，且所有分箱 idx 整体 +1；
  // 常量 0（×1.1/×0.9 后仍为 0）回退为 ±1 扩展，保证柱子可见
  let idxOffset = 0;
  if (lo === hi) {
    hi *= 1.1;
    lo *= 0.9;
    if (hi > lo) {
      idxOffset = 1;
    } else {
      lo = Math.floor(values[0] ?? 0) - 1;
      hi = lo + 2;
    }
  } else {
    // 按数据跨度自适应留白（nice 值，约 4%~10%），避免固定 ±1 在窄区间下把柱子挤在中间
    const dataSpan = hi - lo;
    const pad = cptNiceNum(dataSpan * 0.05) || dataSpan * 0.05;
    lo -= pad;
    hi += pad;
  }
  // 手动显示范围（Range）覆盖 X 轴范围（对齐 OPP 设置面板 Upper/Lower Range）
  if (rangeLo !== null) lo = rangeLo;
  if (rangeHi !== null) hi = rangeHi;
  if (!(hi > lo)) return empty();
  // 超出显示范围的值被过滤，不进入柱子（NA 单独计数）；
  // 数据全部被 Range 过滤时（visible 为空）仍保留 [lo, hi] 作为 X 轴域（对齐 OPP：
  // custom Range 时 histogramMin/Max 直接用 Range，柱子全空而非回退到占位域）
  const visible = values.filter((v) => v >= lo && v <= hi);
  // 规格限并入绘图域：仅在其显示开启时（OPP displayLimits 控制是否并入 histogramMin/Max）
  if (displayLimits) {
    if (upper !== null) hi = Math.max(hi, upper);
    if (lower !== null) lo = Math.min(lo, lower);
  }
  // dataDomain（设置面板 Upper/Lower Range 的自动显示值）= 最终 histogramMin/Max，
  // 与 OPP updateHistogramRange 一致：含 floor/ceil±1、手动 Range、以及并入的规格限
  const dataDomain: [number, number] = [lo, hi];
  const span = hi - lo;

  // 对齐 OPP：bin 数 = histogramBinCount（可配置，默认 75）；binSize = span/binCount
  const safeCount = typeof binCount === 'number' && Number.isFinite(binCount) && binCount > 0 ? binCount : 75;
  const binWidth = span / safeCount;

  // 与 OPP 一致：bin 边 = histMin + i*binSize，bin 数严格 = histogramBinCount
  const x0 = lo;
  const binN = safeCount;
  const counts = new Array<number>(binN).fill(0);
  for (const v of visible) {
    // 对齐 OPP：无 clamp，越界样本丢弃（v == hi 时 idx == binN，同样丢弃）
    const idx = Math.floor((v - x0) / binWidth) + idxOffset;
    if (idx < 0 || idx >= binN) continue;
    counts[idx] += 1;
  }
  // 对齐 OPP：percent 分母 = 实际计入柱的样本总数
  let total = 0;
  for (const c of counts) total += c;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < binN; i += 1) {
    bins.push({
      x0: x0 + i * binWidth,
      x1: x0 + (i + 1) * binWidth,
      count: counts[i],
      percent: total > 0 ? (counts[i] / total) * 100 : 0,
    });
  }
  return { bins, domain: [x0, x0 + binN * binWidth], dataDomain };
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

  // 按 computeBins 的 floor/ceil 逻辑计算合并数据域
  const combinedBinValues = [...pA.binValues, ...pB.binValues];
  let sharedDataDomain: [number, number];
  let sharedDomain: [number, number];
  // 对齐 OPP：常量数据 max×1.1 / min×0.9，分箱 idx 整体 +1
  let idxOffset = 0;
  if (combinedBinValues.length === 0) {
    sharedDataDomain = [-0.5, 0.5];
    sharedDomain = [-0.5, 0.5];
  } else {
    let [lo, hi] = minMax(combinedBinValues);
    if (lo === hi) {
      hi *= 1.1;
      lo *= 0.9;
      if (hi > lo) {
        idxOffset = 1;
      } else {
        lo = Math.floor(combinedBinValues[0] ?? 0) - 1;
        hi = lo + 2;
      }
    } else {
      // 与单图一致：按合并样本跨度自适应留白，避免左右出现大面积空白
      const dataSpan = hi - lo;
      const pad = cptNiceNum(dataSpan * 0.05) || dataSpan * 0.05;
      lo -= pad;
      hi += pad;
    }
    if (rangeLo !== null) lo = rangeLo;
    if (rangeHi !== null) hi = rangeHi;
    if (!(hi > lo)) {
      sharedDataDomain = [-0.5, 0.5];
      sharedDomain = [-0.5, 0.5];
    } else {
      sharedDataDomain = [lo, hi];
      let dlo = lo, dhi = hi;
      // 对齐 OPP：规格限仅在其显示开启时并入共享绘图域
      if (displayLimits) {
        if (effUpper !== null) dhi = Math.max(dhi, effUpper);
        if (effLower !== null) dlo = Math.min(dlo, effLower);
      }
      sharedDomain = [dlo, dhi];
    }
  }

  const buildOne = (
    column: TestColumn,
    parsed: { values: number[]; binValues: number[]; naCount: number; valueCount: number },
  ): ColumnAnalysis => {
    const { values, binValues, naCount, valueCount } = parsed;
    // 统计量仍按各自样本计算
    const m = mean(values);
    const s = stdDev(values, m);
    const n = valueCount;
    const vN = values.length;

    // 在共享域上做分箱（复用与 computeBins 相同的计数逻辑）
    let bins: HistogramBin[];
    const [dlo, dhi] = sharedDomain;
    if (!(dhi > dlo) || binValues.length === 0) {
      bins = [{ x0: -0.5, x1: 0.5, count: 0, percent: 0 }];
    } else {
      const span = dhi - dlo;
      const safeCount = typeof binCount === 'number' && Number.isFinite(binCount) && binCount > 0 ? binCount : 75;
      const binWidth = span / safeCount;
      // 对齐 OPP：样本按手动 Range（sharedDataDomain，不含并入的规格限）过滤，
      // sharedDomain 仅用于柱坐标与规格限显示
      const visible = binValues.filter(
        (v) => v >= sharedDataDomain[0] && v <= sharedDataDomain[1],
      );
      const counts = new Array<number>(safeCount).fill(0);
      for (const v of visible) {
        // 对齐 OPP：无 clamp，越界样本丢弃；常量数据整体 +1 bin
        const idx = Math.floor((v - dlo) / binWidth) + idxOffset;
        if (idx < 0 || idx >= safeCount) continue;
        counts[idx] += 1;
      }
      let total = 0;
      for (const c of counts) total += c;
      bins = [];
      for (let i = 0; i < safeCount; i += 1) {
        bins.push({
          x0: dlo + i * binWidth,
          x1: dlo + (i + 1) * binWidth,
          count: counts[i],
          percent: total > 0 ? (counts[i] / total) * 100 : 0,
        });
      }
    }

    let failureCount = 0;
    for (const v of values) {
      if (column.upper !== null && v > column.upper) failureCount += 1;
      else if (column.lower !== null && v < column.lower) failureCount += 1;
    }
    const safe = (fn: (d: number) => number): number | null => {
      if (s <= 0) return null;
      const v = fn(s);
      return Number.isFinite(v) ? v : null;
    };
    const cpu = column.upper !== null ? safe((d) => (column.upper! - m) / (3 * d)) : null;
    const cpl = column.lower !== null ? safe((d) => (m - column.lower!) / (3 * d)) : null;
    let cpk: number | null = null;
    if (cpu !== null && cpl !== null) cpk = Math.min(cpu, cpl);
    else if (cpu !== null) cpk = cpu;
    else if (cpl !== null) cpk = cpl;
    if (cpk !== null && cpk < 0) cpk = 0;

    const stat: ColumnStat = {
      count: n,
      naCount,
      failureCount,
      failureRate: n === 0 ? 0 : (failureCount / n) * 100,
      ...mmToStat(values, vN),
      mean: m,
      stdDev: s,
      cpu,
      cpl,
      cpk,
    };
    return {
      column,
      values,
      stat,
      bins,
      domain: sharedDomain,
      dataDomain: sharedDataDomain,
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
  const { values, binValues, naCount, valueCount } = prepareValues(data, includeMask);

  const n = valueCount; // Data Count：有值行数（SerialNumber 等文本列也正常计数）
  const vN = values.length;
  const m = mean(values);
  const s = stdDev(values, m);
  const { bins, domain, dataDomain } = computeBins(binValues, column.upper, column.lower, binCount, rangeLo, rangeHi, displayLimits);

  let failureCount = 0;
  for (const v of values) {
    if (column.upper !== null && v > column.upper) failureCount += 1;
    else if (column.lower !== null && v < column.lower) failureCount += 1;
  }

  const safe = (fn: (d: number) => number): number | null => {
    if (s <= 0) return null;
    const v = fn(s);
    return Number.isFinite(v) ? v : null;
  };
  const cpu = column.upper !== null ? safe((d) => (column.upper! - m) / (3 * d)) : null;
  const cpl = column.lower !== null ? safe((d) => (m - column.lower!) / (3 * d)) : null;
  let cpk: number | null = null;
  if (cpu !== null && cpl !== null) cpk = Math.min(cpu, cpl);
  else if (cpu !== null) cpk = cpu;
  else if (cpl !== null) cpk = cpl;
  if (cpk !== null && cpk < 0) cpk = 0;

  const stat: ColumnStat = {
    count: n,
    naCount,
    failureCount,
    failureRate: n === 0 ? 0 : (failureCount / n) * 100,
    ...mmToStat(values, vN),
    mean: m,
    stdDev: s,
    cpu,
    cpl,
    cpk,
  };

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
  if (!Number.isFinite(v)) return 'N/A';
  return v.toFixed(4);
}

/**
 * 指数（Cpu/Cpl/Cpk）格式化，对齐 OPP：4 位小数（%.4f），
 * 无规格限或 σ=0 无法计算时显示 N/A。
 */
export function formatIndex(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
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

/**
 * 累积分布函数（CDF）数据：样本升序排序，每点累积占比（0~100%）。
 * 对齐 OPP generateCDFVectorWithCDF:AndXValues:（排序 + 累积计数）。
 */
export function computeCdf(values: number[]): Array<{ x: number; y: number }> {
  if (values.length === 0) return [];
  const sorted = values.toSorted((a, b) => a - b);
  const n = sorted.length;
  return sorted.map((v, i) => ({ x: v, y: ((i + 1) / n) * 100 }));
}

/** 人类可读的测试项简称（去除冗余前缀，用于列表展示）。 */
export function shortName(name: string): string {
  return name.replace(/^Power /, '').replace(/^DUTInfo /, '').replace(/^Process /, '');
}

/**
 * Pearson 相关系数 + 线性回归（对齐 OPP generatePearsonCorrelationCoefficient）：
 * X/Y 逐行配对，跳过任一侧 NA；返回 r（相关系数）、slope（斜率）、intercept（截距）与配对 n。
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
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of pairs) {
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  const meanX = sx / n;
  const meanY = sy / n;
  const ssxx = sxx - (sx * sx) / n;
  const ssyy = syy - (sy * sy) / n;
  const ssxy = sxy - (sx * sy) / n;
  let slope = 0;
  if (ssxx !== 0) slope = ssxy / ssxx;
  const intercept = meanY - slope * meanX;
  let r: number | null = null;
  if (ssxx !== 0 && ssyy !== 0) {
    const val = ssxy / Math.sqrt(ssxx * ssyy);
    r = Number.isFinite(val) ? val : null;
  }
  return { r, slope, intercept, n };
}

/** 相关散点数据：values/nonEmpty 按行对齐，includeMask 用于状态过滤。 */
export interface CorrelationPair {
  xName: string;
  yName: string;
  valuesX: Float64Array;
  valuesY: Float64Array;
  nonEmptyX: Uint8Array;
  nonEmptyY: Uint8Array;
  includeMask: Uint8Array | null;
  xUpper: number | null;
  xLower: number | null;
  yUpper: number | null;
  yLower: number | null;
}

/** 取出可用于回归/散点的 (x, y) 配对样本：跳过状态过滤、NA 与非数值。 */
export function correlationPoints(pair: CorrelationPair): { xs: number[]; ys: number[] } {
  const n = Math.min(pair.valuesX.length, pair.valuesY.length);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (pair.includeMask !== null && pair.includeMask[i] === 0) continue;
    if (pair.nonEmptyX[i] === 0 || pair.nonEmptyY[i] === 0) continue;
    const x = pair.valuesX[i];
    const y = pair.valuesY[i];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      xs.push(x);
      ys.push(y);
    }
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
 * 勾选“去除更新limits后不良数据”后只用过滤后的样本定域，避免远侧规格限
 * 把集中在窄区间内的柱子挤到坐标轴一端。
 */
export function mergeLimitsIntoDomain(
  settings: Pick<ChartSettings, 'showLimits' | 'excludeLimitFail'>,
): boolean {
  return settings.showLimits && !settings.excludeLimitFail;
}

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  showTitle: true,
  showStats: true,
  showLimits: true,
  showCounts: true,
  showPercentage: false,
  showOutlines: false,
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