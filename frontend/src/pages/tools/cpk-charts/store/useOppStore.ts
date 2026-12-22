import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  clearColumnCache,
  parseOppDataset,
  uploadOppFile,
  type ParsedDataset,
} from '../lib/dataset';
import { DEFAULT_CHART_SETTINGS, type ChartSettings } from '../lib/stats';

/** 并集项：对齐 index.tsx 的 MergeItem */
export interface MergeItem {
  name: string;
  unit: string;
  hasA: boolean;
  hasB: boolean;
  /** 至少一份数据中该列有可解析数值（false = 纯文本/无数值列也展示） */
  hasData: boolean;
  /** 至少一份数据中该测试项带上下规格限（上/下限任一非 null） */
  hasLimits: boolean;
}

export type ItemScope = 'all' | 'both' | 'one';

type ChartType = 'histogram' | 'cdf' | 'timeseries' | 'correlation';

/** 累加模式的一组规格限；按 `uploadId:测试项` 分组存放，导出报告时也会读取。 */
export interface AccumulatedLimit {
  id: string;
  upper: number | null;
  lower: number | null;
}

export const accumulatedKey = (uploadId: string, name: string): string => `${uploadId}:${name}`;

let accumulatedLimitSeq = 0;

interface OppState {
  fileA: File | null;
  fileB: File | null;
  fileNameA: string;
  fileNameB: string;
  datasetA: ParsedDataset | null;
  datasetB: ParsedDataset | null;
  compareMode: boolean;
  loading: boolean;
  progress: number;
  /** 切换测试项后按列统计/分箱的重算进行中（大文件下这一步是同步阻塞的） */
  computing: boolean;
  error: string;
  selectedName: string;
  query: string;
  corrYName: string;
  chartType: ChartType;
  settings: ChartSettings;
  excludeFail: boolean;
  /** 去除上下限都为空的测试项 */
  excludeNoLimits: boolean;
  /** 左侧测试项来源筛选：全部 / A、B 两边都有 / 仅一边 */
  itemScope: ItemScope;
  /** 累加模式的规格限组合，键为 `accumulatedKey(uploadId, 测试项)` */
  accumulatedLimits: Record<string, AccumulatedLimit[]>;
}

interface OppActions {
  setFileA: (f: File | null) => void;
  setFileB: (f: File | null) => void;
  setFileNameA: (v: string) => void;
  setFileNameB: (v: string) => void;
  setDatasetA: (ds: ParsedDataset | null) => void;
  setDatasetB: (ds: ParsedDataset | null) => void;
  setCompareMode: (v: boolean) => void;
  setLoading: (v: boolean) => void;
  setProgress: (v: number) => void;
  setComputing: (v: boolean) => void;
  setError: (v: string) => void;
  setSelectedName: (v: string) => void;
  setQuery: (v: string) => void;
  setCorrYName: (v: string) => void;
  setChartType: (v: ChartType) => void;
  updateSetting: <K extends keyof ChartSettings>(key: K, value: ChartSettings[K]) => void;
  setSettings: (s: ChartSettings) => void;
  setExcludeFail: (v: boolean) => void;
  setExcludeNoLimits: (v: boolean) => void;
  setItemScope: (v: ItemScope) => void;
  setAccumulatedLimit: (key: string, limit: { upper: number | null; lower: number | null }) => void;
  removeAccumulatedLimit: (key: string, id: string) => void;
  clearAccumulatedLimits: (key: string) => void;
  /** 迁移自 index.tsx 的 handleFileA/B */
  loadFileA: (file: File) => Promise<void>;
  loadFileB: (file: File) => Promise<void>;
  clearFileA: () => void;
  clearFileB: () => void;
  reset: () => void;
}

export type OppStore = OppState & OppActions;

/**
 * 统一的测试项选择更新：选中值变化时清除手动 Upper/Lower Range，
 * 回落到新测试项的自动计算值。所有选择路径（列表点击、文件加载自动选中）共用。
 */
function applyItemSelection(
  state: OppState,
  name: string,
): Partial<OppState> {
  if (name === state.selectedName) return { selectedName: name };
  return {
    selectedName: name,
    // 手动 Range / Limit 是单个测试项的临时覆盖值，切换测试项后回落到新列的 CSV 自动值，
    // 否则上一个测试项填写的 Lower/Upper Limit 会“固定”覆盖后面所有测试项。
    settings: {
      ...state.settings,
      upperRange: null,
      lowerRange: null,
      upperLimit: null,
      lowerLimit: null,
    },
  };
}

/** 新数据文件替换后，旧的单测试项手动 Limit/Range 覆盖不再适用。 */
function clearManualLimits(settings: ChartSettings): ChartSettings {
  if (
    settings.upperRange === null &&
    settings.lowerRange === null &&
    settings.upperLimit === null &&
    settings.lowerLimit === null
  ) {
    return settings;
  }
  return {
    ...settings,
    upperRange: null,
    lowerRange: null,
    upperLimit: null,
    lowerLimit: null,
  };
}

/** 测试项切换序号：连点时只让最后一次生效，避免排队跑多次全量统计。 */
let selectionSeq = 0;

/** 让加载层先上屏再切测试项。双击 rAF 保证至少绘制过一帧；后台标签页不跑 rAF 时用定时器兜底。 */
function afterNextPaint(run: () => void): void {
  let done = false;
  const fire = () => {
    if (done) return;
    done = true;
    run();
  };
  requestAnimationFrame(() => {
    requestAnimationFrame(fire);
  });
  window.setTimeout(fire, 200);
}

let uploadAbortA: (() => void) | null = null;
let uploadAbortB: (() => void) | null = null;

function startUpload(
  file: File,
  onProgress: (percent: number) => void,
): { promise: Promise<string>; abort: () => void } {
  let abort = () => {};
  const promise = new Promise<string>((resolve, reject) => {
    abort = uploadOppFile(file, { onProgress, onSuccess: resolve, onError: reject });
  });
  return { promise, abort };
}

// WeakMap 键占位（无数据集时的稳定引用）
const EMPTY_DATASET: ParsedDataset = {
  uploadId: '',
  title: '',
  records: 0,
  columns: [],
  skippedColumns: [],
  allColumns: [],
  hasFailRecords: false,
  statusPass: null,
  headerRowIndex: -1,
  dataStartRow: 0,
  snColumn: null,
  startTimeColumn: null,
  endTimeColumn: null,
  lowerLimitRow: null,
  upperLimitRow: null,
  unitRow: null,
};

const initialState: OppState = {
  fileA: null,
  fileB: null,
  fileNameA: '',
  fileNameB: '',
  datasetA: null,
  datasetB: null,
  compareMode: false,
  loading: false,
  progress: 0,
  computing: false,
  error: '',
  selectedName: '',
  query: '',
  corrYName: '',
  chartType: 'histogram',
  settings: { ...DEFAULT_CHART_SETTINGS },
  excludeFail: true,
  excludeNoLimits: false,
  itemScope: 'all',
  accumulatedLimits: {},
};

export const useOppStore = create<OppStore>()(
  persist(
    (set, get) => ({
      ...initialState,
      setFileA: (f) => set({ fileA: f }),
      setFileB: (f) => set({ fileB: f }),
      setFileNameA: (v) => set({ fileNameA: v }),
      setFileNameB: (v) => set({ fileNameB: v }),
      setDatasetA: (ds) => {
        set((s) => ({ datasetA: ds, settings: clearManualLimits(s.settings) }));
        const state = get();
        if (ds && ds.columns.length > 0) {
          const exists = ds.columns.some((c) => c.name === state.selectedName);
          if (!state.selectedName || !exists) {
            // 若 B 也存在则以并集首项为准，单纯 A 则取 A 首项
            const first = ds.columns[0].name;
            set(applyItemSelection(state, first));
          }
        }
      },
      setDatasetB: (ds) =>
        set((s) => ({
          datasetB: ds,
          ...(ds ? {} : { compareMode: false }),
          settings: clearManualLimits(s.settings),
        })),
      setCompareMode: (v) => set({ compareMode: v && Boolean(get().datasetB) }),
      setLoading: (v) => set({ loading: v }),
      setProgress: (v) => set({ progress: v }),
      setComputing: (v) => set({ computing: v }),
      setError: (v) => set({ error: v }),
      setSelectedName: (v) => {
        if (v === get().selectedName) return;
        const seq = ++selectionSeq;
        // 大文件下按列统计/分箱是同步计算：先显示加载层，下一帧再切测试项，避免点下去像卡死
        set({ computing: true });
        afterNextPaint(() => {
          if (seq !== selectionSeq) return;
          set((s) => applyItemSelection(s, v));
        });
      },
      setQuery: (v) => set({ query: v }),
      setCorrYName: (v) => set({ corrYName: v }),
      setChartType: (v) => set({ chartType: v }),
      updateSetting: (key, value) => set((s) => ({ settings: { ...s.settings, [key]: value } })),
      setSettings: (s) => set({ settings: s }),
      setExcludeFail: (v) => set({ excludeFail: v }),
      setExcludeNoLimits: (v) => set({ excludeNoLimits: v }),
      setItemScope: (v) => set({ itemScope: v }),
      setAccumulatedLimit: (key, limit) =>
        set((s) => {
          const current = s.accumulatedLimits[key] ?? [];
          const existing = current[0];
          // 累加模式只保留一张对比图：已有图时更新规格，不再追加新图。
          if (existing && existing.upper === limit.upper && existing.lower === limit.lower) {
            return s;
          }
          return {
            accumulatedLimits: {
              ...s.accumulatedLimits,
              [key]: [
                {
                  ...limit,
                  id: existing?.id ?? `${Date.now().toString(36)}-${(accumulatedLimitSeq += 1).toString(36)}`,
                },
              ],
            },
          };
        }),
      removeAccumulatedLimit: (key, id) =>
        set((s) => {
          const current = s.accumulatedLimits[key];
          if (!current) return s;
          return {
            accumulatedLimits: { ...s.accumulatedLimits, [key]: current.filter((e) => e.id !== id) },
          };
        }),
      clearAccumulatedLimits: (key) =>
        set((s) => {
          if (!s.accumulatedLimits[key]) return s;
          const next = { ...s.accumulatedLimits };
          delete next[key];
          return { accumulatedLimits: next };
        }),
      loadFileA: async (file: File) => {
        uploadAbortA?.();
        set({ error: '', fileA: file, loading: true, progress: 0, fileNameA: file.name });
        const upload = startUpload(file, (percent) => set({ progress: percent / 100 }));
        uploadAbortA = upload.abort;
        try {
          const uploadId = await upload.promise;
          const ds = await parseOppDataset(uploadId, file.name);
          clearColumnCache(uploadId);
          set((s) => ({ datasetA: ds, progress: 1, settings: clearManualLimits(s.settings) }));
          // 自动选中首项（若当前未选中或不存在）
          const state = get();
          const exists = ds.columns.some((c) => c.name === state.selectedName);
          if (!state.selectedName || !exists) set(applyItemSelection(state, ds.columns[0]?.name ?? ''));
        } catch (e) {
          set({ error: e instanceof Error ? e.message : 'CSV 解析失败' });
        } finally {
          if (uploadAbortA === upload.abort) uploadAbortA = null;
          set({ loading: false });
        }
      },
      loadFileB: async (file: File) => {
        uploadAbortB?.();
        set({ error: '', fileB: file, loading: true, progress: 0, fileNameB: file.name });
        const upload = startUpload(file, (percent) => set({ progress: percent / 100 }));
        uploadAbortB = upload.abort;
        try {
          const uploadId = await upload.promise;
          const ds = await parseOppDataset(uploadId, file.name);
          clearColumnCache(uploadId);
          set((s) => ({ datasetB: ds, progress: 1, settings: clearManualLimits(s.settings) }));
          // 与 loadFileA 相同的兜底选择：仅加载 B（或 A 已清空）时自动选中首项
          const state = get();
          const exists = ds.columns.some((c) => c.name === state.selectedName);
          if (!state.selectedName || !exists) set(applyItemSelection(state, ds.columns[0]?.name ?? ''));
        } catch (e) {
          set({ error: e instanceof Error ? e.message : 'CSV 解析失败' });
        } finally {
          if (uploadAbortB === upload.abort) uploadAbortB = null;
          set({ loading: false });
        }
      },
      clearFileA: () => {
        uploadAbortA?.();
        uploadAbortA = null;
        const current = get().datasetA;
        if (current?.uploadId) {
          clearColumnCache(current.uploadId);
          set((s) => ({
            accumulatedLimits: Object.fromEntries(
              Object.entries(s.accumulatedLimits).filter(([k]) => !k.startsWith(`${current.uploadId}:`)),
            ),
          }));
        }
        set({ fileA: null, datasetA: null, fileNameA: '', progress: 0, compareMode: false });
      },
      clearFileB: () => {
        uploadAbortB?.();
        uploadAbortB = null;
        const current = get().datasetB;
        if (current?.uploadId) {
          clearColumnCache(current.uploadId);
          set((s) => ({
            accumulatedLimits: Object.fromEntries(
              Object.entries(s.accumulatedLimits).filter(([k]) => !k.startsWith(`${current.uploadId}:`)),
            ),
          }));
        }
        set({ fileB: null, datasetB: null, fileNameB: '', progress: 0, compareMode: false });
      },
      reset: () => {
        uploadAbortA?.();
        uploadAbortB?.();
        uploadAbortA = null;
        uploadAbortB = null;
        const { datasetA, datasetB } = get();
        if (datasetA?.uploadId) clearColumnCache(datasetA.uploadId);
        if (datasetB?.uploadId) clearColumnCache(datasetB.uploadId);
        set({ ...initialState, settings: { ...DEFAULT_CHART_SETTINGS }, accumulatedLimits: {} });
      },
    }),
    {
      name: 'opp:store',
      partialize: (state) => ({
        settings: state.settings,
        chartType: state.chartType,
        query: state.query,
        selectedName: state.selectedName,
        corrYName: state.corrYName,
        excludeFail: state.excludeFail,
        excludeNoLimits: state.excludeNoLimits,
        itemScope: state.itemScope,
      }),
      // 数据集不持久化，刷新后不存在可对比的两个文件；旧缓存里的 compareMode=true 必须清掉，
      // 否则单文件上传后既不显示对比切换按钮，也会把累加模式隐藏。
      merge: (persisted, current) => ({
        ...current,
        ...(persisted as Partial<OppState>),
        compareMode: false,
      }),
    },
  ),
);

// ---------- Derived selectors (pure functions) ----------
// 记忆化缓存：zustand v5 的 selector 传入 useSyncExternalStore，返回值必须引用稳定，
// 否则 (s) => getMerged(s) 每次构建新数组会触发无限重渲染。
// 键 = (datasetA, datasetB, query)，值复用直到输入引用/查询变化。
const mergedCache = new WeakMap<ParsedDataset, MergeItem[]>();
const mergedCacheSub = new WeakMap<ParsedDataset, WeakMap<ParsedDataset, MergeItem[]>>();
const filteredCacheSub = new WeakMap<ParsedDataset, WeakMap<ParsedDataset, Map<string, MergeItem[]>>>();

export function getMerged(state: OppState): MergeItem[] {
  // 双数据集都要参与键；无数据集时用 placeholder 保证 WeakMap 键存在
  const keyA = state.datasetA ?? (EMPTY_DATASET as ParsedDataset);
  const keyB = state.datasetB ?? (EMPTY_DATASET as ParsedDataset);
  // 两数据集组合 → 用 A 的缓存再细分 B（简化：仅当 datasetB 存在时按 A+B 组合缓存）
  if (!state.datasetB) {
    const hit = mergedCache.get(keyA);
    if (hit) return hit;
    const out = buildMerged(state);
    mergedCache.set(keyA, out);
    return out;
  }
  // B 也存在：以 (A,B) 为组合键暂存于 A 的 WeakMap 中
  let sub = mergedCacheSub.get(keyA);
  if (!sub) {
    sub = new WeakMap<ParsedDataset, MergeItem[]>();
    mergedCacheSub.set(keyA, sub);
  }
  const hit = sub.get(keyB);
  if (hit) return hit;
  const out = buildMerged(state);
  sub.set(keyB, out);
  return out;
}

function buildMerged(state: OppState): MergeItem[] {
  const map = new Map<string, MergeItem>();
  const unitOf = new Map<string, string>();
  const limitsOfA = new Map<string, boolean>();
  const limitsOfB = new Map<string, boolean>();
  // 先建立 列名 → unit / 规格限索引
  state.datasetA?.columns.forEach((c) => {
    unitOf.set(c.name, c.unit);
    limitsOfA.set(c.name, c.upper !== null || c.lower !== null);
  });
  state.datasetB?.columns.forEach((c) => {
    if (!unitOf.has(c.name)) unitOf.set(c.name, c.unit);
    limitsOfB.set(c.name, c.upper !== null || c.lower !== null);
  });
  const ensure = (n: string) => {
    let e = map.get(n);
    if (!e) {
      e = { name: n, unit: unitOf.get(n) || '', hasA: false, hasB: false, hasData: false, hasLimits: false };
    }
    return e;
  };
  // A 的完整表头顺序
  const aAll = state.datasetA?.allColumns ?? [];
  const aCols = new Set(state.datasetA?.columns.map((c) => c.name) ?? []);
  const bCols = new Set(state.datasetB?.columns.map((c) => c.name) ?? []);
  for (const n of aAll) {
    const e = ensure(n);
    e.hasA = true;
    e.hasData = aCols.has(n);
    e.hasLimits = limitsOfA.get(n) === true;
    map.set(n, e);
  }
  // B 的列（含 B 独有的新列）依 B 表头顺序追加
  const bAll = state.datasetB?.allColumns ?? [];
  for (const n of bAll) {
    const e = ensure(n);
    e.hasB = true;
    e.hasData = e.hasData || bCols.has(n);
    e.hasLimits = e.hasLimits || limitsOfB.get(n) === true;
    if (!aAll.includes(n)) map.set(n, e);
    else {
      // A 中已有（含文本列）：仅补 hasB，但需保持 A 顺序中的位置
      map.set(n, e);
    }
  }
  return Array.from(map.values());
}

function cachedFilteredItems(
  state: OppState,
  scope: ItemScope | 'base',
): MergeItem[] {
  const merged = getMerged(state);
  const q = state.query.trim();
  const keyA = state.datasetA ?? (EMPTY_DATASET as ParsedDataset);
  const keyB = state.datasetB ?? (EMPTY_DATASET as ParsedDataset);
  let sub = filteredCacheSub.get(keyA);
  if (!sub) {
    sub = new WeakMap<ParsedDataset, Map<string, MergeItem[]>>();
    filteredCacheSub.set(keyA, sub);
  }
  let byQ = sub.get(keyB);
  if (!byQ) {
    byQ = new Map<string, MergeItem[]>();
    sub.set(keyB, byQ);
  }
  const cacheKey = `${state.excludeFail ? '1' : '0'}|${state.excludeNoLimits ? '1' : '0'}|${scope}|${q}`;
  const hit = byQ.get(cacheKey);
  if (hit) return hit;
  let out: MergeItem[];
  if (scope === 'base') {
    out = merged;
    if (state.excludeFail) {
      // 去除不良时同时隐藏表头带 ERROR 的异常列；NO DATA 项不受影响
      out = out.filter((m) => !/ERROR/i.test(m.name));
    }
    if (state.excludeNoLimits) {
      out = out.filter((m) => m.hasLimits);
    }
    if (q) {
      // 使用 grep 兼容层：非法正则回落为 includes
      try {
        const sanitized = q.replace(/^\s*\(\?i\)\s*/, '');
        const re = new RegExp(sanitized, 'i');
        out = out.filter((m) => re.test(m.name));
      } catch {
        const low = q.toLowerCase();
        out = out.filter((m) => m.name.toLowerCase().includes(low));
      }
    }
  } else {
    const base = cachedFilteredItems(state, 'base');
    out = base;
    if (scope === 'both') out = base.filter((m) => m.hasA && m.hasB);
    else if (scope === 'one') out = base.filter((m) => m.hasA !== m.hasB);
  }
  // 只保留最近一次查询结果：逐字输入时避免缓存随中间状态无限增长
  if (byQ.size > 0 && !byQ.has(cacheKey)) byQ.clear();
  byQ.set(cacheKey, out);
  return out;
}

/** 左侧来源筛选（两边/仅一边）的计数基准：已应用搜索、去除FAIL数据、无Limits过滤，未应用来源筛选。 */
export function getFilteredBase(state: OppState): MergeItem[] {
  return cachedFilteredItems(state, 'base');
}

export function getFiltered(state: OppState): MergeItem[] {
  return cachedFilteredItems(state, state.itemScope);
}

export default useOppStore;
