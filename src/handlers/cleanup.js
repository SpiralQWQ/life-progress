// handlers/cleanup.js — 数据清理 (P1) IPC handlers
// 高风险专项拆分：从 main.js _cleanupHandlers 拆出（ctx 注入 settings/saveSettings 等）
const C = require('../config');
const E = require('../engine');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { app } = require('electron');


module.exports = function createHandlers(ctx) {
  const { settings, saveSettings, _invalidateSettingsCache, _invalidateDirCache, getCachedDataDates, getCachedDateDirs, _extractZip, _compressToZip, _removeRecordsForFiles, _invalidateAllCaches, _dateCache, loadAllSummaries } = ctx;
  return {

  async 'set-cleanup-policy'(data) {
    const days = Math.max(1, parseInt(data?.retentionDays, 10) || settings.cleanupRetentionDays || C.CLEANUP_RETENTION_DAYS);
    settings.cleanupRetentionDays = days;
    settings.cleanupStrategy = data?.strategy || settings.cleanupStrategy || C.CLEANUP_STRATEGY;
    settings.cleanupSchedule = data?.schedule || settings.cleanupSchedule || C.CLEANUP_SCHEDULE;
    if (data?.cleanupTime !== undefined) {
      // [boundary] Only persist a well-formed HH:mm time; a malformed value would make
      // _msUntilTime return NaN and _scheduleCleanup fire in a tight loop.
      if (/^\d{1,2}:\d{2}$/.test(String(data.cleanupTime))) settings.cleanupTime = data.cleanupTime;
    }
    settings.cleanupTime = settings.cleanupTime || C.CLEANUP_TIME;
    C.setCleanupRetentionDays(days);
    C.setCleanupStrategy(settings.cleanupStrategy);
    C.setCleanupSchedule(settings.cleanupSchedule);
    C.setCleanupTime(settings.cleanupTime);
    if (data?.cleanupPollInterval != null) {
      const mins = Math.max(1, parseInt(data.cleanupPollInterval, 10) || 1);
      C.setCleanupPollMsOverride(mins * 60000);
      settings.cleanupPollInterval = mins;
    }
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'apply-cleanup'(data) {
    try {
      const retentionDays = settings.cleanupRetentionDays != null ? settings.cleanupRetentionDays : C.CLEANUP_RETENTION_DAYS;
      const cutoff = Date.now() - retentionDays * E.MS_PER_DAY;
      // Force fresh directory scan (bypass TTL cache) to prevent stale PNG list from
      // missing recently-added files and leaving orphaned data.json records behind.
      _invalidateDirCache();
      const allDates = await getCachedDataDates();
      let deleted = 0, failed = 0, cleanedRecords = 0, deletedSumm = 0, deletedDiary = 0;
      // Read the persisted cleanup strategy; 'compress' = pack the day's hour dirs
      // into <desktop>/SSA_压缩归档/<dk>_screenshots.zip (the discoverable day-level
      // name listCompressedArchives/findCompressedArchive recognize) before deleting
      // the original PNGs (never delete outright). 'delete' (default) keeps the
      // original hard-delete behavior.
      const cleanupStrategy = settings.cleanupStrategy || C.CLEANUP_STRATEGY;
      for (const dk of allDates) {
        const d = new Date(dk + 'T12:00:00');
        if (d.getTime() >= cutoff) continue;
        const dirs = await getCachedDateDirs(dk);
        // In compress mode, pack the day's hour dirs into a single day-level archive
        // named <dk>_screenshots.zip — the same naming compress-date-data and the
        // archive-discovery machinery (listCompressedArchives / findCompressedArchive)
        // recognize — BEFORE unlinking any PNG, so a compressed day stays restorable,
        // exportable and browsable instead of being orphaned on disk. If archiving the
        // day fails, skip deleting that day's PNGs entirely (never lose data).
        if (cleanupStrategy === 'compress') {
          const pngDirs = dirs.filter(d => d.pngs.length > 0);
          if (pngDirs.length > 0) {
            const archiveDir = path.join(app.getPath('desktop'), 'SSA_压缩归档');
            await fsp.mkdir(archiveDir, { recursive: true });
            const zipPath = path.join(archiveDir, dk + '_screenshots.zip');
            let staged = null, tmpZip = null;
            try {
              // Stage each hour dir under a temp parent so archive.directory(staging, false)
              // keeps each hour's <hour>/ sub-structure inside the zip.
              staged = await fsp.mkdtemp(path.join(os.tmpdir(), 'ssa-cleanup-'));
              // Data-loss guard: if a day-level archive already exists (from a prior compress run on
              // this date), merge its entries into staging BEFORE copying the day's current PNGs.
              // The existing zip holds the only remaining copies of screenshots deleted from disk on
              // an earlier cleanup; overwriting it blindly (as _compressToZip would) would destroy
              // them when new PNGs are re-imported into an already-compressed date.
              if (fs.existsSync(zipPath)) {
                await _extractZip(zipPath, staged);
              }
              for (const d of pngDirs) {
                await fsp.cp(d.path, path.join(staged, path.basename(d.path)), { recursive: true });
              }
              // Write to a temp path in the same archive dir, then atomically rename over the old
              // archive. _compressToZip opens a write stream (truncating the target) and unlinks it
              // on error; targeting the existing zip directly would destroy the only remaining copies
              // of previously-archived screenshots if the merged re-compression failed mid-write.
              tmpZip = zipPath + '.tmp';
              await _compressToZip(staged, tmpZip);
              await fsp.rename(tmpZip, zipPath);
            } catch (e) {
              console.warn('[apply-cleanup] compress failed, skipping delete:', _safeErrMsg(e));
              failed++;
              continue;
            } finally {
              if (staged) { try { await fsp.rm(staged, { recursive: true, force: true }); } catch (e) { console.warn('[apply-cleanup] staging cleanup:', _safeErrMsg(e)); } }
              if (tmpZip) { try { await fsp.rm(tmpZip, { recursive: true, force: true }); } catch (e) { console.warn('[apply-cleanup] tmp zip cleanup:', _safeErrMsg(e)); } }
            }
          }
        }
        // Track only successfully-deleted PNGs so data.json cleanup matches exactly
        const actuallyDeleted = [];
        for (const dir of dirs) {
          for (const p of dir.pngs) {
            try { await fsp.unlink(p); deleted++; actuallyDeleted.push(p); } catch (e) { console.warn('[apply-cleanup] unlink failed:', _safeErrMsg(e)); failed++; }
          }
        }
        // Purge data.json entries only for actually-deleted PNGs
        if (actuallyDeleted.length > 0) {
          for (const dir of dirs) {
            const dataJsonPath = path.join(dir.path, 'data.json');
            try {
              cleanedRecords += await _removeRecordsForFiles(dataJsonPath, actuallyDeleted);
            } catch (e) { console.warn('[apply-cleanup] data.json cleanup:', _safeErrMsg(e)); }
          }
        }
        // Summary/diary files are only purged in delete mode; in compress mode they
        // stay in place so the archived day still resolves summaries/diaries.
        if (cleanupStrategy === 'delete') {
          // Delete stale summary file for old dates
          const summPath = path.join(C.SUMM_DIR, dk + '.json');
          try { if (await fsp.access(summPath).then(() => true).catch(() => false)) { await fsp.unlink(summPath); deletedSumm++; } } catch (e) { console.warn('[apply-cleanup] summary delete:', _safeErrMsg(e)); }
          // Delete stale diary file for old dates
          const diaryPath = path.join(C.DIARY_DIR, dk + '.json');
          try { if (await fsp.access(diaryPath).then(() => true).catch(() => false)) { await fsp.unlink(diaryPath); deletedDiary++; } } catch (e) { console.warn('[apply-cleanup] diary delete:', _safeErrMsg(e)); }
        }
      }
      _invalidateAllCaches();
      // Deleted SUMM_DIR/DIARY_DIR entries and deep subdirectory files don't change C.ROOT's mtime,
      // so the getCachedDataDates root-mtime fast path would keep extending TTL and leak removed
      // dates into get-data-dates / calendar / export pickers. Reset the date cache like delete-date-files.
      _dateCache.data = null; _dateCache.ts = 0; S._dateCacheRootMtime = 0; S._dateCacheInFlight = null;
      // Reload in-memory summaries from disk so stale summary references (for dates
      // whose summary files were just deleted) are cleared from the UI.
      await loadAllSummaries().catch(e => console.warn('[apply-cleanup] loadAllSummaries refresh failed:', _safeErrMsg(e)));
      return { ok: true, deleted, failed, cleanedRecords, deletedSummaries: deletedSumm, deletedDiaries: deletedDiary };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },
    async 'set-cleanup-poll-interval'(data) {
    const minutes = Math.max(1, parseInt(data?.minutes, 10) || 1);
    C.setCleanupPollMsOverride(minutes * 60000);
    settings.cleanupPollInterval = minutes;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },

  };
};
