// services/export/json-day.js — export-date-data 的 JSON 分支（P3 下沉：从 handlers/data-mgmt.js 迁入）
// 逻辑零改动；electron/ctx 依赖（版本号/进度/中止/目录枚举/records 数据源）经 opts 参数注入。
const path = require('path');
const fsp = require('fs').promises;
const C = require('../../config');
const E = require('../../engine');
const DIRENC = require('../dir-encrypt');
const IMPORTER = require('../importer');
const { _sanitizeError } = require('../helpers');

// 生成单一 JSON 导出文件。返回 { ok, path, size } 或 { ok:false, reason }。
// opts: { dates, exportBaseDir, prefix, appVersion, onProgress(cur,total), isAborted(),
//         getCachedDateDirs(dk), fetchAllDateRecords(dk) }
async function exportDatesToJson(opts) {
  const dates = Array.isArray(opts.dates) ? opts.dates : [];
  const exportBaseDir = opts.exportBaseDir;
  const prefix = opts.prefix || '生命进度';
  const appVersion = opts.appVersion || '';
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
  const isAborted = typeof opts.isAborted === 'function' ? opts.isAborted : function () { return false; };
  const getCachedDateDirs = typeof opts.getCachedDateDirs === 'function' ? opts.getCachedDateDirs : async function () { return []; };
  const fetchAllDateRecords = typeof opts.fetchAllDateRecords === 'function' ? opts.fetchAllDateRecords : async function () { return []; };

  const jsonResult = { schemaVersion: '1.0', appVersion: appVersion, exportDate: new Date().toISOString(), dates: {} };
  const _jsonTotal = dates.length;
  let _jsonStep = 0;

  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _jsonStep++;
    onProgress(_jsonStep, _jsonTotal);
    const dateData = {};
    // Include summaries
    const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
    try { dateData.summaries = JSON.parse(await fsp.readFile(sSrc, 'utf-8')); } catch (e) { console.warn("[export] failed to read summaries JSON", _sanitizeError(e)); }
    // Include diary — 走 DIRENC.readJson：dirEnc 启用+解锁时该文件是密文字节，fsp.readFile 明文读会
    // JSON.parse 抛异常被 catch → 导出 JSON 永久缺 diary 字段（与 R4 logDetails 同类，此处曾漏改）。
    const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
    try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) dateData.diary = _dr.value; } catch (e) { console.warn("[export] failed to read diary JSON", _sanitizeError(e)); }
    // Include screenshot paths
    const dirs = await getCachedDateDirs(dk);
    // Each entry carries hourDir + root-relative path so screenshots sharing a
    // basename across hour dirs remain unique and traceable back to source files.
    dateData.screenshots = dirs.flatMap(d => d.pngs.map(p => ({ hourDir: path.basename(d.path), file: path.basename(p), path: path.relative(C.ROOT, p) })));
    // [data-backup] A compressed-only date (compress-date-data + delete-date-screenshots
    // removed the raw hour dirs) has no PNGs left in getCachedDateDirs — carry its archive
    // into the JSON so the data isn't silently dropped, mirroring the ZIP/backup branches.
    try {
      const archPath = await E.findCompressedArchive(dk);
      if (archPath) dateData.archive = archPath;
    } catch (e) { console.warn('[json] failed to include archive for', dk, _sanitizeError(e)); }
    // [+fix#12] Include per-image analysis records
    try {
      dateData.records = await fetchAllDateRecords(dk);
    } catch (e) { console.warn('[json] records fetch failed:', _sanitizeError(e)); }
    // [data-completeness] Carry the date-keyed data-root siblings (organized
    // log-details + userNotes, manual-notes off-screen 补记, imported external
    // entries) into the single-file JSON — mirroring the ZIP branch / exportJsonDay
    // so a json → import round-trip doesn't silently lose these annotations.
    const _sibDataRoot = path.dirname(C.ROOT);
    // 走 DIRENC.readJson 读日志详情：dirEnc 启用+解锁时该文件是密文字节，fsp.readFile 明文读会
    // JSON.parse 抛异常被 catch 静默跳过 → 导出 JSON 永久缺 logDetails 字段。locked 时 value 为
    // null，如实缺省该字段（与未加密的缺失路径一致）。
    try { const _ld = await DIRENC.readJson(path.join(C.LOG_DETAIL_DIR, `${dk}.json`)); if (_ld && _ld.value != null) dateData.logDetails = _ld.value; } catch (e) { /* no log-details for this day */ }
    try { dateData.manualNotes = JSON.parse(await fsp.readFile(path.join(_sibDataRoot, 'manual-notes', `${dk}.json`), 'utf-8')); } catch (e) { /* no manual-notes for this day */ }
    try { const _impEntries = await IMPORTER.readImportedEntries(dk); if (Array.isArray(_impEntries) && _impEntries.length) dateData.imported = { entries: _impEntries }; } catch (e) { /* no imported entries for this day */ }

    jsonResult.dates[dk] = dateData;
  }

  const jsonPath = path.join(exportBaseDir, `${prefix}_报告_${new Date().toISOString().substring(0, 10)}.json`);
  await fsp.writeFile(jsonPath, JSON.stringify(jsonResult, null, 2));
  const stat = await fsp.stat(jsonPath);
  return { ok: true, path: jsonPath, size: stat.size };
}

module.exports = { exportDatesToJson };
