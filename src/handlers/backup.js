// handlers/backup.js — 备份/还原 (P1) IPC handlers
// 高风险专项拆分：从 main.js _backupHandlers 拆出（工厂 + ctx 注入）
// 函数引用与稳定对象（settings/INTEGRITY_ISSUES_MAX）直接注入；
// saveSettings 可变绑定（防抖包装重赋值）→ ctx.saveSettings() getter 实时取；
// win 经 ctx.run accessor 惰性取值（select-backup-dir 用）。
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { dialog } = require('electron');
const C = require('../config');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const DATA = require('../services').dataAccess; // P3 下沉：sha256Stream 等数据访问
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量）


module.exports = function createHandlers(ctx) {
  const { settings, _isSanctionedImportPath, _scanImportDir, _isSanctionedZipPath, _extractZip, _msUntilTime, _redactHistoryForRenderer, _redactCloudEndpoint, _scheduleBackup, _computeStorageStats, _makeContainmentCheck, _importDataFromDir, INTEGRITY_ISSUES_MAX, _invalidateSettingsCache, _requireNativeConfirm, run } = ctx;
  return {

    async 'restore-preview'(data) {
    const { filePath } = data || {};
    if (!filePath) return { ok: false, reason: '文件路径缺失' };
    if (!fs.existsSync(filePath)) return { ok: false, reason: '文件不存在' };
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      // [security] Reject arbitrary renderer-supplied dir path (path traversal): only honor paths
      // deriving from the app's own state (backup session under backupDir / main-process temp dir).
      if (!_isSanctionedImportPath(filePath)) return { ok: false, reason: 'untrusted_path' };
      const strategy = data?.strategy || 'skip';
      const dateStart = data?.dateStart || null;
      const dateEnd = data?.dateEnd || null;
      return await _scanImportDir(filePath, strategy, dateStart, dateEnd);
    } else if (filePath.endsWith('.zip') || filePath.endsWith('.enc.zip')) {
      // [security] ZIP branch also accepts the app's own export archives (userData and the desktop
      // SSA_压缩归档 folder, where compress-date-data writes date-archive zips) via _isSanctionedZipPath.
      if (!_isSanctionedZipPath(filePath)) return { ok: false, reason: 'untrusted_path' };
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-preview-'));
      try {
        fs.mkdirSync(tmpBase, { recursive: true });
        await _extractZip(filePath, tmpBase);
        const strategy = data?.strategy || 'skip';
        const dateStart = data?.dateStart || null;
        const dateEnd = data?.dateEnd || null;
        return await _scanImportDir(tmpBase, strategy, dateStart, dateEnd);
      } finally {
        try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[import] failed to remove temp dir", _safeErrMsg(e)); }
      }
    }
    return { ok: false, reason: '不支持的文件类型' };
  },

      async 'select-backup-dir'(data) {
    const w = run.win;
    if (!w) return { ok: false, reason: 'no_window' };
    const result = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择备份存放目录' });
    if (result.canceled || !result.filePaths.length) return { ok: false, reason: 'canceled' };
    const dir = result.filePaths[0];
    settings.backupDir = dir;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true, path: dir };
  },
  // Programmatic setter so a settings import can round-trip backupDir without a dialog.
  // Validates the supplied path before persisting; rejects data-root / summaries / diaries.
  async 'set-backup-dir'(data) {
    const dir = data?.path;
    if (!dir || typeof dir !== 'string') return { ok: false, reason: 'no_path' };
    const resolved = path.resolve(dir);
    if (!fs.existsSync(resolved)) return { ok: false, reason: 'not_exists' };
    if (!fs.statSync(resolved).isDirectory()) return { ok: false, reason: 'not_directory' };
    if (path.resolve(resolved) === path.resolve(C.ROOT)) return { ok: false, reason: 'is_data_root' };
    for (const reserved of [C.SUMM_DIR, C.DIARY_DIR]) {
      if (path.resolve(resolved) === path.resolve(reserved)) return { ok: false, reason: 'reserved_dir' };
    }
    // [auth] Native main-process confirmation before redirecting the backup base: settings.backupDir
    // is the sanctioned base that _isSanctionedImportPath (restore-preview / browse-backup-dir /
    // get-restore-points / restore-backup-files) trusts. Ungated, a compromised renderer could point
    // the backup base at an arbitrary directory and read date-pattern files out of it. Uses win state
    // only, mirroring the set-data-dir gate; a compromised renderer cannot satisfy a native dialog.
    if (!(await _requireNativeConfirm('安全确认',
      '更改备份目录后，备份浏览/还原将读写该目录下的文件',
      '请确认目标目录是可信的本地备份目录。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }
    settings.backupDir = resolved;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true, path: resolved };
  },
  'get-backup-config'() {
    // Compute ms until next backup for UI display
    let nextBackupMs = 0;
    const bSchedule = settings.backupSchedule || 'none';
    if (bSchedule !== 'none' && settings.backupDir) {
      const bTime = settings.backupTime || '02:00';
      nextBackupMs = _msUntilTime(bTime);
    }
    return {
      backupDir: settings.backupDir || '',
      schedule: bSchedule,
      backupTime: settings.backupTime || '02:00',
      retentionDays: settings.backupRetentionDays || 0,
      encrypt: settings.backupEncrypt || false,
      pollInterval: Number(settings.backupPollInterval) || 60,
      backupHistory: _redactHistoryForRenderer((settings.backupHistory || []).slice(0, 20)),
      nextBackupMs: nextBackupMs,
      backupExcludePatterns: settings.backupExcludePatterns || '',
      // Merged: export history + cloud backup settings — single IPC refresh (redundant-ipc)
      history: _redactHistoryForRenderer((settings.exportHistory || []).slice(0, 5)),
      cloud: {
        endpoint: _redactCloudEndpoint(settings.backupCloudEndpoint),
        enabled: settings.cloudBackupEnabled || false
      }
    };
  },
  async 'get-backup-size'() {
    const backupDir = settings.backupDir;
    if (!backupDir || !fs.existsSync(backupDir)) return { ok: true, size: 0 };
    try {
      let total = 0;
      const walk = async (d) => {
        const items = await fsp.readdir(d);
        for (const f of items) {
          const p = path.join(d, f);
          try { const s = await fsp.stat(p); if (s.isDirectory()) await walk(p); else total += s.size; }  catch (e) { console.warn("[backup-size] file stat failed", _safeErrMsg(e)); }
        }
      };
      await walk(backupDir);
      return { ok: true, size: total };
    } catch (e) { console.warn('[get-backup-size] walk failed:', _safeErrMsg(e)); return { ok: true, size: 0 }; }
  },
  async 'estimate-backup-size'() {
    // Estimate how much space a fresh full backup would consume. Must mirror the actual
    // copy set in the backup handler (~3160-3434): PNGs, per-hour data.json, .bak/.overflow
    // recoverable copies, compressed archives/*.zip, summaries, diaries, audit-config.jsonl,
    // plus the small settings.json / config-snapshot.json / manifest.json metadata files.
    // Omitting data.json / recoverable / archives / audit previously undercounted the UI
    // estimate and made the disk-space pre-check in the backup handler misleading.
    const stats = await _computeStorageStats();
    const b = (o, k) => (o?.[k]?.size) || 0;
    const c = (o, k) => (o?.[k]?.count) || 0;
    const totalSize = b(stats, 'screenshots') + b(stats, 'summaries') + b(stats, 'diaries') +
      b(stats, 'dataJson') + b(stats, 'recoverable') + b(stats, 'compressed') + b(stats, 'audit');
    const fileCount = c(stats, 'screenshots') + c(stats, 'summaries') + c(stats, 'diaries') +
      c(stats, 'dataJson') + c(stats, 'recoverable') + c(stats, 'compressed') + c(stats, 'audit');
    // Small on-disk metadata files not covered by computeStorageStats (sizes unknown
    // ahead of time — conservative constants so the estimate never under-reports).
    const METADATA_BYTES = 8192;
    return { ok: true, estimatedSize: totalSize + METADATA_BYTES, fileCount: fileCount + 3 };
  },

  async 'set-backup-schedule'(data) {
    settings.backupSchedule = data?.schedule || 'none';
    if (data?.backupTime) {
      // [boundary] Only persist a well-formed HH:mm time; a malformed value would make
      // _msUntilTime return NaN and _scheduleBackup fire in a tight loop.
      if (/^\d{1,2}:\d{2}$/.test(String(data.backupTime))) settings.backupTime = data.backupTime;
    }
    _invalidateSettingsCache(); await ctx.saveSettings();
    _scheduleBackup();
    return { ok: true };
  },
  async 'set-backup-retention'(data) {
    settings.backupRetentionDays = Math.max(0, parseInt(data?.days, 10) || 0);
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-backup-exclude-patterns'(data) {
    settings.backupExcludePatterns = (data?.patterns || '').trim();
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true, patterns: settings.backupExcludePatterns };
  },
  async 'set-backup-poll-interval'(data) {
    const minutes = Math.max(5, parseInt(data?.minutes, 10) || 60);
    C.setBackupPollMsOverride(minutes * 60000);
    settings.backupPollInterval = minutes;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'verify-backup-integrity'() {
    const backupDir = settings.backupDir;
    if (!backupDir) return { ok: true, valid: false, fileCount: 0, dateCount: 0 };
    try { await fsp.access(backupDir); } catch { return { ok: true, valid: false, fileCount: 0, dateCount: 0 }; }
    try {
      let fileCount = 0, dateCount = 0, errorCount = 0;
      const errors = [];
      const entries = await fsp.readdir(backupDir);
      // [enc-zip] Run the SAME integrity walk over plaintext session dirs and standalone
      // encrypted (*.enc.zip) sessions. When 备份加密 is enabled the local backup keeps
      // ONLY the encrypted zip (the plaintext session dir is deleted), so without this
      // branch the walker would find zero directories and report a false valid:true with
      // 0 files verified. Extract the zip to a temp dir, verify its plaintext payload,
      // then delete the temp dir.
      const verifySession = async (root) => {
        dateCount++;
        const walkDir = async (d) => {
          try {
            const items = await fsp.readdir(d);
            for (const f of items) {
              const fp = path.join(d, f);
              try {
                const s = await fsp.stat(fp);
                if (s.isDirectory()) { await walkDir(fp); continue; }
                fileCount++;
                // Validate PNG files: check magic bytes
                if (f.endsWith('.png')) {
                  const fd = await fsp.open(fp, 'r');
                  try {
                    const buf = Buffer.alloc(8);
                    await fd.read(buf, 0, 8, 0);
                    if (buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a' &&
                        buf.slice(0, 4).toString('hex') !== '89504e47') {
                      errors.push('损坏的PNG: ' + fp);
                      errorCount++;
                    }
                  } finally { await fd.close(); }
                }
                // Validate JSON files: try to parse
                if (f.endsWith('.json') && f !== 'manifest.json') {
                  const raw = await fsp.readFile(fp, 'utf-8');
                  try { JSON.parse(raw); } catch (e) {
                    console.warn('[verify-backup] corrupt JSON:', _safeErrMsg(e));
                    errors.push('损坏的JSON: ' + fp);
                    errorCount++;
                  }
                }
              } catch (e) { console.warn('[verify-backup] file access error:', _safeErrMsg(e)); errorCount++; }
            }
          } catch (e) { console.warn('[verify-backup] walkDir error:', _safeErrMsg(e)); errorCount++; }
        };
        await walkDir(root);
        // [10] Verify SHA-256 checksums against manifest.json if present
        const manifestPath = path.join(root, 'manifest.json');
        let manifestExists = false;
        try { await fsp.access(manifestPath); manifestExists = true; } catch { /* manifest not found, skip */ }
        if (manifestExists) {
          try {
            const manifestRaw = await fsp.readFile(manifestPath, 'utf-8');
            const manifest = JSON.parse(manifestRaw);
            if (manifest.files && Array.isArray(manifest.files)) {
              const manifestContained = _makeContainmentCheck(root);
              for (const mf of manifest.files) {
                let targetPath;
                try { targetPath = manifestContained(path.join(root, mf.path)); } catch { continue; }
                let targetExists = false;
                try { await fsp.access(targetPath); targetExists = true; } catch { /* file missing */ }
                if (!targetExists) {
                  errors.push('Manifest引用的文件缺失: ' + mf.path);
                  errorCount++;
                  continue;
                }
                const actualHash = await DATA.sha256Stream(targetPath);
                if (actualHash !== mf.sha256) {
                  errors.push('SHA-256校验失败: ' + mf.path + ' (期望 ' + mf.sha256 + ', 实际 ' + actualHash + ')');
                  errorCount++;
                }
              }
            }
          } catch (e) {
            errors.push('manifest.json读取或解析失败: ' + path.basename(root) + ' - ' + _safeErrMsg(e));
            errorCount++;
          }
        }
      };
      for (const e of entries) {
        const p = path.join(backupDir, e);
        let tmpRoot = null;
        try {
          const s = await fsp.stat(p);
          if (s.isDirectory()) {
            await verifySession(p);
          } else if (/[.]enc[.]zip$/i.test(e)) {
            tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-verify-'));
            await _extractZip(p, tmpRoot);
            await verifySession(tmpRoot);
          }
        } catch { /* skip unreadable / non-backup entries */ }
        finally { if (tmpRoot) try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (de) { console.warn('[verify-backup] temp dir cleanup:', _safeErrMsg(de)); } }
      }
      const valid = errorCount === 0;
      return { ok: true, valid, fileCount, dateCount, errorCount, errors: errors.slice(0, INTEGRITY_ISSUES_MAX) };
    } catch (e) { console.warn('[verify-backup] outer error:', _safeErrMsg(e)); return { ok: true, valid: false, fileCount: 0, dateCount: 0 }; }
  },
  async 'restore-backup-files'(data) {
    const { files, dayKey } = data || {};
    if (!Array.isArray(files) || !files.length) return { ok: false, reason: 'files array required' };
    if (!dayKey || !DATE_RE.test(dayKey)) return { ok: false, reason: 'valid dayKey required' };
    const backupDir = settings.backupDir;
    if (!backupDir || !fs.existsSync(backupDir)) return { ok: false, reason: 'backup_dir_not_configured' };
    try {
      const entries = await fsp.readdir(backupDir, { withFileTypes: true });
      // [+security] Merge from encrypted single-file sessions (*.enc.zip) as well as plaintext
      // session dirs: when "备份加密" is enabled the local backup keeps ONLY the encrypted zip,
      // so restore-backup-files must decrypt each such session before searching/importing.
      const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse();
      const encZips = entries.filter(e => e.isFile() && /[.]enc[.]zip$/i.test(e.name)).map(e => e.name).sort().reverse();
      if (!dirs.length && !encZips.length) return { ok: false, reason: 'no_backup_sessions' };
      // [+fix#2] Merge backup sessions newest→oldest: the newest session is frequently incremental
      // (only files changed since the last full backup) or already zipped away, so the requested
      // files may only exist in older full sessions. Import still-missing files from each older
      // session until every requested filename is found, and surface a warning when nothing matched.
      const monthKey = dayKey.substring(0, 7);
      const isJSONFile = (fn) => /^\d{4}-\d{2}-\d{2}\.json$/.test(fn);
      const sessionHasMissing = async (sessionDir, miss) => {
        let hourDirs = [];
        try { hourDirs = await fsp.readdir(path.join(sessionDir, monthKey)); } catch (e) { hourDirs = []; }
        for (const fn of miss) {
          if (isJSONFile(fn)) {
            if (fs.existsSync(path.join(sessionDir, 'summaries', fn)) || fs.existsSync(path.join(sessionDir, 'diaries', fn))) return true;
            continue;
          }
          for (const hd of hourDirs) {
            if (hd.length < 10 || hd.substring(0, 10) !== dayKey) continue;
            try { if (fs.existsSync(path.join(sessionDir, monthKey, hd, fn))) return true; } catch (e) { /* ignore */ }
          }
        }
        return false;
      };
      const recomputeMissing = () => {
        missing = missing.filter((fn) => {
          if (isJSONFile(fn)) {
            return !(fs.existsSync(path.join(C.SUMM_DIR, fn)) || fs.existsSync(path.join(C.DIARY_DIR, fn)));
          }
          try {
            const hds = fs.readdirSync(path.join(C.ROOT, monthKey));
            for (const hd of hds) {
              if (hd.length < 10 || hd.substring(0, 10) !== dayKey) continue;
              if (fs.existsSync(path.join(C.ROOT, monthKey, hd, fn))) return false;
            }
          } catch (e) { /* ignore */ }
          return true;
        });
      };
      let missing = files.slice();
      const sessions = [];
      let totalSucceeded = 0, totalFailed = 0, totalSkipped = 0;
      let snapshotTaken = false;
      let capturedSnapshotPath = null;
      // Resolve a session entry to a real directory; encrypted .enc.zip files are extracted
      // (auto-decrypted by _extractZip via the 'SSAE' header) into a temp dir cleaned up after
      // each iteration. Returns null on resolve failure.
      const resolveSessionDir = async (name) => {
        const p = path.join(backupDir, name);
        if (!/[.]enc[.]zip$/i.test(name)) return p;
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-rbf-'));
        const extractDir = path.join(tmp, 'extracted');
        try {
          fs.mkdirSync(extractDir, { recursive: true });
          await _extractZip(p, extractDir);
          return extractDir;
        } catch (e) {
          // On failure never leave the temp dir (possibly with partially-decrypted content) on disk
          try { fs.rmSync(tmp, { recursive: true, force: true }); }  catch (e2) { console.warn('[restore-backup-files] resolve tmp cleanup:', _safeErrMsg(e2)); }
          console.warn('[restore-backup-files] encrypted session resolve failed:', _safeErrMsg(e));
          return null;
        }
      };
      for (const dirName of dirs.concat(encZips).sort().reverse()) {
        if (missing.length === 0) break;
        const isEnc = /[.]enc[.]zip$/i.test(dirName);
        const sessionDir = isEnc ? await resolveSessionDir(dirName) : path.join(backupDir, dirName);
        if (!sessionDir) continue;
        try {
          if (!(await sessionHasMissing(sessionDir, missing))) continue;
          const importResult = await _importDataFromDir(sessionDir, {
            dateStart: dayKey, dateEnd: dayKey,
            filterScreenshots: true, filterSummaries: true, filterDiaries: true,
            // [data-restore] File-level restore must only bring back the requested missing
            // screenshot/summary/diary files. _importDataFromDir defaults filterSettings/filterArchives
            // to true (settings.json + config-snapshot.json apply at 2021-2106, archives at 2010-2018),
            // which would otherwise clobber the user's live schedule/retention/appearance/provider/
            // cleanup config and import that day's archives as a side effect. Pin both off here.
            filterSettings: false, filterArchives: false,
            strategy: 'overwrite',
            filenames: missing,
            // [data-loss] Restore each requested PNG together with the per-hour data.json records
            // that hold its analysis text: data.json files are not in the missing whitelist, so
            // without this the restored screenshots show '(分析文本丢失)'. dataJsonForFilenames
            // makes _importDataFromDir merge the matching hour dirs' data.json by image key.
            dataJsonForFilenames: missing.filter(fn => typeof fn === 'string' && /\.png$/i.test(fn)),
            skipSnapshot: snapshotTaken // rollback snapshot only needed once across merged sessions
          });
          if (importResult._validationError) {
            // User cancelled the rollback-safety warning (snapshot blocked on overwrite/merge).
            // Abort the entire restore instead of re-prompting for every remaining session
            // (snapshotTaken stays false → the next session would re-show the dialog) and instead
            // of reporting a misleading "0 files restored — files not found" success.
            if (importResult._snapshotCancelled) return { ok: false, reason: importResult._validationError };
            continue;
          }
          snapshotTaken = true;
          // Capture the one internal pre-restore snapshot (only the first session creates one —
          // later sessions pass skipSnapshot:true). It is removed once the WHOLE multi-session
          // restore finishes, so a mid-restore failure still leaves a rollback point in
          // list-import-snapshots instead of deleting it after the first session and leaking the
          // remainder of the operation without any rollback safety.
          if (importResult.snapshotPath) capturedSnapshotPath = importResult.snapshotPath;
          totalSucceeded += importResult.succeeded || 0;
          totalFailed += importResult.failed || 0;
          totalSkipped += importResult.skipped || 0;
          sessions.push({ session: dirName, succeeded: importResult.succeeded || 0, failed: importResult.failed || 0, skipped: importResult.skipped || 0, apiKeyNotIncluded: !!(importResult.apiKeyNotIncluded) });
          recomputeMissing();
        } finally {
          // For encrypted sessions sessionDir is <tmp>/extracted — remove the parent tmp dir too,
          // otherwise an empty ssa-rbf-* directory leaks into the OS temp folder on every restore
          if (isEnc) { try { fs.rmSync(path.dirname(sessionDir), { recursive: true, force: true }); }  catch (e) { console.warn('[restore-backup-files] temp cleanup:', _safeErrMsg(e)); } }
        }
      }
      const stillMissing = missing;
      // Restore completed (success, or "0 restored" not-found): the internal pre-restore snapshot
      // is no longer needed. On a thrown mid-restore failure the outer catch returns ok:false and
      // the snapshot is deliberately kept so the user can roll back from list-import-snapshots —
      // matching the keep-on-failure semantic of import-date-data-from-dir / restore-encrypted-backup.
      if (capturedSnapshotPath) {
        fsp.rm(capturedSnapshotPath, { recursive: true, force: true }).catch(e => { console.warn('[restore-backup-files] snapshot cleanup failed:', _safeErrMsg(e)); });
      }
      if (totalSucceeded === 0) {
        return {
          ok: true,
          warning: '0 files restored — requested files were not found in any backup session' + (stillMissing.length ? ' (missing: ' + stillMissing.join(', ') + ')' : ''),
          missingFiles: stillMissing,
          summary: { succeeded: 0, failed: totalFailed, skipped: totalSkipped, sessions }
        };
      }
      return { ok: true, missingFiles: stillMissing, summary: { succeeded: totalSucceeded, failed: totalFailed, skipped: totalSkipped, sessions } };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },

  };
};
