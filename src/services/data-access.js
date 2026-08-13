// services/data-access.js — 数据访问/并发锁出口（目录契约）
// 分类契约：文件 I/O、NDJSON 读写、并发锁、数据清理恢复经本文件对外暴露。
// 当前从 helpers 转发（helpers 保留真实实现，零风险渐进）；未来新增数据访问直接写本文件。
const H = require('./helpers');
const path = require('path');
const crypto = require('crypto');
const fsp = require('fs').promises;

// P3 下沉：从 main.js _sha256Stream 迁入（SHA-256 流式哈希 + 短窗 LRU 缓存）。逻辑零改动。
const _SHA256_CHUNK = 65536;
const _sha256Cache = new Map();
const _SHA256_CACHE_TTL = 120000; // 2-minute cache lifetime — sufficient for backup manifest+verify
const _SHA256_CACHE_MAX = 500;    // LRU eviction limit
// Promote a Map key to the tail on cache hit so eviction (which drops keys().next().value,
// the head) is genuine LRU rather than FIFO-by-insertion: Map re-insertion moves the entry
// to the tail, so the head is always the least-recently-used entry.
function _lruPromote(map, key) {
  if (!map.has(key)) return;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
}

async function sha256Stream(filePath) {
  const cached = _sha256Cache.get(filePath);
  if (cached && Date.now() - cached.ts < _SHA256_CACHE_TTL) { _lruPromote(_sha256Cache, filePath); return cached.hash; }
  const fd = await fsp.open(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.alloc(_SHA256_CHUNK);
    let bytesRead = 0;
    do {
      const result = await fd.read(buf, 0, _SHA256_CHUNK, null);
      bytesRead = result.bytesRead;
      if (bytesRead > 0) hash.update(bytesRead < _SHA256_CHUNK ? buf.subarray(0, bytesRead) : buf);
    } while (bytesRead > 0);
    const digest = hash.digest('hex');
    _sha256Cache.set(filePath, { hash: digest, ts: Date.now() });
    if (_sha256Cache.size > _SHA256_CACHE_MAX) {
      const oldestKey = _sha256Cache.keys().next().value;
      if (oldestKey !== undefined) _sha256Cache.delete(oldestKey);
    }
    return digest;
  } finally {
    await fd.close();
  }
}

// P3 下沉：从 main.js _paginateHourDirs 迁入（小时目录分页，纯函数）。逻辑零改动。
function paginateHourDirs(dirs, fromHour) {
  const sortedDirs = dirs.slice().sort((a, b) => (path.basename(a.path) < path.basename(b.path) ? -1 : path.basename(a.path) > path.basename(b.path) ? 1 : 0));
  let startIdx = 0;
  if (fromHour) {
    startIdx = sortedDirs.findIndex(d => path.basename(d.path) === fromHour);
    if (startIdx < 0) return { status: 'invalid', fromHour };
  }
  if (startIdx >= sortedDirs.length) return { status: 'exhausted', sortedDirs, fromHour };
  return { status: 'ok', sortedDirs, startIdx, d: sortedDirs[startIdx] };
}

// P3 下沉：从 main.js _removeRecordsForFiles 迁入（共享 data.json 记录清理，纯数据操作）。
// Removes records whose referenced image matches one of the given deleted filenames, rewrites the
// NDJSON file (or unlinks it when emptied). Shared by delete-date-screenshots, gallery-delete-screenshots
// and apply-cleanup so the matching + I/O logic stays consistent with verify-data-integrity.
// Returns the number of removed records (0 when the file is absent or nothing matched).
async function removeRecordsForFiles(dataJsonPath, deletedFilenames) {
  const deletedNames = new Set(deletedFilenames.map(f => path.basename(f)));
  if (!deletedNames.size) return 0;
  let removed = 0;
  await H.withFileLock(dataJsonPath, async () => {
    const exists = await fsp.access(dataJsonPath).then(() => true).catch(() => false);
    if (!exists) return;
    const records = await H.readRecords(dataJsonPath);
    // Compare via path.basename(r.image) so legacy/restored records whose image field stores a
    // full path are purged too — matches the app-wide convention (e.g. find-record).
    const filtered = records.filter(r => !r.image || typeof r.image !== 'string' || !deletedNames.has(path.basename(r.image)));
    removed = records.length - filtered.length;
    if (removed === 0) return;
    if (filtered.length > 0) {
      await fsp.writeFile(dataJsonPath, filtered.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
    } else {
      await fsp.unlink(dataJsonPath);
    }
  });
  return removed;
}

module.exports = {
  withFileLock: H.withFileLock,
  _summaryLock: H._summaryLock,
  appendRec: H.appendRec,
  readRecords: H.readRecords,
  readRecordsRaw: H.readRecordsRaw,
  _atomicWriteJson: H._atomicWriteJson,
  _atomicWriteText: H._atomicWriteText,
  _atomicWriteFile: H._atomicWriteFile,
  updateJsonFile: H.updateJsonFile,
  isDataArtifactName: H.isDataArtifactName,
  RECOVERABLE_NAME_RE: H.RECOVERABLE_NAME_RE,
  sweepDataArtifacts: H.sweepDataArtifacts,
  listRecoverableCopies: H.listRecoverableCopies,
  paginateHourDirs,
  sha256Stream,
  removeRecordsForFiles,
};
