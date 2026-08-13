// services/export/xlsx.js — export-date-data 的 XLSX 分支（P3 下沉：从 handlers/data-mgmt.js 迁入）
// 逻辑零改动；electron 依赖（进度/中止/文件名前缀/records 数据源）经 opts 参数注入，services 不依赖 Electron UI。
// 契约：services/export/ 域内私有，目录契约 ≤3 层上限内。
const path = require('path');
const fsp = require('fs').promises;
const C = require('../../config');
const XLSX = require('../../../vendor/xlsx');
const DIRENC = require('../dir-encrypt');
const { _sanitizeError } = require('../helpers');

// 每种导出格式的步骤类型数（summaries + diaries + records）—— 镜像 main.js EXPORT_STEP_TYPES=3
const EXPORT_STEP_TYPES = 3;

// [+fix] 防 Excel 公式/DDE 注入（镜像 CSV 分支的 safe() 前缀逻辑）
function xlsxSafe(v) {
  v = (v == null ? '' : String(v));
  return /^[=+\-@%\t]/.test(v) ? "'" + v : v;
}

// 生成 Excel 工作簿并落盘。返回 { ok, path, size } 或 { ok:false, reason }。
// opts: { dates, exportBaseDir, prefix, onProgress(current,total), isAborted(), fetchAllDateRecords(dk) }
async function exportDatesToXlsx(opts) {
  const dates = Array.isArray(opts.dates) ? opts.dates : [];
  const exportBaseDir = opts.exportBaseDir;
  const prefix = opts.prefix || '生命进度';
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
  const isAborted = typeof opts.isAborted === 'function' ? opts.isAborted : function () { return false; };
  const fetchAllDateRecords = typeof opts.fetchAllDateRecords === 'function' ? opts.fetchAllDateRecords : async function () { return []; };

  const wb = XLSX.utils.book_new();
  const _xlsxTotalSteps = dates.length * EXPORT_STEP_TYPES; // summaries + diaries + records
  let _xlsxStep = 0;

  // ── summaries 表 ──
  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _xlsxStep++;
    onProgress(_xlsxStep, _xlsxTotalSteps);
    const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
    let sContent;
    try { sContent = await fsp.readFile(sSrc, 'utf-8'); } catch (e) { console.warn('[xlsx] summary read failed:', _sanitizeError(e)); continue; }
    let records;
    try { records = JSON.parse(sContent); } catch (e) { console.warn('[xlsx] summary parse failed:', _sanitizeError(e)); continue; }
    if (!Array.isArray(records) || !records.length) continue;
    const rows = records.map(r => ({
      '时间区块': xlsxSafe(r.timeRange || r.block || ''),
      '项目': xlsxSafe(r.project || ''),
      '分类': xlsxSafe(r.category || ''),
      '活动描述': xlsxSafe(r.description || ''),
      '使用软件': xlsxSafe(Array.isArray(r.software) ? r.software.join(', ') : (r.software || '')),
      '截图数': r.recordCount ?? ''
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    // Auto-fit column widths
    const colWidths = Object.keys(rows[0]).map(k => ({ wch: Math.max(k.length * 2, ...rows.map(r => String(r[k] || '').length)) }));
    ws['!cols'] = colWidths;
    XLSX.utils.book_append_sheet(wb, ws, dk);
  }

  // ── 日记 表 ──
  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _xlsxStep++;
    onProgress(_xlsxStep, _xlsxTotalSteps);
    // diary 走 DIRENC.readJson：dirEnc 启用时文件是密文字节，fsp.readFile+JSON.parse 失败会被
    // continue 掉整个日记 sheet（XLSX 静默丢数据，与 CSV 分支同类）。locked/缺失 → value null → 跳过该日。
    const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
    let diaryData = null;
    try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) diaryData = _dr.value; } catch (e) { console.warn('[xlsx] diary read failed:', _sanitizeError(e)); }
    if (!diaryData || typeof diaryData !== 'object') continue;
    const diaryRows = [];
    // [data-export] Auto-generated diaries (services/summary.js generateDiary) carry
    // {summary, top3, highlights, todos, suggestions, tips} — never content/mood/
    // productivity. Export the real fields so auto-generated diaries populate the sheet.
    if (diaryData.summary) diaryRows.push({ 'AI分析': xlsxSafe(diaryData.summary.substring(0, 32767)) });
    if (diaryData.top3 && Array.isArray(diaryData.top3)) diaryRows.push({ '最重要的事': xlsxSafe(diaryData.top3.join('; ')) });
    if (diaryData.highlights && Array.isArray(diaryData.highlights)) diaryRows.push({ '高光时刻': xlsxSafe(diaryData.highlights.join('; ')) });
    if (diaryData.todos && Array.isArray(diaryData.todos)) diaryRows.push({ '待办事项': xlsxSafe(diaryData.todos.join('; ')) });
    if (diaryData.suggestions && Array.isArray(diaryData.suggestions)) diaryRows.push({ '优化建议': xlsxSafe(diaryData.suggestions.join('; ')) });
    if (diaryData.tips) diaryRows.push({ '温馨提示': xlsxSafe((typeof diaryData.tips === 'string' ? diaryData.tips : (Array.isArray(diaryData.tips) ? diaryData.tips.join('; ') : String(diaryData.tips))).substring(0, 32767)) });
    if (diaryRows.length > 0) {
      const dws = XLSX.utils.json_to_sheet(diaryRows);
      XLSX.utils.book_append_sheet(wb, dws, dk + '_日记');
    }
  }

  // ── 记录 表（原始逐图分析记录）──
  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _xlsxStep++;
    onProgress(_xlsxStep, _xlsxTotalSteps);
    try {
      const recRecords = await fetchAllDateRecords(dk);
      if (recRecords.length > 0) {
        const recRows = recRecords.map(r => ({
          '时间': xlsxSafe(r.time || ''),
          '图片': xlsxSafe(r.image || ''),
          '活动': xlsxSafe((r.activity || r.text || '').substring(0, 32767)),
          '应用': xlsxSafe(r.software || r.app || ''),
          '分类': xlsxSafe(r.category || '')
        }));
        const rws = XLSX.utils.json_to_sheet(recRows);
        XLSX.utils.book_append_sheet(wb, rws, dk + '_记录');
      }
    } catch (e) { console.warn('[xlsx] records sheet failed:', _sanitizeError(e)); }
  }

  if (!wb.SheetNames.length) return { ok: false, reason: 'no_summaries' };
  const xlsxPath = path.join(exportBaseDir, `${prefix}_数据_${new Date().toISOString().substring(0, 10)}.xlsx`);
  XLSX.writeFile(wb, xlsxPath);
  const stat = await fsp.stat(xlsxPath);
  return { ok: true, path: xlsxPath, size: stat.size };
}

module.exports = { exportDatesToXlsx };
