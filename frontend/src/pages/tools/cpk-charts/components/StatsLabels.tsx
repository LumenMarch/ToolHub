// 图内左侧统计文本块 — 对齐 OPP generateHistogramLabels / theLabelArray + displayStats
// 与底部统计卡片、导出 SVG 共用 buildStatRows，保证字段、顺序、数值完全一致
import React from 'react';
import { buildStatRows, type ColumnStat } from '../lib/stats';
import { SPEC_COLOR } from '../lib/layout';

interface StatsLabelsProps {
  stat: ColumnStat;
  /** 追加在 Cpk 之后的行（例如 Upper/Lower 或累加模式规格限） */
  extraStats?: Array<{ label: string; value: string }>;
}

const EMPTY_EXTRA_STATS: Array<{ label: string; value: string }> = [];

const StatsLabels: React.FC<StatsLabelsProps> = ({ stat, extraStats = EMPTY_EXTRA_STATS }) => {
  const rows = buildStatRows(stat, extraStats);
  return (
    <>
      {rows.map((item, i) => {
        const y = 40 + i * 25;
        const fill = item.failure ? SPEC_COLOR : 'currentColor';
        return (
          <text
            key={item.label}
            x={14}
            y={y}
            fontSize={13}
            fontWeight={item.emphasize ? 700 : 500}
            fill={fill}
            className="tabular-nums"
          >
            {item.label}: {item.value}
          </text>
        );
      })}
    </>
  );
};

export default StatsLabels;
