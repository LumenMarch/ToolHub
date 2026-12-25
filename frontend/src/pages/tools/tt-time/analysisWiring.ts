import type { AnalysisContext, Bin, StationBoxGroup, Stats } from './lib';
import { buildAnalysisContextFromSummary } from './analysisContextFromSummary';

export type ProcessLike = {
  filteredRows: number;
  stats: Stats & { mean?: number };
  bins: Bin[];
  percentiles?: { p50: number; p90: number; p95: number; p99: number };
  tail?: { iqrThreshold: number; outlierCount: number; outlierPercent: number };
  stationBoxGroups?: StationBoxGroup[];
};

export function makeAnalysisContext(
  processData: ProcessLike | null,
  fileName: string,
  station: string,
  uploadId = '',
  excludeFail = true,
): AnalysisContext | null {
  if (!processData || processData.filteredRows === 0) return null;
  const groups = (processData.stationBoxGroups ?? []).filter(
    (g) => station === 'all' || g.stationId === station,
  );
  return buildAnalysisContextFromSummary({
    fileName,
    stationFilter: station,
    uploadId,
    excludeFail,
    totalRows: processData.filteredRows,
    stats: processData.stats,
    bins: processData.bins,
    percentiles: processData.percentiles ?? { p50: 0, p90: 0, p95: 0, p99: 0 },
    tail: processData.tail ?? {
      iqrThreshold: 0,
      outlierCount: 0,
      outlierPercent: 0,
    },
    stationCounts: groups.map((g) => ({
      id: g.stationId,
      count: g.count,
    })),
    stationStats: groups.map((g) => ({
      id: g.stationId,
      count: g.count,
      mean: g.mean ?? 0,
      min: g.min,
      q1: g.q1,
      median: g.median,
      q3: g.q3,
      max: g.max,
      p95: g.p95 ?? 0,
      p99: g.p99 ?? 0,
      longTailCount: g.longTailCount ?? 0,
      longTailPercent: g.longTailPercent ?? 0,
    })),
  });
}
