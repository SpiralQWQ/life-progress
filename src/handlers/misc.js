// handlers/misc.js — 杂项/全清/退出/导出调度/快照恢复 (P1) IPC handlers
// 高风险专项拆分：从 main.js _miscHandlers 拆出（工厂 + ctx 注入）
// 重状态操作（clear-all-data/quit）已提取为 main.js 顶层函数 _clearAllData/_quitApp（留在 main.js
// 作用域操作 25+ 状态与全部定时器），本模块经 ctx 薄转发；saveSettings 可变绑定 → ctx.saveSettings() getter。
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { shell } = require('electron');
const C = require('../config');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;


module.exports = function createHandlers(ctx) {
  const { _dataMgmtHandlers, _scheduleExport, _isSanctionedImportPath, _requireNativeConfirm, _importDataFromDir, _invalidateAllCaches, _invalidateSettingsCache, settings, _clearAllData, _quitApp } = ctx;
  return {

  'delete-screenshots'(data) {
    // Alias: renderer calls gallery-delete-screenshots, but external consumers may call delete-screenshots
    return _dataMgmtHandlers['gallery-delete-screenshots'](data);
  },
  'get-time-offset'() {
    // Cross-process time sync fallback: preload.js retries via this command when the
    // initial 'time-sync' push event is missed. Return main-process Date.now();
    // preload computes offset = mainTime - rendererNow.
    return { ok: true, mainTime: Date.now() };
  },
  'open-url'(data) {
    if (data?.url) {
      try {
        const u = new URL(data.url);
        if (!['http:','https:'].includes(u.protocol)) return { ok: false, reason: 'protocol_not_allowed' };
        const allowedDomains = ['open.bigmodel.cn', 'bailian.console.aliyun.com', 'github.com', 'www.github.com', 'www.bigmodel.cn'];
        if (!allowedDomains.some(d => u.hostname === d)) return { ok: false, reason: 'domain_not_allowed' };
        // Open the normalized, allowlisted URL (u.href) — not the raw renderer string — so the
        // OS opens exactly what was validated, with no divergence (encoded control chars, trailing dots).
        // No HEAD redirect to prevent open-redirect attacks.
        shell.openExternal(u.href);
      } catch (e) { console.warn('[open-external] invalid URL:', _safeErrMsg(e)); return { ok: false, reason: 'invalid_url' }; }
    }
    return { ok: true };
  },
  async 'clear-all-data'() { return _clearAllData(); },

  quit() { _quitApp(); return { ok: true }; },
  async 'set-export-schedule'(data) {
    settings.exportSchedule = settings.exportSchedule || {};
    if (data?.schedule !== undefined) settings.exportSchedule.schedule = data.schedule;
    // [boundary] Only persist a well-formed HH:mm time; a malformed value would make
    // _msUntilTime return NaN and _scheduleExport fire in a tight loop.
    if (data?.exportTime !== undefined && /^\d{1,2}:\d{2}$/.test(String(data.exportTime))) settings.exportSchedule.exportTime = data.exportTime;
    if (data?.enabled !== undefined) settings.exportSchedule.enabled = !!data.enabled;
    else if (data?.schedule !== undefined) settings.exportSchedule.enabled = (data.schedule !== 'none');
    // R18：format 白名单——与 exportTime 正则同等的健壮性防护。畸形 format（手改/损坏导入）若被持久化，
    // 调度导出 expFmt 会穿过所有命名分支落入 legacy ZIP 块（静默产出 ZIP 而非配置格式），且 DOM 下拉
    // 无匹配 option 变空白。UI 下拉与导入路径都经此单一咽喉点，非法值一律拒绝。
    if (data?.format !== undefined && ['xlsx', 'csv', 'json', 'pdf', 'zip', 'images'].indexOf(data.format) >= 0) settings.exportSchedule.format = data.format;
    // R17：存储态恒一致兜底——enabled===false 时强制 schedule:'none'（否则 enabled:false+schedule:'daily'
    // 的旧/手改设置残留 'daily'，导入路径 DOM 回显每日、用户改格式重派 daily 静默开启自动导出）
    if (!settings.exportSchedule.enabled) settings.exportSchedule.schedule = 'none';
    _invalidateSettingsCache(); await ctx.saveSettings();
    _scheduleExport();
    return { ok: true };
  },
  'get-export-schedule'() {
    // R16：默认 schedule:'none' + enabled===false 时规范化强制 schedule:'none'——兜底手改 settings.json
    // 的不一致状态（如 enabled:false 却残留 schedule:'daily'），杜绝 renderer 误显示『每日』并意外开启导出。
    const es = settings.exportSchedule || { enabled: false, schedule: 'none', exportTime: '02:00', format: 'json' };
    if (!es.enabled) return Object.assign({}, es, { schedule: 'none' });
    return es;
  },
  async 'list-import-snapshots'() {
    try {
      const tmpDir = os.tmpdir();
      const entries = await fsp.readdir(tmpDir);
      const snapshots = [];
      for (const e of entries) {
        if (!e.startsWith('ssa-pre-restore-snapshot-')) continue;
        const snapPath = path.join(tmpDir, e);
        try {
          if (!(await fsp.stat(snapPath)).isDirectory()) continue;
          // Parse timestamp from name
          const tsStr = e.replace('ssa-pre-restore-snapshot-', '');
          const ts = parseInt(tsStr, 10);
          // Count files for summary
          let fileCount = 0;
          const countFiles = async (dir) => {
            try {
              const items = await fsp.readdir(dir);
              for (const item of items) {
                const itemPath = path.join(dir, item);
                try { if ((await fsp.stat(itemPath)).isDirectory()) await countFiles(itemPath); else fileCount++; }  catch (e) { console.warn("[snapshot-count] item stat failed", _safeErrMsg(e)); }
              }
            } catch (e) { console.warn("[snapshot-count] dir readdir failed", _safeErrMsg(e)); }
          };
          await countFiles(snapPath);
          snapshots.push({
            name: e,
            path: snapPath,
            createdAt: ts || 0,
            dateLabel: ts ? new Date(ts).toLocaleString('zh-CN') : 'unknown',
            fileCount
          });
        } catch (e) { console.warn("[snapshot-count] pre-restore snapshot file walk failed", _safeErrMsg(e)); }
      }
      snapshots.sort((a, b) => b.createdAt - a.createdAt);
      return { ok: true, snapshots };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },
  async 'restore-from-snapshot'(data) {
    const snapPath = data?.snapshotPath;
    if (!snapPath) return { ok: false, reason: 'snapshot_path_required' };
    // [security] Only restore from the app's own snapshot list: list-import-snapshots enumerates
    // exactly ssa-pre-restore-snapshot-* dirs under os.tmpdir(). An arbitrary renderer-supplied
    // snapshotPath (path traversal → import from any directory) is refused.
    if (!_isSanctionedImportPath(snapPath) || !path.basename(snapPath).startsWith('ssa-pre-restore-snapshot-')) {
      return { ok: false, reason: 'untrusted_snapshot_path' };
    }
    // [auth] Native main-process confirmation: restore-from-snapshot overwrites current
    // screenshots/summaries/diaries and, via the snapshot's settings.json, can redirect the data
    // root (bypassing the set-data-dir gate). Block renderer-initiated rollback without explicit
    // main-process approval. Uses win state only, not renderer flags.
    if (!(await _requireNativeConfirm('安全确认',
      '将从快照恢复数据并覆盖当前截图、总结与日记',
      '恢复操作会从指定快照路径读取数据并覆盖当前数据目录内容，且快照中的设置可能切换数据根目录。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }
    try {
      if (!fs.existsSync(snapPath)) return { ok: false, reason: 'snapshot_not_found' };
      // Create backup of current data before rolling back
      const preRollbackPath = path.join(os.tmpdir(), 'ssa-pre-rollback-' + Date.now());
      await fsp.mkdir(preRollbackPath, { recursive: true });
      // Copy current data to pre-rollback
      const copyDir = async (src, dest) => {
        await fsp.mkdir(dest, { recursive: true });
        const items = await fsp.readdir(src);
        for (const item of items) {
          const s = path.join(src, item);
          const d = path.join(dest, item);
          try {
            if ((await fsp.stat(s)).isDirectory()) await copyDir(s, d);
            else await fsp.copyFile(s, d);
          } catch (e) { console.warn("[restore] pre-rollback copy failed", _safeErrMsg(e)); }
        }
      };
      // Save current state as rollback point
      if (fs.existsSync(C.ROOT)) await copyDir(C.ROOT, path.join(preRollbackPath, 'screenshots'));
      if (fs.existsSync(C.SUMM_DIR)) await copyDir(C.SUMM_DIR, path.join(preRollbackPath, 'summaries'));
      if (fs.existsSync(C.DIARY_DIR)) await copyDir(C.DIARY_DIR, path.join(preRollbackPath, 'diaries'));
      // Restore snapshot with strategy: 'overwrite'
      // [fix] skipSnapshot: the pre-rollback copy above (ssa-pre-rollback-*) already captures the
      // current data, so skip the redundant internal ssa-pre-restore-snapshot-* snapshot — it would
      // otherwise be left behind (never cleaned on this path) and pollute the snapshot restore list.
      const importResult = await _importDataFromDir(snapPath, {
        dateStart: null,
        dateEnd: null,
        filterScreenshots: true,
        filterSummaries: true,
        filterDiaries: true,
        strategy: 'overwrite',
        skipSnapshot: true
      });
      _invalidateAllCaches();
      // [fix] The pre-rollback backup is only a mid-restore safety net: after a successful restore
      // the current data has been deliberately overwritten, so remove the full temp copy — otherwise
      // every snapshot restore permanently leaks a copy of the user's data in os.tmpdir() (no IPC/UI
      // path can list or restore ssa-pre-rollback-*). Kept only on a thrown mid-restore failure, where
      // the outer catch returns without reaching this cleanup.
      try { await fsp.rm(preRollbackPath, { recursive: true, force: true }); }
      catch (e) { console.warn('[restore-from-snapshot] pre-rollback cleanup failed', _safeErrMsg(e)); }
      // [fix] Don't leak the (always null when skipSnapshot) internal snapshotPath into the IPC
      // return object — it is not a restore point and must not appear in the snapshot list UI.
      const { snapshotPath: _unusedSnapshotPath, ...rest } = importResult;
      return { ok: true, ...rest };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },
  // ██ Certificate fingerprint trust IPC handlers (defined for external integration; stripped from dispatch table) ██
  // 'get-pending-fingerprints'() — Returns { fingerprints } from C.getPendingFingerprints()
  // 'trust-pending-fingerprint'(data) — Trusts a pending cert fingerprint for hostname; persists to settings
  // 'reject-pending-fingerprint'(data) — Rejects a pending cert fingerprint for hostname
  // 'get-trusted-fingerprints'() — Returns { fingerprints } from _loadTrustedFingerprints()
  // 'clear-trusted-fingerprint'(data) — Removes a trusted fingerprint for data.hostname from settings

  };
};
