// handlers/data-mgmt.js — 数据管理 (P0) IPC handlers
// 高风险专项拆分：从 main.js _dataMgmtHandlers（2372 行）拆出（工厂 + ctx 注入）
// 逻辑收敛在 services/（engine/config/dirEncrypt/importer）+ vendor/xlsx（模块内 require）；
// 共享缓存状态（_dateCache/_exportControllers/constants）与 main.js 函数经 ctx 注入；
// win 经 ctx.run accessor 惰性取值；saveSettings 可变绑定 → ctx.saveSettings() getter 实时取。
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { app, dialog, safeStorage } = require('electron');
const C = require('../config');
const E = require('../engine');
const S = require('../main-state');
const DIRENC = require('../services').dirEncrypt;
const IMPORTER = require('../services').importer;
const { _sanitizeError: _safeErrMsg, _atomicWriteJson } = require('../services').helpers;
const UTILS = require('../services').utils; // P3 下沉：restoreLabel 等纯函数
const DATA = require('../services').dataAccess; // P3 下沉：paginateHourDirs 等数据访问
const DU = require('../services').dateUtilsShared; // P3 下沉：isDateInRange 等日期工具
const EXPORT_SVC = require('../services').export; // P3 下沉：exportDatesToXlsx 等导出服务
const BACKUP_SVC = require('../services').backup; // P3 下沉：runBackup 备份服务
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量）


module.exports = function createHandlers(ctx) {
  const { loadAllSummaries, getCachedDataDates, getCachedDateDirs, collectDateDirs, _recordExportHistory, _compressToZip, _removeRecordsForFiles, _drawPdfPageFooter, _encryptZipInPlace, _zipAndEncryptDir, _invalidateDirCache, _invalidateDirCacheFor, _markStorageStatsStale, _invalidateAllCaches, _computeStorageStats, _sanitizedSettingsPayload, _fetchAllDateRecords, _organizeDayCore, _importDataFromDir, _scanImportDir, _extractZip, _isSanctionedImportPath, _isSanctionedSourcePath, _isSanctionedZipPath, _isPrivateHostname, _requireNativeConfirm, _invalidateSettingsCache, _redactHistoryForRenderer, _exportPrefix, _dateCache, _exportControllers, settings, INTEGRITY_ISSUES_MAX, BACKUP_MIN_BYTES, BACKUP_SIZE_BUFFER_FACTOR, CLOUD_UPLOAD_TIMEOUT, EXPORT_STEP_TYPES, HTTP_PORT, HTTPS_PORT, MAX_EXPORT_HISTORY, MAX_UPLOAD_RETRIES, PDF_GRID_COLS, PDF_GRID_GUTTER, PDF_THUMB_ASPECT, PDF_THUMB_LIMIT, SEARCH_MAX_DAYS, SEARCH_MAX_FILES, STORAGE_STATS_CACHE_TTL, UPLOAD_RETRY_DELAYS_MS, run } = ctx;
  return {

  async 'select-data-dir'(data) {
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    const ddResult = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择数据存放目录' });
    if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
    return { ok: true, path: ddResult.filePaths[0] };
  },
  async 'set-data-dir'(data) {
    if (data?.path) {
      // [auth] Native main-process confirmation before redirecting the data root: a redirected
      // root changes where every screenshot/summary/diary is read+written and enables follow-on
      // destructive ops (clear-all-data) against an arbitrary directory. Uses win state only.
      if (!(await _requireNativeConfirm('安全确认',
        '更改数据根目录后，应用将读写该目录下的 screenshots / summaries / diaries',
        '请确认目标目录是可信的本地数据目录。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
      const absPath = path.resolve(data.path);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isDirectory()) return { ok: false, reason: '路径不存在或不是目录' };
      // Check writeability: try creating then deleting a temp file
      try {
        const testFile = path.join(absPath, '.ssa-write-test-' + Date.now());
        fs.writeFileSync(testFile, 'test');
        fs.unlinkSync(testFile);
      } catch (e) {
        console.warn('[set-data-dir] write test failed:', _safeErrMsg(e));
        return { ok: false, reason: '目录不可写' };
      }
      settings.dataRoot = absPath; C.setDataRoot(absPath);
    } else { delete settings.dataRoot; C.setDataRoot(''); }
    // [state-sync] Rebind summary.js's fs.watch to the new data root so external
    // screenshot changes in the redirected directory are detected immediately.
    E.rebindWatcher();
    await ctx.saveSettings();
    // Invalidate all caches tied to the old data root — otherwise gallery/dashboard/storage
    // views keep serving old-root entries/stats until TTLs expire.
    _invalidateDirCache();
    _markStorageStatsStale();
    _dateCache.data = null;
    _dateCache.ts = 0;
    S._dateCacheRootMtime = 0;
    S._dateCacheInFlight = null;
    S._heatmapCache = null;
    S._heatmapCacheTs = 0;
    // Also drop the cached settings snapshot (holds the old C.ROOT in `path`) and the
    // engine's pending-blocks cache (built from the old root's dirs) — same class of
    // stale-root data as the caches above. Mirrors delete-date-screenshots / set-export-prefix.
    _invalidateSettingsCache();
    if (typeof E.invalidatePendingCache === 'function') E.invalidatePendingCache();
    return { ok: true, dataRoot: C.ROOT };
  },
  async 'migrate-data-dir'(data) {
    if (!data?.from || !data?.to) return { ok: false, reason: '缺少源或目标路径' };
    if (data.from === data.to) return { ok: false, reason: '源和目标相同' };
    // [auth] Native main-process confirmation: migrate-data-dir copies arbitrary local files
    // (data.from -> data.to) at the renderer's request. Ungated, a compromised renderer could
    // use it as a file-read/exfiltration primitive against any path on disk. Uses win state only.
    if (!(await _requireNativeConfirm('安全确认',
      '将复制源目录中的文件到目标目录',
      '此操作会把源目录下的文件复制到目标目录，请确认源与目标均为你信任的本地路径。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }
    // [security] Defense-in-depth: the source must derive from the app's own state (data base dir /
    // userData / backupDir / main-process temp dir). A native-confirm bypass or renderer compromise
    // must not turn this copy flow into a file-read/exfiltration primitive against arbitrary paths.
    if (!_isSanctionedSourcePath(path.resolve(data.from))) return { ok: false, reason: 'untrusted_path' };
    if (!fs.existsSync(data.from)) return { ok: false, reason: '源目录不存在' };
    if (!fs.existsSync(data.to)) { try { fs.mkdirSync(data.to, { recursive: true }); } catch (e) { return { ok: false, reason: '无法创建目标目录: ' + _safeErrMsg(e) }; } }
    let fileCount = 0, totalSize = 0;
    try {
      // Recursively copy all files from old data root to new data root (arbitrary depth).
      // The previous fixed-depth walker (2 levels) hit EISDIR on the real screenshots
      // month→hour tree (3+ levels): copyFile on a directory entry aborted the migration
      // whenever any screenshots existed. Recurse on Dirents (isDirectory/isFile) instead.
      const _recursiveCopy = async (srcDir, destDir) => {
        const entries = await fsp.readdir(srcDir, { withFileTypes: true });
        for (const entry of entries) {
          const srcP = path.join(srcDir, entry.name);
          const destP = path.join(destDir, entry.name);
          if (entry.isDirectory()) {
            await _recursiveCopy(srcP, destP);
          } else if (entry.isFile()) {
            // Skip if destination already exists
            if (!fs.existsSync(destP)) {
              await fsp.mkdir(path.dirname(destP), { recursive: true });
              await fsp.copyFile(srcP, destP);
              fileCount++;
              try { totalSize += (await fsp.stat(srcP)).size; } catch (e) { console.warn("[file-count] migrate file stat failed", _safeErrMsg(e)); }
            }
          }
        }
      };
      await _recursiveCopy(data.from, data.to);
      return { ok: true, fileCount, totalSize };
    } catch (e) {
      return { ok: false, reason: '迁移失败: ' + _safeErrMsg(e), fileCount };
    }
  },
  async 'backup-data'(data) {
    if (S._isBackingUp) return { ok: true, skipped: true };
    S._isBackingUp = true;
    try {
      return await BACKUP_SVC.runBackup(data, {
        settings,
        saveSettings: function() { return ctx.saveSettings(); },
        getCachedDataDates: getCachedDataDates,
        getCachedDateDirs: getCachedDateDirs,
        invalidateDirCache: _invalidateDirCache,
        safeErrMsg: _safeErrMsg,
        sanitizedSettingsPayload: _sanitizedSettingsPayload,
        isPrivateHostname: _isPrivateHostname,
        getDesktopDir: function() { return app.getPath('desktop'); },
        getUserDataDir: function() { return app.getPath('userData'); },
        sendProgress: function(p) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('backup-progress', p); },
        sendNotification: function(n) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('backup-notification', n); },
        compressToZip: _compressToZip,
        encryptZipInPlace: _encryptZipInPlace,
        DATE_RE: DATE_RE,
        BACKUP_MIN_BYTES: BACKUP_MIN_BYTES,
        BACKUP_SIZE_BUFFER_FACTOR: BACKUP_SIZE_BUFFER_FACTOR,
        CLOUD_UPLOAD_TIMEOUT: CLOUD_UPLOAD_TIMEOUT,
        MAX_UPLOAD_RETRIES: MAX_UPLOAD_RETRIES,
        UPLOAD_RETRY_DELAYS_MS: UPLOAD_RETRY_DELAYS_MS,
        MAX_EXPORT_HISTORY: MAX_EXPORT_HISTORY,
        HTTP_PORT: HTTP_PORT,
        HTTPS_PORT: HTTPS_PORT
      });
    } finally { S._isBackingUp = false; }
  },
  async 'get-data-dates'() { return { dates: await getCachedDataDates() }; },
  async 'get-hour-records'(data) {
    const dayKey = data?.dayKey;
    const filename = data?.filename;
    if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    if (!filename) return { ok: false, reason: 'no_filename' };
    try {
      const dirs = await getCachedDateDirs(dayKey);
      const allRecords = [];
      // Direct hour-dir derivation: the filename basename embeds YYYYMMDD_HHMMSS, so the
      // hour directory is `${dayKey}_${HH}`. Read only that single data.json instead of
      // acquiring the per-file lock + fully parsing NDJSON for every hour dir under the day.
      let targetDirs = dirs;
      // Real screenshot filenames are YYYY-MM-DD_HH-MM-SS.png → hour dir is `${dayKey}_${HH}`
      // (also accept compact YYYYMMDD_HHMMSS.png defensively). Read only that single data.json;
      // fall back to the full per-dir loop when the pattern doesn't match or the hour dir is absent.
      const baseName = path.basename(filename);
      let hourCode = null;
      const dashHour = baseName.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})/);
      if (dashHour) hourCode = dashHour[4];
      else {
        const compactHour = baseName.match(/^(\d{8})_(\d{6})/);
        if (compactHour) hourCode = compactHour[2].substring(0, 2);
      }
      if (hourCode) {
        const direct = dirs.find(d => path.basename(d.path) === `${dayKey}_${hourCode}`);
        if (direct) targetDirs = [direct];
      }
      for (const d of targetDirs) {
        let records = [];
        try { records = await E.readRecords(path.join(d.path, 'data.json')); } catch (e) { console.warn('[find-record] readRecords failed:', _safeErrMsg(e)); continue; }
        if (records && records.length) {
          for (const rec of records) {
            if (typeof rec.image === 'string' && rec.image && (path.basename(filename) === path.basename(rec.image) || filename.endsWith(rec.image))) {
              allRecords.push(rec);
            }
          }
        }
      }
      if (!allRecords.length) return { records: [], reason: 'not_found' };
      return { records: allRecords };
    } catch (e) { console.error('[get-hour-records]', _safeErrMsg(e)); return { records: [], reason: 'error' }; }
  },
  async 'get-date-records'(data) {
    const dayKey = data?.dayKey;
    if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    try {
      // IPC payload guard (IPC_DATA_MAX_SIZE) previously replaced the whole day's
      // records with response_too_large. Paginate by hour dir instead: when `hour`
      // is omitted the FIRST hour's records are returned, and {hasMore,nextHour}
      // drive the renderer loop until the day is exhausted. Each single-hour page
      // (~180 records / ~52KB) stays well below the 512KB serialization cap.
      const dirs = await getCachedDateDirs(dayKey);
      // [ux] Compressed-only date: raw hour dirs are gone, the day's records survive only
      // inside a zip. Flag the archive so the records view can tell the user where they went.
      if (!dirs.length) {
        const archPath = await E.findCompressedArchive(dayKey);
        if (archPath) return { ok: true, records: [], total: 0, archived: true, archivePath: archPath, hasMore: false, nextHour: null };
      }
      const page = DATA.paginateHourDirs(dirs, data?.hour || null);
      if (page.status === 'invalid') return { ok: false, reason: 'invalid_hour' };
      if (page.status === 'exhausted') return { ok: true, records: [], total: 0, hour: page.fromHour, hasMore: false, nextHour: null };
      const d = page.d;
      let records = [];
      try { records = await E.readRecords(path.join(d.path, 'data.json')); } catch (e) { console.warn('[get-date-records] readRecords failed:', _safeErrMsg(e)); records = []; }
      const hourKey = path.basename(d.path);
      records.forEach(function(rec) { rec._hourDir = hourKey; });
      const nextIdx = page.startIdx + 1;
      return { ok: true, records, total: records.length, hour: hourKey, hasMore: nextIdx < page.sortedDirs.length, nextHour: nextIdx < page.sortedDirs.length ? path.basename(page.sortedDirs[nextIdx].path) : null };
    } catch (e) { console.error('[get-date-records]', _safeErrMsg(e)); return { ok: false, records: [], reason: 'error' }; }
  },
  async 'compress-date-data'(data) {
    const cDates = (data?.dates || []).filter(d => DATE_RE.test(d));
    if (!cDates.length) return { ok: false, reason: 'no_dates' };
    const cResults = [];
    for (const dk of cDates) {
      const cDirs = await getCachedDateDirs(dk);
      // [fix] Archive each hour dir's data.json alongside its PNGs: delete-date-screenshots
      // later wipes those OCR/GLM analysis records from data.json, so without the copy the
      // activity text of a compressed-only day would be unrecoverable.
      const cZipEntries = [];
      for (const d of cDirs) {
        cZipEntries.push(...d.pngs);
        const dataJsonPath = path.join(d.path, 'data.json');
        if (fs.existsSync(dataJsonPath)) cZipEntries.push({ path: dataJsonPath, name: path.basename(d.path) + '/data.json' });
      }
      if (!cZipEntries.length) { cResults.push({ date: dk, ok: false, reason: 'no_pngs' }); continue; }
      const archiveDir = path.join(app.getPath('desktop'), 'SSA_压缩归档');
      await fsp.mkdir(archiveDir, { recursive: true });
      const cZip = path.join(archiveDir, `${dk}_screenshots.zip`);
      try {
        await _compressToZip(cZipEntries, cZip);
        cResults.push({ date: dk, ok: true, size: fs.statSync(cZip).size });
      } catch(e) { cResults.push({ date: dk, ok: false, reason: _safeErrMsg(e) }); }
    }
    return { ok: true, results: cResults };
  },
  async 'delete-date-screenshots'(data) {
    const delDates = (data?.dates || []).filter(d => DATE_RE.test(d));
    if (!delDates.length) return { ok: false, reason: 'no_dates' };
    let delCount = 0, delFail = 0, cleanedRecords = 0;
    for (const dk of delDates) {
      const delDirs = await getCachedDateDirs(dk);
      for (const d of delDirs) {
        // Parallel unlink all PNGs using async I/O to avoid event-loop blocking
        const unlinkResults = await Promise.allSettled(d.pngs.map(p => fsp.unlink(p)));
        delCount += unlinkResults.filter(r => r.status === 'fulfilled').length;
        delFail += unlinkResults.filter(r => r.status === 'rejected').length;
        // Clean matching entries from data.json — use fsp for async file I/O
        const dataJsonPath = path.join(d.path, 'data.json');
        try {
          const deletedPaths = unlinkResults.map((r, i) => (r.status === 'fulfilled' ? d.pngs[i] : null)).filter(Boolean);
          cleanedRecords += await _removeRecordsForFiles(dataJsonPath, deletedPaths);
        } catch (e) { console.warn('[delete-date-screenshots] data.json cleanup:', _safeErrMsg(e)); }
      }
      _invalidateDirCacheFor(dk); // Drop stale per-date cache so getCachedDateDirs no longer serves deleted PNGs
    }
    E.invalidatePendingCache(); _markStorageStatsStale(); _invalidateDirCache();
    return { ok: true, deleted: delCount, failed: delFail, cleanedRecords };
  },
  async 'gallery-delete-screenshots'(data) {
    const gdk = data?.dateKey;
    if (!gdk || !/^\d{4}-\d{2}-\d{2}$/.test(gdk)) return { ok: false, reason: 'invalid_dateKey' };
    const gFnames = data?.filenames || [];
    if (!Array.isArray(gFnames) || !gFnames.length) return { ok: false, reason: 'no_filenames' };
    if (!gFnames.every(f => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_\d+)?\.png$/.test(f))) return { ok: false, reason: 'invalid_filenames' };
    const gMonth = gdk.substring(0, 7);
    let delCount = 0, gDelFail = 0;
    const deletedNames = new Set();
    for (const fname of gFnames) {
      if (!fname.endsWith('.png')) { gDelFail++; continue; }
      if (!fname.startsWith(gdk)) { gDelFail++; continue; }
      const hrMatch = fname.match(/^\d{4}-\d{2}-\d{2}_(\d{2})/);
      if (!hrMatch) { gDelFail++; continue; }
      const hr = hrMatch[1];
      const resolvedPath = path.resolve(path.join(C.ROOT, gMonth, `${gdk}_${hr}`, fname));
      if (!resolvedPath.startsWith(path.resolve(C.ROOT))) { gDelFail++; continue; }
      try { await fsp.unlink(resolvedPath); delCount++; deletedNames.add(fname); } catch (e) { console.warn('[delete-screenshots] unlink failed:', _safeErrMsg(e)); gDelFail++; }
    }
    // Clean matching entries from each affected hour's data.json so gallery delete
    // stays consistent with delete-date-screenshots (avoids orphaned records flagged by verify-data-integrity)
    let cleanedRecords = 0;
    const affectedDataJsons = new Set();
    for (const fname of deletedNames) {
      const hrMatch = fname.match(/^\d{4}-\d{2}-\d{2}_(\d{2})/);
      if (hrMatch) affectedDataJsons.add(path.join(C.ROOT, gMonth, `${gdk}_${hrMatch[1]}`, 'data.json'));
    }
    for (const dataJsonPath of affectedDataJsons) {
      try {
        cleanedRecords += await _removeRecordsForFiles(dataJsonPath, Array.from(deletedNames));
      } catch (e) { console.warn('[gallery-delete-screenshots] data.json cleanup:', _safeErrMsg(e)); }
    }
    _invalidateDirCacheFor(gdk); // Drop stale per-date cache so getCachedDateDirs no longer serves deleted PNGs
    E.invalidatePendingCache(); _markStorageStatsStale(); _invalidateDirCache();
    return { ok: true, deleted: delCount, failed: gDelFail, cleanedRecords };
  },
  'abort-export'(data) {
    const ctrl = _exportControllers.get(data?.exportId);
    if (ctrl) { ctrl.abort(); _exportControllers.delete(data?.exportId); return { ok: true }; }
    return { ok: false, reason: 'export_not_found' };
  },
  async 'export-date-data'(data) {
    const expDates = (data?.dates || []).filter(d => DATE_RE.test(d));
    if (!expDates.length) return { ok: false, reason: 'no_dates' };
    const fmt = data?.format || 'zip';
    // [misleading-ui] 'images' format's whole purpose is PNGs → always include them, regardless of the (hidden) 🖼 toggle.
    const includeScreenshots = (fmt === 'images') || data?.includeScreenshots === true;
    // Export cancellation support: set up AbortController for this exportId
    const exportId = data?.exportId || crypto.randomUUID();
    const abortController = new AbortController();
    _exportControllers.set(exportId, abortController);
    try { // Wrapper try-finally to ensure AbortController cleanup even on unexpected throws
    const _checkAborted = function() {
      if (abortController.signal.aborted) {
        _exportControllers.delete(exportId);
        // Clean up any partial export data
        return true;
      }
      return false;
    };
    // [14] Show save dialog to let user choose export destination
    let exportBaseDir = app.getPath('desktop');
    if (run.win && !run.win.isDestroyed() && data?.showDialog !== false) {
      const dResult = await dialog.showOpenDialog(run.win, { properties: ['openDirectory'], title: '选择导出目标目录' });
      if (!dResult.canceled && dResult.filePaths.length > 0) {
        exportBaseDir = dResult.filePaths[0];
      }
    }

    // ── XLSX format: generate an Excel workbook from summaries data（P3 下沉：生成逻辑在 services/export/xlsx.js）──
    if (fmt === 'xlsx') {
      const _xlsxR = await EXPORT_SVC.exportDatesToXlsx({
        dates: expDates,
        exportBaseDir: exportBaseDir,
        prefix: _exportPrefix(),
        onProgress: function (_cur, _total) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('export-progress', { exportId: exportId, current: _cur, total: _total }); },
        isAborted: function () { if (abortController.signal.aborted) { _exportControllers.delete(exportId); return true; } return false; },
        fetchAllDateRecords: _fetchAllDateRecords
      });
      if (!_xlsxR.ok) { _exportControllers.delete(exportId); return _xlsxR; }
      await _recordExportHistory('xlsx', { dates: expDates, fileCount: 1, size: _xlsxR.size }, _xlsxR.path);
      _exportControllers.delete(exportId);
      return { ok: true, path: _xlsxR.path, size: _xlsxR.size };
    }

    // ── PDF format: render summaries + diary into a professional PDF report（P3 下沉：生成逻辑在 services/export/pdf.js）──
    if (fmt === 'pdf') {
      const _pdfR = await EXPORT_SVC.exportDatesToPdf({
        dates: expDates,
        exportBaseDir: exportBaseDir,
        prefix: _exportPrefix(),
        includeScreenshots: includeScreenshots,
        allScreenshots: data?.allScreenshots === true,
        onProgress: function (_cur, _total) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('export-progress', { exportId: exportId, current: _cur, total: _total }); },
        isAborted: function () { if (abortController.signal.aborted) { _exportControllers.delete(exportId); return true; } return false; },
        drawPdfPageFooter: _drawPdfPageFooter,
        collectDateDirs: collectDateDirs
      });
      if (!_pdfR.ok) { _exportControllers.delete(exportId); return _pdfR; }
      await _recordExportHistory('pdf', { dates: expDates, fileCount: 1, size: _pdfR.size }, _pdfR.path);
      _exportControllers.delete(exportId);
      return { ok: true, path: _pdfR.path, size: _pdfR.size };
    }

    // ── CSV format: generate CSV text from summaries data ──
    // ── CSV format: generate CSV text from summaries data（P3 下沉：生成逻辑在 services/export/csv.js）──
    if (fmt === 'csv') {
      const _csvR = await EXPORT_SVC.exportDatesToCsv({
        dates: expDates,
        exportBaseDir: exportBaseDir,
        prefix: _exportPrefix(),
        onProgress: function (_cur, _total) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('export-progress', { exportId: exportId, current: _cur, total: _total }); },
        isAborted: function () { if (abortController.signal.aborted) { _exportControllers.delete(exportId); return true; } return false; },
        fetchAllDateRecords: _fetchAllDateRecords
      });
      if (!_csvR.ok) { _exportControllers.delete(exportId); return _csvR; }
      await _recordExportHistory('csv', { dates: expDates, fileCount: 1, size: _csvR.size }, _csvR.path);
      _exportControllers.delete(exportId);
      return { ok: true, path: _csvR.path, size: _csvR.size };
    }

    
    // ── JSON format: export all selected dates as a single JSON file（P3 下沉：生成逻辑在 services/export/json-day.js）──
    if (fmt === 'json') {
      const _jsonR = await EXPORT_SVC.exportDatesToJson({
        dates: expDates,
        exportBaseDir: exportBaseDir,
        prefix: _exportPrefix(),
        appVersion: app.getVersion(),
        onProgress: function (_cur, _total) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('export-progress', { exportId: exportId, current: _cur, total: _total }); },
        isAborted: function () { if (abortController.signal.aborted) { _exportControllers.delete(exportId); return true; } return false; },
        getCachedDateDirs: getCachedDateDirs,
        fetchAllDateRecords: _fetchAllDateRecords
      });
      if (!_jsonR.ok) { _exportControllers.delete(exportId); return _jsonR; }
      await _recordExportHistory('json', { dates: expDates, fileCount: 1, size: _jsonR.size }, _jsonR.path);
      _exportControllers.delete(exportId);
      return { ok: true, path: _jsonR.path, size: _jsonR.size };
    }

    // ── Legacy formats (zip / images) — bundle everything into a ZIP（P3 下沉：生成逻辑在 services/export/zip.js）──
    const _zipR = await EXPORT_SVC.exportDatesToZip({
      dates: expDates,
      exportBaseDir: exportBaseDir,
      prefix: _exportPrefix(),
      includeScreenshots: includeScreenshots,
      fmt: fmt,
      onProgress: function (_cur, _total) { if (run.win && !run.win.isDestroyed()) run.win.webContents.send('export-progress', { exportId: exportId, current: _cur, total: _total }); },
      isAborted: function () { if (abortController.signal.aborted) { _exportControllers.delete(exportId); return true; } return false; },
      getCachedDateDirs: getCachedDateDirs,
      sanitizedSettingsPayload: _sanitizedSettingsPayload,
      compressToZip: _compressToZip
    });
    return _zipR;
  } finally { _exportControllers.delete(exportId); } // Wrapper try-finally: ensures AbortController cleanup on any code path
  },
  async 'preview-import-dir'(data) {
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    let dirPath = data?.dirPath;
    // [security] Renderer-supplied dirPath is honored ONLY when it derives from the app's own
    // state (backup session under backupDir / main-process temp dir). An arbitrary path would let
    // a compromised renderer read summaries/diaries from any directory, so it is refused and the
    // path must come from the native picker instead.
    if (dirPath && !_isSanctionedImportPath(dirPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!dirPath) {
      const ddResult = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择备份目录进行预览' });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      dirPath = ddResult.filePaths[0];
    }
    if (!fs.existsSync(dirPath)) return { ok: false, reason: '备份目录不存在: ' + dirPath };
    const strategy = data?.strategy || 'skip';
    const dateStart = data?.dateStart || null;
    const dateEnd   = data?.dateEnd   || null;
    return await _scanImportDir(dirPath, strategy, dateStart, dateEnd);
  },
  async 'browse-backup-dir'(data) {
    // [+view] '浏览备份' — inspect a backup/restore point's actual contents (dates/hours/
    // data.json/PNG counts) before restoring, instead of restoring blindly or opening the dir.
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    let dirPath = data?.dirPath;
    // [security] Same sanctioned-path gate as preview-import-dir: a renderer-supplied dirPath
    // is honored only when it derives from the app's own backup session or a main-process temp dir.
    if (dirPath && !_isSanctionedImportPath(dirPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!dirPath) {
      const ddResult = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择备份目录进行浏览' });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      dirPath = ddResult.filePaths[0];
    }
    if (!fs.existsSync(dirPath)) return { ok: false, reason: '备份目录不存在: ' + dirPath };
    const dateStart = data?.dateStart || null;
    const dateEnd = data?.dateEnd || null;
    // Reuse the shared scanner for aggregate totals + conflict categorization (matches real import).
    const scan = await _scanImportDir(dirPath, 'skip', dateStart, dateEnd).catch(() => null);
    // Detailed browsable listing: per-date/per-hour PNG + data.json breakdown.
    const dates = [], hours = [];
    try {
      const monthDirs = await fsp.readdir(dirPath);
      for (const month of monthDirs.sort()) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        const monthPath = path.join(dirPath, month);
        try { if (!(await fsp.stat(monthPath)).isDirectory()) continue; } catch (e) { continue; }
        try {
          const hourDirs = await fsp.readdir(monthPath);
          for (const hour of hourDirs.sort()) {
            if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
            const datePart = hour.substring(0, 10);
            if (dateStart || dateEnd) { if (!DU.isDateInRange(datePart, dateStart, dateEnd)) continue; }
            const hourPath = path.join(monthPath, hour);
            try {
              if (!(await fsp.stat(hourPath)).isDirectory()) continue;
              const files = await fsp.readdir(hourPath);
              const pngs = files.filter(f => f.endsWith('.png')).sort();
              const hasDataJson = files.includes('data.json');
              hours.push({ date: datePart, hour, pngCount: pngs.length, hasDataJson, relPath: path.relative(dirPath, hourPath).split(path.sep).join('/') });
              const d = dates.find(x => x.date === datePart);
              if (d) { d.hourCount++; d.screenshotCount += pngs.length; d.dataJsonCount += hasDataJson ? 1 : 0; }
              else { dates.push({ date: datePart, hourCount: 1, screenshotCount: pngs.length, dataJsonCount: hasDataJson ? 1 : 0 }); }
            } catch (e) { console.warn('[browseBackup] hour scan:', _safeErrMsg(e)); }
          }
        } catch (e) { console.warn('[browseBackup] month scan:', _safeErrMsg(e)); }
      }
    } catch (e) { console.warn('[browseBackup] dir walk:', _safeErrMsg(e)); }
    const files = { summaries: [], diaries: [] };
    for (const sub of ['summaries', 'diaries']) {
      try {
        files[sub] = (await fsp.readdir(path.join(dirPath, sub)))
          .filter(f => f.endsWith('.json') && /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      } catch (e) { files[sub] = []; }
    }
    return { ok: true, dirPath, summary: (scan && scan.ok) ? scan.summary : null, dates, hours, files };
  },
  async 'preview-import-zip'(data) {
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    let zipPath = data?.filePath;
    // [security] A renderer-supplied ZIP path is honored ONLY when it derives from the app's own
    // state (backupDir / userData / desktop SSA_压缩归档) or a main-process temp dir; an arbitrary
    // path would let a compromised renderer read/exfiltrate summaries/diaries from any ZIP on disk.
    // When the supplied path is not sanctioned, fall back to the native main-process picker — the
    // only other source of an accepted path (mirrors preview-import-dir / restore-preview).
    if (zipPath && !_isSanctionedZipPath(zipPath)) {
      const ddResult = await dialog.showOpenDialog(w, {
        properties: ['openFile'],
        filters: [{ name: 'ZIP 备份文件', extensions: ['zip', 'enc'] }],
        title: '选择 ZIP 备份文件以预览'
      });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      zipPath = ddResult.filePaths[0];
    }
    if (!zipPath || !fs.existsSync(zipPath)) return { ok: false, reason: 'ZIP文件不存在' };
    // [auth] Native main-process confirmation for any renderer-supplied filePath: preview extracts
    // the ZIP and returns the per-file inventory plus summary/diary content back to the renderer.
    if (data?.filePath && !(await _requireNativeConfirm('安全确认',
      '将预览所选 ZIP 备份文件',
      '预览会解压该文件并扫描其中的截图、总结与日记，文件清单与内容摘要会回传给界面。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-preview-'));
    try {
      fs.mkdirSync(tmpBase, { recursive: true });
      await _extractZip(zipPath, tmpBase);
      const strategy = data?.strategy || 'skip';
      const dateStart = data?.dateStart || null;
      const dateEnd   = data?.dateEnd   || null;
      return await _scanImportDir(tmpBase, strategy, dateStart, dateEnd);
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[import] failed to remove temp dir", _safeErrMsg(e)); }
    }
  },
  async 'import-date-data-from-dir'(data) {
    // ── Open directory picker ──
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    let dirPath = data?.dirPath;
    // [security] Reject arbitrary renderer-supplied dirPath (path traversal → data import from any
    // directory): only honor paths deriving from the app's own state — a backup session under
    // settings.backupDir (get-restore-points), a main-process temp extraction dir (zip import),
    // or the native picker below.
    if (dirPath && !_isSanctionedImportPath(dirPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!dirPath) {
      const ddResult = await dialog.showOpenDialog(w, {
        properties: ['openDirectory'],
        title: '选择备份目录以恢复'
      });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      dirPath = ddResult.filePaths[0];
    }
    if (!fs.existsSync(dirPath)) return { ok: false, reason: '备份目录不存在: ' + dirPath };
    // [auth] Native main-process confirmation when a directory path is supplied directly via IPC
    // (bypassing the native folder picker): _importDataFromDir overwrites current data and applies
    // the source settings.json, which can redirect dataRoot (bypassing the set-data-dir gate).
    // A compromised renderer could otherwise import/overwrite from an arbitrary path. The picker
    // path (dirPath absent) is itself a native confirmation and is not double-gated.
    if (data?.dirPath) {
      if (!(await _requireNativeConfirm('安全确认',
        '将从指定目录导入数据并覆盖当前截图、总结与日记',
        '导入会读取该目录的数据写入当前数据目录，且目录中的 settings.json 可能切换数据根目录。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
    }
    const result = await _importDataFromDir(dirPath, {
      dateStart: data?.dateStart || null,
      dateEnd: data?.dateEnd || null,
      filterScreenshots: data?.filterScreenshots !== false,
      filterSummaries: data?.filterSummaries !== false,
      filterDiaries: data?.filterDiaries !== false,
      strategy: data?.strategy || 'skip'
    });
    if (result._validationError) return { ok: false, reason: result._validationError };
    // Clean up pre-restore snapshot on success (keep on failure for recovery)
    if (result.snapshotPath) {
      fsp.rm(result.snapshotPath, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); });
    }
    return { ok: true, summary: result };
  },
  async 'import-date-data-from-zip'(data) {
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    let zipPath = data?.filePath;
    // [security] A renderer-supplied ZIP path is honored ONLY when it derives from the app's own
    // state (backupDir / userData / desktop SSA_压缩归档); an arbitrary path would let a compromised
    // renderer import/overwrite data from any local ZIP, including planted SSAE-encrypted backups
    // auto-decrypted by _extractZip. When the supplied path is not sanctioned, fall back to the
    // native main-process picker. The native confirmation is preserved via the delegated
    // import-date-data-from-dir call below.
    if (zipPath && !_isSanctionedZipPath(zipPath)) {
      const ddResult = await dialog.showOpenDialog(w, {
        properties: ['openFile'],
        filters: [{ name: 'ZIP 备份文件', extensions: ['zip', 'enc'] }],
        title: '选择 ZIP 备份文件以导入'
      });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      zipPath = ddResult.filePaths[0];
    }
    if (!zipPath || !fs.existsSync(zipPath)) return { ok: false, reason: 'ZIP文件不存在' };
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-import-'));
    try {
      fs.mkdirSync(tmpBase, { recursive: true });
      await _extractZip(zipPath, tmpBase);
      return await _dataMgmtHandlers['import-date-data-from-dir']({ ...data, dirPath: tmpBase });
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[import] failed to remove temp dir", _safeErrMsg(e)); }
    }
  },
  async 'search-data'(data) {
    const query = (data?.query || '').toLowerCase().trim();
    if (!query) return { ok: false, reason: 'empty_query' };
    if (query.length > 500) return { ok: false, reason: 'query_too_long' };
    const limit = Number(data?.limit) || 50;
    const sumResults = [];
    // [3] Search all summary files on disk, not just in-memory today+yesterday
    let allDates = [];
    try {
      allDates = await getCachedDataDates();
      for (const dk of allDates) {
        if (sumResults.length >= limit) break;
        let diskSummaries;
        try {
          diskSummaries = await E.loadSummaries(dk);
        } catch (e) { console.warn("[search-data] iteration failed:", _safeErrMsg(e)); continue; }
        if (!Array.isArray(diskSummaries)) continue;
        for (const s of diskSummaries) {
          if (sumResults.length >= limit) break;
          // Per-item try: a single malformed summary must not discard the whole day.
          try {
            const swList = Array.isArray(s.software) ? s.software : [];
            const swMatch = swList.some(function(sw) { return typeof sw === 'string' && sw.toLowerCase().includes(query); });
            const match = (s.project && s.project.toLowerCase().includes(query)) ||
                        (s.description && s.description.toLowerCase().includes(query)) ||
                        (s.category && s.category.toLowerCase().includes(query)) ||
                        (s.timeRange && s.timeRange.toLowerCase().includes(query)) ||
                        swMatch;
            if (match) sumResults.push(s);
          } catch (e) { console.warn("[search-data] summary item skipped:", _safeErrMsg(e)); }
        }
      }
    } catch(e) { console.warn('[search-data] disk summary scan:', _safeErrMsg(e)); }
    let totalResults = sumResults.length;
    // Records search: scan data.json files for matching activity text
    const recordResults = [];
    try {
      let filesRead = 0;
      const recDates = allDates.filter(d => {
        const age = (Date.now() - new Date(d).getTime()) / E.MS_PER_DAY;
        return age <= SEARCH_MAX_DAYS;
      });
      for (const dk of recDates) {
        if (totalResults >= limit || filesRead >= SEARCH_MAX_FILES) break;
        try {
          const dirs = await getCachedDateDirs(dk);
          for (const d of dirs) {
            if (totalResults >= limit || filesRead >= SEARCH_MAX_FILES) break;
            let records = [];
            try { records = await E.readRecords(path.join(d.path, 'data.json')); filesRead++; } catch (e) { console.warn('[search-data] records read:', _safeErrMsg(e)); continue; }
            for (const rec of records) {
              const recText = [rec.time, rec.text, rec.activity, rec.category, rec.image].filter(Boolean).join(' ').toLowerCase();
              if (recText.includes(query)) {
                recordResults.push({ date: dk, time: rec.time || '', activity: (rec.text || rec.activity || '').substring(0, 200), image: rec.image || '' });
                totalResults++;
                if (totalResults >= limit) break;
              }
            }
          }
        } catch (e) { console.warn("[search-data] iteration failed:", _safeErrMsg(e)); }
      }
    } catch(e) { console.warn('[search-data] records scan:', _safeErrMsg(e)); }

    const diaryResults = [];
    const diaryDates = await E.getDiaryDates();
    for (const dk of diaryDates) {
      if (totalResults >= limit) break;
      try {
        const diary = await E.loadDiary(dk);
        if (diary &&
            [diary.summary, diary.tips, diary.top3, diary.highlights, diary.todos, diary.suggestions]
              .filter(Boolean).join(' ').toLowerCase().includes(query)) {
          diaryResults.push(dk);
          totalResults++;
        }
      } catch (e) { console.warn("[search] failed to load diary", _safeErrMsg(e)); }
    }
    return { ok: true, summaries: sumResults, diaries: diaryResults, records: recordResults, total: sumResults.length + diaryResults.length + recordResults.length };
  },
  'get-export-history'() {
    return { history: _redactHistoryForRenderer(settings.exportHistory || []) };
  },
  async 'get-screenshots'(data) {
    const dayKey = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey', screenshots: [], hasMore: false, nextHour: null };
    const screenshots = [];
    try {
      // Same hour-page pagination as get-date-records: a full active day's screenshot
      // list (~3000 items / ~930KB) exceeded IPC_DATA_MAX_SIZE and was silently replaced
      // with response_too_large. Return one hour dir per call + {hasMore,nextHour}.
      const dirs = await getCachedDateDirs(dayKey);
      // [ux] Compressed-only date (compress-date-data + delete-date-screenshots removed the raw
      // hour dirs): the day survives only inside a zip. Surface the archive instead of silently
      // returning an empty gallery, so the UI can tell the user where the screenshots went.
      if (!dirs.length) {
        const archPath = await E.findCompressedArchive(dayKey);
        if (archPath) return { screenshots: [], archived: true, archivePath: archPath, hasMore: false, nextHour: null };
      }
      const page = DATA.paginateHourDirs(dirs, data?.hour || null);
      if (page.status !== 'ok') return { screenshots, hasMore: false, nextHour: null };
      const d = page.d;
      for (const pngPath of d.pngs) {
        const filename = path.basename(pngPath);
        let time = filename;
        const m = filename.match(/^\d{4}-\d{2}-\d{2}_(\d{2})-(\d{2})-(\d{2})/);
        if (m) time = m[1] + ':' + m[2] + ':' + m[3];
        screenshots.push({ path: E.toFileUrl(pngPath), filename, time });
      }
      const nextIdx = page.startIdx + 1;
      return { screenshots, hour: path.basename(d.path), total: screenshots.length, hasMore: nextIdx < page.sortedDirs.length, nextHour: nextIdx < page.sortedDirs.length ? path.basename(page.sortedDirs[nextIdx].path) : null };
    } catch (e) { console.error('[get-screenshots]', _safeErrMsg(e)); }
    return { screenshots, hasMore: false, nextHour: null };
  },
  async 'get-latest-screenshot'(data) {
    const dayKey = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dayKey)) return { url: '', time: null };
    try {
      // O(1) latest-image lookup — reuses the same TTL dir cache as get-screenshots, so
      // switching the dashboard preview period no longer paginates up to 96 IPC round-trips.
      const dirs = await getCachedDateDirs(dayKey);
      const sortedDirs = dirs.slice().sort((a, b) => (path.basename(a.path) < path.basename(b.path) ? -1 : path.basename(a.path) > path.basename(b.path) ? 1 : 0));
      // Walk hour dirs newest-first: an empty trailing dir (mkdir succeeded but the PNG
      // write failed) must not hide screenshots from earlier hours.
      let lastPng = '';
      for (let i = sortedDirs.length - 1; i >= 0; i--) {
        const pngs = sortedDirs[i].pngs.slice().sort(); // lexicographic => latest timestamped filename sorts last
        if (pngs.length) { lastPng = pngs[pngs.length - 1]; break; }
      }
      if (!lastPng) return { url: '', time: null };
      const filename = path.basename(lastPng);
      let time = filename;
      const m = filename.match(/^\d{4}-\d{2}-\d{2}_(\d{2})-(\d{2})-(\d{2})/);
      if (m) time = m[1] + ':' + m[2] + ':' + m[3];
      return { url: E.toFileUrl(lastPng), time };
    } catch (e) { console.error('[get-latest-screenshot]', _safeErrMsg(e)); }
    return { url: '', time: null };
  },
  async 'export-screenshots'(data) {
    const dateKey = data?.dateKey;
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return { ok: false, reason: 'invalid_dateKey' };
    const filenames = data?.filenames || [];
    if (!Array.isArray(filenames) || !filenames.length) return { ok: false, reason: 'no_filenames' };
    if (!filenames.every(f => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_\d+)?\.png$/.test(f))) return { ok: false, reason: 'invalid_filenames' };
    const month = dateKey.substring(0, 7);
    const expDir = path.join(app.getPath('desktop'), `${_exportPrefix()}_导出截图_${new Date().toISOString().substring(0, 10)}`);
    let copied = 0, failed = 0;
    try {
      await fsp.mkdir(expDir, { recursive: true });
    } catch (e) {
      console.warn('[export] create export dir failed:', _safeErrMsg(e));
      return { ok: false, reason: _safeErrMsg(e) };
    }
    for (const fname of filenames) {
      const hrMatch = fname.match(/^\d{4}-\d{2}-\d{2}_(\d{2})/);
      if (!hrMatch) { failed++; continue; }
      const hr = hrMatch[1];
      const resolvedSrc = path.resolve(path.join(C.ROOT, month, `${dateKey}_${hr}`, fname));
      if (!resolvedSrc.startsWith(path.resolve(C.ROOT))) { failed++; continue; }
      try { await fsp.copyFile(resolvedSrc, path.join(expDir, fname)); copied++; } catch (e) { console.warn('[export] copy failed:', _safeErrMsg(e)); failed++; }
    }
    return { ok: true, copied, failed };
  },
  async 'verify-data-integrity'() {
    const dates = await getCachedDataDates();
    let totalPngs = 0, totalRecords = 0, missingFromDataJson = 0, orphanedRecords = 0;
    const issues = [];

    for (const dk of dates) {
      const dirs = await getCachedDateDirs(dk);
      for (const d of dirs) {
        let records = [];
        try { records = await E.readRecords(path.join(d.path, 'data.json')); }  catch (e) { console.warn("[records] failed to read data.json", _safeErrMsg(e)); }
        // Normalize to basename so legacy/restored records storing full paths match PNG names (see _removeRecordsForFiles)
        const recordImages = new Set(records.map(r => (r.image && typeof r.image === 'string') ? path.basename(r.image) : '').filter(Boolean));

        for (const pngPath of d.pngs) {
          totalPngs++;
          const pngName = path.basename(pngPath);
          if (!recordImages.has(pngName)) {
            missingFromDataJson++;
            if (issues.length < INTEGRITY_ISSUES_MAX) {
              issues.push('截图的记录缺失: ' + pngName + ' (' + dk + ')');
            }
          }
        }

        // Orphan check normalizes to basename so legacy/restored records storing full paths resolve
        // against this dir's PNGs — mirrors repair-data-integrity's orphan filter (record kept when
        // its basename exists) and _removeRecordsForFiles. path.join(d.path, absoluteImage) would
        // yield a bogus path (false orphan) and path.join can throw on a non-string image value.
        const pngNames = new Set(d.pngs.map(p => path.basename(p)));
        for (const r of records) {
          if (!r.image) continue;
          totalRecords++;
          if (typeof r.image !== 'string') continue; // non-string images are kept by repair, never orphaned
          const imgName = path.basename(r.image);
          if (!pngNames.has(imgName)) {
            orphanedRecords++;
            if (issues.length < INTEGRITY_ISSUES_MAX) {
              issues.push('记录对应截图缺失: ' + imgName + ' (' + dk + ')');
            }
          }
        }
      }
    }

    // [+view-export] Summary-file corruption detection: loadSummaries collapses
    // missing / invalid-schema / parse-error files into [] so a corrupt summary
    // file is indistinguishable from an empty day, letting export silently produce
    // empty data. Branch on summariesState (detailed stat + parse-check) for every
    // existing summary date so verify surfaces corruption and the whitelisted
    // repair-data-integrity path can be triggered from the data path.
    let corruptSummaries = 0;
    for (const dk of await E.listSummaryDates()) {
      let st;
      try { st = await E.summariesState(dk); } catch (e) { st = { exists: false, valid: false, count: 0, error: 'stat_error' }; }
      if (!st.valid) {
        corruptSummaries++;
        if (issues.length < INTEGRITY_ISSUES_MAX) {
          issues.push('汇总文件损坏: ' + dk + '.json (' + st.error + ')');
        }
      }
    }

    const totalIssues = missingFromDataJson + orphanedRecords + corruptSummaries;
    if (issues.length < totalIssues) {
      issues.push('... 以及其他 ' + (totalIssues - issues.length) + ' 条问题未列出');
    }
    return {
      ok: true,
      valid: missingFromDataJson === 0 && orphanedRecords === 0 && corruptSummaries === 0,
      totalPngs,
      totalRecords,
      missingFromDataJson,
      orphanedRecords,
      corruptSummaries,
      totalDates: dates.length,
      issues
    };
  },

  async 'repair-data-integrity'() {
    const dates = await getCachedDataDates();
    let removedOrphans = 0, insertedPlaceholders = 0, errors = 0;
    for (const dk of dates) {
      const dirs = await getCachedDateDirs(dk);
      for (const d of dirs) {
        const dataJsonPath = path.join(d.path, 'data.json');
        await E.withFileLock(dataJsonPath, async () => {
          let records = [];
          try { records = await E.readRecords(dataJsonPath); }  catch (e) { console.warn("[E.withFileLock] readRecords failed", _safeErrMsg(e)); }
          // Normalize to basename so legacy/restored records storing full paths match PNG names (see _removeRecordsForFiles)
          const recordImages = new Set(records.map(r => (r.image && typeof r.image === 'string') ? path.basename(r.image) : '').filter(Boolean));
          const pngNames = new Set(d.pngs.map(p => path.basename(p)));

          // (1) Remove orphaned data.json records with no PNG
          const filtered = records.filter(r => !r.image || typeof r.image !== 'string' || pngNames.has(path.basename(r.image)));
          // 写回判定改为"每目录局部增量"，避免全局累计计数导致后续日期目录被无谓重写/误删
          const localRemoved = records.length - filtered.length;
          removedOrphans += localRemoved;
          let localInserted = 0;

          // (2) Insert placeholder records for PNGs with no data.json entry
          for (const pngPath of d.pngs) {
            const pngName = path.basename(pngPath);
            if (!recordImages.has(pngName)) {
              const m = pngName.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
              const capTime = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toISOString() : new Date().toISOString();
              filtered.push({ image: pngName, time: capTime, activity: '(等待重新分析)' });
              localInserted++;
            }
          }

          // Write back repaired data.json — sort by time to preserve original screenshot time-order
          insertedPlaceholders += localInserted;
          if (localRemoved > 0 || localInserted > 0) {
            try {
              if (filtered.length > 0) {
                const sorted = filtered.sort((a, b) => (a.time || '').localeCompare(b.time || ''));
                await fsp.writeFile(dataJsonPath, sorted.map(r => JSON.stringify(r)).join('\n') + '\n');
              } else {
                if (await fsp.access(dataJsonPath).then(() => true).catch(() => false)) await fsp.unlink(dataJsonPath);
              }
            } catch (e) { console.warn('[verify-data] repair caught error:', _safeErrMsg(e)); errors++; }
          }
        });
      }
    }
    // Invalidate cache so subsequent reads see repaired data
    _invalidateAllCaches(false);
    return { ok: true, removedOrphans, insertedPlaceholders, errors };
  },

  async 'delete-date-files'(data) {
    const dayKey = data?.dayKey;
    const type = data?.type;
    if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
      return { ok: false, reason: 'dayKey required specify which date to delete' };
    }
    let deleted = 0, failed = 0;
    if (!type || type === 'diary') {
      const diaryPath = path.join(C.DIARY_DIR, `${dayKey}.json`);
      try { if (fs.existsSync(diaryPath)) { await fsp.unlink(diaryPath); deleted++; } } catch (e) { console.warn('[delete-summary-diary] diary unlink failed:', _safeErrMsg(e)); failed++; }
    }
    if (!type || type === 'summary') {
      const summPath = path.join(C.SUMM_DIR, `${dayKey}.json`);
      try { if (fs.existsSync(summPath)) { await fsp.unlink(summPath); deleted++; } } catch (e) { console.warn('[delete-summary-diary] summary unlink failed:', _safeErrMsg(e)); failed++; }
    }
    _markStorageStatsStale(); // summary/diary files deleted → storage stats stale for up to STORAGE_STATS_CACHE_TTL
    // Deleting a day removes its summary/diary; reset the date cache (the root-mtime fast
    // path ignores SUMM_DIR/DIARY_DIR) and reload in-memory summaries so deleted dates no
    // longer surface in get-data-dates / the summary list until a capture/save.
    _dateCache.data = null; _dateCache.ts = 0; S._dateCacheRootMtime = 0; S._dateCacheInFlight = null;
    await loadAllSummaries().catch(e => console.warn('[delete-date-files] loadAllSummaries refresh failed:', _safeErrMsg(e)));
    return { ok: true, deleted, failed };
  },
  async 'get-storage-stats'(data) {
    // Manual refresh: bypass the 5-min cache so the refresh button shows fresh data
    // immediately (cache invalidation normally happens via _markStorageStatsStale()).
    if (data && data.bypassCache) {
      S._storageStatsCache = null;
      S._storageStatsCacheTs = 0;
    }
    const stats = await _computeStorageStats();
    return { ok: true, ...stats };
  },
  // ── Summary date listings (called from renderer.js heatmap/calendar views) ──
  async 'get-summary-dates'() {
    try {
      // Reuse the service-layer enumerator so summary-date enumeration rules stay
      // identical across get-summary-dates / export-date-data / backup-data.
      return { dates: await E.listSummaryDates() };
    } catch (e) {
      console.error('[get-summary-dates]', _safeErrMsg(e));
      return { dates: [] };
    }
  },
  async 'get-storage-stats-by-date'(data) {
    // Single-date mode (backward compat)
    if (data?.dayKey) {
      const dayKey = data.dayKey;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
      try {
        const screenshots = { count: 0, size: 0 };
        const summaries = { exists: false };
        const diaries = { exists: false };
        const dirs = await collectDateDirs(dayKey);
        for (const d of dirs) {
          for (const p of d.pngs) {
            screenshots.count++;
            try { screenshots.size += (await fsp.stat(p)).size; }  catch (e) { console.warn("[stats-by-date] screenshot stat failed", _safeErrMsg(e)); }
          }
        }
        const summPath = path.join(C.SUMM_DIR, dayKey + '.json');
        summaries.exists = fs.existsSync(summPath);
        if (summaries.exists) try { summaries.size = (await fsp.stat(summPath)).size; }  catch (e) { console.warn("[stats-by-date] summary size stat failed", _safeErrMsg(e)); }
        const diaryPath = path.join(C.DIARY_DIR, dayKey + '.json');
        diaries.exists = fs.existsSync(diaryPath);
        if (diaries.exists) try { diaries.size = (await fsp.stat(diaryPath)).size; }  catch (e) { console.warn("[stats-by-date] diary size stat failed", _safeErrMsg(e)); }
        // Recoverable copies (.overflow/.bak) and compressed archives — reuse the
        // same service enumerators that drive computeStorageStats so the per-date
        // stats view matches the aggregate storage-stats view and the restore UI
        // isn't blind to a compressed-only date's surviving archive.
        const recoverable = { count: 0, size: 0 };
        try {
          const copies = await E.listRecoverableCopies(dayKey);
          recoverable.count = copies.length;
          for (const c of copies) recoverable.size += c.size || 0;
        } catch (e) { console.warn("[stats-by-date] recoverable enumeration failed", _safeErrMsg(e)); }
        const archives = { count: 0, size: 0 };
        try {
          const archPath = await E.findCompressedArchive(dayKey);
          if (archPath) { archives.count = 1; archives.size = (await fsp.stat(archPath)).size; }
        } catch (e) { console.warn("[stats-by-date] archive stat failed", _safeErrMsg(e)); }
        return { ok: true, date: dayKey, screenshots, summaries, diaries, recoverable, archives };
      } catch (e) {
        console.error('[get-storage-stats-by-date]', _safeErrMsg(e));
        return { ok: false, reason: _safeErrMsg(e) };
      }
    }
    // Batch mode: { dates: ['2026-07-28', '2026-07-29', ...] } — presence map
    const dateList = data?.dates;
    if (Array.isArray(dateList)) {
      try {
        const result = {};
        for (const dk of dateList) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
          var hasScreenshots = false, hasSummaries = false, hasDiaries = false;
          try { const dirs = await collectDateDirs(dk); hasScreenshots = dirs.some(function(d){ return d.pngs.length > 0; }); }  catch (e) { console.warn("[dateDir] failed to collect date dirs", _safeErrMsg(e)); }
          try { hasSummaries = fs.existsSync(path.join(C.SUMM_DIR, dk + '.json')); }  catch (e) { console.warn("[stats-batch] summary exists check failed", _safeErrMsg(e)); }
          try { hasDiaries = fs.existsSync(path.join(C.DIARY_DIR, dk + '.json')); }  catch (e) { console.warn("[stats-batch] diary exists check failed", _safeErrMsg(e)); }
          result[dk] = { screenshots: hasScreenshots, summaries: hasSummaries, diaries: hasDiaries };
        }
        // Merge aggregate storage stats into the same round-trip so loadDataDates no
        // longer needs a second get-storage-stats IPC right after this call.
        let stats = null;
        try { stats = await _computeStorageStats(); } catch (_se) { console.warn('[get-storage-stats-by-date] aggregate stats failed', _safeErrMsg(_se)); }
        return { dates: result, stats };
      } catch (e) {
        console.error('[get-storage-stats-by-date] batch', _safeErrMsg(e));
        return { dates: {} };
      }
    }
    return { ok: false, reason: 'missing_dates_or_dayKey' };
  },
  // ── Edit/restore IPC handlers ──
  async 'save-summaries'(data) {
    const { dayKey, data: summData } = data || {};
    if (!dayKey || !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    if (!Array.isArray(summData)) return { ok: false, reason: 'data must be an array' };
    try {
      await E.withDayKeyLock(dayKey, async () => {
        await E.saveSummaries(dayKey, summData);
      });
      _markStorageStatsStale(); // summaries file rewritten → storage stats stale for up to STORAGE_STATS_CACHE_TTL
      // A summary can create a day with no screenshots; reset the date cache so the
      // root-mtime fast path (which ignores SUMM_DIR) can't bypass the summary merge.
      _dateCache.data = null; _dateCache.ts = 0; S._dateCacheRootMtime = 0; S._dateCacheInFlight = null;
      await loadAllSummaries(); // reload today/yesterday into in-memory cache + bump S._summContentToken → push refreshed data to renderer
      return { ok: true };
    } catch(e) {
      return { ok: false, reason: _safeErrMsg(e) };
    }
  },
  async 'save-diary'(data) {
    const { dayKey, data: diaryData } = data || {};
    if (!dayKey || !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    if (!diaryData || typeof diaryData !== 'object') return { ok: false, reason: 'data must be an object' };
    try {
      const dir = C.DIARY_DIR;
      await fsp.mkdir(dir, { recursive: true });
      // 走 DIRENC.atomicWriteJson：目录加密(P3) 启用+解锁时加密落盘、启用+锁定（只读态）时
      // 拒绝返回 locked:true，与 generateDiary/_organizeDayCore 等其余日记写入路径一致。
      // 原实现用明文 _atomicWriteJson，加密启用时日记明文落盘违反隐私契约。
      const wr = await DIRENC.atomicWriteJson(path.join(dir, dayKey + '.json'), diaryData);
      // 所有非 ok 返回都必须如实上报：locked 走只读语义，磁盘满/权限/IO 错误（{ok:false,error}）
      // 若穿透会返回 {ok:true} → 渲染层显示保存成功但日记未落盘（静默丢数据）。
      if (wr && wr.ok === false) return { ok: false, reason: wr.locked ? 'locked' : 'save_failed', error: wr.error };
      _markStorageStatsStale(); // diary file rewritten → storage stats stale for up to STORAGE_STATS_CACHE_TTL
      // A diary can create a day with no screenshots; reset the date cache so the
      // root-mtime fast path (which ignores DIARY_DIR) can't bypass the diary merge.
      _dateCache.data = null; _dateCache.ts = 0; S._dateCacheRootMtime = 0; S._dateCacheInFlight = null;
      return { ok: true };
    } catch(e) {
      return { ok: false, reason: _safeErrMsg(e) };
    }
  },
  async 'get-restore-points'(data) {
    const backupDir = settings.backupDir;
    if (!backupDir) return { points: [] };
    try {
      const entries = await fsp.readdir(backupDir, { withFileTypes: true });
      const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse();
      const points = [];
      for (const name of dirs) {
        const sessionDir = path.join(backupDir, name);
        let fileCount = 0, totalSize = 0;
        // Try reading manifest.json first for fast stats
        try {
          const manifestRaw = await fsp.readFile(path.join(sessionDir, 'manifest.json'), 'utf-8');
          const manifest = JSON.parse(manifestRaw);
          fileCount = manifest.fileCount || 0;
          if (manifest.files) totalSize = manifest.files.reduce((sum, f) => sum + (f.size || 0), 0);
        } catch (e) {
          console.warn('[backup-stats] manifest read failed, falling back to walk:', _safeErrMsg(e));
          // Fallback: walk directory to count files and sizes
          try {
            const walkDir = async (dir) => {
              let count = 0, size = 0;
              const items = await fsp.readdir(dir, { withFileTypes: true });
              for (const item of items) {
                const fp = path.join(dir, item.name);
                if (item.isDirectory()) { const s = await walkDir(fp); count += s.count; size += s.size; }
                else if (item.isFile() && item.name !== 'manifest.json') { count++; try { size += (await fsp.stat(fp)).size; }  catch (e) { console.warn("[backup-stats] file stat failed", _safeErrMsg(e)); } }
              }
              return { count, size };
            };
            const stats = await walkDir(sessionDir);
            fileCount = stats.count;
            totalSize = stats.size;
          } catch (e) { console.warn("[backup-stats] directory walk failed:", _safeErrMsg(e)); }
        }
        // Parse ISO date from directory name like "2026-07-29T14-30-00..."
        const label = UTILS.restoreLabel(name);
        points.push({ label, sessionDir, fileCount, size: totalSize });
      }
      // [fix] Also include standalone single-file encrypted backups (*.enc.zip) as restore points,
      // so single-file .enc.zip backups appear in the restore UI and renderer's isEncrypted check
      // (point.sessionDir.indexOf('.enc.zip')) can match. Plain backup_*.zip files are NOT listed:
      // the renderer routes non-encrypted restore points to import-date-data-from-dir, which can
      // only read directories and would fail on a zip file.
      for (const e of entries) {
        if (!e.isFile()) continue;
        const fn = e.name;
        if (!/[.]enc[.]zip$/i.test(fn)) continue;
        const fpath = path.join(backupDir, fn);
        try {
          const st = await fsp.stat(fpath);
          const label = UTILS.restoreLabel(fn);
          points.push({ label, sessionDir: fpath, fileCount: 0, size: st.size });
        } catch (e) { console.warn('[get-restore-points] file entry:', _safeErrMsg(e)); }
      }
      points.sort((a, b) => (a.label < b.label ? 1 : -1));
      return { points };
    } catch(e) {
      return { points: [], error: _safeErrMsg(e) };
    }
  },
  async 'get-recoverable-copies'(data) {
    // [restore-gap] Surface appendRec's local recovery copies (.bak.*/.overflow.*) that
    // no other IPC path reaches (listRecoverableCopies was otherwise dead code). With a
    // valid date (YYYY-MM-DD) only that day is scanned; without one every data date is
    // aggregated so the restore view shows all locally recoverable pre-truncation /
    // corrupt-content records at once.
    const copies = [];
    const dates = (data && DATE_RE.test(String(data.date))) ? [String(data.date)] : await getCachedDataDates();
    for (const dk of dates) {
      try {
        const found = await E.listRecoverableCopies(dk);
        for (const c of found) { c.date = dk; copies.push(c); }
      } catch (e) { console.warn('[get-recoverable-copies] failed for', dk, _safeErrMsg(e)); }
    }
    copies.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return { ok: true, copies };
  },
  async 'restore-recoverable-copy'(data) {
    // [restore-gap] Promote a local .bak.*/.overflow.* recovery copy back to its date's
    // data.json so truncated/corrupted per-hour records can be recovered from the restore
    // UI. Only accepts paths under C.ROOT whose basename matches the recoverable-artifact
    // pattern, so a compromised renderer cannot overwrite data.json with an arbitrary file.
    const p = typeof data?.path === 'string' ? path.resolve(data.path) : '';
    // [win32] Case-insensitive containment (mirrors _isSanctionedImportPath): a renderer-supplied
    // path may differ from C.ROOT in drive/case casing on Windows, so normalize case before the
    // prefix comparison — otherwise a legitimately different-cased path is wrongly rejected.
    const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
    if (!p || !norm(p).startsWith(norm(path.resolve(C.ROOT)) + path.sep)) return { ok: false, reason: 'path_outside_data_root' };
    if (!/\.(bak|overflow)\.\d+$/.test(path.basename(p))) return { ok: false, reason: 'not_a_recoverable_copy' };
    try {
      const records = await E.readRecords(p);
      if (!Array.isArray(records) || records.length === 0) return { ok: false, reason: 'copy_has_no_records' };
      const dataJson = path.join(path.dirname(p), 'data.json');
      // [race-fix] Hold the same per-file lock appendRec/readRecords/_mergeDataJson use
      // (E.withFileLock, reentrant) for the whole copy+rename: a raw fsp.copyFile outside
      // the lock can tear/clobber a concurrent appendRec write to data.json (every 20s
      // tick), silently losing the newest analysis record. Copy to a unique tmp then
      // atomic-rename so readers/writers never observe a partial file.
      await E.withFileLock(dataJson, async () => {
        const tmp = dataJson + '.restore.tmp.' + process.pid + '.' + Date.now();
        await fsp.copyFile(p, tmp);
        await fsp.rename(tmp, dataJson);
      });
      _invalidateDirCache();
      return { ok: true, records: records.length, dataJson };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },

  };
};
