// services/export/json-export.js — JSON 导出（F组：单日/区间 JSON 完整包）
// 轮3重构：从 services/export.js 拆出（依赖 core）
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../../config');
const S = require('../summary');
const PRIV = require('../privacy');
const { _atomicWriteJson, _sanitizeError } = require('../helpers');
const core = require('./core');
const { _loadDayLogMasked, _loadDayLog, _fallbackLog, _maskExportFields, _restoreRaw,
        _exportsDir, _exportRootFor, _jsonBytes, _strBytes, _loadManualNotes, _rangeInfo } = core;

async function _buildJsonDayBlock(dayKey, opts) {
  const raw = _restoreRaw(opts);
  const block = {};
  try { const s = await S.loadSummaries(dayKey); if (Array.isArray(s)) block.summaries = raw ? s : _maskExportFields(PRIV.filterBlocksExcluded(s)); } catch (e) { console.warn('[export] json summaries failed for', dayKey, _sanitizeError(e && e.message)); }
  try { const d = await S.loadDiary(dayKey); if (d) block.diary = raw ? d : _maskExportFields(PRIV.filterExcluded(d)); } catch (e) { console.warn('[export] json diary failed for', dayKey, _sanitizeError(e && e.message)); }
  try { const n = await _loadManualNotes(dayKey); if (Array.isArray(n)) block.manualNotes = { notes: raw ? n : _maskExportFields(n) }; } catch (e) { console.warn('[export] json manualNotes failed for', dayKey, _sanitizeError(e && e.message)); }
  try { const l = await _loadDayLog(dayKey); if (l) block.logDetail = raw ? l : _maskExportFields(PRIV.filterLogExcluded(l)); } catch (e) { console.warn('[export] json logDetail failed for', dayKey, _sanitizeError(e && e.message)); }
  try {
    const imp = require('../importer');
    const entries = await imp.readImportedEntries(dayKey);
    if (Array.isArray(entries)) block.imported = { entries: raw ? entries : _maskExportFields(PRIV.filterBlocksExcluded(entries)) };
  } catch (e) { console.warn('[export] json imported failed for', dayKey, _sanitizeError(e && e.message)); }
  return block;
}

async function _loadUserCustomMap() {
  const map = {};
  const base = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
  async function walk(dir, rel) {
    let names = [];
    try { names = await fsp.readdir(dir); } catch (e) { return; }
    for (const n of names) {
      const p = path.join(dir, n);
      const r = rel ? (rel + '/' + n) : n;
      let st = null;
      try { st = await fsp.stat(p); } catch (e) { continue; }
      if (st.isDirectory()) { await walk(p, r); continue; }
      if (!/\.json$/i.test(n)) continue;
      try { map[r] = JSON.parse(await fsp.readFile(p, 'utf-8')); } catch (e) { /* 单文件损坏/读取失败跳过，不阻断 */ }
    }
  }
  await walk(base, '');
  return map;
}

async function _mirrorJsonDayScreenshots(dayKey, packageRoot, outFiles, rawRestore) {
  let screenshotCount = 0;
  let bks = [];
  try { bks = await S.listBlockKeysForDate(dayKey); } catch (e) { bks = []; }
  const _seenHours = new Set();
  for (let i = 0; i < bks.length; i++) {
    let rec = null;
    try { rec = await S.collectBlockRecords(bks[i]); } catch (e) { rec = null; }
    if (!rec || !Array.isArray(rec.pngs)) continue;
    const mon = bks[i].slice(0, 7);
    const hour = bks[i].slice(0, 13);
    const hourKey = mon + '/' + hour;
    // 隐私 gate：data.json 为未打码原始 OCR 记录，共享导出（rawForRestore=false）若写入
    // 即绕过 P2 隐私打码层（与 exportDay 步骤 5-raw-b、records.json 同 gate）——仅 rawRestore
    // 无损导出携带；PNG 截图与压缩归档不受此 gate 约束（图像字节本就含画面，无打码层可绕）。
    if (rawRestore) {
      // 同小时多块共享同一 data.json 目标 —— 仅首个块镜像/入清单，避免重复 I/O 与清单重复条目
      if (!_seenHours.has(hourKey)) {
        _seenHours.add(hourKey);
        try {
          const recSrc = path.join(rec.dir, 'data.json');
          const recDstDir = path.join(packageRoot, mon, hour);
          await fsp.mkdir(recDstDir, { recursive: true });
          await fsp.copyFile(recSrc, path.join(recDstDir, 'data.json'));
          if (outFiles) {
            const recSt = await fsp.stat(path.join(recDstDir, 'data.json'));
            outFiles.push({ relative: hourKey + '/data.json', size: recSt.size });
          }
        } catch (e2r) { /* 单小时 data.json 失败不中断 */ }
      }
    }
    for (let j = 0; j < rec.pngs.length; j++) {
      try {
        const fname = rec.pngs[j];
        const src = path.join(rec.dir, fname);
        const mirDir = path.join(packageRoot, mon, hour);
        await fsp.mkdir(mirDir, { recursive: true });
        await fsp.copyFile(src, path.join(mirDir, fname));
        if (outFiles) {
          const mst = await fsp.stat(path.join(mirDir, fname));
          outFiles.push({ relative: mon + '/' + hour + '/' + fname, size: mst.size });
        }
        screenshotCount++;
      } catch (e2) { /* 单张失败不中断 */ }
    }
  }
  // 5b. 压缩归档兜底：compressed-only 日期（raw 目录已移除）的截图只存于归档 —— 一并镜像
  try {
    const compressedArchivePath = await S.findCompressedArchive(dayKey);
    if (compressedArchivePath) {
      const archBase = path.basename(compressedArchivePath);
      const archDir = path.join(packageRoot, 'archives');
      await fsp.mkdir(archDir, { recursive: true });
      const archDest = path.join(archDir, archBase);
      await fsp.copyFile(compressedArchivePath, archDest);
      if (outFiles) {
        const archStat = await fsp.stat(archDest);
        outFiles.push({ relative: 'archives/' + archBase, size: archStat.size });
      }
      if (screenshotCount === 0) screenshotCount = 1; // 归档已携带说明存在截图源
    }
  } catch (e) { /* 归档可选 */ }
  return screenshotCount;
}

async function exportJsonDay(dayKey, opts) {
  opts = opts || {};
  const rootDir = _exportRootFor(dayKey);
  await fsp.mkdir(rootDir, { recursive: true });
  const days = {};
  days[dayKey] = await _buildJsonDayBlock(dayKey, opts);
  const files = [];
  // 截图伴生镜像（复用 exportDay 步骤 5/5b 备份形状镜像）：JSON 文本本体不含截图字节，
  // 但导出根镜像当日截图 + 压缩归档 —— full-export 包图像完整，不再「只含文本、静默丢图」。
  let jsonShotCount = 0;
  if (opts.includeScreenshots !== false) {
    try {
      jsonShotCount = await _mirrorJsonDayScreenshots(dayKey, rootDir, files, _restoreRaw(opts));
    } catch (e) { console.warn('[export] exportJsonDay screenshots mirror failed', dayKey, _sanitizeError(e && e.message)); }
  }
  // masked 标记：缺省（非 rawForRestore）days 块经 _maskExportFields 打码，必须显式标记，
  // 供 restoreFullExport 识别「共享打码包」并在确认前拒绝还原，防止打码文本静默覆盖真实数据。
  const payload = {
    format: 'ssa-full-export', version: 1, exportedAt: Date.now(),
    from: dayKey, to: dayKey, days: days,
    screenshotsExcluded: !(jsonShotCount > 0),
    masked: !_restoreRaw(opts)
  };
  // 前置警告：JSON 文本不含截图/归档字节 —— 未伴生截图时随包写入，供 UI 在导出确认前
  // 明确提示用户另行保留目录/zip 备份（不再是还原后事后 imagesNotRestored 才发现缺口）。
  if (payload.screenshotsExcluded) {
    payload.warning = '此 JSON 备份不含截图与压缩归档；如需完整备份截图，请另行保留目录/zip 备份。';
  }
  // 顶层 userCustom：kind 级用户自定义文件（含 pipes/ 等子目录，_loadUserCustomMap 递归枚举），
  // 与 exportDay 的 user-custom/ 步骤同源 —— 使 full-export JSON 迁移与目录迁移对称，
  // restoreFullExport 据此写回 user-custom/（嵌套键按子路径建目录），避免迁回静默丢弃自定义数据。
  payload.userCustom = await _loadUserCustomMap();
  const rel = dayKey + '.full-export.json';
  await _atomicWriteJson(path.join(rootDir, rel), payload);
  const st = await fsp.stat(path.join(rootDir, rel));
  files.push({ relative: rel, size: st.size });
  return { rootDir: rootDir, files: files };
}

async function exportJsonRange(fromDay, toDay, opts) {
  opts = opts || {};
  // 区间归一：from>to 时先对调本地变量，使目录名/from-to 字段/文件名与 _rangeInfo 实际聚合的
  // 升序区间一致。
  if (String(fromDay) > String(toDay)) { const t = fromDay; fromDay = toDay; toDay = t; }
  // _rangeInfo 返回 {keys, truncated}：跨度 > MAX_RANGE_DAYS 时 keys 截断为最近 366 天且
  // truncated=true —— 直接硬性拒绝导出（绝不在 <from>_<to> 目录名下静默丢最旧数据，避免被误认为
  // 全量备份），须缩小区间分批导出。
  const rangeInfo = _rangeInfo(fromDay, toDay);
  if (rangeInfo.truncated) return { ok: false, reason: 'range_too_large', maxDays: MAX_RANGE_DAYS };
  const rootDir = path.join(_exportsDir(), fromDay + '_' + toDay);
  await fsp.mkdir(rootDir, { recursive: true });
  const dayKeys = rangeInfo.keys;
  // 区间被截断时（跨度 > MAX_RANGE_DAYS，keys 截为最近 366 天），实际导出从 keys[0] 起：
  // payload.from 须报告真实覆盖起点，不能写满请求区间（避免声称不存在的覆盖）。
  const effFrom = (rangeInfo.truncated && dayKeys.length) ? dayKeys[0] : fromDay;
  const days = {};
  for (let i = 0; i < dayKeys.length; i++) {
    try { days[dayKeys[i]] = await _buildJsonDayBlock(dayKeys[i], opts); }
    catch (e) { console.warn('[export] exportJsonRange day failed for', dayKeys[i], _sanitizeError(e && e.message)); }
  }
  const files = [];
  // 截图伴生镜像（复用 exportDay 步骤 5/5b 备份形状镜像）：逐日把截图 + 压缩归档镜像到
  // 导出根 —— JSON 区间包图像完整，可作全量备份；screenshotsExcluded 如实标记供还原端/UI 决策。
  let jsonShotCount = 0;
  if (opts.includeScreenshots !== false) {
    for (let i = 0; i < dayKeys.length; i++) {
      try { jsonShotCount += await _mirrorJsonDayScreenshots(dayKeys[i], rootDir, files, _restoreRaw(opts)); }
      catch (e) { console.warn('[export] exportJsonRange screenshots mirror failed for', dayKeys[i], _sanitizeError(e && e.message)); }
    }
  }
  // masked 标记：与 exportJsonDay 对称 —— 非 rawForRestore 时 days 块打码，供还原端识别拒绝。
  const payload = {
    format: 'ssa-full-export', version: 1, exportedAt: Date.now(),
    from: effFrom, to: toDay, days: days,
    screenshotsExcluded: !(jsonShotCount > 0),
    masked: !_restoreRaw(opts),
    truncated: rangeInfo.truncated
  };
  if (payload.screenshotsExcluded) {
    // 前置警告：JSON 文本不含截图/归档字节，供 UI 在导出确认前提示用户另行保留目录/zip 备份。
    payload.warning = '此 JSON 备份不含截图与压缩归档；如需完整备份截图，请另行保留目录/zip 备份。';
  }
  // 顶层 userCustom（含 pipes/ 等子目录，_loadUserCustomMap 递归枚举）—— 与 exportJsonDay 对称，
  // 供迁回完整还原 user-custom/（restoreFullExport 嵌套键按子路径写回）。
  payload.userCustom = await _loadUserCustomMap();
  const rel = fromDay + '_' + toDay + '.full-export.json';
  await _atomicWriteJson(path.join(rootDir, rel), payload);
  const st = await fsp.stat(path.join(rootDir, rel));
  files.push({ relative: rel, size: st.size });
  return { rootDir: rootDir, files: files, truncated: rangeInfo.truncated };
}

module.exports = { exportJsonDay, exportJsonRange };
