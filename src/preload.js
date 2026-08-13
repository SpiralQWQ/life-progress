const { contextBridge, ipcRenderer } = require('electron');

// SYNC WITH services/date-utils-shared.js
// NOTE: These date utility functions are duplicated from
// services/date-utils-shared.js — the canonical SOURCE OF TRUTH.
// Preload scripts cannot require() Node modules because they run in a
// sandboxed context that lacks fs/path. Keep this copy in sync.
// After modifying either file, run:
//   node scripts/verify-date-utils-sync.js   or   npm test
function zeroPad2(n) { return String(n).padStart(2, '0'); }
const MS_PER_DAY = 86400000;

// Cross-process time sync: preload runs in the renderer process whose Date
// may differ from the main process Date.  The main process sends a time-sync
// IPC event at startup carrying its Date.now(); we compute the offset and
// compensate in todayKey()/yesterdayKey() to keep date keys consistent.
let _timeOffsetMs = 0;
let _timeSyncReceived = false;
ipcRenderer.on('time-sync', (_event, mainTime) => {
  if (typeof mainTime !== 'number' || !Number.isFinite(mainTime)) {
    console.warn('[preload] time-sync received non-numeric mainTime, keeping previous offset:', mainTime);
    return;
  }
  _timeOffsetMs = mainTime - Date.now();
  _timeSyncReceived = true;
});

// Retry: if time-sync not received within 500ms, proactively request it
// to prevent a window where date-keys are computed using offset 0.
function _requestTimeSync() {
  if (_timeSyncReceived) return;
  ipcRenderer.invoke('cmd', 'get-time-offset').then(result => {
    if (!result || !result.ok) {
      console.warn('[preload] get-time-offset returned non-ok:', (result && result.reason) || String(result));
      return;
    }
    // Main returns either mainTime (main's Date.now()) or a precomputed offset.
    // Reject non-finite values too (NaN/Infinity pass typeof 'number' and would
    // corrupt todayKey()/yesterdayKey() into Invalid-Date keys) — keep previous offset.
    if (typeof result.mainTime === 'number' && Number.isFinite(result.mainTime)) {
      _timeOffsetMs = result.mainTime - Date.now();
    } else if (typeof result.offset === 'number' && Number.isFinite(result.offset)) {
      _timeOffsetMs = result.offset;
    } else {
      console.warn('[preload] get-time-offset missing/non-finite mainTime/offset');
      return;
    }
    _timeSyncReceived = true;
  }).catch(err => {
    console.error('[preload] get-time-offset request failed:', err.message || String(err));
  });
}
// Retry delays for further attempts in case the first invoke raced or failed
// transiently. Array-driven loop replaces near-identical chained timers.
const _TIME_SYNC_RETRY_DELAYS = [1000, 2000];
setTimeout(() => {
  if (!_timeSyncReceived) {
    console.warn('[preload] time-sync not received within 500ms, requesting proactively...');
    _requestTimeSync();
    _TIME_SYNC_RETRY_DELAYS.forEach(delay => setTimeout(_requestTimeSync, delay));
  }
}, 500);
// date-key 兜底：若 500ms/1s/2s 三次重试全部失败（主进程崩溃重启、窗口竞态等），
// 渲染进程会永远用 offset 0 算 todayKey/yesterdayKey，与主进程时钟不一致时日期键错位。
// 每 30s 定时重试直到 _timeSyncReceived 置位（主进程周期 time-sync 推送通常很快到达，
// 该兜底只在极端竞态下生效，30s 间隔开销可忽略）。
const _TIME_SYNC_FALLBACK_INTERVAL_MS = 30000;
setInterval(() => {
  if (!_timeSyncReceived) _requestTimeSync();
}, _TIME_SYNC_FALLBACK_INTERVAL_MS);

function todayKey() { const d = new Date(Date.now() + _timeOffsetMs); return `${d.getFullYear()}-${zeroPad2(d.getMonth() + 1)}-${zeroPad2(d.getDate())}`; }
function yesterdayKey() { const d = new Date(Date.now() + _timeOffsetMs - MS_PER_DAY); return `${d.getFullYear()}-${zeroPad2(d.getMonth() + 1)}-${zeroPad2(d.getDate())}`; }

// ── IPC Command Whitelist ──────────────────────────────────────────────
// Only commands the renderer legitimately invokes are allowed.  Any
// command not in this set is blocked at the preload boundary, preventing
// XSS-style attacks from reaching arbitrary main-process IPC handlers.
// This set was derived by auditing every window.api.cmd() call in
// renderer.js — only those commands are included.
// Verified against renderer.js: all previously missing commands
// (get-dashboard-full, search-data, import-date-data-from-zip,
//  test-custom-api, get-config-audit-log) have been added.
const CMD_WHITELIST = new Set([
  // Core lifecycle
  'start', 'stop', 'capture-now', 'get-online-stats', 'get-fail-stats', 'clear-logs', 'quit',
  // Read / query
  'config', 'get-summaries',
  'get-time-offset',
  'get-diary', 'get-diary-dates', 'generate-diary',
  'get-dashboard', 'get-dashboard-full',
  'search-data',
  'get-data-dates',
  'get-summary-dates',
  'get-storage-stats-by-date',
  'get-key-status', 'get-all-settings', 'get-providers', 'get-config-audit-log',
  'get-appearance',
  'get-hourly',
  // Navigation / system dialogs
  'open-dir', 'open-today-dir', 'open-file', 'open-url',
  'select-image', 'select-data-dir', 'set-data-dir', 'migrate-data-dir',
  // Data management
  'clear-all-data',
  'get-storage-stats',
  'delete-date-screenshots', 'gallery-delete-screenshots', 'delete-screenshots',
  'compress-date-data', 'export-date-data', 'get-export-history',
  'set-export-schedule', 'get-export-schedule', 'set-export-prefix',
  'import-date-data-from-dir', 'import-date-data-from-zip', 'preview-import-dir', 'preview-import-zip', 'browse-backup-dir',
  'get-screenshots', 'get-latest-screenshot', 'export-screenshots', 'delete-date-files',
  'verify-data-integrity', 'repair-data-integrity',
  'get-hour-records', 'get-date-records',
  'save-summaries', 'save-diary',
  // Log detail page (daily detailed log organize/read/save)
  'get-day-log', 'organize-day', 'save-day-log-note', 'save-day-log-tags',
  // Stats / search / export / customize (log-detail analytics, full-text
  // search, date-range/day export, HTML/MD rendering, tag customization)
  'get-day-stats', 'get-range-stats', 'compare-days', 'get-focus-streak',
  // Annual calendar heatmap (P1): full-year daily activity intensity grid
  'get-year-heatmap',
  'search-all', 'search-build',
  'export-day', 'export-range', 'estimate-export', 'get-export-html', 'get-export-md',
  'export-reveal',
  // Logseq 导出 (P3): 内容即文件，journals/YYYY_MM_DD.md 每日一页
  'export-to-logseq', 'export-range-to-logseq',
  'customize-load', 'customize-set', 'customize-tags',
  // Settings — appearance
  'reset-appearance', 'set-appearance-image', 'get-visual-settings', 'set-visual-setting',
  // Settings — theme (light/dark dual theme)
  'get-theme', 'set-theme',
  // Settings — capture / summary timing
  'set-interval', 'set-summ-interval',
  'set-glm-api-abort', 'set-summ-abort',
  'set-initial-delay', 'set-maxw', 'set-maxlogs',
  'set-compress-level',
  'set-diary-interval',
  'set-capture-mode',
  // Settings — 自动整理日志开关（P3）：默认开启，10 分钟小结自动整理
  'set-auto-organize-log',
  // Settings — API / provider
  'set-key-encrypted', 'get-key-exchange', 'set-model', 'set-provider', 'clear-key',
  'start-summary-cycle', 'test-api', 'qa-ask',
  // Settings — BYO-LLM 供应商面板（P3）：列表 / 保存 / 删除 / 切换默认 / 测试 / 清 Key
  'llm-providers-list', 'llm-provider-save', 'llm-provider-delete',
  'llm-provider-activate', 'llm-provider-test', 'llm-provider-remove-key',
  // Settings — backup
  'backup-data',
  'set-backup-encrypt', 'set-backup-exclude-patterns',
  'restore-encrypted-backup',
  'get-backup-config', 'set-backup-dir', 'select-backup-dir',
  'get-restore-points', 'restore-preview',
  'get-recoverable-copies', 'restore-recoverable-copy',
  'set-backup-schedule', 'set-backup-retention', 'set-backup-poll-interval',
  'get-backup-size', 'estimate-backup-size', 'verify-backup-integrity',
  'get-cloud-backup-settings', 'set-cloud-backup-endpoint',
  // Pre-restore snapshots (import rollback)
  'list-import-snapshots', 'restore-from-snapshot',
  // Settings — advanced
  'set-active-hours', 'set-custom-endpoint', 'set-custom-model-id',
  'toggle-allow-local-dev',
  // Settings — cleanup
  'set-cleanup-policy', 'apply-cleanup', 'set-cleanup-poll-interval',
  // Encryption recovery
  'export-encryption-recovery-key', 'import-encryption-recovery-key',
  // File-level restore
  'restore-backup-files',
  // Export cancellation
  'abort-export',
  // Dashboard
  'export-dashboard-data',
  // Certificate fingerprint trust (custom endpoint approval)
  'get-pending-fingerprints', 'trust-pending-fingerprint', 'reject-pending-fingerprint',
  'get-trusted-fingerprints', 'load-trusted-fingerprints', 'clear-trusted-fingerprint',
  // Wave C2 manual & goals
  'manual-list', 'manual-add', 'manual-delete', 'screen-off',
  'goals-list', 'goals-set', 'goals-delete', 'goals-progress',
  // Goal achievement curve (P1): per-day actual/target series (near 30 days)
  'goals-progress-series',
  // Wave C3 timeline/weekly/privacy
  'timeline-get', 'timeline-onthisday', 'weekly-letter',
  'privacy-get', 'privacy-set', 'privacy-set-scan-days',
  // 导出还原源无损开关：运行时设置 rawRestoreExport（config.js 配置级开关）
  'set-raw-restore-export',
  // P2 隐私排除列表（进程名/窗口关键词/PII 正则 读取 + 写入）
  'privacy-list-get', 'privacy-list-set',
  // External import / migration (P1): importer.js + export.js JSON full export
  'import-logs', 'import-screenshots', 'list-import-formats',
  'imported-list', 'imported-dates',
  'export-json-day', 'export-json-range',
  // Auto-update (P2): electron-updater control + status + manual download fallback
  'get-update-info', 'check-for-update', 'download-update', 'apply-update', 'open-manual-update',
  // Kanban view (P2): views.json read/write + summaries/log-details day-entry aggregation
  'kanban-load-views', 'kanban-save-view', 'kanban-delete-view', 'kanban-set-override', 'kanban-get-data',
  // Multi-dimensional stats (P2): aggregateBy 多维聚合 + 命名视图 + 按过滤快照导出
  'stats-multidim-agg',
  'statviews-list', 'statviews-save', 'statviews-delete',
  'stats-snapshot-export',
  // Pipes 轻量插件 (P3): JSON 定义 AI agent — 列表 / 运行 / 新建保存 / 删除
  'list-pipes', 'run-pipe', 'save-pipe', 'delete-pipe',
  // 目录级可选加密 (P3): 启用 / 关闭 / 解锁 / 锁定 / 状态（diaries + log-details 整体 AES-GCM）
  'encrypt-enable', 'encrypt-disable', 'encrypt-unlock', 'encrypt-lock', 'encrypt-status',
  // 可选离线 OCR (P3): 状态检查 / 开关 / 手动识别测试 / 按需下载模型
  'ocr-check-model', 'ocr-set-enabled', 'ocr-run', 'ocr-download-model',
]);

// Single listener references to prevent listener accumulation when onUpdate/onBackupNotification/onBackupProgress
// are called multiple times. Each event type gets exactly one ipcRenderer listener that
// delegates to the most recently registered callback.
// Table-driven: each entry = [IPC channel, exposed wrapper name, callback holder].
const _LISTENER_DEFS = [
  ['status-update',            'onUpdate',                { current: null }],
  ['backup-notification',      'onBackupNotification',    { current: null }],
  ['backup-progress',          'onBackupProgress',        { current: null }],
  ['import-progress',          'onImportProgress',        { current: null }],
  ['export-progress',          'onExportProgress',        { current: null }],
  ['export-notification',      'onExportNotification',    { current: null }],
  // Certificate-pending notification: fired when a custom endpoint's cert fingerprint
  // is not yet trusted. Renderer registers a single handler at startup.
  ['cert-pending-fingerprint', 'onCertPendingFingerprint', { current: null }],
  // Log-fallback warning: fired when the in-memory log ring overflows and falls
  // back to a disk queue (truncated/queued logs). Renderer surfaces it as a toast.
  ['log-fallback-warning', 'onLogFallbackWarning', { current: null }],
  // Auto-update (P2): electron-updater status pushed from services/updater.js
  // (checking / available / not-available / downloading / downloaded / error / unsupported).
  ['update-status', 'onUpdateStatus', { current: null }],
];

// Install the ipcRenderer listener for a channel exactly once; it delegates to the
// most recently registered callback stored in cbHolder.
function _installOnce(channel, cbHolder) {
  ipcRenderer.on(channel, (_e, data) => { if (cbHolder.current) cbHolder.current(data); });
}

// Build one renderer-facing on* wrapper per channel: stores the callback and lazily
// installs the underlying IPC listener on first registration.
function _makeOn(channel, cbHolder) {
  let installed = false;
  return (cb) => {
    cbHolder.current = cb;
    if (!installed) { installed = true; _installOnce(channel, cbHolder); }
  };
}

const _listenerApi = {};
for (const [channel, name, holder] of _LISTENER_DEFS) {
  _listenerApi[name] = _makeOn(channel, holder);
}

// Parse a main-process-injected CLI arg (--flag=value). main.js forwards the
// config.js constants into the sandboxed preload this way (webPreferences
// additionalArguments) because preload cannot require() config.js (no fs/path).
// If the flag is missing (or forwards a non-finite value), fall back to the
// caller-supplied canonical default and console.warn once per flag, so a broken
// additionalArguments forwarding is surfaced at runtime instead of silently
// yielding NaN in the renderer's heatmap layout.
const _warnedInjectedFlags = new Set();
function _injectedConstant(flag, defaultValue) {
  const arg = process.argv.find((a) => a.indexOf(flag + '=') === 0);
  if (!arg || !Number.isFinite(Number(arg.split('=')[1]))) {
    if (!_warnedInjectedFlags.has(flag)) {
      _warnedInjectedFlags.add(flag);
      const raw = arg ? arg.split('=')[1] : '(missing)';
      console.warn('[preload] injected constant "' + flag + '" unavailable or non-finite (' + raw + '); falling back to default ' + defaultValue);
    }
    return defaultValue;
  }
  return Number(arg.split('=')[1]);
}

// Block-key (yyyy-MM-dd_HH-mm) parsing helpers — synced from
// services/date-utils-shared.js so the renderer shares the canonical parsing
// logic via window.api (the renderer sandbox cannot require() services).
function parseBlockKey(bk) {
  if (typeof bk !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})$/.exec(bk);
  if (!m) return null;
  return { date: m[1], hh: m[2], mm: m[3] };
}
function blockToMs(bk) {
  const p = parseBlockKey(bk);
  if (!p) return NaN;
  return new Date(p.date + 'T' + p.hh + ':' + p.mm + ':00').getTime();
}

contextBridge.exposeInMainWorld('api', {
  cmd: (c, data) => {
    if (!CMD_WHITELIST.has(c)) {
      console.warn(`[preload] blocked IPC command: "${c}"`);
      return Promise.resolve({ ok: false, reason: 'command not allowed' });
    }
    // Handle IPC invoke rejection (e.g., main process unresponsive) to prevent
    // unhandled promise rejections in the renderer.
    return ipcRenderer.invoke('cmd', c, data).catch(function(err) {
      console.error('[preload] IPC invoke failed for "' + c + '":', err.message || String(err));
      return { ok: false, reason: 'ipc_error: ' + (err.message || String(err)).substring(0, 100) };
    });
  },
  ..._listenerApi,
  todayKey: () => todayKey(),
  yesterdayKey: () => yesterdayKey(),
  parseBlockKey: (bk) => parseBlockKey(bk),
  blockToMs: (bk) => blockToMs(bk),
  // ── Shared constants (injected from config.js via main-process webPreferences) ──
  // main.js (createWin) passes C.HEATMAP_BLOCKS / C.BLOCK_MINUTES into this
  // preload via webPreferences.additionalArguments (--heatmap-blocks /
  // --block-minutes), so config.js stays the SINGLE source of truth. The
  // literals below are only RUNTIME FALLBACKS (used and console.warn'd when the
  // injection chain is broken), mirroring the config.js defaults; they are not
  // the source of truth. scripts/verify-config-constants-sync.js (wired into
  // `npm test`) guards that main.js forwards the same config references.
  HEATMAP_BLOCKS: _injectedConstant('--heatmap-blocks', 168),
  BLOCK_MINUTES: _injectedConstant('--block-minutes', 10),
});
