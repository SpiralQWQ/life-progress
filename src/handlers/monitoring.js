// handlers/monitoring.js — 监控主循环 (P0) IPC handlers
// 高风险专项拆分：从 main.js _monitoringHandlers 拆出（工厂 + ctx 注入）
// 函数引用（start/stop/tick/startSummCycle/_settingsFull/_providersSnapshot/_requireNativeConfirm）直接注入；
// 监控运行时可变状态（running/_tickBusy/timer/startTimeout/summTimer/diaryTimer/logs/win）经 ctx.run accessor
// 惰性取当前值（避免模块加载时快照失效，行为与原 main.js 顶层变量等价）。
const path = require('path');
const fs = require('fs');
const { app, shell } = require('electron');
const C = require('../config');
const E = require('../engine');
const S = require('../main-state');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量）


module.exports = function createHandlers(ctx) {
  const { start, stop, tick, startSummCycle, _settingsFull, _providersSnapshot, _requireNativeConfirm, _onlineSecondsNow, _failCountsNow, run } = ctx;
  return {

  start() { if (!C.hasApiKey) return { ok: false, reason: 'no_api_key' }; start(); return { ok: true }; },
  stop() { stop(); return { ok: true }; },
  'get-online-stats'() { return { ok: true, onlineSeconds: _onlineSecondsNow() }; },
  'get-fail-stats'() { return { ok: true, fails: _failCountsNow() }; },
  'capture-now'() { if (!run.running) return { ok: false, reason: 'not_running' }; if (run.tickBusy) return { ok: false, reason: 'busy', busy: true }; S._forceTickCapture = true; clearTimeout(run.timer); tick().catch(e => console.error('[capture-now]', _safeErrMsg(e))); return { ok: true }; },
  'clear-logs'() {
    run.logs.clear();
    S._logsContentToken++;
    if (run.win && !run.win.isDestroyed()) run.win.webContents.send('status-update', { logs: [] });
    return { ok: true };
  },
  config(data) {
    if (data?.full) {
      const configData = _settingsFull();
      const providers = _providersSnapshot();
      const current = C.activeProvider;
      const hasKey = C.hasApiKey;
      return { providers, current, config: configData, hasKey };
    }
    return _settingsFull();
  },
  'open-dir'() { shell.openPath(C.ROOT); return { ok: true }; },
  'open-today-dir'() {
    // [P4] 打开"今天的"截图文件夹（dataRoot/screenshots/YYYY-MM/YYYY-MM-DD），不存在则提示
    const dk = E.todayKey();
    const p = path.join(C.ROOT, dk.substring(0, 7), dk);
    if (!fs.existsSync(p)) return { ok: false, reason: 'today_dir_missing' };
    shell.openPath(p);
    return { ok: true };
  },
  async 'open-file'(data) {
    if (data && data.path) {
      let rawPath = data.path;
      // Accept file:/// URLs returned by E.toFileUrl (e.g. gallery screenshot items)
      if (typeof rawPath === 'string' && rawPath.indexOf('file://') === 0) {
        try { rawPath = decodeURIComponent(rawPath.replace(/^file:\/\/\//i, '')); }
        catch (e) { return { ok: false, reason: 'invalid_path' }; }
      }
      const resolved = path.resolve(rawPath);
      const safeBases = [C.ROOT, C.SUMM_DIR, C.DIARY_DIR, app.getPath('userData')].filter(Boolean);
      // [win32] Case-insensitive containment (mirrors _isSanctionedImportPath): a renderer-supplied
      // path may differ from C.ROOT in drive/case casing (the renderer-side _safeImageUrl already
      // lowercases for the identical check), so normalize case before the prefix comparison.
      const norm = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
      const allowed = safeBases.some(base => { const nr = norm(resolved); const nb = norm(base); return nr.startsWith(nb + path.sep) || nr === nb; });
      if (!allowed) return { ok: false, reason: '路径越界' };
      // [security command-execution] Whitelist displayable + app-generated safe file types only.
      // The screenshot root is writable by external tools, so a planted .exe/.bat/.lnk/.url/.html
      // could otherwise be launched by the OS default handler. Reject executables/scripts/link files
      // with a clear reason. .zip/.xlsx/.pdf are OS-handler types (Acrobat/Excel/archive extractors
      // are unsandboxed attack surfaces); gate them behind a native _requireNativeConfirm dialog —
      // a compromised renderer cannot click native dialogs — so open-file keeps working for the
      // app's own export artifacts without auto-launching untrusted content in external viewers.
      const ext = (path.extname(resolved) || '').toLowerCase();
      const SAFE_IN_APP_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.txt', '.md', '.json', '.csv', '.log'];
      const OS_HANDLER_EXT = ['.zip', '.xlsx', '.pdf'];
      if (!SAFE_IN_APP_EXT.includes(ext) && !OS_HANDLER_EXT.includes(ext)) {
        return { ok: false, reason: 'unsupported file type' };
      }
      if (OS_HANDLER_EXT.includes(ext)) {
        const confirmed = await _requireNativeConfirm(
          '打开外部文件',
          '确认用系统默认程序打开该文件？',
          `文件：${path.basename(resolved)}\n该类型由操作系统默认程序处理（压缩包/表格/PDF），可能包含不受信任内容，请确认文件来源可信后再继续。`
        );
        if (!confirmed) return { ok: false, reason: 'cancelled' };
      }
      try {
        const err = await shell.openPath(resolved);
        if (err) return { ok: false, error: err };
      } catch (e) { return { ok: false, error: _safeErrMsg(e) }; }
    }
    return { ok: true };
  },
  async 'get-summaries'(data) {
    try {
      // Support single date-key query (used by data browser for historical dates; previously silently ignored)
      if (data && data.dayKey && DATE_RE.test(data.dayKey)) {
        return { summaries: await E.loadSummaries(data.dayKey) };
      }
      // Support direct date-key queries (used by edit feature and precise date lookups)
      if (data && data.dates && Array.isArray(data.dates)) {
        const results = await Promise.all(data.dates.filter(dk => typeof dk === 'string' && DATE_RE.test(dk)).map(dk => E.loadSummaries(dk).catch(() => [])));
        return { summaries: results.flat() };
      }
      const offset = Number(data?.offset) || 0;
      if (!offset || offset <= 0) {
        const today = await E.loadSummaries(E.todayKey());
        const yesterday = await E.loadSummaries(E.yesterdayKey());
        return { summaries: [...yesterday, ...today] };
      }
      // Calculate date range for this offset window
      const windowMs = C.HEATMAP_BLOCKS * C.BLOCK_MINUTES * 60 * 1000;
      const endTime = Date.now() - offset * windowMs;
      const startTime = endTime - windowMs;
      const dates = [];
      const sd = new Date(startTime);
      const ed = new Date(endTime);
      for (let d = new Date(sd); d <= ed; d.setDate(d.getDate() + 1)) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        dates.push(y + '-' + m + '-' + day);
      }
      const results = await Promise.all(dates.map(dk => E.loadSummaries(dk).catch(() => [])));
      return { summaries: results.flat() };
    } catch (e) {
      console.error('[get-summaries]', _safeErrMsg(e));
      return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    }
  },
  async 'get-hourly'() {
    try { return { hourly: await E.getHourlyToday() }; }
    catch (e) { console.error('[get-hourly]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  'start-summary-cycle'() {
    if (run.startTimeout) clearTimeout(run.startTimeout);
    if (run.summTimer) clearInterval(run.summTimer);
    if (run.diaryTimer) clearInterval(run.diaryTimer);
    startSummCycle();
    return { ok: true };
  },

  };
};
