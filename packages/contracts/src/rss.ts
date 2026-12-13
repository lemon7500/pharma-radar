// Use the same window explanation in the reader, the RSS channel and /llms.txt.
// Filtering uses the legacy source timestamp, not the displayed bibliography date.
const timing = "按发表时间筛选，缺少发表时间时按收录时间筛选。条目显示的书目日期可能更早。";
export const CATEGORY_RSS_SCOPE = `最近 7 天的精选，最多 50 条。${timing}没有符合条件的精选时，列表暂时为空。`;
export const ALL_RSS_SCOPE = `最近 7 天的公开动态，最多 50 条。${timing}`;
