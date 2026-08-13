const { app, session, BrowserWindow, ipcMain, desktopCapturer, screen, shell, dialog, Tray, Menu, nativeImage, safeStorage, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const net = require('net');
const { pathToFileURL } = require('url');
const crypto = require('crypto');
const os = require('os');
const C = require('./config');
const { analyze, testAPIConnection, glmText } = require('./glm');
const E = require('./engine');
const { _sanitizeError: _safeErrMsg, _atomicWriteJson, sanitizePromptContext } = require('./services').helpers;
const { _log } = require('./services').log; // 轮9：分级日志统一入口
const { isDayActiveBlock, isDateInRange } = require('./services').dateUtilsShared;
const { sha256Stream, removeRecordsForFiles } = require('./services').dataAccess; // P3 下沉：_sha256Stream/_removeRecordsForFiles 迁 services
const { buildSections } = require('./services').sections; // 日志分段单一真源：bullets→sections 聚类（_buildSections / export.js _groupSections 共用）
const ANALYTICS = require('./services').analytics;
const SEARCH = require('./services').search;
const EXPORT = require('./services').export;
const S = require('./main-state'); // 轮7：共享状态唯一真源
const CUSTOM = require('./services').customize;
const MANUAL = require('./services').manual;
const GOALS = require('./services').goals;
const TAGS = require('./services').tags;
const THEME = require('./services').theme;
const IMPORTER = require('./services').importer;
const BACKUP = require('./services').backup; // P3 受控下沉：备份域服务
const UPDATER = require('./services').updater;
const KANBAN = require('./services').kanban;
const STATVIEWS = require('./services').statviews; // 多维统计命名视图（P2：views.json 读写，逻辑全在 services）
const CAPMODE = require('./services').captureMode; // 事件驱动采集模式决策（默认关，P2 补充采集源）
const PIPES = require('./services').pipes; // 轻量插件（Pipes 式）：JSON 定义 AI agent，复用 GLM 管线生成日报/周报/摘要
const DIRENC = require('./services').dirEncrypt; // 目录级可选 AES-GCM 加密（P3）：逻辑全在 services，main.js 仅 IPC 薄分发 + 持久化
const OCR = require('./services').offlineOcr; // 可选离线 OCR（P3）：云端优先回退 + worker 隔离推理，逻辑全在 services，main.js 仅薄分发
const PROV = require('./services').providers; // BYO-LLM 供应商列表（P3）：逻辑全在 services，main.js 仅 IPC 薄分发 + 密钥加解密 + 持久化

// Vendored SheetJS 'xlsx' 0.20.3 — final unmaintained Community Edition (last
// advisory CVE-2023-30533 fixed only up to 0.19.3). ACCEPTED residual: used
// ONLY to WRITE XLSX from the app's own local JSON, never to parse untrusted
// files. Integrity pinned by scripts/verify-vendor-checksum.js (run at
// start/test). If the writer is ever extended to parse user-supplied workbooks,
// migrate to a maintained library (e.g. 'exceljs') and drop this pin.
const XLSX = require('../vendor/xlsx');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const https = require('https');
const http = require('http');

// --- Named constants (replaces magic numbers) ---
const PBKDF2_ITERATIONS = 100000;

// ── Constants ──
// INITIAL_DELAY is now sourced from C.INITIAL_DELAY (config.js) to respect user overrides
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验
const CLOUD_UPLOAD_TIMEOUT = 120000;   // 云备份上传超时：120s
const HTTPS_PORT = 443;
const HTTP_PORT = 80;
const MAX_EXPORT_HISTORY = 50;         // 导出/备份历史最大条数
const BLOCK_SUMM_DELAY_MS = 2000;      // 队列逐块汇总间隔
const SUMM_CYCLE_START_DELAY = 5000;   // 汇总循环启动延迟
// Time-sync throttle: push the main-process wall clock to the renderer only every
// BLOCK_MINUTES (10 min), or immediately on a wall-clock jump > 1s. Preload's
// get-time-offset poll already covers routine drift, so a per-tick push is redundant.
const TIME_SYNC_THROTTLE_MS = C.BLOCK_MINUTES * 60000;
const WALL_CLOCK_JUMP_TOLERANCE_MS = 1000;
// Cloud backup upload retry policy: count + backoff ladder (1s/4s/15s = exponential backoff).
// Hoisted to module-level named constants; source from config.js if these ever become user-tunable.
const MAX_UPLOAD_RETRIES = 3;
const UPLOAD_RETRY_DELAYS_MS = [1000, 4000, 15000];
const DIARY_REGEN_THRESHOLD = 1.5;     // 日记重建阈值倍数
const PDF_THUMB_ASPECT = 0.75; // PDF 缩略图宽高比（4:3）
const MAX_DIR_CACHE_ENTRIES = 100; // 目录缓存 LRU 上限（条）
const BACKUP_SIZE_BUFFER_FACTOR = 1.2;      // 备份所需空间冗余系数（20% 余量）
const BACKUP_MIN_BYTES = 100 * 1024 * 1024; // 备份所需空间最小下限（100MB）
const BACKUP_CATCHUP_GRACE_MS = 5 * 60 * 1000; // 启动补跑宽限期：计划备份时间已过但未超过该时长则不补跑（避免刚过点重启即触发）
const INTEGRITY_ISSUES_MAX = 200;      // 完整性检查最多问题数
const WIN_WIDTH = 1020;
const WIN_HEIGHT = 680;
const WIN_MIN_WIDTH = 860;
const WIN_MIN_HEIGHT = 580;
const TRAY_ICON_SIZE = 16;
const COMPRESS_TIMEOUT_MS = 300000;    // 压缩超时时间：5 分钟
const IPC_STRING_MAX_LENGTH = 100000;  // IPC 字符串最大长度
const IPC_DATA_MAX_SIZE = 512000;      // IPC 数据序列化限制最大字节数
const SEARCH_MAX_DAYS = 90;            // 活动搜索最大天数范围
const SEARCH_MAX_FILES = 2000;         // 活动搜索最大读取文件数
const _SAVE_SETTINGS_DEBOUNCE_MS = 200; // saveSettings debounce window (ms)
const MAX_PAGE_GUARD = 64;           // 日期记录分页游标循环最大页数（防失控）
const EXPORT_STEP_TYPES = 3;         // 每种导出格式的步骤类型数（summaries + diaries + records）
const PDF_THUMB_LIMIT = 9;           // PDF 报告每日期最多截图缩略图数
const PDF_GRID_COLS = 3;             // PDF 截图缩略图网格列数
const PDF_GRID_GUTTER = 8;           // PDF 截图缩略图网格间距（px）
const LOG_WRITE_RETRIES = 3;         // 日志文件写入失败重试次数
const AUTO_ORGANIZE_THROTTLE_MS = 5 * 60 * 1000; // 日志详情自动整理节流（≥5 分钟）
const SECTION_GAP_IDLE_MINUTES = C.SECTION_GAP_IDLE_MINUTES; // 日志详情分段判定的空闲间隔阈值（分钟），引用 config.js 单一真源

// ── Settings persistence (survives EXE packaging) ──
let settings = {};
// [security] PBKDF2 seed trust boundary: when safeStorage (DPAPI/Keychain) is unavailable this
// random 32-byte seed is the passphrase protecting the '$pbkdf2$' ciphertext in settings.json.
// To keep decryption robust across restarts the seed IS persisted to userData/.pbkdf2_seed with
// restrictive 0600 permissions. That makes it a plaintext key on disk, so 'encryption at rest'
// here is only as strong as the userData directory ACLs + file mode — the same trust boundary as
// settings.json itself. The seed file is deliberately NEVER unlinked (on read or on clear-key):
// unlinking would orphan every existing '$pbkdf2$' blob — encryptedApiKey, encryptedBackupEndpoint,
// llmProviderKeys — on the next launch, so the seed is kept for the life of the userData directory
// and only replaced when a new seed is generated.
function _pbkdf2SeedPath() { return path.join(app.getPath('userData'), '.pbkdf2_seed'); }
function _readPbkdf2Seed() {
  if (S._pbkdf2SeedMemory) return S._pbkdf2SeedMemory;
  // Read a (possibly legacy) seed file into memory. The file is NOT unlinked: deleting it would
  // make every existing '$pbkdf2$' blob encrypted under this seed undecryptable after a restart.
  const p = _pbkdf2SeedPath();
  try {
    if (fs.existsSync(p)) {
      const s = fs.readFileSync(p, 'utf-8').trim();
      if (s) { S._pbkdf2SeedMemory = s; return s; }
    }
  } catch (e) { console.warn('[settings] failed to read PBKDF2 seed file:', _safeErrMsg(e)); }
  return null;
}
function _writePbkdf2Seed(seed) {
  // Persist with 0600 mode so the seed survives restarts and existing '$pbkdf2$' blobs remain
  // decryptable; mirror into memory so repeated reads avoid disk I/O.
  S._pbkdf2SeedMemory = seed;
  const p = _pbkdf2SeedPath();
  try { fs.writeFileSync(p, seed, { encoding: 'utf-8', mode: 0o600 }); }
  catch (e) { console.warn('[settings] failed to persist PBKDF2 seed file:', _safeErrMsg(e)); }
}
function _deletePbkdf2Seed() {
  const p = _pbkdf2SeedPath();
  try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { console.warn('[settings] failed to delete PBKDF2 seed file:', _safeErrMsg(e)); }
  S._pbkdf2SeedMemory = null;
}
// [security] Cloud-backup presigned endpoint encryption — mirrors the encryptedApiKey scheme.
// The live presigned PUT URL (time-limited, write-scoped S3/OSS credential) is encrypted at rest
// via safeStorage (preferred) or PBKDF2 fallback, and only decrypted into memory at runtime. The
// plaintext URL is never written to settings.json.
function _encryptBackupEndpoint(raw) {
  if (!raw) return '';
  if (safeStorage.isEncryptionAvailable()) {
    return 'safe:' + safeStorage.encryptString(raw).toString('base64');
  }
  // [SECURITY] Fail closed (mirrors _applyKeyConfig): never write a '$pbkdf2$' blob. The disk-seeded
  // passphrase (userData/.pbkdf2_seed) sits beside the ciphertext in settings.json and the '0600' mode
  // is not ACL-enforced on Windows, so it is obfuscation, not at-rest encryption. Return a sentinel so
  // the caller drops the plaintext instead of persisting an unwrap-able ciphertext.
  console.warn('[SECURITY] safeStorage unavailable — refusing to persist cloud-backup endpoint (secure_storage_unavailable)');
  return 'secure_storage_unavailable';
}
function _decryptBackupEndpoint(blob) {
  if (!blob) return '';
  if (blob.startsWith('safe:') && safeStorage.isEncryptionAvailable()) {
    try { return safeStorage.decryptString(Buffer.from(blob.slice(5), 'base64')); } catch (e) { console.warn('[settings] endpoint safeStorage decrypt failed:', _safeErrMsg(e)); return ''; }
  }
  if (blob.startsWith('$pbkdf2$')) {
    const p2parts = blob.split('$');
    if (p2parts.length === 5) {
      try {
        const fsalt = Buffer.from(p2parts[2], 'base64');
        const fiv = Buffer.from(p2parts[3], 'base64');
        const fencrypted = Buffer.from(p2parts[4], 'base64');
        let epPass = _readPbkdf2Seed();
        if (!epPass) throw new Error('PBKDF2 password not available (safeStorage unavailable)');
        const fkey = crypto.pbkdf2Sync(epPass, fsalt, PBKDF2_ITERATIONS, 32, 'sha512');
        const fdecipher = crypto.createDecipheriv('aes-256-cbc', fkey, fiv);
        return Buffer.concat([fdecipher.update(fencrypted), fdecipher.final()]).toString('utf-8');
      } catch (e) { console.warn('[settings] endpoint PBKDF2 decrypt failed:', _safeErrMsg(e)); return ''; }
    }
  }
  return '';
}
// [security] 通用持久化密钥加密（BYO-LLM 供应商密钥复用 safeStorage/PBKDF2 方案）。
// 与 _encryptBackupEndpoint/_decryptBackupEndpoint 同一套加密格式：明文永不落盘，
// 仅存 'safe:' / '$pbkdf2$' 密文 blob。渲染层不可见（安全隔离）。
function _encryptPersistedSecret(raw) {
  if (!raw) return '';
  if (safeStorage.isEncryptionAvailable()) {
    return 'safe:' + safeStorage.encryptString(raw).toString('base64');
  }
  // [SECURITY] Fail closed (mirrors _applyKeyConfig): never write a '$pbkdf2$' blob. The disk-seeded
  // passphrase (userData/.pbkdf2_seed) sits beside the ciphertext in settings.json and the '0600' mode
  // is not ACL-enforced on Windows, so it is obfuscation, not at-rest encryption. Return a sentinel so
  // the caller fails the save instead of persisting an unwrap-able ciphertext.
  console.warn('[SECURITY] safeStorage unavailable — refusing to persist provider secret (secure_storage_unavailable)');
  return 'secure_storage_unavailable';
}
function _decryptPersistedSecret(blob) {
  if (!blob) return '';
  if (blob.startsWith('safe:') && safeStorage.isEncryptionAvailable()) {
    try { return safeStorage.decryptString(Buffer.from(blob.slice(5), 'base64')); } catch (e) { console.warn('[settings] secret safeStorage decrypt failed:', _safeErrMsg(e)); return ''; }
  }
  if (blob.startsWith('$pbkdf2$')) {
    const p2parts = blob.split('$');
    if (p2parts.length === 5) {
      try {
        const fsalt = Buffer.from(p2parts[2], 'base64');
        const fiv = Buffer.from(p2parts[3], 'base64');
        const fencrypted = Buffer.from(p2parts[4], 'base64');
        let epPass = _readPbkdf2Seed();
        if (!epPass) throw new Error('PBKDF2 password not available (safeStorage unavailable)');
        const fkey = crypto.pbkdf2Sync(epPass, fsalt, PBKDF2_ITERATIONS, 32, 'sha512');
        const fdecipher = crypto.createDecipheriv('aes-256-cbc', fkey, fiv);
        return Buffer.concat([fdecipher.update(fencrypted), fdecipher.final()]).toString('utf-8');
      } catch (e) { console.warn('[settings] secret PBKDF2 decrypt failed:', _safeErrMsg(e)); return ''; }
    }
  }
  // [legacy] encryptedApiKey is stored as RAW safeStorage base64 (no 'safe:' prefix) by
  // _applyKeyConfig and the on-load migration in loadSettings — accept that canonical format too
  // so llm-provider-activate / llm-provider-delete / llm-provider-remove-key / PROV.restoreActive
  // can all decrypt the persisted API key (previously only '$pbkdf2$'-prefixed blobs worked).
  if (safeStorage.isEncryptionAvailable()) {
    try { return safeStorage.decryptString(Buffer.from(blob, 'base64')); }
    catch (e) { console.warn('[settings] secret raw-base64 safeStorage decrypt failed:', _safeErrMsg(e)); }
  }
  return '';
}
// Restore all overridable config values from persisted settings (with Number() coercion for type safety).
// Single source of truth shared by loadSettings() and the backup-restore import path so both apply exactly
// the same overrides (privacyMaskExport/privacyScanDays/allowLocalDev/allowLocalDevConfirmed included) —
// previously the import copy drifted and silently dropped those privacy settings on restore.
function _applySettingsOverrides() {
  if (settings.captureMode !== undefined && settings.captureMode !== null) C.setCaptureMode(settings.captureMode);
  if (settings.interval !== undefined && settings.interval !== null) C.setIntervalOverride(Number(settings.interval) * 1000);
  if (settings.compressLevel !== undefined && settings.compressLevel !== null) C.setCompressLevel(Number(settings.compressLevel));
  if (settings.summInterval !== undefined && settings.summInterval !== null) C.setSummIntervalOverride(Number(settings.summInterval) * 60000);
  if (settings.glmApiAbort !== undefined && settings.glmApiAbort !== null) C.setGlmApiAbortOverride(Number(settings.glmApiAbort) * 1000);
  if (settings.summAbort !== undefined && settings.summAbort !== null) C.setSummAbortOverride(Number(settings.summAbort) * 1000);
  if (settings.maxW !== undefined && settings.maxW !== null) C.setMaxW(Number(settings.maxW));
  if (settings.maxLogs !== undefined && settings.maxLogs !== null) C.setMaxLogs(Number(settings.maxLogs));
  if (settings.initialDelay !== undefined && settings.initialDelay !== null) C.setInitialDelayOverride(Number(settings.initialDelay) * 1000);
  if (settings.backupPollInterval !== undefined && settings.backupPollInterval !== null) C.setBackupPollMsOverride(Number(settings.backupPollInterval) * 60000);
  if (settings.cleanupPollInterval !== undefined && settings.cleanupPollInterval !== null) C.setCleanupPollMsOverride(Number(settings.cleanupPollInterval) * 60000);
  if (settings.allowLocalDev !== undefined) C.setAllowLocalDev(settings.allowLocalDev);
  if (settings.allowLocalDevConfirmed !== undefined) C.setAllowLocalDevConfirmed(settings.allowLocalDevConfirmed);
  if (settings.privacyMaskExport !== undefined) C.setPrivacyMaskExport(!!settings.privacyMaskExport);
  if (settings.rawRestoreExport !== undefined) C.setRawRestoreExport(!!settings.rawRestoreExport);
  if (settings.privacyScanDays !== undefined && settings.privacyScanDays !== null && Number(settings.privacyScanDays) > 0) C.setPrivacyScanDays(Number(settings.privacyScanDays));
  // P2 隐私排除列表（进程名/窗口关键词/PII 正则）：缺失/非法字段由 setExclusionList 归一化回退
  if (settings.exclusionList && typeof settings.exclusionList === 'object') {
    try { C.setExclusionList(settings.exclusionList); } catch (e) { console.warn('[settings] exclusionList restore failed:', _safeErrMsg(e)); }
  }
  if (settings.activeHourStart !== undefined) C.setActiveHourStart(Number(settings.activeHourStart));
  if (settings.activeHourEnd !== undefined) C.setActiveHourEnd(Number(settings.activeHourEnd));
  if (settings.diaryInterval !== undefined && settings.diaryInterval !== null && Number(settings.diaryInterval) > 0) {
    S._diaryIntervalMs = Math.max(60000, Math.min(240 * 60000, Number(settings.diaryInterval) * 60000));
  } else if (settings.diaryInterval !== undefined && settings.diaryInterval !== null) {
    delete settings.diaryInterval; // legacy persisted 0 / non-positive: normalize to absent so _settingsFull matches the running timer
  }
  // Restore cleanup policy
  if (settings.cleanupRetentionDays != null) C.setCleanupRetentionDays(Math.max(1, Math.min(365, Number(settings.cleanupRetentionDays) || 30)));
  if (settings.cleanupStrategy) C.setCleanupStrategy && C.setCleanupStrategy(settings.cleanupStrategy);
  if (settings.cleanupSchedule) C.setCleanupSchedule && C.setCleanupSchedule(settings.cleanupSchedule);
  if (settings.cleanupTime) C.setCleanupTime && C.setCleanupTime(settings.cleanupTime);
  // Restore theme (亮/暗双主题) — 缺失/非法值由 THEME.normalizeTheme 回退 'dark'
  if (typeof settings.theme === 'string') C.setTheme(THEME.normalizeTheme(settings.theme));
  // Restore offline OCR toggle (P3, default off) — 缺失/非法值由 setter 回退 false
  if (settings.offlineOcrEnabled !== undefined) C.setOfflineOcrEnabled(!!settings.offlineOcrEnabled);
  // Restore auto-organize log toggle (log-details page, default on) — 缺失/非法值由 setter 回退 true
  if (settings.autoOrganizeLog !== undefined) C.setAutoOrganizeLog(!!settings.autoOrganizeLog);
}
async function loadSettings() {
  try {
    const p = path.join(app.getPath('userData'), 'settings.json');
    settings = JSON.parse(fs.readFileSync(p, 'utf-8'));
    // Decrypt API key if safeStorage-encrypted variant exists (preferred over plaintext)
    let apiKey = '';
    if (settings.encryptedApiKey && safeStorage.isEncryptionAvailable()) {
      try { apiKey = safeStorage.decryptString(Buffer.from(settings.encryptedApiKey, 'base64')); } catch (e) {
	        console.warn('[settings] safeStorage decryption failed:', _safeErrMsg(e));
	        if (C.auditLog) C.auditLog('safeStorage-decrypt-fallback', { error: _safeErrMsg(e) }, 'fallback-to-plaintext');
	      }
    }
    let _needsMigration = false;
    // [security] Startup sweep: the legacy plaintext PBKDF2 passphrase field (_pbkdf2Pass) and any
    // stale _pbkdf2Seed field must never persist in settings.json. Delete them unconditionally here,
    // BEFORE any read/write path, so a crash between write and delete can never leave key material in
    // the clear beside the encryptedApiKey blob — and so _pbkdf2Pass is never re-read as a passphrase
    // source anywhere in this session. The deletion is persisted below when _needsMigration triggers
    // saveSettings().
    if (settings._pbkdf2Pass !== undefined || settings._pbkdf2Seed !== undefined) {
      // [migration] The legacy passphrase lived inside settings.json (plaintext `_pbkdf2Pass` in
      // the old released format, or a stale `_pbkdf2Seed`). Transfer its value into the new
      // dedicated .pbkdf2_seed file (0600) BEFORE deleting it — but only when no seed file exists
      // yet, since an existing seed file is authoritative. Otherwise every existing '$pbkdf2$' blob
      // (encryptedApiKey / encryptedBackupEndpoint / llmProviderKeys) becomes undecryptable on this
      // very upgrade and the user's saved API key is silently dropped on the next save.
      const _legacySeed = settings._pbkdf2Pass || settings._pbkdf2Seed;
      if (_legacySeed && !_readPbkdf2Seed()) { _writePbkdf2Seed(_legacySeed); }
      delete settings._pbkdf2Pass;
      delete settings._pbkdf2Seed;
      _needsMigration = true;
    }
    // Fallback AES decryption: only PBKDF2 format "$pbkdf2$salt$iv$encrypted"
    if (!apiKey && settings.encryptedApiKey) {
      try {
        if (settings.encryptedApiKey.startsWith('$pbkdf2$')) {
          const p2parts = settings.encryptedApiKey.split('$');
          if (p2parts.length === 5) {
            const fsalt = Buffer.from(p2parts[2], 'base64');
            const fiv = Buffer.from(p2parts[3], 'base64');
            const fencrypted = Buffer.from(p2parts[4], 'base64');
            let fpbkdf2Pass = _readPbkdf2Seed();
            if (!fpbkdf2Pass) throw new Error('PBKDF2 password not available (safeStorage unavailable and no stored key)');
            const fkey = crypto.pbkdf2Sync(fpbkdf2Pass, fsalt, PBKDF2_ITERATIONS, 32, 'sha512');
            const fdecipher = crypto.createDecipheriv('aes-256-cbc', fkey, fiv);
            apiKey = Buffer.concat([fdecipher.update(fencrypted), fdecipher.final()]).toString('utf-8');
          }
        } else if (settings.encryptedApiKey.includes(':')) {
          // Legacy deterministic format removed for security; will re-encrypt on next save
          console.warn('[settings] legacy deterministic encryptedApiKey format detected, migration required on next save');
          _needsMigration = true;
        }
      } catch (e) { console.warn('[settings] fallback decryption failed:', _safeErrMsg(e)); }
    }
    // Legacy plaintext fallback removed for security — migrate/remove plaintext keys on load.
    // Runs whenever a plaintext glmApiKey exists (even if a key was already decrypted from
    // encryptedApiKey) so a plaintext copy is never left on disk on any write path.
    if (settings.glmApiKey) {
      console.warn('[settings] migrating legacy plaintext API key to encrypted format');
      try {
        if (!apiKey) {
          if (safeStorage.isEncryptionAvailable()) {
            // [security] safeStorage available → encrypt via DPAPI/Keychain (no disk seed).
            settings.encryptedApiKey = safeStorage.encryptString(settings.glmApiKey).toString('base64');
            apiKey = settings.glmApiKey;
          } else {
            // [SECURITY] Fail closed (mirrors _applyKeyConfig): with safeStorage unavailable we
            // REFUSE to persist the legacy key via the disk-seeded PBKDF2 fallback — the seed
            // written to userData/.pbkdf2_seed sits beside the ciphertext in settings.json and
            // is pure obfuscation, not at-rest encryption. Drop the plaintext copy instead; the
            // user must re-enter the key once secure storage is available.
            console.warn('[SECURITY] safeStorage unavailable — dropping legacy plaintext API key (refusing disk-seeded PBKDF2 persistence)');
          }
        } else {
          console.warn('[settings] encrypted key already available; dropping legacy plaintext copy');
        }
        delete settings.glmApiKey;
        _needsMigration = true;
      } catch (migrateErr) {
        console.warn('[settings] plaintext migration failed:', _safeErrMsg(migrateErr));
      }
    } else if (!apiKey) {
      console.warn('[settings] no decrypted API key available');
    }
    if (apiKey) {
      C.setProvider(settings.provider || 'glm', apiKey);
    } else {
      C.setProvider(settings.provider || 'glm', '');
    }
    apiKey = ''; // Clear string ref from V8 heap after consumption
    if (settings.model) C.setModel(settings.model);
    if (settings.customEndpoint || settings.customModel) {
      // skipProviderCheck + skipSSRF: endpoint 在 set-custom-endpoint 保存时已通过完整 SSRF 校验，
      // reload 持久化设置不应重跑私网/元数据/DNS 校验（会话确认标志 load 时恒为 false），
      // 否则每次重启都会静默丢弃指向私网/保留 IP 的自定义 endpoint。
      await C.setCustomConfig(settings.customEndpoint, settings.customModel, true, true);
    }
    if (settings.customModel && !settings.customEndpoint) {
      await C.setCustomConfig('', settings.customModel, false, true);
    }
    if (settings.dataRoot) C.setDataRoot(settings.dataRoot);
    // [state-sync] Rebind summary.js's fs.watch to the (possibly changed) active
    // data root — the watcher is created once at module load on the default root
    // and would otherwise keep monitoring the wrong directory for the session.
    E.rebindWatcher();
    // Apply defaults for visual settings (single source of truth: _VISUAL_DEFAULTS)
    settings.fontSize = settings.fontSize ?? _VISUAL_DEFAULTS.fontSize;
    settings.bgOpacity = settings.bgOpacity ?? _VISUAL_DEFAULTS.bgOpacity;
    settings.bgColor = settings.bgColor ?? _VISUAL_DEFAULTS.bgColor;
    settings.flashIntensity = settings.flashIntensity ?? 0;
    settings.flowIntensity = settings.flowIntensity ?? 0;
    settings.cloudBackupEnabled = settings.cloudBackupEnabled ?? false;
    settings.backupCloudEndpoint = settings.backupCloudEndpoint ?? '';
    // [security] Migrate any legacy plaintext presigned endpoint into an encrypted field and
    // rebuild the runtime holder from the encrypted copy — the live write-scoped presigned URL
    // is never persisted to settings.json at rest.
    if (settings.backupCloudEndpoint) {
      let _encEp;
      try { _encEp = _encryptBackupEndpoint(settings.backupCloudEndpoint); }
      catch (e) { _encEp = 'secure_storage_unavailable'; }
      if (_encEp !== 'secure_storage_unavailable') { settings.encryptedBackupEndpoint = _encEp; _needsMigration = true; }
      else {
        // [SECURITY] Fail closed (mirrors _applyKeyConfig): with safeStorage unavailable we REFUSE
        // to persist the legacy endpoint via the disk-seeded PBKDF2 fallback (seed file sits beside
        // the ciphertext — pure obfuscation). Drop the plaintext copy instead; the user must
        // re-enter the endpoint once secure storage is available.
        settings.backupCloudEndpoint = '';
        console.warn('[SECURITY] safeStorage unavailable — dropping legacy plaintext backup endpoint (refusing disk-seeded PBKDF2 persistence)');
      }
    }
    delete settings.backupCloudEndpoint;
    if (settings.encryptedBackupEndpoint) {
      try { settings.backupCloudEndpoint = _decryptBackupEndpoint(settings.encryptedBackupEndpoint) || ''; }
      catch (e) { console.warn('[settings] endpoint decrypt failed:', _safeErrMsg(e)); settings.backupCloudEndpoint = ''; }
    }
    // [security] Migrate legacy '$pbkdf2$' blobs → safeStorage now that DPAPI/Keychain is available,
    // then delete the disk-seeded passphrase file so no plaintext key remains at rest. The '$pbkdf2$'
    // READ path stays for offline/legacy-only scenarios where safeStorage is STILL unavailable.
    if (safeStorage.isEncryptionAvailable()) {
      let _migratedAny = false;
      const _migratePbkdf2Blob = (blob, decryptFn) => {
        if (typeof blob !== 'string' || !blob.startsWith('$pbkdf2$')) return blob;
        const _dec = decryptFn(blob);
        if (!_dec) return blob; // corrupt / seed missing → keep legacy blob, do not orphan
        _migratedAny = true;
        return 'safe:' + safeStorage.encryptString(_dec).toString('base64');
      };
      if (settings.encryptedBackupEndpoint) {
        settings.encryptedBackupEndpoint = _migratePbkdf2Blob(settings.encryptedBackupEndpoint, _decryptBackupEndpoint);
      }
      if (settings.llmProviderKeys && typeof settings.llmProviderKeys === 'object') {
        for (const _kid of Object.keys(settings.llmProviderKeys)) {
          settings.llmProviderKeys[_kid] = _migratePbkdf2Blob(settings.llmProviderKeys[_kid], _decryptPersistedSecret);
        }
      }
      if (typeof settings.encryptedApiKey === 'string' && settings.encryptedApiKey.startsWith('$pbkdf2$')) {
        const _p = settings.encryptedApiKey.split('$');
        let _apiDec = '';
        if (_p.length === 5) {
          try {
            const _s = Buffer.from(_p[2], 'base64'), _iv = Buffer.from(_p[3], 'base64'), _c = Buffer.from(_p[4], 'base64');
            const _pass = _readPbkdf2Seed();
            if (_pass) {
              const _k = crypto.pbkdf2Sync(_pass, _s, PBKDF2_ITERATIONS, 32, 'sha512');
              const _d = crypto.createDecipheriv('aes-256-cbc', _k, _iv);
              _apiDec = Buffer.concat([_d.update(_c), _d.final()]).toString('utf-8');
            }
          } catch (e) { _apiDec = ''; }
        }
        if (_apiDec) { settings.encryptedApiKey = safeStorage.encryptString(_apiDec).toString('base64'); _migratedAny = true; }
      }
      if (_migratedAny) { _deletePbkdf2Seed(); _needsMigration = true; }
    }
    // [persist] Save only now that ALL migrations (API key + cloud endpoint) are complete, so a
    // legacy plaintext backupCloudEndpoint is purged from settings.json on this very load.
    if (_needsMigration) { saveSettings().catch(e => console.warn('[settings] post-migration save failed:', _safeErrMsg(e))); }
    settings.backupDir = settings.backupDir ?? '';
    settings.backupSchedule = settings.backupSchedule ?? 'none';
    settings.backupTime = settings.backupTime ?? '02:00';
    settings.backupRetentionDays = settings.backupRetentionDays ?? 0;
    settings.backupPollInterval = settings.backupPollInterval ?? 60;
    settings.cleanupPollInterval = settings.cleanupPollInterval ?? 1;
    settings.backupEncrypt = settings.backupEncrypt ?? false;
    // [dir-encrypt] Restore directory-level encryption toggle + salted one-time verification hash
    // (password/key is never persisted — only PBKDF2 salt + key-bound HMAC hash). Derived key stays
    // out of memory at startup → locked state; user must unlock via encrypt-unlock before reads decrypt.
    if (settings.dirEncEnabled) {
      try {
        C.setDirEncState(true,
          typeof settings.dirEncSalt === 'string' ? settings.dirEncSalt : '',
          typeof settings.dirEncHash === 'string' ? settings.dirEncHash : '');
      } catch (e) { console.warn('[settings] dirEnc state restore failed:', _safeErrMsg(e)); }
    }
    // Restore all overridable config values from persisted settings (single source of truth: _applySettingsOverrides)
    _applySettingsOverrides();
    // [config-restore] 持久化 maxLogs 已写入 C.MAX_LOGS，但运行时日志环形缓冲以模块加载默认容量 40
    // 构造：不重建则重启后 UI 仍只显示 40 条（loadTodayState 的 logs.replace 只会按当前 _max 封顶）。
    // 镜像 set-maxlogs IPC 的重建逻辑：按恢复容量重建，仅保留最新记录。
    if (logs.length !== C.MAX_LOGS) {
      const _old = logs.slice();
      logs = new _LogRingBuffer(C.MAX_LOGS);
      logs.replace(_old.slice(0, C.MAX_LOGS));
    }
    // BYO-LLM 供应商列表（P3）：恢复元数据 + 逻辑活动供应商 + 激活运行时
    await _restoreLlmProvidersFromSettings();
  } catch (e) { console.warn('[settings] load failed:', _safeErrMsg(e)); settings = {}; }
}
async function saveSettings() {
  try {
    const dir = app.getPath('userData');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // [3] Atomic write: write to .tmp then rename to prevent settings corruption on crash
    const tmpPath = path.join(dir, 'settings.json.tmp');
    const finalPath = path.join(dir, 'settings.json');
    // [security] Never persist the live presigned endpoint URL (write-scoped S3/OSS credential)
    // in plaintext: gap-fill encryption for any in-memory plaintext copy (imported/legacy),
    // strip the plaintext field before write, then restore it for runtime use.
    let _restoreEp;
    if (settings.backupCloudEndpoint) {
      if (!settings.encryptedBackupEndpoint) {
        let _encEp;
        try { _encEp = _encryptBackupEndpoint(settings.backupCloudEndpoint); }
        catch (e) { _encEp = 'secure_storage_unavailable'; }
        if (_encEp !== 'secure_storage_unavailable') settings.encryptedBackupEndpoint = _encEp;
        else console.warn('[settings] endpoint encrypt on save skipped: secure storage unavailable');
      }
      _restoreEp = settings.backupCloudEndpoint;
      delete settings.backupCloudEndpoint;
    }
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2));
      fs.renameSync(tmpPath, finalPath);
    } finally {
      // Always restore the in-memory runtime holder even if write/rename failed — otherwise a
      // transient disk error would silently drop the live endpoint for the rest of the session.
      if (_restoreEp !== undefined) settings.backupCloudEndpoint = _restoreEp;
    }
    return true;
  } catch (e) { console.error('[settings] save failed:', _safeErrMsg(e)); return false; }
}

// ██ O(1) ring buffer for log rotation — replaces logs.unshift()+truncation O(n) per tick ██
class _LogRingBuffer {
  constructor(maxSize) {
    this._max = maxSize;
    this._buf = new Array(maxSize);
    this._offset = 0;
    this._len = 0;
  }
  get length() { return this._len; }
  set length(v) { if (v === 0) this.clear(); }
  // Prepend: O(1) — item becomes index 0 (newest)
  unshift(item) {
    this._offset = (this._offset - 1 + this._max) % this._max;
    this._buf[this._offset] = item;
    if (this._len < this._max) this._len++;
  }
  // Index access: 0 = newest
  at(index) {
    if (index < 0 || index >= this._len) return undefined;
    return this._buf[(this._offset + index) % this._max];
  }
  // Copy as plain array, newest-first (for IPC transfer)
  slice() {
    const result = new Array(this._len);
    for (let i = 0; i < this._len; i++) result[i] = this._buf[(this._offset + i) % this._max];
    return result;
  }
  clear() { this._offset = 0; this._len = 0; }
  // Replace contents with an array where index 0 = newest
  replace(arr) {
    this.clear();
    const n = Math.min(arr.length, this._max);
    for (let i = 0; i < n; i++) this._buf[i] = arr[i];
    this._offset = 0;
    this._len = n;
  }
}

// ── State ──
let win = null, timer = null, summTimer = null, diaryTimer = null, startTimeout = null, exportTimer = null, cleanupTimer = null, backupTimer = null;
let running = false, count = 0;
let lastAct = '等待首次分析...', lastImg = '', nextAt = 0;
let logs = new _LogRingBuffer(C.MAX_LOGS), summaries = [];
let isSummarizing = false, queueLen = 0, queueDone = 0, _summBusy = false, _diaryBusy = false, _tickBusy = false, _diaryTickGen = 0, _lastDiaryRun = 0;
let tray = null, isQuitting = false;
const _ephemeralKeyStore = new Map(); // Ephemeral RSA private keys for secure IPC key exchange
const _exportControllers = new Map(); // AbortControllers for long-running export cancellation

// [事件驱动采集模式 P2] 屏幕变化探测状态：上一轮小缩略图哈希 + 连续无变化计数
function notifySumm() {
  // Compute change key WITHOUT array copies to avoid wasted allocation when nothing changed
  // Use minimal integer/boolean fields only — avoids deep property access on every tick.
  const lastSumTs = summaries.length > 0 ? (summaries[summaries.length - 1]?.summarizedAt || 0) : 0;
  const key = (running ? 1 : 0) + ':' + count + ':' + lastAct.length + ':' + (isSummarizing ? 1 : 0) + ':' + (S._analyzing ? 1 : 0) + ':' + queueLen + ':' + queueDone + ':' + summaries.length + ':' + lastSumTs + ':' + S._summContentToken + ':' + S._logsContentToken + ':' + nextAt;
  if (key === S._lastSummKey && logs.length === S._lastLogsLen) return;
  if (win && !win.isDestroyed()) {
    S._lastSummKey = key;
    S._lastLogsLen = logs.length;
    const contentChanged = (S._summContentToken !== S._lastSentContentToken);
    if (contentChanged) S._lastSentContentToken = S._summContentToken;
    // Logs and summaries are gated independently: the log ring buffer mutates on every tick, while
    // summaries change only on the 10-min summarize cycle / edit-save / purge. Decoupling keeps
    // msg.logs flowing live without reserializing msg.summaries on every capture tick.
    const logsChanged = (S._logsContentToken !== S._lastSentLogsToken);
    if (logsChanged) S._lastSentLogsToken = S._logsContentToken;
    const msg = { running, count, lastAct, lastImg, nextAt, isSummarizing, queueLen, queueDone, analyzing: S._analyzing };
    if (contentChanged) msg.summaries = summaries.slice();
    if (logsChanged) msg.logs = logs.slice();
    try { win.webContents.send('status-update', msg); }
    catch (e) { console.warn('[notifySumm] send failed:', _safeErrMsg(e)); }
  }
}

// ── Shared helpers extracted from tick() ──
function _createLogEntry(ok, text, img, dur) {
  return JSON.stringify({ id: Date.now(), ts: new Date().toISOString(), ok, text, img, dur }) + '\n';
}
function _diaryTick() {
  // Simple guard: skip if busy or too soon (prevents unbounded promise chain / memory leak)
  const now = Date.now();
  if (_diaryBusy || (now - _lastDiaryRun < S._diaryIntervalMs / 2)) return;
  _diaryBusy = true;
  const gen = ++_diaryTickGen;
  (async () => {
    try {
      const tk = E.todayKey();
      const s = await E.lockedLoad(tk);
      // 先按 8<=hour<22 过滤出日间活跃块，与 generateDiary 内 blockCount 口径一致
      //（summary.js 只统计 8-22 点的块）。否则存在夜间块(22-8点)时 s.length > bc 恒真，
      // 每个 tick 都会重复触发 generateDiary，虽被内层守卫短路但纯属浪费 I/O。
      const dayActive = s.filter(x => isDayActiveBlock(x && x.block));
      if (dayActive.length < 2) { _lastDiaryRun = now; return; }
      const ex = await E.loadDiary(tk);
      const bc = ex?.blockCount || 0;
      // R12：regen 条件去死逻辑——原第三子句 `dayActive.length > bc * THRESHOLD` 在 THRESHOLD≥1（1.5）
      // 时永远被 `dayActive.length > bc` 支配，DIARY_REGEN_THRESHOLD 从未生效，每个新块都触发浪费的
      // generateDiary（额外 loadSummaries+loadDiary I/O）。改为 ratio 触发为唯一增长条件：
      //  无既有日记 → 生成；已有日记 → 仅当日活跃块数显著增长（≥阈值倍数）才重建，避免每个新块重复 I/O。
      if (!ex || (bc > 0 && dayActive.length > Math.floor(bc * DIARY_REGEN_THRESHOLD)) || (bc === 0 && dayActive.length > 0)) await E.generateDiary(tk);
      _lastDiaryRun = Date.now();
    } catch(e) {
      _lastDiaryRun = Date.now(); // 失败也推进时间戳，持久性故障降级为正常周期而非每半个周期猛敲同一失败 I/O
      console.error('[diary-timer]', _safeErrMsg(e));
    }
    finally { if (gen === _diaryTickGen) _diaryBusy = false; }
  })();
}
async function _recordExportHistory(type, details, exportPath) {
  settings.exportHistory = settings.exportHistory || [];
  settings.exportHistory.unshift(Object.assign({ time: new Date().toISOString(), format: type, path: exportPath || '' }, details));
  if (settings.exportHistory.length > MAX_EXPORT_HISTORY) settings.exportHistory.length = MAX_EXPORT_HISTORY;
  await saveSettings();
}

// ── Persistent log helpers (with in-memory fallback to prevent silent data loss) ──
const _logFallbackQueue = []; // [{dateKey, line}] queued when disk write fails; flushed on next successful write
const _LOG_FALLBACK_MAX = 1000; // Cap to bound memory use during extended write failures (upped from 200)
function _scheduleLogFallbackRetry(delayMs) {
  if (S._logFallbackRetryTimer) return;
  S._logFallbackRetryTimer = setTimeout(async () => {
    S._logFallbackRetryTimer = null;
    if (_logFallbackQueue.length === 0) return;
    // Mutual exclusion: if the inline flush (_appendLogToFile) is already draining the
    // queue, defer so backlog entries are not appended twice by concurrent flush paths.
    if (S._logFallbackFlushInFlight) { _scheduleLogFallbackRetry(30000); return; }
    S._logFallbackFlushInFlight = true;
    try {
      await _ensureLogsDir();
      // Group backlog entries by their original date so a mid-night retry writes each entry
      // to the day's .jsonl it originally belonged to, not the (new) current day's file.
      const byDate = new Map();
      for (const entry of _logFallbackQueue) {
        const dk = (entry && entry.dateKey) ? entry.dateKey : E.todayKey();
        if (!byDate.has(dk)) byDate.set(dk, '');
        byDate.set(dk, byDate.get(dk) + entry.line);
      }
      for (const [dk, lines] of byDate) {
        await fsp.appendFile(path.join(LOGS_DIR(), `${dk}.jsonl`), lines, 'utf-8');
      }
      _logFallbackQueue.length = 0;
      S._logFallbackNotified = false;
    } catch (retryErr) {
      console.warn('[log-persist] retry flush failed:', _safeErrMsg(retryErr));
      if (_logFallbackQueue.length > 0) _scheduleLogFallbackRetry(30000);
    } finally {
      S._logFallbackFlushInFlight = false;
    }
  }, delayMs || 0);
}
function _sendLogFallbackWarning() {
  if (!S._logFallbackNotified && win && !win.isDestroyed()) {
    try { win.webContents.send('log-fallback-warning', { queueSize: _logFallbackQueue.length }); S._logFallbackNotified = true; }  catch (e) { console.warn("[log] failed to send log-fallback-warning to renderer", _safeErrMsg(e)); }
  }
}
// P3 下沉：_sha256Stream 及 LRU 缓存已迁 services/data-access.js（sha256Stream），main.js 顶部解构引入。
function LOGS_DIR() { return path.join(C.ROOT, '..', 'logs'); }
async function _ensureLogsDir() {
  await fsp.mkdir(LOGS_DIR(), { recursive: true });
}
// 确保所有数据目录存在（截图/汇总/日记/日志详情）。目录重构后 data/ 下可能为空，
// 启动时必须先建目录，否则 loadTodayState 等读 data/ 抛 ENOENT → console.error → 极端环境 EPIPE 崩溃。
async function _ensureDataDirs() {
  const dirs = [C.ROOT, C.SUMM_DIR, C.DIARY_DIR, C.LOG_DETAIL_DIR];
  for (const d of dirs) { try { await fsp.mkdir(d, { recursive: true }); } catch (e) { console.warn('[ensureDataDirs] ' + d, _safeErrMsg(e)); } }
}
async function _appendLogToFile(logEntry) {
  await _ensureLogsDir();
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${E.zeroPad2(now.getMonth() + 1)}-${E.zeroPad2(now.getDate())}`;
  const filePath = path.join(LOGS_DIR(), `${dateStr}.jsonl`);
  // Accept either a pre-stringified string or an object to stringify
  const line = typeof logEntry === 'string' ? logEntry : JSON.stringify(logEntry) + '\n';
  // Flush any backlogged entries first (single appendFile with combined content is atomic)
  // Only clear backlog AFTER successful flush to prevent entry drop if new append fails
  if (_logFallbackQueue.length > 0) {
    // Mutual exclusion: if the retry timer is already draining the queue, skip this inline
    // flush — otherwise both paths append the same queued lines (duplicate records) and one
    // clears the queue while the other is mid-iteration. Defer via retry; queue is non-empty.
    if (S._logFallbackFlushInFlight) { _scheduleLogFallbackRetry(30000); }
    else {
      S._logFallbackFlushInFlight = true;
      // Flush each backlog entry to its own original date's .jsonl (grouped), not the current date.
      const byDate = new Map();
      for (const entry of _logFallbackQueue) {
        const dk = (entry && entry.dateKey) ? entry.dateKey : dateStr;
        if (!byDate.has(dk)) byDate.set(dk, '');
        byDate.set(dk, byDate.get(dk) + entry.line);
      }
      try {
        for (const [dk, lines] of byDate) {
          await fsp.appendFile(path.join(LOGS_DIR(), `${dk}.jsonl`), lines, 'utf-8');
        }
        // Backlog flush succeeded — now safe to clear the queue
        _logFallbackQueue.length = 0;
      } catch (flushErr) {
        // Flush failed too — queue was NOT cleared, so backlog entries are already retained;
        // re-pushing the joined backlog would DUPLICATE every queued line on the next successful flush.
        // Queue the in-flight entry too (once) so it is not silently dropped; retry flushes all.
        console.warn('[log-persist] flush failed:', _safeErrMsg(flushErr));
        _logFallbackQueue.push({ dateKey: dateStr, line });
        _scheduleLogFallbackRetry(0);
        if (_logFallbackQueue.length > _LOG_FALLBACK_MAX) {
          _logFallbackQueue.splice(0, _logFallbackQueue.length - _LOG_FALLBACK_MAX);
          _sendLogFallbackWarning();
        }
        // Return early — do not attempt new entry append until backlog is flushed first;
        // line was already queued (and a retry scheduled) so report 'queued' not 'lost'
        return _logFallbackQueue.length > 0;
      } finally {
        S._logFallbackFlushInFlight = false;
      }
    }
  }
  for (let i = 0; i < LOG_WRITE_RETRIES; i++) {
    try {
      await fsp.appendFile(filePath, line, 'utf-8');
      return true;
    } catch (e) {
      if (i < LOG_WRITE_RETRIES - 1) {
        await new Promise(r => setTimeout(r, 50 * Math.pow(2, i)));
      } else {
        console.error(`[log-persist] write failed after ${LOG_WRITE_RETRIES} attempts:`, _safeErrMsg(e));
        // Fallback: queue in memory to prevent data loss
        _logFallbackQueue.push({ dateKey: dateStr, line });
        _scheduleLogFallbackRetry(0);
        if (_logFallbackQueue.length > _LOG_FALLBACK_MAX) {
          _logFallbackQueue.splice(0, _logFallbackQueue.length - _LOG_FALLBACK_MAX);
          _sendLogFallbackWarning();
        }
      }
    }
  }
  return _logFallbackQueue.length > 0; // Return truthy if at least queued (not fully lost)
}

// ── Screenshot Cycle ──

// [事件驱动采集模式 P2] 低成本屏幕变化探测：以小缩略图 toBitmap 哈希对比上一轮探测，
// 返回 true = 屏幕有变化（应采集），false = 无变化。任何异常（getSources 失败等）一律按
// "已变化" 处理（保守，宁可多采集不漏采），并清空探测哈希，绝不 throw。
const _PROBE_W = 96, _PROBE_H = 54; // 探测缩略图尺寸（远小于全量截图，降 CPU/带宽）
async function _probeScreenChanged() {
  try {
    const primary = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: _PROBE_W, height: _PROBE_H } });
    const src = sources.find(s => s.display_id === String(primary.id)) || sources[0];
    if (!src || !src.thumbnail || typeof src.thumbnail.toBitmap !== 'function') {
      S._lastProbeHash = '';
      return true;
    }
    const h = CAPMODE.hashProbe(src.thumbnail.toBitmap());
    const changed = (h !== S._lastProbeHash);
    S._lastProbeHash = h;
    return changed;
  } catch (e) {
    S._lastProbeHash = '';
    console.warn('[probe] screen-change probe failed, treating as changed:', _safeErrMsg(e));
    return true;
  }
}

async function tick() {
  // Concurrency guard: if a tick is already running (e.g., GLM API timeout > interval), skip
  if (_tickBusy) return;
  _tickBusy = true;
  if (!running) { _tickBusy = false; return; }
  try {
    // Reset immediately: if getSources/toPNG throws before the real capture date is (re)set below,
    // a stale value would make finally invalidate the PREVIOUS day's dir-cache and skip the cross-day
    // _dateCache reset on a midnight failure until the first successful capture.
    S._lastCapDateKey = '';
    // [事件驱动采集模式 P2] 补充采集源（默认 timer 定时，不改变历史行为）：
    // event 模式下每轮先做低开销判定（系统空闲时长 + 屏幕变化探测），空闲 / 静态屏跳过
    // 本轮截图（不调用分析 API、不写盘），降 CPU/存储；capture-now 强制截图用
    // S._forceTickCapture 旁路跳过判定。判定逻辑收敛在 services/capture-mode.js。
    const _capModeNow = CAPMODE.normalizeMode(C.CAPTURE_MODE);
    if (_capModeNow === 'event' && !S._forceTickCapture) {
      S._forceTickCapture = false;
      let _idleSec = 0;
      try { _idleSec = (typeof powerMonitor.getSystemIdleTime === 'function') ? (powerMonitor.getSystemIdleTime() || 0) : 0; }
      catch (e) { _idleSec = 0; }
      if (CAPMODE.decideCapture({ mode: _capModeNow, idleSeconds: _idleSec, consecutiveUnchanged: S._consecutiveUnchanged }).reason === 'idle') {
        nextAt = Date.now() + C.INTERVAL;
        lastAct = '[事件模式] 空闲跳过';
        return; // finally 仍执行：reschedule + notifySumm，不截图不写盘
      }
      const _probeChanged = await _probeScreenChanged();
      if (_probeChanged) { S._consecutiveUnchanged = 0; }
      else { S._consecutiveUnchanged++; }
      if (CAPMODE.isStaticSkip(_capModeNow, S._consecutiveUnchanged)) {
        // [P4 兜底分析] 静态屏每 STATIC_FORCE_INTERVAL（5 分钟）强制分析一次，
        // 防止"看同一篇文档"被漏记；其余静态轮次跳过（不截图不写盘）。
        const _now = Date.now();
        if (!S._lastStaticForceAt || _now - S._lastStaticForceAt >= CAPMODE.STATIC_FORCE_INTERVAL) {
          S._lastStaticForceAt = _now;
        } else {
          nextAt = Date.now() + C.INTERVAL;
          lastAct = '[事件模式] 屏幕无变化跳过';
          return;
        }
      }
    } else {
      S._forceTickCapture = false;
    }
    const primary = screen.getPrimaryDisplay();
    const scale = Math.min(1, C.MAX_W / primary.size.width);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(primary.size.width * scale), height: Math.round(primary.size.height * scale) } });
    const src = sources.find(s => s.display_id === String(primary.id)) || sources[0];
    if (!src) throw new Error('无法获取屏幕源');
    const outBuf = src.thumbnail.toPNG(), now = new Date();
    S._lastCapDateKey = `${now.getFullYear()}-${E.zeroPad2(now.getMonth() + 1)}-${E.zeroPad2(now.getDate())}`;
    const { hrPath, fpath, fname } = paths(now);
    // [state-sync] Register this capture with summary.js so its recursive fs.watch can skip
    // the app's OWN writes (PNG + data.json, every C.INTERVAL) instead of nulling
    // _pendingBlocksCache/_latestFileInFlight on each capture — which would defeat the
    // pending-block short-circuit + in-flight dedup and force a full tree walk every
    // summarization cycle. Only external changes should invalidate the pending cache.
    E.noteLocalCapture(fname, `${S._lastCapDateKey.substring(0, 7)}/${S._lastCapDateKey}_${E.zeroPad2(now.getHours())}`);
    // Cache invalidation is handled by the recursive fs.watch in services/summary.js (300ms
    // debounce) plus the existing 30s polling fallback for environments without fs.watch.
    // Calling E.invalidatePendingCache() here would also unconditionally null _latestFileInFlight,
    // defeating the shared-promise dedup and forcing a duplicate directory scan on every capture.
    await fsp.mkdir(hrPath, { recursive: true }); await fsp.writeFile(fpath, outBuf);
    let act = '(GLM API 未配置?)', dur = 0; const t0 = Date.now();
    // 云端优先、离线回退（P3）：glm.js 语义识别失败且离线 OCR 开启时，回退本地文字识别。
    // 回退组合逻辑收敛在 services/offline-ocr.js（analyzeWithFallback），main.js 仅替换调用点。
    S._analyzing = true; notifySumm();
    let aResult;
    try { aResult = await OCR.analyzeWithFallback(fpath, outBuf); }
    finally { S._analyzing = false; }
    act = aResult.ok ? aResult.text : `识别失败[${aResult.type}]: ${aResult.message}`;
    if (!aResult.ok) _bumpFail('analysis');
    dur = (Date.now() - t0) / 1000;
    try {
      await E.appendRec(hrPath, { time: now.toISOString(), image: fname, activity: act });
    } catch (recErr) {
      // Keep the PNG on disk despite appendRec failure: API credits were already consumed.
      // Do NOT throw — screenshot + API analysis succeeded; metadata failure alone is not a capture failure.
      console.error('[appendRec]', _safeErrMsg(recErr));
      _bumpFail('save');
    }
    count++; lastAct = act; nextAt = Date.now() + C.INTERVAL;
    const ok = !act.startsWith('识别失败') && !act.startsWith('截图失败');
    const durRounded = Number(dur.toFixed(1));
    const shortAct = act.substring(0, 100);
    const imgUrl = E.toFileUrl(fpath);
    lastImg = imgUrl;
    logs.unshift({ time: now.toLocaleTimeString('zh-CN', { hour12: false }), ok, text: shortAct, fullAct: act, img: imgUrl, dur: durRounded });
    S._logsContentToken++; // log ring buffer mutated — summary content is unchanged on a plain capture tick
    const logLine = _createLogEntry(ok, shortAct, imgUrl, durRounded);
    if (!(await _appendLogToFile(logLine))) console.warn("[tick] _appendLogToFile failed for capture log");
  } catch (e) {
    nextAt = Date.now() + C.INTERVAL; // Reset nextAt on error to prevent cascading short-delay from stale timestamp
    const _errMsg = _safeErrMsg(e); console.error('[capture]', _errMsg); lastAct = `截图失败: ${_errMsg}`; lastImg = '';
    _bumpFail('capture');
    logs.unshift({ time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), ok: false, text: lastAct, img: '', dur: 0 });
    S._logsContentToken++; // error log ring buffer mutated — summary content is unchanged on a plain tick
    const errLogLine = _createLogEntry(false, lastAct, '', 0);
    if (!(await _appendLogToFile(errLogLine))) console.warn("[tick] _appendLogToFile failed for error log");
  } finally {
    _tickBusy = false;
    notifySumm(); // Single notifySumm() in finally — replaces duplicate calls in try/catch
    _invalidateDirCacheFor(S._lastCapDateKey); // Targeted invalidation of the captured dateKey only — other dates' cached listings stay valid
    // [state-sync] Reset the merged-date cache ONLY when the capture day changes (cross-day). The
    // root-directory mtime is unchanged when a new day's hour subdir is created inside the month dir
    // (e.g. after 00:00), so the getCachedDataDates root-mtime fast path would extend the TTL forever
    // and hide the new date from get-data-dates/backup/search/verify-data-integrity until the first
    // summary is written. Within the same day the 30s TTL + root-mtime fast path keep serving cached
    // listings, so we no longer nuke _dateCache on every 20s capture cycle — only the targeted
    // _invalidateDirCacheFor above drops the captured date's dir-cache entry.
    // Cross-day detection uses a freshly computed wall-clock day (not the possibly-stale
    // S._lastCapDateKey) so a capture failure around midnight still flips S._lastCapDay and resets
    // _dateCache — otherwise the new day stays hidden from get-data-dates/backup/search until the
    // first successful capture (up to ~20s later).
    const _nowD = new Date();
    const capDay = `${_nowD.getFullYear()}-${E.zeroPad2(_nowD.getMonth() + 1)}-${E.zeroPad2(_nowD.getDate())}`;
    if (capDay !== S._lastCapDay) {
      _dateCache.data = null; _dateCache.ts = 0; S._dateCacheRootMtime = 0; S._dateCacheInFlight = null;
      // 跨天（日切）：整理昨日详情日志（force 绕过节流；失败只 console.error 不阻断）
      if (S._lastCapDay) _scheduleAutoOrganize(S._lastCapDay, true);
      S._lastCapDay = capDay;
    }
    // Periodic time-sync to keep renderer/main-process date keys aligned despite system clock drift.
    // Throttled: push only every 10 min, or immediately on a >1s wall-clock jump (offset突变) — preload's
    // get-time-offset poll (500ms/1s/2s self-heal) already covers routine drift, so a per-tick push is redundant.
    if (win && !win.isDestroyed()) {
      const now = Date.now(), monotonic = performance.now();
      const wallDelta = now - S._lastTimeSyncAt;
      const jumpDelta = Math.abs(wallDelta - (monotonic - S._lastTimeSyncPerf));
      if (S._lastTimeSyncAt === 0 || wallDelta > TIME_SYNC_THROTTLE_MS || jumpDelta > WALL_CLOCK_JUMP_TOLERANCE_MS) {
        win.webContents.send('time-sync', now);
        S._lastTimeSyncAt = now; S._lastTimeSyncPerf = monotonic;
      }
    }
    // 托盘 tooltip 随活跃数据一并刷新（内部 60s 节流，避免每 20s 截图都重读磁盘）
    _refreshTrayTooltip();
    // 使用 running 实时标志，stop() 设置 running=false 后立即生效，不再延迟一个周期
    if (running) { clearTimeout(timer); const delay = Math.max(1000, Math.min(C.INTERVAL, (nextAt || Date.now() + C.INTERVAL) - Date.now())); timer = setTimeout(tick, delay); }
  }
}

// [P4 监控页改版] 今日真实在线计时：start 计 / stop 停 / 跨天重置（监控运行期间）
function _accrueOnlineSeconds() {
  if (S._onlineStartTs) {
    S._onlineSecondsToday += Math.round((Date.now() - S._onlineStartTs) / 1000);
    S._onlineStartTs = 0;
  }
}
function _ensureOnlineDay() {
  const dk = E.todayKey();
  if (S._onlineDayKey !== dk) {
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    S._onlineSecondsToday = 0;
    S._onlineDayKey = dk;
    // 跨天时正在运行的段：从今天 0 点起算，避免把昨天的在线算进今天
    if (S._onlineStartTs && S._onlineStartTs < t0.getTime()) S._onlineStartTs = t0.getTime();
  }
}
function _onlineSecondsNow() {
  _ensureOnlineDay();
  return S._onlineSecondsToday + (S._onlineStartTs ? Math.round((Date.now() - S._onlineStartTs) / 1000) : 0);
}
// [P4] 今日失败细分计数（AI 分析 / 截图 / 保存），跨天重置
function _ensureFailDay() {
  const dk = E.todayKey();
  if (S._failDayKey !== dk) {
    S._failAnalysisToday = 0; S._failCaptureToday = 0; S._failSaveToday = 0;
    S._failDayKey = dk;
  }
}
function _bumpFail(type) {
  _ensureFailDay();
  if (type === 'analysis') S._failAnalysisToday++;
  else if (type === 'capture') S._failCaptureToday++;
  else if (type === 'save') S._failSaveToday++;
}
function _failCountsNow() {
  _ensureFailDay();
  return { analysis: S._failAnalysisToday, capture: S._failCaptureToday, save: S._failSaveToday, total: S._failAnalysisToday + S._failCaptureToday + S._failSaveToday };
}
function start() { if (running) return; running = true; if (!S._onlineStartTs) S._onlineStartTs = Date.now(); nextAt = Date.now() + C.INITIAL_DELAY; clearTimeout(timer); timer = setTimeout(tick, C.INITIAL_DELAY); notifySumm(); }
function stop() { running = false; _accrueOnlineSeconds(); if (timer) { clearTimeout(timer); timer = null; } notifySumm(); }

async function loadTodayState() {
  const tk = E.todayKey(), y = tk.substring(0, 7); let total = 0; const recentLogs = [];
  // 具名常量：tail-read 负载策略（替代魔数）
  const RECENT_PNG_KEEP = 3;         // 每小时仅保留最近 3 张截图对应的记录
  const TAIL_READ_BYTES = 64 * 1024; // data.json 尾部读取上限 64KB
  const TAIL_LINE_KEEP = 12;         // 尾部解析最多保留最近 12 行记录
  // 计数口径与 tick() 的 24/7 采集一致：tick() 全天 0-23 点截图写盘（含凌晨 00:00-06:00），
  // 此处统计必须覆盖全部 24 个时段，不能只用 ACTIVE_HOUR_START~END（默认 6-23 活跃时段），
  // 否则启动时 today 计数与最近记录会遗漏凌晨采集的截图。
  const CAPTURE_HOUR_START = 0, CAPTURE_HOUR_END = 23;
  for (let h = CAPTURE_HOUR_START; h <= CAPTURE_HOUR_END; h++) {
    try {
      const dir = path.join(C.ROOT, y, `${tk}_${E.zeroPad2(h)}`);
      const files = await fsp.readdir(dir);
      const pngs = files.filter(f => f.endsWith('.png')).sort();
      total += pngs.length;
      // Read only the tail of data.json (chronologically appended NDJSON) for activity text.
      // The full file grows to ~1800 records/hour; only the final entries (latest captures) are
      // needed here, so a tail read keeps startup cost O(1) in file size instead of parsing the
      // entire file just to keep the last RECENT_PNG_KEEP records per hour.
      const recentPngs = pngs.slice(-RECENT_PNG_KEEP);
      const want = new Set(recentPngs);
      const recordMap = new Map();
      try {
        const dataJsonPath = path.join(dir, 'data.json');
        const st = await fsp.stat(dataJsonPath);
        if (st.size > 0) {
          const fd = await fsp.open(dataJsonPath, 'r');
          try {
            const start = Math.max(0, st.size - TAIL_READ_BYTES);
            const buf = Buffer.alloc(st.size - start);
            await fd.read(buf, 0, buf.length, start);
            const lines = buf.toString('utf-8').split('\n').filter(Boolean);
            for (const l of lines.slice(-TAIL_LINE_KEEP)) {
              try {
                const parsed = JSON.parse(l);
                if (parsed !== null && typeof parsed === 'object') {
                  const arr = Array.isArray(parsed) ? parsed : [parsed];
                  for (const item of arr) {
                    if (item && typeof item === 'object' && item.image && want.has(item.image)) recordMap.set(item.image, item);
                  }
                }
              } catch { /* skip partial line straddling the tail cut boundary */ }
            }
          } finally { await fd.close(); }
        }
      } catch (e) { console.error('[loadTodayState] readRecords:', _safeErrMsg(e)); }
      // Get last 3 PNGs, match with records if available
      for (const png of recentPngs) {
        const r = recordMap.get(png);
        const t = r ? new Date(r.time) : (() => { const m = png.match(/^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/); return m ? new Date(m[1] + 'T' + m[2] + ':' + m[3] + ':' + m[4]) : new Date(); })();
        const safeT = (t instanceof Date && !isNaN(t.getTime())) ? t : new Date();
        recentLogs.push({
          time: safeT.toLocaleTimeString('zh-CN', { hour12: false }),
          ok: r ? !!(r.activity && !r.activity.startsWith('识别失败')) : false,
          text: (r?.activity || '(分析文本丢失)').substring(0, 100),
          img: E.toFileUrl(path.join(dir, png)),
          dur: 0
        });
      }
    } catch (e) { console.error('[loadTodayState] hour loop:', _safeErrMsg(e)); }
  }
  count = total;
  recentLogs.sort((a, b) => b.time.localeCompare(a.time));
  logs.replace(recentLogs.slice(0, C.MAX_LOGS)); S._logsContentToken++;
  lastAct = (logs.length > 0 ? logs.at(0).text : '等待首次分析...') || lastAct;
  if (logs.length > 0) lastImg = logs.at(0).img || '';
  notifySumm();
}

// ── Summarization Cycle ──
async function loadAllSummaries() { const today = await E.loadSummaries(E.todayKey()); const yesterday = await E.loadSummaries(E.yesterdayKey()); summaries = [...yesterday, ...today]; S._summContentToken++; notifySumm(); _scheduleAutoOrganize(E.todayKey()); }
async function processQueue() {
  if (_summBusy) return;
  try {
    _summBusy = true; isSummarizing = true; notifySumm();
    const pending = await E.scanPendingBlocks();
    if (!pending.length) { queueLen = 0; queueDone = 0; return; }
    queueLen = pending.length; queueDone = 0; notifySumm();
    for (const bk of pending) {
      try { await E.summarizeBlock(bk); } catch(e) { console.error('[queue] block failed:', bk, _safeErrMsg(e)); }
      queueDone++; notifySumm();
      await new Promise(r => setTimeout(r, BLOCK_SUMM_DELAY_MS));
    }
    await loadAllSummaries();
  } catch(e) { console.error('[queue] fatal:', _safeErrMsg(e)); }
  finally { _summBusy = false; isSummarizing = false; queueLen = 0; queueDone = 0; notifySumm(); }
}

function startSummCycle() {
  if (diaryTimer) clearInterval(diaryTimer);
  if (summTimer) clearInterval(summTimer);
  if (startTimeout) clearTimeout(startTimeout);
  // Only re-arm/clear busy guards when no run is in-flight. Re-entrant calls
  // (IPC start-summary-cycle / set-summ-interval) must NOT clear the flag of an
  // active processQueue/summTimer/_diaryTick run, or a second run can overlap
  // the first and double-call summarizeBlock / generateDiary (file-lock contention).
  // _diaryTickGen is only bumped when idle: bumping it mid-run strands _diaryBusy
  // as true forever because the in-flight _diaryTick finally only clears it when
  // gen === _diaryTickGen.
  if (_summBusy) { /* keep guard */ } else { _summBusy = false; isSummarizing = false; }
  if (_diaryBusy) { /* keep guard */ } else { _diaryBusy = false; ++_diaryTickGen; }
  startTimeout = setTimeout(async () => {
    if (!win || win.isDestroyed()) return;
    try { await loadAllSummaries(); const yk = E.yesterdayKey(); if (!(await E.loadDiary(yk))) await E.generateDiary(yk); await processQueue(); } catch(e) { console.error('[summ-start]', _safeErrMsg(e)); }
    // 启动自动整理：昨日 + 今日（force 绕过节流一次性补齐；失败只 console.error 不阻断）
    _scheduleAutoOrganize(E.yesterdayKey(), true);
    _scheduleAutoOrganize(E.todayKey(), true);
  }, SUMM_CYCLE_START_DELAY);
  summTimer = setInterval(async () => {
    if (_summBusy) return;
    if (!win || win.isDestroyed()) return;
    _summBusy = true;
    try {
      // Summarize the block that just COMPLETED (10 minutes ago), not the in-progress
      // one. Old code marked the current block as done on its first tick, so each
      // block's final summary only ever contained its first few minutes of data and
      // was never re-run with complete data. scanPendingBlocks/fs.watch backfill any
      // other finished blocks that were missed while the app was idle.
      const done = E.blockKey(new Date(Date.now() - C.BLOCK_MINUTES * 60000));
      if (done !== S._lastSummBlock) { S._lastSummBlock = done; await E.summarizeBlock(done).catch(e => console.error('[summ-timer] block failed:', _safeErrMsg(e))); }
      await loadAllSummaries().catch(e => console.error('[summ-timer] loadAllSummaries failed:', _safeErrMsg(e)));
      notifySumm();
    } catch(e) { console.error('[summ-timer] fatal:', _safeErrMsg(e)); }
    finally { _summBusy = false; }
  }, C.SUMM_INTERVAL);
  diaryTimer = setInterval(() => _diaryTick(), S._diaryIntervalMs);
}

// ── Helpers ──
function paths(now = new Date()) {
  const y = now.getFullYear(), mo = E.zeroPad2(now.getMonth() + 1), d = E.zeroPad2(now.getDate());
  const h = E.zeroPad2(now.getHours()), mi = E.zeroPad2(now.getMinutes()), s = E.zeroPad2(now.getSeconds());
  return {
    monDir: `${y}-${mo}`,                              // Month directory key: YYYY-MM
    hrDir: `${y}-${mo}-${d}_${h}`,                     // Hour directory key: YYYY-MM-DD_HH
    fname: `${y}-${mo}-${d}_${h}-${mi}-${s}.png`,       // Filename with minute-second granularity (3-group)
    hrPath: path.join(C.ROOT, `${y}-${mo}`, `${y}-${mo}-${d}_${h}`),           // Full hour directory path
    fpath: path.join(C.ROOT, `${y}-${mo}`, `${y}-${mo}-${d}_${h}`, `${y}-${mo}-${d}_${h}-${mi}-${s}.png`) // Full file path
  };
}

// ── Shared ZIP compression/extraction helpers (eliminates PowerShell command injection risk) ──
async function _compressToZip(sourceDirOrFiles, zipPath) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: C.COMPRESS_LEVEL || 9 } });
    // Safeguard timeout: reject if archiver stalls for 5 minutes
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Destroy output stream BEFORE aborting archiver to close the file descriptor
      // and prevent archive.finalize() from racing with the abort handler
      output.destroy();
      archive.abort();
      fs.unlink(zipPath, () => {});
      reject(new Error('_compressToZip timed out after 5 minutes'));
    }, COMPRESS_TIMEOUT_MS);
    output.on('close', () => { if (settled) return; settled = true; clearTimeout(timeout); resolve(); });
    output.on('error', (err) => { if (settled) return; settled = true; clearTimeout(timeout); output.destroy(); archive.abort(); fs.unlink(zipPath, () => {}); reject(err); });
    archive.on('error', (err) => { if (settled) return; settled = true; clearTimeout(timeout); output.destroy(); fs.unlink(zipPath, () => {}); reject(err); });
    archive.pipe(output);
    if (Array.isArray(sourceDirOrFiles)) {
      for (const f of sourceDirOrFiles) {
        // [fix] Accept {path, name} entries (in addition to plain file paths) so a caller
        // like compress-date-data can place each hour dir's data.json under hour/data.json
        // inside the archive without basename collisions across hour dirs.
        if (f && typeof f === 'object' && f.path) {
          archive.file(f.path, { name: f.name || path.basename(f.path) });
        } else {
          archive.file(f, { name: path.basename(f) });
        }
      }
    } else {
      archive.directory(sourceDirOrFiles, false);
    }
    archive.finalize();
  });
}
const MAX_EXTRACT_SIZE = 1073741824; // 1GB total uncompressed limit to prevent Zip Bomb
const MAX_ZIP_ENTRIES = 10000;
// P3 下沉：_extractZip 实现已迁 services/importer.js（extractZip），本处保留薄转发（handler ctx 零改动）。
// 解密回调 _decryptEncZipToTemp 依赖 electron safeStorage，由 main 传入 services。
async function _extractZip(zipPath, destDir) {
  return IMPORTER.extractZip(zipPath, destDir, { decryptEncZipToTemp: _decryptEncZipToTemp });
}

// ── Shared data.json record-purging helper ──
// P3 下沉：_removeRecordsForFiles 实现已迁 services/data-access.js（removeRecordsForFiles），
// 本处保留薄转发（handler ctx 零改动）。删除引用已删文件的 data.json 记录，重写 NDJSON（空则删除）。
async function _removeRecordsForFiles(dataJsonPath, deletedFilenames) {
  return removeRecordsForFiles(dataJsonPath, deletedFilenames);
}

// ── Shared encrypted-backup key materialization helper ──
// Resolves the AES-256-CBC key/IV used to decrypt .enc.zip backups: first the safeStorage-wrapped
// payload in settings._backupEncPayload, else prompts for an exported recovery-key .json. On success
// saves the key back into settings (best-effort) and returns { key, iv }. Throws a user-facing Error
// when the key cannot be obtained. Shared by _decryptEncZipToTemp and the restore-encrypted-backup
// handler so the two decrypt paths can't diverge.
async function _loadBackupEncryptionKey() {
  let aesKeyHex = null, aesIvHex = null;
  // Read safeStorage-wrapped key payload from settings (no separate key file)
  if (settings._backupEncPayload && safeStorage.isEncryptionAvailable()) {
    try {
      const keyPayload = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
      const { key, iv } = JSON.parse(keyPayload);
      aesKeyHex = key; aesIvHex = iv;
    } catch (e) { console.warn('[_loadBackupEncryptionKey] safeStorage decrypt failed:', _safeErrMsg(e)); }
  }
  // If key not available in safeStorage, prompt user to select a recovery key file
  if (!aesKeyHex) {
    if (!win || win.isDestroyed()) {
      throw new Error('加密密钥不可用，且无法弹出文件选择窗口。请先通过"导入恢复密钥"导入密钥后再试。');
    }
    const openResult = await dialog.showOpenDialog(win, {
      title: '选择加密恢复密钥文件',
      message: '当前设备未找到加密密钥。请选择之前导出的恢复密钥文件(.json)以解密此备份。',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (openResult.canceled || !openResult.filePaths.length) {
      throw new Error('用户取消了恢复密钥选择，加密备份恢复已中止');
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(openResult.filePaths[0], 'utf-8'));
    } catch (e) { throw new Error('恢复密钥文件解析失败: ' + _safeErrMsg(e)); }
    if (raw.type !== 'encryption-recovery-key' || !raw.keyPayload) {
      throw new Error('无效的恢复密钥文件格式：缺少 type 或 keyPayload 字段');
    }
    // Extract key material — try safeStorage decrypt first, fallback to plaintext (cross-device)
    let keyMaterial;
    try {
      keyMaterial = safeStorage.decryptString(Buffer.from(raw.keyPayload, 'base64'));
    } catch (e2) {
      console.warn('[_loadBackupEncryptionKey] recovery key decrypt fallback to plaintext:', _safeErrMsg(e2));
      keyMaterial = Buffer.from(raw.keyPayload, 'base64').toString('utf-8');
    }
    let parsed;
    try { parsed = JSON.parse(keyMaterial); } catch (e) { throw new Error('恢复密钥文件内容无效，无法解析 keyPayload'); }
    aesKeyHex = parsed.key;
    aesIvHex = parsed.iv;
    // Save key to settings for future use (best-effort)
    if (safeStorage.isEncryptionAvailable()) {
      settings._backupEncPayload = safeStorage.encryptString(keyMaterial).toString('base64');
      await saveSettings().catch(e => console.warn('[_loadBackupEncryptionKey] save recovery key:', _safeErrMsg(e)));
    }
  }
  if (!aesKeyHex) throw new Error('缺少 AES 密钥，无法解密');
  return { key: aesKeyHex, iv: aesIvHex };
}

// ── Shared PDF page-number footer helper ──
// Draws '第 N / M 页' in the bottom-right corner of every page. Shared by the dashboard
// PDF export and the summary/diary PDF export so the two footers can't drift apart.
function _drawPdfPageFooter(doc, pw, mg, ph) {
  for (let i = 1; i <= doc.internal.getNumberOfPages(); i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(150);
    doc.text(`第 ${i} / ${doc.internal.getNumberOfPages()} 页`, pw - mg, ph - 10, { align: 'right' });
  }
}

// ── Shared image magic-bytes validation helper ──
// Maps known 8-byte hex prefixes to their type name. Reads the first 8 bytes of an image file
// and returns its lowercase hex signature so handlers can verify the real type regardless of
// extension. Shared by select-image and set-appearance-image to keep the check in one place.
const IMAGE_MAGIC = { 'ffd8':'jpg', '89504e47':'png', '47494638':'gif', '424d':'bmp', '52494646':'webp' };
function _readImageMagic(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(8);
  fs.readSync(fd, buf, 0, 8, 0);
  fs.closeSync(fd);
  return buf.toString('hex').substring(0, 8);
}

// ── Shared hour-dir pagination cursor helper ──
// Sorts a date's hour dirs and resolves the (startIdx, dir) window from an optional `fromHour`
// cursor, mirroring the get-screenshots / get-date-records pagination convention. Returns a
// discriminated result: {status:'ok',sortedDirs,startIdx,d} | {status:'invalid',fromHour} |
// {status:'exhausted',sortedDirs,fromHour}.
// ── Shared encrypted-backup decrypt helper ──
// Reads the file's first 4 bytes; when they equal 'SSAE' the file is an AES-256-CBC encrypted .enc.zip backup.
// Loads the AES key from settings._backupEncPayload (safeStorage-wrapped), else prompts for a recovery-key .json,
// decrypts into tmpBase and returns the plaintext zip path. Returns { path, isEncrypted:false } for non-encrypted files.
async function _decryptEncZipToTemp(filePath, tmpBase) {
  let magic = '';
  try {
    const mBuf = Buffer.alloc(4);
    const fd = await fsp.open(filePath, 'r');
    try { await fd.read(mBuf, 0, 4, 0); } finally { await fd.close(); }
    magic = mBuf.toString('latin1', 0, 4);
  } catch (e) { throw new Error('无法读取文件: ' + _safeErrMsg(e)); }
  if (magic !== 'SSAE') return { path: filePath, isEncrypted: false };
  // [SECURITY] Restrict the decrypt temp dir to the owner (best-effort; no-op on Windows) so the
  // plaintext zip written below is not world-readable while the restore flow is in progress.
  try { fs.chmodSync(tmpBase, 0o700); } catch (ce) { /* best-effort */ }
  const { key: aesKeyHex, iv: aesIvHex } = await _loadBackupEncryptionKey();
  // AES-256-CBC decrypt via shared helper (SSAE magic-strip + empty-payload guard)
  const decrypted = _aesCbcDecrypt(fs.readFileSync(filePath), aesKeyHex, aesIvHex);
  const decZipPath = path.join(tmpBase, 'decrypted.zip');
  try {
    fs.writeFileSync(decZipPath, decrypted);
  } catch (we) {
    // Best-effort unlink: a partially-written plaintext zip must not survive on disk even if the
    // caller's finally-cleanup is skipped (crash on a multi-user OS).
    try { if (fs.existsSync(decZipPath)) fs.unlinkSync(decZipPath); } catch (ue) { /* best-effort */ }
    throw we;
  }
  return { path: decZipPath, isEncrypted: true };
}

// ── Shared encrypted-backup decrypt core (auto-detects SSAE v2 AES-256-GCM vs legacy AES-256-CBC) ──
// v2 format: 'SSAE' + 0x02 + 12-byte fresh IV + 16-byte GCM authTag + ciphertext.
// Legacy format: 'SSAE' + AES-256-CBC ciphertext (16-byte IV comes from the safeStorage key payload).
// Used by _decryptEncZipToTemp (backup key) and restore-encrypted-backup (recovery key).
function _aesCbcDecrypt(encryptedData, keyHex, ivHex) {
  const buf = Buffer.isBuffer(encryptedData) ? encryptedData : Buffer.from(encryptedData);
  // Legacy AES-256-CBC: the fixed 16-byte IV comes from the recovery key or the safeStorage key payload.
  const _resolveLegacyIv = () => {
    let iv = ivHex;
    if (!iv && settings._backupEncPayload && safeStorage.isEncryptionAvailable()) {
      try { iv = JSON.parse(safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'))).iv; } catch (e) { /* ignore */ }
    }
    return iv;
  };
  const _legacyCbc = () => {
    let actualEncrypted = buf;
    if (buf.length >= 4 && buf.slice(0, 4).toString('latin1') === 'SSAE') actualEncrypted = buf.slice(4);
    if (actualEncrypted.length === 0) throw new Error('Empty encrypted payload after magic header');
    const iv = _resolveLegacyIv();
    if (!iv) throw new Error('缺少 AES IV，无法解密');
    const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(keyHex, 'hex'), Buffer.from(iv, 'hex'));
    return Buffer.concat([decipher.update(actualEncrypted), decipher.final()]);
  };
  if (buf.length >= 33 && buf.slice(0, 4).toString('latin1') === 'SSAE' && buf[4] === 0x02) {
    // SSAE v2 — AES-256-GCM: per-backup IV + auth tag travel in the header; nothing is reused.
    const gcmIv = buf.slice(5, 17);
    const authTag = buf.slice(17, 33);
    const ciphertext = buf.slice(33);
    if (ciphertext.length === 0) throw new Error('Empty encrypted payload after magic header');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), gcmIv);
    decipher.setAuthTag(authTag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (authErr) {
      // [fix] A legacy SSAE v1 AES-256-CBC backup can (1/256 chance) begin with a ciphertext byte
      // of 0x02, which collides with the v2 marker above and would otherwise fail authentication
      // even with the correct key/IV. Fall back to the legacy CBC path when an IV is available;
      // if that also fails, rethrow the authenticated GCM error so integrity is still enforced.
      if (ivHex || (settings._backupEncPayload && safeStorage.isEncryptionAvailable())) {
        try { return _legacyCbc(); } catch (legacyErr) { /* fall through */ }
      }
      throw authErr;
    }
  }
  return _legacyCbc();
}

// ── Shared encrypted-backup helpers (AES-256-GCM + 'SSAE' v2 magic header) ──
// Encrypt an existing zip file in place. Returns true on success; throws when the
// safeStorage-wrapped key is unavailable. Used by local backup encryption and the
// standalone (transfer) zip path so the artifact is encrypted exactly as the UI advertises.
// P3 受控下沉：_encryptZipInPlace 实现已迁 services/backup.js（encryptZipInPlace）。
// 密钥获取依赖 electron safeStorage，由 main 侧 getKeyPayload 回调注入 services。
async function _encryptZipInPlace(zipPath) {
  return BACKUP.encryptZipInPlace(zipPath, {
    getKeyPayload: function () {
      if (!settings._backupEncPayload || !safeStorage.isEncryptionAvailable()) throw new Error('加密密钥不可用，无法加密备份');
      const payload = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
      return JSON.parse(payload);
    }
  });
}
// Zip a session directory into <dirPath>.enc.zip and encrypt it in place. Returns the zip path.
async function _zipAndEncryptDir(dirPath) {
  const zipPath = dirPath + '.enc.zip';
  await _compressToZip(dirPath, zipPath);
  await _encryptZipInPlace(zipPath);
  return zipPath;
}

// ── Shared path containment check factory (prevents path traversal via '..' components) ──
const _makeContainmentCheck = (backupRoot) => (resolved) => {
  const r = path.resolve(resolved);
  if (r !== backupRoot && !r.startsWith(backupRoot + path.sep)) {
    throw new Error('路径越界: ' + r + ' 不在 ' + backupRoot + ' 内');
  }
  return r;
};

// P3 下沉：_isDateInRange 已迁 services/date-utils-shared.js（isDateInRange），顶部解构引入。
// Restores only the <dayKey>.json files of a date-keyed data-root sibling (log-details /
// manual-notes) that fall inside [dateStart, dateEnd], so a date-scoped import/restore
// leaves out-of-range annotations untouched. Mirrors E.restoreDataRootSibling's result
// shape { copied, overwritten, skipped, failed }.
async function _restoreSiblingDateRange(sibName, sourceDir, destRoot, dateStart, dateEnd, overwrite) {
  // R16：out 加 lockedRejected——日期范围还原的锁定明文源拒绝也单独计数（对齐全量还原 restoreDataRootSibling），
  // 否则 main.js:2813 的 lockedRejected 累计对日期路径恒为 false（undefined>0），『请先解锁』提示永不出现。
  const out = { copied: 0, overwritten: 0, skipped: 0, failed: 0, lockedRejected: 0 };
  const srcDir = path.join(sourceDir, sibName);
  const destDir = path.join(destRoot, sibName);
  let files;
  try { files = await fsp.readdir(srcDir); } catch (e) { console.warn('[import] sibling readdir failed:', _safeErrMsg(e)); return out; }
  for (const f of files) {
    if (!f.endsWith('.json') || !/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    const datePart = f.slice(0, 10);
    if (!isDateInRange(datePart, dateStart, dateEnd)) continue;
    const src = path.join(srcDir, f);
    const dest = path.join(destDir, f);
    try {
      await fsp.mkdir(destDir, { recursive: true });
      if (path.resolve(src) === path.resolve(dest)) { out.skipped++; continue; }
      const destExists = await fsp.access(dest).then(() => true).catch(() => false);
      if (!overwrite && destExists) { out.skipped++; continue; }
      // 密文源防护（R8/R11，与 _importJSONSubdir 的 srcIsEncrypted / summary.restoreDataRootSibling 同根因）：
      // log-details 还原时源可能带 SSADIR1 魔数（backup-data 密文包）。三种状态——
      //  enabled+locked：copy 密文（解锁后同钥可解，且无法当场验证）→ 放行
      //  enabled+unlocked：decryptAnyPath 验证——同 key 可解放行（读取时透明解密），错钥/损坏拒绝
      //  dirEnc 关闭：密文源拒绝（明文目录不可存密文）
      if (sibName === 'log-details' || sibName === 'logdetail') {
        const _encOn = DIRENC.isEnabled && DIRENC.isEnabled();
        const _unlocked = DIRENC.isUnlocked && DIRENC.isUnlocked();
        let _magic = false;
        try {
          // R11：只读前 7 字节探测魔数，避免整文件 readFile 后再 copyFile 的 2 次全量 I/O
          const _fd = await fsp.open(src, 'r');
          try { const _buf = Buffer.alloc(7); const _nr = await _fd.read(_buf, 0, 7, 0); _magic = _nr.bytesRead === 7 && _buf.toString('latin1') === 'SSADIR1'; }
          finally { await _fd.close(); }
        } catch (e) { /* 读源失败由下方处理兜底 */ }
        if (_magic) {
          // 密文源：dirEnc 关闭拒绝；unlocked 验证同 key 可解；locked 放行 raw copy（解锁后同钥可解）
          if (!_encOn) { console.warn('[import] 跳过密文源还原（dirEnc 已关闭）:', src); out.failed++; continue; }
          if (_unlocked) {
            const _dec = await DIRENC.decryptAnyPath(src);
            if (_dec == null) { console.warn('[import] 跳过密文源还原（当前 key 无法解密）:', src); out.failed++; continue; }
          }
          await fsp.copyFile(src, dest);
          if (destExists) out.overwritten++; else out.copied++;
          continue;
        }
        // 明文源（无魔数）进入加密目录：不得裸拷（plaintext-at-rest 违反隐私契约，与日记导入路径
        // 加密/跳过明文源不一致）。unlocked → DIRENC.atomicWriteJson 加密落盘；locked → 计 lockedRejected
        //（R16：与全量还原 restoreDataRootSibling 的 reject_locked 同语义，供『请先解锁』提示）。
        if (_encOn) {
          if (!_unlocked) { console.warn('[import] 跳过明文源还原（dirEnc 锁定只读）:', src); out.lockedRejected++; continue; }
          try {
            const _pt = await fsp.readFile(src, 'utf-8');
            const _obj = JSON.parse(_pt);
            const _wr = await DIRENC.atomicWriteJson(dest, _obj);
            if (_wr && _wr.ok === false) { if (_wr.locked) { out.skipped++; } else out.failed++; continue; }
            if (destExists) out.overwritten++; else out.copied++;
            continue;
          } catch (e) { console.warn('[import] 明文源加密还原失败:', _safeErrMsg(e)); out.failed++; continue; }
        }
      }
      await fsp.copyFile(src, dest);
      if (destExists) out.overwritten++; else out.copied++;
    } catch (e) { console.warn('[import] sibling date-range restore failed for', f, _safeErrMsg(e)); out.failed++; }
  }
  return out;
}
// ── Shared conflict categorizer (eliminates duplicate lambdas across preview-import-*) ──
function _categorizeConflict(exists, strategy) {
  if (!exists) return 'new';
  if (strategy === 'overwrite') return 'overwrite';
  if (strategy === 'merge') return 'merge';
  return 'skip';
}

// ── System Tray ──

// ██ SSRF guard: block private/reserved IP ranges + cloud metadata endpoints ██
// Four-layer defense:
//   1. Check original hostname against cloud metadata patterns (AWS/GCP/Azure/Alibaba)
//   2. Normalize alternative IP representations to dotted-decimal and check private ranges
//   3. Check original hostname against private IP patterns
//   4. DNS resolve non-IP hostnames — EVERY resolved address (not just the first) is
//      checked against private ranges AND the cloud metadata IP blocklist.
// Delegates to config.js C._isPrivateIP / C._isMetadataHostname / C._resolveHostname
// so there is a single source of truth for SSRF protection across all code paths.

// _normalizeIP is now provided by config.js (C._normalizeIP) — shared single source
// of truth for parsing hex integer, decimal integer, dotted-hex/octal, and
// IPv4-embedded IPv6 into standard dotted-decimal for SSRF protection.

// ── Cloud metadata IP blocklist (defense-in-depth) ──
// Explicit AWS/GCP/Azure/Alibaba metadata endpoints. 169.254.x.x is already caught by the
// private-range check; 100.100.100.200/.201 live in the CGNAT 100.64.0.0/10 range, which
// C._isPrivateIP does NOT flag, so they need an explicit blocklist here.
const _CLOUD_METADATA_IPS = new Set([
  '169.254.169.254',   // AWS / GCP / Azure metadata endpoint
  '169.254.170.2',     // AWS ECS container metadata endpoint
  '100.100.100.200',   // Alibaba Cloud metadata endpoint
  '100.100.100.201',   // Alibaba Cloud metadata endpoint (backup)
]);

// _resolveAllHosts is now provided by config.js (C._resolveAllRuntime) — shared multi-address
// resolver for DNS-rebinding / multi-A-record SSRF protection. Timeout source differs:
// config.js uses the module constant _DNS_TIMEOUT_MS (default 2000ms) instead of a local literal.

// Unified blocked-address predicate: metadata IP blocklist + private ranges + metadata hostnames.
function _isBlockedIP(ip) {
  if (!ip) return false;
  if (_CLOUD_METADATA_IPS.has(ip)) return true;
  if (C._isPrivateIP(ip)) return true;
  if (C._isMetadataHostname(ip)) return true;
  return false;
}

async function _isPrivateHostname(h) {
  // Layer 1: original hostname against cloud metadata patterns
  // Catches known metadata hostnames (metadata.google.internal, instance-data,
  // *.compute.internal, *.ec2.internal) regardless of DNS resolution outcome.
  if (C._isMetadataHostname(h)) return true;
  // Layer 2: normalize alternative IP representations and check against blocked ranges
  // Catches IPv4-compatible IPv6 (::127.0.0.1), hex/octal/integer IP forms,
  // bracketed IPv6, and other non-standard IP formats that net.isIP may not recognize.
  const norm = C._normalizeIP(h);
  if (norm) {
    if (_isBlockedIP(norm)) return true;
    // Normalized to an IP — it IS an IP address, so no DNS resolution needed.
    return false;
  }
  // Layer 3: original hostname against blocked IP patterns
  // Catches standard IP forms (.local, bare IPv4, standard IPv6 loopback, etc.)
  if (_isBlockedIP(h)) return true;
  // Layer 4: resolve ALL addresses and check each one (DNS-rebinding / multi-A-record safe)
  // Catches hostnames like internal.api.local that resolve to 10.x.x.x, 169.254.x.x,
  // or an explicit cloud metadata IP (100.100.100.200 etc.).
  if (!net.isIP(h)) {
    const ips = await C._resolveAllRuntime(h);
    for (let i = 0; i < ips.length; i++) {
      if (_isBlockedIP(ips[i])) return true;
    }
    // Fallback: if the multi-address lookup yielded nothing, try config.js's single-address
    // resolver so hosts that only resolve through the OS resolver are still covered.
    if (ips.length === 0) {
      const ip = await C._resolveHostname(h);
      if (ip && _isBlockedIP(ip)) return true;
    }
  }
  return false;
}

// ██ Dynamic certificate fingerprint trust store for custom endpoints ██
// Extends the static PINNED_FINGERPRINTS from config.js with a user-approved
// trust store persisted in settings. On first connection to a custom endpoint,
// the certificate fingerprint is captured and presented to the user for approval.
function _getCustomEndpointHosts() {
  const hosts = [];
  if (settings.customEndpoint) {
    try { hosts.push(new URL(settings.customEndpoint).hostname.toLowerCase()); }  catch (e) { console.warn("[hostlist] invalid customEndpoint URL", _safeErrMsg(e)); }
  }
  if (settings.backupCloudEndpoint) {
    try { hosts.push(new URL(settings.backupCloudEndpoint).hostname.toLowerCase()); }  catch (e) { console.warn("[hostlist] invalid backupCloudEndpoint URL", _safeErrMsg(e)); }
  }
  return hosts;
}
function _loadTrustedFingerprints() {
  return settings._trustedFingerprints || {};
}
// Persist the config's authoritative dynamic trust store into settings for restart survival.
function _persistConfigFingerprints() {
  const trusted = C.getTrustedFingerprints();
  const defaults = C.PINNED_FINGERPRINTS || {};
  const prev = settings._trustedFingerprints || {};
  const out = {};
  const now = Date.now();
  for (const h in trusted) {
    const fps = trusted[h];
    if (!fps || fps.length === 0) continue;
    // Only non-default (dynamically trusted) fingerprints need persistence.
    const defs = defaults[h] || [];
    const dynamic = fps.filter(f => defs.indexOf(f) === -1);
    if (dynamic.length === 0) continue;
    // Persist ALL dynamic fingerprints per host so revocation covers every one,
    // and keep a STABLE first-trust ts (initialize only on first creation).
    // Resetting ts to Date.now() on every persist would prevent the 24h
    // auto-revocation from ever expiring a changed/compromised certificate.
    // Prefer the config store's per-fingerprint trust timestamps: they record exactly when
    // each dynamic fingerprint was (re)trusted, so a fingerprint re-trusted after a full
    // auto-revoke carries a FRESH timestamp and gets a real 24h window. The old overlap
    // check only detected *replacement* fingerprints and silently reused the stale
    // (already-expired) host ts when the SAME fingerprint was re-trusted after a full
    // revoke, trapping the user in a perpetual trust->revoke->trust loop. Host ts = the
    // latest trust time among the current dynamic set; fall back to the persisted host ts
    // only when no in-memory timestamp exists yet but the persisted set still overlaps
    // (unchanged host keeps its original expiry). Fail-closed is preserved: a revoked
    // certificate is absent from the config store, so it is never persisted at all.
    const dynTs = (typeof C.getDynamicTrustTimestamps === 'function') ? C.getDynamicTrustTimestamps() : {};
    const hostDynTs = (dynTs && dynTs[h]) || {};
    let ts = 0;
    for (const fp of dynamic) {
      const fts = hostDynTs[fp];
      if (typeof fts === 'number' && fts > 0 && fts > ts) ts = fts;
    }
    if (!ts || ts <= 0) {
      const prevFps = Array.isArray(prev[h] && prev[h].fingerprints) ? prev[h].fingerprints : [];
      const oldTs = (prev[h] && typeof prev[h] === 'object' && prev[h].ts) || 0;
      if (oldTs > 0 && prevFps.some(fp => dynamic.indexOf(fp) !== -1)) ts = oldTs;
    }
    if (!ts || ts <= 0) ts = now;
    out[h] = { fingerprints: dynamic, ts };
  }
  settings._trustedFingerprints = out;
  saveSettings().catch(e => console.warn('[fingerprint] persist failed:', _safeErrMsg(e)));
}
// Lazy store init (runs on first cert check, after loadSettings has completed):
// load persisted settings into config's dynamic store and start the 24h auto-revocation.
function _isFingerprintTrusted(hostname, fingerprint) {
  if (!S._fingerprintStoreLoaded) {
    S._fingerprintStoreLoaded = true;
    try { C.loadTrustedFingerprints(settings._trustedFingerprints); }  catch (e) { console.warn("[fingerprint] load persisted failed:", _safeErrMsg(e)); }
    try { C.startFingerprintAutoRevoke(); }  catch (e) { console.warn("[fingerprint] auto-revoke start failed:", _safeErrMsg(e)); }
  }
  // Authoritative enforcement: consult the config dynamic store, which is fully synced
  // from settings on the first call above. Do NOT fall back to the stale
  // settings._trustedFingerprints copy: after startFingerprintAutoRevoke() expires a
  // changed/compromised certificate it prunes the config store, but settings._trustedFingerprints
  // still lists the revoked fingerprint (it is only rewritten on the next explicit
  // trust/clear op), so a settings fallback would re-trust the revoked certificate and
  // defeat the 24h auto-revocation entirely.
  const fps = C.getTrustedFingerprints()[hostname.toLowerCase()];
  if (fps && fps.length > 0) return fps.indexOf(fingerprint) !== -1;
  return false;
}
function _getCertFingerprint(req) {
  const raw = req.certificate?.fingerprint256 || '';
  return raw.replace(/^SHA256\s*Fingerprint=\s*/i, '').trim();
}

// ██ Shared helper: scan a JSON subdir (summaries or diaries) for counting and conflict detection ██
async function _scanJSONSubdir(basePath, subdir, destDir, dateStart, dateEnd, conflictAction) {
  let count = 0;
  try {
    const files = await fsp.readdir(path.join(basePath, subdir));
    for (const f of files.sort()) {
      if (!f.endsWith('.json')) continue;
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
      if (dateStart || dateEnd) {
        const datePart = f.replace('.json', '');
        if (!isDateInRange(datePart, dateStart, dateEnd)) continue;
      }
      count++;
      conflictAction(fs.existsSync(path.join(destDir, f)));
    }
  } catch (e) { console.warn('[scanImportDir] ' + subdir + ' scan:', _safeErrMsg(e)); }
  return count;
}
// ██ Shared import directory scanner (eliminates ~70% duplication between preview-import-dir and preview-import-zip) ██
// [+诊断] 列出导入包子目录中 yyyy-MM-dd 天数（summaries/diaries），供导入诊断面板"你已有/将新增"按天展示。
// 独立于 _scanJSONSubdir（后者只返回计数），避免改共享函数签名影响其他调用方。
async function _scanImportDayList(basePath, subdir, dateStart, dateEnd) {
  const days = [];
  try {
    const files = await fsp.readdir(path.join(basePath, subdir));
    for (const f of files.sort()) {
      if (!f.endsWith('.json')) continue;
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
      const dk = f.replace('.json', '');
      if (dateStart || dateEnd) { if (!isDateInRange(dk, dateStart, dateEnd)) continue; }
      days.push(dk);
    }
  } catch (e) { /* 子目录缺失/不可读 → 空列表，不阻断诊断 */ }
  return days;
}
async function _scanImportDir(basePath, strategy, dateStart, dateEnd) {
  return IMPORTER.scanImportDir(basePath, strategy, dateStart, dateEnd, {
    categorizeConflict: _categorizeConflict,
    scanJSONSubdir: _scanJSONSubdir,
    scanImportDayList: _scanImportDayList,
  });
}

function createTray() {
  if (tray) { try { tray.destroy(); }  catch (e) { console.warn("[tray] failed to destroy existing tray", _safeErrMsg(e)); } tray = null; }
  try {
    // icon/logo 位于项目根 assets/（目录重构 X：源码进 src/，图标进 assets/）
    const _assetsDir = path.join(__dirname, '..', 'assets');
    const iconPath = fs.existsSync(path.join(_assetsDir, 'icon.ico')) ? path.join(_assetsDir, 'icon.ico') : path.join(_assetsDir, 'logo.png');
    if (!fs.existsSync(iconPath)) return;
    const icon = nativeImage.createFromPath(iconPath).resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
    if (icon.isEmpty()) { console.warn('[tray] icon image is empty, skipping tray creation'); return; }
    tray = new Tray(icon);
    updateTrayMenu();
    tray.on('click', () => { if (win) { win.show(); win.focus(); } });
  } catch(e) { console.error('[tray]', _safeErrMsg(e)); }
}
function updateTrayMenu() {
  if (!tray) return;
  tray.setToolTip(running ? '生命进度 — 监控中' : '生命进度 — 已暂停');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: running ? '⏸ 暂停监控' : '▶ 开始监控', click: () => { if (running) { stop(); } else { start(); } updateTrayMenu(); } },
    { type: 'separator' },
    { label: '📡 打开主界面', click: () => { if (win) { win.show(); win.focus(); } } },
    { type: 'separator' },
    {
      label: '📤 导出今日', click: () => {
        // 托盘导出今日完整包并打开所在目录（失败静默，绝不 crash）
        try {
          EXPORT.exportDay(E.todayKey()).then(res => {
            if (res && res.rootDir) { try { shell.showItemInFolder(res.rootDir); } catch (e) { console.warn('[tray] reveal export dir failed:', _safeErrMsg(e)); } }
          }).catch(e => console.warn('[tray] export today failed:', _safeErrMsg(e)));
        } catch (e) { console.warn('[tray] export today failed:', _safeErrMsg(e)); }
      }
    },
    { type: 'separator' },
    { label: '⏹ 退出', click: () => { isQuitting = true; app.quit(); } },
  ]));
  // 菜单重建时一并刷新今日活跃 tooltip（force 忽略节流，立即取最新数据）
  _refreshTrayTooltip(true);
}
// 托盘 tooltip 数据刷新：显示「今日活跃 X 分钟 · 当前项目 Y」。
// aggregateDay 读取 log-details/summaries 有一定 I/O 成本，默认节流 60s；
// force=true 忽略节流立即刷新（托盘创建 / 菜单重建时调用）。
const TRAY_TOOLTIP_REFRESH_MS = 60000;
async function _refreshTrayTooltip(force) {
  if (!tray) return;
  const now = Date.now();
  if (!force && now - S._lastTrayTooltipAt < TRAY_TOOLTIP_REFRESH_MS) return;
  S._lastTrayTooltipAt = now;
  try {
    const agg = await ANALYTICS.aggregateDay(E.todayKey());
    const activeMin = Number(agg && agg.activeMinutes) || 0;
    const pb = (agg && agg.projectBreakdown) || {};
    let topName = '', topMin = -1;
    for (const k in pb) { if (Object.prototype.hasOwnProperty.call(pb, k)) { const m = Number(pb[k]) || 0; if (m > topMin) { topMin = m; topName = k; } } }
    if (!topName && agg && agg.longestFocus && agg.longestFocus.project) topName = agg.longestFocus.project;
    tray.setToolTip(`今日活跃 ${activeMin} 分钟 · 当前项目 ${topName || '未知'}`);
  } catch (e) { console.warn('[tray] tooltip refresh failed:', _safeErrMsg(e)); }
}

// ── Data Management Helpers ──
// TTL cache for collectDateDirs (invalidated on capture via tick() or data mutation)
const _dirCache = new Map();
const CACHE_TTL = C.DIR_CACHE_TTL || 30000;
// In-flight Promise map to dedup concurrent getCachedDateDirs calls for the same dateKey
const _dirCacheInFlight = new Map();
function _invalidateDirCache() { _dirCache.clear(); _dirCacheInFlight.clear(); }
// Targeted invalidation: drop only the touched dateKey entry (e.g. a single capture in tick()).
// A full clear on every 20s capture would force re-walks of every cached date listing; per-key
// invalidation keeps other dates' listings valid while still reflecting the fresh write.
function _invalidateDirCacheFor(dateKey) { if (dateKey) { _dirCache.delete(dateKey); _dirCacheInFlight.delete(dateKey); } }
// Dashboard/heatmap caches declared here at module top (with the other Data Management state) so
// _markStorageStatsStale/_invalidateAllCaches can reference them directly without typeof guards.
const DASH_CACHE_TTL = 12000;
const DASH_CACHE_MAX = 30;
const _dashCache = new Map(); // key `${dk}|${period}` -> { ts, data }
const HEATMAP_CACHE_TTL = 60000;
function _markStorageStatsStale() {
  S._storageStatsCache = null; S._storageStatsCacheTs = 0; _dashCache.clear(); S._heatmapCache = null; S._heatmapCacheTs = 0;
  // analytics.js 的 60s 内存缓存（getYearHeatmap / aggregateBy）同样依赖当前 dataRoot 与最新摘要，
  // 数据变更/导入/删除/还原/换根后必须一并失效，否则缓存会继续服务旧根或旧摘要（与
  // E.invalidatePendingCache / _dateCache 的失效语义一致，避免 TTL 期间数据不一致）。
  if (typeof ANALYTICS.invalidateCaches === 'function') ANALYTICS.invalidateCaches();
  // search.js 的跨天全文索引（懒加载模块级缓存）同样依赖当前 dataRoot 与最新摘要/日记/日志详情，
  // 数据变更/导入/删除/还原/换根后必须一并失效，否则 searchAll 会继续服务重建前的旧索引，
  // 直到渲染层手动触发 search-build IPC。此处置空后下一次 searchAll/buildIndex 会自动重建。
  if (typeof SEARCH.invalidateIndex === 'function') SEARCH.invalidateIndex();
}
// Full cache invalidation: dir cache + storage-stats (incl. dashboard/heatmap) + optional pending summary cache.
// Single helper replaces the repeated `_invalidateAllCaches(false);` idiom so no call site
// can omit the heatmap reset. includePending=false at sites that previously skipped pending-block invalidation.
function _invalidateAllCaches(includePending = true) {
  _invalidateDirCache();
  _markStorageStatsStale();
  S._heatmapCache = null; S._heatmapCacheTs = 0;
  if (includePending && typeof E.invalidatePendingCache === 'function') E.invalidatePendingCache();
}
async function getCachedDateDirs(dateKey) {
  const cached = _dirCache.get(dateKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL) { _lruPromote(_dirCache, dateKey); return cached.data; }
  if (_dirCacheInFlight.has(dateKey)) return _dirCacheInFlight.get(dateKey);
  const promise = collectDateDirs(dateKey).then(data => {
    // state-reset: Skip the write-back unless this promise is STILL the current in-flight one.
    // tick() invalidates _dirCache/_dirCacheInFlight (via _invalidateDirCacheFor) while a scan
    // is running; committing then would re-cache the stale listing with a fresh ts and hide the
    // newest screenshot for the full CACHE_TTL. The === check also protects against clobbering a
    // newer in-flight promise that re-started for the same dateKey after the invalidation.
    if (_dirCacheInFlight.get(dateKey) === promise) {
      _dirCache.set(dateKey, { data, ts: Date.now() });
      // LRU eviction: when cache exceeds max entries, remove oldest (first-inserted) key
      if (_dirCache.size > MAX_DIR_CACHE_ENTRIES) {
        const oldest = _dirCache.keys().next().value;
        if (oldest !== undefined) _dirCache.delete(oldest);
      }
      _dirCacheInFlight.delete(dateKey);
    }
    return data;
  }).catch(err => {
    if (_dirCacheInFlight.get(dateKey) === promise) _dirCacheInFlight.delete(dateKey);
    throw err;
  });
  _dirCacheInFlight.set(dateKey, promise);
  return promise;
}
async function collectDateDirs(dateKey) {
  const monDir = dateKey.substring(0, 7);
  try {
    const dir = path.join(C.ROOT, monDir);
    const entries = await fsp.readdir(dir);
    const result = [];
    for (const hr of entries.filter(e => e.startsWith(dateKey)).sort()) {
      const hrPath = path.join(dir, hr);
      try {
        const files = await fsp.readdir(hrPath);
        result.push({ path: hrPath, pngs: files.filter(f => f.endsWith('.png')).map(f => path.join(hrPath, f)) });
      } catch (e) { console.error('[collectDateDirs] inner loop', _safeErrMsg(e)); }
    }
    return result;
  } catch (e) { console.error('[collectDateDirs]', _safeErrMsg(e)); return []; }
}
// TTL cache for getDataDates
const _dateCache = { data: null, ts: 0 };
async function getCachedDataDates() {
  const now = Date.now();
  // Fast path: if cache is fresh, return immediately
  if (_dateCache.data && now - _dateCache.ts < CACHE_TTL) return _dateCache.data;
  // Concurrency guard: set in-flight promise BEFORE any async operation to prevent parallel walks
  if (S._dateCacheInFlight) return S._dateCacheInFlight;
  const thisPromise = (async () => {
    try {
      // [25] Mtime-based fast invalidation: if root directory mtime hasn't changed, extend cache without full scan
      if (_dateCache.data) {
        try {
          const rootStat = await fsp.stat(C.ROOT);
          const currentMtime = rootStat.mtimeMs;
          if (currentMtime === S._dateCacheRootMtime) {
            if (S._dateCacheInFlight === thisPromise) {
              _dateCache.ts = now; // extend TTL, no re-scan needed
              S._dateCacheInFlight = null;
            }
            return _dateCache.data;
          }
        } catch (e) { console.warn("[fs-op] root stat failed", _safeErrMsg(e)); }
      }
      const data = await _getDataDatesUncached();
      // state-reset: Only commit the scan result if we are still the current in-flight promise.
      // tick()'s cross-day reset nulls _dateCache/S._dateCacheInFlight while a scan is running;
      // committing then would re-populate _dateCache with stale dates (fresh ts) and hide the new
      // day from get-data-dates/backup/search for the full CACHE_TTL. The === guard also prevents
      // this stale promise from clearing the reference of a newer in-flight scan.
      if (S._dateCacheInFlight === thisPromise) {
        _dateCache.data = data;
        _dateCache.ts = Date.now();
        S._dateCacheInFlight = null;
      }
      return data;
    } catch(err) {
      if (S._dateCacheInFlight === thisPromise) S._dateCacheInFlight = null;
      throw err;
    }
  })();
  S._dateCacheInFlight = thisPromise;
  return S._dateCacheInFlight;
}
async function _getDataDatesUncached() {
  // Delegate enumeration to the service layer (listDataDates) — the single
  // source of truth shared with the raw-data viewer / storage-stats view.
  const dates = await E.listDataDates();
  // Capture root mtime after successful scan for future fast-invalidation checks
  try { const rootStat = await fsp.stat(C.ROOT); S._dateCacheRootMtime = rootStat.mtimeMs; }  catch (e) { console.warn("[dateCache] failed to stat root for mtime", _safeErrMsg(e)); }
  return dates;
}

// ── IPC ──
// Handler groups: each returns (data) => result

// Shared source for full settings -- used by both config and get-all-settings
// to guarantee 100% overlap, eliminating render-side behavior divergence.
const SETTINGS_CACHE_TTL = 500; // 500ms TTL avoids recompute on rapid IPC bursts
function _invalidateSettingsCache() { S._settingsCache = null; S._settingsCacheTime = 0; }
// [security] Redact a cloud-backup presigned PUT URL before exposing it to the
// renderer — the full URL embeds signed query params (signature/X-Amz-Credential),
// which would hand a compromised renderer an upload credential to the user's bucket.
// Main process keeps the real URL in settings.backupCloudEndpoint for the upload.
function _redactCloudEndpoint(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    return u.protocol + '//' + u.hostname + '/***';
  } catch (e) { return ''; }
}
// [security] Strip absolute filesystem paths out of backup/export history before it
// reaches the renderer. The settings UI only needs timestamp/kind/size for history;
// leaking real paths (exported file locations) is unnecessary info-disclosure surface.
// Keep only a basename when one is available.
function _redactHistoryForRenderer(history) {
  if (!Array.isArray(history)) return history;
  return history.map(function (h) {
    if (!h || typeof h !== 'object' || !('path' in h)) return h;
    const copy = Object.assign({}, h);
    if (copy.path) copy.name = path.basename(String(copy.path));
    delete copy.path;
    return copy;
  });
}
function _settingsFull() {
  const now = Date.now();
  if (S._settingsCache && (now - S._settingsCacheTime) < SETTINGS_CACHE_TTL) return S._settingsCache;
  const result = {
    version: app.getVersion(),
    model: C.MODEL,
    interval: C.INTERVAL / 1000,
    captureMode: C.CAPTURE_MODE,
    initialDelay: C.INITIAL_DELAY / 1000,
    summInterval: C.SUMM_INTERVAL / 60000,
    path: C.ROOT,
    provider: (() => {
      const _runtime = C.activeProvider;
      const _logical = C.getActiveProviderId();
      if (_runtime === 'custom' && _logical !== 'glm' && _logical !== 'qwen' && _logical !== 'custom') {
        const _up = C.getUserProviders().find(p => p && p.id === _logical);
        if (_up && _up.name) return _up.name + ' (' + _logical + ')';
      }
      return C.PROVIDERS[_runtime]?.name + ' (' + _runtime + ')';
    })(),
    screen: screen.getPrimaryDisplay().size,
    activeProvider: C.activeProvider,
    customEndpoint: C.CUSTOM_ENDPOINT,
    customModel: C.CUSTOM_MODEL,
    compressLevel: C.COMPRESS_LEVEL,
    allowLocalDev: C.ALLOW_LOCAL_DEV,
    allowLocalDevConfirmed: C.ALLOW_LOCAL_DEV_CONFIRMED,
    activeHours: { start: C.ACTIVE_HOUR_START, end: C.ACTIVE_HOUR_END },
    maxW: C.MAX_W,
    maxLogs: C.MAX_LOGS,
    glmApiAbort: C.GLM_API_ABORT / 1000,   // Fix #9: export as seconds to match IPC handler expectation
    summAbort: C.SUMM_ABORT / 1000,          // Fix #10: export as seconds to match IPC handler expectation
    // Fix #11: backupPollMs removed (duplicate of backupPollInterval with different unit)
    cleanupRetentionDays: C.CLEANUP_RETENTION_DAYS,
    cleanupStrategy: C.CLEANUP_STRATEGY,
    cleanupSchedule: C.CLEANUP_SCHEDULE,
    cleanupTime: C.CLEANUP_TIME,
    cleanupPollMs: C.CLEANUP_POLL_MS,
    diaryInterval: settings.diaryInterval ?? (S._diaryIntervalMs / 60000),
    cloudBackupEnabled: settings.cloudBackupEnabled || false,
    categories: C.CATEGORIES,
    // [10] Add missing backup/cloud/appearance fields
    backupDir: settings.backupDir || '',
    backupSchedule: settings.backupSchedule || 'none',
    backupTime: settings.backupTime || '02:00',
    backupRetentionDays: settings.backupRetentionDays || 0,
    backupEncrypt: settings.backupEncrypt || false,
    backupPollInterval: Number(settings.backupPollInterval) || 60,
    backupCloudEndpoint: _redactCloudEndpoint(settings.backupCloudEndpoint),
    backupExcludePatterns: settings.backupExcludePatterns || '',
    fontSize: settings.fontSize ?? _VISUAL_DEFAULTS.fontSize,
    bgOpacity: settings.bgOpacity ?? _VISUAL_DEFAULTS.bgOpacity,
    bgColor: settings.bgColor ?? _VISUAL_DEFAULTS.bgColor,
    flashIntensity: settings.flashIntensity ?? 0,
    flowIntensity: settings.flowIntensity ?? 0,
    theme: C.theme,
    offlineOcrEnabled: C.offlineOcrEnabled,
    autoOrganizeLog: C.autoOrganizeLog,
    rawRestoreExport: C.rawRestoreExport,
    exportFilenamePrefix: settings.exportFilenamePrefix || '生命进度',
    // Fix: export remaining persisted settings so config/export round-trips fully
    // R16：默认 schedule:'none'——原 'daily' 会让 renderer loadExportSchedule 显示『每日』且用户改格式时
    // 意外开启每日自动导出（set-export-schedule 据 schedule!=='none' 置 enabled=true）。
    exportSchedule: settings.exportSchedule || { enabled: false, schedule: 'none', exportTime: '02:00', format: 'json' },
    appearance: settings.appearance || {},
    backupHistory: _redactHistoryForRenderer((settings.backupHistory || []).slice(0, 20)),
    exportHistory: _redactHistoryForRenderer(settings.exportHistory || []),
    trustedFingerprints: settings._trustedFingerprints || {},
    // Fix: export privacy/encryption config so settings export->import round-trips fully
    privacyMaskExport: C.privacyMaskExport,
    privacyScanDays: C.privacyScanDays,
    exclusionList: C.getExclusionList(),
    dirEncEnabled: C.dirEncEnabled
  };
  S._settingsCache = result;
  S._settingsCacheTime = Date.now();
  return result;
}


// ██ Shared JSON subdir import helper (eliminates summaries/diaries duplicate blocks) ██
async function _importJSONSubdir(backupRoot, subdir, destDir, strategy, incManifest, dateStart, dateEnd, containmentCheck, mergeFn, onProgress, filenames, useDirenc) {
  let localSucceeded = 0, localFailed = 0, localSkipped = 0;
  const localDetails = [];
  try {
    const dir = path.join(backupRoot, subdir);
    containmentCheck(dir);
    const files = await fsp.readdir(dir);
    for (const f of files.sort()) {
      if (!f.endsWith('.json')) continue;
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
      // [+fix#2] Filename whitelist: only import the requested summary/diary files
      if (filenames && Array.isArray(filenames) && filenames.length > 0 && !filenames.includes(f)) continue;
      if (dateStart || dateEnd) {
        const datePart = f.replace('.json', '');
        if (!isDateInRange(datePart, dateStart, dateEnd)) continue;
      }
      const srcFile = path.join(dir, f);
      containmentCheck(srcFile);
      await fsp.mkdir(destDir, { recursive: true });
      if (onProgress) onProgress();
      try {
        const destPath = path.join(destDir, f);
        const datePart = f.replace('.json', '');
        // useDirenc=true（目标为加密目录 diaries/log-details）：既有读走 DIRENC.readJson、
        // 写走 DIRENC.atomicWriteJson；enabled+locked（只读）时跳过并计 localSkipped 而非失败。
        // 否则明文备份会被 fsp.copyFile 直写进"加密目录"→ 静态明文落盘违反隐私契约；
        // merge 策略 JSON.parse 读加密密文必抛异常 → 还原丢数据。
        if (useDirenc) {
          // 读入备份内容需透明兼容两种源：明文导出包（export 走 DIRENC.readJson 解密写明文）与
          // backup-data 密文包（copyFile 原样拷密文到备份目录，非 protected 路径）。
          // 不能用 DIRENC.readJson(srcFile)：readText 只对 protected 目录解密，备份路径明文读回密文
          // → JSON.parse 失败。改为三路：① decryptAnyPath 魔数探测+解密（密文备份源）；
          // ② DIRENC.readJson 明文导出源；③ 都失败 → 原样 copy 密文回目标（同钥可解密，R6 回归修复）。
          const readIncoming = async () => {
            const _dec = await DIRENC.decryptAnyPath(srcFile);
            if (_dec != null) { try { return JSON.parse(_dec); } catch (e) { return null; } }
            const _ir = await DIRENC.readJson(srcFile);
            if (_ir && _ir.value != null) return _ir.value;
            return null;
          };
          // 魔数探测：源文件带 SSADIR1 魔数（backup-data 密文包）。decryptAnyPath 只在 enabled+unlocked
          // 能解；locked 时返回 null 会误判为失败。对密文源回退「原样 copy 回目标」——目标同为加密目录、
          // 同钥可解密，恢复后仍可读，避免整批日记 localFailed 丢失（R6 引入的连锁回归）。
          // 关键门禁：仅当「dirEnc 仍启用且未解锁」才允许 copy 密文回目标（解锁后同钥可解）；
          // dirEnc 已关闭 / 已解锁但 decryptAnyPath 失败（错钥/损坏）时，copy 密文进明文/错钥目录
          // 会永久不可读，甚至覆盖既有好明文（R8 复核：R7 只查魔数未校验开关 → 引入数据损坏回归）。
          const srcIsEncrypted = async () => {
            try {
              if (!(DIRENC.isEnabled && DIRENC.isEnabled()) || (DIRENC.isUnlocked && DIRENC.isUnlocked())) return false;
              // R12：只读前 7 字节探测魔数，避免整文件 readFile 后再 readIncoming/decryptAnyPath 的 2 次全量 I/O
              const _fd4 = await fsp.open(srcFile, 'r');
              try { const _b4 = Buffer.alloc(7); const _nr4 = await _fd4.read(_b4, 0, 7, 0); return _nr4.bytesRead === 7 && _b4.toString('latin1') === 'SSADIR1'; }
              finally { await _fd4.close(); }
            }
            catch (e) { return false; }
          };
          if (strategy === 'merge' && await fsp.access(destPath).then(() => true).catch(() => false)) {
            const existingRd = await DIRENC.readJson(destPath);
            if (existingRd && existingRd.value != null) {
              const incomingContent = await readIncoming();
              if (incomingContent == null) {
                // 解密/明文读都失败：若源是密文包（locked 或解密失败），原样 copy 密文回目标（同钥可解密）
                if (await srcIsEncrypted()) { await fsp.copyFile(srcFile, destPath); localSucceeded++; localDetails.push({ file: f, action: 'copy', date: datePart }); }
                else localFailed++;
                continue;
              }
              const merged = mergeFn(existingRd.value, incomingContent);
              if (merged !== null) {
                const wr = await DIRENC.atomicWriteJson(destPath, merged);
                if (wr && wr.ok === false) { if (wr.locked) { localSkipped++; } else localFailed++; continue; }
                localSucceeded++; localDetails.push({ file: f, action: 'merge', date: datePart });
              } else {
                const wr2 = await DIRENC.atomicWriteJson(destPath, incomingContent);
                if (wr2 && wr2.ok === false) { if (wr2.locked) { localSkipped++; } else localFailed++; continue; }
                localSucceeded++; localDetails.push({ file: f, action: 'copy', date: datePart });
              }
            } else if (existingRd && existingRd.locked) { localSkipped++; continue; }
            else { // 目标不存在或读取失败 → 直接写
              const incomingContent = await readIncoming();
              if (incomingContent == null) {
                if (await srcIsEncrypted()) { await fsp.copyFile(srcFile, destPath); localSucceeded++; localDetails.push({ file: f, action: 'copy', date: datePart }); }
                else localFailed++;
                continue;
              }
              const wr3 = await DIRENC.atomicWriteJson(destPath, incomingContent);
              if (wr3 && wr3.ok === false) { if (wr3.locked) { localSkipped++; } else localFailed++; continue; }
              localSucceeded++; localDetails.push({ file: f, action: 'copy', date: datePart });
            }
          } else if (strategy === 'overwrite' || !(await fsp.access(destPath).then(() => true).catch(() => false))) {
            const incomingContent = await readIncoming();
            if (incomingContent == null) {
              if (await srcIsEncrypted()) { await fsp.copyFile(srcFile, destPath); localSucceeded++; localDetails.push({ file: f, action: 'copy', date: datePart }); }
              else localFailed++;
              continue;
            }
            const wr4 = await DIRENC.atomicWriteJson(destPath, incomingContent);
            if (wr4 && wr4.ok === false) { if (wr4.locked) { localSkipped++; } else localFailed++; continue; }
            localSucceeded++; localDetails.push({ file: f, action: 'copy', date: datePart });
          } else { localSkipped++; }
          continue;
        }
        if (strategy === 'merge' && await fsp.access(destPath).then(() => true).catch(() => false)) {
          const existingContent = JSON.parse(await fsp.readFile(destPath, 'utf-8'));
          const incomingContent = JSON.parse(await fsp.readFile(srcFile, 'utf-8'));
          const merged = mergeFn(existingContent, incomingContent);
          if (merged !== null) {
            await fsp.writeFile(destPath, JSON.stringify(merged, null, 2));
            localSucceeded++;
            localDetails.push({ file: f, action: 'copy', date: datePart });
          } else {
            await fsp.copyFile(srcFile, destPath);
            localSucceeded++;
            localDetails.push({ file: f, action: 'copy', date: datePart });
          }
        } else if (strategy === 'overwrite' || !(await fsp.access(destPath).then(() => true).catch(() => false))) {
          await fsp.copyFile(srcFile, destPath);
          localSucceeded++;
          localDetails.push({ file: f, action: 'copy', date: datePart });
        } else { localSkipped++; }
      } catch (e) { console.warn('[import] ' + subdir + ' file copy failed:', _safeErrMsg(e)); localFailed++; }
    }
  } catch (e) { console.warn('[import] ' + subdir + ' import outer:', _safeErrMsg(e)); }
  return { succeeded: localSucceeded, failed: localFailed, skipped: localSkipped, details: localDetails };
}

// ── Per-hour data.json merge helper ──
// When importing into an existing hour dir, PNGs with unique basenames are still copied, but a
// wholesale copy of the whole data.json would be skipped for 'merge'/'skip' strategies — leaving
// those newly-copied PNGs without any record entries (verify-data-integrity flags them as
// '截图的记录缺失' and the restore loses per-image analysis history). This merges the source
// NDJSON records into the destination data.json: union keyed by r.image with destination records
// taking precedence (preserves existing analysis history), appending only source records whose
// image basename is not already present. Returns the number of records added, or -1 on failure.
async function _mergeDataJson(srcPath, destPath) {
  // Hold the same per-file lock appendRec/readRecords use (E.withFileLock, reentrant)
  // for the WHOLE read-merge-write cycle: this function rewrites destPath from records
  // it read, so an appendRec landing between the read and the rename would otherwise be
  // lost. The lock closes that race and keeps the rewritten file consistent.
  return E.withFileLock(destPath, async () => {
    try {
      const srcRecs = await E.readRecords(srcPath);
      const destRecs = await E.readRecords(destPath);
      const byImage = new Map();
      for (const r of destRecs) {
        if (r && typeof r === 'object' && r.image != null && !byImage.has(r.image)) byImage.set(r.image, r);
      }
      let added = 0;
      for (const r of srcRecs) {
        if (r && typeof r === 'object' && r.image != null && !byImage.has(r.image)) { byImage.set(r.image, r); added++; }
      }
      if (added === 0) return 0; // nothing new to append — no write needed
      const lines = Array.from(byImage.values()).map(r => JSON.stringify(r)).join('\n') + '\n';
      const tmpP = destPath + '.tmp.' + process.pid + '.' + Date.now();
      await fsp.writeFile(tmpP, lines, 'utf-8');
      await fsp.rename(tmpP, destPath);
      return added;
    } catch (e) {
      console.warn('[import] data.json merge failed:', _safeErrMsg(e));
      return -1;
    }
  });
}

// ── Shared data import helper (extracted from import-date-data-from-dir and restore-encrypted-backup) ──
async function _importDataFromDir(sourceDir, options = {}) {
  return IMPORTER.importDataFromDir(sourceDir, options, {
    settings, win, diaryTimer, saveSettings, _diaryTick, engine: E,
    makeContainmentCheck: _makeContainmentCheck,
    requireNativeConfirm: _requireNativeConfirm,
    mergeDataJson: _mergeDataJson,
    importJSONSubdir: _importJSONSubdir,
    restoreSiblingDateRange: _restoreSiblingDateRange,
    restoreLlmProvidersFromSettings: _restoreLlmProvidersFromSettings,
    decryptBackupEndpoint: _decryptBackupEndpoint,
    applySettingsOverrides: _applySettingsOverrides,
    invalidateSettingsCache: _invalidateSettingsCache,
    invalidateAllCaches: _invalidateAllCaches,
    sha256Stream,
    diaryIntervalMs: S._diaryIntervalMs,
  });
}

// Providers snapshot (id/name/model) shared by the config 'full' payload and the
// get-providers handler — kept in one place so provider metadata is defined once.
const _providersSnapshot = () => Object.entries(C.PROVIDERS).map(([k, v]) => ({ id: k, name: v.name, model: v.model }));

const _monitoringHandlers = require('./handlers/monitoring')({ start, stop, tick, startSummCycle, _settingsFull, _providersSnapshot, _requireNativeConfirm, _onlineSecondsNow, _failCountsNow, run: {
    get running() { return running; },
    get tickBusy() { return _tickBusy; },
    get timer() { return timer; },
    get startTimeout() { return startTimeout; },
    get summTimer() { return summTimer; },
    get diaryTimer() { return diaryTimer; },
    get logs() { return logs; },
    get win() { return win; },
  } });

// ── Internal: apply API key config (after secure decryption, no IPC exposure) ──
async function _applyKeyConfig(data) {
  if (!data?.key) return { ok: false, reason: 'empty' };
  const prevProvider = C.activeProvider;
  // [fix] Snapshot prior runtime state (provider + key + custom endpoint) BEFORE setProvider below
  // switches it, so a failed custom-endpoint save can revert: otherwise the session keeps
  // activeProvider='custom' pointing at a rejected endpoint and every 20s analysis fails until restart.
  const prevEncryptedApiKey = settings.encryptedApiKey;
  const prevCustomEndpoint = C.CUSTOM_ENDPOINT;
  const prevCustomModel = C.CUSTOM_MODEL;
  let prevKey = '';
  const prevKeyBuf = C.getGLM_Api_Key();
  if (prevKeyBuf) {
    prevKey = prevKeyBuf.toString('utf-8');
    prevKeyBuf.fill(0);
  }
  const key = data.key;
  let encryptedKey = null;
  // Encrypt API key first, before storing in C module or settings, to minimize plaintext window in V8 heap
  if (safeStorage.isEncryptionAvailable()) {
    try {
      encryptedKey = safeStorage.encryptString(key).toString('base64');
    } catch (e) { console.warn('[settings] safeStorage encryption failed:', _safeErrMsg(e)); return { ok: false, reason: '加密失败:无法安全存储 Key' }; }
  } else {
    // [SECURITY] Fail closed: when safeStorage (DPAPI/Keychain) is unavailable we REFUSE to
    // persist the API key. The old PBKDF2 fallback seeded a 32-byte passphrase to
    // userData/.pbkdf2_seed (0600) that sits beside the ciphertext in settings.json — pure
    // obfuscation, not at-rest encryption, and anyone with userData read access recovers the key.
    // Surface a clear, user-visible 'secure storage unavailable' error instead of silently storing.
    console.warn('[SECURITY] safeStorage unavailable — refusing to persist API key (secure storage unavailable)');
    return { ok: false, reason: 'secure_storage_unavailable' };
  }
  // Store encrypted key in settings, delete plaintext legacy field
  settings.encryptedApiKey = encryptedKey;
  delete settings.glmApiKey;
  // Now set provider with the plaintext key (inevitable in-memory, but encrypted copy is on disk)
  C.setProvider(data.provider || 'glm', key);
  data.key = null; // Clear string ref to minimize V8 heap lifetime
  const _targetProvider = data.provider || 'glm';
  if (_targetProvider === 'custom') {
    // [SSRF] Validate BEFORE persisting (mirrors set-custom-endpoint): a custom endpoint that
    // fails the private-IP/metadata/DNS check must NOT be written to settings — it would be
    // reloaded on next startup via loadSettings() with skipSSRF=true, defeating the SSRF gate.
    const valid = await C.setCustomConfig(data.customEndpoint, data.customModel);
    if (!valid) {
      // 空 endpoint = 清空语义（仅自定义 model），允许继续；非空但校验失败则拒绝持久化
      if (data.customEndpoint) {
        // [fix] Revert runtime state: C.setProvider('custom', key) already ran above, so without this
        // revert activeProvider would stay 'custom' against the rejected endpoint while monitoring
        // keeps analyzing every 20s. settings.provider is NOT updated on this path, so restore the
        // runtime provider/key (and in-memory encryptedApiKey) to match persisted config.
        settings.encryptedApiKey = prevEncryptedApiKey;
        C.setProvider(prevProvider, prevKey);
        // setCustomConfig failure also cleared the runtime custom endpoint; restore it when the
        // previous provider was itself custom so the session isn't left with a valid id but no endpoint.
        if (prevProvider === 'custom') C.setCustomConfigRaw(prevCustomEndpoint, prevCustomModel);
        prevKey = ''; // Clear string ref to minimize V8 heap lifetime
        return { ok: false, reason: 'invalid_endpoint' };
      }
    }
    settings.provider = 'custom';
    settings.customEndpoint = data.customEndpoint || '';
    settings.customModel = data.customModel || '';
    // BYO-LLM（P3）：legacy 保存 key 到 custom 端点时，逻辑活动 id 归内置 glm（由面板显式接管）
    _syncLlmActiveFromProvider('custom');
  } else if (_targetProvider) {
    settings.provider = _targetProvider;
    _syncLlmActiveFromProvider(_targetProvider);
    // Clear stale custom config when switching from custom to standard provider
    delete settings.customEndpoint;
    delete settings.customModel;
    await C.setCustomConfig('', '');
    // [22] Prevent race: don't write empty model to disk before set-model gets called
    if (_targetProvider !== prevProvider && !data.model) {
      C.setModel('');
      settings.model = '';
    } else if (data.model) {
      C.setModel(data.model);
      settings.model = data.model;
    }
  }
  _invalidateSettingsCache(); await saveSettings();
  if (!summTimer && !startTimeout) startSummCycle();
  prevKey = ''; // Clear string ref to minimize V8 heap lifetime
  return { ok: true };
}

// [auth] Native main-process confirmation gate for destructive / traffic-redirect operations.
// Mirrors the toggle-allow-local-dev pattern: uses win state only (NOT renderer-passed flags),
// so a compromised renderer cannot self-confirm or bypass the dialog.
async function _requireNativeConfirm(title, message, detail) {
  if (!win || win.isDestroyed()) return false;
  const confirmResult = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['取消', '确认执行'],
    defaultId: 0, cancelId: 0,
    title: title || '安全确认',
    message,
    detail
  });
  return confirmResult.response === 1;
}
// [security] 解密渲染层经 RSA-OAEP 临时密钥交换传来的密钥（BYO-LLM 供应商 save/test 复用）。
// 与 set-key-encrypted / test-api 同一套 ephemeral exchange：一次性消费、60s 自动失效，
// 明文 key 仅驻留本调用栈，返回后由调用方立即清空引用。
// 成功返回明文字符串；失败返回 null。
function _decryptExchangeKey(exchange) {
  if (!exchange || !exchange.exchangeId || !exchange.encryptedKey) return null;
  const _ephemeralEntry = _ephemeralKeyStore.get(exchange.exchangeId);
  if (!_ephemeralEntry) return null;
  clearTimeout(_ephemeralEntry.timerId);
  _ephemeralKeyStore.delete(exchange.exchangeId);
  try {
    const privateKey = crypto.createPrivateKey({ key: _ephemeralEntry.key, format: 'der', type: 'pkcs8' });
    return crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(exchange.encryptedKey, 'base64')).toString('utf-8');
  } catch (e) {
    console.warn('[llm-provider] exchange decrypt failed:', _safeErrMsg(e));
    return null;
  }
}
// 计算各供应商是否已配置密钥（内置走 C.hasApiKey/encryptedApiKey；用户走 settings.llmProviderKeys）
function _providerKeyPresence() {
  const map = {};
  map['glm'] = C.hasApiKey || !!(settings.encryptedApiKey);
  map['qwen'] = C.hasApiKey || !!(settings.encryptedApiKey);
  const keys = settings.llmProviderKeys;
  if (keys && typeof keys === 'object') {
    for (const id in keys) {
      if (keys.hasOwnProperty(id) && keys[id]) map[id] = true;
    }
  }
  return map;
}
// [config-restore] 启动路径（loadSettings 先于 createWin 执行，win 尚为 null）窗口未就绪时，
// 把本地端点重新确认延后到窗口创建后补弹，避免 _requireNativeConfirm 因无窗口静默返回 false
// 而被当作「取消」，导致重启后持久化的私网端点永远无法自动恢复可用。
// 恢复 BYO-LLM 供应商列表 + 逻辑活动供应商 + 运行时激活（loadSettings 与导入路径共用）
async function _restoreLlmProvidersFromSettings() {
  try {
    if (Array.isArray(settings.llmProviders)) C.setUserProviders(settings.llmProviders);
    if (typeof settings.llmActiveProviderId === 'string') C.setActiveProviderId(settings.llmActiveProviderId);
    const r = await PROV.restoreActive(settings, _decryptPersistedSecret);
    if (!r.ok && r.reason === 'no_key') {
      console.warn('[llm-provider] 活动供应商无密钥，回退内置 GLM（备份恢复后需重输 Key）');
      settings.llmActiveProviderId = 'glm';
    }
    // [config-restore] 重启后会话级 _allowLocalDevSessionConfirmed 重置为 false，持久化的本地/私网
    // 端点会在请求期被 config.js _validateEndpointRuntime 的 SSRF 守卫（'SSRF guard: endpoint blocked
    // (private-ip)'）拦下。此处镜像 llm-provider-activate 的会话内重新确认：已保存的本地端点重启后弹
    // 一次原生确认，接受则刷新会话级确认，使该端点立即可用。
    if (settings.allowLocalDev && settings.allowLocalDevConfirmed && !C.ALLOW_LOCAL_DEV_SESSION_VALID) {
      try {
        const users = C.getUserProviders();
        const activeId = C.getActiveProviderId();
        for (let i = 0; i < users.length; i++) {
          if (users[i].id !== activeId || !users[i].endpoint) continue;
          let hostname = '';
          try { hostname = new URL(users[i].endpoint).hostname.toLowerCase(); }
          catch (e) { break; }
          if (await _isPrivateHostname(hostname)) {
            if (!win || win.isDestroyed()) {
              // 启动路径 win 尚未就绪（loadSettings 先于 createWin 执行）：延后到窗口创建后补弹，
              // 避免 _requireNativeConfirm 返回 false 被误判为「取消」，使重启后本地端点始终不可用。
              S._pendingLocalDevReconfirm = true;
              break;
            }
            const confirmed = await _requireNativeConfirm(
              '安全确认',
              '该供应商的端点是本地/私网地址，需在本会话内确认以继续连接',
              '你已保存该本地端点并开启「允许本地开发端点」。应用重启后会话级确认被重置，需重新确认一次 SSRF 风险；确认后该端点可立即使用。'
            );
            if (!confirmed) {
              console.warn('[llm-provider] 未确认本地端点连接，请求期 SSRF 守卫将继续拦截该端点');
              return { ok: false, reason: 'user_cancelled', message: '已取消激活：未确认本地端点连接' };
            }
            C.setAllowLocalDevSessionConfirmed(true); // 会话范围重新确认：防止重启后持久化绕过
          }
          break;
        }
      } catch (e) {
        // 确认流程异常不应阻断恢复：记录并继续（保持既有行为，避免引入新的失败面）
        console.warn('[llm-provider-restore] local-dev confirm skipped:', _safeErrMsg(e));
      }
    }
    return r;
  } catch (e) { console.warn('[llm-provider] restore failed:', _safeErrMsg(e)); return { ok: false, reason: 'error' }; }
}

const _configHandlers = require('./handlers/config')({ settings, _ephemeralKeyStore, _LogRingBuffer, _settingsFull, _requireNativeConfirm, _applyKeyConfig, _invalidateSettingsCache, _syncLlmActiveFromProvider, _diaryTick, startSummCycle, _numSetting, _sanitizeExportPrefix, _providersSnapshot, get saveSettings() { return saveSettings; }, run: {
    get logs() { return logs; }, set logs(v) { logs = v; },
    get diaryTimer() { return diaryTimer; }, set diaryTimer(v) { diaryTimer = v; },
    get summTimer() { return summTimer; },
    get startTimeout() { return startTimeout; },
    get win() { return win; },
  } });
// [9] Configurable export filename prefix (default locale-neutral but configurable per preference)
// Sanitize: strip path-injection chars `<>:"/\|?*` + control chars, reject '.'/'..', clamp to basename.
function _sanitizeExportPrefix(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.trim();
  p = p.replace(/[<>:"/\\|?*\x00-\x1f]/g, '');
  if (!p || p === '.' || p === '..') return null;
  p = path.basename(p).trim();
  if (!p || p === '.' || p === '..') return null;
  return p;
}
function _exportPrefix() { return _sanitizeExportPrefix(settings.exportFilenamePrefix) || '生命进度'; }

// 轮2重构：_diaryHandlers 已拆到 handlers/（diary.js）
const _diaryHandlers = require('./handlers/diary');
// Dashboard data cache: get-dashboard-full is re-invoked by the renderer every 30s
// (DASHBOARD_REFRESH_INTERVAL_MS); on month view getDashboardData parses+dedups+sorts 30 summary
// JSONs per call with no TTL of its own. A short TTL (~12s, below the 30s refresh) keeps data
// fresh while collapsing the parse work to at most once per refresh window. _markStorageStatsStale()
// (import/delete/verify/cleanup/set-data-dir) also clears it, mirroring S._heatmapCache/S._storageStatsCache.
// (_dashCache / DASH_CACHE_TTL / DASH_CACHE_MAX are declared at module top with the dir-cache state.)
// Bounded LRU write for _dashCache: cap prevents unbounded growth across many dates/periods.
function _dashCacheSet(ck, entry) { _dashCache.delete(ck); _dashCache.set(ck, entry); if (_dashCache.size > DASH_CACHE_MAX) { const eldest = _dashCache.keys().next().value; if (eldest !== undefined) _dashCache.delete(eldest); } }
// Shared cache-check + load for the dashboard handlers: both get-dashboard and
// get-dashboard-full hit the same _dashCache TTL window, so this one helper carries
// the duplicated cache-invalidation boilerplate.
async function _loadDashboardCache(dk, period) {
  const now = Date.now();
  const ck = `${dk}|${period}`;
  const cached = _dashCache.get(ck);
  let dashData = cached && (now - cached.ts) < DASH_CACHE_TTL ? cached.data : null;
  if (dashData) _lruPromote(_dashCache, ck); // refresh LRU recency on valid hit
  if (!dashData) {
    dashData = await E.getDashboardData(dk, period);
    _dashCacheSet(ck, { ts: now, data: dashData });
  }
  return dashData;
}
const _dashboardHandlers = require('./handlers/dashboard')({ win, _loadDashboardCache, HEATMAP_CACHE_TTL, _dashCache, _computeStorageStats, _drawPdfPageFooter, _recordExportHistory, _exportPrefix });
// 轮2重构：_qaHandlers 已拆到 handlers/（qa.js）
const _qaHandlers = require('./handlers/qa');
// Reject NaN / numbers below `min` uniformly for all numeric IPC setters.
// Default min=1 rejects 0 — 0ms intervals/timers are never valid and would create
// setInterval(fn,0) hot-loops or 0ms aborts that kill every call. Pass { min: 0 }
// explicitly only where 0 is a meaningful value (maxW/maxLogs: 0 = reset to default).
function _numSetting(data, { min = 1, max } = {}) {
  const val = Number(data?.value);
  return (Number.isNaN(val) || val < min || (max !== undefined && val > max)) ? { ok: false, reason: 'invalid_value' } : val;
}

// Shared persistence for appearance images: validates magic bytes, ensures the
// userData/appearance dir exists, copies the source in, persists settings, and
// returns { ok, path, reason }. select-image and set-appearance-image delegate
// here after doing their own pre-checks.
async function _persistAppearanceImage(srcP, type) {
  try {
    const sig = _readImageMagic(srcP);
    if (!Object.keys(IMAGE_MAGIC).some(k => sig.startsWith(k))) return { ok: false, reason: 'invalid_image' };
  } catch (e) { console.warn('[appearance] image read failed:', _safeErrMsg(e)); return { ok: false, reason: 'read_failed' }; }
  const aDir = path.join(app.getPath('userData'), 'appearance');
  if (!fs.existsSync(aDir)) fs.mkdirSync(aDir, { recursive: true });
  const ALLOWED_TYPES = ['bg', 'ai', 'user'];
  const t = ALLOWED_TYPES.includes(type) ? type : 'bg';
  const ext = path.extname(srcP);
  const destName = t === 'bg' ? 'custom_bg' + ext : t === 'ai' ? 'custom_ai' + ext : 'custom_user' + ext;
  const destP = path.join(aDir, destName);
  try { fs.copyFileSync(srcP, destP); } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  settings.appearance = settings.appearance || {};
  const key = t === 'bg' ? 'bg' : t === 'ai' ? 'aiAvatar' : 'userAvatar';
  settings.appearance[key] = destP;
  await saveSettings();
  return { ok: true, path: destP, fileUrl: pathToFileURL(destP).href };
}

const _appearanceHandlers = require('./handlers/appearance')({ win, settings, saveSettings, _persistAppearanceImage });
// Single source of truth for appearance/visual defaults (read by loadSettings,
// _settingsFull, and get-visual-settings — change in one place only).
const _VISUAL_DEFAULTS = { fontSize: 14, bgOpacity: 0.35, bgColor: '#080a12' };
const _visualHandlers = require('./handlers/visual')({ settings, saveSettings, _invalidateSettingsCache, _VISUAL_DEFAULTS });
// TTL must be well above the dashboard refresh interval (DASHBOARD_REFRESH_INTERVAL_MS=30s in
// renderer.js); otherwise every 30s refresh re-hits the expiry edge and re-walks the whole PNG
// tree (hundreds of thousands of stat() calls as screenshots accumulate at 1/20s). 5min keeps
// that heavy walk to at most once per 5min while open. Correctness is preserved because every
// data-mutation path (import/delete/verify/cleanup) invalidates the cache via _markStorageStatsStale().
const STORAGE_STATS_CACHE_TTL = 300000;
async function _computeStorageStats() {
  const now = Date.now();
  if (S._storageStatsCache && (now - S._storageStatsCacheTs) < STORAGE_STATS_CACHE_TTL) return S._storageStatsCache;
  // Delegate the tree walk to the service layer (single source of truth for
  // the storage-stats view) instead of re-implementing it here in main.js.
  const result = await E.computeStorageStats();
  S._storageStatsCache = result;
  S._storageStatsCacheTs = now;
  return result;
}

// (S._heatmapCache / S._heatmapCacheTs / HEATMAP_CACHE_TTL are declared at module top.)

// [security] Sanctioned-path predicate for renderer-supplied paths in path-bearing import
// handlers (preview-import-dir / import-date-data-from-dir / restore-from-snapshot / restore-preview).
// A path is honored ONLY when it derives from the app's own state: a backup session under
// settings.backupDir (the exact set get-restore-points enumerates), or a main-process-created
// temp extraction/snapshot dir under os.tmpdir(). Arbitrary renderer-supplied paths — which a
// compromised renderer could use to read summaries/diaries from, or import data from, any
// directory — are rejected; the native picker is the only other source of accepted paths.
function _isSanctionedImportPath(p) {
  if (!p || typeof p !== 'string') return false;
  const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const resolved = norm(p);
  // 1) App-owned backup sessions (get-restore-points only enumerates under settings.backupDir)
  const backupDir = settings.backupDir;
  if (backupDir) {
    const base = norm(backupDir);
    if (resolved === base || resolved.startsWith(base + path.sep)) return true;
  }
  // 2) Main-process-created temp dirs (zip extraction / pre-restore snapshot / pre-rollback)
  const tmpRoot = norm(os.tmpdir());
  if (resolved.startsWith(tmpRoot + path.sep) && /^ssa-(import|preview|restore|pre-restore-snapshot|pre-rollback)-/.test(path.basename(p))) {
    return true;
  }
  return false;
}

// [security] Sanctioned ZIP-path predicate for renderer-supplied filePath in the ZIP import
// handlers (preview-import-zip / import-date-data-from-zip). Accepts the same app-owned bases
// as _isSanctionedImportPath (backupDir / main-process temp dirs) plus the app's own export
// archives (userData and the desktop SSA_压缩归档 archive folder). An arbitrary renderer-supplied
// ZIP path — which a compromised renderer could use to read summaries/diaries from, or import
// data from, any ZIP on disk — is rejected.
function _isSanctionedZipPath(p) {
  if (!p || typeof p !== 'string') return false;
  if (_isSanctionedImportPath(p)) return true;
  const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const resolved = norm(p);
  const bases = [app.getPath('userData'), path.join(app.getPath('desktop'), 'SSA_压缩归档')];
  for (const b of bases) {
    const base = norm(b);
    if (resolved === base || resolved.startsWith(base + path.sep)) return true;
  }
  return false;
}

// [security] Defense-in-depth sanctioned-source predicate for handlers that previously relied solely
// on a native confirm dialog (migrate-data-dir / restore-encrypted-backup). A source path is honored
// only when it derives from the app's own state — the configured data base dir (dataRoot, or the
// default BASE, of which C.ROOT is a child), userData, backupDir, or a main-process temp dir — so a
// native-dialog bypass or a future renderer memory-corruption bug cannot point these copy/import flows
// at arbitrary filesystem locations.
function _isSanctionedSourcePath(p) {
  if (!p || typeof p !== 'string') return false;
  if (_isSanctionedImportPath(p)) return true;
  const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const resolved = norm(p);
  const bases = [path.dirname(C.ROOT), app.getPath('userData')];
  if (settings.backupDir) bases.push(settings.backupDir);
  for (const b of bases) {
    const base = norm(b);
    if (resolved === base || resolved.startsWith(base + path.sep)) return true;
  }
  return false;
}
const _dataMgmtHandlers = require('./handlers/data-mgmt')({ loadAllSummaries, getCachedDataDates, getCachedDateDirs, collectDateDirs, _recordExportHistory, _compressToZip, _removeRecordsForFiles, _drawPdfPageFooter, _encryptZipInPlace, _zipAndEncryptDir, _invalidateDirCache, _invalidateDirCacheFor, _markStorageStatsStale, _invalidateAllCaches, _computeStorageStats, _sanitizedSettingsPayload, _fetchAllDateRecords, _organizeDayCore, _importDataFromDir, _scanImportDir, _extractZip, _isSanctionedImportPath, _isSanctionedSourcePath, _isSanctionedZipPath, _isPrivateHostname, _requireNativeConfirm, _invalidateSettingsCache, _redactHistoryForRenderer, _exportPrefix, _dateCache, _exportControllers, settings, INTEGRITY_ISSUES_MAX, BACKUP_MIN_BYTES, BACKUP_SIZE_BUFFER_FACTOR, CLOUD_UPLOAD_TIMEOUT, EXPORT_STEP_TYPES, HTTP_PORT, HTTPS_PORT, MAX_EXPORT_HISTORY, MAX_UPLOAD_RETRIES, PDF_GRID_COLS, PDF_GRID_GUTTER, PDF_THUMB_ASPECT, PDF_THUMB_LIMIT, SEARCH_MAX_DAYS, SEARCH_MAX_FILES, STORAGE_STATS_CACHE_TTL, UPLOAD_RETRY_DELAYS_MS, get saveSettings() { return saveSettings; }, run: { get win() { return win; } } });
// Build a sanitized settings payload for backup/export snapshots (drop secrets, keep the rest).
// Returns null when settings.json is missing so callers can skip writing it.
function _sanitizedSettingsPayload() {
  const settingsSrc = path.join(app.getPath('userData'), 'settings.json');
  if (!fs.existsSync(settingsSrc)) return null;
  const rawSettings = JSON.parse(fs.readFileSync(settingsSrc, 'utf-8'));
  const sanitized = Object.assign({}, rawSettings);
  delete sanitized.glmApiKey;
  delete sanitized.encryptedApiKey;
  // BYO-LLM 供应商密钥（P3）：与 encryptedApiKey 同理，加密密钥也不进备份（restore 后需重输）。
  // llmProviders 元数据保留（供应商列表/端点/模型可随备份往返），密钥永不出站。
  delete sanitized.llmProviderKeys;
  delete sanitized.backupEncrypt;
  delete sanitized._backupEncPayload;
  delete sanitized._pbkdf2Pass;
  // Gated keys are NOT exported, mirroring _importDataFromDir's strip list (see the import
  // comment): dataRoot redirects where the app reads/writes data, backupDir is the sanctioned
  // base trusted by restore-preview / browse-backup-dir / get-restore-points /
  // restore-backup-files, and allowLocalDev must not be re-enabled from a backup. These paths
  // only change through the gated set-data-dir / select-backup-dir / toggle-allow-local-dev
  // flows, so embedding them in a backup leaks the absolute data-root path and a backup
  // round-trip would silently drop the user's allowLocalDev choice.
  delete sanitized.dataRoot;
  delete sanitized.backupDir;
  delete sanitized.allowLocalDev;
  delete sanitized.allowLocalDevConfirmed;
  return sanitized;
}
// Fetch ALL of a day's records by walking the hour-page cursor returned by
// get-date-records ({hasMore,nextHour}). Internal exporters (xlsx/csv/json) call
// this because they need the complete day, which get-date-records no longer
// returns in one payload. `_dataMgmtHandlers` is referenced at call time only.
async function _fetchAllDateRecords(dayKey) {
  const allRecords = [];
  let hour = null;
  for (let guard = 0; guard < MAX_PAGE_GUARD; guard++) {
    const params = { dayKey };
    if (hour) params.hour = hour;
    let r;
    try { r = await _dataMgmtHandlers['get-date-records'](params); } catch (e) { console.warn('[fetchAllDateRecords]', _safeErrMsg(e)); break; }
    if (r && Array.isArray(r.records) && r.records.length) allRecords.push.apply(allRecords, r.records);
    if (!r || !r.hasMore || !r.nextHour) break;
    hour = r.nextHour;
  }
  return allRecords;
}
// 重状态操作（clear-all-data/quit）：提取为 main.js 顶层函数，留在本作用域操作状态与定时器，
// misc handler 经 ctx 调用（_clearAllData/_quitApp）——避免拆分 handler 时破坏"重置 25+ 状态"
// 的原子语义（直接拆出 handler 无法在模块作用域操作 main.js 顶层状态）。
async function _clearAllData() {

  // [auth] Native main-process confirmation: clear-all-data recursively deletes the data root
  // (screenshots/summaries/diaries), which is irreversible. Uses win state only, not renderer
  // flags, mirroring toggle-allow-local-dev.
  if (!(await _requireNativeConfirm('安全确认',
    '将永久删除所有截图、总结、日记、日志详情与手动补记数据，且不可恢复',
    '此操作会递归删除数据根目录下的 screenshots / summaries / diaries / log-details / manual-notes 全部目录。\n\n此确认由主进程记录，不可绕过。'))) {
    return { ok: false, reason: 'user_cancelled' };
  }
  try {
    const SAFE_BASE = path.resolve(C.ROOT, '..');
    const checkSafe = (dir) => { const r = path.resolve(dir); if (!r.startsWith(SAFE_BASE)) throw new Error('路径超出安全边界: ' + dir); };
    // [auth] Defense-in-depth: refuse to wipe an arbitrary redirected data root — only the app's
    // own default root or a user-Data-directory root is acceptable, so a compromised renderer
    // cannot set-data-dir to e.g. C:\Users\<user> and then mass-delete it via clear-all-data.
    const _defaultBase = __dirname.includes('app.asar') ? path.resolve(__dirname, '..', '..', '..') : path.resolve(__dirname, '..');
    const _defaultRoot = path.resolve(path.join(_defaultBase, 'data', 'screenshots'));
    const _userDataRoot = path.resolve(app.getPath('userData'));
    const _currentRoot = path.resolve(C.ROOT);
    if (_currentRoot !== _defaultRoot && !_currentRoot.startsWith(_userDataRoot + path.sep)) {
      return { ok: false, reason: '数据根目录不是应用默认目录，已拒绝清空' };
    }
    checkSafe(C.ROOT); checkSafe(C.SUMM_DIR); checkSafe(C.DIARY_DIR); checkSafe(C.LOG_DETAIL_DIR);
    // manual-notes（手动补记）由 services/manual 管理，与 log-details 同处 dataRoot，
    // 属本应用管理的数据，一并清空才符合『永久删除所有数据』的语义。
    const MANUAL_NOTES_DIR = path.resolve(path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes'));
    checkSafe(MANUAL_NOTES_DIR);
    const rimraf = (dir) => { try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); }  catch (e) { console.warn("[clear-all-data] failed to remove directory", _safeErrMsg(e)); } };
    rimraf(C.ROOT); rimraf(C.SUMM_DIR); rimraf(C.DIARY_DIR); rimraf(C.LOG_DETAIL_DIR); rimraf(MANUAL_NOTES_DIR);
    // All data dirs wiped → invalidate dir cache and storage-stats cache so UI reflects empty state
    _invalidateAllCaches(false);
    // Calendar/date cache holds dates built from the wiped root dirs; reset the root-mtime
    // fast path too (mirrors set-data-dir / save-summary) or the calendar keeps stale dates
    // for up to CACHE_TTL after clear.
    _dateCache.data = null; _dateCache.ts = 0; S._dateCacheRootMtime = 0; S._dateCacheInFlight = null;
    // [fix] Preserve settings: clear-all-data wipes the data dirs (screenshots/summaries/diaries)
    // via rimraf above — it must NOT wipe configuration. The previous `settings = {}` +
    // `_deletePbkdf2Seed()` destroyed the encrypted API key, PBKDF2 seed, backup dir/cloud
    // endpoint, custom endpoint, appearance, active hours and trusted fingerprints, and left the
    // in-memory provider holding a key whose persisted copy was gone — monitoring then silently
    // failed with no_api_key after restart. Non-data state stays; the PBKDF2 seed is kept (key
    // removal requires separate explicit confirmation). export/backup history may also stay: they
    // are records of the already-deleted files, not the data itself.
    _invalidateSettingsCache(); await saveSettings();
    // Reset all in-memory state so UI reflects empty state without requiring restart
    logs.clear(); summaries = []; S._summContentToken++; S._logsContentToken++; count = 0; S._lastSummBlock = ''; isSummarizing = false;
    queueLen = 0; queueDone = 0; S._lastSummKey = ''; S._lastCapDateKey = ''; lastAct = '等待首次分析...'; lastImg = ''; nextAt = 0;
    _diaryBusy = false; _diaryTickGen = 0; _lastDiaryRun = 0; _summBusy = false; _tickBusy = false;
    // [fix] 日志详情页状态同步清空：log-details/ 已随全清被 rimraf，遗留的自动整理节流/进行中
    // 任务会让 UI 或下次整理对已删除目录继续写回，重置二者以贴合『全清』语义。
    S._autoOrganizeInflight = {}; S._autoOrganizeLastAt = 0;
    // [fix] Stop monitoring: the wipe is irreversible, so disarm the capture timer AND all
    // background cycles (10-min summarization summTimer, 60-min diary diaryTimer, and the
    // delayed startTimeout), and clear the running flag — otherwise a still-armed timer fires
    // on the next tick and immediately recreates screenshot dirs/records, and the summ/diary
    // intervals keep firing summarizeBlock / loadAllSummaries / _scheduleAutoOrganize on the
    // emptied data root forever, contradicting the '永久删除且不可恢复' confirmation.
    // Timers are set to null and re-armed only via a later startSummCycle if the user restarts.
    running = false;
    _accrueOnlineSeconds();
    if (timer) { clearTimeout(timer); timer = null; }
    if (summTimer) { clearInterval(summTimer); summTimer = null; }
    if (diaryTimer) { clearInterval(diaryTimer); diaryTimer = null; }
    if (startTimeout) { clearTimeout(startTimeout); startTimeout = null; }
    // [fix] Also disarm the scheduled backup/export/retention-cleanup timers so they can't keep
    // firing against the just-wiped data root (scheduled export would write empty report files to
    // the desktop; cleanup/backup would run on empty dirs), contradicting the '永久删除' confirmation.
    if (backupTimer) { clearTimeout(backupTimer); backupTimer = null; }
    if (exportTimer) { clearTimeout(exportTimer); exportTimer = null; }
    if (cleanupTimer) { clearTimeout(cleanupTimer); cleanupTimer = null; }
    // Reset event-mode probe state so a static screen right after the wipe doesn't resurrect
    // capture bookkeeping from a stale pre-wipe hash.
    S._lastProbeHash = ''; S._consecutiveUnchanged = 0;
    notifySumm();
    return { ok: true };
  } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }

}
function _quitApp() { isQuitting = true; app.quit(); }

const _miscHandlers = require('./handlers/misc')({ _dataMgmtHandlers, _scheduleExport, _isSanctionedImportPath, _requireNativeConfirm, _importDataFromDir, _invalidateAllCaches, _invalidateSettingsCache, settings, _clearAllData, _quitApp, get saveSettings() { return saveSettings; } });

// 合并所有 handler groups
const _cloudBackupHandlers = require('./handlers/cloud-backup')({ settings, _redactCloudEndpoint, _isPrivateHostname, _requireNativeConfirm, _encryptBackupEndpoint, _invalidateSettingsCache, saveSettings });
const _backupHandlers = require('./handlers/backup')({ settings, _isSanctionedImportPath, _scanImportDir, _isSanctionedZipPath, _extractZip, _msUntilTime, _redactHistoryForRenderer, _redactCloudEndpoint, _scheduleBackup, _computeStorageStats, _makeContainmentCheck, _importDataFromDir, INTEGRITY_ISSUES_MAX, _invalidateSettingsCache, _requireNativeConfirm, get saveSettings() { return saveSettings; }, run: {
    get win() { return win; },
  } });
const _encryptionHandlers = require('./handlers/encryption')({ settings, _invalidateSettingsCache, _requireNativeConfirm, _extractZip, _loadBackupEncryptionKey, _aesCbcDecrypt, _makeContainmentCheck, _importDataFromDir, _isSanctionedSourcePath, get saveSettings() { return saveSettings; }, run: {
    get win() { return win; },
  } });

const _cleanupHandlers = require('./handlers/cleanup')({ settings, saveSettings, _invalidateSettingsCache, _invalidateDirCache, getCachedDataDates, getCachedDateDirs, _extractZip, _compressToZip, _removeRecordsForFiles, _invalidateAllCaches, _dateCache, loadAllSummaries });

// ── Certificate fingerprint trust IPC (custom endpoint approval) ──
// Wires config.js's pending/trust store to the renderer so a user can approve or
// reject a changed/self-signed certificate fingerprint for a custom endpoint.
const _certHandlers = require('./handlers/cert')({ settings, _persistConfigFingerprints, _updateCertPendingBadge, _requireNativeConfirm, get saveSettings() { return saveSettings; } });

// ── 日志详情页：每日详细日志组织 / 读取 / 备注保存 ──
// 数据模型：日志详情/<dayKey>.json（dayKey=YYYY-MM-DD），
// 目录 = C.LOG_DETAIL_DIR（dataRoot/log-details，与 diaries 同级，随 dataRoot 切换一并失效）。
// 核心思路：每天所有 10 分钟小结 → 确定性 30 分钟归桶成 bullet → 聚类成 section →
// overview 统计 → 原子写入。手动备注（天级/section/bullet 级 userNotes）在重新组织时
// 按 id 或 start+project 合并保留，绝不覆盖丢失。
const _BLOCK_MINUTES_MS = (C.BLOCK_MINUTES || 10) * 60000;

function LOG_DETAILS_DIR() { return C.LOG_DETAIL_DIR; }

// 解析块 key（yyyy-MM-dd_HH-mm）为 epoch 毫秒；非法返回 NaN。
// 委托 services/date-utils-shared.blockToMs —— 单一解析源头（正则与 HH:mm→ms 计算不再在本文件重复）。
function _blockMs(bk) {
  return require('./services').dateUtilsShared.blockToMs(bk);
}

// 确定性 30 分钟归桶【严禁错位】：mm<30 → [HH:00,HH:30) 桶；mm>=30 → [HH:30,HH+1:00) 桶。
// 只按块自身 HH-mm 决定桶，绝不按数组位置/猜测归类。
// 块 key 解析委托 date-utils-shared.parseBlockKey；归桶数学保留在本文件。
function _blockToBucket(bk) {
  const U = require('./services').dateUtilsShared;
  const p = U.parseBlockKey(bk);
  if (!p) return null;
  const h = Number(p.hh), mm = Number(p.mm);
  const startMinute = mm < 30 ? 0 : 30;
  let endHour = h, endMinute = startMinute + 30;
  if (endMinute >= 60) { endHour += 1; endMinute = 0; }
  return { key: p.date + '_' + E.zeroPad2(h) + '-' + E.zeroPad2(startMinute), startHour: h, startMinute, endHour, endMinute };
}

function _fmtHm(ms) {
  const d = new Date(ms);
  return E.zeroPad2(d.getHours()) + ':' + E.zeroPad2(d.getMinutes());
}

// 取数组中出现最多的值（多数派）；空/undefined 忽略
function _dominantValue(items, accessor) {
  const counts = new Map();
  let best = null, bestCount = 0;
  for (let i = 0; i < items.length; i++) {
    const v = accessor(items[i]);
    if (v === undefined || v === null || v === '') continue;
    const c = (counts.get(v) || 0) + 1;
    counts.set(v, c);
    if (c > bestCount) { bestCount = c; best = v; }
  }
  return best;
}

async function loadDayLog(dayKey) {
  // [dir-encrypt] 读取走 DIRENC 透明解密：enabled+unlocked 解密返回；enabled+locked 返回 null（只读）；
  // 未启用原样读；缺失/损坏一律回退 null，绝不 throw（容错铁律）。
  try {
    const r = await DIRENC.readJson(path.join(LOG_DETAILS_DIR(), dayKey + '.json'));
    const d = r.value;
    if (d && typeof d === 'object' && d.date) return d;
    return null;
  } catch (e) { return null; } // 缺失/损坏 → 无（get-day-log 返回 null）
}

// 收集一个 10 分钟块的完整 OCR 活动行（collectBlockRecords 失败则跳过，description 已兜底）
async function _collectBlockOcrLines(bk) {
  try {
    const data = await E.collectBlockRecords(bk);
    if (!data || !Array.isArray(data.records)) return [];
    const lines = [];
    for (const r of data.records) {
      if (r && typeof r.activity === 'string' && r.activity.trim()) lines.push(r.activity);
    }
    return lines;
  } catch (e) { console.error('[log-detail] collectBlockRecords failed for', bk, _safeErrMsg(e)); return []; }
}

// 30 分钟归桶 → 每桶一条 bullet
async function _buildBullets(summs) {
  const bucketMap = new Map();
  for (const s of summs) {
    if (!s || typeof s.block !== 'string') continue;
    const b = _blockToBucket(s.block);
    if (!b) continue;
    const bms = _blockMs(s.block);
    if (Number.isNaN(bms)) continue;
    let bucket = bucketMap.get(b.key);
    if (!bucket) { bucket = { key: b.key, blocks: [], startMs: bms, endMs: bms }; bucketMap.set(b.key, bucket); }
    bucket.blocks.push(s);
    if (bms < bucket.startMs) bucket.startMs = bms;
    if (bms > bucket.endMs) bucket.endMs = bms;
  }
  const buckets = Array.from(bucketMap.values()).sort((a, b2) => a.startMs - b2.startMs);
  const bullets = [];
  for (const bucket of buckets) {
    const project = _dominantValue(bucket.blocks, s => s.project) || '未知';
    const category = _dominantValue(bucket.blocks, s => s.category) || '未知';
    const description = bucket.blocks.map(s => (typeof s.description === 'string' ? s.description : '')).join('\n');
    const software = [];
    const swSeen = new Set();
    for (const s of bucket.blocks) {
      if (Array.isArray(s.software)) {
        for (const sw of s.software) {
          if (sw && typeof sw === 'string' && !swSeen.has(sw)) { swSeen.add(sw); software.push(sw); }
        }
      }
    }
    const screenshotCount = bucket.blocks.reduce((acc, s) => acc + (Number(s.recordCount) || 0), 0);
    const ocrText = [];
    for (const s of bucket.blocks) {
      const lines = await _collectBlockOcrLines(s.block);
      if (lines && lines.length) { for (const ln of lines) ocrText.push(ln); }
    }
    const endMs = bucket.endMs + _BLOCK_MINUTES_MS; // 实际覆盖区间：最晚块 + 10min
    bullets.push({
      startMs: bucket.startMs,
      endMs,
      start: _fmtHm(bucket.startMs),
      end: _fmtHm(endMs),
      project,
      category,
      description: description || '',
      ocrText,
      software,
      screenshotCount,
      totalMinutes: Math.max(1, Math.round((endMs - bucket.startMs) / 60000)),
      userNotes: ''
    });
  }
  return bullets;
}

// 聚类成 section：连续 bullet 间隔>45min（空闲）或 主导项目变化 或 分类变化 → 新段
// 算法已收敛到 services/sections.js buildSections（与 export.js _groupSections 共用单一真源）
function _buildSections(bullets) {
  return buildSections(bullets, {
    idleMinutes: SECTION_GAP_IDLE_MINUTES,
    gapMinutesFn: (prev, b) => (b.startMs - prev.endMs) / 60000
  });
}

async function _buildOverview(dayKey, bullets) {
  const screenshotCount = bullets.reduce((a, b) => a + b.screenshotCount, 0);
  const activeMinutes = bullets.reduce((a, b) => a + b.totalMinutes, 0);
  const projects = new Set();
  const categoryBreakdown = {};
  for (const b of bullets) {
    if (b.project) projects.add(b.project);
    if (b.category) categoryBreakdown[b.category] = (categoryBreakdown[b.category] || 0) + 1;
  }
  let autoSummary = '';
  try {
    const diary = await E.loadDiary(dayKey); // 来自日记 summary 字段
    if (diary && typeof diary.summary === 'string') autoSummary = diary.summary;
  } catch (e) { console.warn('[log-detail] loadDiary for overview failed:', _safeErrMsg(e)); }
  return { activeMinutes, screenshotCount, projectCount: projects.size, categoryBreakdown, autoSummary, userNotes: '' };
}

function _secMatchKey(s) { return (s && s.start ? s.start : '') + '|' + (s && s.dominantProject ? s.dominantProject : ''); }
function _bulletMatchKey(b) { return (b && b.start ? b.start : '') + '|' + (b && b.project ? b.project : ''); }

// 合并保留手动备注【禁止覆盖】：旧 overview/section/bullet userNotes 按 id 或 start+project 匹配
// 合并进新日志；找不到匹配的旧备注存到对应层级末尾，绝不丢。
function _mergeOldNotes(newLog, oldLog) {
  if (!oldLog || typeof oldLog !== 'object' || typeof newLog !== 'object') return;
  if (oldLog.overview && typeof oldLog.overview.userNotes === 'string' && oldLog.overview.userNotes) {
    if (!newLog.overview) newLog.overview = {};
    newLog.overview.userNotes = oldLog.overview.userNotes;
  }
  if (typeof oldLog.userNotes === 'string' && oldLog.userNotes) newLog.userNotes = oldLog.userNotes;
  const oldSections = Array.isArray(oldLog.sections) ? oldLog.sections : [];
  if (!oldSections.length || !Array.isArray(newLog.sections)) return;

  const oldSecById = new Map();
  const oldSecByKey = new Map();
  const oldBulletByKey = new Map();
  const oldSecToNewIdx = new Map();
  for (let i = 0; i < oldSections.length; i++) {
    const os = oldSections[i];
    if (!os || typeof os !== 'object') continue;
    if (typeof os.id === 'string' && os.id) oldSecById.set(os.id, i);
    const sk = _secMatchKey(os);
    if (sk) oldSecByKey.set(sk, i);
    if (Array.isArray(os.bullets)) {
      for (const ob of os.bullets) {
        if (!ob || typeof ob !== 'object') continue;
        if (typeof ob.userNotes !== 'string' || !ob.userNotes) continue;
        const bkey = _bulletMatchKey(ob);
        if (bkey) oldBulletByKey.set(bkey, { note: ob.userNotes, oldSecIdx: i });
      }
    }
  }

  const consumedBulletKeys = new Set();
  for (let i = 0; i < newLog.sections.length; i++) {
    const ns = newLog.sections[i];
    if (!ns || typeof ns !== 'object') continue;
    let oldIdx = -1;
    const sk = _secMatchKey(ns);
    if (sk && oldSecByKey.has(sk)) oldIdx = oldSecByKey.get(sk);
    else if (typeof ns.id === 'string' && ns.id && oldSecById.has(ns.id)) oldIdx = oldSecById.get(ns.id);
    if (oldIdx >= 0) {
      const os = oldSections[oldIdx];
      if (typeof os.userNotes === 'string' && os.userNotes) ns.userNotes = os.userNotes;
      oldSecToNewIdx.set(oldIdx, i);
    }
    if (Array.isArray(ns.bullets)) {
      for (const nb of ns.bullets) {
        const k = _bulletMatchKey(nb);
        if (k && oldBulletByKey.has(k)) { nb.userNotes = oldBulletByKey.get(k).note; consumedBulletKeys.add(k); }
      }
    }
  }

  const lastIdx = newLog.sections.length - 1;
  const appendNote = (secIdx, prefix, note) => {
    const target = newLog.sections[secIdx];
    if (!target) return;
    const cur = typeof target.userNotes === 'string' ? target.userNotes : '';
    target.userNotes = (cur ? cur + '\n' : '') + prefix + note;
  };
  // 未匹配的旧 bullet 备注 → 存到原所属段末尾（原段已消失则存到末尾段）
  for (const [k, entry] of oldBulletByKey) {
    if (consumedBulletKeys.has(k)) continue;
    const targetIdx = oldSecToNewIdx.has(entry.oldSecIdx) ? oldSecToNewIdx.get(entry.oldSecIdx) : lastIdx;
    appendNote(targetIdx, '[未匹配时段备注] ', entry.note);
  }
  // 未匹配的旧 section 备注 → 存到末尾段
  const consumedOldSecs = new Set(oldSecToNewIdx.keys());
  for (let i = 0; i < oldSections.length; i++) {
    if (consumedOldSecs.has(i)) continue;
    const os = oldSections[i];
    if (os && typeof os.userNotes === 'string' && os.userNotes) appendNote(lastIdx, '[未匹配段落备注] ', os.userNotes);
  }
}

// 组织一日详细日志核心（无锁版本，供被 withDayKeyLock 包裹的调用方在持锁时复用）
async function _organizeDayCore(dayKey) {
  const summs = await E.loadSummaries(dayKey);
  if (!Array.isArray(summs) || !summs.length) return null;
  const bullets = await _buildBullets(summs);
  if (!bullets.length) return null;
  const sections = _buildSections(bullets);
  const overview = await _buildOverview(dayKey, bullets);
  const now = Date.now();
  const log = {
    date: dayKey,
    version: 1,
    overview,
    sections,
    userNotes: '',
    generatedAt: now,
    updatedAt: now,
    blockCount: summs.length
  };
  const oldLog = await loadDayLog(dayKey);
  _mergeOldNotes(log, oldLog);
  // 自由标签：重组时按 id/start+project 合并保留旧日志的天/段/条三级 tags（不覆盖，绝不丢失）
  TAGS.mergeOldTags(log, oldLog);
  log.updatedAt = Date.now();
  const dir = LOG_DETAILS_DIR();
  // [dir-encrypt] 写盘走 DIRENC 原子写：enabled+unlocked 加密落盘；enabled+locked 拒绝写（只读）；
  // 未启用原样写。失败仅 console.error 不抛（容错铁律），保持与旧 _atomicWriteJson 的静默语义。
  // locked 时返回 null：否则会返回一份「无法落盘/编辑」的假日志（幽灵日志），渲染层误以为已保存。
  try {
    const wr = await DIRENC.atomicWriteJson(path.join(dir, dayKey + '.json'), log);
    // 所有写失败（locked 或磁盘满/权限/IO 的 {ok:false,error}）一律 return null——
    // 否则会返回一份从未落盘的假日志（幽灵日志），渲染层展示为已保存、重载后丢失。
    if (wr && wr.ok === false) {
      console.warn('[log-detail] organizeDay 写盘被拒绝:', wr.locked ? '目录已加密且未解锁（只读态）' : (wr.error || 'unknown'), dayKey);
      return null;
    }
  } catch (e) { console.error('[log-detail] organizeDay 写盘失败:', _safeErrMsg(e)); return null; }
  return log;
}

// 组织一日详细日志：10 分钟小结 → 30 分钟 bullet → section → overview，原子写入并返回新 log。
// 失败/无数据返回 null（错误仅 console.error，不抛给调用方）。
async function organizeDay(dayKey) {
  return E.withDayKeyLock(dayKey, async () => {
    try {
      return await _organizeDayCore(dayKey);
    } catch (e) {
      console.error('[log-detail] organizeDay failed for', dayKey, _safeErrMsg(e));
      return null;
    }
  });
}

// 自动整理触发（节流 ≥5 分钟；force 绕过节流用于启动/跨天）。失败只 console.error 不阻断主流程。
function _scheduleAutoOrganize(dayKey, force) {
  if (!C.autoOrganizeLog) return;
  if (!dayKey || !DATE_RE.test(dayKey)) return;
  const now = Date.now();
  if (!force && now - S._autoOrganizeLastAt < AUTO_ORGANIZE_THROTTLE_MS) return;
  if (S._autoOrganizeInflight[dayKey]) return;
  S._autoOrganizeLastAt = now;
  const p = organizeDay(dayKey).catch(e => console.error('[log-detail] auto organize failed:', _safeErrMsg(e)));
  S._autoOrganizeInflight[dayKey] = p;
  p.finally(function () { delete S._autoOrganizeInflight[dayKey]; });
}

// 保存手动备注：天级 / section 级 / bullet 级（读现有 log → 改对应 userNotes → 原子写回；不存在则先 organize）
async function _saveDayLogNote(dayKey, level, id, text) {
  return E.withDayKeyLock(dayKey, async () => {
    try {
      let log = await loadDayLog(dayKey);
      if (!log) {
        log = await _organizeDayCore(dayKey);
        if (!log) return { ok: false, reason: 'no_data' };
      }
      const note = typeof text === 'string' ? text : '';
      if (level === 'day') {
        log.userNotes = note;
        if (!log.overview) log.overview = {};
        log.overview.userNotes = note;
      } else if (level === 'section') {
        const secs = Array.isArray(log.sections) ? log.sections : [];
        let sec = null;
        for (let i = 0; i < secs.length; i++) {
          const s = secs[i];
          if (!s || typeof s !== 'object') continue;
          // 与 services/tags.js _secId 同口径：显式 id 优先，缺失回退 'sec-'+下标
          if (((typeof s.id === 'string' && s.id) ? s.id : 'sec-' + i) === id) { sec = s; break; }
        }
        if (!sec) return { ok: false, reason: 'not_found' };
        sec.userNotes = note;
      } else if (level === 'bullet') {
        let found = null;
        const secs = Array.isArray(log.sections) ? log.sections : [];
        for (let i = 0; i < secs.length && !found; i++) {
          const bullets = secs[i] && Array.isArray(secs[i].bullets) ? secs[i].bullets : [];
          for (const b of bullets) {
            if (!b) continue;
            const matchId = (b.id !== undefined && b.id !== null) ? String(b.id) : (b.start + '|' + b.project);
            if (id === matchId || id === b.start) { found = b; break; }
          }
        }
        if (!found) return { ok: false, reason: 'not_found' };
        found.userNotes = note;
      } else {
        return { ok: false, reason: 'invalid_level' };
      }
      log.updatedAt = Date.now();
      const dir = LOG_DETAILS_DIR();
      // [dir-encrypt] 写盘走 DIRENC 原子写：enabled+unlocked 加密落盘；enabled+locked 拒绝写（只读）。
      const wr = await DIRENC.atomicWriteJson(path.join(dir, dayKey + '.json'), log);
      if (wr && wr.ok === false && wr.locked) return { ok: false, reason: 'locked' };
      if (wr && wr.ok === false) return { ok: false, reason: 'save_failed', error: wr.error };
      return { ok: true, log };
    } catch (e) {
      console.error('[log-detail] save-day-log-note failed for', dayKey, _safeErrMsg(e));
      return { ok: false, reason: 'save_failed', error: _safeErrMsg(e) };
    }
  });
}

const _logDetailHandlers = require('./handlers/log-detail')({ E, loadDayLog, organizeDay, _saveDayLogNote, settings, saveSettings, _invalidateSettingsCache });

// ── 自由标签：日志详情三级标签保存（核心逻辑在 services/tags.js） ──
// 渲染层直接读取 get-day-log 返回 log 对象内嵌的 tags（log.tags / sec.tags / bullet.tags），
// 此处仅提供保存入口；写盘包在 E.withDayKeyLock 内与 organizeDay / save-day-log-note 互斥串行。
// 轮2重构：_tagsHandlers 已拆到 handlers/tags.js
const _tagsHandlers = require('./handlers/tags');

// ── 隐私扫描辅助：遍历对象树，仅统计 key 为 userNotes/description 的字符串字段，
// 经 CUSTOM.maskSensitive 打码后与原文不一致的「位置」数量（只读，绝不写盘）。
function _countSensitiveInFields(root) {
  let count = 0;
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node !== 'object') return;
    const keys = Object.keys(node);
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      const val = node[key];
      if (typeof val === 'string' && (key === 'userNotes' || key === 'description')) {
        if (CUSTOM.maskSensitive(val) !== val) count += 1;
      } else if (Array.isArray(val) || (val && typeof val === 'object')) {
        walk(val);
      }
    }
  };
  walk(root);
  return count;
}

// 最近 n 天（含今天）的 dayKey 列表，yyyy-MM-dd 降序。
function _lastNDayKeys(n) {
  const out = [];
  const cap = Math.max(1, Number(n) || 7);
  const now = new Date();
  for (let i = 0; i < cap; i++) {
    const d = new Date(now.getTime());
    d.setDate(d.getDate() - i);
    const dk = d.getFullYear() + '-' + E.zeroPad2(d.getMonth() + 1) + '-' + E.zeroPad2(d.getDate());
    if (DATE_RE.test(dk)) out.push(dk);
  }
  return out;
}

// ── Wave A 新模块接线：统计 / 搜索 / 导出 / 定制（LifeProcess 新增通道） ──
const _lifeProcessHandlers = require('./handlers/life-process')({ settings, _isSanctionedImportPath, loadDayLog, _lastNDayKeys, _countSensitiveInFields, _invalidateSettingsCache, get saveSettings() { return saveSettings; } });

// ── Theme handlers (亮/暗双主题) ──
// 逻辑收敛到 services/theme.js（normalizeTheme 单一真源）与 config.js setTheme；
// 本 handler 仅做参数归一化 + 持久化到现有 settings.json 机制（重启恢复）。
// 轮2重构：_themeHandlers 已拆到 handlers/（theme.js）
const _themeHandlers = require('./handlers/theme')({ saveSettings, _invalidateSettingsCache, settings });

// ── 隐私排除列表 (P2) handlers ──
// 逻辑收敛到 config.js（getExclusionList / setExclusionList，单一真源 + 审计），
// 本 handler 仅做入参校验 + 持久化到现有 settings.json 机制（重启恢复），不承载过滤逻辑
// （过滤由 services/privacy.js 在 GLM 调用/导出前执行，恒生效）。
// 轮2重构：_privacyListHandlers 已拆到 handlers/（privacy-list.js）
const _privacyListHandlers = require('./handlers/privacy-list')({ saveSettings, _invalidateSettingsCache, settings });

// ── 年度日历热力图 (P1) handlers ──
// 轮2重构：已拆到 handlers/year-heatmap.js（0 共享状态依赖，纯模块引用）
const _yearHeatmapHandlers = require('./handlers/year-heatmap');

// ── 目标达成曲线 (P1) handlers ──
// 近 N 天逐日序列聚合逻辑收敛到 services/goals.js computeProgressSeries（容错回退 +
// 半衰期宽容 tolerance），本 handler 仅做入参归一化 + IPC 分发，不承载任何聚合逻辑
// （防 main.js 单体膨胀）。series 字段结构由 goals.js 契约定义（见其文件头注释）。
// 轮2重构：_goalChartHandlers 已拆到 handlers/（goal-chart.js）
const _goalChartHandlers = require('./handlers/goal-chart');

// ── 外部导入 + 迁入迁出 (P1) handlers ──
// 解析/合并/截图复制逻辑收敛到 services/importer.js（格式探测 + 统一中间模型 +
// 字段模糊映射 + LLM 兜底 + merge-preserve），本 handler 仅做文件选择（原生对话框）、
// 入参校验 + IPC 分发，不承载任何解析逻辑（防 main.js 单体膨胀）。
// 通道：import-logs / import-screenshots / list-import-formats / imported-list / imported-dates。
// 安全：import-logs / import-screenshots 只接受原生对话框选择或主进程受信路径（_isSanctionedSourcePath），
// 渲染层传入的任意路径一律拒绝。
function _isSanctionedImportLogPath(p) {
  if (!p || typeof p !== 'string') return false;
  return _isSanctionedSourcePath(p);
}

// 截图导入后触发扫描+小结：对受影响日期逐块补齐小结（已存在的小结跳过）。
// 逻辑委托 engine（E.listBlockKeysForDate / E.loadSummaries / E.summarizeBlock），
// 单块失败只记日志不中断，绝不 throw。
async function _summarizeImportedDay(dayKey) {
  if (!DATE_RE.test(dayKey)) return;
  let bks = [];
  try { bks = await E.listBlockKeysForDate(dayKey); } catch (e) { console.warn('[import-screenshots] listBlockKeysForDate failed for', dayKey, _safeErrMsg(e)); return; }
  if (!Array.isArray(bks) || !bks.length) return;
  let summs = [];
  try { summs = await E.loadSummaries(dayKey); } catch (e) { summs = []; }
  const have = new Set(Array.isArray(summs) ? summs.map(s => s && s.block) : []);
  for (let i = 0; i < bks.length; i++) {
    const bk = bks[i];
    if (have.has(bk)) continue;
    try { await E.summarizeBlock(bk); } catch (e) { console.warn('[import-screenshots] summarizeBlock failed for', bk, _safeErrMsg(e)); }
  }
}

const _importerHandlers = require('./handlers/importer')({ win, _isSanctionedImportLogPath, _summarizeImportedDay, loadAllSummaries, _scheduleAutoOrganize });

// ── 自动更新 (P2) handlers ──
// 逻辑全部收敛到 services/updater.js（electron-updater 集成 + 事件推送 + 手动下载兜底），
// 本 handler 仅做参数归一化 + IPC 分发，不承载任何更新逻辑（防 main.js 单体膨胀）。
// 通道：get-update-info / check-for-update / download-update / apply-update / open-manual-update。
// 状态经 'update-status' 事件实时推送渲染层（见 app.whenReady 中 UPDATER.initUpdater）。
// 轮2重构：_updaterHandlers 已拆到 handlers/updater.js
const _updaterHandlers = require('./handlers/updater')({ quittingState: { get isQuitting() { return isQuitting; }, set isQuitting(v) { isQuitting = v; } } });

// ── 看板视图 (P2) handlers ──
// 逻辑全部收敛到 services/kanban.js（views.json 读写 + summaries/log-details 日条目聚合），
// 本 handler 仅做参数归一化 + IPC 分发，不承载任何看板逻辑（防 main.js 单体膨胀）。
// 通道：kanban-load-views / kanban-save-view / kanban-delete-view / kanban-set-override / kanban-get-data。
// 借鉴 SiYuan / AppFlowy / Focalboard 思路：看板 = 同一份数据的多视图纯前端投影（零存储迁移）。
// ── 看板视图 (P2) · 多维统计 (P2) · Pipes 插件 (P2) · 事件驱动采集 (P2) handlers ──
// 轮2重构：已拆到 handlers/（kanban.js / stats-multidim.js / pipes.js / capture-mode.js）
const _kanbanHandlers = require('./handlers/kanban');
const _statsMultidimHandlers = require('./handlers/stats-multidim');
const _pipesHandlers = require('./handlers/pipes')({ _requireNativeConfirm });
// captureMode 拆出时需写共享探针状态，经 probeState 对象引用注入（main.js 定义此对象）
const _captureModeHandlers = require('./handlers/capture-mode')({ saveSettings, _invalidateSettingsCache, settings, probeState: { get lastProbeHash() { return S._lastProbeHash; }, set lastProbeHash(v) { S._lastProbeHash = v; }, get consecutiveUnchanged() { return S._consecutiveUnchanged; }, set consecutiveUnchanged(v) { S._consecutiveUnchanged = v; } } });


// ── Logseq 导出 (P3)：内容即文件，journals/YYYY_MM_DD.md（Logseq 日记页命名） ──
// 逻辑全在 services/export/（exportToLogseq / exportRangeToLogseq），
// main.js 仅做 IPC 薄分发（容错铁律：异常一律返回 {ok:false}，绝不 throw 到渲染层）。
// 轮2重构：_logseqHandlers 已拆到 handlers/
const _logseqHandlers = require('./handlers/logseq');

// ── 目录级可选加密 (P3)：encrypt-enable / encrypt-disable / encrypt-unlock / encrypt-lock / encrypt-status ──
// 逻辑全在 services/dir-encrypt.js（AES-256-GCM 目录级加解密 + 密码哈希校验），main.js 仅 IPC 薄分发
// + settings.json 持久化（容错铁律：异常一律返回 {ok:false}，绝不 throw 到渲染层）。
// 明文密码/密钥绝不落盘：config 只存 PBKDF2 salt + 一次性验证哈希。
function _syncDirEncSettings() {
  if (C.dirEncEnabled) {
    settings.dirEncEnabled = true;
    settings.dirEncSalt = C.dirEncSalt;
    settings.dirEncHash = C.dirEncHash;
  } else {
    delete settings.dirEncEnabled;
    delete settings.dirEncSalt;
    delete settings.dirEncHash;
  }
}
// 轮2重构：_dirEncryptionHandlers 已拆到 handlers/
const _dirEncryptionHandlers = require('./handlers/dir-encryption')({ saveSettings, _invalidateSettingsCache, settings, win, _syncDirEncSettings });

// ── 可选离线 OCR（P3）IPC 薄分发 ──
// 逻辑全在 services/offline-ocr.js（状态/下载/worker 隔离推理/云端回退），
// 本 handler 仅做参数归一化 + 持久化到 settings.json（重启恢复），绝不堆大段逻辑。
// 轮2重构：_ocrHandlers 已拆到 handlers/
const _ocrHandlers = require('./handlers/ocr')({ saveSettings, _invalidateSettingsCache, settings, win, _syncDirEncSettings });

// ── BYO-LLM 供应商面板（P3）IPC 薄分发 ──
// 逻辑全在 services/providers.js（归一化 / 类型感知 SSRF 校验 / 列表 / 激活 / 删除回退），
// 本 handler 仅做：密钥 RSA-OAEP 解密（_decryptExchangeKey）+ safeStorage/PBKDF2 加密落盘
// （_encryptPersistedSecret）+ settings.json 持久化。密钥永不明文进 IPC / 落盘；
// 端点 SSRF 复用 config.js 既有防护（_validateEndpoint / _isPrivateIP / allowLocalDev 门禁）。
function _llmProviderErrMsg(reason) {
  switch (reason) {
    case 'empty_endpoint': return '端点不能为空';
    case 'invalid_url': return '端点 URL 无效';
    case 'ssrf_rejected': return '端点未通过 SSRF 校验（私网/云元数据/DNS 地址被拒）';
    case 'local_dev_required': return '本地/私网端点需先在「高级设置」启用并确认「允许本地开发端点」';
    case 'http_public_host': return 'http 明文端点仅允许本机/局域网地址，云端服务请使用 https';
    case 'non_http(s)': return '仅支持 http/https 端点';
    default: return '端点校验失败（' + reason + '）';
  }
}
function _llmProviderActivateMsg(reason) {
  switch (reason) {
    case 'no_key': return '该供应商未配置 API Key，请先保存 Key';
    case 'provider_not_found': return '供应商不存在或已被删除';
    default: return '激活失败（' + reason + '）';
  }
}
// 同步 llmActiveProviderId 与既有 settings.provider（legacy 流程兼容：旧 UI 切供应商时
// 同步逻辑 id，避免重启后 llm 面板状态与运行时错位）
function _syncLlmActiveFromProvider(p) {
  if (p === 'glm' || p === 'qwen') { settings.llmActiveProviderId = p; }
  else { delete settings.llmActiveProviderId; }
}
const _llmProvidersHandlers = require('./handlers/llm-providers')({ settings, _llmProviderErrMsg, _llmProviderActivateMsg, _decryptExchangeKey, _encryptPersistedSecret, _decryptPersistedSecret, _providerKeyPresence, _isPrivateHostname, _requireNativeConfirm, _invalidateSettingsCache, get saveSettings() { return saveSettings; } });

const _allHandlers = Object.assign({},
  _monitoringHandlers, _configHandlers, _diaryHandlers,
  _dashboardHandlers, _qaHandlers, _appearanceHandlers,  _visualHandlers, _dataMgmtHandlers, _cloudBackupHandlers, _backupHandlers, _encryptionHandlers, _cleanupHandlers, _miscHandlers, _certHandlers, _logDetailHandlers, _tagsHandlers, _lifeProcessHandlers, _themeHandlers, _privacyListHandlers, _yearHeatmapHandlers, _goalChartHandlers, _importerHandlers, _updaterHandlers, _kanbanHandlers, _captureModeHandlers, _statsMultidimHandlers, _pipesHandlers, _logseqHandlers, _dirEncryptionHandlers, _ocrHandlers, _llmProvidersHandlers
);
// [24] Removed: no-op delete calls for handlers never added to _allHandlers (comment-only stubs).

function _validateIPCInput(data, cmd) {
  // Input size limits to prevent memory exhaustion DoS
  if (typeof cmd === 'string' && cmd.length > 100) return { ok: false, reason: 'cmd_too_large' };
  if (typeof cmd !== 'string' && cmd !== undefined) return { ok: false, reason: 'cmd_invalid_type' };
  if (data === null || data === undefined) return null;
  if (typeof data === 'string') {
    if (data.length > IPC_STRING_MAX_LENGTH) return { ok: false, reason: 'input_too_large' };
    return null;
  }
  if (typeof data === 'object') {
    // Binary type pre-check: Buffer/ArrayBuffer/TypedArray serialize to {} via JSON.stringify,
    // bypassing the size check, and reassigning the local `data` binding here would NOT propagate
    // back to setupIPC — so the handler would still receive the original large binary payload
    // (IPC_DATA_MAX_SIZE DoS guard bypassed). No handler in _allHandlers accepts binary inputs,
    // so reject them outright instead of trying to sanitize.
    if (Buffer.isBuffer(data) || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) {
      return { ok: false, reason: 'binary_input_not_supported' };
    }
    // Fast path: small/shallow objects (primitive values, <=8 keys, short arrays) are
    // provably far below IPC_DATA_MAX_SIZE, so skip the redundant full serialization —
    // Electron re-serializes the same data for transport anyway. Deep/large structures
    // (incl. circular ones, which the estimator cannot bound) fall through to the real
    // recursive JSON.stringify size check below.
    // Runs inside try/catch because _needsIPCFullCheck reads object properties (may invoke
    // throwing getters/proxies) — the same failure mode _validateIPCOutput guards; degrade to
    // the full JSON.stringify check (itself guarded) so a throw becomes a clean IPC error,
    // not an uncaught main-process throw.
    try { if (!_needsIPCFullCheck(data)) return null; }
    catch (e) { console.warn('[validate-ipc] fast-path estimate failed, falling back to full check:', _safeErrMsg(e)); }
    // JSON-stringify-based recursive size check: catches unbounded nested arrays/objects
    let serialized;
    try { serialized = JSON.stringify(data); } catch (e) { console.warn('[validate-ipc] circular reference detected:', _safeErrMsg(e)); return { ok: false, reason: 'circular_reference' }; }
    if (serialized.length > IPC_DATA_MAX_SIZE) return { ok: false, reason: 'data_too_large' };
  }
  return null;
}
// Allocation-free upper-bound estimate of one JSON value's serialized size (worst-case escaping).
// Returns null when the value cannot be bounded without serializing (i.e. it is an object/array,
// which includes any potential circular reference — forcing the full check).
function _approxIPCSize(v) {
  if (v === null) return 4;
  const vt = typeof v;
  if (vt === 'boolean') return 6;
  if (vt === 'number') return 32; // longest double JSON form + surrounding chars
  if (vt === 'string') return v.length * 6 + 2; // worst-case \uXXXX escaping
  return null;
}
// Cheap pre-gate for IPC output validation: only run the full JSON.stringify size check when the
// result could plausibly approach IPC_DATA_MAX_SIZE. Most responses (small objects of primitives,
// short strings, short arrays) are provably far below the limit and skip serialization entirely —
// Electron re-serializes for transport anyway, so this removes a redundant serialization per
// round-trip. The gate is deliberately conservative: any nested object/array or a value that
// cannot be bounded (incl. circular structures) falls through to the real check.
function _needsIPCFullCheck(result) {
  if (typeof result === 'string') return result.length * 6 + 2 > IPC_DATA_MAX_SIZE;
  if (typeof result !== 'object' || result === null) return false;
  if (Array.isArray(result)) {
    if (result.length >= 64) return true; // many elements → possibly large, run full check
    let approx = 2; // []
    for (let i = 0; i < result.length; i++) {
      const s = _approxIPCSize(result[i]);
      if (s === null) return true; // nested object/array → defer to full serialization
      approx += s + 1; // element + comma
      if (approx > IPC_DATA_MAX_SIZE) return true;
    }
    return false;
  }
  // Plain object: only primitive-only, few-key objects can be proven small without serializing.
  const keys = Object.keys(result);
  if (keys.length > 8) return true;
  let approx = 2; // {}
  for (let i = 0; i < keys.length; i++) {
    approx += keys[i].length * 6 + 1; // key name worst case + ':'
    const s = _approxIPCSize(result[keys[i]]);
    if (s === null) return true;
    approx += s;
    if (approx > IPC_DATA_MAX_SIZE) return true;
  }
  return false;
}
// Best-effort recovery for oversized IPC responses: instead of discarding the whole
// payload (which made renderer album/record views silently empty), cap the largest
// array field — a top-level field, a bare-array result, or an array nested inside an
// object (e.g. a very active day-log's log.sections) — so a partial result plus
// metadata ({_truncated:true, _page, _total}) survives the trip. Callers must surface
// _truncated to the user. Recursion is depth-capped to bound work on deep structures.
const _IPC_TRUNCATE_MAX_DEPTH = 4;
// Headroom reserved for the truncation markers ({_truncated,_page,_total,
// reason} or the {items,...} wrapper) that are added AFTER the binary search
// measures the payload, so the final returned value always stays within
// IPC_DATA_MAX_SIZE instead of overshooting it by the marker size.
const _IPC_TRUNCATE_HEADROOM = 128;
function _truncateOversizedIPC(result, _depth) {
  const depth = _depth || 0;
  if (depth > _IPC_TRUNCATE_MAX_DEPTH) return null;
  if (!result || typeof result !== 'object') return null;

  // Bare-array result (e.g. a search returning an array directly): truncate the array
  // itself and wrap with metadata, so callers receive partial data via {items} instead
  // of a dropped response_too_large. Nested arrays are handled at their own object
  // level (each object tries its largest array field), so this only fires top-level.
  if (Array.isArray(result)) {
    if (depth > 0 || result.length === 0) return null;
    const total = result.length;
    let lo = 1, hi = total, cap = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let s = null;
      try { s = JSON.stringify(result.slice(0, mid)); } catch (e) { s = null; }
      if (s !== null && s.length <= IPC_DATA_MAX_SIZE - _IPC_TRUNCATE_HEADROOM) { cap = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (cap > 0 && cap < total) {
      return { _truncated: true, _page: cap, _total: total, items: result.slice(0, cap) };
    }
    return null;
  }

  // Object payload: try the largest top-level array field first (measured against this
  // object), so a partial result plus metadata survives the trip.
  const arrayKeys = Object.keys(result).filter(k => Array.isArray(result[k]) && result[k].length > 0);
  arrayKeys.sort((a, b) => result[b].length - result[a].length);
  for (const key of arrayKeys) {
    const arr = result[key];
    const total = arr.length;
    let lo = 1, hi = total, cap = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let s = null;
      try { s = JSON.stringify(Object.assign({}, result, { [key]: arr.slice(0, mid) })); } catch (e) { s = null; }
      if (s !== null && s.length <= IPC_DATA_MAX_SIZE - _IPC_TRUNCATE_HEADROOM) { cap = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (cap > 0 && cap < total) {
      const copy = Object.assign({}, result, { [key]: arr.slice(0, cap) });
      // Do NOT set copy.ok=false here: commands like get-summaries / get-screenshots
      // return success payloads that carry no `ok` field, so injecting
      // ok=false would make a truncated-but-partially-valid payload look like a hard
      // failure to callers that gate on `if (!r.ok)`. Truncation is signaled only via
      // the markers below (see _fetchAllIPCData in renderer.js).
      copy.reason = 'response_truncated';
      copy._truncated = true;
      copy._page = cap;    // number of items actually returned
      copy._total = total; // total items before truncation
      return copy;
    }
  }
  // No top-level array field could be reduced enough → recurse into nested object
  // values (depth-capped) before giving up, so large day-log/search payloads degrade
  // to partial data instead of being dropped as response_too_large. Nested arrays such
  // as log.sections are reached through their parent object (each object level tries
  // its own largest array field), which keeps nested array shapes intact for callers.
  for (const key of Object.keys(result)) {
    const v = result[key];
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const nested = _truncateOversizedIPC(v, depth + 1);
    if (nested) {
      const copy = Object.assign({}, result, { [key]: nested });
      copy.reason = 'response_truncated';
      copy._truncated = true;
      // The nested object was truncated against the full IPC limit on its own,
      // so the parent copy (truncated nested object + the rest of `result`) can
      // still exceed IPC_DATA_MAX_SIZE — e.g. when another large non-array field
      // dominates the payload. Re-validate the final copy before accepting it;
      // if it does not fit, keep trying other nested keys and otherwise give up
      // (falling back to response_too_large) rather than returning a payload
      // that still violates the size bound this function exists to enforce.
      let _fits = false;
      try { _fits = JSON.stringify(copy).length <= IPC_DATA_MAX_SIZE; } catch (e) { _fits = false; }
      if (_fits) return copy;
    }
  }
  return null;
}
function _validateIPCOutput(cmd, result) {
  // Check serialized size of return values to prevent IPC OOM on large payloads
  if (result === null || result === undefined) return null;
  // Buffer objects serialize as {type:Buffer,data:[...]}, bypassing the size check — reject early
  if (Buffer.isBuffer(result)) return { ok: false, reason: 'binary_return_not_supported' };
  try {
    // Cheap pre-gate: skip serialization when the response is provably below the limit.
    // Runs INSIDE try/catch because it reads object properties (may invoke getters/proxies
    // that throw) — the same failure mode JSON.stringify guarded against previously, so a
    // throwing access must degrade to a clean IPC error, not an uncaught main-process throw.
    if (!_needsIPCFullCheck(result)) return null;
    const serialized = JSON.stringify(result);
    if (serialized.length > IPC_DATA_MAX_SIZE) {
      console.warn('[ipc] return value too large for cmd=' + cmd + ': ' + serialized.length + ' bytes (max ' + IPC_DATA_MAX_SIZE + ') — truncating');
      const truncated = _truncateOversizedIPC(result);
      if (truncated) return truncated;
      return { ok: false, reason: 'response_too_large', _truncated: true, _originalSize: serialized.length };
    }
  } catch (e) {
    return { ok: false, reason: 'response_circular_reference', _error: _safeErrMsg(e) };
  }
  return null;
}
// ── [security] IPC sender source verification (defense-in-depth) ──
// The whole capability surface flows through the single 'cmd' channel; the preload
// CMD_WHITELIST already constrains which commands a renderer may invoke, but any future
// renderer XSS would inherit every high-risk capability (data deletion, file/URL opening,
// zip import, data-root/config/endpoint mutation, quit) through that one gate. As
// defense-in-depth, re-verify the IPC sender for these commands before dispatch: only the
// main window's own webContents — a file:// frame in the same process — is trusted. This
// is a hardening layer, not a replacement for the preload whitelist.
const _SENSITIVE_CMDS = new Set([
  'clear-all-data', 'open-file', 'open-dir', 'open-url',
  'set-data-dir', 'set-custom-endpoint', 'set-custom-model-id',
  'preview-import-dir', 'preview-import-zip', 'import-date-data-from-dir', 'import-date-data-from-zip',
  'restore-preview', 'restore-from-snapshot', 'export-reveal', 'quit', 'backup-data',
  // External import / migration (P1): file read + data write from user-selected/sanctioned paths
  'import-logs', 'import-screenshots',
  // Pipes (P3): run-pipe drives the configured LLM endpoint; save-pipe writes pipe definitions
  'run-pipe', 'save-pipe',
  // LLM key-testing (P3 + key-leak): these attach an API key (stored or freshly-exchanged) to a
  // renderer-supplied endpoint; a compromised renderer could otherwise funnel the persisted key
  // to any public HTTPS host. Source-gate + main-process confirm layers cover them.
  'test-api', 'llm-provider-test',
  // Cert-fingerprint trust (auth-bypass): these mutate the trusted-fingerprint store, which
  // disables TLS certificate pinning for arbitrary hosts; a compromised renderer could otherwise
  // silently inject {hostname: [fingerprint]} pairs and bypass cert validation entirely.
  'trust-pending-fingerprint', 'reject-pending-fingerprint',
  'load-trusted-fingerprints', 'clear-trusted-fingerprint'
]);
// [auth-bypass] Per-session sliding-window rate limit for the key-testing commands. The trusted
// sender gate above and the native confirms give no protection against an XSS compromise of the
// app's OWN file:// page (injected renderer code runs from the trusted frame), and each successful
// test call spends real quota with the stored/exchanged key against a validated endpoint. This
// bounds quota drain from a compromised renderer while leaving normal interactive testing (a few
// clicks per minute) unaffected. State lives only in this process; it resets on app restart.
const _TEST_RATE_CMDS = new Set(['test-api', 'llm-provider-test']);
const _TEST_RATE_LIMIT = { windowMs: 60000, max: 5, calls: [] };
function _testRateLimited() {
  const now = Date.now();
  _TEST_RATE_LIMIT.calls = _TEST_RATE_LIMIT.calls.filter(t => now - t < _TEST_RATE_LIMIT.windowMs);
  if (_TEST_RATE_LIMIT.calls.length >= _TEST_RATE_LIMIT.max) return true;
  _TEST_RATE_LIMIT.calls.push(now);
  return false;
}
function _isTrustedIPCSender(event) {
  try {
    if (!win || win.isDestroyed()) return false;
    const wc = event.sender;
    if (!wc || !win.webContents || wc.id !== win.webContents.id) return false;
    // Reject child/navigated frames: only the app's own file:// page may drive sensitive
    // commands (blocks injected <iframe> / devtools / second-window senders).
    const frame = event.senderFrame;
    if (!frame || typeof frame.url !== 'string') return false;
    return frame.url.startsWith('file://');
  } catch (e) {
    return false;
  }
}
function setupIPC() {
  ipcMain.handle('cmd', async (event, cmd, data) => {
    const err = _validateIPCInput(data, cmd);
    if (err) return err;
    // High-risk commands get a stricter source gate than ordinary queries.
    if (typeof cmd === 'string' && _SENSITIVE_CMDS.has(cmd) && !_isTrustedIPCSender(event)) {
      return { ok: false, reason: 'source_not_trusted' };
    }
    // [auth-bypass] Bound per-session test-api / llm-provider-test frequency (quota-drain guard).
    if (typeof cmd === 'string' && _TEST_RATE_CMDS.has(cmd) && _testRateLimited()) {
      return { ok: false, reason: 'rate_limited_try_later' };
    }
    const handler = _allHandlers[cmd];
    if (handler) {
      const result = await handler(data);
      const outErr = _validateIPCOutput(cmd, result);
      if (outErr) return outErr;
      return result;
    }
    return { ok: false, reason: `unknown: ${cmd}` };
  });
}

// ── Window & Lifecycle ──
function createWin() {
  // 窗口底色与当前主题对齐（默认暗色 #1a1a2e / 亮色 #eef1f8，与 renderer.css --app-bg-1 一致），
  // 消除 Windows 上窗口创建到首次 CSS 绘制之间的白底预绘（验收项 b 启动观察）。
  const winBgColor = (C.theme === 'light') ? '#eef1f8' : '#1a1a2e';
  win = new BrowserWindow({ width: WIN_WIDTH, height: WIN_HEIGHT, minWidth: WIN_MIN_WIDTH, minHeight: WIN_MIN_HEIGHT, title: '生命进度', resizable: true, backgroundColor: winBgColor, icon: path.join(__dirname, '..', 'assets', 'logo.png'), webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, additionalArguments: ['--heatmap-blocks=' + C.HEATMAP_BLOCKS, '--block-minutes=' + C.BLOCK_MINUTES] } });
  const fontSize = settings.fontSize ?? 14;
  // SYNC preload time-sync listener: send main-process time AFTER loadFile so
  // the preload script's ipcRenderer.on('time-sync', ...) listener is already
  // installed, preventing date-key race between main and renderer processes.
  // Preload also retries via the 'get-time-offset' sync command if missed.
  // 目录重构 X：renderer.html 在 src/，用显式 __dirname 路径（loadFile 相对 cwd 会找错）
  win.loadFile(path.join(__dirname, 'renderer.html'), { query: { fontSize: String(fontSize) } }).then(() => {
    if (win && !win.isDestroyed()) win.webContents.send('time-sync', Date.now());
  }).catch(e => {
    console.error('[createWin] renderer.html load failed:', _safeErrMsg(e));
    dialog.showErrorBox('加载失败', '无法加载渲染页面 renderer.html: ' + _safeErrMsg(e));
  });
  // Navigation security: block all programmatic navigations that could lead to XSS/phishing
  win.webContents.on('will-navigate', (e) => { e.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 关闭确认：后台运行或彻底关闭
  win.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['🔄 后台运行（最小化到托盘）', '⏹ 彻底关闭', '取消'],
      defaultId: 0, cancelId: 2,
      title: '生命进度',
      message: '关闭窗口后监控仍在后台继续运行',
      detail: '选择操作方式：\n\n后台运行 — 窗口隐藏到系统托盘，监控继续\n彻底关闭 — 停止监控并退出程序'
    }).then(({ response }) => {
      if (response === 0) { win.hide(); }
      else if (response === 1) { isQuitting = true; app.quit(); }
      // response === 2: 取消，什么都不做
    }).catch(e => { console.warn('[close-dialog]', _safeErrMsg(e)); });
  });
  win.on('closed', () => { win = null; if (tray) { tray.destroy(); tray = null; } });
}
async function cleanUpAll() {
  // Flush any pending debounced saveSettings to prevent data loss on clean quit,
  // and settle the pending promise so awaiters (e.g. IPC saveSettings handlers that
  // are still in-flight when quit happens) resolve instead of hanging forever.
  if (S._debouncedSaveTimer) { clearTimeout(S._debouncedSaveTimer); S._debouncedSaveTimer = null; }
  const flushResolve = S._debouncedSaveResolve;
  S._debouncedSaveResolve = null;
  S._debouncedSavePromise = null;
  if (flushResolve) {
    try { flushResolve(await S._origSaveSettings()); }
    catch (e) { flushResolve(false); console.warn('[settings] shutdown save failed:', _safeErrMsg(e)); }
  } else if (typeof S._origSaveSettings === 'function') {
    S._origSaveSettings().catch(e => { console.warn('[settings] shutdown save failed:', _safeErrMsg(e)); });
  }
  stop();
  if (summTimer) clearInterval(summTimer);
  if (diaryTimer) clearInterval(diaryTimer);
  if (startTimeout) clearTimeout(startTimeout);
  if (exportTimer) clearTimeout(exportTimer);
  if (cleanupTimer) clearTimeout(cleanupTimer);
  if (backupTimer) { clearTimeout(backupTimer); backupTimer = null; }
  PIPES.stopScheduler(); // Stop pipes scheduler (60s interval + pending 3s first-check timer) so it can't fire/re-enter after shutdown
  if (tray) { tray.destroy(); tray = null; }
  C.stopFingerprintAutoRevoke(); // Clear fingerprint auto-revoke timer before shutdown
  E.cleanup(); // Close fs.watch + clear poll timer to prevent resource leak
  if (typeof OCR.shutdownOcr === 'function') OCR.shutdownOcr(); // Terminate long-lived offline-OCR worker before quit
}
process.on('unhandledRejection', (reason) => { _log('error', 'FATAL', 'Unhandled Rejection:', _safeErrMsg(reason)); });
// Certificate pinning timeout tracking: reject-and-hold while waiting for renderer approval.
// No soft fallback — an untrusted custom-endpoint fingerprint stays rejected until the user
// explicitly approves it (see _updateCertPendingBadge for the persistent pending indicator).
const _certRetryTimers = new Map();
const MAX_CERT_RETRY_ENTRIES = 100; // LRU eviction limit to prevent unbounded memory growth
const CERT_DECISION_TIMEOUT_MS = 60000; // 证书审批等待窗口：60s，超时保持拒绝并持续提示用户
// Shared helper: compute ms from now until a given HH:mm time string (handles wrap past midnight)
function _msUntilTime(timeStr) {
  // [boundary] Reject malformed HH:mm — setTimeout(fn, NaN) fires immediately and
  // _scheduleBackup/_scheduleExport/_scheduleCleanup re-arm unconditionally, so NaN
  // here would cause a runaway immediate-refire loop. Fall back to 1 day (safe default).
  if (typeof timeStr !== 'string' || !/^\d{1,2}:\d{2}$/.test(timeStr)) return E.MS_PER_DAY;
  const [h, m] = timeStr.split(':');
  const nh = +h, nm = +m;
  if (Number.isNaN(nh) || Number.isNaN(nm)) return E.MS_PER_DAY;
  const n = Date.now();
  const t = new Date(n);
  t.setHours(nh, nm, 0, 0);
  let d = t - n;
  if (d <= 0) d += E.MS_PER_DAY;
  return d;
}
// Re-arm the periodic backup timer from current settings. Module-scope so it is callable both
// from startup/the debounced save wrapper and directly from set-backup-schedule — a runtime
// schedule/time change therefore takes effect immediately instead of after the armed timer fires.
function _scheduleBackup() {
  if (backupTimer) clearTimeout(backupTimer);
  const schedule = settings.backupSchedule || 'none';
  if (schedule === 'none' || !settings.backupDir) return;
  const backupTime = settings.backupTime || '02:00';
  const msUntilNextBackup = _msUntilTime(backupTime);
  backupTimer = setTimeout(() => {
    if (!settings.backupDir) return;
    const dayOfWeek = new Date().getDay();
    if (schedule === 'daily') {
      _dataMgmtHandlers['backup-data']({ incremental: true }).then(() => _scheduleBackup()).catch(() => _scheduleBackup());
    } else if (schedule === 'weekly' && dayOfWeek === 0) {
      _dataMgmtHandlers['backup-data']({ incremental: false }).then(() => _scheduleBackup()).catch(() => _scheduleBackup());
    } else {
      _scheduleBackup();
    }
  }, msUntilNextBackup);
}
// Re-arm the periodic export timer from current settings. Module-scope for the same reason as
// _scheduleBackup — set-export-schedule calls it directly so changes apply immediately.
function _scheduleExport() {
  if (exportTimer) clearTimeout(exportTimer);
  const expSched = settings.exportSchedule || {};
  if (!expSched.enabled) return;
  const expTime = expSched.exportTime || '02:00';
  const msUntilExp = _msUntilTime(expTime);
  exportTimer = setTimeout(() => {
    // R15：尊重 schedule 字段——UI 选『每周』必须真的每周执行（周日），与 _scheduleBackup 一致。
    // 原实现忽略 schedule，『每周』实际每天导出。非执行日仅重新 arm 下一轮。
    const sched = expSched.schedule || 'daily';
    const dayOfWeek = new Date().getDay();
    const shouldRun = sched === 'daily' || (sched === 'weekly' && dayOfWeek === 0);
    if (shouldRun) {
      const expFmt = expSched.format || 'json';
      // Export last 7 days by default
      const dates = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(Date.now() - i * E.MS_PER_DAY);
        dates.push(d.getFullYear() + '-' + E.zeroPad2(d.getMonth() + 1) + '-' + E.zeroPad2(d.getDate()));
      }
      _dataMgmtHandlers['export-date-data']({ dates, format: expFmt, includeScreenshots: true, showDialog: false, exportId: 'scheduled' }).then(r => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('export-notification', { ok: !!(r && r.ok), message: (r && r.path) ? ('已自动导出到 ' + r.path) : ((r && r.reason) || (r && r.ok ? '自动导出完成' : '自动导出失败')) });
        }
      }).catch(e => {
        console.warn('[export-scheduler] export failed:', _safeErrMsg(e));
        if (win && !win.isDestroyed()) win.webContents.send('export-notification', { ok: false, message: '自动导出失败: ' + _safeErrMsg(e) });
      });
    }
    _scheduleExport();
  }, msUntilExp);
}
// Send a non-silent, persistent pending-fingerprint signal to the renderer so the user is
// prompted again to trust or reject the untrusted custom-endpoint certificate.
function _notifyCertPending(hostname, fp) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('cert-pending-fingerprint', { hostname, fingerprint: fp }); }
  catch (e) { console.warn('[cert] failed to send cert-pending-fingerprint to renderer', _safeErrMsg(e)); }
}
// Recompute and surface a persistent pending-fingerprint indicator (tray tooltip/title badge).
// Invoked on new pending, on decision-timeout re-surface, and after trust/reject so the badge
// reflects the current pending state. No timeout ever auto-accepts — acceptance is explicit.
function _updateCertPendingBadge() {
  let _pending = {};
  try { _pending = C.getPendingFingerprints() || {}; } catch (e) { _pending = {}; }
  const _hosts = Object.keys(_pending).filter(function(h) { return _pending[h] && _pending[h].length > 0; });
  const _isPending = _hosts.length > 0;
  if (tray) {
    try {
      tray.setToolTip((_isPending ? '⚠️ 证书指纹待审批 [' + _hosts.join(', ') + '] — ' : '') +
        (running ? '生命进度 — 监控中' : '生命进度 — 已暂停'));
      if (typeof tray.setTitle === 'function') tray.setTitle(_isPending ? '⚠' : '');
    } catch (e) { console.warn('[cert] failed to update tray pending badge', _safeErrMsg(e)); }
  }
}
app.whenReady().then(async () => {
  await loadSettings();

  // ── Audit trail backfill ──
  // loadSettings() 已把 dataRoot 落到 config.js，这里把 <dataRoot>/audit-config.jsonl
  // 持久化的审计历史回填进内存环形（loadConfigAudit 自带去重，重复调用安全），
  // 使 get-config-audit-log IPC / UI 能展示重启前的完整配置变更历史而非仅本会话尾部。
  try {
    const backfilled = C.loadConfigAudit();
    if (backfilled > 0) console.log('[config] audit backfilled ' + backfilled + ' entries');
  } catch (e) { console.warn('[config] audit backfill failed', _safeErrMsg(e)); }

  // ── Certificate pinning: verify API endpoint certificates ──
  // Protects against MITM via compromised CAs for open.bigmodel.cn, dashscope.aliyuncs.com,
  // and user-configured custom endpoints via dynamic fingerprint trust.
  const pinnedFingerprints = C.PINNED_FINGERPRINTS || {};
  try {
    session.defaultSession.setCertificateVerifyProc((req, cb) => {
      const hostname = req.hostname;
      const pins = pinnedFingerprints[hostname];
      if (pins && pins.length > 0) {
        // Pinned host with configured fingerprints — enforce exact match
        const fp = _getCertFingerprint(req);
        if (fp && pins.includes(fp)) {
          cb(0); // Match — accept
        } else {
          console.error('[cert-pin] MISMATCH for ' + hostname + ' — expected one of [' + pins.join(', ') + '], got "' + (fp || '(none)') + '"');
          cb(-3); // Reject with generic certificate error
        }
      } else if (pins !== undefined) {
        // Host is tracked but no pins configured yet — log fingerprint for setup
        const fp = _getCertFingerprint(req);
        if (fp) console.warn('[cert-pin] No pins for ' + hostname + ' — current fingerprint: ' + fp);
        cb(-1); // Default verification
      } else {
        // Check if this is a known custom endpoint host for dynamic fingerprint trust
        const _customHosts = _getCustomEndpointHosts();
        if (_customHosts.includes(hostname)) {
          const fp = _getCertFingerprint(req);
          if (fp) {
            if (_isFingerprintTrusted(hostname, fp)) {
              cb(0); // Trusted by user → accept
            } else {
              // Untrusted custom-endpoint fingerprint: reject and surface a persistent,
              // non-silent pending indicator. Never auto-accept on timeout — falling back to
              // default TLS verification would silently weaken MITM protection on the network
              // path to this LLM/custom endpoint. Acceptance happens only after explicit user
              // approval via the trust-pending-fingerprint IPC from the renderer dialog.
              const _certKey = hostname + '::' + fp;
              C.setPendingFingerprint(hostname, fp);
              console.warn('[cert-pin] Untrusted fingerprint for custom endpoint ' + hostname + ': ' + fp.substring(0, 20) + '...');
              cb(-3); // Reject
              _notifyCertPending(hostname, fp);
              _updateCertPendingBadge();
              // Start a timeout: if the user does not respond, keep rejecting (cb(-3) stays
              // in effect) and re-surface the pending indicator until explicit approval.
              if (!_certRetryTimers.has(_certKey)) {
                // LRU eviction: if map exceeds limit, delete oldest entry
                if (_certRetryTimers.size >= MAX_CERT_RETRY_ENTRIES) {
                  const oldestKey = _certRetryTimers.keys().next().value;
                  if (oldestKey) { clearTimeout(_certRetryTimers.get(oldestKey)); _certRetryTimers.delete(oldestKey); }
                }
                _certRetryTimers.set(_certKey, setTimeout(function() {
                  _certRetryTimers.delete(_certKey);
                  // No auto-accept: if the user still has not decided, keep the certificate
                  // rejected and make the pending state visibly persistent.
                  var _pending = C.getPendingFingerprints();
                  if (_pending[hostname] && _pending[hostname].indexOf(fp) !== -1) {
                    console.warn('[cert-pin] User decision timeout for ' + hostname + ' - certificate still rejected, waiting for approval');
                    _notifyCertPending(hostname, fp);
                    _updateCertPendingBadge();
                  }
                }, CERT_DECISION_TIMEOUT_MS));
              }
            }
          } else {
            cb(-1); // No cert data → default verification
          }
        } else {
          // Not a pinned host or custom endpoint → use default verification
          cb(-1);
        }
      }
    });
  } catch (e) {
    console.warn('[cert-pin] Failed to set certificate verify proc:', _safeErrMsg(e));
  }

  setupIPC();
  _log('info', 'startup', 'IPC ready — app initialized'); // 轮9：分级日志示范

  // ── Register date-derived ZIP archive dirs ──
  // compress-date-data writes <dayKey>_screenshots.zip into <desktop>/SSA_压缩归档.
  // Registering that dir lets listCompressedArchives()/findCompressedArchive() see
  // archives created in previous sessions, so compressed-only dates (whose raw hour
  // dirs were deleted by delete-date-screenshots) stay browsable in the raw-data
  // viewer and remain includable in export/backup even after a restart.
  try { E.setArchiveDirs([path.join(app.getPath('desktop'), 'SSA_压缩归档')]); }
  catch (e) { console.warn('[archive] register archive dirs:', _safeErrMsg(e)); }
  createWin();
  // [config-restore] 启动时窗口未就绪被延后的本地端点重新确认：现在窗口已创建，补弹一次原生确认。
  // 非阻塞（不拖慢启动）；接受则刷新会话级确认使持久化私网端点立即可用，拒绝则请求期 SSRF 守卫继续拦截。
  if (S._pendingLocalDevReconfirm) {
    S._pendingLocalDevReconfirm = false;
    (async () => {
      try {
        const users = C.getUserProviders();
        const activeId = C.getActiveProviderId();
        for (let i = 0; i < users.length; i++) {
          if (users[i].id !== activeId || !users[i].endpoint) continue;
          let hostname = '';
          try { hostname = new URL(users[i].endpoint).hostname.toLowerCase(); }
          catch (e) { break; }
          if (await _isPrivateHostname(hostname)) {
            const confirmed = await _requireNativeConfirm(
              '安全确认',
              '该供应商的端点是本地/私网地址，需在本会话内确认以继续连接',
              '你已保存该本地端点并开启「允许本地开发端点」。应用重启后会话级确认被重置，需重新确认一次 SSRF 风险；确认后该端点可立即使用。'
            );
            if (confirmed) C.setAllowLocalDevSessionConfirmed(true);
          }
          break;
        }
      } catch (e) { console.warn('[llm-provider-restore] deferred local-dev confirm skipped:', _safeErrMsg(e)); }
    })();
  }
  // ── 自动更新 (P2)：初始化 electron-updater（逻辑在 services/updater.js）+ 延迟启动检查 ──
  // 仅打包环境真正发起请求；开发 / 未配置发布渠道时自动降级为「手动下载」提示。
  UPDATER.initUpdater({
    win: win,
    send: function (payload) {
      if (win && !win.isDestroyed() && win.webContents) {
        try { win.webContents.send('update-status', payload); } catch (e) { console.warn('[updater] 推送状态失败:', _safeErrMsg(e)); }
      }
    }
  });
  UPDATER.scheduleStartupCheck(5000);
  await _ensureDataDirs(); // 确保数据目录存在（截图/汇总/日记/日志详情），避免 loadTodayState 读空目录抛 ENOENT
  await loadTodayState();
  // [sweep] Startup artifact sweep: remove stale appendRec leftovers
  // (*.tmp / *.bak.* / *.overflow.* older than 7 days) fire-and-forget so they
  // never bloat later backups/exports. Recent recoverable copies stay on disk.
  E.sweepDataArtifacts(C.ROOT).catch(e => console.warn('[startup] artifact sweep failed:', _safeErrMsg(e)));
  if (!C.hasApiKey) lastAct = '🔑 首次使用 — 请打开设置页配置 API Key';
  notifySumm();
  // 监控默认关闭，用户需手动启动
  if (C.hasApiKey) { startSummCycle(); }
  // Pipes 轻量插件调度器：每日/每周计划到期自动运行（无 API Key 时 runPipe 内部跳过）
  PIPES.startScheduler();
  createTray();
  // Periodic backup timer based on backup schedule setting (module-scope _scheduleBackup re-arms it)
  _scheduleBackup();
  // Startup catch-up: run backup immediately if the scheduled time was missed while app was closed
  (function _checkMissedBackup() {
    const sched = settings.backupSchedule || 'none';
    if (sched === 'none' || !settings.backupDir) return;
    const backupTime = settings.backupTime || '02:00';
    // [boundary] Guard malformed HH:mm (e.g. an imported settings.json carrying 'ab:cd')
    // the same way _msUntilTime / set-backup-schedule do — NaN h/m would yield an Invalid
    // Date, msPast = NaN, and the catch-up would silently never run. Skip on malformed.
    if (!/^\d{1,2}:\d{2}$/.test(String(backupTime))) return;
    const [h, m] = backupTime.split(':');
    const now = new Date();
    // 若今天已备份过（backup-data 成功后持久化 lastBackupTime），则跳过 catch-up，
    // 避免计划备份完成后任意一次重启（如 10:00）都再次补跑增量备份。
    if (settings.lastBackupTime && new Date(settings.lastBackupTime).toDateString() === now.toDateString()) return;
    const scheduledToday = new Date(now);
    scheduledToday.setHours(+h, +m, 0, 0);
    // 若 now 尚未到今天计划时间（msPast<=0），则回退比较昨天计划时段：晚间计划（如 23:30）
    // 在过夜关闭后、于今天计划时间之前重启时，昨天被错过的备份仍应补跑，否则会永久丢失。
    let scheduledAt = scheduledToday;
    let msPast = now.getTime() - scheduledToday.getTime();
    if (msPast <= 0) {
      scheduledAt = new Date(scheduledToday.getTime() - E.MS_PER_DAY);
      msPast = now.getTime() - scheduledAt.getTime();
    }
    if (msPast > BACKUP_CATCHUP_GRACE_MS) {
      // 结合 lastBackupTime：若最近一次备份已覆盖该计划时段（宽容期内），则不重复补跑
      const lastBackupAt = settings.lastBackupTime ? new Date(settings.lastBackupTime).getTime() : 0;
      if (!lastBackupAt || lastBackupAt < scheduledAt.getTime() - BACKUP_CATCHUP_GRACE_MS) {
        const dayOfWeek = now.getDay();
        if (sched === 'daily' || (sched === 'weekly' && dayOfWeek === 0)) {
          console.log('[backup] Scheduled time ' + backupTime + ' was missed while app was closed, running catch-up');
          _dataMgmtHandlers['backup-data']({ incremental: true }).catch(function(e) { console.warn('[backup] catch-up failed:', _safeErrMsg(e)); });
        }
      }
    }
  })();
  // Re-schedule when settings change via IPC by wrapping saveSettings with debounce
  S._origSaveSettings = saveSettings;
  saveSettings = async function() {
    // Cache invalidation is immediate — prevents stale-read windows during debounce delay
    _invalidateSettingsCache();
    if (S._debouncedSaveTimer) {
      clearTimeout(S._debouncedSaveTimer);
    } else {
      // First call in this burst — create promise that resolves when the timer fires
      S._debouncedSavePromise = new Promise((resolve) => { S._debouncedSaveResolve = resolve; });
    }
    S._debouncedSaveTimer = setTimeout(async () => {
      S._debouncedSaveTimer = null;
      const resolve = S._debouncedSaveResolve;
      S._debouncedSaveResolve = null;
      S._debouncedSavePromise = null;
      try {
        const r = await S._origSaveSettings();
        _scheduleBackup();
        _scheduleExport();
        _scheduleCleanup();
        if (resolve) resolve(r);
      } catch (e) {
        if (resolve) resolve(false);
      }
    }, _SAVE_SETTINGS_DEBOUNCE_MS);
    return S._debouncedSavePromise;
  };

  // Export scheduler timer: executes export-date-data at configured times (module-scope _scheduleExport re-arms it)
  exportTimer = null;
  _scheduleExport();

  // Standalone retention cleanup timer: triggers retention cleanup independently of backups
  cleanupTimer = null;
  function _scheduleCleanup() {
    if (cleanupTimer) clearTimeout(cleanupTimer);
    const cSched = settings.cleanupSchedule || 'manual';
    if (cSched === 'manual') return;
    const cTime = settings.cleanupTime || C.CLEANUP_TIME;
    const msUntilC = _msUntilTime(cTime);
    cleanupTimer = setTimeout(() => {
      _cleanupHandlers['apply-cleanup']({}).then(() => _scheduleCleanup()).catch(() => _scheduleCleanup());
    }, msUntilC);
  }
  _scheduleCleanup();

});
app.on('window-all-closed', () => { cleanUpAll(); app.quit(); });
app.on('before-quit', () => { cleanUpAll(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWin(); });



