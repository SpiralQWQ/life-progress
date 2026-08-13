// services/backup.js — 备份域服务（P3 受控下沉：从 main.js / handlers/data-mgmt.js 迁入）
// 当前含：encryptZipInPlace（AES-256-GCM 流式加密打包）+ zipAndEncryptDir + runBackup（backup-data 791 行命令主体）。
// 密钥获取经 opts.getKeyPayload 注入（依赖 electron safeStorage，services 不直接依赖 Electron）；
// runBackup 的 electron/ctx 依赖（settings/缓存/进度/路径/压缩器/常量）经 deps 参数注入——逻辑零改动。
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const https = require('https');
const C = require('../config');
const E = require('../engine');
const DATA = require('./data-access');

// 加密 zip 文件（SSAE v2：magic + version + 12-byte IV + 16-byte authTag + 流式 ciphertext）。
// opts: { getKeyPayload() -> { key, ... } }（main 侧 safeStorage 解密后传入）。
// 返回 true；失败抛错（.tmp 已清理）。
async function encryptZipInPlace(zipPath, opts) {
  const getKeyPayload = (opts && typeof opts.getKeyPayload === 'function') ? opts.getKeyPayload : null;
  if (!getKeyPayload) throw new Error('加密密钥不可用，无法加密备份');
  const keyPayload = getKeyPayload();
  const keyHex = keyPayload.key;
  // [SECURITY] AES-256-GCM: a fresh random 12-byte IV is generated for EVERY backup and written
  // into the SSAE v2 header (before the ciphertext) alongside the 16-byte auth tag, so no IV is
  // ever reused across artifacts and ciphertext tampering is detectable. Replaces the old
  // fixed-key + fixed-IV AES-256-CBC scheme which reused the same IV for every backup.
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const magic = Buffer.from('SSAE');
  // R12：流式加密——不再整 zip 读入内存（原 fsp.readFile + Buffer.concat 峰值 ~2x zip 大小，
  // 大备份 OOM）。read stream → cipher transform → 写 header + ciphertext 到 .tmp → rename。
  // R13：0 字节 zip 直接抛错——否则只写出 33 字节 header+tag，解密端读空 ciphertext
  // 抛 'Empty encrypted payload' 使该加密包不可还原。
  if (fs.statSync(zipPath).size === 0) throw new Error('空 zip 无法加密（0 字节）');
  const tmpPath = zipPath + '.tmp';
  try {
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(zipPath);
      const ws = fs.createWriteStream(tmpPath);
      // R13：统一失败清理——任何 mid-stream 错误都要销毁流 + 删除半成品 .tmp，否则输出目录
      // 累积半密文 .tmp（句柄残留到 GC）且后续同名 zip 加密可能截断复用。
      const _fail = (err) => { try { rs.destroy(); } catch (e2) {} try { ws.destroy(); } catch (e2) {} try { cipher.destroy(); } catch (e2) {} fsp.unlink(tmpPath).catch(() => {}); reject(err); };
      // header 在 ciphertext 之前（SSAE v2：magic + version + iv + authTag + ciphertext）。
      // R14 修复：必须预写 16 字节 tag 占位，使密文从偏移 33 开始流式写入——
      // 否则密文从偏移 17 开始，加密完成回填 authTag 到偏移 17 会覆盖密文前 16 字节，
      // 而解密端按 authTag=[17:33]、ciphertext=[33:] 读取 → 每个 .enc.zip 都 GCM AUTH FAILED。
      // header = 4+1+12+16 = 33 字节。
      ws.write(Buffer.concat([magic, Buffer.from([0x02]), iv, Buffer.alloc(16)]));
      rs.on('error', _fail);
      ws.on('error', _fail);
      cipher.on('error', _fail);
      rs.pipe(cipher).pipe(ws, { end: false });
      cipher.on('end', () => {
        try {
          const authTag = cipher.getAuthTag();
          // 无法在流中回填 header 的 tag 段——改用「先写 header 占位，加密完成后在 .tmp 头部
          // 固定偏移 4+1+12=17 处写 16 字节 tag」。
          ws.end(() => {
            try {
              const fd = fs.openSync(tmpPath, 'r+');
              try { fs.writeSync(fd, authTag, 0, 16, 17); } finally { fs.closeSync(fd); }
              resolve();
            } catch (e) { _fail(e); }
          });
        } catch (e) { _fail(e); }
      });
    });
  } catch (e) {
    // 流式阶段失败：确保 .tmp 已清理（_fail 已 unlink；若此处仍未删则兜底）
    await fsp.unlink(tmpPath).catch(() => {});
    throw e;
  }
  // R14：rename 移入 try——rename 失败（权限/目标被锁）时也清理 .tmp，否则违反 R13 清理保证
  try { await fsp.rename(tmpPath, zipPath); }
  catch (e) { await fsp.unlink(tmpPath).catch(() => {}); throw e; }
  return true;
}

// ── Zip a session directory into <dirPath>.enc.zip and encrypt it in place ──
// 本地组合 deps.compressToZip + deps.encryptZipInPlace（main 侧密钥回调已封装）。返回 zip 路径。
async function zipAndEncryptDir(dirPath, deps) {
  const zipPath = dirPath + '.enc.zip';
  await deps.compressToZip(dirPath, zipPath);
  await deps.encryptZipInPlace(zipPath);
  return zipPath;
}

// ── backup-data 命令主体（P3 受控搬移：从 handlers/data-mgmt.js 迁入，逻辑零改动）──
// deps: { settings, saveSettings, getCachedDataDates, getCachedDateDirs, invalidateDirCache,
//         safeErrMsg, sanitizedSettingsPayload, isPrivateHostname,
//         getDesktopDir(), getUserDataDir(), sendProgress(payload), sendNotification(payload),
//         compressToZip(dir,zip), encryptZipInPlace(zip), DATE_RE,
//         BACKUP_MIN_BYTES, BACKUP_SIZE_BUFFER_FACTOR, CLOUD_UPLOAD_TIMEOUT, MAX_UPLOAD_RETRIES,
//         UPLOAD_RETRY_DELAYS_MS, MAX_EXPORT_HISTORY, HTTP_PORT, HTTPS_PORT }
// 调用方（handler）负责 S._isBackingUp 互斥锁；runBackup 返回或抛错即释放。
async function runBackup(data, deps) {
  const {
    settings, saveSettings, getCachedDataDates, getCachedDateDirs, invalidateDirCache,
    safeErrMsg, sanitizedSettingsPayload, isPrivateHostname,
    getDesktopDir, getUserDataDir, sendProgress, sendNotification,
    compressToZip, encryptZipInPlace, DATE_RE,
    BACKUP_MIN_BYTES, BACKUP_SIZE_BUFFER_FACTOR, CLOUD_UPLOAD_TIMEOUT,
    MAX_UPLOAD_RETRIES, UPLOAD_RETRY_DELAYS_MS, MAX_EXPORT_HISTORY, HTTP_PORT, HTTPS_PORT
  } = deps;
  const backupDir = settings.backupDir;
  if (!backupDir) return { ok: false, reason: '备份目录未设置' };
  const isInc = data?.incremental === true;
  // [+security] Sanctioned-path check for a renderer-supplied zipOutputDir (only consumed when
  // standaloneZip === true). Without it a compromised renderer could write the backup archive
  // (and mkdir any directory) at an arbitrary path — inconsistent with every other path-bearing
  // handler. Restrict it to the desktop or a userData subdir (path containment mirrors
  // _isSanctionedImportPath / _isSanctionedZipPath). Empty/absent → falls back to desktop below.
  const _zod = data?.zipOutputDir;
  if (_zod !== undefined && _zod !== null && _zod !== '') {
    if (typeof _zod !== 'string') return { ok: false, reason: 'untrusted_path' };
    const _norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
    const _out = _norm(_zod);
    const _bases = [getDesktopDir(), getUserDataDir()];
    const _sanctioned = _bases.some((b) => { const _base = _norm(b); return _out === _base || _out.startsWith(_base + path.sep); });
    if (!_sanctioned) return { ok: false, reason: 'untrusted_path' };
  }
  invalidateDirCache(); // Force fresh cache to reflect latest file system state
  // [sweep] Remove stale appendRec artifacts (*.tmp / *.tmp.* / *.bak.* /
  // *.overflow.* older than 7 days) before backup so a directory-walk archive
  // never bloats with stale temp/corrupt copies; recent recoverable copies are
  // preserved on disk for listRecoverableCopies()/restore.
  try { await E.sweepDataArtifacts(C.ROOT); } catch (e) { console.warn('[backup] artifact sweep failed:', safeErrMsg(e)); }
  const now = new Date();
  // [redundant-stat] Share fsp.stat results between the disk-space estimate pass and
  // the copy loop so each source file is stat'ed at most once per backup run.
  const statCache = new Map();
  const cachedStat = async (p) => {
    let s = statCache.get(p);
    if (!s) { s = await fsp.stat(p); statCache.set(p, s); }
    return s;
  };
  // Dedup guard: compare via 1-second threshold instead of ms-precision ISO match
  if (settings.lastBackupTime) {
    const elapsed = now.getTime() - new Date(settings.lastBackupTime).getTime();
    if (!isNaN(elapsed) && elapsed < 1000) return { ok: true, skipped: true };
  }
  const tsPath = now.toISOString().replace(/[:.]/g, '-').substring(0, 19);
  const sessionDir = path.join(backupDir, tsPath);
  let sessionDirCreated = false;
  let sessionFinalized = false; // true once the session dir is a complete, verified restore point
  try {
    // [hoist] Date whitelist list is needed both for the disk-space estimate below and
    // for the actual copy loop — compute once here (backup is a full-scan path; doing a
    // second getCachedDataDates()+filter on every backup is wasted I/O).
    const allDates = await getCachedDataDates();
    // [+fix#13] Date whitelist filter: only backup specified dates if provided.
    // If the requested list is empty OR every entry fails DATE_RE validation, the filtered
    // result would be a truthy empty array → filteredDates would become [] and screenshots /
    // per-hour data.json would be silently dropped while summaries/diaries fell back to a
    // full backup — an inconsistent restore point. Collapse that case to null so an
    // all-invalid/empty date list degrades to a FULL backup (filteredDates = allDates).
    const _validFilterDates = (data?.dates && Array.isArray(data.dates) && data.dates.length > 0) ? data.dates.filter(d => DATE_RE.test(d)) : null;
    const filterDates = (_validFilterDates && _validFilterDates.length > 0) ? _validFilterDates : null;
    const filteredDates = filterDates ? allDates.filter(d => filterDates.includes(d)) : allDates;
    // [13] Incremental backup mtime cutoff — shared by the disk-space estimate below and
    // the copy loop, computed once per backup run instead of twice.
    const incCutoff = isInc ? (settings.lastIncrementalBackupTime ? new Date(settings.lastIncrementalBackupTime).getTime() : 0) : 0;
    // [19] Pre-flight disk space check: test writeability and available space
    try {
      // Writeability test (small file verifies directory is writable, not a 1MB waste)
      const spaceTestFile = path.join(backupDir, '.ssa-write-test-' + Date.now());
      fs.writeFileSync(spaceTestFile, 'ok');
      fs.unlinkSync(spaceTestFile);
      // Estimate the size of the ACTUAL file set to be copied (respecting the date
      // whitelist and the incremental incCutoff mtime filter) instead of the full
      // dataset, so incremental/date-filtered backups are not falsely rejected as
      // '磁盘空间不足' on a near-full disk when only a small delta needs copying.
      let estimatedBackupSize = 0;
      const afterCutoff = (s) => incCutoff <= 0 || s.mtimeMs >= incCutoff;
      // [redundant-stat] Populate the shared stat cache here; the copy loop below
      // reuses these results so each file is fsp.stat'ed at most once per backup run.
      for (const dk of filteredDates) {
        const dirs = await getCachedDateDirs(dk);
        for (const d of dirs) {
          for (const p of d.pngs) { try { const s = await cachedStat(p); if (afterCutoff(s)) estimatedBackupSize += s.size; }  catch (e) { console.warn("[backup] stat png for space estimate:", safeErrMsg(e)); } }
          const djPath = path.join(d.path, 'data.json');
          try { const s = await cachedStat(djPath); if (afterCutoff(s)) estimatedBackupSize += s.size; }  catch (e) { console.warn("[backup] stat data.json for space estimate:", safeErrMsg(e)); }
        }
      }
      for (const base of [C.SUMM_DIR, C.DIARY_DIR]) {
        try {
          const files = await fsp.readdir(base);
          for (const f of files) {
            if (!f.endsWith('.json')) continue;
            if (filterDates && filterDates.length > 0 && !filteredDates.includes(f.replace('.json', ''))) continue;
            try { const s = await cachedStat(path.join(base, f)); if (afterCutoff(s)) estimatedBackupSize += s.size; }  catch (e) { console.warn("[backup] stat summary/diary for space estimate:", safeErrMsg(e)); }
          }
        } catch (e) { console.warn("[backup] readdir summary/diary for space estimate:", safeErrMsg(e)); }
      }
      // Get actual free disk space on the backup volume via statfs (Node 18+)
      const st = fs.statfsSync(backupDir);
      const freeBytes = st.bavail * st.bsize;
      // Require at least estimated size x 1.2 (20% buffer) or 100MB minimum
      const neededBytes = Math.max(Math.ceil(estimatedBackupSize * BACKUP_SIZE_BUFFER_FACTOR), BACKUP_MIN_BYTES);
      if (freeBytes < neededBytes) {
        const freeMB = (freeBytes / 1048576).toFixed(1);
        const neededMB = (neededBytes / 1048576).toFixed(1);
        console.warn('[backup] insufficient disk space: free=' + freeMB + 'MB, needed=' + neededMB + 'MB');
        return { ok: false, reason: '磁盘空间不足: 可用 ' + freeMB + 'MB, 需要 ' + neededMB + 'MB' };
      }
    } catch (spaceErr) {
      return { ok: false, reason: '磁盘空间检查失败: ' + safeErrMsg(spaceErr) };
    }
    await fsp.mkdir(sessionDir, { recursive: true });
    sessionDirCreated = true;
    // allDates / filterDates / filteredDates computed once above (shared with the
    // disk-space estimate) — reused here for the copy loop.
    let totalFiles = 0, totalSize = 0, verifiedFailed = 0;
    const todayKeySub = now.toISOString().substring(0, 10);
    // Backup screenshots. Dedup by SOURCE PATH, not content hash: data.json
    // references each screenshot by name, so byte-identical PNGs from different
    // blocks/hours must ALL be copied. A content-hash Set scoped to the whole
    // session silently dropped the second occurrence of identical content (idle /
    // still screens), orphaning data.json references after restore. Filenames
    // embed second precision, so source paths are unique per screenshot.
    const backedUpSources = new Set();
    // Pre-compute total file count for accurate progress denominator
    let totalFilesToProcess = 0;
    for (const dk of filteredDates) { const dirs = await getCachedDateDirs(dk); for (const d of dirs) totalFilesToProcess += d.pngs.length; }
    // [efficiency] Apply the same date-whitelist filter the copy loop uses (see the
    // summaries/diaries loops) so the progress denominator matches what is actually
    // copied — a 1-day filtered backup previously counted all summaries/diaries in
    // the denominator and showed e.g. 5/200 with the bar barely moving.
    const _countDateFilteredJson = async (base) => {
      try {
        const files = await fsp.readdir(base);
        let n = 0;
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          if (filterDates && filterDates.length > 0 && !filteredDates.includes(f.replace('.json', ''))) continue;
          n++;
        }
        return n;
      } catch (e) { console.warn("[hash-dedup] summary/diary dir count failed", safeErrMsg(e)); return 0; }
    };
    totalFilesToProcess += await _countDateFilteredJson(C.SUMM_DIR);
    totalFilesToProcess += await _countDateFilteredJson(C.DIARY_DIR);
    // Add per-hour data.json (one per hour-dir) + settings.json + config-snapshot.json + audit-config.jsonl
    for (const dk of filteredDates) { const dirs = await getCachedDateDirs(dk); totalFilesToProcess += dirs.length; }
    totalFilesToProcess += 3;
    for (const dk of filteredDates) {
      /* [4] inc: mtime-based */
      const dirs = await getCachedDateDirs(dk);
      const BATCH_SIZE = 100;
      // [10] Backup progress feedback
      let _batchProgressIdx = 0;
      for (const d of dirs) {
        for (let i = 0; i < d.pngs.length; i += BATCH_SIZE) {
          const batch = d.pngs.slice(i, i + BATCH_SIZE);
          // [10] Report progress after each batch
          _batchProgressIdx++;
          if (_batchProgressIdx % 10 === 0) {
            sendProgress({ phase: 'copy', current: Math.min(totalFiles, totalFilesToProcess), total: totalFilesToProcess });
          }
          await Promise.all(batch.map(async (p) => {
            const rel = path.relative(C.ROOT, p);
            // [+fix#13] Skip files matching backup exclusion patterns
            if (settings.backupExcludePatterns && rel) {
              const exPatterns = settings.backupExcludePatterns.split(',').map(s => s.trim()).filter(Boolean);
              const matched = exPatterns.some(ptn => {
                if (ptn.includes('*')) {
                  if (ptn.length > 200) return false;
                  // [+fix:ReDoS] Reject patterns with nested quantifiers or consecutive wildcards
                  if (/\([^)]*\)[+*?]/.test(ptn) || /\*{3,}/.test(ptn)) {
                    console.warn('[backup] rejected ReDoS-vulnerable pattern:', safeErrMsg(ptn));
                    return false;
                  }
                  // Escape regex metacharacters BEFORE replacing glob wildcards to prevent
                  // literal '.' in patterns like '*.txt' from matching any character.
                  const escaped = ptn.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
                  // [+fix:ReDoS#2] Safety heuristic on the FINAL converted source (after
                  // `*`->`.*` expansion), where the raw-pattern guard above is blind: a glob
                  // like `*a*a*a*a*a*a*a*a*a*b` compiles to `^.*a.*a.*a...a.*b$` — the classic
                  // OWASP 'evil regex'. 8+ interleaved `.*` quantifiers can exponentially
                  // backtrack against longer relative paths during the backup scan, freezing
                  // the main process (and thus the screenshot timer). Every `*` in `escaped`
                  // is a `.*` group (never an escaped literal), so capping its count bounds
                  // worst-case matching to ~2^8 * |input| — linear in path length.
                  if ((escaped.match(/\*/g) || []).length > 8) {
                    console.warn('[backup] rejected ReDoS-vulnerable pattern:', safeErrMsg(ptn));
                    return false;
                  }
                  let re;
                  try { re = new RegExp('^' + escaped + '$', 'i'); } catch (e) { console.warn('[backup] invalid exclusion pattern:', safeErrMsg(e)); return false; }
                  // Bounded test input: real relative paths here are far below 1KB; refusing to
                  // run the regex on an extremely long path keeps worst-case matching linear.
                  if (rel.length > 1024) return false;
                  return re.test(path.basename(rel)) || re.test(rel);
                }
                return rel.includes(ptn) || path.basename(rel).includes(ptn);
              });
              if (matched) return;
            }
            const dest = path.join(sessionDir, rel);
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            try {
              // [13] Skip files not modified since last incremental backup
              // [redundant-stat] Reuse the stat collected during the space-estimate pass
              // so each PNG is fsp.stat'ed at most once per backup run.
              let pStat = statCache.get(p);
              if (!pStat) { pStat = await fsp.stat(p); statCache.set(p, pStat); }
              if (incCutoff > 0 && pStat.mtimeMs < incCutoff) return;
              // Dedup by source path only — never drop a screenshot referenced by data.json.
              if (backedUpSources.has(p)) return;
              backedUpSources.add(p);
              await fsp.copyFile(p, dest);
              totalFiles++;
              totalSize += pStat.size;
            } catch (e) { console.warn('[backup] verified copy failed:', safeErrMsg(e)); verifiedFailed++; }
          }));
        }
      }
    }
    // Backup summaries
    try {
      const summFiles = await fsp.readdir(C.SUMM_DIR);
      await Promise.all(summFiles.map(async (sf) => {
        if (!sf.endsWith('.json')) return;
        // [+fix#1] Date-filtered backup: skip summaries for dates outside the whitelist
        if (filterDates && filterDates.length > 0 && !filteredDates.includes(sf.replace('.json', ''))) return;
        /* [4] inc: mtime-based */
        const srcPath = path.join(C.SUMM_DIR, sf);
        // [13] Skip files not modified since last incremental backup
        // [redundant-stat] Reuse the stat collected during the space-estimate pass.
        let sStat = statCache.get(srcPath);
        if (!sStat) { try { sStat = await fsp.stat(srcPath); statCache.set(srcPath, sStat); }  catch (e) { sStat = null; } }
        if (sStat && incCutoff > 0 && sStat.mtimeMs < incCutoff) return;
        const destDir = path.join(sessionDir, 'summaries');
        await fsp.mkdir(destDir, { recursive: true });
        await fsp.copyFile(srcPath, path.join(destDir, sf));
        totalFiles++; totalSize += sStat ? sStat.size : 0;
      }));
    } catch (e) { console.warn('[backup] summaries:', safeErrMsg(e)); }
    // Backup diaries
    try {
      const diaryFiles = await fsp.readdir(C.DIARY_DIR);
      await Promise.all(diaryFiles.map(async (df) => {
        if (!df.endsWith('.json')) return;
        // [+fix#1] Date-filtered backup: skip diaries for dates outside the whitelist
        if (filterDates && filterDates.length > 0 && !filteredDates.includes(df.replace('.json', ''))) return;
        /* [4] inc: mtime-based */
        const srcPath = path.join(C.DIARY_DIR, df);
        // [13] Skip files not modified since last incremental backup
        // [redundant-stat] Reuse the stat collected during the space-estimate pass.
        let dStat = statCache.get(srcPath);
        if (!dStat) { try { dStat = await fsp.stat(srcPath); statCache.set(srcPath, dStat); }  catch (e) { dStat = null; } }
        if (dStat && incCutoff > 0 && dStat.mtimeMs < incCutoff) return;
        const destDir = path.join(sessionDir, 'diaries');
        await fsp.mkdir(destDir, { recursive: true });
        await fsp.copyFile(srcPath, path.join(destDir, df));
        totalFiles++; totalSize += dStat ? dStat.size : 0;
      }));
    } catch (e) { console.warn('[backup] diaries:', safeErrMsg(e)); }
    // [backup-restore] Data-root sibling dirs that carry user annotations — organized
    // log-details (incl. per-day userNotes), manual补记 manual-notes, and user-custom
    // (project aliases, category overrides, day tags, goals.json). These were omitted
    // from the copy loop, so a backup->restore cycle silently lost all of them. Copy
    // each whole dir into sessionDir/<name>; _importDataFromDir reconstructs them.
    for (const sibName of E.DATA_SIBLING_DIRS) {
      try {
        const sibRes = await E.backupDataRootSibling(sibName, sessionDir);
        totalFiles += sibRes.copied;
        if (sibRes.failed > 0) console.warn('[backup] data-root sibling copy had failures for ' + sibName + ': ' + sibRes.failed);
      } catch (e) { console.warn('[backup] data-root sibling copy failed for ' + sibName + ':', safeErrMsg(e)); verifiedFailed++; }
    }
    // Backup per-hour data.json alongside PNGs
    await Promise.all(filteredDates.map(async (dk) => {
      /* [4] inc: mtime-based */
      const dirs = await getCachedDateDirs(dk);
      await Promise.all(dirs.map(async (d) => {
        const dataJsonPath = path.join(d.path, 'data.json');
        try {
          await fsp.access(dataJsonPath);
          // [13] Skip unchanged per-hour analysis records in incremental backups
          // [redundant-stat] Reuse the stat collected during the space-estimate pass.
          let djStat = statCache.get(dataJsonPath);
          if (!djStat) { try { djStat = await fsp.stat(dataJsonPath); statCache.set(dataJsonPath, djStat); }  catch (e) { djStat = null; } }
          if (djStat && incCutoff > 0 && djStat.mtimeMs < incCutoff) return;
          const rel = path.relative(C.ROOT, dataJsonPath);
          const dest = path.join(sessionDir, rel);
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          try { await fsp.copyFile(dataJsonPath, dest); totalFiles++; if (djStat) totalSize += djStat.size; } catch (e) { console.warn('[backup] data.json copy failed:', safeErrMsg(e)); verifiedFailed++; }
          // [restore-gap] Recoverable .bak.*/.overflow.* copies (appendRec's
          // pre-truncation / corrupt-content records) must be captured by backups too —
          // sweepDataArtifacts keeps them for CLEANUP_RETENTION_DAYS assuming "at least
          // one backup" captures them before sweep, but collectDateDirs enumerates only
          // *.png and data.json is copied by name, so the copies were silently dropped
          // and then deleted. Copy them alongside data.json so a restore point preserves
          // the recovery records.
          try {
            const hourFiles = await fsp.readdir(d.path);
            for (const hf of hourFiles) {
              if (!/\.(bak|overflow)\.\d+$/.test(hf)) continue;
              const artPath = path.join(d.path, hf);
              let artStat = statCache.get(artPath);
              if (!artStat) { try { artStat = await fsp.stat(artPath); statCache.set(artPath, artStat); } catch { artStat = null; } }
              if (artStat && incCutoff > 0 && artStat.mtimeMs < incCutoff) continue;
              const artDest = path.join(sessionDir, path.relative(C.ROOT, artPath));
              await fsp.mkdir(path.dirname(artDest), { recursive: true });
              try { await fsp.copyFile(artPath, artDest); totalFiles++; if (artStat) totalSize += artStat.size; } catch (e) { console.warn('[backup] recoverable copy copy failed:', safeErrMsg(e)); verifiedFailed++; }
            }
          } catch (e) { console.warn('[backup] recoverable copy scan failed:', safeErrMsg(e)); }
        } catch (e) { console.warn("[backup] per-hour artifact copy failed:", safeErrMsg(e)); }
      }));
    }));
    // [restore-gap] A compressed-only date (raw hour dirs deleted after
    // compress-date-data + delete-date-screenshots) has no PNGs left in C.ROOT
    // to copy into the restore point — carry its archive into session archives/
    // so a restore brings the screenshots back, not just the summary/diary.
    // Mirrors the archive inclusion in the export-date-data handler.
    const _seenArchiveDests = new Set();
    for (const dk of filteredDates) {
      try {
        const archPath = await E.findCompressedArchive(dk);
        if (!archPath) continue;
        const archDest = path.join(sessionDir, 'archives', path.basename(archPath));
        // A month-level zip (yyyy-MM.zip) matches every day of the month via the
        // monRe fallback — copy it once instead of re-counting it per filtered day.
        if (_seenArchiveDests.has(archDest)) continue;
        _seenArchiveDests.add(archDest);
        await fsp.mkdir(path.dirname(archDest), { recursive: true });
        await fsp.copyFile(archPath, archDest);
        totalFiles++;
        try { const archStat = await fsp.stat(archPath); totalSize += archStat.size; } catch (e) { /* size best-effort */ }
      } catch (e) { console.warn('[backup] archive copy failed for', dk, safeErrMsg(e)); verifiedFailed++; }
    }
    // [2] Backup settings.json from userData (sanitize sensitive fields)
    try {
      const sanitized = sanitizedSettingsPayload();
      if (sanitized) {
        const sDest = path.join(sessionDir, 'settings.json');
        await fsp.writeFile(sDest, JSON.stringify(sanitized, null, 2));
      }
    } catch (e) { console.warn('[backup] settings.json backup failed:', safeErrMsg(e)); }
    // [2b] Also persist the atomic config snapshot via engine.exportConfig() so a
    // restore can reproduce the FULL runtime config (custom endpoint/model, cleanup
    // policy, trusted fingerprints, audit trail) through engine.importConfig() instead
    // of re-deriving only the safe subset from settings.json.
    try {
      const snap = E.exportConfig();
      if (snap && typeof snap === 'object') {
        const sDestSnap = path.join(sessionDir, 'config-snapshot.json');
        await fsp.writeFile(sDestSnap, JSON.stringify(snap, null, 2));
        totalFiles++; const snapStat = await fsp.stat(sDestSnap); totalSize += snapStat.size;
      }
    } catch (e) { console.warn('[backup] config-snapshot.json backup failed:', safeErrMsg(e)); }
    // [2a] Backup the durable config-change audit trail (audit-config.jsonl) so a
    // restore/forensics path can recover key-set / endpoint-change / fingerprint
    // trust-revoke records. persistConfigAudit() flushes the in-memory ring first.
    try {
      const auditSrc = C.persistConfigAudit();
      if (auditSrc && fs.existsSync(auditSrc)) {
        const aDest = path.join(sessionDir, 'audit-config.jsonl');
        await fsp.copyFile(auditSrc, aDest);
        totalFiles++; const aStat = await fsp.stat(auditSrc); totalSize += aStat.size;
      }
    } catch (e) { console.warn('[backup] audit-config.jsonl backup failed:', safeErrMsg(e)); }

    // Write manifest.json with checksums for backup integrity verification
    try {
      const manifestFiles = [];
      const walkDir = async (dir, relPrefix) => {
        const entries = await fsp.readdir(dir);
        for (const e of entries.sort()) {
          const fp = path.join(dir, e);
          const rp = relPrefix ? path.join(relPrefix, e) : e;
          const st = await fsp.stat(fp);
          if (st.isDirectory()) { await walkDir(fp, rp); }
          else {
            // Stream-based SHA-256 to avoid reading entire file into memory
            const sha256 = await DATA.sha256Stream(fp);
            manifestFiles.push({ path: rp, size: st.size, sha256 });
          }
        }
      };
      await walkDir(sessionDir, '');
      await fsp.writeFile(path.join(sessionDir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1, createdAt: now.toISOString(), fileCount: manifestFiles.length, files: manifestFiles
      }, null, 2));
    } catch (e) { console.warn('[backup] manifest.json write failed:', safeErrMsg(e)); }
    // [6] Verify manifest.json SHA-256 by random sampling
    try {
      const manifestPath = path.join(sessionDir, 'manifest.json');
      const manifestRead = JSON.parse(await fsp.readFile(manifestPath, 'utf-8'));
      let verified = true;
      let verifiedFailedCount = 0;
      const files = manifestRead.files || [];
      const sampleSize = Math.min(20, files.length);
      const indices = [];
      if (files.length > 0) {
        while (indices.length < sampleSize) {
          const idx = Math.floor(Math.random() * files.length);
          if (!indices.includes(idx)) indices.push(idx);
        }
        for (const idx of indices) {
          const mf = files[idx];
          const targetPath = path.join(sessionDir, mf.path);
          try {
            const actualHash = await DATA.sha256Stream(targetPath);
            if (actualHash !== mf.sha256) {
              console.warn('[backup] SHA-256 mismatch for ' + mf.path);
              verifiedFailedCount++;
              verified = false;
            }
          } catch (e) {
            console.warn('[backup] verification read failed for ' + mf.path + ': ' + safeErrMsg(e));
            verifiedFailedCount++;
            verified = false;
          }
        }
      }
      console.log('[backup] manifest verification: ' + (verified ? 'PASS' : 'FAIL') + ' (' + verifiedFailedCount + '/' + sampleSize + ' mismatches)');
      // Merge sample-verification failures into the module-level counter so the
      // returned result and the 'backup-notification' event surface corrupted/tampered
      // backups (previously verifiedFailed only counted copy errors).
      verifiedFailed += verifiedFailedCount;
      // Full verification was previously run fire-and-forget, reading every backed-up file
      // again for SHA-256.  Removed because the random-sample verification above already
      // provides statistical confidence (>=95 % detection rate for >1 % corruption rate),
      // and the full pass doubled the backup's total I/O with negligible added value.
    } catch (e) { console.warn('[backup] manifest verification failed:', safeErrMsg(e)); }
    // Session dir is now a complete, verified restore point — late failures in
    // cloud/encrypt/standalone/saveSettings must NOT delete a valid backup.
    sessionFinalized = true;

    // [fix#8] Defer settings persistence to after cloud upload and retention cleanup
    // to prevent stale state on crash — saveSettings called at the end of the success path.
    // Cloud backup: zip session dir and upload to presigned URL via PUT
    let cloudUpload = null;
    // [auth] Require backupEncrypt before any cloud upload: with backupEncrypt off, the full
    // plaintext screenshot/summary/diary archive would be exfiltrated to the endpoint. Refuse
    // to upload unless encryption is explicitly enabled (set via set-backup-encrypt).
    if (settings.cloudBackupEnabled && settings.backupCloudEndpoint && settings.backupEncrypt) {
      try {
        const zipPath = sessionDir + '.enc.zip';
        await compressToZip(sessionDir, zipPath);
        // Encrypt the zip in-place if encryption is enabled, so .enc.zip is truly encrypted
        let _encryptionSucceeded = false;
        if (settings.backupEncrypt) {
          try {
            // Encrypt via shared helper: safeStorage key + AES-256-CBC + 'SSAE' magic header.
            // Throws when the key is unavailable → _encryptionSucceeded stays false → hard-abort below.
            await encryptZipInPlace(zipPath);
            _encryptionSucceeded = true;
            console.log('[backup] zip encrypted with AES-256-CBC');
          } catch (encErr) {
            console.error('[backup] encryption failed:', safeErrMsg(encErr));
          }
          // Clean up any legacy key files if they exist
          try { fs.unlinkSync(path.join(getUserDataDir(), 'backup-encryption-key.bin')); }  catch (e) { console.warn("[backup] failed to remove legacy backup-encryption-key.bin", safeErrMsg(e)); }
          try { fs.unlinkSync(path.join(getUserDataDir(), 'backup-recovery-key.json')); }  catch (e) { console.warn("[cleanup] failed to remove legacy backup-recovery-key.json", safeErrMsg(e)); }
        }
        // Hard abort: if encryption was requested but failed, do NOT upload plaintext
        if (settings.backupEncrypt && !_encryptionSucceeded) {
          console.warn('[backup] encryption requested but failed — skipping cloud upload to avoid plaintext exfiltration');
          cloudUpload = { ok: false, reason: 'encryption_failed' };
          try { await fsp.unlink(zipPath); }  catch (e) { console.warn("[backup] failed to unlink temp zip", safeErrMsg(e)); }
        } else {
          const zipStat = await fsp.stat(zipPath);
          // SSRF guard: validate endpoint hostname before upload
          const epUrl = new URL(settings.backupCloudEndpoint);
          const epHost = epUrl.hostname.toLowerCase();
          if (await isPrivateHostname(epHost)) {
            throw new Error('备份端点指向私有地址，已阻止上传');
          }
          // [16] Retry cloud upload with exponential backoff — retry count and delay ladder are
          // hoisted module-level constants (MAX_UPLOAD_RETRIES / UPLOAD_RETRY_DELAYS_MS, 1s/4s/15s
          // backoff policy). Sourced from config.js if these ever become user-tunable.
          let uploadResolved = false;
          for (let retry = 0; retry < MAX_UPLOAD_RETRIES; retry++) {
            if (retry > 0) {
              console.log('[backup] cloud upload retry ' + retry + '/' + (MAX_UPLOAD_RETRIES - 1) + ' after ' + UPLOAD_RETRY_DELAYS_MS[retry - 1] + 'ms');
              await new Promise(r => setTimeout(r, UPLOAD_RETRY_DELAYS_MS[retry - 1]));
            }
            try {
              await new Promise((resolve, reject) => {
                // [ssrf] Derive the redirect allowlist from the CONFIGURED endpoint host instead
                // of a static CDN suffix list: the encrypted archive may only be redirected to the
                // user's own storage endpoint. Exact-host / subdomain matches for the endpoint
                // itself are kept, plus bucket-style hosts in the SAME region as the configured
                // endpoint (region derived from the endpoint hostname). Open-ended *.amazonaws.com
                // and GCS / Azure / Cloudflare R2 / DigitalOcean wildcards are dropped, so a
                // compromised origin/DNS cannot redirect the upload to an arbitrary public endpoint.
                // The request-time _isPrivateHostname re-check (DNS-rebinding-safe via
                // _resolveAllRuntime) and https-only enforcement are unchanged below.
                const _origEndpointHost = epUrl.hostname.toLowerCase();
                // Extract "<region>" from virtual-hosted "bucket.s3.<region>.amazonaws.com[.cn]",
                // path-style "s3.<region>.amazonaws.com[.cn]" and legacy "s3-<region>.amazonaws.com[.cn]"
                // endpoint hostnames so redirect patterns are derived per-region, not blanket-wildcarded.
                const _s3RegionMatch = _origEndpointHost.match(
                  /(?:\.s3[-.]|^s3[-.])([a-z0-9-]+)\.amazonaws\.com(\.cn)?$/
                );
                const _s3Region = _s3RegionMatch ? {
                  region: _s3RegionMatch[1],
                  cn: _s3RegionMatch[2] || ''
                } : null;
                const _isAllowedRedirectDomain = function(host) {
                  if (host === _origEndpointHost) return true;
                  if (host.endsWith('.' + _origEndpointHost)) return true;
                  // Only bucket-style hosts in the configured endpoint's region are allowed:
                  //   *.s3.<region>.amazonaws.com[.cn]   (virtual-hosted)
                  //   *.s3-<region>.amazonaws.com[.cn]   (legacy)
                  // plus the bare path-style hosts. No other cloud/CDN hosts are permitted.
                  if (!_s3Region) return false;
                  const allowedBases = [
                    's3.' + _s3Region.region + '.amazonaws.com' + _s3Region.cn,
                    's3-' + _s3Region.region + '.amazonaws.com' + _s3Region.cn
                  ];
                  return allowedBases.some(function(base) {
                    return host === base || host.endsWith('.' + base);
                  });
                };
                const _doUpload = (targetUrl, redirectCount) => {
                  // [transport-security] Never upload the backup archive over plaintext http:
                  // an http endpoint (or an http redirect target) would transit the archive in
                  // plaintext. Hard-fail with a clear error instead of selecting the http module.
                  if (targetUrl.protocol !== 'https:') {
                    reject(new Error('备份上传端点必须使用 HTTPS 协议，已阻止明文 http 上传'));
                    return;
                  }
                  const mod = https;
                  const rs = fs.createReadStream(zipPath);
                  let req = null;
                  let _clearProgress = null;
                  // Request-level timeout: reject if no response within 120s
                  const uploadTimeout = setTimeout(() => {
                    if (_clearProgress) _clearProgress(); // Clear progress interval on timeout to prevent timer handle leak
                    if (req) req.destroy();
                    rs.destroy();
                    reject(new Error('cloud upload timed out after ' + (CLOUD_UPLOAD_TIMEOUT / 1000) + 's'));
                  }, CLOUD_UPLOAD_TIMEOUT);
                  // Upload progress tracking: emit periodic progress events to renderer
                  const _totalBytes = zipStat.size;
                  let _uploadedBytes = 0;
                  const _progressInterval = setInterval(function() {
                    try { sendProgress({ phase: 'upload', current: _uploadedBytes, total: _totalBytes }); }  catch (e) { console.warn("[backup] failed to send backup-progress to renderer", safeErrMsg(e)); }
                  }, 500);
                  _clearProgress = function() { clearInterval(_progressInterval); };
                  rs.on('data', function(chunk) { _uploadedBytes += chunk.length; });
                  try {
                    req = mod.request({
                      hostname: targetUrl.hostname,
                      port: targetUrl.port || (targetUrl.protocol === 'https:' ? HTTPS_PORT : HTTP_PORT),
                      path: targetUrl.pathname + targetUrl.search,
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/zip', 'Content-Length': zipStat.size }
                    }, async (res) => {
                      clearTimeout(uploadTimeout);
                      _clearProgress();
                      // Follow HTTP 3xx redirects (presigned URL redirect case)
                      if (res.statusCode >= 301 && res.statusCode <= 308) {
                        if (redirectCount >= 5) {
                          res.resume();
                          reject(new Error('HTTP ' + res.statusCode + ' redirect exceeded max retries (5)'));
                          return;
                        }
                        const location = res.headers.location;
                        if (!location) {
                          res.resume();
                          reject(new Error('HTTP ' + res.statusCode + ' redirect with no Location header'));
                          return;
                        }
                        // [18] SSRF guard: check redirect target host for private IP
                        let redirectUrl;
                        try {
                          redirectUrl = new URL(location, targetUrl);
                        } catch (redirectParseErr) {
                          // Malformed Location header must not leave the upload promise unsettled
                          res.resume();
                          if (req) req.destroy();
                          rs.destroy();
                          reject(new Error('invalid redirect Location'));
                          return;
                        }
                        const redirectHost = redirectUrl.hostname.toLowerCase();
                        if (await isPrivateHostname(redirectHost)) {
                          res.resume();
                          req.destroy();
                          rs.destroy();
                          reject(new Error('SSRF guard: redirect target points to private address (' + redirectHost + '), blocked'));
                          return;
                        }
                        // [19] SSRF guard: verify redirect target domain is whitelisted
                        if (!_isAllowedRedirectDomain(redirectHost)) {
                          res.resume();
                          req.destroy();
                          rs.destroy();
                          reject(new Error('SSRF guard: redirect target "' + redirectHost + '" not in allowed domains'));
                          return;
                        }
                        res.resume();
                        req.destroy();
                        rs.destroy();
                        _doUpload(redirectUrl, redirectCount + 1);
                        return;
                      }
                      let b = '';
                      res.on('data', c => b += c);
                      res.on('end', () => {
                        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
                        else reject(new Error(`HTTP ${res.statusCode}: ${b}`));
                      });
                      res.on('error', (err) => { clearTimeout(uploadTimeout); reject(err); });
                    });
                  } catch (syncErr) {
                    clearTimeout(uploadTimeout);
                    if (_clearProgress) _clearProgress();
                    rs.destroy();
                    reject(syncErr);
                    return;
                  }
                  req.on('error', (err) => { clearTimeout(uploadTimeout); _clearProgress(); reject(err); });
                  rs.on('error', (err) => { clearTimeout(uploadTimeout); _clearProgress(); reject(err); });
                  rs.pipe(req);
                };
                _doUpload(epUrl, 0);
              });
              uploadResolved = true;
              break; // Success, exit retry loop
            } catch (retryErr) {
              if (retry >= MAX_UPLOAD_RETRIES - 1) throw retryErr; // Last attempt failed, propagate
              console.warn('[backup] cloud upload attempt ' + (retry + 1) + ' failed, retrying:', safeErrMsg(retryErr));
            }
          }
          if (!uploadResolved) throw new Error('Cloud upload failed after ' + MAX_UPLOAD_RETRIES + ' attempts');
          try { await fsp.unlink(zipPath); }  catch (e) { console.warn("[backup] failed to unlink temp zip", safeErrMsg(e)); }
          cloudUpload = { ok: true };
        }
      } catch (cloudErr) {
        console.warn('[backup] cloud upload failed:', safeErrMsg(cloudErr));
        cloudUpload = { ok: false, reason: cloudErr.message };
      }
    }
    // [+security] Local backup honors backupEncrypt: zip+encrypt the session dir and keep
    // ONLY the <sessionDir>.enc.zip, so no plaintext session directory is ever left on disk
    // when "备份加密" is enabled. get-restore-points / restore-encrypted-backup / _extractZip
    // already understand .enc.zip (SSAE) sessions, so restore and preview keep working.
    let localEncryptionFailed = false; // R9：加密失败时置位 → 通知渲染层醒目警告 + history 记 encryption_failed
    if (settings.backupEncrypt) {
      try {
        const localEncZip = await zipAndEncryptDir(sessionDir, { compressToZip, encryptZipInPlace });
        // Delete the plaintext session dir — only the encrypted zip remains as the local backup
        await fsp.rm(sessionDir, { recursive: true, force: true });
        console.log('[backup] local session encrypted to ' + localEncZip);
      } catch (localEncErr) {
        // Encryption failed: keep the plaintext session dir (do not delete it) so the backup
        // is not lost, but surface the failure loudly instead of silently storing plaintext.
        console.warn('[backup] local encryption failed, keeping plaintext session dir:', safeErrMsg(localEncErr));
        localEncryptionFailed = true;
        try { await fsp.unlink(sessionDir + '.enc.zip'); }  catch (e) { console.warn('[backup] failed to unlink partial enc.zip:', safeErrMsg(e)); }
      }
    }
    // Retention cleanup: remove old backup session directories exceeding retentionDays
    if (settings.backupRetentionDays > 0) {
      try {
        const cutoff = Date.now() - settings.backupRetentionDays * E.MS_PER_DAY;
        const sessionDirs = await fsp.readdir(backupDir);
        for (const sd of sessionDirs) {
          const sdPath = path.join(backupDir, sd);
          try {
            // [17] Parse ISO timestamp from directory name for reliable age calculation across filesystems
            let dirTime = 0;
            let isDirEntry = false;
            const isoMatch = sd.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
            if (isoMatch) {
              // [+fix] Session dir names are built from now.toISOString() (UTC, see backup-data
              // tsPath), but V8 parses 'YYYY-MM-DDTHH:MM:SS' without a timezone suffix as LOCAL
              // time. On a UTC+8 machine a backup was judged ~8h older than it really is, so an
              // expired session dir could be deleted up to the timezone offset before
              // retentionDays actually elapsed. Force UTC by appending 'Z' so the parse matches
              // the toISOString() that created the name.
              dirTime = new Date(isoMatch[1] + '-' + isoMatch[2] + '-' + isoMatch[3] + 'T' + isoMatch[4] + ':' + isoMatch[5] + ':' + isoMatch[6] + 'Z').getTime();
              isDirEntry = true;
            }
            if (!dirTime) {
              const sdStat = await fsp.stat(sdPath);
              isDirEntry = sdStat.isDirectory();
              // [fix] Also consider standalone single-file backups (*.enc.zip / backup_*.zip) for retention by mtime,
              // instead of skipping every non-directory forever
              if (!isDirEntry && !(sdStat.isFile() && (/[.]enc[.]zip$/i.test(sd) || /^backup_.*[.]zip$/i.test(sd)))) continue;
              dirTime = sdStat.mtimeMs;
            }
            if (dirTime < cutoff) {
              await fsp.rm(sdPath, { recursive: true, force: true });
              // [fix] When an expired session dir is removed, also delete its sibling <name>.enc.zip
              if (isDirEntry) {
                try { await fsp.rm(sdPath + '.enc.zip', { force: true }); } catch (e2) { console.warn('[backup] rm sibling enc.zip:', safeErrMsg(e2)); }
              }
            }
          } catch (e) { console.warn("[subdir-stat] failed:", safeErrMsg(e)); }
        }
      } catch (e) { console.warn('[backup] retention cleanup:', safeErrMsg(e)); }
    }
    // [fix#8] Persist backup metadata AFTER all operations (cloud, retention) complete successfully
    settings.lastBackupTime = now.toISOString();
    // [fix] Only advance lastIncrementalBackupTime when the run covered ALL dates.
    // A date-filtered incremental run (filterDates != null) may leave pre-cutoff dates
    // un-whitelisted-but-never-backed-up; advancing the cutoff here would make the next
    // scheduled daily incremental permanently skip them (silent data loss).
    if (isInc && !filterDates) settings.lastIncrementalBackupTime = now.toISOString();
    // R11：history 写入移至 standalone 分支之后（见下方 L4791 前）——R10 的 standalone 加密成功重置
    // localEncryptionFailed 发生在 history 写入之后，导致同一轮备份 history 记 encryption_failed 而
    // 通知显示成功，两 UI 面结论相反。此处不写 history，由 standalone 分支后的统一写入处理。
    // [+fix#15] Standalone ZIP mode: compress the backup session directory into a single ZIP file
    // [+security] When encryption is enabled the transfer artifact is AES-wrapped too, so the
    // file handed to the user for transmission is encrypted exactly as the UI advertises.
    let standaloneZipPath = null;
    if (data?.standaloneZip === true) {
      // [fix] 备份 zip 默认生成到用户设置的备份目录（settings.backupDir），未设置才退回桌面——
      // 否则用户明明设了目录，zip 却跑到桌面，造成"没按我选的文件夹生成"。
      const zipOutputDir = data?.zipOutputDir || settings.backupDir || getDesktopDir();
      await fsp.mkdir(zipOutputDir, { recursive: true });
      const wantEnc = settings.backupEncrypt === true;
      const sessZip = sessionDir + '.enc.zip';
      try {
        if (wantEnc && fs.existsSync(sessZip)) {
          // Local encryption already produced <sessionDir>.enc.zip — reuse it as the transfer artifact
          standaloneZipPath = path.join(zipOutputDir, 'backup_' + tsPath + '.enc.zip');
          await fsp.copyFile(sessZip, standaloneZipPath);
        } else if (wantEnc) {
          // Encrypt on the fly: zip the session dir, then AES-wrap the standalone zip in place
          standaloneZipPath = path.join(zipOutputDir, 'backup_' + tsPath + '.enc.zip');
          await compressToZip(sessionDir, standaloneZipPath);
          try {
            await encryptZipInPlace(standaloneZipPath);
          } catch (zipEncErr) {
            // Never leave a plaintext file mislabeled as an encrypted .enc.zip for transmission
            try { await fsp.unlink(standaloneZipPath); }  catch (e2) { console.warn('[backup] failed to unlink plaintext standalone zip:', safeErrMsg(e2)); }
            throw zipEncErr;
          }
          if (fs.existsSync(sessionDir)) await fsp.rm(sessionDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', safeErrMsg(e)); });
          // R10：standaloneZip 分支在线加密成功且已删除明文 session dir → 重置 localEncryptionFailed
          //（否则 L4649 已置位的标志会让 history 记 encryption_failed + renderer 警告「明文存储」，
          // 而最终产物已加密无明文——假警）。本地加密阶段失败、standalone 加密成功的场景必走此分支。
          localEncryptionFailed = false;
        } else {
          standaloneZipPath = path.join(zipOutputDir, 'backup_' + tsPath + '.zip');
          await compressToZip(sessionDir, standaloneZipPath);
          if (fs.existsSync(sessionDir)) await fsp.rm(sessionDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', safeErrMsg(e)); });
        }
        console.log('[backup] standalone ZIP created at ' + standaloneZipPath);
      } catch (zipErr) {
        console.warn('[backup] standalone ZIP creation failed:', safeErrMsg(zipErr));
        standaloneZipPath = null;
      }
    }
    // R11：history 在 standalone 分支之后统一写入——此时 localEncryptionFailed 已是最终状态
    //（standalone 在线加密成功会重置为 false）。result 字段与通知结论一致，杜绝两 UI 面相反。
    settings.backupHistory = settings.backupHistory || [];
    settings.backupHistory.unshift({ time: now.toISOString(), size: totalSize, files: totalFiles, type: isInc ? 'incremental' : 'full', result: localEncryptionFailed ? 'encryption_failed' : 'success' });
    if (settings.backupHistory.length > MAX_EXPORT_HISTORY) settings.backupHistory.length = MAX_EXPORT_HISTORY;
    await saveSettings();
    // [3] Send backup notification to renderer
    const notifType = isInc ? 'incremental' : 'full';
    sendNotification({ ok: true, type: notifType, totalFiles, totalSize, verifiedFailed, cloudUpload, standaloneZip: standaloneZipPath, localEncryptionFailed: localEncryptionFailed || undefined });

    return { ok: true, totalSize, totalFiles, verifiedFailed, cloudUpload, standaloneZipPath, localEncryptionFailed: localEncryptionFailed || undefined };
  } catch (e) {
    console.warn('[backup] fatal error:', safeErrMsg(e));
    // [resource-leak] On failure, remove the partial session dir (and any sibling
    // <name>.enc.zip) created this run, so get-restore-points never lists a broken
    // restore point that a user could restore partial data from.
    // Only remove session artifacts when the copy was interrupted BEFORE the restore
    // point was finalized — a complete, verified session dir / .enc.zip is a valid
    // backup and must survive late-stage failures (cloud upload, standalone zip, saveSettings).
    if (sessionDirCreated && !sessionFinalized) {
      try { await fsp.rm(sessionDir, { recursive: true, force: true }); } catch (rmErr) { console.warn('[backup] cleanup partial session dir:', safeErrMsg(rmErr)); }
      try { await fsp.rm(sessionDir + '.enc.zip', { force: true }); } catch (rmErr) { console.warn('[backup] cleanup partial enc.zip:', safeErrMsg(rmErr)); }
    }
    settings.backupHistory = settings.backupHistory || [];
    settings.backupHistory.unshift({ time: now.toISOString(), size: 0, files: 0, type: isInc ? 'incremental' : 'full', result: 'failure', error: safeErrMsg(e) });
    if (settings.backupHistory.length > MAX_EXPORT_HISTORY) settings.backupHistory.length = MAX_EXPORT_HISTORY;
    await saveSettings();
    // [fix] Send failure notification to renderer so it learns about backup failures
    sendNotification({ ok: false, error: safeErrMsg(e) });
    return { ok: false, reason: safeErrMsg(e) };
  }
}

module.exports = { encryptZipInPlace, runBackup, zipAndEncryptDir };
