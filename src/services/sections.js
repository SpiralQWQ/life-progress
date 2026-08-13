// sections.js — 日志分段（bullets → sections）单一真源实现
//
// main.js _buildSections 与 export.js _groupSections 原先各自复制了一份
// “连续 bullet 聚类成 section” 的算法，语义容易漂移（曾出现主导项目/主导分类
// 是否重算、空描述 autoSummary 尾巴等差异）。统一收敛到本文件后，详情页日志
// 与导出兜底日志永远由同一份算法生成。
//
// 分段规则（与 config.SECTION_GAP_IDLE_MINUTES 配套）：
//   连续 bullet 间隔 > idleMinutes（空闲） 或 主导项目变化 或 主导分类变化 → 新段。
// 主导项目/主导分类 = 段内出现次数最多的非空值（_dominantValue 语义；每加入一条
// 后重算，全空时保留上一值）。

function dominantValue(items, accessor) {
  const counts = new Map();
  let best = null;
  let bestCount = 0;
  for (let i = 0; i < items.length; i++) {
    const v = accessor(items[i]);
    if (v === undefined || v === null || v === '') continue;
    const c = (counts.get(v) || 0) + 1;
    counts.set(v, c);
    if (c > bestCount) { bestCount = c; best = v; }
  }
  return best;
}

// 把连续 bullet 聚类成 section。
//   opts.idleMinutes   空闲阈值（分钟），默认 45。
//   opts.gapMinutesFn  (prev, b) => 相邻两条 bullet 间隔分钟数；调用方按各自 bullet
//                      时间字段度量（main.js 用 startMs/endMs，export.js 用 start/end）。
// 返回值与 main.js _buildSections 输出 shape 一致。
function buildSections(bullets, opts) {
  const o = opts || {};
  const idleMinutes = o.idleMinutes != null ? o.idleMinutes : 45;
  const gapMinutesFn = o.gapMinutesFn || function (prev, b) { return (b.startMs - prev.endMs) / 60000; };
  const sections = [];
  let cur = null;
  let projCounts = null, projBest = null, projBestCount = 0;
  let catCounts = null, catBest = null, catBestCount = 0;
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    let isNew = !cur;
    if (cur) {
      const prev = bullets[i - 1];
      if (gapMinutesFn(prev, b) > idleMinutes) isNew = true;
      else if (b.project !== cur.dominantProject) isNew = true;
      else if (b.category !== cur.dominantCategory) isNew = true;
    }
    if (isNew) {
      if (cur) sections.push(cur);
      cur = { id: 'sec-' + sections.length, bullets: [], dominantProject: b.project, dominantCategory: b.category };
      projCounts = new Map(); projBest = null; projBestCount = 0;
      catCounts = new Map(); catBest = null; catBestCount = 0;
    }
    cur.bullets.push(b);
    // 增量 dominant：每段每条 bullet 仅扫描一次（O(N)），不再每次 push 全段重算（O(N^2)）。
    // 语义与 dominantValue 完全一致：只统计非空值、并列取先到者（c > bestCount）、全空时保留上一值。
    if (b.project !== undefined && b.project !== null && b.project !== '') {
      const c = (projCounts.get(b.project) || 0) + 1;
      projCounts.set(b.project, c);
      if (c > projBestCount) { projBestCount = c; projBest = b.project; }
    }
    if (projBest != null) cur.dominantProject = projBest;
    if (b.category !== undefined && b.category !== null && b.category !== '') {
      const c = (catCounts.get(b.category) || 0) + 1;
      catCounts.set(b.category, c);
      if (c > catBestCount) { catBestCount = c; catBest = b.category; }
    }
    if (catBest != null) cur.dominantCategory = catBest;
  }
  if (cur) sections.push(cur);
  return sections.map((s, idx) => {
    const first = s.bullets[0], last = s.bullets[s.bullets.length - 1];
    const totalMinutes = s.bullets.reduce((a, x) => a + (x.totalMinutes || 0), 0);
    const screenshotCount = s.bullets.reduce((a, x) => a + (x.screenshotCount || 0), 0);
    const descs = s.bullets.map(x => String(x.description || '').split(/\r?\n/)[0].trim()).filter(Boolean);
    const oneLiner = descs.length ? (s.dominantProject + '·' + s.dominantCategory + '：' + descs.join('；')) : (s.dominantProject + '·' + s.dominantCategory);
    return {
      id: 'sec-' + idx,
      start: first.start,
      end: last.end,
      title: s.dominantProject + '·' + s.dominantCategory,
      autoSummary: oneLiner,
      totalMinutes,
      screenshotCount,
      dominantProject: s.dominantProject,
      userNotes: '',
      bullets: s.bullets.map(x => ({
        start: x.start, end: x.end, project: x.project, category: x.category,
        description: x.description, ocrText: x.ocrText || [], software: x.software || [],
        screenshotCount: x.screenshotCount, userNotes: x.userNotes || ''
      }))
    };
  });
}

module.exports = { buildSections, dominantValue };
