// services/export/csv.js — export-date-data 的 CSV 分支（P3 下沉：从 handlers/data-mgmt.js 迁入）
// 逻辑零改动；electron/ctx 依赖（进度/中止/records 数据源）经 opts 参数注入。
const path = require('path');
const fsp = require('fs').promises;
const C = require('../../config');
const DIRENC = require('../dir-encrypt');
const { _sanitizeError } = require('../helpers');

const EXPORT_STEP_TYPES = 3; // summaries + diaries + records

// 防 Excel 公式注入：= + - @ 前缀单引号 + 双引号包裹
function csvSafe(v) {
  if (v == null) return '';
  v = String(v);
  if (/^[=+\-@%\t]/.test(v)) v = "'" + v;
  return '"' + v.replace(/"/g, '""') + '"';
}

// 生成 CSV 并落盘。返回 { ok, path, size } 或 { ok:false, reason }。
// opts: { dates, exportBaseDir, prefix, onProgress(cur,total), isAborted(), fetchAllDateRecords(dk) }
async function exportDatesToCsv(opts) {
  const dates = Array.isArray(opts.dates) ? opts.dates : [];
  const exportBaseDir = opts.exportBaseDir;
  const prefix = opts.prefix || '生命进度';
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
  const isAborted = typeof opts.isAborted === 'function' ? opts.isAborted : function () { return false; };
  const fetchAllDateRecords = typeof opts.fetchAllDateRecords === 'function' ? opts.fetchAllDateRecords : async function () { return []; };

  const csvRows = [];
  // Header
  csvRows.push('时间区块,项目,分类,活动描述,使用软件,截图数');
  let _csvStep = 0;
  const _csvTotalSteps = dates.length * EXPORT_STEP_TYPES;

  // summaries rows
  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _csvStep++;
    onProgress(_csvStep, _csvTotalSteps);
    const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
    let sContent;
    try { sContent = await fsp.readFile(sSrc, 'utf-8'); } catch (e) { console.warn('[csv] summary read failed:', _sanitizeError(e)); continue; }
    let records;
    try { records = JSON.parse(sContent); } catch (e) { console.warn('[csv] summary parse failed:', _sanitizeError(e)); continue; }
    if (!Array.isArray(records) || !records.length) continue;
    for (const r of records) {
      csvRows.push([
        csvSafe(r.timeRange || r.block || ''),
        csvSafe(r.project || ''),
        csvSafe(r.category || ''),
        csvSafe(r.description || ''),
        csvSafe(Array.isArray(r.software) ? r.software.join(', ') : (r.software || '')),
        csvSafe(r.recordCount ?? '')
      ].join(','));
    }
  }

  // [+fix#6] Add diary rows to CSV (each date = one row with diary content)
  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _csvStep++;
    onProgress(_csvStep, _csvTotalSteps);
    // diary 走 DIRENC.readJson：dirEnc 启用时文件是密文字节，fsp.readFile+JSON.parse 会失败并
    // continue 掉整个日记行（CSV 静默丢数据）。locked/缺失时 value 为 null → 跳过该行。
    const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
    let diaryData2 = null;
    try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) diaryData2 = _dr.value; } catch (e) { console.warn('[csv] diary read failed:', _sanitizeError(e)); }
    if (diaryData2 === null) continue;
    // [data-export] Auto-generated diaries never write .content — gate on the real
    // fields (summary/top3/highlights/todos/suggestions/tips) so they aren't skipped.
    const _hasDiary = diaryData2 && (diaryData2.summary || diaryData2.top3 || diaryData2.highlights || diaryData2.todos || diaryData2.suggestions || diaryData2.tips);
    if (_hasDiary) {
      const _dFrag = (v) => Array.isArray(v) ? v.join('; ') : String(v || '');
      const diaryText2 = [diaryData2.summary, diaryData2.top3, diaryData2.highlights, diaryData2.todos, diaryData2.suggestions, diaryData2.tips]
        .filter(v => v !== undefined && v !== null && v !== '')
        .map(_dFrag).filter(Boolean).join(' ');
      csvRows.push([csvSafe(dk), csvSafe('日记'), csvSafe(diaryText2.replace(/[\r\n]+/g, ' ').substring(0, 32000)), '', '', ''].join(','));
    }
  }

  // [+fix#11] Add records rows to CSV (each screenshot record as one row)
  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _csvStep++;
    onProgress(_csvStep, _csvTotalSteps);
    try {
      const recRecords = await fetchAllDateRecords(dk);
      if (recRecords.length > 0) {
        for (const rec of recRecords) {
          csvRows.push([
            csvSafe(dk), csvSafe(rec.time || ''), csvSafe(rec.image || ''),
            csvSafe((rec.activity || rec.text || '').substring(0, 1000)),
            csvSafe(rec.software || rec.app || ''), csvSafe(rec.category || '')
          ].join(','));
        }
      }
    } catch (e) { console.warn('[csv] records rows failed:', _sanitizeError(e)); }
  }

  if (csvRows.length <= 1) return { ok: false, reason: 'no_summaries' };
  const csvPath = path.join(exportBaseDir, `${prefix}_数据_${new Date().toISOString().substring(0, 10)}.csv`);
  await fsp.writeFile(csvPath, '﻿' + csvRows.join('\r\n'), 'utf-8');
  const stat = await fsp.stat(csvPath);
  return { ok: true, path: csvPath, size: stat.size };
}

module.exports = { exportDatesToCsv };
