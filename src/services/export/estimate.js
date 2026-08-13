// services/export/estimate.js — 导出内容估算（轮6 遗留：导出预览）
// 给定日期/范围，扫描数据目录统计文件清单 + 总大小 + 类型分布。
// 供 export-day/export-range 前置预览（不触发实际导出，只读扫描）。
const fs = require('fs');
const path = require('path');
const C = require('../../config');

const LIST_MAX = 200; // 文件清单截断上限（防 IPC 过大）
const TYPE_KEY = { screenshot: 'screenshots', summary: 'summaries', diary: 'diaries', logDetail: 'logDetails', manualNote: 'manualNotes' };

function _dayKeysBetween(from, to) {
  const keys = [];
  const d = new Date(from + 'T00:00:00');
  const end = new Date(to + 'T00:00:00');
  while (d <= end) {
    keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    d.setDate(d.getDate() + 1);
  }
  return keys;
}

// 逐日扫描某类型 json 目录（summaries/diaries/log-details/manual-notes 同名 <dayKey>.json）
async function _scanJsonDir(dir, dayKeys, type) {
  const files = [];
  for (const dk of dayKeys) {
    const p = path.join(dir, dk + '.json');
    try {
      const st = fs.statSync(p);
      if (st.isFile()) files.push({ name: dk + '.json', size: st.size, type });
    } catch { /* 该日无此类型文件 */ }
  }
  return files;
}

// 逐日扫描截图目录（screenshots/YYYY-MM/YYYY-MM-DD/*.png）
async function _scanScreenshots(dayKeys) {
  const files = [];
  for (const dk of dayKeys) {
    const month = dk.substring(0, 7);
    const dir = path.join(C.ROOT, month, dk);
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!/\.png$/i.test(f)) continue;
      try {
        const st = fs.statSync(path.join(dir, f));
        files.push({ name: month + '/' + dk + '/' + f, size: st.size, type: 'screenshot' });
      } catch { /* 文件可能被清理 */ }
    }
  }
  return files;
}

// 估算导出内容：{ dayKey } 或 { from, to }（YYYY-MM-DD）
// 返回 { count, totalSize, breakdown, files(截断), truncated }
async function estimateExport({ dayKey, from, to }) {
  let dayKeys;
  if (dayKey) dayKeys = [dayKey];
  else if (from && to) dayKeys = _dayKeysBetween(from, to);
  else dayKeys = [];
  const manualDir = path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes');
  const all = [
    ...(await _scanScreenshots(dayKeys)),
    ...(await _scanJsonDir(C.SUMM_DIR, dayKeys, 'summary')),
    ...(await _scanJsonDir(C.DIARY_DIR, dayKeys, 'diary')),
    ...(await _scanJsonDir(C.LOG_DETAIL_DIR, dayKeys, 'logDetail')),
    ...(await _scanJsonDir(manualDir, dayKeys, 'manualNote'))
  ];
  let totalSize = 0;
  const breakdown = { screenshots: 0, summaries: 0, diaries: 0, logDetails: 0, manualNotes: 0 };
  for (const f of all) { totalSize += f.size; breakdown[TYPE_KEY[f.type]]++; }
  return {
    ok: true,
    count: all.length,
    totalSize,
    breakdown,
    files: all.slice(0, LIST_MAX),
    truncated: all.length > LIST_MAX
  };
}

module.exports = { estimateExport, _dayKeysBetween };
