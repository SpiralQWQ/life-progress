// services/export/zip.js — export-date-data 的 zip/images 分支（P3 下沉：从 handlers/data-mgmt.js 迁入）
// 逻辑零改动；electron/ctx 依赖（进度/中止/目录枚举/设置脱敏/压缩器）经 opts 参数注入。
const path = require('path');
const fsp = require('fs').promises;
const fs = require('fs');
const C = require('../../config');
const E = require('../../engine');
const DIRENC = require('../dir-encrypt');
const { _sanitizeError } = require('../helpers');

// 打包导出：复制截图/数据到临时目录 → 压缩为 zip。返回 { ok, path, size, fileCount } 或 { ok:false, reason }。
// opts: { dates, exportBaseDir, prefix, includeScreenshots, fmt,
//         onProgress(cur,total), isAborted(), getCachedDateDirs(dk), sanitizedSettingsPayload(), compressToZip(dir,zipPath) }
async function exportDatesToZip(opts) {
  const dates = Array.isArray(opts.dates) ? opts.dates : [];
  const exportBaseDir = opts.exportBaseDir;
  const prefix = opts.prefix || '生命进度';
  const includeScreenshots = opts.includeScreenshots === true;
  const fmt = opts.fmt || 'zip';
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
  const isAborted = typeof opts.isAborted === 'function' ? opts.isAborted : function () { return false; };
  const getCachedDateDirs = typeof opts.getCachedDateDirs === 'function' ? opts.getCachedDateDirs : async function () { return []; };
  const sanitizedSettingsPayload = typeof opts.sanitizedSettingsPayload === 'function' ? opts.sanitizedSettingsPayload : async function () { return null; };
  const compressToZip = typeof opts.compressToZip === 'function' ? opts.compressToZip : async function () {};

  const expDir = path.join(exportBaseDir, `${prefix}_导出_${new Date().toISOString().substring(0, 10)}`);
  await fsp.mkdir(expDir, { recursive: true });
  let expTotal = 0;
  // [+fix#8] Pre-compute total expected files for progress reporting
  let expTotalExpected = 0;
  for (const dk of dates) { const expDirsPre = await getCachedDateDirs(dk); for (const dPre of expDirsPre) expTotalExpected += dPre.pngs.length + 1; }
  expTotalExpected += dates.length * 2 + 1;
  let expProgressIdx = 0;
  for (const dk of dates) {
    if (isAborted()) { await fsp.rm(expDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _sanitizeError(e)); }); return { ok: false, reason: 'export_aborted' }; }
    const expDirs = await getCachedDateDirs(dk);
    for (const d of expDirs) {
      for (const p of d.pngs) {
        if (isAborted()) { await fsp.rm(expDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _sanitizeError(e)); }); return { ok: false, reason: 'export_aborted' }; }
        expProgressIdx++;
        if (expProgressIdx % 20 === 0) onProgress(Math.min(expProgressIdx, expTotalExpected), expTotalExpected);
        // [misleading-ui] Honor 🖼 含缩略图 for ZIP: skip PNG copy when unchecked
        // (data.json, summaries, diaries still exported).
        if (includeScreenshots) {
          const rel = path.relative(C.ROOT, p);
          const dest = path.join(expDir, rel);
          await fsp.mkdir(path.dirname(dest), { recursive: true }); await fsp.copyFile(p, dest); expTotal++;
        }
      }

      // Copy data.json exactly once per hour dir, regardless of PNG count
      const dataJsonPath = path.join(d.path, 'data.json');
      try {
        await fsp.access(dataJsonPath);
        const dataJsonRel = path.relative(C.ROOT, dataJsonPath);
        const dataJsonDest = path.join(expDir, dataJsonRel);
        await fsp.mkdir(path.dirname(dataJsonDest), { recursive: true });
        await fsp.copyFile(dataJsonPath, dataJsonDest);
        expTotal++;
      } catch (e) { console.warn("[export-date-data:data-json] copy failed:", _sanitizeError(e)); }
    }
  }
  for (const dk of dates) {
    const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
    try { await fsp.access(sSrc); await fsp.mkdir(path.join(expDir, 'summaries'), { recursive: true }); await fsp.copyFile(sSrc, path.join(expDir, 'summaries', `${dk}.json`)); } catch (e) { console.warn("[export] failed to copy summary file", _sanitizeError(e)); }
    // diary 走 DIRENC.readJson 解密写明文：dirEnc 启用时源文件是密文字节，raw copyFile 会把密文放进
    // 导出包 → 重导入时 _importJSONSubdir(useDirenc) 对包内明文 JSON.parse 失败 → 日记静默丢失。
    // 包内保持明文/可移植（符合 dirEncrypt 覆盖契约：导出包明文）。
    const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
    try {
      const _dr = await DIRENC.readJson(dSrc);
      if (_dr && _dr.value != null) {
        await fsp.mkdir(path.join(expDir, 'diaries'), { recursive: true });
        await fsp.writeFile(path.join(expDir, 'diaries', `${dk}.json`), JSON.stringify(_dr.value, null, 2));
        expTotal++;
      }
    } catch (e) { console.warn("[export] failed to copy diary file", _sanitizeError(e)); }
    // [data-backup] A compressed-only date (raw hour dirs deleted after
    // compress-date-data + delete-date-screenshots) has no PNGs left to copy —
    // carry its archive into the export so the data isn't silently dropped.
    try {
      const archPath = await E.findCompressedArchive(dk);
      if (archPath) {
        const archDest = path.join(expDir, 'archives', path.basename(archPath));
        await fsp.mkdir(path.dirname(archDest), { recursive: true });
        await fsp.copyFile(archPath, archDest);
        expTotal++;
      }
    } catch (e) { console.warn("[export] failed to include archive for", dk, _sanitizeError(e)); }
    // [data-completeness] Date-keyed data-root siblings (organized log-details +
    // userNotes, manual-notes off-screen 补记, imported external entries) were
    // silently dropped from the export — mirror them like exportDay's 4d/4e
    // backup-shape mirrors (<pkg>/log-details|manual-notes|imported/<dk>.json) so a
    // zip → import round-trip doesn't lose these annotations. Counts feed expTotal.
    const _sibDataRoot = path.dirname(C.ROOT);
    for (const _sibEntry of [
      ['log-details', path.join(C.LOG_DETAIL_DIR, `${dk}.json`), true],  // 加密目录 → DIRENC.readJson 解密
      ['manual-notes', path.join(_sibDataRoot, 'manual-notes', `${dk}.json`), false],
      ['imported', path.join(_sibDataRoot, 'imported', `${dk}.json`), false]
    ]) {
      try {
        const _sibEnc = _sibEntry[2];
        const _sibPath = _sibEntry[1];
        await fsp.mkdir(path.join(expDir, _sibEntry[0]), { recursive: true });
        if (_sibEnc) {
          // log-details 在加密目录：解密写明文，避免密文进包后重导入 JSON.parse 失败
          const _sibR = await DIRENC.readJson(_sibPath);
          if (_sibR && _sibR.value != null) {
            await fsp.writeFile(path.join(expDir, _sibEntry[0], `${dk}.json`), JSON.stringify(_sibR.value, null, 2));
            expTotal++;
          }
        } else {
          await fsp.access(_sibPath);
          await fsp.copyFile(_sibPath, path.join(expDir, _sibEntry[0], `${dk}.json`));
          expTotal++;
        }
      } catch (e) { console.warn(`[export] failed to copy ${_sibEntry[0]} for`, dk, _sanitizeError(e)); }
    }
  }
  // [data-completeness] user-custom/ (project aliases, category overrides, day tags,
  // goals.json, pipes/ state) is a kind-level data-root sibling — recursively copy the
  // whole dir into the package (mirrors exportDay 4b2 / backup-data sibling copy) so
  // customizations survive a zip → import round-trip. Counts feed expTotal/fileCount.
  try {
    const ucRes = await E.backupDataRootSibling('user-custom', expDir);
    expTotal += (ucRes.copied || 0) + (ucRes.overwritten || 0);
  } catch (e) { console.warn("[export] failed to copy user-custom", _sanitizeError(e)); }
  try {
    const sanitized = await sanitizedSettingsPayload();
    if (sanitized) {
      const sDest = path.join(expDir, 'settings.json');
      await fsp.writeFile(sDest, JSON.stringify(sanitized, null, 2));
    }
  } catch (e) { console.warn("[export] failed to write sanitized settings", _sanitizeError(e)); }

  // Shared finalization: compress expDir → return the archive path.
  const expZip = expDir + '.zip';
  try {
    await compressToZip(expDir, expZip);
    await fsp.rm(expDir, { recursive: true, force: true });
    const stat = await fsp.stat(expZip);
    return { ok: true, path: expZip, size: stat.size, fileCount: expTotal, fmt: fmt };
  } catch (e) { return { ok: false, reason: "压缩失败: " + _sanitizeError(e) }; }
  finally { if (fs.existsSync(expDir)) await fsp.rm(expDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _sanitizeError(e)); }); }
}

module.exports = { exportDatesToZip };
