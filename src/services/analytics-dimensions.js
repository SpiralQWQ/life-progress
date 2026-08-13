// services/analytics-dimensions.js — 看板聚合·维度统计（轮5重构：从 analytics.js 拆出）
// 依赖：config + date-utils（最底层，无 analytics 依赖）；被 analytics.js 核心单向引用
const C = require('../config');
const { dateKey: toKey, blockHour } = require('./date-utils-shared');

function weekRange(dayKey) { const d = new Date(dayKey + 'T00:00:00'); if (isNaN(d.getTime())) return []; d.setDate(d.getDate() - 6); const days = []; for (let i = 0; i < C.WEEK_DAYS; i++) { const t = new Date(d); t.setDate(t.getDate() + i); days.push(toKey(t)); } return days; }

function monthRange(dayKey) { const d = new Date(dayKey + 'T00:00:00'); if (isNaN(d.getTime())) return []; const days = []; for (let i = 0; i < C.MONTH_DAYS; i++) { const t = new Date(d); t.setDate(t.getDate() + i - C.MONTH_DAYS + 1); days.push(toKey(t)); } return days; }

function categoryDistribution(summaries) {
  const map = {}; summaries.forEach(s => { const c = s.category || '未知'; map[c] = (map[c] || 0) + 1; });
  const total = summaries.length;
  return Object.entries(map).map(([name, count]) => ({ name, count, pct: Math.round(count / total * 100) })).sort((a, b) => b.count - a.count);
}

function softwareRank(summaries) {
  const map = {};
  summaries.forEach(s => (s.software || []).forEach(sw => { map[sw] = (map[sw] || 0) + 1; }));
  return Object.entries(map).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, C.TOP_N);
}

function projectRank(summaries) {
  const map = {};
  summaries.forEach(s => { if (s.project) map[s.project] = (map[s.project] || 0) + 1; });
  return Object.entries(map).map(([name, count]) => ({ name, minutes: count * C.BLOCK_MINUTES })).sort((a, b) => b.minutes - a.minutes).slice(0, C.TOP_N);
}

function hourlyDistribution(summaries) {
  const map = {};
  summaries.forEach(s => { const h = blockHour(s.block); if (h != null) { map[h] = (map[h] || 0) + 1; } });
  return Object.entries(map).map(([hour, count]) => ({ hour, count })).sort((a, b) => a.hour.localeCompare(b.hour));
}

module.exports = { weekRange, monthRange, categoryDistribution, softwareRank, projectRank, hourlyDistribution };
