// handlers/importer.js — 外部导入 (P1) IPC handlers
// 高风险专项拆分：从 main.js _importerHandlers 拆出（ctx 注入 win/_isSanctionedImportLogPath/_summarizeImportedDay/loadAllSummaries）
const path = require('path');
const fs = require('fs');
const { dialog } = require('electron');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const E = require('../engine');
const IMPORTER = require('../services').importer;
const EXPORT = require('../services').export;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验


module.exports = function createHandlers(ctx) {
  const { win, _isSanctionedImportLogPath, _summarizeImportedDay, loadAllSummaries, _scheduleAutoOrganize } = ctx;
  return {

  async 'import-logs'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    // [security] 仅接受原生对话框或主进程受信路径；渲染层任意路径一律拒绝。
    let filePath = data && data.filePath ? String(data.filePath) : '';
    if (filePath && !_isSanctionedImportLogPath(filePath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!filePath) {
      const dResult = await dialog.showOpenDialog(w, {
        properties: ['openFile'],
        filters: [{ name: '日志/数据文件', extensions: ['json', 'md', 'markdown', 'csv', 'tsv', 'txt', 'log'] }],
        title: '选择要导入的日志/数据文件'
      });
      if (dResult.canceled || !dResult.filePaths.length) return { ok: false, reason: 'canceled' };
      filePath = dResult.filePaths[0];
    }
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, reason: 'file_not_found' };
    try {
      const res = await IMPORTER.importLogsFromFile(filePath);
      if (res && res.ok && Array.isArray(res.days)) {
        for (let i = 0; i < res.days.length; i++) {
          const d = res.days[i];
          if (d && d.dayKey) _scheduleAutoOrganize(d.dayKey, true);
        }
      }
      return res;
    } catch (e) { console.error('[import-logs]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'import-screenshots'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    // [security] 渲染层传入的路径必须全部受信，否则回退到原生多选对话框。
    let paths = data && Array.isArray(data.filePaths) ? data.filePaths.map(String) : [];
    if (paths.length && !paths.every(_isSanctionedImportLogPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!paths.length) {
      const dResult = await dialog.showOpenDialog(w, {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }],
        title: '选择要导入的截图（可多选）'
      });
      if (dResult.canceled || !dResult.filePaths.length) return { ok: false, reason: 'canceled' };
      paths = dResult.filePaths;
    }
    try {
      const res = await IMPORTER.importScreenshots(paths);
      if (res && res.ok && Array.isArray(res.days) && res.days.length) {
        for (let i = 0; i < res.days.length; i++) {
          const dk = res.days[i];
          try { await _summarizeImportedDay(dk); } catch (e) { console.warn('[import-screenshots] day failed for', dk, _safeErrMsg(e)); }
          _scheduleAutoOrganize(dk, true);
        }
        try { await loadAllSummaries(); } catch (e) { console.warn('[import-screenshots] loadAllSummaries failed:', _safeErrMsg(e)); }
      }
      return res;
    } catch (e) { console.error('[import-screenshots]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'list-import-formats'() {
    try { return { formats: IMPORTER.listImportFormats() }; }
    catch (e) { console.error('[list-import-formats]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'imported-list'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { entries: await IMPORTER.readImportedEntries(dk) };
    } catch (e) { console.error('[imported-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'imported-dates'() {
    try { return { dates: await IMPORTER.listImportedDates() }; }
    catch (e) { console.error('[imported-dates]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-json-day'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { result: await EXPORT.exportJsonDay(dk) };
    } catch (e) { console.error('[export-json-day]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-json-range'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await EXPORT.exportJsonRange(from, to) };
    } catch (e) { console.error('[export-json-range]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },

  };
};
