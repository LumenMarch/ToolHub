// 机台 / Station ID 数字提取工具，供箱线图与测试时间分析共用。

/**
 * 将机台名称精准提取并格式化为只带数字的形式。
 * 适配场景：
 * 1. 纯数字："15", "01" -> "15", "1"
 * 2. 复合工站名称独立数字段：如 "FLDG_FQ3-4FT-01B_15_HILO1" -> "15"
 * 3. 常见机台前缀："ST01", "Station-48", "Slot_2" -> "1", "48", "2"
 * 4. 纯非数字机台名称：保留原样
 */
export const formatStationNumber = (stationId: string): string => {
  const trimmed = stationId.trim();
  if (!trimmed) return '';

  // 1. 本身即为纯数字
  if (/^\d+$/.test(trimmed)) {
    return String(parseInt(trimmed, 10));
  }

  // 2. 优先按下划线、斜杠、空格等分段，寻找完全由纯数字构成的独立分段
  // 例如 FLDG_FQ3-4FT-01B_15_HILO1 中有独立分段 "15"
  const segments = trimmed.split(/[_/\\|:,\s]+/);
  const pureNumSegments = segments.filter((s) => /^\d+$/.test(s));

  if (pureNumSegments.length === 1) {
    return String(parseInt(pureNumSegments[0], 10));
  }

  if (pureNumSegments.length > 1) {
    // 过滤掉明显的 4 位年份 (如 2024/2025/2026) 或超长时间戳
    const nonYear = pureNumSegments.filter(
      (s) => !(s.length === 4 && (s.startsWith('20') || s.startsWith('19'))),
    );
    if (nonYear.length > 0) {
      return String(parseInt(nonYear[nonYear.length - 1], 10));
    }
    return String(parseInt(pureNumSegments[0], 10));
  }

  // 3. 匹配常见机台前缀后紧随的数字，例如 ST01, ST-15, Station_2, Slot4
  const prefixMatch = trimmed.match(
    /(?:ST|Station|Unit|Pos|Slot|#|No|机台)[-_ ]*(\d+)/i,
  );
  if (prefixMatch && prefixMatch[1]) {
    return String(parseInt(prefixMatch[1], 10));
  }

  // 4. 匹配独立单词边界的数字，例如 "Station 15", "Line 2"
  const wordMatch = trimmed.match(/\b(\d+)\b/);
  if (wordMatch && wordMatch[1]) {
    return String(parseInt(wordMatch[1], 10));
  }

  // 5. 兜底提取字符串中出现的独立数字
  const allNumMatches = trimmed.match(/\d+/g);
  if (allNumMatches && allNumMatches.length > 0) {
    return String(parseInt(allNumMatches[allNumMatches.length - 1], 10));
  }

  // 6. 无任何数字时保留原样
  return trimmed;
};
