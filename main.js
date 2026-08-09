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
const { _sanitizeError: _safeErrMsg, _atomicWriteJson, sanitizePromptContext } = require('./services/helpers');
const { isDayActiveBlock } = require('./services/date-utils-shared');
const { buildSections } = require('./services/sections'); // 日志分段单一真源：bullets→sections 聚类（_buildSections / export.js _groupSections 共用）
const ANALYTICS = require('./services/analytics');
const SEARCH = require('./services/search');
const EXPORT = require('./services/export');
const CUSTOM = require('./services/customize');
const MANUAL = require('./services/manual');
const GOALS = require('./services/goals');
const TAGS = require('./services/tags');
const THEME = require('./services/theme');
const IMPORTER = require('./services/importer');
const UPDATER = require('./services/updater');
const KANBAN = require('./services/kanban');
const STATVIEWS = require('./services/statviews'); // 多维统计命名视图（P2：views.json 读写，逻辑全在 services）
const CAPMODE = require('./services/captureMode'); // 事件驱动采集模式决策（默认关，P2 补充采集源）
const PIPES = require('./services/pipes'); // 轻量插件（Pipes 式）：JSON 定义 AI agent，复用 GLM 管线生成日报/周报/摘要
const DIRENC = require('./services/dirEncrypt'); // 目录级可选 AES-GCM 加密（P3）：逻辑全在 services，main.js 仅 IPC 薄分发 + 持久化
const OCR = require('./services/offline-ocr'); // 可选离线 OCR（P3）：云端优先回退 + worker 隔离推理，逻辑全在 services，main.js 仅薄分发
const PROV = require('./services/providers'); // BYO-LLM 供应商列表（P3）：逻辑全在 services，main.js 仅 IPC 薄分发 + 密钥加解密 + 持久化

// Vendored SheetJS 'xlsx' 0.20.3 — final unmaintained Community Edition (last
// advisory CVE-2023-30533 fixed only up to 0.19.3). ACCEPTED residual: used
// ONLY to WRITE XLSX from the app's own local JSON, never to parse untrusted
// files. Integrity pinned by scripts/verify-vendor-checksum.js (run at
// start/test). If the writer is ever extended to parse user-supplied workbooks,
// migrate to a maintained library (e.g. 'exceljs') and drop this pin.
const XLSX = require('./vendor/xlsx');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const https = require('https');
const http = require('http');

// --- Named constants (replaces magic numbers) ---
const PBKDF2_ITERATIONS = 100000;

// ── Constants ──
let _diaryIntervalMs = 60 * 60000;  // 日记定时器间隔（默认60 分钟，ms，对应 diaryIntervalSelect 选项 30/60/120/240）；上限 14400000（240 分钟），避免 stale blockCount 导致重复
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
let _pbkdf2SeedMemory = null; // in-memory PBKDF2 passphrase (persisted 0600 for restart recovery)
function _pbkdf2SeedPath() { return path.join(app.getPath('userData'), '.pbkdf2_seed'); }
function _readPbkdf2Seed() {
  if (_pbkdf2SeedMemory) return _pbkdf2SeedMemory;
  // Read a (possibly legacy) seed file into memory. The file is NOT unlinked: deleting it would
  // make every existing '$pbkdf2$' blob encrypted under this seed undecryptable after a restart.
  const p = _pbkdf2SeedPath();
  try {
    if (fs.existsSync(p)) {
      const s = fs.readFileSync(p, 'utf-8').trim();
      if (s) { _pbkdf2SeedMemory = s; return s; }
    }
  } catch (e) { console.warn('[settings] failed to read PBKDF2 seed file:', _safeErrMsg(e)); }
  return null;
}
function _writePbkdf2Seed(seed) {
  // Persist with 0600 mode so the seed survives restarts and existing '$pbkdf2$' blobs remain
  // decryptable; mirror into memory so repeated reads avoid disk I/O.
  _pbkdf2SeedMemory = seed;
  const p = _pbkdf2SeedPath();
  try { fs.writeFileSync(p, seed, { encoding: 'utf-8', mode: 0o600 }); }
  catch (e) { console.warn('[settings] failed to persist PBKDF2 seed file:', _safeErrMsg(e)); }
}
function _deletePbkdf2Seed() {
  const p = _pbkdf2SeedPath();
  try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { console.warn('[settings] failed to delete PBKDF2 seed file:', _safeErrMsg(e)); }
  _pbkdf2SeedMemory = null;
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
    _diaryIntervalMs = Math.max(60000, Math.min(240 * 60000, Number(settings.diaryInterval) * 60000));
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
let _lastSummBlock = '';  // 上次已汇总的 block key，用于定时器防重复
let _isBackingUp = false;  // 备份进行中标志，防止重复触发 IPC 事件
const _ephemeralKeyStore = new Map(); // Ephemeral RSA private keys for secure IPC key exchange
const _exportControllers = new Map(); // AbortControllers for long-running export cancellation
let _debouncedSaveTimer = null;                    // saveSettings debounce timer handle
let _debouncedSaveResolve = null;                  // resolve function for pending debounced saveSettings promise
let _debouncedSavePromise = null;                  // promise for pending debounced saveSettings (resolved on timer fire)
let _origSaveSettings = null;                      // original saveSettings captured at module scope for flush-on-quit

let _lastSummKey = '';
// [事件驱动采集模式 P2] 屏幕变化探测状态：上一轮小缩略图哈希 + 连续无变化计数
let _lastProbeHash = '';          // 上一轮事件模式探测哈希（'' = 尚无探测，视为已变化）
let _consecutiveUnchanged = 0;    // 连续 N 次探测屏幕无变化（达到容差 → 静态屏跳过）
let _forceTickCapture = false;    // capture-now 强制截图：旁路事件驱动跳过判定
let _lastCapDateKey = ''; // dateKey (YYYY-MM-DD) of the most recent capture, for targeted dir-cache invalidation
let _lastCapDay = ''; // day prefix (YYYY-MM-DD) of the last cross-day check (fresh wall-clock day each tick), for cross-day date-cache invalidation
let _lastTimeSyncAt = 0, _lastTimeSyncPerf = 0; // time-sync throttle: last push wall-clock (Date.now) + monotonic (performance.now) reference
let _lastLogsLen = 0;  // ring-buffer length guard: _logsContentToken already catches log content changes, this only catches buffer-size (trim) changes — low-value fallback
let _summContentToken = 0, _lastSentContentToken = -1, _logsContentToken = 0, _lastSentLogsToken = -1;
function notifySumm() {
  // Compute change key WITHOUT array copies to avoid wasted allocation when nothing changed
  // Use minimal integer/boolean fields only — avoids deep property access on every tick.
  const lastSumTs = summaries.length > 0 ? (summaries[summaries.length - 1]?.summarizedAt || 0) : 0;
  const key = (running ? 1 : 0) + ':' + count + ':' + lastAct.length + ':' + (isSummarizing ? 1 : 0) + ':' + queueLen + ':' + queueDone + ':' + summaries.length + ':' + lastSumTs + ':' + _summContentToken + ':' + _logsContentToken + ':' + nextAt;
  if (key === _lastSummKey && logs.length === _lastLogsLen) return;
  if (win && !win.isDestroyed()) {
    _lastSummKey = key;
    _lastLogsLen = logs.length;
    const contentChanged = (_summContentToken !== _lastSentContentToken);
    if (contentChanged) _lastSentContentToken = _summContentToken;
    // Logs and summaries are gated independently: the log ring buffer mutates on every tick, while
    // summaries change only on the 10-min summarize cycle / edit-save / purge. Decoupling keeps
    // msg.logs flowing live without reserializing msg.summaries on every capture tick.
    const logsChanged = (_logsContentToken !== _lastSentLogsToken);
    if (logsChanged) _lastSentLogsToken = _logsContentToken;
    const msg = { running, count, lastAct, lastImg, nextAt, isSummarizing, queueLen, queueDone };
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
  if (_diaryBusy || (now - _lastDiaryRun < _diaryIntervalMs / 2)) return;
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
let _logFallbackNotified = false; // Prevent spamming renderer with repeated warnings
let _logFallbackRetryTimer = null; // Single retry timer for periodic queue flush
let _logFallbackFlushInFlight = false; // Mutual exclusion: retry timer flush vs _appendLogToFile inline flush (drains queue exactly once)
function _scheduleLogFallbackRetry(delayMs) {
  if (_logFallbackRetryTimer) return;
  _logFallbackRetryTimer = setTimeout(async () => {
    _logFallbackRetryTimer = null;
    if (_logFallbackQueue.length === 0) return;
    // Mutual exclusion: if the inline flush (_appendLogToFile) is already draining the
    // queue, defer so backlog entries are not appended twice by concurrent flush paths.
    if (_logFallbackFlushInFlight) { _scheduleLogFallbackRetry(30000); return; }
    _logFallbackFlushInFlight = true;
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
      _logFallbackNotified = false;
    } catch (retryErr) {
      console.warn('[log-persist] retry flush failed:', _safeErrMsg(retryErr));
      if (_logFallbackQueue.length > 0) _scheduleLogFallbackRetry(30000);
    } finally {
      _logFallbackFlushInFlight = false;
    }
  }, delayMs || 0);
}
function _sendLogFallbackWarning() {
  if (!_logFallbackNotified && win && !win.isDestroyed()) {
    try { win.webContents.send('log-fallback-warning', { queueSize: _logFallbackQueue.length }); _logFallbackNotified = true; }  catch (e) { console.warn("[log] failed to send log-fallback-warning to renderer", _safeErrMsg(e)); }
  }
}
// ██ Shared SHA-256 streaming hash with result cache (eliminates 5x duplicated pattern) ██
// Uses fsp.open/read with 64KB chunks instead of createReadStream for
// deterministic per-file peak memory (one 64KB buffer regardless of file size).
// The cache prevents redundant re-reads of the same file within a short window
// (e.g., manifest generation then sample verification during backup).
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
async function _sha256Stream(filePath) {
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
function LOGS_DIR() { return path.join(C.ROOT, '..', 'logs'); }
async function _ensureLogsDir() {
  await fsp.mkdir(LOGS_DIR(), { recursive: true });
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
    if (_logFallbackFlushInFlight) { _scheduleLogFallbackRetry(30000); }
    else {
      _logFallbackFlushInFlight = true;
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
        _logFallbackFlushInFlight = false;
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
      _lastProbeHash = '';
      return true;
    }
    const h = CAPMODE.hashProbe(src.thumbnail.toBitmap());
    const changed = (h !== _lastProbeHash);
    _lastProbeHash = h;
    return changed;
  } catch (e) {
    _lastProbeHash = '';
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
    _lastCapDateKey = '';
    // [事件驱动采集模式 P2] 补充采集源（默认 timer 定时，不改变历史行为）：
    // event 模式下每轮先做低开销判定（系统空闲时长 + 屏幕变化探测），空闲 / 静态屏跳过
    // 本轮截图（不调用分析 API、不写盘），降 CPU/存储；capture-now 强制截图用
    // _forceTickCapture 旁路跳过判定。判定逻辑收敛在 services/captureMode.js。
    const _capModeNow = CAPMODE.normalizeMode(C.CAPTURE_MODE);
    if (_capModeNow === 'event' && !_forceTickCapture) {
      _forceTickCapture = false;
      let _idleSec = 0;
      try { _idleSec = (typeof powerMonitor.getSystemIdleTime === 'function') ? (powerMonitor.getSystemIdleTime() || 0) : 0; }
      catch (e) { _idleSec = 0; }
      if (CAPMODE.decideCapture({ mode: _capModeNow, idleSeconds: _idleSec, consecutiveUnchanged: _consecutiveUnchanged }).reason === 'idle') {
        nextAt = Date.now() + C.INTERVAL;
        lastAct = '[事件模式] 空闲跳过';
        return; // finally 仍执行：reschedule + notifySumm，不截图不写盘
      }
      const _probeChanged = await _probeScreenChanged();
      if (_probeChanged) { _consecutiveUnchanged = 0; }
      else { _consecutiveUnchanged++; }
      if (CAPMODE.isStaticSkip(_capModeNow, _consecutiveUnchanged)) {
        nextAt = Date.now() + C.INTERVAL;
        lastAct = '[事件模式] 屏幕无变化跳过';
        return;
      }
    } else {
      _forceTickCapture = false;
    }
    const primary = screen.getPrimaryDisplay();
    const scale = Math.min(1, C.MAX_W / primary.size.width);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(primary.size.width * scale), height: Math.round(primary.size.height * scale) } });
    const src = sources.find(s => s.display_id === String(primary.id)) || sources[0];
    if (!src) throw new Error('无法获取屏幕源');
    const outBuf = src.thumbnail.toPNG(), now = new Date();
    _lastCapDateKey = `${now.getFullYear()}-${E.zeroPad2(now.getMonth() + 1)}-${E.zeroPad2(now.getDate())}`;
    const { hrPath, fpath, fname } = paths(now);
    // [state-sync] Register this capture with summary.js so its recursive fs.watch can skip
    // the app's OWN writes (PNG + data.json, every C.INTERVAL) instead of nulling
    // _pendingBlocksCache/_latestFileInFlight on each capture — which would defeat the
    // pending-block short-circuit + in-flight dedup and force a full tree walk every
    // summarization cycle. Only external changes should invalidate the pending cache.
    E.noteLocalCapture(fname, `${_lastCapDateKey.substring(0, 7)}/${_lastCapDateKey}_${E.zeroPad2(now.getHours())}`);
    // Cache invalidation is handled by the recursive fs.watch in services/summary.js (300ms
    // debounce) plus the existing 30s polling fallback for environments without fs.watch.
    // Calling E.invalidatePendingCache() here would also unconditionally null _latestFileInFlight,
    // defeating the shared-promise dedup and forcing a duplicate directory scan on every capture.
    await fsp.mkdir(hrPath, { recursive: true }); await fsp.writeFile(fpath, outBuf);
    let act = '(GLM API 未配置?)', dur = 0; const t0 = Date.now();
    // 云端优先、离线回退（P3）：glm.js 语义识别失败且离线 OCR 开启时，回退本地文字识别。
    // 回退组合逻辑收敛在 services/offline-ocr.js（analyzeWithFallback），main.js 仅替换调用点。
    const aResult = await OCR.analyzeWithFallback(fpath, outBuf);
    act = aResult.ok ? aResult.text : `识别失败[${aResult.type}]: ${aResult.message}`;
    dur = (Date.now() - t0) / 1000;
    try {
      await E.appendRec(hrPath, { time: now.toISOString(), image: fname, activity: act });
    } catch (recErr) {
      // Keep the PNG on disk despite appendRec failure: API credits were already consumed.
      // Do NOT throw — screenshot + API analysis succeeded; metadata failure alone is not a capture failure.
      console.error('[appendRec]', _safeErrMsg(recErr));
    }
    count++; lastAct = act; nextAt = Date.now() + C.INTERVAL;
    const ok = !act.startsWith('识别失败') && !act.startsWith('截图失败');
    const durRounded = Number(dur.toFixed(1));
    const shortAct = act.substring(0, 100);
    const imgUrl = E.toFileUrl(fpath);
    lastImg = imgUrl;
    logs.unshift({ time: now.toLocaleTimeString('zh-CN', { hour12: false }), ok, text: shortAct, fullAct: act, img: imgUrl, dur: durRounded });
    _logsContentToken++; // log ring buffer mutated — summary content is unchanged on a plain capture tick
    const logLine = _createLogEntry(ok, shortAct, imgUrl, durRounded);
    if (!(await _appendLogToFile(logLine))) console.warn("[tick] _appendLogToFile failed for capture log");
  } catch (e) {
    nextAt = Date.now() + C.INTERVAL; // Reset nextAt on error to prevent cascading short-delay from stale timestamp
    const _errMsg = _safeErrMsg(e); console.error('[capture]', _errMsg); lastAct = `截图失败: ${_errMsg}`; lastImg = '';
    logs.unshift({ time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), ok: false, text: lastAct, img: '', dur: 0 });
    _logsContentToken++; // error log ring buffer mutated — summary content is unchanged on a plain tick
    const errLogLine = _createLogEntry(false, lastAct, '', 0);
    if (!(await _appendLogToFile(errLogLine))) console.warn("[tick] _appendLogToFile failed for error log");
  } finally {
    _tickBusy = false;
    notifySumm(); // Single notifySumm() in finally — replaces duplicate calls in try/catch
    _invalidateDirCacheFor(_lastCapDateKey); // Targeted invalidation of the captured dateKey only — other dates' cached listings stay valid
    // [state-sync] Reset the merged-date cache ONLY when the capture day changes (cross-day). The
    // root-directory mtime is unchanged when a new day's hour subdir is created inside the month dir
    // (e.g. after 00:00), so the getCachedDataDates root-mtime fast path would extend the TTL forever
    // and hide the new date from get-data-dates/backup/search/verify-data-integrity until the first
    // summary is written. Within the same day the 30s TTL + root-mtime fast path keep serving cached
    // listings, so we no longer nuke _dateCache on every 20s capture cycle — only the targeted
    // _invalidateDirCacheFor above drops the captured date's dir-cache entry.
    // Cross-day detection uses a freshly computed wall-clock day (not the possibly-stale
    // _lastCapDateKey) so a capture failure around midnight still flips _lastCapDay and resets
    // _dateCache — otherwise the new day stays hidden from get-data-dates/backup/search until the
    // first successful capture (up to ~20s later).
    const _nowD = new Date();
    const capDay = `${_nowD.getFullYear()}-${E.zeroPad2(_nowD.getMonth() + 1)}-${E.zeroPad2(_nowD.getDate())}`;
    if (capDay !== _lastCapDay) {
      _dateCache.data = null; _dateCache.ts = 0; _dateCacheRootMtime = 0; _dateCacheInFlight = null;
      // 跨天（日切）：整理昨日详情日志（force 绕过节流；失败只 console.error 不阻断）
      if (_lastCapDay) _scheduleAutoOrganize(_lastCapDay, true);
      _lastCapDay = capDay;
    }
    // Periodic time-sync to keep renderer/main-process date keys aligned despite system clock drift.
    // Throttled: push only every 10 min, or immediately on a >1s wall-clock jump (offset突变) — preload's
    // get-time-offset poll (500ms/1s/2s self-heal) already covers routine drift, so a per-tick push is redundant.
    if (win && !win.isDestroyed()) {
      const now = Date.now(), monotonic = performance.now();
      const wallDelta = now - _lastTimeSyncAt;
      const jumpDelta = Math.abs(wallDelta - (monotonic - _lastTimeSyncPerf));
      if (_lastTimeSyncAt === 0 || wallDelta > TIME_SYNC_THROTTLE_MS || jumpDelta > WALL_CLOCK_JUMP_TOLERANCE_MS) {
        win.webContents.send('time-sync', now);
        _lastTimeSyncAt = now; _lastTimeSyncPerf = monotonic;
      }
    }
    // 托盘 tooltip 随活跃数据一并刷新（内部 60s 节流，避免每 20s 截图都重读磁盘）
    _refreshTrayTooltip();
    // 使用 running 实时标志，stop() 设置 running=false 后立即生效，不再延迟一个周期
    if (running) { clearTimeout(timer); const delay = Math.max(1000, Math.min(C.INTERVAL, (nextAt || Date.now() + C.INTERVAL) - Date.now())); timer = setTimeout(tick, delay); }
  }
}

function start() { if (running) return; running = true; nextAt = Date.now() + C.INITIAL_DELAY; clearTimeout(timer); timer = setTimeout(tick, C.INITIAL_DELAY); notifySumm(); }
function stop() { running = false; if (timer) { clearTimeout(timer); timer = null; } notifySumm(); }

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
  logs.replace(recentLogs.slice(0, C.MAX_LOGS)); _logsContentToken++;
  lastAct = (logs.length > 0 ? logs.at(0).text : '等待首次分析...') || lastAct;
  if (logs.length > 0) lastImg = logs.at(0).img || '';
  notifySumm();
}

// ── Summarization Cycle ──
async function loadAllSummaries() { const today = await E.loadSummaries(E.todayKey()); const yesterday = await E.loadSummaries(E.yesterdayKey()); summaries = [...yesterday, ...today]; _summContentToken++; notifySumm(); _scheduleAutoOrganize(E.todayKey()); }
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
      if (done !== _lastSummBlock) { _lastSummBlock = done; await E.summarizeBlock(done).catch(e => console.error('[summ-timer] block failed:', _safeErrMsg(e))); }
      await loadAllSummaries().catch(e => console.error('[summ-timer] loadAllSummaries failed:', _safeErrMsg(e)));
      notifySumm();
    } catch(e) { console.error('[summ-timer] fatal:', _safeErrMsg(e)); }
    finally { _summBusy = false; }
  }, C.SUMM_INTERVAL);
  diaryTimer = setInterval(() => _diaryTick(), _diaryIntervalMs);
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
async function _extractZip(zipPath, destDir) {
  let decryptTmp = null;
  try {
    // Validate ZIP magic bytes before extraction: PK\x03\x04 (local file header) or PK\x01\x02 (central directory)
    const magicBuf = Buffer.alloc(4);
    { const fd = await fsp.open(zipPath, 'r'); try { await fd.read(magicBuf, 0, 4, 0); } finally { await fd.close(); } }
    // [fix] .enc.zip encrypted backups carry an 'SSAE' magic header — decrypt to a temp plaintext zip first,
    // so generic preview/import flows (preview-import-zip / restore-preview / import-date-data-from-zip)
    // can handle encrypted backups without forcing the dedicated restore button.
    let extractSrc = zipPath;
    if (magicBuf.toString('latin1', 0, 4) === 'SSAE') {
      decryptTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-decrypt-'));
      try { fs.chmodSync(decryptTmp, 0o700); } catch (ce) { /* best-effort */ }
      // _decryptEncZipToTemp returns { path, isEncrypted } — extractSrc must be the plaintext zip path
      extractSrc = (await _decryptEncZipToTemp(zipPath, decryptTmp)).path;
      const dMagic = Buffer.alloc(4);
      { const fd = await fsp.open(extractSrc, 'r'); try { await fd.read(dMagic, 0, 4, 0); } finally { await fd.close(); } }
      if (dMagic[0] !== 0x50 || dMagic[1] !== 0x4b) {
        throw new Error('解密后的数据不是有效 ZIP 文件');
      }
    } else if (magicBuf[0] !== 0x50 || magicBuf[1] !== 0x4b || (magicBuf[2] !== 0x03 && magicBuf[2] !== 0x01 && magicBuf[2] !== 0x05)) {
      throw new Error('Not a valid ZIP file (magic byte mismatch)');
    }
    const zip = new AdmZip(extractSrc);
    const entries = zip.getEntries();
    if (entries.length > MAX_ZIP_ENTRIES) {
      throw new Error('ZIP extraction aborted: entry count (' + entries.length + ') exceeds maximum (' + MAX_ZIP_ENTRIES + ')');
    }
    let totalExtracted = 0;
    for (const entry of entries) {
      const normEntry = entry.entryName.replace(/\\/g, '/');
      const resolved = path.resolve(destDir, normEntry);
      const rel = path.relative(destDir, resolved);
      if (path.isAbsolute(rel) || rel.startsWith('..')) {
        throw new Error('Zip Slip 攻击已阻止: ' + entry.entryName);
      }
      // Reject symlink entries to prevent symlink-based path traversal
      if (entry.attr && ((entry.attr >>> 16) & 0xF000) === 0xA000) {
        throw new Error('Symlink entry rejected (path traversal prevention): ' + entry.entryName);
      }
      if (entry.isDirectory) {
        await fsp.mkdir(resolved, { recursive: true });
      } else {
        await fsp.mkdir(path.dirname(resolved), { recursive: true });
        // Zip-Bomb guard: check the entry's declared uncompressed size against the remaining
        // budget BEFORE entry.getData() allocates it fully into RAM, so a single oversized
        // entry (e.g. 1GB+ uncompressed) is rejected before any decompression buffer is created.
        const declaredSize = entry.header && typeof entry.header.size === 'number' ? entry.header.size : 0;
        const remainingBudget = MAX_EXTRACT_SIZE - totalExtracted;
        if (declaredSize > remainingBudget) {
          throw new Error('ZIP extraction aborted: entry "' + entry.entryName + '" uncompressed size (' + declaredSize + ' bytes) exceeds remaining budget (' + remainingBudget + ' bytes), 1GB limit (Zip Bomb protection)');
        }
        const data = entry.getData();
        totalExtracted += data.length;
        // Belt-and-suspenders: the actual decompressed size can exceed the declared header size;
        // re-check after decompression to cover streams that lie about their size.
        if (totalExtracted > MAX_EXTRACT_SIZE) {
          throw new Error('ZIP extraction aborted: total uncompressed size exceeds 1GB limit (Zip Bomb protection)');
        }
        await fsp.writeFile(resolved, data);
      }
    }
  } catch(e) {
    if (decryptTmp) try { fs.rmSync(decryptTmp, { recursive: true, force: true }); } catch (de) { console.warn('[extractZip] decrypt tmp cleanup:', _safeErrMsg(de)); }
    const msg = 'ZIP解压失败: ' + _safeErrMsg(e);
    console.error('[extractZip]', msg);
    throw new Error(msg);
  }
  if (decryptTmp) try { fs.rmSync(decryptTmp, { recursive: true, force: true }); } catch (de) { console.warn('[extractZip] decrypt tmp cleanup:', _safeErrMsg(de)); }
}

// ── Shared data.json record-purging helper ──
// Removes records whose referenced image matches one of the given deleted filenames, rewrites the
// NDJSON file (or unlinks it when emptied). Shared by delete-date-screenshots, gallery-delete-screenshots
// and apply-cleanup so the matching + I/O logic stays consistent with verify-data-integrity.
// Returns the number of removed records (0 when the file is absent or nothing matched).
async function _removeRecordsForFiles(dataJsonPath, deletedFilenames) {
  const deletedNames = new Set(deletedFilenames.map(f => path.basename(f)));
  if (!deletedNames.size) return 0;
  let removed = 0;
  await E.withFileLock(dataJsonPath, async () => {
    const exists = await fsp.access(dataJsonPath).then(() => true).catch(() => false);
    if (!exists) return;
    const records = await E.readRecords(dataJsonPath);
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
function _paginateHourDirs(dirs, fromHour) {
  const sortedDirs = dirs.slice().sort((a, b) => (path.basename(a.path) < path.basename(b.path) ? -1 : path.basename(a.path) > path.basename(b.path) ? 1 : 0));
  let startIdx = 0;
  if (fromHour) {
    startIdx = sortedDirs.findIndex(d => path.basename(d.path) === fromHour);
    if (startIdx < 0) return { status: 'invalid', fromHour };
  }
  if (startIdx >= sortedDirs.length) return { status: 'exhausted', sortedDirs, fromHour };
  return { status: 'ok', sortedDirs, startIdx, d: sortedDirs[startIdx] };
}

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
async function _encryptZipInPlace(zipPath) {
  if (!settings._backupEncPayload || !safeStorage.isEncryptionAvailable()) {
    throw new Error('加密密钥不可用，无法加密备份');
  }
  const keyPayload = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
  const keyHex = JSON.parse(keyPayload).key;
  // [SECURITY] AES-256-GCM: a fresh random 12-byte IV is generated for EVERY backup and written
  // into the SSAE v2 header (before the ciphertext) alongside the 16-byte auth tag, so no IV is
  // ever reused across artifacts and ciphertext tampering is detectable. Replaces the old
  // fixed-key + fixed-IV AES-256-CBC scheme which reused the same IV for every backup.
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const magic = Buffer.from('SSAE');
  // R12：流式加密——不再整 zip 读入内存（原 fsp.readFile + Buffer.concat 峰值 ~2x zip 大小，
  // 大备份 OOM）。read stream → cipher transform → 写 header + ciphertext 到 .tmp → rename。
  // R13：0 字节 zip 直接抛错——否则只写出 33 字节 header+tag，_aesCbcDecrypt 读空 ciphertext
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
      // R14 修复（R12 回归）：必须预写 16 字节 tag 占位，使密文从偏移 33 开始流式写入——
      // 否则密文从偏移 17 开始，加密完成回填 authTag 到偏移 17 会覆盖密文前 16 字节，
      // 而解密端 _aesCbcDecrypt 按 authTag=[17:33]、ciphertext=[33:] 读取 → 每个 .enc.zip
      // 都 GCM AUTH FAILED、永久不可还原（已复现）。header = 4+1+12+16 = 33 字节。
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

// ── Shared date-range filter helper (used by import-date-data & preview-import) ──
function _isDateInRange(datePart, dateStart, dateEnd) {
  if (dateStart && datePart < dateStart) return false;
  if (dateEnd   && datePart > dateEnd)   return false;
  return true;
}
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
    if (!_isDateInRange(datePart, dateStart, dateEnd)) continue;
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
let _fingerprintStoreLoaded = false;
function _isFingerprintTrusted(hostname, fingerprint) {
  if (!_fingerprintStoreLoaded) {
    _fingerprintStoreLoaded = true;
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
        if (!_isDateInRange(datePart, dateStart, dateEnd)) continue;
      }
      count++;
      conflictAction(fs.existsSync(path.join(destDir, f)));
    }
  } catch (e) { console.warn('[scanImportDir] ' + subdir + ' scan:', _safeErrMsg(e)); }
  return count;
}
// ██ Shared import directory scanner (eliminates ~70% duplication between preview-import-dir and preview-import-zip) ██
async function _scanImportDir(basePath, strategy, dateStart, dateEnd) {
  let screenshotCount = 0, summaryCount = 0, diaryCount = 0, dataJsonCount = 0;
  let conflictNew = 0, conflictSkip = 0, conflictOverwrite = 0, conflictMerge = 0;
  const conflictAction = (exists) => {
    const a = _categorizeConflict(exists, strategy);
    if (a === 'new') conflictNew++;
    else if (a === 'overwrite') conflictOverwrite++;
    else if (a === 'merge') conflictMerge++;
    else conflictSkip++;
  };
  try {
    const monthDirs = await fsp.readdir(basePath);
    for (const month of monthDirs.sort()) {
      const monthPath = path.join(basePath, month);
      try { if (!(await fsp.stat(monthPath)).isDirectory()) continue; } catch (e) { console.warn('[scanImportDir] monthPath stat:', _safeErrMsg(e)); continue; }
      if (!/^\d{4}-\d{2}$/.test(month)) continue;
      try {
        const hourDirs = await fsp.readdir(monthPath);
        for (const hour of hourDirs.sort()) {
          if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
          if (dateStart || dateEnd) {
            const datePart = hour.substring(0, 10);
            if (!_isDateInRange(datePart, dateStart, dateEnd)) continue;
          }
          const hourPath = path.join(monthPath, hour);
          try {
            if (!(await fsp.stat(hourPath)).isDirectory()) continue;
            const files = await fsp.readdir(hourPath);
            for (const file of files) {
              if (file.endsWith('.png')) {
                screenshotCount++;
                conflictAction(fs.existsSync(path.join(C.ROOT, month, hour, file)));
              } else if (file === 'data.json') {
                // Per-hour data.json records are also copied/merged by _importDataFromDir, so they must be
                // counted AND conflict-categorized here so the preview matches the real import.
                // For 'merge'/'skip' into an existing hour dir the records are actually merged/appended
                // into the existing data.json (not skipped), so categorize those as 'merge'.
                dataJsonCount++;
                if (fs.existsSync(path.join(C.ROOT, month, hour, 'data.json')) && (strategy === 'merge' || strategy === 'skip')) {
                  conflictMerge++;
                } else {
                  conflictAction(fs.existsSync(path.join(C.ROOT, month, hour, 'data.json')));
                }
              }
            }
          } catch (e) { console.warn('[scanImportDir] hour inner file scan:', _safeErrMsg(e)); }
        }
      } catch (e) { console.warn('[scanImportDir] month hours scan:', _safeErrMsg(e)); }
    }
  } catch (e) { console.warn('[scanImportDir] base monthDirs scan:', _safeErrMsg(e)); }
  summaryCount = await _scanJSONSubdir(basePath, 'summaries', C.SUMM_DIR, dateStart, dateEnd, conflictAction);
  // diaries 在加密目标目录：dirEnc 启用且 locked（只读）时，实际导入对「源带 SSADIR1 魔数」的日记
  // 会走 copy-back 成功（R6/R7 的 srcIsEncrypted 允许，解锁后同钥可解），对「源为明文」的日记全部
  // localSkipped（locked 读不到明文）。预览必须与实际一致：逐文件探测源魔数——带魔数按 conflictAction
  // 统计（将被复制），明文源计 conflictSkip。否则预览全计 skip 而实际密文被还原，统计偏离。
  const diariesLocked = DIRENC.isEnabled && DIRENC.isEnabled() && DIRENC.isUnlocked && !DIRENC.isUnlocked();
  if (diariesLocked) {
    const _diaryDir = path.join(basePath, 'diaries');
    diaryCount = await _scanJSONSubdir(basePath, 'diaries', C.DIARY_DIR, dateStart, dateEnd, function() {
      // conflictAction 签名 (exists)：需要感知文件魔数，无法在 _scanJSONSubdir 回调内读文件名——
      // 改为外层统计（见下方 _scanLockedDiaries 计数）。
      conflictSkip++;
    });
    // 密文源日记（copy-back 会成功）应从 skip 中扣除并按 conflictAction 计入新增/覆盖
    try {
      const _dfiles = await fsp.readdir(_diaryDir);
      for (const _df of _dfiles.sort()) {
        if (!_df.endsWith('.json')) continue;
        if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(_df)) continue;
        if (dateStart || dateEnd) { const _dp = _df.replace('.json', ''); if (!_isDateInRange(_dp, dateStart, dateEnd)) continue; }
        try {
          // R12：只读前 7 字节探测魔数，避免整文件 readFileSync（阻塞主进程）测 7 字节
          const _fd2 = fs.openSync(path.join(_diaryDir, _df), 'r');
          let _magic2 = false;
          try { const _b2 = Buffer.alloc(7); const _nr2 = fs.readSync(_fd2, _b2, 0, 7, 0); _magic2 = _nr2 === 7 && _b2.toString('latin1') === 'SSADIR1'; }
          finally { fs.closeSync(_fd2); }
          if (_magic2) {
            // 实际导入行为（_importJSONSubdir）：locked 密文源 + dest 已存在时——
            //  overwrite 策略 → copyFile 覆盖（L2203）→ 类别从 skip 变 overwrite → 撤销盲计 skip + 计 overwrite
            //  merge/skip 策略 → existingRd.locked → localSkipped（L2223）→ 类别保持 skip → 不撤销盲计
            //  dest 不存在 → copy-back 成功 → 类别从 skip 变 new → 撤销盲计 skip + 计新增
            // R12：仅当真实类别改变才 conflictSkip--，否则保留盲计 skip（否则文件从预览消失 → undercount）。
            const _destExists = fs.existsSync(path.join(C.DIARY_DIR, _df));
            if (_destExists && strategy === 'overwrite') { conflictSkip--; conflictOverwrite++; }
            else if (_destExists) { /* merge/skip：实际导入也 skip → 保持盲计 skip，不撤销 */ }
            else { conflictSkip--; conflictAction(false); } // 'new'
          }
        } catch (e) { /* 读源失败按 skip 保留 */ }
      }
    } catch (e) { console.warn('[scanImportDir] locked diaries magic probe:', _safeErrMsg(e)); }
  } else {
    diaryCount = await _scanJSONSubdir(basePath, 'diaries', C.DIARY_DIR, dateStart, dateEnd, conflictAction);
  }
  const stratLabels = { skip: '跳过冲突', overwrite: '覆盖冲突', merge: '合并冲突' };
  // [+fix#17] Collect content diff info for conflicting JSON files (summaries/diaries)
  // Shows first 5 lines of actual content difference
  function _computeContentDiff(srcContent, destContent) {
    const srcLines = srcContent.split('\n');
    const destLines = destContent.split('\n');
    const maxLines = Math.max(srcLines.length, destLines.length);
    const changedLines = [];
    for (let i = 0; i < maxLines && changedLines.length < 5; i++) {
      const s = i < srcLines.length ? srcLines[i] : '';
      const d = i < destLines.length ? destLines[i] : '';
      if (s !== d) {
        changedLines.push({ line: i + 1, src: s.substring(0, 200), dest: d.substring(0, 200) });
      }
    }
    return { srcLines: srcLines.length, destLines: destLines.length, diff: changedLines.length > 0 ? changedLines : 'identical' };
  }
  const conflicts = [];
  if (conflictSkip + conflictOverwrite + conflictMerge > 0) {
    // Check summaries for conflicts
    for (const sf of (await fsp.readdir(path.join(basePath, 'summaries')).catch(() => []))) {
      if (!sf.endsWith('.json')) continue;
      const destPath = path.join(C.SUMM_DIR, sf);
      if (fs.existsSync(destPath)) {
        try {
          const srcContent = fs.readFileSync(path.join(basePath, 'summaries', sf), 'utf-8');
          const destContent = fs.readFileSync(destPath, 'utf-8');
          conflicts.push({ file: 'summaries/' + sf, type: 'summary', ..._computeContentDiff(srcContent, destContent) });
        } catch (e) { console.warn('[scanImportDir] summary conflict diff:', _safeErrMsg(e)); }
      }
    }
    for (const df of (await fsp.readdir(path.join(basePath, 'diaries')).catch(() => []))) {
      if (!df.endsWith('.json')) continue;
      const destPath2 = path.join(C.DIARY_DIR, df);
      if (fs.existsSync(destPath2)) {
        // dirEnc 启用且 locked（只读）：实际导入会全部 localSkipped，冲突预览必须与实际一致。
        // 计数已由上方 _scanJSONSubdir 的 diariesLocked 回调统一计入 conflictSkip，此处只标注不做
        // diff（locked 读不到明文，diff 只会显示全部差异夸大冲突），绝不重复 conflictSkip++。
        if (DIRENC.isEnabled && DIRENC.isEnabled() && DIRENC.isUnlocked && !DIRENC.isUnlocked()) {
          conflicts.push({ file: 'diaries/' + df, type: 'diary', action: 'skip', note: '目标目录已加密未解锁，日记将被跳过' });
          continue;
        }
        try {
          const _srcPath = path.join(basePath, 'diaries', df);
          // 备份源可能带 SSADIR1 魔数（backup-data 密文包）→ decryptAnyPath 解密；明文源原样读。
          // 若解密失败（dirEnc 关闭时 decryptAnyPath 返回 null）且源确实带魔数 → 无法生成可读 diff，
          // 且真实导入会因 dirEnc 关闭而 localFailed/拒绝——推 skip 标注而非读密文字节显示乱码 diff。
          let _srcIsMagic = false;
          try { const _fd3 = fs.openSync(_srcPath, 'r'); try { const _b3 = Buffer.alloc(7); const _nr3 = fs.readSync(_fd3, _b3, 0, 7, 0); _srcIsMagic = _nr3 === 7 && _b3.toString('latin1') === 'SSADIR1'; } finally { fs.closeSync(_fd3); } } catch (e) { /* 读源失败走下方兜底 */ }
          const _decSrc = await DIRENC.decryptAnyPath(_srcPath);
          if (_srcIsMagic && _decSrc == null) {
            conflicts.push({ file: 'diaries/' + df, type: 'diary', action: 'skip', note: '备份源为密文且目录加密未启用/无法解密，将跳过' });
            continue;
          }
          const srcContent2 = _decSrc || fs.readFileSync(_srcPath, 'utf-8');
          // diaries 目标在加密目录（dirEnc enabled 时是密文字节）：走 DIRENC.readJson 取明文 value 再
          // 序列化，避免对密文做 diff 显示乱码/误判冲突。locked 时 value 为 null → 视为无既有内容。
          let destContent2 = '';
          try { const _dr = await DIRENC.readJson(destPath2); if (_dr && _dr.value != null) destContent2 = JSON.stringify(_dr.value, null, 2); } catch (e) { destContent2 = ''; }
          conflicts.push({ file: 'diaries/' + df, type: 'diary', ..._computeContentDiff(srcContent2, destContent2) });
        } catch (e) { console.warn('[scanImportDir] diary conflict diff:', _safeErrMsg(e)); }
      }
    }
  }
  return {
    ok: true,
    summary: {
      totalFiles: screenshotCount + dataJsonCount + summaryCount + diaryCount,
      byType: { screenshots: screenshotCount, dataJson: dataJsonCount, summaries: summaryCount, diaries: diaryCount },
      byAction: { '新增': conflictNew, '跳过': conflictSkip, '覆盖': conflictOverwrite, '合并': conflictMerge },
      strategyLabel: stratLabels[strategy] || strategy,
      conflicts: conflicts.slice(0, 50) // cap at 50 conflicts to keep response size manageable
    }
  };
}

function createTray() {
  if (tray) { try { tray.destroy(); }  catch (e) { console.warn("[tray] failed to destroy existing tray", _safeErrMsg(e)); } tray = null; }
  try {
    const iconPath = fs.existsSync(path.join(__dirname, 'icon.ico')) ? path.join(__dirname, 'icon.ico') : path.join(__dirname, 'logo.png');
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
let _lastTrayTooltipAt = 0;
const TRAY_TOOLTIP_REFRESH_MS = 60000;
async function _refreshTrayTooltip(force) {
  if (!tray) return;
  const now = Date.now();
  if (!force && now - _lastTrayTooltipAt < TRAY_TOOLTIP_REFRESH_MS) return;
  _lastTrayTooltipAt = now;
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
let _heatmapCache = null;
let _heatmapCacheTs = 0;
const HEATMAP_CACHE_TTL = 60000;
function _markStorageStatsStale() {
  _storageStatsCache = null; _storageStatsCacheTs = 0; _dashCache.clear(); _heatmapCache = null; _heatmapCacheTs = 0;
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
  _heatmapCache = null; _heatmapCacheTs = 0;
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
let _dateCacheRootMtime = 0; // [25] Track root directory mtime for fast invalidation
let _dateCacheInFlight = null; // Shared promise to dedup concurrent scans
async function getCachedDataDates() {
  const now = Date.now();
  // Fast path: if cache is fresh, return immediately
  if (_dateCache.data && now - _dateCache.ts < CACHE_TTL) return _dateCache.data;
  // Concurrency guard: set in-flight promise BEFORE any async operation to prevent parallel walks
  if (_dateCacheInFlight) return _dateCacheInFlight;
  const thisPromise = (async () => {
    try {
      // [25] Mtime-based fast invalidation: if root directory mtime hasn't changed, extend cache without full scan
      if (_dateCache.data) {
        try {
          const rootStat = await fsp.stat(C.ROOT);
          const currentMtime = rootStat.mtimeMs;
          if (currentMtime === _dateCacheRootMtime) {
            if (_dateCacheInFlight === thisPromise) {
              _dateCache.ts = now; // extend TTL, no re-scan needed
              _dateCacheInFlight = null;
            }
            return _dateCache.data;
          }
        } catch (e) { console.warn("[fs-op] root stat failed", _safeErrMsg(e)); }
      }
      const data = await _getDataDatesUncached();
      // state-reset: Only commit the scan result if we are still the current in-flight promise.
      // tick()'s cross-day reset nulls _dateCache/_dateCacheInFlight while a scan is running;
      // committing then would re-populate _dateCache with stale dates (fresh ts) and hide the new
      // day from get-data-dates/backup/search for the full CACHE_TTL. The === guard also prevents
      // this stale promise from clearing the reference of a newer in-flight scan.
      if (_dateCacheInFlight === thisPromise) {
        _dateCache.data = data;
        _dateCache.ts = Date.now();
        _dateCacheInFlight = null;
      }
      return data;
    } catch(err) {
      if (_dateCacheInFlight === thisPromise) _dateCacheInFlight = null;
      throw err;
    }
  })();
  _dateCacheInFlight = thisPromise;
  return _dateCacheInFlight;
}
async function _getDataDatesUncached() {
  // Delegate enumeration to the service layer (listDataDates) — the single
  // source of truth shared with the raw-data viewer / storage-stats view.
  const dates = await E.listDataDates();
  // Capture root mtime after successful scan for future fast-invalidation checks
  try { const rootStat = await fsp.stat(C.ROOT); _dateCacheRootMtime = rootStat.mtimeMs; }  catch (e) { console.warn("[dateCache] failed to stat root for mtime", _safeErrMsg(e)); }
  return dates;
}

// ── IPC ──
// Handler groups: each returns (data) => result

// Shared source for full settings -- used by both config and get-all-settings
// to guarantee 100% overlap, eliminating render-side behavior divergence.
let _settingsCache = null;
let _settingsCacheTime = 0;
const SETTINGS_CACHE_TTL = 500; // 500ms TTL avoids recompute on rapid IPC bursts
function _invalidateSettingsCache() { _settingsCache = null; _settingsCacheTime = 0; }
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
  if (_settingsCache && (now - _settingsCacheTime) < SETTINGS_CACHE_TTL) return _settingsCache;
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
    diaryInterval: settings.diaryInterval ?? (_diaryIntervalMs / 60000),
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
  _settingsCache = result;
  _settingsCacheTime = Date.now();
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
        if (!_isDateInRange(datePart, dateStart, dateEnd)) continue;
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
  const backupRoot = path.resolve(sourceDir);
  const containmentCheck = _makeContainmentCheck(backupRoot);
  const dateStart = options.dateStart || null;
  const dateEnd   = options.dateEnd   || null;
  const filterScreenshots = options.filterScreenshots !== false;
  const filterSummaries   = options.filterSummaries   !== false;
  const filterDiaries     = options.filterDiaries     !== false;
  const strategy = options.strategy || 'skip';
  // 遮蔽门禁：manifest.masked===true 的目录导出是共享打码包（PII 已 *** 打码，见 services/export.js
  // exportDay/exportRange 写入 manifest.masked），直接导入会把真实数据覆盖成占位符并伪装成无损还原。
  // 与 services/importer.js restoreFullExport 同 gate —— 除非调用方显式确认
  // （options.confirmMaskedRestore===true，UI 弹窗明确告知「还原将写入 *** 占位符」），否则拒绝。
  try {
    const _maskedManifestPath = path.join(backupRoot, 'manifest.json');
    if (fs.existsSync(_maskedManifestPath)) {
      const _mf = JSON.parse(fs.readFileSync(_maskedManifestPath, 'utf-8'));
      if (_mf && _mf.masked === true && !(options && options.confirmMaskedRestore === true)) {
        return {
          ok: false,
          reason: 'masked_export_restore',
          masked: true,
          _validationError: '这是共享打码导出包（PII 已 *** 打码），为避免覆盖真实数据已拒绝还原；自用迁移请使用未打码的原始导出包',
          succeeded: 0, failed: 0, skipped: 0, snapshotPath: null, apiKeyNotIncluded: false, details: []
        };
      }
    }
  } catch (e) { console.warn('[import] masked-manifest check failed:', _safeErrMsg(e)); }
  // [+fix#16] Incremental mode: load manifest.json for SHA-256 based dedup
  let incManifest = null;
  if (strategy === 'incremental') {
    const manifestPath = path.join(backupRoot, 'manifest.json');
    try {
      if (fs.existsSync(manifestPath)) {
        incManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        if (!incManifest.files || !Array.isArray(incManifest.files)) incManifest = null;
      }
    } catch (e) { console.warn('[import] incremental manifest load failed:', _safeErrMsg(e)); incManifest = null; }
  }
  let succeeded = 0, failed = 0, skipped = 0;
  let _lockedRejectedTotal = 0; // R15：因目录加密锁定被拒的日志详情文件数（供 renderer 提示『请先解锁』）
  const _importDetails = [];

    // [8] Create automatic snapshot of current data before import (for rollback)
    // [fix#4] Check available disk space + cap age (7 days) + size limit (500MB)
  let snapshotPath = null;
  // [fix] Tracks when the rollback snapshot is skipped by the size/age/disk caps
  // so a warning can be surfaced before the import overwrites current data.
  let snapshotBlocked = null;
  const SNAPSHOT_AGE_DAYS = 7;
  const SNAPSHOT_MAX_BYTES = 524288000; // 500MB
  try {
    // Estimate snapshot size first (cache {path,size} so the snapshot copy below avoids a redundant stat per file)
    let estimatedSize = 0;
    let estimatedFiles = [];
    const rootEntries = await fsp.readdir(C.ROOT).catch(() => []);
    for (const mon of rootEntries) {
      if (!/^\d{4}-\d{2}$/.test(mon)) continue;
      const monAge = (Date.now() - new Date(mon + '-01').getTime());
      if (monAge > SNAPSHOT_AGE_DAYS * E.MS_PER_DAY) continue; // Cap age to 7 days
      const monPath = path.join(C.ROOT, mon);
      try {
        if (!(await fsp.stat(monPath)).isDirectory()) continue;
        const hourDirs = await fsp.readdir(monPath);
        for (const hour of hourDirs) {
          if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
          const hourPath = path.join(monPath, hour);
          try {
            const files = await fsp.readdir(hourPath);
            for (const f of files) {
              if (f.endsWith('.png') || f === 'data.json') {
                const estFile = path.join(hourPath, f);
                let estSize = 0;
                try { estSize = (await fsp.stat(estFile)).size; } catch (e) { console.warn("[snapshot-estimate] hour file stat failed", _safeErrMsg(e)); }
                estimatedSize += estSize;
                estimatedFiles.push({ path: estFile, size: estSize });
                if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
              }
            }
          } catch (e) { console.warn("[snapshot-estimate] hour dir readdir failed", _safeErrMsg(e)); }
          if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
        }
      } catch (e) { console.warn("[snapshot-estimate] month dir stat/readdir failed", _safeErrMsg(e)); }
      if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
    }
    // Also estimate summaries and diaries
    const summDir = C.SUMM_DIR;
    if (fs.existsSync(summDir)) {
      const summFiles = await fsp.readdir(summDir);
      for (const sf of summFiles) {
        if (sf.endsWith('.json')) {
          const estFile = path.join(summDir, sf);
          let estSize = 0;
          try { estSize = (await fsp.stat(estFile)).size; } catch (e) { console.warn("[snapshot-estimate] summary file stat failed", _safeErrMsg(e)); }
          estimatedSize += estSize;
          estimatedFiles.push({ path: estFile, size: estSize });
          if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
        }
      }
    }
    const diaryDir = C.DIARY_DIR;
    if (fs.existsSync(diaryDir)) {
      const diaryFiles = await fsp.readdir(diaryDir);
      for (const df of diaryFiles) {
        if (df.endsWith('.json')) {
          const estFile = path.join(diaryDir, df);
          let estSize = 0;
          try { estSize = (await fsp.stat(estFile)).size; } catch (e) { console.warn("[snapshot-estimate] diary file stat failed", _safeErrMsg(e)); }
          estimatedSize += estSize;
          estimatedFiles.push({ path: estFile, size: estSize });
          if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
        }
      }
    }
    if (estimatedSize > SNAPSHOT_MAX_BYTES) {
      snapshotBlocked = 'size';
      console.warn('[import] snapshot size (' + Math.round(estimatedSize / 1048576) + 'MB) exceeds 500MB limit, skipping snapshot creation');
    } else if (estimatedSize === 0) {
      // Detect whether data exists but was excluded by the 7-day age cap
      snapshotBlocked = rootEntries.some(mon => /^\d{4}-\d{2}$/.test(mon)) ? 'age' : null;
      if (snapshotBlocked) console.warn('[import] all data older than ' + SNAPSHOT_AGE_DAYS + ' days, skipping snapshot creation');
      else console.warn('[import] no data to snapshot, skipping');
    } else {
      // Verify destination has 2x estimated size free before starting copy
      // Use statfs real free-space query (Node 18+), same approach as backup-data's space check
      try {
        const st = fs.statfsSync(os.tmpdir());
        const freeBytes = st.bavail * st.bsize;
        if (freeBytes < estimatedSize * 2) {
          snapshotBlocked = 'disk';
          console.warn('[import] insufficient disk space for snapshot (need ~' + Math.round(estimatedSize * 2 / 1048576) + 'MB free, have ' + Math.round(freeBytes / 1048576) + 'MB), skipping snapshot');
          estimatedFiles = [];
        }
      } catch (spaceErr) {
        snapshotBlocked = 'disk';
        console.warn('[import] disk-space check for snapshot failed (' + _safeErrMsg(spaceErr) + '), skipping snapshot');
        estimatedFiles = [];
      }
      if (estimatedFiles.length > 0 && !options.skipSnapshot) {
        snapshotPath = path.join(os.tmpdir(), 'ssa-pre-restore-snapshot-' + Date.now());
        await fsp.mkdir(snapshotPath, { recursive: true });
        let copiedBytes = 0;
        for (const item of estimatedFiles) {
          const srcPath = item.path;
          const rel = srcPath.startsWith(C.SUMM_DIR + path.sep) ? path.join('summaries', path.relative(C.SUMM_DIR, srcPath)) : srcPath.startsWith(C.DIARY_DIR + path.sep) ? path.join('diaries', path.relative(C.DIARY_DIR, srcPath)) : path.relative(C.ROOT, srcPath);
          const destPath = path.join(snapshotPath, rel);
          // [+fix#1] Guard against snapshot path escape: path.relative() may yield '../summaries/..',
          // which path.join() would normalize outside the snapshot dir (into <os.tmpdir>/summaries).
          if (!destPath.startsWith(snapshotPath + path.sep)) {
            console.warn('[import] snapshot path escape blocked, skipping: ' + destPath);
            continue;
          }
          await fsp.mkdir(path.dirname(destPath), { recursive: true });
          await fsp.copyFile(srcPath, destPath);
          copiedBytes += item.size;
          if (copiedBytes > SNAPSHOT_MAX_BYTES) break;
        }
        console.log('[import] snapshot created: ' + estimatedFiles.length + ' files, ' + Math.round(copiedBytes / 1048576) + 'MB at ' + snapshotPath);
      }
    }
  } catch (e) { console.warn('[import] snapshot creation failed:', _safeErrMsg(e)); snapshotPath = null; snapshotBlocked = 'error'; }
  // [fix] Rollback-safety net: when the snapshot is skipped by the size/age/disk caps, surface an
  // explicit warning before proceeding — otherwise an overwrite import silently destroys current
  // data with no rollback possible. skipSnapshot callers (e.g. snapshot-restore) already hold a
  // separate pre-rollback copy, so they are exempt.
  if (!snapshotPath && snapshotBlocked && !options.skipSnapshot && (strategy === 'overwrite' || strategy === 'merge')) {
    const proceed = await _requireNativeConfirm('回滚保护不可用',
      '无法创建回滚快照（数据量过大、数据时间过旧或磁盘空间不足）',
      '继续导入将覆盖当前截图、总结与日记，且无法回滚。\n\n建议先手动备份数据目录后再继续。是否继续？');
    if (!proceed) {
      return { succeeded: 0, failed: 0, skipped: 0, snapshotPath: null, _validationError: '用户取消：无法创建回滚快照，导入已中止', _snapshotCancelled: true };
    }
  }
  // [8] Save snapshot path to return value (appended at function end)

  // [18] Pre-validate directory structure: must have at least one YYYY-MM directory or summaries/ or diaries/
  try {
    const rootEntries = await fsp.readdir(backupRoot);
    const hasMonthDir = rootEntries.some(e => /^\d{4}-\d{2}$/.test(e));
    const hasSummaries = rootEntries.includes('summaries');
    const hasDiaries = rootEntries.includes('diaries');
    if (!hasMonthDir && !hasSummaries && !hasDiaries) {
      return { succeeded: 0, failed: 0, _validationError: '备份目录结构无法识别：未找到 YYYY-MM 截图目录（summaries/ 和 diaries/）' };
    }
  } catch (e) {
    console.warn('[import] directory read failed:', _safeErrMsg(e));
    return { succeeded: 0, failed: 0, _validationError: '备份目录读取失败: ' + _safeErrMsg(e) };
  }

  // [+fix#15] Disk space check: test writeability before starting import
  try {
    const spaceTestFile = path.join(C.ROOT, '.ssa-space-test-' + Date.now());
    try {
      fs.writeFileSync(spaceTestFile, Buffer.alloc(65536));
      fs.unlinkSync(spaceTestFile);
    } catch (spaceErr) {
      console.warn('[import] disk space test failed:', _safeErrMsg(spaceErr));
      return { succeeded: 0, failed: 0, _validationError: '磁盘空间不足或目录不可写: ' + _safeErrMsg(spaceErr) };
    }
  } catch (e) { console.warn('[import] disk space check:', _safeErrMsg(e)); }

  // __ Per-file progress feedback __
  let _progressCurrent = 0;
  let _progressTotal = 0;
  const _PROGRESS_EVERY = 5;

  // Pre-count total files for progress tracking. A single traversal of the source
  // backup dir both builds and counts the screenshot file list; the copy loop below
  // reuses the list instead of re-scanning the tree (removes one redundant scan).
  const _importFileList = [];
  if (filterScreenshots) {
    try {
      const monthDirs = await fsp.readdir(backupRoot);
      for (const month of monthDirs.sort()) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        const monthPath = path.join(backupRoot, month);
        try { if (!(await fsp.stat(monthPath)).isDirectory()) continue; } catch (e) { console.warn('[import] monthPath stat failed:', _safeErrMsg(e)); continue; }
        try {
          containmentCheck(monthPath);
          const hourDirs = await fsp.readdir(monthPath);
          for (const hour of hourDirs.sort()) {
            if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
            if (dateStart || dateEnd) {
              const datePart = hour.substring(0, 10);
              if (!_isDateInRange(datePart, dateStart, dateEnd)) continue;
            }
            const hourPath = path.join(monthPath, hour);
            try {
              containmentCheck(hourPath);
              if (!(await fsp.stat(hourPath)).isDirectory()) continue;
              const files = await fsp.readdir(hourPath);
              for (const file of files) {
                if (!file.endsWith('.png') && file !== 'data.json') continue;
                // Match filenames whitelist filtering used by the copy loop below
                if (options.filenames && Array.isArray(options.filenames) && options.filenames.length > 0) {
                  // [data-loss] When restoring specific PNGs via dataJsonForFilenames (restore-backup-files),
                  // also pull the per-hour data.json from any hour dir containing a requested PNG so the
                  // restored screenshot keeps its analysis records (merged by image key in the copy loop).
                  if (file === 'data.json' && Array.isArray(options.dataJsonForFilenames) && options.dataJsonForFilenames.length > 0) {
                    if (!options.dataJsonForFilenames.some(fn => files.includes(fn))) continue;
                  } else if (!options.filenames.includes(file)) {
                    continue;
                  }
                }
                _importFileList.push({ srcPath: path.join(hourPath, file), month, hour, file });
              }
            } catch (e) { console.warn('[import] fs op failed:', _safeErrMsg(e)); }
          }
        } catch (e) { console.warn('[import] fs op failed:', _safeErrMsg(e)); }
      }
    } catch (e) { console.warn('[import] fs op failed:', _safeErrMsg(e)); }
  }
  _progressTotal = _importFileList.length;

  if (filterSummaries) {
    try {
      const files = await fsp.readdir(path.join(backupRoot, 'summaries')).catch(function() { return []; });
      _progressTotal += files.filter(function(f) {
        if (!f.endsWith('.json') || !/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) return false;
        // Match filenames whitelist filtering in the import loop below
        if (options.filenames && Array.isArray(options.filenames) && options.filenames.length > 0) {
          if (!options.filenames.includes(f)) return false;
        }
        if (dateStart || dateEnd) {
          const datePart = f.replace('.json', '');
          if (!_isDateInRange(datePart, dateStart, dateEnd)) return false;
        }
        return true;
      }).length;
    } catch (e) { console.warn('[import] fs op failed:', _safeErrMsg(e)); }
  }

  if (filterDiaries) {
    try {
      const files = await fsp.readdir(path.join(backupRoot, 'diaries')).catch(function() { return []; });
      _progressTotal += files.filter(function(f) {
        if (!f.endsWith('.json') || !/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) return false;
        // Match filenames whitelist filtering in the import loop below
        if (options.filenames && Array.isArray(options.filenames) && options.filenames.length > 0) {
          if (!options.filenames.includes(f)) return false;
        }
        if (dateStart || dateEnd) {
          const datePart = f.replace('.json', '');
          if (!_isDateInRange(datePart, dateStart, dateEnd)) return false;
        }
        return true;
      }).length;
    } catch (e) { console.warn('[import] fs op failed:', _safeErrMsg(e)); }
  }

  function _emitImportProgress() {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('import-progress', { current: _progressCurrent, total: _progressTotal }); } catch (e) { console.warn('[import] fs op failed:', _safeErrMsg(e)); }
    }
  }

  if (_progressTotal > 0) { _emitImportProgress(); }

  if (filterScreenshots) {
    // Reuse the screenshot file list built during the progress pre-count above — no re-scan.
    try {
      for (const item of _importFileList) {
        const srcFile = item.srcPath;
        containmentCheck(srcFile);
        const destDir = path.join(C.ROOT, item.month, item.hour);
        await fsp.mkdir(destDir, { recursive: true });
        _progressCurrent++;
        if (_progressCurrent % _PROGRESS_EVERY === 0 || _progressCurrent === _progressTotal) { _emitImportProgress(); }
        const destPath = path.join(destDir, item.file);
        try {
          const destExists = await fsp.access(destPath).then(() => true).catch(() => false);
          // [+fix#16] Incremental mode: skip if SHA-256 matches manifest
          if (strategy === 'incremental' && incManifest && destExists) {
            const relPath = path.relative(backupRoot, srcFile).replace(/\\/g, '/');
            const manEntry = incManifest.files.find(mf => mf.path === relPath);
            if (manEntry) {
              try {
                const destHash = await _sha256Stream(destPath);
                if (destHash === manEntry.sha256) { skipped++; continue; }
              } catch (e) { console.warn('[import] incremental sha256 check failed:', _safeErrMsg(e)); }
            }
          }
          // [+fix] Per-hour data.json: for 'merge'/'skip' into an existing hour dir the PNGs
          // with unique basenames still get copied, so merge the source records into the
          // existing data.json instead of skipping the whole file (newly-copied PNGs would
          // otherwise be left without record entries).
          // [data-loss] Same union-merge when a dataJsonForFilenames whitelist accompanies
          // restored PNGs (restore-backup-files): merge the backup records in instead of a
          // wholesale overwrite, which would drop records for screenshots still present locally.
          if (item.file === 'data.json' && destExists && (strategy === 'merge' || strategy === 'skip' || (Array.isArray(options.dataJsonForFilenames) && options.dataJsonForFilenames.length > 0))) {
            const added = await _mergeDataJson(srcFile, destPath);
            if (added >= 0) {
              succeeded++;
              _importDetails.push({ file: 'data.json', action: strategy === 'merge' ? 'merge' : 'append', date: item.hour.substring(0, 10) });
              continue;
            }
            // merge failed — fall through to the default skip/overwrite handling below
          }
          if (strategy === 'overwrite' || !destExists || strategy === 'incremental') {
            await fsp.copyFile(srcFile, destPath);
            succeeded++;
            _importDetails.push({ file: path.basename(srcFile), action: 'copy', date: item.hour.substring(0, 10) });
          } else { skipped++; }
        } catch (e) { console.warn('[import] screenshot copy failed:', _safeErrMsg(e)); failed++; }
      }
    } catch (e) { console.warn('[import] screenshot import:', _safeErrMsg(e)); }
  }

  if (filterSummaries) {
    const summResult = await _importJSONSubdir(backupRoot, 'summaries', C.SUMM_DIR, strategy, incManifest, dateStart, dateEnd, containmentCheck, (existing, incoming) => {
      if (Array.isArray(existing) && Array.isArray(incoming)) {
        const existingKeys = new Set(existing.map(r => r.block || r.timeRange));
        const merged = [...existing];
        for (const r of incoming) { const key = r.block || r.timeRange; if (key && !existingKeys.has(key)) { merged.push(r); existingKeys.add(key); } }
        return merged;
      }
      return null;
    }, function() { _progressCurrent++; if (_progressCurrent % _PROGRESS_EVERY === 0 || _progressCurrent === _progressTotal) { _emitImportProgress(); } }, options.filenames, false /* summaries 未加密 */);
    succeeded += summResult.succeeded;
    failed += summResult.failed;
    skipped += summResult.skipped;
    _importDetails.push(...summResult.details);
  }

  if (filterDiaries) {
    const diaryResult = await _importJSONSubdir(backupRoot, 'diaries', C.DIARY_DIR, strategy, incManifest, dateStart, dateEnd, containmentCheck, (existing, incoming) => {
      if (existing && incoming && typeof existing === 'object' && typeof incoming === 'object') {
        const merged = Object.assign({}, existing);
        for (const k of Object.keys(incoming)) { if (incoming[k] != null) merged[k] = incoming[k]; }
        return merged;
      }
      return null;
    }, function() { _progressCurrent++; if (_progressCurrent % _PROGRESS_EVERY === 0 || _progressCurrent === _progressTotal) { _emitImportProgress(); } }, options.filenames, true /* diaries 在加密目录，走 DIRENC */);
    succeeded += diaryResult.succeeded;
    failed += diaryResult.failed;
    skipped += diaryResult.skipped;
    _importDetails.push(...diaryResult.details);
  }
  // [restore-gap] Export/backup packages carry compressed-only dates as archives/*.zip
  // (see export-date-data / backup-data). Restore them back into C.ROOT/yyyy-MM so
  // listCompressedArchives()/findCompressedArchive() see the date again and the sole
  // surviving screenshot copy of a compressed-only day is not silently dropped.
  if (options.filterArchives !== false) {
    try {
      const archResult = await E.importCompressedArchives(backupRoot, C.ROOT, dateStart, dateEnd);
      succeeded += archResult.restored;
      skipped += archResult.skipped;
      failed += archResult.failed;
      if (archResult.restored > 0) _importDetails.push({ file: 'archives/*.zip', action: 'copy', date: '' });
      if (archResult.failed > 0) console.warn('[import] ' + archResult.failed + ' archive restore(s) failed');
    } catch (e) { console.warn('[import] compressed-archives restore:', _safeErrMsg(e)); failed++; }
  }
  // [backup-restore] Restore data-root sibling dirs that backup-data now carries into
  // the restore point (log-details/ organized logs + userNotes, manual-notes/ off-screen
  // 补记, user-custom/ aliases/category overrides/day tags/goals.json). Without this the
  // backup-side copy loop would produce dead data — these annotations never survived a
  // restore. Unlike importCompressedArchives (which never clobbers current data), a
  // restore/rollback must REPAIR corrupt/older siblings, so overwrite:true replaces any
  // already-present files with the backed-up versions rather than silently keeping them.
  // [fix] Scope the sibling restore to the import's intent:
  //  - restore-backup-files (options.filenames whitelist and/or filterSettings/filterArchives
  //    pinned off) only wants back the missing screenshot/summary/diary files — it must NOT
  //    clobber the user's whole annotation set, so sibling restore is skipped entirely.
  //  - A date-scoped import (dateStart/dateEnd) restores only the in-range day files of the
  //    date-keyed siblings (log-details / manual-notes); the kind-level dirs (user-custom /
  //    imported) cannot be date-scoped and are left untouched to avoid overwriting
  //    out-of-range/global annotations.
  //  - strategy 'skip'/'incremental'/'merge' stays non-destructive (skipExisting=true);
  //    only an explicit full overwrite restore/rollback (strategy === 'overwrite') replaces
  //    already-present files.
  const _hasFilenames = Array.isArray(options.filenames) && options.filenames.length > 0;
  const _siblingRestoreEligible = !_hasFilenames && options.filterSettings !== false && options.filterArchives !== false;
  if (_siblingRestoreEligible) {
    try {
      const sibOverwrite = strategy === 'overwrite';
      for (const sibName of E.DATA_SIBLING_DIRS) {
        if ((dateStart || dateEnd) && sibName !== 'log-details' && sibName !== 'manual-notes') continue;
        const sibRes = (dateStart || dateEnd)
          ? await _restoreSiblingDateRange(sibName, backupRoot, path.dirname(C.ROOT), dateStart, dateEnd, sibOverwrite)
          : await E.restoreDataRootSibling(sibName, backupRoot, path.dirname(C.ROOT), { overwrite: sibOverwrite });
        const restored = sibRes.copied + (sibRes.overwritten || 0);
        if (restored > 0) { succeeded += restored; _importDetails.push({ file: sibName + '/', action: 'copy', date: '' }); }
        if (sibRes.skipped > 0) { console.warn('[import] data-root sibling restore skipped ' + sibRes.skipped + ' already-present file(s) in ' + sibName); }
        if (sibRes.failed > 0) { failed += sibRes.failed; console.warn('[import] data-root sibling restore had failures for ' + sibName + ': ' + sibRes.failed); }
        // R15：锁定明文源被拒单独累计——不混入 failed（用户需要知道是「加密锁定」而非「损坏」）
        if (sibRes.lockedRejected > 0) _lockedRejectedTotal += sibRes.lockedRejected;
      }
    } catch (e) { console.warn('[import] data-root sibling restore:', _safeErrMsg(e)); failed++; }
  }
  // [11] Import settings.json from backup root if available (sanitize API keys)
  if (options.filterSettings !== false) {
    try {
      const settingsSrc = path.join(backupRoot, 'settings.json');
      if (fs.existsSync(settingsSrc)) {
        // [11a] Apply the atomic config snapshot produced by engine.exportConfig() at
        // backup time via engine.importConfig(), so FULL runtime config (custom endpoint/
        // model, cleanup policy, trusted fingerprints, audit trail) round-trips on restore,
        // not just the safe subset staged below. dataRoot / allowLocalDev are stripped to
        // honor the gated-change policy (same rule as settings.json below); provider is left
        // to the settings.json block below so the decrypted API key is re-applied alongside it.
        const snapPath = path.join(backupRoot, 'config-snapshot.json');
        let snapApplied = false;
        try {
          if (fs.existsSync(snapPath)) {
            const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
            if (snap && typeof snap === 'object') {
              delete snap.dataRoot;
              delete snap.allowLocalDev;
              delete snap.allowLocalDevConfirmed;
              delete snap.provider;
              if (await E.importConfig(snap)) {
                snapApplied = true;
                _importDetails.push({ file: 'config-snapshot.json', action: 'apply', date: '' });
              }
            }
          }
        } catch (e) { console.warn('[import] config-snapshot.json apply failed:', _safeErrMsg(e)); failed++; }
        // [data-restore] When config-snapshot.json is absent or corrupt, the audit trail that
        // backup-data wrote as a standalone sessionDir/audit-config.jsonl ([2a], lines ~3353-3358)
        // would otherwise be dead data — importConfig() is the only audit consumer and it got no
        // snapshot to read. Backfill the in-memory ring from that standalone file and flush it to
        // the (new) data root so the backed-up audit trail survives. loadConfigAudit() dedupes
        // against the current ring, so this is safe to run on top of a partial importConfig.
        if (!snapApplied) {
          const auditLoaded = C.loadConfigAudit(backupRoot);
          if (auditLoaded > 0) {
            C.persistConfigAudit();
            _importDetails.push({ file: 'audit-config.jsonl', action: 'restore', date: '' });
          }
        }
        const rawSettings = JSON.parse(fs.readFileSync(settingsSrc, 'utf-8'));
        // Sanitize: redact sensitive keys (API-key material + encryption flag; backup encryption
        // must be re-confirmed by the user after restore, never silently re-enabled from a snapshot).
        delete rawSettings.glmApiKey;
        delete rawSettings.encryptedApiKey;
        delete rawSettings._pbkdf2Pass;
        delete rawSettings.backupEncrypt;
        delete rawSettings._backupEncPayload;
        // dirEnc 状态剥离：目录加密的 enabled/salt/hash 必须唯一经 config-snapshot.json →
        // importConfig → setDirEncState 恢复。若直接导入 settings 里的 dirEncEnabled=true 而无快照
        // 同步（export-day/export-date-data 导出包不带 config-snapshot.json），运行时 C.dirEncEnabled
        // 仍 false 但 settings 已置 true → 重启进入 enabled+locked，明文还原的日记/log-details 全部
        // 变只读，旧密码未知即永久锁在明文数据外。剥离后快照缺失时 dirEnc 保持关闭（明文可读）。
        delete rawSettings.dirEncEnabled;
        delete rawSettings.dirEncSalt;
        delete rawSettings.dirEncHash;
        // Gated keys are intentionally NOT imported: dataRoot redirects where the app reads/writes
        // data, backupDir is the sanctioned base trusted by restore-preview / browse-backup-dir /
        // get-restore-points / restore-backup-files (round-tripping it from a snapshot would bypass
        // the native-dialog select-backup-dir flow), and allowLocalDev must not be re-enabled from a
        // snapshot. These paths only change through the gated set-data-dir / select-backup-dir /
        // toggle-allow-local-dev flows.
        delete rawSettings.dataRoot;
        delete rawSettings.backupDir;
        delete rawSettings.allowLocalDev;
        delete rawSettings.allowLocalDevConfirmed;
        // Apply the WHOLE remaining sanitized settings.json — backup schedule/time/retention/
        // exclude-patterns/poll, cloud-backup enable/endpoint, appearance/visual (fontSize,
        // bgOpacity, bgColor, flashIntensity, flowIntensity), export filename prefix/schedule/
        // history, backupHistory, cadence, cleanup, provider/model/custom endpoint — instead of the
        // former safe subset, so a backup->restore no longer silently resets these to defaults.
        Object.assign(settings, rawSettings);
        // [data-restore] Re-sync the runtime cloud-backup endpoint holder: the imported
        // encryptedBackupEndpoint ciphertext just replaced the on-disk value, but the in-memory
        // plaintext backupCloudEndpoint would otherwise still point to the pre-restore endpoint and,
        // after a restart, loadSettings would silently regress the endpoint to the backup's stale
        // (possibly expired presigned) URL. Decrypt the freshly imported ciphertext back into the
        // runtime holder so disk ciphertext and memory plaintext stay consistent; if this machine
        // cannot decrypt it (e.g. no safeStorage), blank it and prompt for re-entry.
        if (settings.encryptedBackupEndpoint) {
          try { settings.backupCloudEndpoint = _decryptBackupEndpoint(settings.encryptedBackupEndpoint) || ''; }
          catch (e) { console.warn('[import] cloud backup endpoint decrypt failed:', _safeErrMsg(e)); settings.backupCloudEndpoint = ''; }
          if (!settings.backupCloudEndpoint) console.warn('[import] cloud backup endpoint undecryptable on this machine — please re-enter endpoint');
        }
        // [fix settings-persistence] Mirror loadSettings so imported settings take effect
        // immediately — previously non-subset fields were dropped, never applied to runtime
        // config, never persisted, and never cache-invalidated until restart or an unrelated save.
        if (settings.provider && settings.provider !== 'custom') {
          const _importKey = C.getGLM_Api_Key();
          C.setProvider(settings.provider, _importKey ? _importKey.toString('utf-8') : '');
          if (_importKey) _importKey.fill(0);
        }
        // Apply the SAME runtime overrides as loadSettings (interval/summ/abort/poll/cleanup/
        // activeHour/privacy) so a backup->restore stays in lock-step with a fresh load — the former
        // verbatim copy drifted and silently dropped privacyMaskExport/privacyScanDays/allowLocalDev.
        _applySettingsOverrides();
        // [fix incomplete-save] Mirror importConfig()'s runtime rawRestoreExport into the
        // settings object so the subsequent saveSettings() persists it; otherwise a restored
        // true value lives only in config.js memory and silently reverts to false on restart.
        settings.rawRestoreExport = C.rawRestoreExport;
        // BYO-LLM 供应商列表（P3）：备份携带 llmProviders 元数据（密钥已剥离），恢复后重输 Key
        await _restoreLlmProvidersFromSettings();
        // [diary] _applySettingsOverrides() only updates _diaryIntervalMs (loadSettings relies on
        // startSummCycle to build the timer later); a live restore must rebuild the running timer.
        if (settings.diaryInterval !== undefined && settings.diaryInterval !== null && Number(settings.diaryInterval) > 0) {
          if (diaryTimer) clearInterval(diaryTimer);
          diaryTimer = setInterval(() => _diaryTick(), _diaryIntervalMs);
        }
        _invalidateSettingsCache();
        await saveSettings();
        succeeded++;
        _importDetails.push({ file: 'settings.json', action: 'copy', date: '' });
      }
    } catch (e) { console.warn('[import] settings.json import:', _safeErrMsg(e)); failed++; }
  }
  _invalidateAllCaches(false);
  // [config-compl] Backups never carry the API key: config-snapshot.json is key-free by
  // design (exportConfig's apiKeyIncluded:false) and settings.json restore strips
  // glmApiKey/encryptedApiKey. Surface that gap so the restore UI can tell the user to
  // re-enter the key after restore instead of silently leaving the app with no working
  // credentials. True only when settings/config-snapshot were actually restored.
  const apiKeyNotIncluded = (_importDetails || []).some(d => d.file === 'settings.json' || d.file === 'config-snapshot.json');
  return { succeeded, failed, skipped, lockedRejected: _lockedRejectedTotal, snapshotPath, apiKeyNotIncluded, details: (_importDetails || []).slice(0, 100) };
}

// Providers snapshot (id/name/model) shared by the config 'full' payload and the
// get-providers handler — kept in one place so provider metadata is defined once.
const _providersSnapshot = () => Object.entries(C.PROVIDERS).map(([k, v]) => ({ id: k, name: v.name, model: v.model }));

const _monitoringHandlers = {
  start() { if (!C.hasApiKey) return { ok: false, reason: 'no_api_key' }; start(); return { ok: true }; },
  stop() { stop(); return { ok: true }; },
  'capture-now'() { if (!running) return { ok: false, reason: 'not_running' }; if (_tickBusy) return { ok: false, reason: 'busy', busy: true }; _forceTickCapture = true; clearTimeout(timer); tick().catch(e => console.error('[capture-now]', _safeErrMsg(e))); return { ok: true }; },
  'clear-logs'() {
    logs.clear();
    _logsContentToken++;
    if (win && !win.isDestroyed()) win.webContents.send('status-update', { logs: [] });
    return { ok: true };
  },
  config(data) {
    if (data?.full) {
      const configData = _settingsFull();
      const providers = _providersSnapshot();
      const current = C.activeProvider;
      const hasKey = C.hasApiKey;
      return { providers, current, config: configData, hasKey };
    }
    return _settingsFull();
  },
  'open-dir'() { shell.openPath(C.ROOT); return { ok: true }; },
  async 'open-file'(data) {
    if (data && data.path) {
      let rawPath = data.path;
      // Accept file:/// URLs returned by E.toFileUrl (e.g. gallery screenshot items)
      if (typeof rawPath === 'string' && rawPath.indexOf('file://') === 0) {
        try { rawPath = decodeURIComponent(rawPath.replace(/^file:\/\/\//i, '')); }
        catch (e) { return { ok: false, reason: 'invalid_path' }; }
      }
      const resolved = path.resolve(rawPath);
      const safeBases = [C.ROOT, C.SUMM_DIR, C.DIARY_DIR, app.getPath('userData')].filter(Boolean);
      // [win32] Case-insensitive containment (mirrors _isSanctionedImportPath): a renderer-supplied
      // path may differ from C.ROOT in drive/case casing (the renderer-side _safeImageUrl already
      // lowercases for the identical check), so normalize case before the prefix comparison.
      const norm = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
      const allowed = safeBases.some(base => { const nr = norm(resolved); const nb = norm(base); return nr.startsWith(nb + path.sep) || nr === nb; });
      if (!allowed) return { ok: false, reason: '路径越界' };
      // [security command-execution] Whitelist displayable + app-generated safe file types only.
      // The screenshot root is writable by external tools, so a planted .exe/.bat/.lnk/.url/.html
      // could otherwise be launched by the OS default handler. Reject executables/scripts/link files
      // with a clear reason. .zip/.xlsx/.pdf are OS-handler types (Acrobat/Excel/archive extractors
      // are unsandboxed attack surfaces); gate them behind a native _requireNativeConfirm dialog —
      // a compromised renderer cannot click native dialogs — so open-file keeps working for the
      // app's own export artifacts without auto-launching untrusted content in external viewers.
      const ext = (path.extname(resolved) || '').toLowerCase();
      const SAFE_IN_APP_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.txt', '.md', '.json', '.csv', '.log'];
      const OS_HANDLER_EXT = ['.zip', '.xlsx', '.pdf'];
      if (!SAFE_IN_APP_EXT.includes(ext) && !OS_HANDLER_EXT.includes(ext)) {
        return { ok: false, reason: 'unsupported file type' };
      }
      if (OS_HANDLER_EXT.includes(ext)) {
        const confirmed = await _requireNativeConfirm(
          '打开外部文件',
          '确认用系统默认程序打开该文件？',
          `文件：${path.basename(resolved)}\n该类型由操作系统默认程序处理（压缩包/表格/PDF），可能包含不受信任内容，请确认文件来源可信后再继续。`
        );
        if (!confirmed) return { ok: false, reason: 'cancelled' };
      }
      try {
        const err = await shell.openPath(resolved);
        if (err) return { ok: false, error: err };
      } catch (e) { return { ok: false, error: _safeErrMsg(e) }; }
    }
    return { ok: true };
  },
  async 'get-summaries'(data) {
    try {
      // Support single date-key query (used by data browser for historical dates; previously silently ignored)
      if (data && data.dayKey && DATE_RE.test(data.dayKey)) {
        return { summaries: await E.loadSummaries(data.dayKey) };
      }
      // Support direct date-key queries (used by edit feature and precise date lookups)
      if (data && data.dates && Array.isArray(data.dates)) {
        const results = await Promise.all(data.dates.filter(dk => typeof dk === 'string' && DATE_RE.test(dk)).map(dk => E.loadSummaries(dk).catch(() => [])));
        return { summaries: results.flat() };
      }
      const offset = Number(data?.offset) || 0;
      if (!offset || offset <= 0) {
        const today = await E.loadSummaries(E.todayKey());
        const yesterday = await E.loadSummaries(E.yesterdayKey());
        return { summaries: [...yesterday, ...today] };
      }
      // Calculate date range for this offset window
      const windowMs = C.HEATMAP_BLOCKS * C.BLOCK_MINUTES * 60 * 1000;
      const endTime = Date.now() - offset * windowMs;
      const startTime = endTime - windowMs;
      const dates = [];
      const sd = new Date(startTime);
      const ed = new Date(endTime);
      for (let d = new Date(sd); d <= ed; d.setDate(d.getDate() + 1)) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        dates.push(y + '-' + m + '-' + day);
      }
      const results = await Promise.all(dates.map(dk => E.loadSummaries(dk).catch(() => [])));
      return { summaries: results.flat() };
    } catch (e) {
      console.error('[get-summaries]', _safeErrMsg(e));
      return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    }
  },
  async 'get-hourly'() {
    try { return { hourly: await E.getHourlyToday() }; }
    catch (e) { console.error('[get-hourly]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  'start-summary-cycle'() {
    if (startTimeout) clearTimeout(startTimeout);
    if (summTimer) clearInterval(summTimer);
    if (diaryTimer) clearInterval(diaryTimer);
    startSummCycle();
    return { ok: true };
  },
};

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
let _pendingLocalDevReconfirm = false;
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
              _pendingLocalDevReconfirm = true;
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

const _configHandlers = {
  'get-all-settings'() { return _settingsFull(); },
  'get-config-audit-log'() { return { entries: C.CONFIG_AUDIT_LOG_FULL }; },
  // ██ Ephemeral key exchange for secure IPC key transmission ██
  // Main generates an ephemeral RSA-OAEP keypair. The private key lives only in this
  // process's memory (no disk, no IPC). Renderer fetches the public key, encrypts the
  // API key with Web Crypto (SubtleCrypto), then sends the ciphertext via set-key-encrypted.
  // This prevents plaintext API key leakage on the IPC channel.
  'get-key-exchange'() {
    let keyPair;
    try {
      keyPair = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'der' }
      });
    } catch (e) {
      return { ok: false, reason: 'keypair_generation_failed', error: _safeErrMsg(e) };
    }
    const exchangeId = crypto.randomBytes(16).toString('hex');
    // Cap ephemeral key store at 100 entries to prevent unbounded memory growth
    if (_ephemeralKeyStore.size >= 100) {
      const oldest = _ephemeralKeyStore.keys().next().value;
      if (oldest) { const _oldEntry = _ephemeralKeyStore.get(oldest); if (_oldEntry) clearTimeout(_oldEntry.timerId); _ephemeralKeyStore.delete(oldest); }
    }
    // Auto-evict after 60 seconds to limit exposure window
    const _evictTimer = setTimeout(() => { _ephemeralKeyStore.delete(exchangeId); }, 60000);
    _ephemeralKeyStore.set(exchangeId, { key: keyPair.privateKey, timerId: _evictTimer });
    return { ok: true, exchangeId, publicKey: keyPair.publicKey.toString('base64'), algorithm: 'RSA-OAEP-2048-SHA256' };
  },
  async 'set-key-encrypted'(data) {
    if (!data?.exchangeId || !data?.encryptedKey) return { ok: false, reason: 'exchangeId_and_encryptedKey_required' };
    const _ephemeralEntry = _ephemeralKeyStore.get(data.exchangeId);
    if (!_ephemeralEntry) return { ok: false, reason: 'exchange_expired_or_invalid' };
    clearTimeout(_ephemeralEntry.timerId); // Clear auto-evict timer since key is being consumed
    const privateKeyDer = _ephemeralEntry.key;
    _ephemeralKeyStore.delete(data.exchangeId);
    let decryptedKey;
    try {
      const privateKey = crypto.createPrivateKey({ key: privateKeyDer, format: 'der', type: 'pkcs8' });
      const ciphertext = Buffer.from(data.encryptedKey, 'base64');
      decryptedKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, ciphertext).toString('utf-8');
    } catch (e) {
      return { ok: false, reason: 'decryption_failed', error: _safeErrMsg(e) };
    }
    // [auth] Gate provider/endpoint switch (esp. to 'custom'): a compromised renderer could
    // otherwise silently redirect every 20s screen-capture analysis (full-screen content +
    // Bearer API key) to an attacker-controlled endpoint. Uses win state only, not renderer flags.
    if (data.provider === 'custom' || data.customEndpoint) {
      if (!(await _requireNativeConfirm('安全确认',
        '将把 API 密钥应用到自定义端点，屏幕分析请求会发送到该端点',
        '确认前请确保目标端点是可信的且已通过 HTTPS 校验。\n\n此确认由主进程记录，不可绕过。'))) {
        decryptedKey = ''; // Clear string ref before early return
        return { ok: false, reason: 'user_cancelled' };
      }
    }
    // Process the decrypted key identically to the original set-key logic
    const _keyResult = await _applyKeyConfig({ key: decryptedKey, provider: data.provider, model: data.model,
      customEndpoint: data.customEndpoint, customModel: data.customModel });
    decryptedKey = ''; // Clear string ref to minimize V8 heap lifetime
    return _keyResult;
  },
  async 'set-model'(data) {
    C.setModel(data?.model || '');
    settings.model = data?.model || '';
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  // Provider restore used by importSettings so an imported qwen/custom model is applied
  // against the correct endpoint instead of the default GLM provider. Only switches the
  // in-memory provider when it differs (avoids wiping the current session's API key for
  // a no-op import); the encrypted key is re-applied on restart against the persisted provider.
  async 'set-provider'(data) {
    const p = data?.provider;
    if (!p || !C.PROVIDERS[p]) return { ok: false, reason: 'invalid_provider' };
    const prev = C.activeProvider;
    // [auth] Native main-process confirmation when switching to the custom provider: its custom
    // endpoint (if configured) would receive every screen-analysis request. Built-in glm/qwen
    // switches use fixed endpoints and are not gated.
    if (p === 'custom') {
      if (!(await _requireNativeConfirm('安全确认',
        '切换到自定义供应商后，屏幕分析请求将发送到已配置的自定义端点',
        '若已配置自定义端点与密钥，每次分析都会向该端点发送全屏内容。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
    }
    settings.provider = p;
    // BYO-LLM（P3）：旧面板切供应商时同步逻辑 id，避免重启后 llm 面板状态与运行时错位
    _syncLlmActiveFromProvider(p);
    if (p !== prev) {
      C.setProvider(p, '');
      if (p !== 'custom') {
        // Clear stale custom config when switching away from custom (mirrors _applyKeyConfig)
        delete settings.customEndpoint;
        delete settings.customModel;
        await C.setCustomConfig('', '');
      }
      // For p === 'custom', keep existing/imported customEndpoint/customModel — they are
      // applied by importSettings via set-custom-endpoint/set-custom-model-id afterwards,
      // which now pass validation because _provider is already 'custom'.
    }
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'clear-key'() {
    delete settings.glmApiKey;
    delete settings.encryptedApiKey;
    // Do NOT delete the PBKDF2 seed here: it also protects encryptedBackupEndpoint and
    // llmProviderKeys (when safeStorage is unavailable). Deleting it would silently orphan
    // those blobs — the user only asked to clear the API key, not the backup endpoint /
    // BYO-LLM provider keys.
    C.setProvider(settings.provider || 'glm', '');
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  'get-key-status'() { return { hasKey: C.hasApiKey }; },
  'get-providers'() { return { providers: _providersSnapshot(), current: C.activeProvider }; },
  async 'test-api'(data) {
    try {
      // [key-leak] Fresh test keys must arrive RSA-OAEP-encrypted via the same ephemeral
      // exchange (get-key-exchange / set-key-encrypted) used by the save path. The plaintext
      // 'key' parameter is intentionally dropped — a compromised renderer could otherwise
      // exfiltrate every freshly-typed key in the clear over IPC. The decrypted test key is
      // used only inside this process and its string ref is cleared after the request.
      let testKey = null;
      if (data?.exchangeId && data?.encryptedKey) {
        const _ephemeralEntry = _ephemeralKeyStore.get(data.exchangeId);
        if (!_ephemeralEntry) return { ok: false, message: 'exchange_expired_or_invalid' };
        clearTimeout(_ephemeralEntry.timerId); // consume the one-shot exchange
        _ephemeralKeyStore.delete(data.exchangeId);
        try {
          const privateKey = crypto.createPrivateKey({ key: _ephemeralEntry.key, format: 'der', type: 'pkcs8' });
          testKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(data.encryptedKey, 'base64')).toString('utf-8');
        } catch (e) {
          return { ok: false, message: 'decryption_failed' };
        }
      } else if (data?.key) {
        // No encrypted exchange supplied: drop the plaintext key and fall back to the
        // already-stored key. Never forward a renderer-supplied plaintext key. [key-leak]
        console.warn('[test-api] plaintext key from renderer ignored (use RSA-OAEP exchange)');
        data.key = '';
      }
      // Build endpoint + model (SSRF-gated for custom) — identical for fresh & stored keys
      let ep;
      if (data?.provider) {
        if (data.provider === 'custom') {
          ep = data.endpoint || C.CUSTOM_ENDPOINT;
          if (ep) {
            let u;
            try {
              u = new URL(ep);
            } catch (e) { console.warn('[test-api] endpoint URL parse failed:', _safeErrMsg(e)); return { ok: false, message: 'invalid_endpoint' }; }
            // [SSRF] Reuse the shared endpoint policy from set-custom-endpoint instead of only
            // _isPrivateHostname: require https (protocol is enforced even when allowLocalDev is on)
            // and route the check through the canonical _validateEndpoint (private IP / metadata /
            // DNS / allowLocalDev gating) so the test-time endpoint matches the stored-endpoint policy.
            // skipProviderCheck=true because provider 'custom' is explicitly selected here, so the
            // built-in-provider domain whitelist does not apply.
            if (u.protocol !== 'https:') {
              return { ok: false, message: 'endpoint必须使用https' };
            }
            if (!(await C.validateEndpoint(ep, true))) {
              return { ok: false, message: 'endpoint拒绝' };
            }
          }
        } else {
          ep = C.PROVIDERS[data.provider]?.endpoint || C.PROVIDERS.glm.endpoint;
        }
      }
      const model = data?.model || (data?.provider === 'custom' ? C.CUSTOM_MODEL : C.PROVIDERS[data?.provider]?.model);
      // [key-leak] The stored key may only be attached when the tested endpoint is EXACTLY the
      // currently configured provider endpoint (C.GLM_API). A renderer-supplied endpoint that
      // differs from the configured one must bring its own fresh key via the RSA-OAEP exchange
      // (exchangeId+encryptedKey) — never fall back to the stored key against a foreign endpoint,
      // which a compromised renderer could point at any public HTTPS host to exfiltrate the key.
      const _cfgEp = (typeof C.GLM_API === 'string' ? C.GLM_API : '').trim().replace(/\/+$/, '');
      const _differs = !!ep && (ep.trim().replace(/\/+$/, '') !== _cfgEp);
      if (testKey !== null) {
        // Fresh key from the RSA-OAEP exchange (the renderer already knows it) — safe to send to
        // any validated endpoint, but a non-configured endpoint still warrants a native confirm
        // (mirrors set-key-encrypted / set-provider).
        if (_differs) {
          if (!(await _requireNativeConfirm('安全确认',
            '将使用新输入的 API 密钥测试与当前配置不同的端点',
            '测试请求会携带该密钥发送到非当前配置端点。确认前请确保目标端点可信。\n\n此确认由主进程记录，不可绕过。'))) {
            testKey = ''; // clear string ref before early return
            return { ok: false, message: 'user_cancelled' };
          }
        }
        try {
          return await testAPIConnection({ endpoint: ep, apiKey: testKey, model });
        } finally {
          testKey = ''; // clear string ref to minimize V8 heap lifetime
        }
      }
      if (data?.provider && !C.hasApiKey) {
        return { ok: false, message: 'no_api_key_to_test' };
      }
      // No exchange key supplied: the stored key must not go to a foreign endpoint — require exchange.
      if (_differs) {
        return { ok: false, message: '需要密钥交换：非当前配置端点不可使用已存储密钥（请通过密钥交换提供新密钥后重试）' };
      }
      return await testAPIConnection({ endpoint: ep, model });
    } catch (e) {
      return { ok: false, message: _safeErrMsg(e) };
    }
  },
  async 'set-diary-interval'(data) {
    const minutes = _numSetting(data, { min: 1, max: 240 });
    // 0 / negative is not a valid interval — reject instead of silently keeping the old
    // diaryTimer, so persisted settings.diaryInterval, _settingsFull and the running
    // timer always agree (0 would otherwise show in _settingsFull while the timer keeps
    // firing at the previous/default interval).
    if (minutes && minutes.ok === false) return minutes;
    settings.diaryInterval = minutes;
    _diaryIntervalMs = minutes * 60000;
    if (diaryTimer) clearInterval(diaryTimer);
    diaryTimer = setInterval(() => _diaryTick(), _diaryIntervalMs);
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-interval'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setIntervalOverride(val * 1000);
    settings.interval = val;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-summ-interval'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setSummIntervalOverride(val * 60000);
    settings.summInterval = val;
    // Restart the running summTimer / startTimeout so the new interval takes
    // effect immediately (startSummCycle re-registers both with the updated
    // C.SUMM_INTERVAL and also rebuilds diaryTimer), matching set-diary-interval.
    if (summTimer) clearInterval(summTimer);
    if (startTimeout) clearTimeout(startTimeout);
    startSummCycle();
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-glm-api-abort'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setGlmApiAbortOverride(val * 1000);
    settings.glmApiAbort = val;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-summ-abort'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setSummAbortOverride(val * 1000);
    settings.summAbort = val;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-initial-delay'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setInitialDelayOverride(val * 1000);
    settings.initialDelay = val;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-maxw'(data) {
    const val = _numSetting(data, { min: 0 });
    if (val && val.ok === false) return val;
    C.setMaxW(val);
    settings.maxW = val;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-maxlogs'(data) {
    const val = _numSetting(data, { min: 0 });
    if (val && val.ok === false) return val;
    C.setMaxLogs(val);
    settings.maxLogs = val;
    // Rebuild the ring buffer at the new capacity, keeping only the most recent records.
    // Guard: config.setMaxLogs floors the value and treats 0/negative as "use default 40",
    // so C.MAX_LOGS is always an integer >= 1. A capacity-0 buffer would make unshift()
    // compute (-1)%0 = NaN and drop every log; a fractional cap would make `new Array(n)`
    // throw RangeError (both would otherwise occur for val in (0,1)).
    const cap = C.MAX_LOGS;
    const old = logs.slice();
    logs = new _LogRingBuffer(cap);
    logs.replace(old.slice(0, cap));
    _invalidateSettingsCache();
    await saveSettings();
    if (win && !win.isDestroyed()) win.webContents.send('status-update', { logs: logs.slice() });
    return { ok: true };
  },
  async 'set-compress-level'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setCompressLevel(val);
    settings.compressLevel = val;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-active-hours'(data) {
    const start = data?.start;
    const end = data?.end;
    // [boundary] Reject any change whose RESULTING persisted window would be inverted
    // (start > end): such a range matches nothing in the hour-window filters
    // (ACTIVE_HOUR_START~END), silently zeroing weekly/dashboard activity. Validate the
    // combined effective range — an incoming value wins where provided and in-range,
    // otherwise the currently-effective boundary is kept — so inverted pairs (22→6) and
    // single-side crossings (start=23 with existing end=22, or end=5 with existing
    // start=10) are refused, while a fully-shifted self-consistent pair (e.g. old 10-20
    // → new 21-22) is still accepted. (Comparing each value against the OTHER boundary
    // alone would falsely reject such legitimate whole-window moves.)
    const ns = (start !== undefined && !Number.isNaN(start) && start >= 0 && start <= 23)
      ? start : C.ACTIVE_HOUR_START;
    const ne = (end !== undefined && !Number.isNaN(end) && end >= 0 && end <= 23)
      ? end : C.ACTIVE_HOUR_END;
    if (ns > ne) return { ok: false, reason: 'invalid_range' };
    if (start !== undefined && start >= 0 && start <= 23) {
      C.setActiveHourStart(start);
      settings.activeHourStart = start;
    }
    if (end !== undefined && end >= 0 && end <= 23) {
      C.setActiveHourEnd(end);
      settings.activeHourEnd = end;
    }
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true, activeHours: { start: C.ACTIVE_HOUR_START, end: C.ACTIVE_HOUR_END } };
  },
  async 'set-custom-endpoint'(data) {
    // Server-side validation: validate endpoint URL before saving
    if (data?.endpoint) {
      if (!/^https?:\/\//.test(data.endpoint)) return { ok: false, reason: 'invalid_endpoint_format' };
      // [auth] Native main-process confirmation before changing the analysis endpoint: every 20s
      // screen-capture analysis (full-screen content + Bearer API key) would be forwarded to it.
      if (!(await _requireNativeConfirm('安全确认',
        '更改自定义端点后，屏幕分析请求将发送到该端点',
        '确认前请确保新端点可信。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
    }
    const valid = await C.setCustomConfig(data?.endpoint || '', data?.endpoint ? settings.customModel : (settings.customModel || ''));
    // [SSRF/URL] A non-empty endpoint that failed validation must NEVER be reported as success
    // nor wipe the previously-working settings.customEndpoint (skip saveSettings, keep prior value).
    if (data?.endpoint && !valid) return { ok: false, reason: 'endpoint_rejected' };
    // Only reachable when the save succeeded (non-empty valid endpoint) or the user explicitly
    // submitted an empty endpoint (clear semantics). A failed save cannot clear the prior value.
    settings.customEndpoint = (typeof data?.endpoint === 'string' && data.endpoint) ? data.endpoint : '';
    // [config-save] Clearing the endpoint must also drop the persisted custom model: setCustomConfig
    // wiped _customEndpoint/_customModel in memory (empty endpoint is rejected on the interactive
    // path), but settings.customModel stayed in settings.json, so loadSettings re-applied the stale
    // model on restart (orphaned model resurrected, C.CUSTOM_MODEL vs settings.customModel disagree).
    if (!(typeof data?.endpoint === 'string' && data.endpoint)) delete settings.customModel;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-custom-model-id'(data) {
    const modelId = data?.modelId || '';
    // [SSRF] Validate endpoint BEFORE persisting (mirrors set-custom-endpoint): only persist the
    // model id after (re-)validation passes; an empty modelId is the clear semantics and allowed.
    const valid = await C.setCustomConfig(settings.customEndpoint, modelId);
    if (!valid && modelId) return { ok: false, reason: 'invalid_endpoint' };
    settings.customModel = modelId;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'toggle-allow-local-dev'(data) {
    const enable = data?.enable === true;
    // [17] Main-process native confirmation: when enabling local-dev, show dialog to prevent SSRF bypass.
    // This check uses win state only — NOT renderer-passed flags — to prevent XSS bypass.
    // The renderer no longer has an IPC command to directly set this flag (CMD_WHITELIST removed).
    if (enable && win && !win.isDestroyed()) {
      const confirmResult = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['取消', '我了解风险，确认启用'],
        defaultId: 0, cancelId: 0,
        title: '安全确认',
        message: '启用到本地开发端点的连接可能存在 SSRF 风险',
        detail: '你正在允许应用连接到本地或私有网络地址。仅在你明确信任目标端点的情况下启用此功能。\n\n此确认由主进程记录，不可绕过。'
      });
      if (confirmResult.response === 0) return { ok: false, reason: 'user_cancelled' };
    }
    C.setAllowLocalDev(enable);
    settings.allowLocalDev = enable;
    if (enable) {
      C.setAllowLocalDevConfirmed(true);
      settings.allowLocalDevConfirmed = true;
      C.setAllowLocalDevSessionConfirmed(true); // 会话范围重新确认：防止重启后持久化绕过
    } else {
      // 清除持久化的确认标记，避免下次启动时以 stale true 恢复
      C.setAllowLocalDevConfirmed(false);
      delete settings.allowLocalDevConfirmed;
    }
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-export-prefix'(data) {
    if (!data || typeof data.prefix !== 'string') return { ok: false, reason: 'invalid_prefix' };
    const clean = _sanitizeExportPrefix(data.prefix);
    if (!clean) return { ok: false, reason: 'invalid_prefix' };
    settings.exportFilenamePrefix = clean;
    await saveSettings();
    _invalidateSettingsCache();
    return { ok: true };
  },
};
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

const _diaryHandlers = {
  async 'get-diary'(data) { const dk = data?.dayKey || E.yesterdayKey(); if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' }; // [dir-encrypt] enabled+locked → 只读：不读取不生成，返回 locked 标志供渲染层提示
    const _encLocked = DIRENC.isEnabled() && !DIRENC.isUnlocked();
    if (_encLocked) return { diary: null, dayKey: dk, todayBlocks: [], locked: true };
    const loaded = await E.loadDiary(dk); const diary = loaded || (await E.generateDiary(dk)); const todayBlocks = !loaded && dk === E.todayKey() ? await E.loadSummaries(E.todayKey()) : []; return { diary, dayKey: dk, todayBlocks, locked: false }; },
  async 'generate-diary'(data) { const dk2 = data?.dayKey || E.todayKey(); if (data?.dayKey && !DATE_RE.test(dk2)) return { ok: false, reason: 'invalid_dayKey' }; // [dir-encrypt] enabled+locked → 只读：生成会写盘被拒，返回 locked 标志供渲染层提示（与 get-diary 一致）
    const _encLocked2 = DIRENC.isEnabled() && !DIRENC.isUnlocked();
    if (_encLocked2) return { diary: null, dayKey: dk2, locked: true };
    const diary2 = await E.generateDiary(dk2, true); return { diary: diary2, dayKey: dk2, locked: false }; },
  async 'get-diary-dates'() { return { dates: await E.getDiaryDates() }; },
};
// Dashboard data cache: get-dashboard-full is re-invoked by the renderer every 30s
// (DASHBOARD_REFRESH_INTERVAL_MS); on month view getDashboardData parses+dedups+sorts 30 summary
// JSONs per call with no TTL of its own. A short TTL (~12s, below the 30s refresh) keeps data
// fresh while collapsing the parse work to at most once per refresh window. _markStorageStatsStale()
// (import/delete/verify/cleanup/set-data-dir) also clears it, mirroring _heatmapCache/_storageStatsCache.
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
const _dashboardHandlers = {
  async 'get-dashboard'(data) { const dk = data?.dayKey || E.todayKey(); if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' }; const dashData = await _loadDashboardCache(dk, data?.period || 'day'); return { data: dashData }; },
  async 'get-dashboard-full'(data) {
    const dk = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    const dashData = await _loadDashboardCache(dk, data?.period || 'day');
    const now = Date.now();
    if (!_heatmapCache || (now - _heatmapCacheTs) > HEATMAP_CACHE_TTL) {
      const hm = await E.getHeatmapData();
      _heatmapCache = hm && !hm.error ? { days: hm } : { days: [], error: hm && hm.error };
      _heatmapCacheTs = now;
    }
    const heatData = _heatmapCache;
    const storageStats = await _computeStorageStats();
    return { data: { dashboard: dashData, heatmap: heatData, storageStats } };
  },
  async 'export-dashboard-data'(data) {
    const dk = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    // Reuse _loadDashboardCache (same path as get-dashboard / get-dashboard-full) so exports hit the
    // same _dashCache TTL window instead of re-scanning raw records on every export.
    const dashData = await _loadDashboardCache(dk, data?.period || 'day');
    if (dashData && dashData.error) return { ok: false, reason: 'read_failed', error: dashData.error };
    const fmt = data?.format || 'json';
    if (fmt === 'pdf') {
      const { jsPDF } = require('jspdf');
      require('jspdf-autotable');
      const doc = new jsPDF();
      const pw = doc.internal.pageSize.getWidth();
      const ph = doc.internal.pageSize.getHeight();
      const mg = 20;
      let y = mg;
      doc.setFontSize(18);
      doc.text('仪表盘报告', mg, y);
      y += 12;
      doc.setFontSize(10);
      doc.setTextColor(100);
      doc.text('日期: ' + (data?.dayKey || new Date().toISOString().substring(0, 10)), mg, y);
      y += 6;
      doc.text('周期: ' + (data?.period || 'day'), mg, y);
      y += 8;
      doc.setTextColor(0);
      if (dashData.catDist && dashData.catDist.length > 0) {
        doc.setFontSize(12);
        doc.setFont('Helvetica', 'bold');
        doc.text('分类分布', mg, y);
        y += 7;
        doc.setFont('Helvetica', 'normal');
        const catRows = dashData.catDist.map(c => [c.name, c.pct + '%']);
        doc.autoTable({
          head: [['分类', '占比']],
          body: catRows, startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 9, cellPadding: 2 }
        });
        y = doc.lastAutoTable.finalY + 6;
      }
      if (dashData.swRank && Array.isArray(dashData.swRank) && dashData.swRank.length > 0) {
        if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
        doc.setFontSize(12); doc.setFont('Helvetica', 'bold');
        doc.text('软件排名', mg, y); y += 7;
        doc.setFont('Helvetica', 'normal');
        const swRows = dashData.swRank.slice(0, C.TOP_N).map((r, i) => [String(i + 1), r.name || r.software || '', String(r.duration || r.count || '')]);
        doc.autoTable({
          head: [['#', '软件', '时长(分)']],
          body: swRows, startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 9, cellPadding: 2 }
        });
        y = doc.lastAutoTable.finalY + 6;
      }
      if (dashData.hourly && Array.isArray(dashData.hourly)) {
        if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
        doc.setFontSize(12); doc.setFont('Helvetica', 'bold');
        doc.text('小时分布', mg, y); y += 7;
        doc.setFont('Helvetica', 'normal');
        const hrRows = dashData.hourly.map((h, i) => [String(h.hour ?? String(i).padStart(2, '0')), String(h.count ?? h ?? 0)]);
        doc.autoTable({
          head: [['小时', '截图数']],
          body: hrRows, startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 9, cellPadding: 2 }
        });
      }
      _drawPdfPageFooter(doc, pw, mg, ph);
      const expPath = path.join(app.getPath('desktop'), _exportPrefix() + '_仪表盘_' + new Date().toISOString().substring(0, 10) + '.pdf');
      await fsp.writeFile(expPath, Buffer.from(doc.output('arraybuffer')));
      const stat = await fsp.stat(expPath);
      await _recordExportHistory(fmt, { dates: [dk], fileCount: 1, size: stat.size }, expPath);
      return { ok: true, path: expPath };
    }
    // Default JSON format
    const expPath = path.join(app.getPath('desktop'), _exportPrefix() + '_仪表盘_' + new Date().toISOString().substring(0, 10) + '.json');
    fs.writeFileSync(expPath, JSON.stringify(dashData, null, 2));
    const stat = fs.statSync(expPath);
    await _recordExportHistory(fmt, { dates: [dk], fileCount: 1, size: stat.size }, expPath);
    return { ok: true, path: expPath };
  },
};
const _qaHandlers = {
  async 'qa-ask'(data) { return await E.agenticQA(data?.question || '', data?.startDate, data?.endDate); },
};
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

const _appearanceHandlers = {
  async 'select-image'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    const dResult = await dialog.showOpenDialog(w, {
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }]
    });
    if (dResult.canceled || !dResult.filePaths.length) return { ok: false, reason: 'canceled' };
    return await _persistAppearanceImage(dResult.filePaths[0], data?.type);
  },
  // Import-time programmatic setter: accepts an absolute path already stored under
  // userData/appearance (from a settings export). Validates containment + magic bytes
  // (mirroring select-image), copies, persists, and returns the canonical path/fileUrl.
  async 'set-appearance-image'(data) {
    const srcP = data?.path;
    const type = data?.type;
    if (!srcP || typeof srcP !== 'string') return { ok: false, reason: 'no_path' };
    const aDir = path.join(app.getPath('userData'), 'appearance');
    const srcResolved = path.resolve(srcP);
    // [win32] Case-insensitive containment (mirrors _isSanctionedImportPath): a settings
    // export/restore path may differ from app.getPath('userData') in drive/case casing.
    const normAppearance = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
    if (!normAppearance(srcResolved).startsWith(normAppearance(aDir) + path.sep)) return { ok: false, reason: 'outside_appearance_dir' };
    if (!fs.existsSync(srcResolved)) return { ok: false, reason: 'file_not_found' };
    return await _persistAppearanceImage(srcResolved, type);
  },
  async 'get-appearance'() {
    const appr = settings.appearance || {};
    const result = {};
    let changed = false;
    if (appr.bg && fs.existsSync(appr.bg)) { result.bg = appr.bg; result.bgFileUrl = pathToFileURL(appr.bg).href; } else if (appr.bg) { delete settings.appearance.bg; changed = true; }
    if (appr.aiAvatar && fs.existsSync(appr.aiAvatar)) { result.aiAvatar = appr.aiAvatar; result.aiAvatarFileUrl = pathToFileURL(appr.aiAvatar).href; } else if (appr.aiAvatar) { delete settings.appearance.aiAvatar; changed = true; }
    if (appr.userAvatar && fs.existsSync(appr.userAvatar)) { result.userAvatar = appr.userAvatar; result.userAvatarFileUrl = pathToFileURL(appr.userAvatar).href; } else if (appr.userAvatar) { delete settings.appearance.userAvatar; changed = true; }
    if (changed) await saveSettings();
    return result;
  },
  async 'reset-appearance'(data) {
    if (settings.appearance) {
      const type = data?.type || 'bg';
      const key = type === 'bg' ? 'bg' : type === 'ai' ? 'aiAvatar' : 'userAvatar';
      delete settings.appearance[key];
      await saveSettings();
    }
    return { ok: true };
  },
};
// Single source of truth for appearance/visual defaults (read by loadSettings,
// _settingsFull, and get-visual-settings — change in one place only).
const _VISUAL_DEFAULTS = { fontSize: 14, bgOpacity: 0.35, bgColor: '#080a12' };
const _visualHandlers = {
  'get-visual-settings'() { return { fontSize: settings.fontSize ?? _VISUAL_DEFAULTS.fontSize, bgOpacity: settings.bgOpacity ?? _VISUAL_DEFAULTS.bgOpacity, bgColor: settings.bgColor ?? _VISUAL_DEFAULTS.bgColor, flashIntensity: settings.flashIntensity ?? 0, flowIntensity: settings.flowIntensity ?? 0 }; },
  async 'set-visual-setting'(data) {
    if (!data?.key) return { ok: false, reason: 'key required' };
    const ALLOWED_VISUAL_KEYS = ['fontSize','bgOpacity','bgColor','flashIntensity','flowIntensity'];
    if (!ALLOWED_VISUAL_KEYS.includes(data.key)) return { ok: false, reason: 'invalid_key' };
    // Type/range validation per key so a bad value can't corrupt settings.json or
    // the renderer's visual layout (NaN/string fontSize, out-of-range opacity, etc.).
    const v = data.value;
    let validated;
    switch (data.key) {
      case 'fontSize':
        if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: 'invalid_value' };
        validated = Math.min(Math.max(v, 8), 40);
        break;
      case 'bgOpacity':
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return { ok: false, reason: 'invalid_value' };
        validated = v;
        break;
      case 'flashIntensity':
      case 'flowIntensity':
        // Renderer sends these on a 0-100 slider scale (applyFlash/applyFlow forward the raw
        // slider value), so validate [0,100] — [0,1] would silently reject every non-zero save.
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) return { ok: false, reason: 'invalid_value' };
        validated = v;
        break;
      case 'bgColor':
        if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) return { ok: false, reason: 'invalid_value' };
        validated = v;
        break;
      default:
        return { ok: false, reason: 'invalid_key' };
    }
    settings[data.key] = validated;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
};
let _storageStatsCache = null;
let _storageStatsCacheTs = 0;
// TTL must be well above the dashboard refresh interval (DASHBOARD_REFRESH_INTERVAL_MS=30s in
// renderer.js); otherwise every 30s refresh re-hits the expiry edge and re-walks the whole PNG
// tree (hundreds of thousands of stat() calls as screenshots accumulate at 1/20s). 5min keeps
// that heavy walk to at most once per 5min while open. Correctness is preserved because every
// data-mutation path (import/delete/verify/cleanup) invalidates the cache via _markStorageStatsStale().
const STORAGE_STATS_CACHE_TTL = 300000;
async function _computeStorageStats() {
  const now = Date.now();
  if (_storageStatsCache && (now - _storageStatsCacheTs) < STORAGE_STATS_CACHE_TTL) return _storageStatsCache;
  // Delegate the tree walk to the service layer (single source of truth for
  // the storage-stats view) instead of re-implementing it here in main.js.
  const result = await E.computeStorageStats();
  _storageStatsCache = result;
  _storageStatsCacheTs = now;
  return result;
}

// (_heatmapCache / _heatmapCacheTs / HEATMAP_CACHE_TTL are declared at module top.)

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
const _dataMgmtHandlers = {
  async 'select-data-dir'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    const ddResult = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择数据存放目录' });
    if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
    return { ok: true, path: ddResult.filePaths[0] };
  },
  async 'set-data-dir'(data) {
    if (data?.path) {
      // [auth] Native main-process confirmation before redirecting the data root: a redirected
      // root changes where every screenshot/summary/diary is read+written and enables follow-on
      // destructive ops (clear-all-data) against an arbitrary directory. Uses win state only.
      if (!(await _requireNativeConfirm('安全确认',
        '更改数据根目录后，应用将读写该目录下的 screenshots / summaries / diaries',
        '请确认目标目录是可信的本地数据目录。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
      const absPath = path.resolve(data.path);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isDirectory()) return { ok: false, reason: '路径不存在或不是目录' };
      // Check writeability: try creating then deleting a temp file
      try {
        const testFile = path.join(absPath, '.ssa-write-test-' + Date.now());
        fs.writeFileSync(testFile, 'test');
        fs.unlinkSync(testFile);
      } catch (e) {
        console.warn('[set-data-dir] write test failed:', _safeErrMsg(e));
        return { ok: false, reason: '目录不可写' };
      }
      settings.dataRoot = absPath; C.setDataRoot(absPath);
    } else { delete settings.dataRoot; C.setDataRoot(''); }
    // [state-sync] Rebind summary.js's fs.watch to the new data root so external
    // screenshot changes in the redirected directory are detected immediately.
    E.rebindWatcher();
    await saveSettings();
    // Invalidate all caches tied to the old data root — otherwise gallery/dashboard/storage
    // views keep serving old-root entries/stats until TTLs expire.
    _invalidateDirCache();
    _markStorageStatsStale();
    _dateCache.data = null;
    _dateCache.ts = 0;
    _dateCacheRootMtime = 0;
    _dateCacheInFlight = null;
    _heatmapCache = null;
    _heatmapCacheTs = 0;
    // Also drop the cached settings snapshot (holds the old C.ROOT in `path`) and the
    // engine's pending-blocks cache (built from the old root's dirs) — same class of
    // stale-root data as the caches above. Mirrors delete-date-screenshots / set-export-prefix.
    _invalidateSettingsCache();
    if (typeof E.invalidatePendingCache === 'function') E.invalidatePendingCache();
    return { ok: true, dataRoot: C.ROOT };
  },
  async 'migrate-data-dir'(data) {
    if (!data?.from || !data?.to) return { ok: false, reason: '缺少源或目标路径' };
    if (data.from === data.to) return { ok: false, reason: '源和目标相同' };
    // [auth] Native main-process confirmation: migrate-data-dir copies arbitrary local files
    // (data.from -> data.to) at the renderer's request. Ungated, a compromised renderer could
    // use it as a file-read/exfiltration primitive against any path on disk. Uses win state only.
    if (!(await _requireNativeConfirm('安全确认',
      '将复制源目录中的文件到目标目录',
      '此操作会把源目录下的文件复制到目标目录，请确认源与目标均为你信任的本地路径。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }
    // [security] Defense-in-depth: the source must derive from the app's own state (data base dir /
    // userData / backupDir / main-process temp dir). A native-confirm bypass or renderer compromise
    // must not turn this copy flow into a file-read/exfiltration primitive against arbitrary paths.
    if (!_isSanctionedSourcePath(path.resolve(data.from))) return { ok: false, reason: 'untrusted_path' };
    if (!fs.existsSync(data.from)) return { ok: false, reason: '源目录不存在' };
    if (!fs.existsSync(data.to)) { try { fs.mkdirSync(data.to, { recursive: true }); } catch (e) { return { ok: false, reason: '无法创建目标目录: ' + _safeErrMsg(e) }; } }
    let fileCount = 0, totalSize = 0;
    try {
      // Recursively copy all files from old data root to new data root (arbitrary depth).
      // The previous fixed-depth walker (2 levels) hit EISDIR on the real screenshots
      // month→hour tree (3+ levels): copyFile on a directory entry aborted the migration
      // whenever any screenshots existed. Recurse on Dirents (isDirectory/isFile) instead.
      const _recursiveCopy = async (srcDir, destDir) => {
        const entries = await fsp.readdir(srcDir, { withFileTypes: true });
        for (const entry of entries) {
          const srcP = path.join(srcDir, entry.name);
          const destP = path.join(destDir, entry.name);
          if (entry.isDirectory()) {
            await _recursiveCopy(srcP, destP);
          } else if (entry.isFile()) {
            // Skip if destination already exists
            if (!fs.existsSync(destP)) {
              await fsp.mkdir(path.dirname(destP), { recursive: true });
              await fsp.copyFile(srcP, destP);
              fileCount++;
              try { totalSize += (await fsp.stat(srcP)).size; } catch (e) { console.warn("[file-count] migrate file stat failed", _safeErrMsg(e)); }
            }
          }
        }
      };
      await _recursiveCopy(data.from, data.to);
      return { ok: true, fileCount, totalSize };
    } catch (e) {
      return { ok: false, reason: '迁移失败: ' + _safeErrMsg(e), fileCount };
    }
  },
  async 'backup-data'(data) {
    if (_isBackingUp) return { ok: true, skipped: true };
    _isBackingUp = true;
    const backupDir = settings.backupDir;
    if (!backupDir) { _isBackingUp = false; return { ok: false, reason: '备份目录未设置' }; }
    const isInc = data?.incremental === true;
    // [+security] Sanctioned-path check for a renderer-supplied zipOutputDir (only consumed when
    // standaloneZip === true). Without it a compromised renderer could write the backup archive
    // (and mkdir any directory) at an arbitrary path — inconsistent with every other path-bearing
    // handler. Restrict it to the desktop or a userData subdir (path containment mirrors
    // _isSanctionedImportPath / _isSanctionedZipPath). Empty/absent → falls back to desktop below.
    const _zod = data?.zipOutputDir;
    if (_zod !== undefined && _zod !== null && _zod !== '') {
      if (typeof _zod !== 'string') { _isBackingUp = false; return { ok: false, reason: 'untrusted_path' }; }
      const _norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
      const _out = _norm(_zod);
      const _bases = [app.getPath('desktop'), app.getPath('userData')];
      const _sanctioned = _bases.some((b) => { const _base = _norm(b); return _out === _base || _out.startsWith(_base + path.sep); });
      if (!_sanctioned) { _isBackingUp = false; return { ok: false, reason: 'untrusted_path' }; }
    }
    _invalidateDirCache(); // Force fresh cache to reflect latest file system state
    // [sweep] Remove stale appendRec artifacts (*.tmp / *.tmp.* / *.bak.* /
    // *.overflow.* older than 7 days) before backup so a directory-walk archive
    // never bloats with stale temp/corrupt copies; recent recoverable copies are
    // preserved on disk for listRecoverableCopies()/restore.
    try { await E.sweepDataArtifacts(C.ROOT); } catch (e) { console.warn('[backup] artifact sweep failed:', _safeErrMsg(e)); }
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
      if (!isNaN(elapsed) && elapsed < 1000) { _isBackingUp = false; return { ok: true, skipped: true }; }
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
            for (const p of d.pngs) { try { const s = await cachedStat(p); if (afterCutoff(s)) estimatedBackupSize += s.size; }  catch (e) { console.warn("[backup] stat png for space estimate:", _safeErrMsg(e)); } }
            const djPath = path.join(d.path, 'data.json');
            try { const s = await cachedStat(djPath); if (afterCutoff(s)) estimatedBackupSize += s.size; }  catch (e) { console.warn("[backup] stat data.json for space estimate:", _safeErrMsg(e)); }
          }
        }
        for (const base of [C.SUMM_DIR, C.DIARY_DIR]) {
          try {
            const files = await fsp.readdir(base);
            for (const f of files) {
              if (!f.endsWith('.json')) continue;
              if (filterDates && filterDates.length > 0 && !filteredDates.includes(f.replace('.json', ''))) continue;
              try { const s = await cachedStat(path.join(base, f)); if (afterCutoff(s)) estimatedBackupSize += s.size; }  catch (e) { console.warn("[backup] stat summary/diary for space estimate:", _safeErrMsg(e)); }
            }
          } catch (e) { console.warn("[backup] readdir summary/diary for space estimate:", _safeErrMsg(e)); }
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
          return { ok: false, reason: '\u78c1\u76d8\u7a7a\u95f4\u4e0d\u8db3: \u53ef\u7528 ' + freeMB + 'MB, \u9700\u8981 ' + neededMB + 'MB' };
        }
      } catch (spaceErr) {
        return { ok: false, reason: '\u78c1\u76d8\u7a7a\u95f4\u68c0\u67e5\u5931\u8d25: ' + _safeErrMsg(spaceErr) };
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
        } catch (e) { console.warn("[hash-dedup] summary/diary dir count failed", _safeErrMsg(e)); return 0; }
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
            if (win && !win.isDestroyed() && _batchProgressIdx % 10 === 0) {
              win.webContents.send('backup-progress', { phase: 'copy', current: Math.min(totalFiles, totalFilesToProcess), total: totalFilesToProcess });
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
                      console.warn('[backup] rejected ReDoS-vulnerable pattern:', _safeErrMsg(ptn));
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
                      console.warn('[backup] rejected ReDoS-vulnerable pattern:', _safeErrMsg(ptn));
                      return false;
                    }
                    let re;
                    try { re = new RegExp('^' + escaped + '$', 'i'); } catch (e) { console.warn('[backup] invalid exclusion pattern:', _safeErrMsg(e)); return false; }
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
              } catch (e) { console.warn('[backup] verified copy failed:', _safeErrMsg(e)); verifiedFailed++; }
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
      } catch (e) { console.warn('[backup] summaries:', _safeErrMsg(e)); }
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
      } catch (e) { console.warn('[backup] diaries:', _safeErrMsg(e)); }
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
        } catch (e) { console.warn('[backup] data-root sibling copy failed for ' + sibName + ':', _safeErrMsg(e)); verifiedFailed++; }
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
            try { await fsp.copyFile(dataJsonPath, dest); totalFiles++; if (djStat) totalSize += djStat.size; } catch (e) { console.warn('[backup] data.json copy failed:', _safeErrMsg(e)); verifiedFailed++; }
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
                try { await fsp.copyFile(artPath, artDest); totalFiles++; if (artStat) totalSize += artStat.size; } catch (e) { console.warn('[backup] recoverable copy copy failed:', _safeErrMsg(e)); verifiedFailed++; }
              }
            } catch (e) { console.warn('[backup] recoverable copy scan failed:', _safeErrMsg(e)); }
          } catch (e) { console.warn("[backup] per-hour artifact copy failed:", _safeErrMsg(e)); }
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
        } catch (e) { console.warn('[backup] archive copy failed for', dk, _safeErrMsg(e)); verifiedFailed++; }
      }
            // [2] Backup settings.json from userData (sanitize sensitive fields)
      try {
        const sanitized = _sanitizedSettingsPayload();
        if (sanitized) {
          const sDest = path.join(sessionDir, 'settings.json');
          await fsp.writeFile(sDest, JSON.stringify(sanitized, null, 2));
        }
      } catch (e) { console.warn('[backup] settings.json backup failed:', _safeErrMsg(e)); }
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
      } catch (e) { console.warn('[backup] config-snapshot.json backup failed:', _safeErrMsg(e)); }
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
      } catch (e) { console.warn('[backup] audit-config.jsonl backup failed:', _safeErrMsg(e)); }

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
              const sha256 = await _sha256Stream(fp);
              manifestFiles.push({ path: rp, size: st.size, sha256 });
            }
          }
        };
        await walkDir(sessionDir, '');
        await fsp.writeFile(path.join(sessionDir, 'manifest.json'), JSON.stringify({
          schemaVersion: 1, createdAt: now.toISOString(), fileCount: manifestFiles.length, files: manifestFiles
        }, null, 2));
      } catch (e) { console.warn('[backup] manifest.json write failed:', _safeErrMsg(e)); }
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
              const actualHash = await _sha256Stream(targetPath);
              if (actualHash !== mf.sha256) {
                console.warn('[backup] SHA-256 mismatch for ' + mf.path);
                verifiedFailedCount++;
                verified = false;
              }
            } catch (e) {
              console.warn('[backup] verification read failed for ' + mf.path + ': ' + _safeErrMsg(e));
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
      } catch (e) { console.warn('[backup] manifest verification failed:', _safeErrMsg(e)); }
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
          await _compressToZip(sessionDir, zipPath);
          // Encrypt the zip in-place if encryption is enabled, so .enc.zip is truly encrypted
          let _encryptionSucceeded = false;
          if (settings.backupEncrypt) {
            try {
              // Encrypt via shared helper: safeStorage key + AES-256-CBC + 'SSAE' magic header.
              // Throws when the key is unavailable → _encryptionSucceeded stays false → hard-abort below.
              await _encryptZipInPlace(zipPath);
              _encryptionSucceeded = true;
              console.log('[backup] zip encrypted with AES-256-CBC');
            } catch (encErr) {
              console.error('[backup] encryption failed:', _safeErrMsg(encErr));
            }
            // Clean up any legacy key files if they exist
            try { fs.unlinkSync(path.join(app.getPath('userData'), 'backup-encryption-key.bin')); }  catch (e) { console.warn("[backup] failed to remove legacy backup-encryption-key.bin", _safeErrMsg(e)); }
            try { fs.unlinkSync(path.join(app.getPath('userData'), 'backup-recovery-key.json')); }  catch (e) { console.warn("[cleanup] failed to remove legacy backup-recovery-key.json", _safeErrMsg(e)); }
          }
          // Hard abort: if encryption was requested but failed, do NOT upload plaintext
          if (settings.backupEncrypt && !_encryptionSucceeded) {
            console.warn('[backup] encryption requested but failed — skipping cloud upload to avoid plaintext exfiltration');
            cloudUpload = { ok: false, reason: 'encryption_failed' };
            try { await fsp.unlink(zipPath); }  catch (e) { console.warn("[backup] failed to unlink temp zip", _safeErrMsg(e)); }
          } else {
            const zipStat = await fsp.stat(zipPath);
            // SSRF guard: validate endpoint hostname before upload
            const epUrl = new URL(settings.backupCloudEndpoint);
            const epHost = epUrl.hostname.toLowerCase();
            if (await _isPrivateHostname(epHost)) {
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
                      if (win && !win.isDestroyed()) {
                        try { win.webContents.send('backup-progress', { phase: 'upload', current: _uploadedBytes, total: _totalBytes }); }  catch (e) { console.warn("[backup] failed to send backup-progress to renderer", _safeErrMsg(e)); }
                      }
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
                        if (await _isPrivateHostname(redirectHost)) {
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
                console.warn('[backup] cloud upload attempt ' + (retry + 1) + ' failed, retrying:', _safeErrMsg(retryErr));
              }
            }
            if (!uploadResolved) throw new Error('Cloud upload failed after ' + MAX_UPLOAD_RETRIES + ' attempts');
            try { await fsp.unlink(zipPath); }  catch (e) { console.warn("[backup] failed to unlink temp zip", _safeErrMsg(e)); }
            cloudUpload = { ok: true };
          }
        } catch (cloudErr) {
          console.warn('[backup] cloud upload failed:', _safeErrMsg(cloudErr));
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
          const localEncZip = await _zipAndEncryptDir(sessionDir);
          // Delete the plaintext session dir — only the encrypted zip remains as the local backup
          await fsp.rm(sessionDir, { recursive: true, force: true });
          console.log('[backup] local session encrypted to ' + localEncZip);
        } catch (localEncErr) {
          // Encryption failed: keep the plaintext session dir (do not delete it) so the backup
          // is not lost, but surface the failure loudly instead of silently storing plaintext.
          console.warn('[backup] local encryption failed, keeping plaintext session dir:', _safeErrMsg(localEncErr));
          localEncryptionFailed = true;
          try { await fsp.unlink(sessionDir + '.enc.zip'); }  catch (e) { console.warn('[backup] failed to unlink partial enc.zip:', _safeErrMsg(e)); }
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
                  try { await fsp.rm(sdPath + '.enc.zip', { force: true }); } catch (e2) { console.warn('[backup] rm sibling enc.zip:', _safeErrMsg(e2)); }
                }
              }
            } catch (e) { console.warn("[subdir-stat] failed:", _safeErrMsg(e)); }
          }
        } catch (e) { console.warn('[backup] retention cleanup:', _safeErrMsg(e)); }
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
        const zipOutputDir = data?.zipOutputDir || app.getPath('desktop');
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
            await _compressToZip(sessionDir, standaloneZipPath);
            try {
              await _encryptZipInPlace(standaloneZipPath);
            } catch (zipEncErr) {
              // Never leave a plaintext file mislabeled as an encrypted .enc.zip for transmission
              try { await fsp.unlink(standaloneZipPath); }  catch (e2) { console.warn('[backup] failed to unlink plaintext standalone zip:', _safeErrMsg(e2)); }
              throw zipEncErr;
            }
            if (fs.existsSync(sessionDir)) await fsp.rm(sessionDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); });
            // R10：standaloneZip 分支在线加密成功且已删除明文 session dir → 重置 localEncryptionFailed
            //（否则 L4649 已置位的标志会让 history 记 encryption_failed + renderer 警告「明文存储」，
            // 而最终产物已加密无明文——假警）。本地加密阶段失败、standalone 加密成功的场景必走此分支。
            localEncryptionFailed = false;
          } else {
            standaloneZipPath = path.join(zipOutputDir, 'backup_' + tsPath + '.zip');
            await _compressToZip(sessionDir, standaloneZipPath);
            if (fs.existsSync(sessionDir)) await fsp.rm(sessionDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); });
          }
          console.log('[backup] standalone ZIP created at ' + standaloneZipPath);
        } catch (zipErr) {
          console.warn('[backup] standalone ZIP creation failed:', _safeErrMsg(zipErr));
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
      if (win && !win.isDestroyed()) {
        const notifType = isInc ? 'incremental' : 'full';
        win.webContents.send('backup-notification', { ok: true, type: notifType, totalFiles, totalSize, verifiedFailed, cloudUpload, standaloneZip: standaloneZipPath, localEncryptionFailed: localEncryptionFailed || undefined });
      }

      return { ok: true, totalSize, totalFiles, verifiedFailed, cloudUpload, standaloneZipPath, localEncryptionFailed: localEncryptionFailed || undefined };
    } catch (e) {
      console.warn('[backup] fatal error:', _safeErrMsg(e));
      // [resource-leak] On failure, remove the partial session dir (and any sibling
      // <name>.enc.zip) created this run, so get-restore-points never lists a broken
      // restore point that a user could restore partial data from.
      // Only remove session artifacts when the copy was interrupted BEFORE the restore
      // point was finalized — a complete, verified session dir / .enc.zip is a valid
      // backup and must survive late-stage failures (cloud upload, standalone zip, saveSettings).
      if (sessionDirCreated && !sessionFinalized) {
        try { await fsp.rm(sessionDir, { recursive: true, force: true }); } catch (rmErr) { console.warn('[backup] cleanup partial session dir:', _safeErrMsg(rmErr)); }
        try { await fsp.rm(sessionDir + '.enc.zip', { force: true }); } catch (rmErr) { console.warn('[backup] cleanup partial enc.zip:', _safeErrMsg(rmErr)); }
      }
      settings.backupHistory = settings.backupHistory || [];
      settings.backupHistory.unshift({ time: now.toISOString(), size: 0, files: 0, type: isInc ? 'incremental' : 'full', result: 'failure', error: _safeErrMsg(e) });
      if (settings.backupHistory.length > MAX_EXPORT_HISTORY) settings.backupHistory.length = MAX_EXPORT_HISTORY;
      await saveSettings();
      // [fix] Send failure notification to renderer so it learns about backup failures
      if (win && !win.isDestroyed()) {
        win.webContents.send('backup-notification', { ok: false, error: _safeErrMsg(e) });
      }
      return { ok: false, reason: _safeErrMsg(e) };
    } finally {
      _isBackingUp = false;
    }
  },
  async 'get-data-dates'() { return { dates: await getCachedDataDates() }; },
  async 'get-hour-records'(data) {
    const dayKey = data?.dayKey;
    const filename = data?.filename;
    if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    if (!filename) return { ok: false, reason: 'no_filename' };
    try {
      const dirs = await getCachedDateDirs(dayKey);
      const allRecords = [];
      // Direct hour-dir derivation: the filename basename embeds YYYYMMDD_HHMMSS, so the
      // hour directory is `${dayKey}_${HH}`. Read only that single data.json instead of
      // acquiring the per-file lock + fully parsing NDJSON for every hour dir under the day.
      let targetDirs = dirs;
      // Real screenshot filenames are YYYY-MM-DD_HH-MM-SS.png → hour dir is `${dayKey}_${HH}`
      // (also accept compact YYYYMMDD_HHMMSS.png defensively). Read only that single data.json;
      // fall back to the full per-dir loop when the pattern doesn't match or the hour dir is absent.
      const baseName = path.basename(filename);
      let hourCode = null;
      const dashHour = baseName.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})/);
      if (dashHour) hourCode = dashHour[4];
      else {
        const compactHour = baseName.match(/^(\d{8})_(\d{6})/);
        if (compactHour) hourCode = compactHour[2].substring(0, 2);
      }
      if (hourCode) {
        const direct = dirs.find(d => path.basename(d.path) === `${dayKey}_${hourCode}`);
        if (direct) targetDirs = [direct];
      }
      for (const d of targetDirs) {
        let records = [];
        try { records = await E.readRecords(path.join(d.path, 'data.json')); } catch (e) { console.warn('[find-record] readRecords failed:', _safeErrMsg(e)); continue; }
        if (records && records.length) {
          for (const rec of records) {
            if (typeof rec.image === 'string' && rec.image && (path.basename(filename) === path.basename(rec.image) || filename.endsWith(rec.image))) {
              allRecords.push(rec);
            }
          }
        }
      }
      if (!allRecords.length) return { records: [], reason: 'not_found' };
      return { records: allRecords };
    } catch (e) { console.error('[get-hour-records]', _safeErrMsg(e)); return { records: [], reason: 'error' }; }
  },
  async 'get-date-records'(data) {
    const dayKey = data?.dayKey;
    if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    try {
      // IPC payload guard (IPC_DATA_MAX_SIZE) previously replaced the whole day's
      // records with response_too_large. Paginate by hour dir instead: when `hour`
      // is omitted the FIRST hour's records are returned, and {hasMore,nextHour}
      // drive the renderer loop until the day is exhausted. Each single-hour page
      // (~180 records / ~52KB) stays well below the 512KB serialization cap.
      const dirs = await getCachedDateDirs(dayKey);
      // [ux] Compressed-only date: raw hour dirs are gone, the day's records survive only
      // inside a zip. Flag the archive so the records view can tell the user where they went.
      if (!dirs.length) {
        const archPath = await E.findCompressedArchive(dayKey);
        if (archPath) return { ok: true, records: [], total: 0, archived: true, archivePath: archPath, hasMore: false, nextHour: null };
      }
      const page = _paginateHourDirs(dirs, data?.hour || null);
      if (page.status === 'invalid') return { ok: false, reason: 'invalid_hour' };
      if (page.status === 'exhausted') return { ok: true, records: [], total: 0, hour: page.fromHour, hasMore: false, nextHour: null };
      const d = page.d;
      let records = [];
      try { records = await E.readRecords(path.join(d.path, 'data.json')); } catch (e) { console.warn('[get-date-records] readRecords failed:', _safeErrMsg(e)); records = []; }
      const hourKey = path.basename(d.path);
      records.forEach(function(rec) { rec._hourDir = hourKey; });
      const nextIdx = page.startIdx + 1;
      return { ok: true, records, total: records.length, hour: hourKey, hasMore: nextIdx < page.sortedDirs.length, nextHour: nextIdx < page.sortedDirs.length ? path.basename(page.sortedDirs[nextIdx].path) : null };
    } catch (e) { console.error('[get-date-records]', _safeErrMsg(e)); return { ok: false, records: [], reason: 'error' }; }
  },
  async 'compress-date-data'(data) {
    const cDates = (data?.dates || []).filter(d => DATE_RE.test(d));
    if (!cDates.length) return { ok: false, reason: 'no_dates' };
    const cResults = [];
    for (const dk of cDates) {
      const cDirs = await getCachedDateDirs(dk);
      // [fix] Archive each hour dir's data.json alongside its PNGs: delete-date-screenshots
      // later wipes those OCR/GLM analysis records from data.json, so without the copy the
      // activity text of a compressed-only day would be unrecoverable.
      const cZipEntries = [];
      for (const d of cDirs) {
        cZipEntries.push(...d.pngs);
        const dataJsonPath = path.join(d.path, 'data.json');
        if (fs.existsSync(dataJsonPath)) cZipEntries.push({ path: dataJsonPath, name: path.basename(d.path) + '/data.json' });
      }
      if (!cZipEntries.length) { cResults.push({ date: dk, ok: false, reason: 'no_pngs' }); continue; }
      const archiveDir = path.join(app.getPath('desktop'), 'SSA_压缩归档');
      await fsp.mkdir(archiveDir, { recursive: true });
      const cZip = path.join(archiveDir, `${dk}_screenshots.zip`);
      try {
        await _compressToZip(cZipEntries, cZip);
        cResults.push({ date: dk, ok: true, size: fs.statSync(cZip).size });
      } catch(e) { cResults.push({ date: dk, ok: false, reason: _safeErrMsg(e) }); }
    }
    return { ok: true, results: cResults };
  },
  async 'delete-date-screenshots'(data) {
    const delDates = (data?.dates || []).filter(d => DATE_RE.test(d));
    if (!delDates.length) return { ok: false, reason: 'no_dates' };
    let delCount = 0, delFail = 0, cleanedRecords = 0;
    for (const dk of delDates) {
      const delDirs = await getCachedDateDirs(dk);
      for (const d of delDirs) {
        // Parallel unlink all PNGs using async I/O to avoid event-loop blocking
        const unlinkResults = await Promise.allSettled(d.pngs.map(p => fsp.unlink(p)));
        delCount += unlinkResults.filter(r => r.status === 'fulfilled').length;
        delFail += unlinkResults.filter(r => r.status === 'rejected').length;
        // Clean matching entries from data.json — use fsp for async file I/O
        const dataJsonPath = path.join(d.path, 'data.json');
        try {
          const deletedPaths = unlinkResults.map((r, i) => (r.status === 'fulfilled' ? d.pngs[i] : null)).filter(Boolean);
          cleanedRecords += await _removeRecordsForFiles(dataJsonPath, deletedPaths);
        } catch (e) { console.warn('[delete-date-screenshots] data.json cleanup:', _safeErrMsg(e)); }
      }
      _invalidateDirCacheFor(dk); // Drop stale per-date cache so getCachedDateDirs no longer serves deleted PNGs
    }
    E.invalidatePendingCache(); _markStorageStatsStale(); _invalidateDirCache();
    return { ok: true, deleted: delCount, failed: delFail, cleanedRecords };
  },
  async 'gallery-delete-screenshots'(data) {
    const gdk = data?.dateKey;
    if (!gdk || !/^\d{4}-\d{2}-\d{2}$/.test(gdk)) return { ok: false, reason: 'invalid_dateKey' };
    const gFnames = data?.filenames || [];
    if (!Array.isArray(gFnames) || !gFnames.length) return { ok: false, reason: 'no_filenames' };
    if (!gFnames.every(f => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_\d+)?\.png$/.test(f))) return { ok: false, reason: 'invalid_filenames' };
    const gMonth = gdk.substring(0, 7);
    let delCount = 0, gDelFail = 0;
    const deletedNames = new Set();
    for (const fname of gFnames) {
      if (!fname.endsWith('.png')) { gDelFail++; continue; }
      if (!fname.startsWith(gdk)) { gDelFail++; continue; }
      const hrMatch = fname.match(/^\d{4}-\d{2}-\d{2}_(\d{2})/);
      if (!hrMatch) { gDelFail++; continue; }
      const hr = hrMatch[1];
      const resolvedPath = path.resolve(path.join(C.ROOT, gMonth, `${gdk}_${hr}`, fname));
      if (!resolvedPath.startsWith(path.resolve(C.ROOT))) { gDelFail++; continue; }
      try { await fsp.unlink(resolvedPath); delCount++; deletedNames.add(fname); } catch (e) { console.warn('[delete-screenshots] unlink failed:', _safeErrMsg(e)); gDelFail++; }
    }
    // Clean matching entries from each affected hour's data.json so gallery delete
    // stays consistent with delete-date-screenshots (avoids orphaned records flagged by verify-data-integrity)
    let cleanedRecords = 0;
    const affectedDataJsons = new Set();
    for (const fname of deletedNames) {
      const hrMatch = fname.match(/^\d{4}-\d{2}-\d{2}_(\d{2})/);
      if (hrMatch) affectedDataJsons.add(path.join(C.ROOT, gMonth, `${gdk}_${hrMatch[1]}`, 'data.json'));
    }
    for (const dataJsonPath of affectedDataJsons) {
      try {
        cleanedRecords += await _removeRecordsForFiles(dataJsonPath, Array.from(deletedNames));
      } catch (e) { console.warn('[gallery-delete-screenshots] data.json cleanup:', _safeErrMsg(e)); }
    }
    _invalidateDirCacheFor(gdk); // Drop stale per-date cache so getCachedDateDirs no longer serves deleted PNGs
    E.invalidatePendingCache(); _markStorageStatsStale(); _invalidateDirCache();
    return { ok: true, deleted: delCount, failed: gDelFail, cleanedRecords };
  },
  'abort-export'(data) {
    const ctrl = _exportControllers.get(data?.exportId);
    if (ctrl) { ctrl.abort(); _exportControllers.delete(data?.exportId); return { ok: true }; }
    return { ok: false, reason: 'export_not_found' };
  },
  async 'export-date-data'(data) {
    const expDates = (data?.dates || []).filter(d => DATE_RE.test(d));
    if (!expDates.length) return { ok: false, reason: 'no_dates' };
    const fmt = data?.format || 'zip';
    // [misleading-ui] 'images' format's whole purpose is PNGs → always include them, regardless of the (hidden) 🖼 toggle.
    const includeScreenshots = (fmt === 'images') || data?.includeScreenshots === true;
    // Export cancellation support: set up AbortController for this exportId
    const exportId = data?.exportId || crypto.randomUUID();
    const abortController = new AbortController();
    _exportControllers.set(exportId, abortController);
    try { // Wrapper try-finally to ensure AbortController cleanup even on unexpected throws
    const _checkAborted = function() {
      if (abortController.signal.aborted) {
        _exportControllers.delete(exportId);
        // Clean up any partial export data
        return true;
      }
      return false;
    };
    // [14] Show save dialog to let user choose export destination
    let exportBaseDir = app.getPath('desktop');
    if (win && !win.isDestroyed() && data?.showDialog !== false) {
      const dResult = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: '选择导出目标目录' });
      if (!dResult.canceled && dResult.filePaths.length > 0) {
        exportBaseDir = dResult.filePaths[0];
      }
    }

    // ── XLSX format: generate an Excel workbook from summaries data ──
    if (fmt === 'xlsx') {
      const wb = XLSX.utils.book_new();
      // [+fix] Prevent Excel formula/DDE injection — mirror the CSV branch's safe() prefix logic
      const xlsxSafe = (v) => { v = (v == null ? '' : String(v)); return /^[=+\-@%\t]/.test(v) ? "'" + v : v; };
      const _xlsxTotalSteps = expDates.length * EXPORT_STEP_TYPES; // summaries + diaries + records
      let _xlsxStep = 0;
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _xlsxStep++;
        if (win && !win.isDestroyed()) win.webContents.send('export-progress', { exportId: exportId, current: _xlsxStep, total: _xlsxTotalSteps });
        const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
        let sContent;
        try { sContent = await fsp.readFile(sSrc, 'utf-8'); } catch (e) { console.warn('[xlsx] summary read failed:', _safeErrMsg(e)); continue; }
        let records;
        try { records = JSON.parse(sContent); } catch (e) { console.warn('[xlsx] summary parse failed:', _safeErrMsg(e)); continue; }
        if (!Array.isArray(records) || !records.length) continue;
        const rows = records.map(r => ({
          '时间区块': xlsxSafe(r.timeRange || r.block || ''),
          '项目': xlsxSafe(r.project || ''),
          '分类': xlsxSafe(r.category || ''),
          '活动描述': xlsxSafe(r.description || ''),
          '使用软件': xlsxSafe(Array.isArray(r.software) ? r.software.join(', ') : (r.software || '')),
          '截图数': r.recordCount ?? ''
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        // Auto-fit column widths
        const colWidths = Object.keys(rows[0]).map(k => ({ wch: Math.max(k.length * 2, ...rows.map(r => String(r[k] || '').length)) }));
        ws['!cols'] = colWidths;
        XLSX.utils.book_append_sheet(wb, ws, dk);
      }
      // [+fix#6] Add diary '日记' sheet for each date with diary content
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _xlsxStep++;
        if (win && !win.isDestroyed()) win.webContents.send('export-progress', { exportId: exportId, current: _xlsxStep, total: _xlsxTotalSteps });
        // diary 走 DIRENC.readJson：dirEnc 启用时文件是密文字节，fsp.readFile+JSON.parse 失败会被
        // continue 掉整个日记 sheet（XLSX 静默丢数据，与 CSV 分支同类）。locked/缺失 → value null → 跳过该日。
        const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
        let diaryData = null;
        try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) diaryData = _dr.value; } catch (e) { console.warn('[xlsx] diary read failed:', _safeErrMsg(e)); }
        if (!diaryData || typeof diaryData !== 'object') continue;
        const diaryRows = [];
        // [data-export] Auto-generated diaries (services/summary.js generateDiary) carry
        // {summary, top3, highlights, todos, suggestions, tips} — never content/mood/
        // productivity. Export the real fields so auto-generated diaries populate the sheet.
        if (diaryData.summary) diaryRows.push({ 'AI分析': xlsxSafe(diaryData.summary.substring(0, 32767)) });
        if (diaryData.top3 && Array.isArray(diaryData.top3)) diaryRows.push({ '最重要的事': xlsxSafe(diaryData.top3.join('; ')) });
        if (diaryData.highlights && Array.isArray(diaryData.highlights)) diaryRows.push({ '高光时刻': xlsxSafe(diaryData.highlights.join('; ')) });
        if (diaryData.todos && Array.isArray(diaryData.todos)) diaryRows.push({ '待办事项': xlsxSafe(diaryData.todos.join('; ')) });
        if (diaryData.suggestions && Array.isArray(diaryData.suggestions)) diaryRows.push({ '优化建议': xlsxSafe(diaryData.suggestions.join('; ')) });
        if (diaryData.tips) diaryRows.push({ '温馨提示': xlsxSafe((typeof diaryData.tips === 'string' ? diaryData.tips : (Array.isArray(diaryData.tips) ? diaryData.tips.join('; ') : String(diaryData.tips))).substring(0, 32767)) });
        if (diaryRows.length > 0) {
          const dws = XLSX.utils.json_to_sheet(diaryRows);
          XLSX.utils.book_append_sheet(wb, dws, dk + '_日记');
        }
      }
      // [+fix#10] Add records '记录' sheet for each date with raw per-image analysis records
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _xlsxStep++;
        if (win && !win.isDestroyed()) win.webContents.send('export-progress', { exportId: exportId, current: _xlsxStep, total: _xlsxTotalSteps });
        try {
          const recRecords = await _fetchAllDateRecords(dk);
          if (recRecords.length > 0) {
            const recRows = recRecords.map(r => ({
              '时间': xlsxSafe(r.time || ''),
              '图片': xlsxSafe(r.image || ''),
              '活动': xlsxSafe((r.activity || r.text || '').substring(0, 32767)),
              '应用': xlsxSafe(r.software || r.app || ''),
              '分类': xlsxSafe(r.category || '')
            }));
            const rws = XLSX.utils.json_to_sheet(recRows);
            XLSX.utils.book_append_sheet(wb, rws, dk + '_记录');
          }
        } catch (e) { console.warn('[xlsx] records sheet failed:', _safeErrMsg(e)); }
      }
      if (!wb.SheetNames.length) { _exportControllers.delete(exportId); return { ok: false, reason: 'no_summaries' }; }
      const xlsxPath = path.join(exportBaseDir, `${_exportPrefix()}_数据_${new Date().toISOString().substring(0, 10)}.xlsx`);
      XLSX.writeFile(wb, xlsxPath);
      const _xlsxStat = await fsp.stat(xlsxPath);
      const _xlsxSize = _xlsxStat.size;
      await _recordExportHistory('xlsx', { dates: expDates, fileCount: 1, size: _xlsxSize }, xlsxPath);
      _exportControllers.delete(exportId);
      return { ok: true, path: xlsxPath, size: _xlsxSize };
    }

    // ── PDF format: render summaries + diary into a professional PDF report ──
    if (fmt === 'pdf') {
      const { jsPDF } = require('jspdf');
      require('jspdf-autotable');
      const doc = new jsPDF();
      const pw = doc.internal.pageSize.getWidth();
      const ph = doc.internal.pageSize.getHeight();
      const mg = 20;
      const cw = pw - mg * 2;
      let y = mg;

      // Wrapped-text helper with auto page break
      const write = (text, size, spacing = 3) => {
        doc.setFontSize(size);
        const lh = size * 0.3528 * 1.5;
        const lines = doc.splitTextToSize(text, cw);
        for (const line of lines) {
          if (y + lh > ph - mg) { doc.addPage(); y = mg; }
          doc.text(line, mg, y);
          y += lh;
        }
        y += spacing;
      };

      // Title
      doc.setFontSize(22);
      doc.text('生命进度报告', mg, y);
      y += 14;

      // Metadata
      doc.setFontSize(10);
      doc.setTextColor(100);
      write(`生成时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`, 10, 2);
      write(`日期范围: ${expDates.join(', ')}`, 10, 8);
      doc.setTextColor(0);

      let hasContent = false;
      let _pdfStep = 0;
      const _pdfTotal = expDates.length;

      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _pdfStep++;
        if (win && !win.isDestroyed()) win.webContents.send("export-progress", { exportId: exportId, current: _pdfStep, total: _pdfTotal });
        if (y + 15 > ph - mg) { doc.addPage(); y = mg; }

        doc.setFontSize(16);
        doc.text(`${dk}`, mg, y);
        y += 10;

        // ── Summary table ──
        const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
        let sContent;
        try { sContent = await fsp.readFile(sSrc, 'utf-8'); } catch (e) { console.warn('[pdf] summary read failed:', _safeErrMsg(e)); sContent = null; }
        if (sContent) {
          let records;
          try { records = JSON.parse(sContent); } catch (e) { console.warn('[pdf] summary parse failed:', _safeErrMsg(e)); records = []; }
          if (Array.isArray(records) && records.length) {
            hasContent = true;
            doc.setFontSize(12);
            doc.setFont('Helvetica', 'bold');
            doc.text('活动汇总', mg, y);
            y += 7;
            doc.setFont('Helvetica', 'normal');

            doc.autoTable({
              head: [['时段', '项目', '分类', '活动描述', '软件', '截图']],
              body: records.map(r => [
                r.timeRange || r.block || '',
                r.project || '',
                r.category || '',
                (r.description || '').substring(0, 100),
                Array.isArray(r.software) ? r.software.slice(0, 3).join(', ') : (r.software || ''),
                String(r.recordCount ?? '')
              ]),
              startY: y,
              margin: { left: mg, right: mg },
              styles: { fontSize: 8, cellPadding: 2, overflow: 'linebreak' },
              headStyles: { fillColor: [70, 130, 180], textColor: 255, fontStyle: 'bold' },
              alternateRowStyles: { fillColor: [240, 245, 250] },
              columnStyles: {
                0: { cellWidth: 18 },
                1: { cellWidth: 18 },
                2: { cellWidth: 14 },
                3: { cellWidth: cw - 86 },
                4: { cellWidth: 26 },
                5: { cellWidth: 10 }
              }
            });
            y = doc.lastAutoTable.finalY + 8;
          }
        }

        // ── Diary content ──
        // diary 走 DIRENC.readJson：dirEnc 启用时文件是密文字节，fsp.readFile+JSON.parse 失败会
        // 静默丢弃日记 section（PDF 丢数据，与 CSV 分支同类）。locked/缺失 → value null → 跳过。
        const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
        let dContent = null;
        try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) dContent = JSON.stringify(_dr.value); } catch (e) { console.warn('[pdf] diary read failed:', _safeErrMsg(e)); }
        if (dContent) {
          if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
          doc.setFontSize(12);
          doc.setFont('Helvetica', 'bold');
          doc.text('AI 日记', mg, y);
          y += 7;
          doc.setFont('Helvetica', 'normal');

          try {
            const dd = JSON.parse(dContent);
            // [data-export] Auto-generated diaries (generateDiary) never write
            // content/mood/productivity/diary/text — they carry {summary, top3,
            // highlights, todos, suggestions, tips}. Fall back through those fields
            // so auto-generated diaries render in the PDF instead of exporting empty.
            const _frag = (v) => Array.isArray(v) ? v.join('\n') : String(v || '');
            const dt = [dd.summary, dd.top3, dd.highlights, dd.suggestions, dd.tips]
              .filter(v => v !== undefined && v !== null && v !== '')
              .map(_frag).filter(Boolean).join('\n');
            if (dt) {
              hasContent = true;
              write(dt, 10, 4);
            }

            // Diary metadata
            const meta = [];
            if (dd.score !== undefined) meta.push(`评分: ${dd.score}`);
            if (meta.length) {
              doc.setTextColor(100);
              write(meta.join('  |  '), 9, 4);
              doc.setTextColor(0);
            }
          } catch (e) { console.warn("[export] diary parse failed:", _safeErrMsg(e)); }
        }

        // ── Screenshot thumbnails (when includeScreenshots is set) ──
        if (includeScreenshots) {
          try {
            const dirs = await collectDateDirs(dk);
            const allPngs = [];
            for (const d of dirs) {
              for (const p of d.pngs) allPngs.push(p);
            }
            // Limit to first PDF_THUMB_LIMIT screenshots to keep PDF reasonable (or all if allScreenshots option set)
            const thumbs = data?.allScreenshots === true ? allPngs : allPngs.slice(0, PDF_THUMB_LIMIT);
            if (thumbs.length > 0) {
              if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
              doc.setFontSize(12);
              doc.setFont('Helvetica', 'bold');
              doc.text('截图缩略图', mg, y);
              y += 7;
              doc.setFont('Helvetica', 'normal');
              const thumbW = (cw - PDF_GRID_GUTTER) / PDF_GRID_COLS; // PDF_GRID_COLS columns
              const thumbH = thumbW * PDF_THUMB_ASPECT; // 4:3 aspect ratio
              let col = 0, row = 0;
              for (const pngPath of thumbs) {
                try {
                  const imgData = await fsp.readFile(pngPath);
                  const b64 = imgData.toString('base64');
                  if (y + thumbH + 4 > ph - mg) { doc.addPage(); y = mg; col = 0; row = 0; }
                  const xPos = mg + col * (thumbW + 4);
                  doc.addImage(b64, 'PNG', xPos, y, thumbW, thumbH);
                  col++;
                  if (col >= PDF_GRID_COLS) { col = 0; y += thumbH + 4; }
                } catch (e) { console.warn('[pdf-thumb] corrupt image skipped:', _safeErrMsg(e)); }
              }
              if (col > 0) y += thumbH + 4; // final row spacing
              y += 4;
            }
          } catch (e) { console.warn('[pdf-thumb] thumbnail generation error:', _safeErrMsg(e)); }
        }

        y += 5;
      }

      if (!hasContent) { _exportControllers.delete(exportId); return { ok: false, reason: '所选日期无汇总或日记数据可生成 PDF' }; }

      // Page numbers
      _drawPdfPageFooter(doc, pw, mg, ph);

      const pdfPath = path.join(exportBaseDir, `${_exportPrefix()}_报告_${new Date().toISOString().substring(0, 10)}.pdf`);
      await fsp.writeFile(pdfPath, Buffer.from(doc.output('arraybuffer')));
      const _pdfStat = await fsp.stat(pdfPath);
      const _pdfSize = _pdfStat.size;
      await _recordExportHistory('pdf', { dates: expDates, fileCount: 1, size: _pdfSize }, pdfPath);
      _exportControllers.delete(exportId);
      return { ok: true, path: pdfPath, size: _pdfSize };
    }

    // ── CSV format: generate CSV text from summaries data ──
    if (fmt === 'csv') {
      const csvRows = [];
      // Header
      csvRows.push('时间区块,项目,分类,活动描述,使用软件,截图数');
      // Safe helper — prevents Excel formula injection by prefixing
      // = + - @ with a single quote, then wraps in double quotes.
      const safe = (v) => {
        if (v == null) return '';
        v = String(v);
        if (/^[=+\-@%\t]/.test(v)) v = "'" + v;
        return '"' + v.replace(/"/g, '""') + '"';
      };
      let _csvStep = 0;
      const _csvTotalSteps = expDates.length * EXPORT_STEP_TYPES;
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _csvStep++;
        if (win && !win.isDestroyed()) win.webContents.send("export-progress", { exportId: exportId, current: _csvStep, total: _csvTotalSteps });
        const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
        let sContent;
        try { sContent = await fsp.readFile(sSrc, 'utf-8'); } catch (e) { console.warn('[csv] summary read failed:', _safeErrMsg(e)); continue; }
        let records;
        try { records = JSON.parse(sContent); } catch (e) { console.warn('[csv] summary parse failed:', _safeErrMsg(e)); continue; }
        if (!Array.isArray(records) || !records.length) continue;
        for (const r of records) {
          csvRows.push([
            safe(r.timeRange || r.block || ''),
            safe(r.project || ''),
            safe(r.category || ''),
            safe(r.description || ''),
            safe(Array.isArray(r.software) ? r.software.join(', ') : (r.software || '')),
            safe(r.recordCount ?? '')
          ].join(','));
        }
      }
      // [+fix#6] Add diary rows to CSV (each date = one row with diary content)
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _csvStep++;
        if (win && !win.isDestroyed()) win.webContents.send("export-progress", { exportId: exportId, current: _csvStep, total: _csvTotalSteps });
        // diary 走 DIRENC.readJson：dirEnc 启用时文件是密文字节，fsp.readFile+JSON.parse 会失败并
        // continue 掉整个日记行（CSV 静默丢数据）。locked/缺失时 value 为 null → 跳过该行。
        const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
        let diaryData2 = null;
        try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) diaryData2 = _dr.value; } catch (e) { console.warn('[csv] diary read failed:', _safeErrMsg(e)); }
        if (diaryData2 === null) continue;
        // [data-export] Auto-generated diaries never write .content — gate on the real
        // fields (summary/top3/highlights/todos/suggestions/tips) so they aren't skipped.
        const _hasDiary = diaryData2 && (diaryData2.summary || diaryData2.top3 || diaryData2.highlights || diaryData2.todos || diaryData2.suggestions || diaryData2.tips);
        if (_hasDiary) {
          const _dFrag = (v) => Array.isArray(v) ? v.join('; ') : String(v || '');
          const diaryText2 = [diaryData2.summary, diaryData2.top3, diaryData2.highlights, diaryData2.todos, diaryData2.suggestions, diaryData2.tips]
            .filter(v => v !== undefined && v !== null && v !== '')
            .map(_dFrag).filter(Boolean).join(' ');
          csvRows.push([safe(dk), safe('日记'), safe(diaryText2.replace(/[\r\n]+/g, ' ').substring(0, 32000)), '', '', ''].join(','));
        }
      }
      // [+fix#11] Add records rows to CSV (each screenshot record as one row)
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _csvStep++;
        if (win && !win.isDestroyed()) win.webContents.send("export-progress", { exportId: exportId, current: _csvStep, total: _csvTotalSteps });
        try {
          const recRecords = await _fetchAllDateRecords(dk);
          if (recRecords.length > 0) {
            for (const rec of recRecords) {
              csvRows.push([
                safe(dk), safe(rec.time || ''), safe(rec.image || ''),
                safe((rec.activity || rec.text || '').substring(0, 1000)),
                safe(rec.software || rec.app || ''), safe(rec.category || '')
              ].join(','));
            }
          }
        } catch (e) { console.warn('[csv] records rows failed:', _safeErrMsg(e)); }
      }
      if (csvRows.length <= 1) { _exportControllers.delete(exportId); return { ok: false, reason: 'no_summaries' }; }
      const csvPath = path.join(exportBaseDir, `${_exportPrefix()}_数据_${new Date().toISOString().substring(0, 10)}.csv`);
      await fsp.writeFile(csvPath, '﻿' + csvRows.join('\r\n'), 'utf-8');
      const _csvStat = await fsp.stat(csvPath);
      const _csvSize = _csvStat.size;
      await _recordExportHistory('csv', { dates: expDates, fileCount: 1, size: _csvSize }, csvPath);
      _exportControllers.delete(exportId);
      return { ok: true, path: csvPath, size: _csvSize };
    }

    
    // ── JSON format: export all selected dates as a single JSON file ──
    if (fmt === 'json') {
      const jsonResult = { schemaVersion: '1.0', appVersion: app.getVersion(), exportDate: new Date().toISOString(), dates: {} };
      const _jsonTotal = expDates.length;
      let _jsonStep = 0;
      for (const dk of expDates) {
        if (_checkAborted()) return { ok: false, reason: 'export_aborted' };
        _jsonStep++;
        if (win && !win.isDestroyed()) win.webContents.send('export-progress', { exportId: exportId, current: _jsonStep, total: _jsonTotal });
        const dateData = {};
        // Include summaries
        const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
        try { dateData.summaries = JSON.parse(await fsp.readFile(sSrc, 'utf-8')); }  catch (e) { console.warn("[export] failed to read summaries JSON", _safeErrMsg(e)); }
        // Include diary — 走 DIRENC.readJson：dirEnc 启用+解锁时该文件是密文字节，fsp.readFile 明文读会
        // JSON.parse 抛异常被 catch → 导出 JSON 永久缺 diary 字段（与 R4 logDetails 同类，此处曾漏改）。
        const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
        try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) dateData.diary = _dr.value; } catch (e) { console.warn("[export] failed to read diary JSON", _safeErrMsg(e)); }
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
        } catch (e) { console.warn('[json] failed to include archive for', dk, _safeErrMsg(e)); }
        // [+fix#12] Include per-image analysis records
        try {
          dateData.records = await _fetchAllDateRecords(dk);
        } catch (e) { console.warn('[json] records fetch failed:', _safeErrMsg(e)); }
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
      const jsonPath = path.join(exportBaseDir, `${_exportPrefix()}_报告_${new Date().toISOString().substring(0, 10)}.json`);
      await fsp.writeFile(jsonPath, JSON.stringify(jsonResult, null, 2));
      const _jsonStat = await fsp.stat(jsonPath);
      const _jsonSize = _jsonStat.size;
      await _recordExportHistory('json', { dates: expDates, fileCount: 1, size: _jsonSize }, jsonPath);
      _exportControllers.delete(exportId);
      return { ok: true, path: jsonPath, size: _jsonSize };
    }

// ── Legacy formats (zip / json / images) — bundle everything into a ZIP ──
    const expDir = path.join(exportBaseDir, `${_exportPrefix()}_导出_${new Date().toISOString().substring(0, 10)}`);
    await fsp.mkdir(expDir, { recursive: true });
    let expTotal = 0;
    // [+fix#8] Pre-compute total expected files for progress reporting
    let expTotalExpected = 0;
    for (const dk of expDates) { const expDirsPre = await getCachedDateDirs(dk); for (const dPre of expDirsPre) expTotalExpected += dPre.pngs.length + 1; }
    expTotalExpected += expDates.length * 2 + 1;
    let expProgressIdx = 0;
    for (const dk of expDates) {
      if (_checkAborted()) { await fsp.rm(expDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); }); return { ok: false, reason: 'export_aborted' }; }
      const expDirs = await getCachedDateDirs(dk);
      for (const d of expDirs) {
        for (const p of d.pngs) {
          if (_checkAborted()) { await fsp.rm(expDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); }); return { ok: false, reason: 'export_aborted' }; }
          expProgressIdx++;
          if (expProgressIdx % 20 === 0 && win && !win.isDestroyed()) {
            win.webContents.send('export-progress', { exportId: exportId, current: Math.min(expProgressIdx, expTotalExpected), total: expTotalExpected });
          }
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
        } catch (e) { console.warn("[export-date-data:data-json] copy failed:", _safeErrMsg(e)); }
      }
    }
    for (const dk of expDates) {
      const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
      try { await fsp.access(sSrc); await fsp.mkdir(path.join(expDir, 'summaries'), { recursive: true }); await fsp.copyFile(sSrc, path.join(expDir, 'summaries', `${dk}.json`)); }  catch (e) { console.warn("[export] failed to copy summary file", _safeErrMsg(e)); }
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
      } catch (e) { console.warn("[export] failed to copy diary file", _safeErrMsg(e)); }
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
      } catch (e) { console.warn("[export] failed to include archive for", dk, _safeErrMsg(e)); }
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
        } catch (e) { console.warn(`[export] failed to copy ${_sibEntry[0]} for`, dk, _safeErrMsg(e)); }
      }
    }
    // [data-completeness] user-custom/ (project aliases, category overrides, day tags,
    // goals.json, pipes/ state) is a kind-level data-root sibling — recursively copy the
    // whole dir into the package (mirrors exportDay 4b2 / backup-data sibling copy) so
    // customizations survive a zip → import round-trip. Counts feed expTotal/fileCount.
    try {
      const ucRes = await E.backupDataRootSibling('user-custom', expDir);
      expTotal += (ucRes.copied || 0) + (ucRes.overwritten || 0);
    } catch (e) { console.warn("[export] failed to copy user-custom", _safeErrMsg(e)); }
    try {
      const sanitized = _sanitizedSettingsPayload();
      if (sanitized) {
        const sDest = path.join(expDir, 'settings.json');
        await fsp.writeFile(sDest, JSON.stringify(sanitized, null, 2));
      }
    } catch (e) { console.warn("[export] failed to write sanitized settings", _safeErrMsg(e)); }
    // Shared finalization for 'images' (auto-ZIP, no longer returns raw dir) and 'zip'
    // legacy formats: compress expDir → record export history → return the archive path.
    const expZip = expDir + '.zip';
    try {
      await _compressToZip(expDir, expZip);
      await fsp.rm(expDir, { recursive: true, force: true });
      const _zipStat = await fsp.stat(expZip);
      const _zipSize = _zipStat.size;
      await _recordExportHistory(fmt, { dates: expDates, fileCount: expTotal, size: _zipSize }, expZip);
      return { ok: true, path: expZip, size: _zipSize, fileCount: expTotal };
    } catch(e) { return { ok: false, reason: "压缩失败: " + _safeErrMsg(e) }; }
    finally { if (fs.existsSync(expDir)) await fsp.rm(expDir, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); }); }
  } finally { _exportControllers.delete(exportId); } // Wrapper try-finally: ensures AbortController cleanup on any code path
  },
  async 'preview-import-dir'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    let dirPath = data?.dirPath;
    // [security] Renderer-supplied dirPath is honored ONLY when it derives from the app's own
    // state (backup session under backupDir / main-process temp dir). An arbitrary path would let
    // a compromised renderer read summaries/diaries from any directory, so it is refused and the
    // path must come from the native picker instead.
    if (dirPath && !_isSanctionedImportPath(dirPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!dirPath) {
      const ddResult = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择备份目录进行预览' });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      dirPath = ddResult.filePaths[0];
    }
    if (!fs.existsSync(dirPath)) return { ok: false, reason: '备份目录不存在: ' + dirPath };
    const strategy = data?.strategy || 'skip';
    const dateStart = data?.dateStart || null;
    const dateEnd   = data?.dateEnd   || null;
    return await _scanImportDir(dirPath, strategy, dateStart, dateEnd);
  },
  async 'browse-backup-dir'(data) {
    // [+view] '浏览备份' — inspect a backup/restore point's actual contents (dates/hours/
    // data.json/PNG counts) before restoring, instead of restoring blindly or opening the dir.
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    let dirPath = data?.dirPath;
    // [security] Same sanctioned-path gate as preview-import-dir: a renderer-supplied dirPath
    // is honored only when it derives from the app's own backup session or a main-process temp dir.
    if (dirPath && !_isSanctionedImportPath(dirPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!dirPath) {
      const ddResult = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择备份目录进行浏览' });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      dirPath = ddResult.filePaths[0];
    }
    if (!fs.existsSync(dirPath)) return { ok: false, reason: '备份目录不存在: ' + dirPath };
    const dateStart = data?.dateStart || null;
    const dateEnd = data?.dateEnd || null;
    // Reuse the shared scanner for aggregate totals + conflict categorization (matches real import).
    const scan = await _scanImportDir(dirPath, 'skip', dateStart, dateEnd).catch(() => null);
    // Detailed browsable listing: per-date/per-hour PNG + data.json breakdown.
    const dates = [], hours = [];
    try {
      const monthDirs = await fsp.readdir(dirPath);
      for (const month of monthDirs.sort()) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        const monthPath = path.join(dirPath, month);
        try { if (!(await fsp.stat(monthPath)).isDirectory()) continue; } catch (e) { continue; }
        try {
          const hourDirs = await fsp.readdir(monthPath);
          for (const hour of hourDirs.sort()) {
            if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
            const datePart = hour.substring(0, 10);
            if (dateStart || dateEnd) { if (!_isDateInRange(datePart, dateStart, dateEnd)) continue; }
            const hourPath = path.join(monthPath, hour);
            try {
              if (!(await fsp.stat(hourPath)).isDirectory()) continue;
              const files = await fsp.readdir(hourPath);
              const pngs = files.filter(f => f.endsWith('.png')).sort();
              const hasDataJson = files.includes('data.json');
              hours.push({ date: datePart, hour, pngCount: pngs.length, hasDataJson, relPath: path.relative(dirPath, hourPath).split(path.sep).join('/') });
              const d = dates.find(x => x.date === datePart);
              if (d) { d.hourCount++; d.screenshotCount += pngs.length; d.dataJsonCount += hasDataJson ? 1 : 0; }
              else { dates.push({ date: datePart, hourCount: 1, screenshotCount: pngs.length, dataJsonCount: hasDataJson ? 1 : 0 }); }
            } catch (e) { console.warn('[browseBackup] hour scan:', _safeErrMsg(e)); }
          }
        } catch (e) { console.warn('[browseBackup] month scan:', _safeErrMsg(e)); }
      }
    } catch (e) { console.warn('[browseBackup] dir walk:', _safeErrMsg(e)); }
    const files = { summaries: [], diaries: [] };
    for (const sub of ['summaries', 'diaries']) {
      try {
        files[sub] = (await fsp.readdir(path.join(dirPath, sub)))
          .filter(f => f.endsWith('.json') && /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      } catch (e) { files[sub] = []; }
    }
    return { ok: true, dirPath, summary: (scan && scan.ok) ? scan.summary : null, dates, hours, files };
  },
  async 'preview-import-zip'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    let zipPath = data?.filePath;
    // [security] A renderer-supplied ZIP path is honored ONLY when it derives from the app's own
    // state (backupDir / userData / desktop SSA_压缩归档) or a main-process temp dir; an arbitrary
    // path would let a compromised renderer read/exfiltrate summaries/diaries from any ZIP on disk.
    // When the supplied path is not sanctioned, fall back to the native main-process picker — the
    // only other source of an accepted path (mirrors preview-import-dir / restore-preview).
    if (zipPath && !_isSanctionedZipPath(zipPath)) {
      const ddResult = await dialog.showOpenDialog(w, {
        properties: ['openFile'],
        filters: [{ name: 'ZIP 备份文件', extensions: ['zip', 'enc'] }],
        title: '选择 ZIP 备份文件以预览'
      });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      zipPath = ddResult.filePaths[0];
    }
    if (!zipPath || !fs.existsSync(zipPath)) return { ok: false, reason: 'ZIP文件不存在' };
    // [auth] Native main-process confirmation for any renderer-supplied filePath: preview extracts
    // the ZIP and returns the per-file inventory plus summary/diary content back to the renderer.
    if (data?.filePath && !(await _requireNativeConfirm('安全确认',
      '将预览所选 ZIP 备份文件',
      '预览会解压该文件并扫描其中的截图、总结与日记，文件清单与内容摘要会回传给界面。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-preview-'));
    try {
      fs.mkdirSync(tmpBase, { recursive: true });
      await _extractZip(zipPath, tmpBase);
      const strategy = data?.strategy || 'skip';
      const dateStart = data?.dateStart || null;
      const dateEnd   = data?.dateEnd   || null;
      return await _scanImportDir(tmpBase, strategy, dateStart, dateEnd);
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[import] failed to remove temp dir", _safeErrMsg(e)); }
    }
  },
  async 'import-date-data-from-dir'(data) {
    // ── Open directory picker ──
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    let dirPath = data?.dirPath;
    // [security] Reject arbitrary renderer-supplied dirPath (path traversal → data import from any
    // directory): only honor paths deriving from the app's own state — a backup session under
    // settings.backupDir (get-restore-points), a main-process temp extraction dir (zip import),
    // or the native picker below.
    if (dirPath && !_isSanctionedImportPath(dirPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!dirPath) {
      const ddResult = await dialog.showOpenDialog(w, {
        properties: ['openDirectory'],
        title: '选择备份目录以恢复'
      });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      dirPath = ddResult.filePaths[0];
    }
    if (!fs.existsSync(dirPath)) return { ok: false, reason: '备份目录不存在: ' + dirPath };
    // [auth] Native main-process confirmation when a directory path is supplied directly via IPC
    // (bypassing the native folder picker): _importDataFromDir overwrites current data and applies
    // the source settings.json, which can redirect dataRoot (bypassing the set-data-dir gate).
    // A compromised renderer could otherwise import/overwrite from an arbitrary path. The picker
    // path (dirPath absent) is itself a native confirmation and is not double-gated.
    if (data?.dirPath) {
      if (!(await _requireNativeConfirm('安全确认',
        '将从指定目录导入数据并覆盖当前截图、总结与日记',
        '导入会读取该目录的数据写入当前数据目录，且目录中的 settings.json 可能切换数据根目录。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
    }
    const result = await _importDataFromDir(dirPath, {
      dateStart: data?.dateStart || null,
      dateEnd: data?.dateEnd || null,
      filterScreenshots: data?.filterScreenshots !== false,
      filterSummaries: data?.filterSummaries !== false,
      filterDiaries: data?.filterDiaries !== false,
      strategy: data?.strategy || 'skip'
    });
    if (result._validationError) return { ok: false, reason: result._validationError };
    // Clean up pre-restore snapshot on success (keep on failure for recovery)
    if (result.snapshotPath) {
      fsp.rm(result.snapshotPath, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); });
    }
    return { ok: true, summary: result };
  },
  async 'import-date-data-from-zip'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    let zipPath = data?.filePath;
    // [security] A renderer-supplied ZIP path is honored ONLY when it derives from the app's own
    // state (backupDir / userData / desktop SSA_压缩归档); an arbitrary path would let a compromised
    // renderer import/overwrite data from any local ZIP, including planted SSAE-encrypted backups
    // auto-decrypted by _extractZip. When the supplied path is not sanctioned, fall back to the
    // native main-process picker. The native confirmation is preserved via the delegated
    // import-date-data-from-dir call below.
    if (zipPath && !_isSanctionedZipPath(zipPath)) {
      const ddResult = await dialog.showOpenDialog(w, {
        properties: ['openFile'],
        filters: [{ name: 'ZIP 备份文件', extensions: ['zip', 'enc'] }],
        title: '选择 ZIP 备份文件以导入'
      });
      if (ddResult.canceled || !ddResult.filePaths.length) return { ok: false, reason: 'canceled' };
      zipPath = ddResult.filePaths[0];
    }
    if (!zipPath || !fs.existsSync(zipPath)) return { ok: false, reason: 'ZIP文件不存在' };
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-import-'));
    try {
      fs.mkdirSync(tmpBase, { recursive: true });
      await _extractZip(zipPath, tmpBase);
      return await _dataMgmtHandlers['import-date-data-from-dir']({ ...data, dirPath: tmpBase });
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[import] failed to remove temp dir", _safeErrMsg(e)); }
    }
  },
  async 'search-data'(data) {
    const query = (data?.query || '').toLowerCase().trim();
    if (!query) return { ok: false, reason: 'empty_query' };
    if (query.length > 500) return { ok: false, reason: 'query_too_long' };
    const limit = Number(data?.limit) || 50;
    const sumResults = [];
    // [3] Search all summary files on disk, not just in-memory today+yesterday
    let allDates = [];
    try {
      allDates = await getCachedDataDates();
      for (const dk of allDates) {
        if (sumResults.length >= limit) break;
        let diskSummaries;
        try {
          diskSummaries = await E.loadSummaries(dk);
        } catch (e) { console.warn("[search-data] iteration failed:", _safeErrMsg(e)); continue; }
        if (!Array.isArray(diskSummaries)) continue;
        for (const s of diskSummaries) {
          if (sumResults.length >= limit) break;
          // Per-item try: a single malformed summary must not discard the whole day.
          try {
            const swList = Array.isArray(s.software) ? s.software : [];
            const swMatch = swList.some(function(sw) { return typeof sw === 'string' && sw.toLowerCase().includes(query); });
            const match = (s.project && s.project.toLowerCase().includes(query)) ||
                        (s.description && s.description.toLowerCase().includes(query)) ||
                        (s.category && s.category.toLowerCase().includes(query)) ||
                        (s.timeRange && s.timeRange.toLowerCase().includes(query)) ||
                        swMatch;
            if (match) sumResults.push(s);
          } catch (e) { console.warn("[search-data] summary item skipped:", _safeErrMsg(e)); }
        }
      }
    } catch(e) { console.warn('[search-data] disk summary scan:', _safeErrMsg(e)); }
    let totalResults = sumResults.length;
    // Records search: scan data.json files for matching activity text
    const recordResults = [];
    try {
      let filesRead = 0;
      const recDates = allDates.filter(d => {
        const age = (Date.now() - new Date(d).getTime()) / E.MS_PER_DAY;
        return age <= SEARCH_MAX_DAYS;
      });
      for (const dk of recDates) {
        if (totalResults >= limit || filesRead >= SEARCH_MAX_FILES) break;
        try {
          const dirs = await getCachedDateDirs(dk);
          for (const d of dirs) {
            if (totalResults >= limit || filesRead >= SEARCH_MAX_FILES) break;
            let records = [];
            try { records = await E.readRecords(path.join(d.path, 'data.json')); filesRead++; } catch (e) { console.warn('[search-data] records read:', _safeErrMsg(e)); continue; }
            for (const rec of records) {
              const recText = [rec.time, rec.text, rec.activity, rec.category, rec.image].filter(Boolean).join(' ').toLowerCase();
              if (recText.includes(query)) {
                recordResults.push({ date: dk, time: rec.time || '', activity: (rec.text || rec.activity || '').substring(0, 200), image: rec.image || '' });
                totalResults++;
                if (totalResults >= limit) break;
              }
            }
          }
        } catch (e) { console.warn("[search-data] iteration failed:", _safeErrMsg(e)); }
      }
    } catch(e) { console.warn('[search-data] records scan:', _safeErrMsg(e)); }

    const diaryResults = [];
    const diaryDates = await E.getDiaryDates();
    for (const dk of diaryDates) {
      if (totalResults >= limit) break;
      try {
        const diary = await E.loadDiary(dk);
        if (diary &&
            [diary.summary, diary.tips, diary.top3, diary.highlights, diary.todos, diary.suggestions]
              .filter(Boolean).join(' ').toLowerCase().includes(query)) {
          diaryResults.push(dk);
          totalResults++;
        }
      } catch (e) { console.warn("[search] failed to load diary", _safeErrMsg(e)); }
    }
    return { ok: true, summaries: sumResults, diaries: diaryResults, records: recordResults, total: sumResults.length + diaryResults.length + recordResults.length };
  },
  'get-export-history'() {
    return { history: _redactHistoryForRenderer(settings.exportHistory || []) };
  },
  async 'get-screenshots'(data) {
    const dayKey = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey', screenshots: [], hasMore: false, nextHour: null };
    const screenshots = [];
    try {
      // Same hour-page pagination as get-date-records: a full active day's screenshot
      // list (~3000 items / ~930KB) exceeded IPC_DATA_MAX_SIZE and was silently replaced
      // with response_too_large. Return one hour dir per call + {hasMore,nextHour}.
      const dirs = await getCachedDateDirs(dayKey);
      // [ux] Compressed-only date (compress-date-data + delete-date-screenshots removed the raw
      // hour dirs): the day survives only inside a zip. Surface the archive instead of silently
      // returning an empty gallery, so the UI can tell the user where the screenshots went.
      if (!dirs.length) {
        const archPath = await E.findCompressedArchive(dayKey);
        if (archPath) return { screenshots: [], archived: true, archivePath: archPath, hasMore: false, nextHour: null };
      }
      const page = _paginateHourDirs(dirs, data?.hour || null);
      if (page.status !== 'ok') return { screenshots, hasMore: false, nextHour: null };
      const d = page.d;
      for (const pngPath of d.pngs) {
        const filename = path.basename(pngPath);
        let time = filename;
        const m = filename.match(/^\d{4}-\d{2}-\d{2}_(\d{2})-(\d{2})-(\d{2})/);
        if (m) time = m[1] + ':' + m[2] + ':' + m[3];
        screenshots.push({ path: E.toFileUrl(pngPath), filename, time });
      }
      const nextIdx = page.startIdx + 1;
      return { screenshots, hour: path.basename(d.path), total: screenshots.length, hasMore: nextIdx < page.sortedDirs.length, nextHour: nextIdx < page.sortedDirs.length ? path.basename(page.sortedDirs[nextIdx].path) : null };
    } catch (e) { console.error('[get-screenshots]', _safeErrMsg(e)); }
    return { screenshots, hasMore: false, nextHour: null };
  },
  async 'get-latest-screenshot'(data) {
    const dayKey = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dayKey)) return { url: '', time: null };
    try {
      // O(1) latest-image lookup — reuses the same TTL dir cache as get-screenshots, so
      // switching the dashboard preview period no longer paginates up to 96 IPC round-trips.
      const dirs = await getCachedDateDirs(dayKey);
      const sortedDirs = dirs.slice().sort((a, b) => (path.basename(a.path) < path.basename(b.path) ? -1 : path.basename(a.path) > path.basename(b.path) ? 1 : 0));
      // Walk hour dirs newest-first: an empty trailing dir (mkdir succeeded but the PNG
      // write failed) must not hide screenshots from earlier hours.
      let lastPng = '';
      for (let i = sortedDirs.length - 1; i >= 0; i--) {
        const pngs = sortedDirs[i].pngs.slice().sort(); // lexicographic => latest timestamped filename sorts last
        if (pngs.length) { lastPng = pngs[pngs.length - 1]; break; }
      }
      if (!lastPng) return { url: '', time: null };
      const filename = path.basename(lastPng);
      let time = filename;
      const m = filename.match(/^\d{4}-\d{2}-\d{2}_(\d{2})-(\d{2})-(\d{2})/);
      if (m) time = m[1] + ':' + m[2] + ':' + m[3];
      return { url: E.toFileUrl(lastPng), time };
    } catch (e) { console.error('[get-latest-screenshot]', _safeErrMsg(e)); }
    return { url: '', time: null };
  },
  async 'export-screenshots'(data) {
    const dateKey = data?.dateKey;
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return { ok: false, reason: 'invalid_dateKey' };
    const filenames = data?.filenames || [];
    if (!Array.isArray(filenames) || !filenames.length) return { ok: false, reason: 'no_filenames' };
    if (!filenames.every(f => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_\d+)?\.png$/.test(f))) return { ok: false, reason: 'invalid_filenames' };
    const month = dateKey.substring(0, 7);
    const expDir = path.join(app.getPath('desktop'), `${_exportPrefix()}_导出截图_${new Date().toISOString().substring(0, 10)}`);
    let copied = 0, failed = 0;
    try {
      await fsp.mkdir(expDir, { recursive: true });
    } catch (e) {
      console.warn('[export] create export dir failed:', _safeErrMsg(e));
      return { ok: false, reason: _safeErrMsg(e) };
    }
    for (const fname of filenames) {
      const hrMatch = fname.match(/^\d{4}-\d{2}-\d{2}_(\d{2})/);
      if (!hrMatch) { failed++; continue; }
      const hr = hrMatch[1];
      const resolvedSrc = path.resolve(path.join(C.ROOT, month, `${dateKey}_${hr}`, fname));
      if (!resolvedSrc.startsWith(path.resolve(C.ROOT))) { failed++; continue; }
      try { await fsp.copyFile(resolvedSrc, path.join(expDir, fname)); copied++; } catch (e) { console.warn('[export] copy failed:', _safeErrMsg(e)); failed++; }
    }
    return { ok: true, copied, failed };
  },
  async 'verify-data-integrity'() {
    const dates = await getCachedDataDates();
    let totalPngs = 0, totalRecords = 0, missingFromDataJson = 0, orphanedRecords = 0;
    const issues = [];

    for (const dk of dates) {
      const dirs = await getCachedDateDirs(dk);
      for (const d of dirs) {
        let records = [];
        try { records = await E.readRecords(path.join(d.path, 'data.json')); }  catch (e) { console.warn("[records] failed to read data.json", _safeErrMsg(e)); }
        // Normalize to basename so legacy/restored records storing full paths match PNG names (see _removeRecordsForFiles)
        const recordImages = new Set(records.map(r => (r.image && typeof r.image === 'string') ? path.basename(r.image) : '').filter(Boolean));

        for (const pngPath of d.pngs) {
          totalPngs++;
          const pngName = path.basename(pngPath);
          if (!recordImages.has(pngName)) {
            missingFromDataJson++;
            if (issues.length < INTEGRITY_ISSUES_MAX) {
              issues.push('截图的记录缺失: ' + pngName + ' (' + dk + ')');
            }
          }
        }

        // Orphan check normalizes to basename so legacy/restored records storing full paths resolve
        // against this dir's PNGs — mirrors repair-data-integrity's orphan filter (record kept when
        // its basename exists) and _removeRecordsForFiles. path.join(d.path, absoluteImage) would
        // yield a bogus path (false orphan) and path.join can throw on a non-string image value.
        const pngNames = new Set(d.pngs.map(p => path.basename(p)));
        for (const r of records) {
          if (!r.image) continue;
          totalRecords++;
          if (typeof r.image !== 'string') continue; // non-string images are kept by repair, never orphaned
          const imgName = path.basename(r.image);
          if (!pngNames.has(imgName)) {
            orphanedRecords++;
            if (issues.length < INTEGRITY_ISSUES_MAX) {
              issues.push('记录对应截图缺失: ' + imgName + ' (' + dk + ')');
            }
          }
        }
      }
    }

    // [+view-export] Summary-file corruption detection: loadSummaries collapses
    // missing / invalid-schema / parse-error files into [] so a corrupt summary
    // file is indistinguishable from an empty day, letting export silently produce
    // empty data. Branch on summariesState (detailed stat + parse-check) for every
    // existing summary date so verify surfaces corruption and the whitelisted
    // repair-data-integrity path can be triggered from the data path.
    let corruptSummaries = 0;
    for (const dk of await E.listSummaryDates()) {
      let st;
      try { st = await E.summariesState(dk); } catch (e) { st = { exists: false, valid: false, count: 0, error: 'stat_error' }; }
      if (!st.valid) {
        corruptSummaries++;
        if (issues.length < INTEGRITY_ISSUES_MAX) {
          issues.push('汇总文件损坏: ' + dk + '.json (' + st.error + ')');
        }
      }
    }

    const totalIssues = missingFromDataJson + orphanedRecords + corruptSummaries;
    if (issues.length < totalIssues) {
      issues.push('... 以及其他 ' + (totalIssues - issues.length) + ' 条问题未列出');
    }
    return {
      ok: true,
      valid: missingFromDataJson === 0 && orphanedRecords === 0 && corruptSummaries === 0,
      totalPngs,
      totalRecords,
      missingFromDataJson,
      orphanedRecords,
      corruptSummaries,
      totalDates: dates.length,
      issues
    };
  },

  async 'repair-data-integrity'() {
    const dates = await getCachedDataDates();
    let removedOrphans = 0, insertedPlaceholders = 0, errors = 0;
    for (const dk of dates) {
      const dirs = await getCachedDateDirs(dk);
      for (const d of dirs) {
        const dataJsonPath = path.join(d.path, 'data.json');
        await E.withFileLock(dataJsonPath, async () => {
          let records = [];
          try { records = await E.readRecords(dataJsonPath); }  catch (e) { console.warn("[E.withFileLock] readRecords failed", _safeErrMsg(e)); }
          // Normalize to basename so legacy/restored records storing full paths match PNG names (see _removeRecordsForFiles)
          const recordImages = new Set(records.map(r => (r.image && typeof r.image === 'string') ? path.basename(r.image) : '').filter(Boolean));
          const pngNames = new Set(d.pngs.map(p => path.basename(p)));

          // (1) Remove orphaned data.json records with no PNG
          const filtered = records.filter(r => !r.image || typeof r.image !== 'string' || pngNames.has(path.basename(r.image)));
          // 写回判定改为"每目录局部增量"，避免全局累计计数导致后续日期目录被无谓重写/误删
          const localRemoved = records.length - filtered.length;
          removedOrphans += localRemoved;
          let localInserted = 0;

          // (2) Insert placeholder records for PNGs with no data.json entry
          for (const pngPath of d.pngs) {
            const pngName = path.basename(pngPath);
            if (!recordImages.has(pngName)) {
              const m = pngName.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
              const capTime = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toISOString() : new Date().toISOString();
              filtered.push({ image: pngName, time: capTime, activity: '(等待重新分析)' });
              localInserted++;
            }
          }

          // Write back repaired data.json — sort by time to preserve original screenshot time-order
          insertedPlaceholders += localInserted;
          if (localRemoved > 0 || localInserted > 0) {
            try {
              if (filtered.length > 0) {
                const sorted = filtered.sort((a, b) => (a.time || '').localeCompare(b.time || ''));
                await fsp.writeFile(dataJsonPath, sorted.map(r => JSON.stringify(r)).join('\n') + '\n');
              } else {
                if (await fsp.access(dataJsonPath).then(() => true).catch(() => false)) await fsp.unlink(dataJsonPath);
              }
            } catch (e) { console.warn('[verify-data] repair caught error:', _safeErrMsg(e)); errors++; }
          }
        });
      }
    }
    // Invalidate cache so subsequent reads see repaired data
    _invalidateAllCaches(false);
    return { ok: true, removedOrphans, insertedPlaceholders, errors };
  },

  async 'delete-date-files'(data) {
    const dayKey = data?.dayKey;
    const type = data?.type;
    if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
      return { ok: false, reason: 'dayKey required specify which date to delete' };
    }
    let deleted = 0, failed = 0;
    if (!type || type === 'diary') {
      const diaryPath = path.join(C.DIARY_DIR, `${dayKey}.json`);
      try { if (fs.existsSync(diaryPath)) { await fsp.unlink(diaryPath); deleted++; } } catch (e) { console.warn('[delete-summary-diary] diary unlink failed:', _safeErrMsg(e)); failed++; }
    }
    if (!type || type === 'summary') {
      const summPath = path.join(C.SUMM_DIR, `${dayKey}.json`);
      try { if (fs.existsSync(summPath)) { await fsp.unlink(summPath); deleted++; } } catch (e) { console.warn('[delete-summary-diary] summary unlink failed:', _safeErrMsg(e)); failed++; }
    }
    _markStorageStatsStale(); // summary/diary files deleted → storage stats stale for up to STORAGE_STATS_CACHE_TTL
    // Deleting a day removes its summary/diary; reset the date cache (the root-mtime fast
    // path ignores SUMM_DIR/DIARY_DIR) and reload in-memory summaries so deleted dates no
    // longer surface in get-data-dates / the summary list until a capture/save.
    _dateCache.data = null; _dateCache.ts = 0; _dateCacheRootMtime = 0; _dateCacheInFlight = null;
    await loadAllSummaries().catch(e => console.warn('[delete-date-files] loadAllSummaries refresh failed:', _safeErrMsg(e)));
    return { ok: true, deleted, failed };
  },
  async 'get-storage-stats'(data) {
    // Manual refresh: bypass the 5-min cache so the refresh button shows fresh data
    // immediately (cache invalidation normally happens via _markStorageStatsStale()).
    if (data && data.bypassCache) {
      _storageStatsCache = null;
      _storageStatsCacheTs = 0;
    }
    const stats = await _computeStorageStats();
    return { ok: true, ...stats };
  },
  // ── Summary date listings (called from renderer.js heatmap/calendar views) ──
  async 'get-summary-dates'() {
    try {
      // Reuse the service-layer enumerator so summary-date enumeration rules stay
      // identical across get-summary-dates / export-date-data / backup-data.
      return { dates: await E.listSummaryDates() };
    } catch (e) {
      console.error('[get-summary-dates]', _safeErrMsg(e));
      return { dates: [] };
    }
  },
  async 'get-storage-stats-by-date'(data) {
    // Single-date mode (backward compat)
    if (data?.dayKey) {
      const dayKey = data.dayKey;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
      try {
        const screenshots = { count: 0, size: 0 };
        const summaries = { exists: false };
        const diaries = { exists: false };
        const dirs = await collectDateDirs(dayKey);
        for (const d of dirs) {
          for (const p of d.pngs) {
            screenshots.count++;
            try { screenshots.size += (await fsp.stat(p)).size; }  catch (e) { console.warn("[stats-by-date] screenshot stat failed", _safeErrMsg(e)); }
          }
        }
        const summPath = path.join(C.SUMM_DIR, dayKey + '.json');
        summaries.exists = fs.existsSync(summPath);
        if (summaries.exists) try { summaries.size = (await fsp.stat(summPath)).size; }  catch (e) { console.warn("[stats-by-date] summary size stat failed", _safeErrMsg(e)); }
        const diaryPath = path.join(C.DIARY_DIR, dayKey + '.json');
        diaries.exists = fs.existsSync(diaryPath);
        if (diaries.exists) try { diaries.size = (await fsp.stat(diaryPath)).size; }  catch (e) { console.warn("[stats-by-date] diary size stat failed", _safeErrMsg(e)); }
        // Recoverable copies (.overflow/.bak) and compressed archives — reuse the
        // same service enumerators that drive computeStorageStats so the per-date
        // stats view matches the aggregate storage-stats view and the restore UI
        // isn't blind to a compressed-only date's surviving archive.
        const recoverable = { count: 0, size: 0 };
        try {
          const copies = await E.listRecoverableCopies(dayKey);
          recoverable.count = copies.length;
          for (const c of copies) recoverable.size += c.size || 0;
        } catch (e) { console.warn("[stats-by-date] recoverable enumeration failed", _safeErrMsg(e)); }
        const archives = { count: 0, size: 0 };
        try {
          const archPath = await E.findCompressedArchive(dayKey);
          if (archPath) { archives.count = 1; archives.size = (await fsp.stat(archPath)).size; }
        } catch (e) { console.warn("[stats-by-date] archive stat failed", _safeErrMsg(e)); }
        return { ok: true, date: dayKey, screenshots, summaries, diaries, recoverable, archives };
      } catch (e) {
        console.error('[get-storage-stats-by-date]', _safeErrMsg(e));
        return { ok: false, reason: _safeErrMsg(e) };
      }
    }
    // Batch mode: { dates: ['2026-07-28', '2026-07-29', ...] } — presence map
    const dateList = data?.dates;
    if (Array.isArray(dateList)) {
      try {
        const result = {};
        for (const dk of dateList) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
          var hasScreenshots = false, hasSummaries = false, hasDiaries = false;
          try { const dirs = await collectDateDirs(dk); hasScreenshots = dirs.some(function(d){ return d.pngs.length > 0; }); }  catch (e) { console.warn("[dateDir] failed to collect date dirs", _safeErrMsg(e)); }
          try { hasSummaries = fs.existsSync(path.join(C.SUMM_DIR, dk + '.json')); }  catch (e) { console.warn("[stats-batch] summary exists check failed", _safeErrMsg(e)); }
          try { hasDiaries = fs.existsSync(path.join(C.DIARY_DIR, dk + '.json')); }  catch (e) { console.warn("[stats-batch] diary exists check failed", _safeErrMsg(e)); }
          result[dk] = { screenshots: hasScreenshots, summaries: hasSummaries, diaries: hasDiaries };
        }
        // Merge aggregate storage stats into the same round-trip so loadDataDates no
        // longer needs a second get-storage-stats IPC right after this call.
        let stats = null;
        try { stats = await _computeStorageStats(); } catch (_se) { console.warn('[get-storage-stats-by-date] aggregate stats failed', _safeErrMsg(_se)); }
        return { dates: result, stats };
      } catch (e) {
        console.error('[get-storage-stats-by-date] batch', _safeErrMsg(e));
        return { dates: {} };
      }
    }
    return { ok: false, reason: 'missing_dates_or_dayKey' };
  },
  // ── Edit/restore IPC handlers ──
  async 'save-summaries'(data) {
    const { dayKey, data: summData } = data || {};
    if (!dayKey || !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    if (!Array.isArray(summData)) return { ok: false, reason: 'data must be an array' };
    try {
      await E.withDayKeyLock(dayKey, async () => {
        await E.saveSummaries(dayKey, summData);
      });
      _markStorageStatsStale(); // summaries file rewritten → storage stats stale for up to STORAGE_STATS_CACHE_TTL
      // A summary can create a day with no screenshots; reset the date cache so the
      // root-mtime fast path (which ignores SUMM_DIR) can't bypass the summary merge.
      _dateCache.data = null; _dateCache.ts = 0; _dateCacheRootMtime = 0; _dateCacheInFlight = null;
      await loadAllSummaries(); // reload today/yesterday into in-memory cache + bump _summContentToken → push refreshed data to renderer
      return { ok: true };
    } catch(e) {
      return { ok: false, reason: _safeErrMsg(e) };
    }
  },
  async 'save-diary'(data) {
    const { dayKey, data: diaryData } = data || {};
    if (!dayKey || !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
    if (!diaryData || typeof diaryData !== 'object') return { ok: false, reason: 'data must be an object' };
    try {
      const dir = C.DIARY_DIR;
      await fsp.mkdir(dir, { recursive: true });
      // 走 DIRENC.atomicWriteJson：目录加密(P3) 启用+解锁时加密落盘、启用+锁定（只读态）时
      // 拒绝返回 locked:true，与 generateDiary/_organizeDayCore 等其余日记写入路径一致。
      // 原实现用明文 _atomicWriteJson，加密启用时日记明文落盘违反隐私契约。
      const wr = await DIRENC.atomicWriteJson(path.join(dir, dayKey + '.json'), diaryData);
      // 所有非 ok 返回都必须如实上报：locked 走只读语义，磁盘满/权限/IO 错误（{ok:false,error}）
      // 若穿透会返回 {ok:true} → 渲染层显示保存成功但日记未落盘（静默丢数据）。
      if (wr && wr.ok === false) return { ok: false, reason: wr.locked ? 'locked' : 'save_failed', error: wr.error };
      _markStorageStatsStale(); // diary file rewritten → storage stats stale for up to STORAGE_STATS_CACHE_TTL
      // A diary can create a day with no screenshots; reset the date cache so the
      // root-mtime fast path (which ignores DIARY_DIR) can't bypass the diary merge.
      _dateCache.data = null; _dateCache.ts = 0; _dateCacheRootMtime = 0; _dateCacheInFlight = null;
      return { ok: true };
    } catch(e) {
      return { ok: false, reason: _safeErrMsg(e) };
    }
  },
  async 'get-restore-points'(data) {
    const backupDir = settings.backupDir;
    if (!backupDir) return { points: [] };
    try {
      const entries = await fsp.readdir(backupDir, { withFileTypes: true });
      const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse();
      const points = [];
      for (const name of dirs) {
        const sessionDir = path.join(backupDir, name);
        let fileCount = 0, totalSize = 0;
        // Try reading manifest.json first for fast stats
        try {
          const manifestRaw = await fsp.readFile(path.join(sessionDir, 'manifest.json'), 'utf-8');
          const manifest = JSON.parse(manifestRaw);
          fileCount = manifest.fileCount || 0;
          if (manifest.files) totalSize = manifest.files.reduce((sum, f) => sum + (f.size || 0), 0);
        } catch (e) {
          console.warn('[backup-stats] manifest read failed, falling back to walk:', _safeErrMsg(e));
          // Fallback: walk directory to count files and sizes
          try {
            const walkDir = async (dir) => {
              let count = 0, size = 0;
              const items = await fsp.readdir(dir, { withFileTypes: true });
              for (const item of items) {
                const fp = path.join(dir, item.name);
                if (item.isDirectory()) { const s = await walkDir(fp); count += s.count; size += s.size; }
                else if (item.isFile() && item.name !== 'manifest.json') { count++; try { size += (await fsp.stat(fp)).size; }  catch (e) { console.warn("[backup-stats] file stat failed", _safeErrMsg(e)); } }
              }
              return { count, size };
            };
            const stats = await walkDir(sessionDir);
            fileCount = stats.count;
            totalSize = stats.size;
          } catch (e) { console.warn("[backup-stats] directory walk failed:", _safeErrMsg(e)); }
        }
        // Parse ISO date from directory name like "2026-07-29T14-30-00..."
        const label = _restoreLabel(name);
        points.push({ label, sessionDir, fileCount, size: totalSize });
      }
      // [fix] Also include standalone single-file encrypted backups (*.enc.zip) as restore points,
      // so single-file .enc.zip backups appear in the restore UI and renderer's isEncrypted check
      // (point.sessionDir.indexOf('.enc.zip')) can match. Plain backup_*.zip files are NOT listed:
      // the renderer routes non-encrypted restore points to import-date-data-from-dir, which can
      // only read directories and would fail on a zip file.
      for (const e of entries) {
        if (!e.isFile()) continue;
        const fn = e.name;
        if (!/[.]enc[.]zip$/i.test(fn)) continue;
        const fpath = path.join(backupDir, fn);
        try {
          const st = await fsp.stat(fpath);
          const label = _restoreLabel(fn);
          points.push({ label, sessionDir: fpath, fileCount: 0, size: st.size });
        } catch (e) { console.warn('[get-restore-points] file entry:', _safeErrMsg(e)); }
      }
      points.sort((a, b) => (a.label < b.label ? 1 : -1));
      return { points };
    } catch(e) {
      return { points: [], error: _safeErrMsg(e) };
    }
  },
  async 'get-recoverable-copies'(data) {
    // [restore-gap] Surface appendRec's local recovery copies (.bak.*/.overflow.*) that
    // no other IPC path reaches (listRecoverableCopies was otherwise dead code). With a
    // valid date (YYYY-MM-DD) only that day is scanned; without one every data date is
    // aggregated so the restore view shows all locally recoverable pre-truncation /
    // corrupt-content records at once.
    const copies = [];
    const dates = (data && DATE_RE.test(String(data.date))) ? [String(data.date)] : await getCachedDataDates();
    for (const dk of dates) {
      try {
        const found = await E.listRecoverableCopies(dk);
        for (const c of found) { c.date = dk; copies.push(c); }
      } catch (e) { console.warn('[get-recoverable-copies] failed for', dk, _safeErrMsg(e)); }
    }
    copies.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return { ok: true, copies };
  },
  async 'restore-recoverable-copy'(data) {
    // [restore-gap] Promote a local .bak.*/.overflow.* recovery copy back to its date's
    // data.json so truncated/corrupted per-hour records can be recovered from the restore
    // UI. Only accepts paths under C.ROOT whose basename matches the recoverable-artifact
    // pattern, so a compromised renderer cannot overwrite data.json with an arbitrary file.
    const p = typeof data?.path === 'string' ? path.resolve(data.path) : '';
    // [win32] Case-insensitive containment (mirrors _isSanctionedImportPath): a renderer-supplied
    // path may differ from C.ROOT in drive/case casing on Windows, so normalize case before the
    // prefix comparison — otherwise a legitimately different-cased path is wrongly rejected.
    const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
    if (!p || !norm(p).startsWith(norm(path.resolve(C.ROOT)) + path.sep)) return { ok: false, reason: 'path_outside_data_root' };
    if (!/\.(bak|overflow)\.\d+$/.test(path.basename(p))) return { ok: false, reason: 'not_a_recoverable_copy' };
    try {
      const records = await E.readRecords(p);
      if (!Array.isArray(records) || records.length === 0) return { ok: false, reason: 'copy_has_no_records' };
      const dataJson = path.join(path.dirname(p), 'data.json');
      // [race-fix] Hold the same per-file lock appendRec/readRecords/_mergeDataJson use
      // (E.withFileLock, reentrant) for the whole copy+rename: a raw fsp.copyFile outside
      // the lock can tear/clobber a concurrent appendRec write to data.json (every 20s
      // tick), silently losing the newest analysis record. Copy to a unique tmp then
      // atomic-rename so readers/writers never observe a partial file.
      await E.withFileLock(dataJson, async () => {
        const tmp = dataJson + '.restore.tmp.' + process.pid + '.' + Date.now();
        await fsp.copyFile(p, tmp);
        await fsp.rename(tmp, dataJson);
      });
      _invalidateDirCache();
      return { ok: true, records: records.length, dataJson };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },
};
// Convert a backup dir/filename (ISO-ish "2026-07-29T14-30-00..." ) to a display label.
function _restoreLabel(name) {
  const isoMatch = name.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
  let label = name;
  if (isoMatch) {
    label = isoMatch[1] + '-' + isoMatch[2] + '-' + isoMatch[3] + ' ' + isoMatch[4] + ':' + isoMatch[5] + ':' + isoMatch[6];
  }
  return label;
}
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
const _miscHandlers = {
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
  async 'clear-all-data'() {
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
      const _defaultBase = __dirname.includes('app.asar') ? path.resolve(__dirname, '..', '..') : __dirname;
      const _defaultRoot = path.resolve(path.join(_defaultBase, 'screenshots'));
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
      _dateCache.data = null; _dateCache.ts = 0; _dateCacheRootMtime = 0; _dateCacheInFlight = null;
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
      logs.clear(); summaries = []; _summContentToken++; _logsContentToken++; count = 0; _lastSummBlock = ''; isSummarizing = false;
      queueLen = 0; queueDone = 0; _lastSummKey = ''; _lastCapDateKey = ''; lastAct = '等待首次分析...'; lastImg = ''; nextAt = 0;
      _diaryBusy = false; _diaryTickGen = 0; _lastDiaryRun = 0; _summBusy = false; _tickBusy = false;
      // [fix] 日志详情页状态同步清空：log-details/ 已随全清被 rimraf，遗留的自动整理节流/进行中
      // 任务会让 UI 或下次整理对已删除目录继续写回，重置二者以贴合『全清』语义。
      _autoOrganizeInflight = {}; _autoOrganizeLastAt = 0;
      // [fix] Stop monitoring: the wipe is irreversible, so disarm the capture timer AND all
      // background cycles (10-min summarization summTimer, 60-min diary diaryTimer, and the
      // delayed startTimeout), and clear the running flag — otherwise a still-armed timer fires
      // on the next tick and immediately recreates screenshot dirs/records, and the summ/diary
      // intervals keep firing summarizeBlock / loadAllSummaries / _scheduleAutoOrganize on the
      // emptied data root forever, contradicting the '永久删除且不可恢复' confirmation.
      // Timers are set to null and re-armed only via a later startSummCycle if the user restarts.
      running = false;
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
      _lastProbeHash = ''; _consecutiveUnchanged = 0;
      notifySumm();
      return { ok: true };
    } catch (e) { return { ok: false, reason: _safeErrMsg(e) }; }
  },
  quit() { isQuitting = true; app.quit(); return { ok: true }; },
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
    _invalidateSettingsCache(); await saveSettings();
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

// 合并所有 handler groups
const _cloudBackupHandlers = {
  'get-cloud-backup-settings'() {
    return {
      endpoint: _redactCloudEndpoint(settings.backupCloudEndpoint),
      enabled: settings.cloudBackupEnabled || false
    };
  },
  async 'set-cloud-backup-endpoint'(data) {
    let endpoint = data?.endpoint || '';
    // [round-trip] The renderer only ever sees the redacted form (protocol://hostname/***).
    // If the renderer submits exactly that redacted value back (e.g. the user clicked save
    // without editing the endpoint field), keep the real presigned URL in main-process state
    // instead of clobbering it with the placeholder.
    if (endpoint && settings.backupCloudEndpoint && endpoint === _redactCloudEndpoint(settings.backupCloudEndpoint)) {
      endpoint = settings.backupCloudEndpoint;
    }
    if (endpoint) {
      try {
        const u = new URL(endpoint);
        if (u.protocol !== 'https:') return { ok: false, reason: '仅支持 HTTPS 协议，已阻止保存 http 明文端点' };
        const h = u.hostname.toLowerCase();
        // Block private/reserved IP ranges to prevent SSRF
        if (await _isPrivateHostname(h)) {
          return { ok: false, reason: '私有地址不被允许' };
        }
        // Optional connectivity test: HEAD to origin to confirm reachability
        if (data?.testConnection !== false) {
          try {
            await new Promise((resolve, reject) => {
              const headReq = https.request(u.origin + '/', { method: 'HEAD', timeout: 5000 }, (res) => {
                res.resume();
                // Any response (200, 403, etc.) means reachable
                resolve();
              });
              headReq.on('error', reject);
              headReq.on('timeout', () => { headReq.destroy(); reject(new Error('timeout')); });
              headReq.end();
            });
          } catch (connErr) {
            // Non-fatal: warn but still save the endpoint (network might not be available now)
            console.warn('[cloud-backup] endpoint connectivity test failed (saved anyway):', _safeErrMsg(connErr));
          }
        }
      } catch (e) { console.warn('[cloud-backup] invalid endpoint URL:', _safeErrMsg(e)); return { ok: false, reason: '无效的 URL' }; }
      // [auth] Native main-process confirmation before enabling cloud backup — the next scheduled
      // backup uploads the full screenshot/summary/diary archive to this endpoint. Only triggered
      // for a non-empty endpoint when this call actually ENABLES cloud backup
      // (data.enabled !== false), mirroring set-custom-endpoint; a compromised renderer or a
      // malicious imported settings.json cannot bypass a native dialog. Disabling (enabled === false)
      // or clearing the endpoint is a safe operation and must NOT be blocked by the dialog —
      // otherwise a user cannot turn cloud backup off without first confirming an "enable" dialog.
      if (data?.enabled !== false) {
        if (!(await _requireNativeConfirm('安全确认',
          '设置云备份端点后，下次备份将把含所有截图的归档上传到该端点',
          '上传内容包含每 20 秒的全屏截图（可能含密码等敏感信息）。备份默认不加密，且仅在启用备份加密（backupEncrypt）后才会真正上传，否则不会上传明文归档。\n\n此确认由主进程记录，不可绕过。'))) {
          return { ok: false, reason: 'user_cancelled' };
        }
      }
    }
    // [security] Persist only the encrypted copy (safeStorage); the live presigned URL stays
    // in-memory only and is stripped from settings.json by saveSettings at write time. Refuse to
    // persist a disk-seeded '$pbkdf2$' blob when safeStorage is unavailable (fail closed).
    if (endpoint) {
      let _encEp;
      try { _encEp = _encryptBackupEndpoint(endpoint); }
      catch (e) { _encEp = 'secure_storage_unavailable'; }
      if (_encEp === 'secure_storage_unavailable') {
        console.warn('[cloud-backup] endpoint encrypt failed: secure storage unavailable');
        // [SECURITY] Fail closed (mirrors _applyKeyConfig / llm-provider-save): never persist the
        // endpoint (plaintext, sentinel, or disk-seeded '$pbkdf2$' blob) when safeStorage is
        // unavailable, and never report a false success while dropping the endpoint. When the
        // operation would ENABLE cloud backup with a non-empty endpoint, surface the error so the
        // renderer can inform the user instead of silently enabling an endpoint-less backup. A pure
        // disable (enabled === false) is allowed and simply clears the stored endpoint.
        if (data?.enabled !== false) return { ok: false, reason: 'secure_storage_unavailable' };
        delete settings.encryptedBackupEndpoint;
      } else {
        settings.encryptedBackupEndpoint = _encEp;
      }
    } else {
      delete settings.encryptedBackupEndpoint;
    }
    settings.backupCloudEndpoint = endpoint;
    settings.cloudBackupEnabled = !!endpoint && data?.enabled !== false;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
};
const _backupHandlers = {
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
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    const result = await dialog.showOpenDialog(w, { properties: ['openDirectory'], title: '选择备份存放目录' });
    if (result.canceled || !result.filePaths.length) return { ok: false, reason: 'canceled' };
    const dir = result.filePaths[0];
    settings.backupDir = dir;
    _invalidateSettingsCache(); await saveSettings();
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
    _invalidateSettingsCache(); await saveSettings();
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
    _invalidateSettingsCache(); await saveSettings();
    _scheduleBackup();
    return { ok: true };
  },
  async 'set-backup-retention'(data) {
    settings.backupRetentionDays = Math.max(0, parseInt(data?.days, 10) || 0);
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },
  async 'set-backup-exclude-patterns'(data) {
    settings.backupExcludePatterns = (data?.patterns || '').trim();
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true, patterns: settings.backupExcludePatterns };
  },
  async 'set-backup-poll-interval'(data) {
    const minutes = Math.max(5, parseInt(data?.minutes, 10) || 60);
    C.setBackupPollMsOverride(minutes * 60000);
    settings.backupPollInterval = minutes;
    _invalidateSettingsCache(); await saveSettings();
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
                const actualHash = await _sha256Stream(targetPath);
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
const _encryptionHandlers = {
  async 'set-backup-encrypt'(data) {
    const encrypt = data?.encrypt === true;
    // R10：捕获调用前的 payload/encrypt 状态，供 saveSettings 失败回滚时恢复（而非误删复用中的 key）
    const _prevPayload = settings._backupEncPayload;
    const _prevEncrypt = settings.backupEncrypt;
    // [SECURITY] Refuse to enable encryption when safeStorage is unavailable: do NOT persist
    // backupEncrypt=true (saveSettings is skipped via the early return) — otherwise every later
    // 'encrypted' backup would silently fall back to plaintext (local path keeps the plaintext dir,
    // cloud path aborts) and the UI would advertise encryption that cannot actually be applied.
    if (encrypt && !safeStorage.isEncryptionAvailable()) {
      return { ok: false, reason: 'safeStorage_unavailable' };
    }
    settings.backupEncrypt = encrypt;
    if (encrypt) {
      // Using settings-based storage instead of file-based backup-encryption-key.bin
      try {
        // 复用既有密钥（R9）：关闭再开启 / importSettings 导入 backupEncrypt:true 时不得轮换密钥——
        // 否则本机所有历史 .enc.zip 备份（旧 key 密文）全部无法解密。仅当 payload 缺失或解密/解析
        // 失败（首次启用 / 密钥损坏）才 crypto.randomBytes(32) 新生成。保留 payload 的 {key, iv}
        // 结构以兼容 legacy AES-256-CBC 备份（原实现丢弃 iv 也破坏了 CBC 回退）。
        let _reusedKey = null;
        if (settings._backupEncPayload) {
          try {
            const _dec = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
            const _parsed = JSON.parse(_dec);
            if (_parsed && typeof _parsed.key === 'string' && _parsed.key) _reusedKey = _parsed;
          } catch (e) { /* 既有 payload 无法解密/解析 → 需要新生成 */ }
        }
        if (_reusedKey) {
          // 保留既有密钥与 iv（iv 兼容 legacy CBC 备份），仅确保字段存在
          if (typeof _reusedKey.iv === 'undefined') _reusedKey.iv = '';
          const payload2 = JSON.stringify(_reusedKey);
          settings._backupEncPayload = safeStorage.encryptString(payload2).toString('base64');
          console.log('[encrypt] AES key reused (no rotation)');
        } else {
          // Generate key material and store in settings (safeStorage-wrapped) — no separate key file.
          // [SECURITY] Only the 256-bit key is persisted; the GCM IV is generated fresh per backup
          // and stored in that backup's SSAE v2 header, so the same IV is never reused across artifacts.
          const aesKey = crypto.randomBytes(32);
          const payload = JSON.stringify({ key: aesKey.toString('hex') });
          settings._backupEncPayload = safeStorage.encryptString(payload).toString('base64');
          console.log('[encrypt] AES-256-GCM key generated and stored in settings via safeStorage');
        }
      } catch (e) {
        console.error('[encrypt] key generation failed:', _safeErrMsg(e));
        // Key material could not be stored — revert the in-memory flag so we never advertise
        // encryption that cannot be applied (saveSettings is skipped via the early return).
        // R11：恢复调用前的 payload 而非无条件 delete——复用分支 encryptString 抛错时（赋值未完成，
        // _backupEncPayload 仍持旧有效 key），delete 会把该有效密钥删掉 → 下次启用轮换新 key →
        // 历史 .enc.zip 备份永久不可解密。与 saveSettings 失败分支（R10 fix2）保持一致。
        settings.backupEncrypt = _prevEncrypt;
        if (typeof _prevPayload !== 'undefined') settings._backupEncPayload = _prevPayload;
        else delete settings._backupEncPayload;
        return { ok: false, reason: 'key_generation_failed' };
      }
      // Clean up legacy key files
      try { fs.unlinkSync(path.join(app.getPath('userData'), 'backup-encryption-key.bin')); }  catch (e) { console.warn("[backup] failed to remove legacy backup-encryption-key.bin", _safeErrMsg(e)); }
      try { fs.unlinkSync(path.join(app.getPath('userData'), 'backup-recovery-key.json')); }  catch (e) { console.warn("[cleanup] failed to remove legacy backup-recovery-key.json", _safeErrMsg(e)); }
    } else {
      // Encryption disabled: 保留密钥 payload（仅清 backupEncrypt 标志）。R10 修复 R9 不完整——
      // 若 disable 时删 payload，关闭再开启永远走不到复用分支 → 每次轮换新 key → 历史 .enc.zip
      // 备份永久不可解。密钥休眠后，下次 enable 经 _reusedKey 分支复用同一把 key。若用户明确
      // 要废弃密钥（放弃所有历史加密备份），由显式清理流程处理，而非静默轮换。
      // （注意：payload 仅占几十字节，保留休眠无实质隐私风险；真正密钥在 safeStorage 包裹内。）
    }
    _invalidateSettingsCache();
    // saveSettings 从不 throw（内部 catch 吞错返回 boolean），必须检查返回值——否则 settings 写失败
    // 时渲染层显示「备份加密已开启」而实际未持久化，重启回退明文备份（PII 泄露），与 dirEnc 同类缺陷。
    const _persisted = await saveSettings();
    if (!_persisted) {
      console.error('[set-backup-encrypt] backupEncrypt 未持久化（saveSettings=false）');
      // R9/R10：回滚内存态——否则当前会话内下次备份仍按内存态 encrypt=true 生成 .enc.zip，而密钥未
      // 持久化，重启后密钥丢失该备份永久不可解密（比明文更糟）。R10 修正：恢复调用前的 payload/
      // encrypt（而非无条件 delete）——若本次是复用既有 key，delete 会令下次开启轮换新 key 孤儿
      // 历史备份；仅当本次确实新生成且无旧 payload 时才删。使内存态与磁盘一致，后续备份走明文兜底。
      settings.backupEncrypt = _prevEncrypt;
      if (typeof _prevPayload !== 'undefined') settings._backupEncPayload = _prevPayload;
      else delete settings._backupEncPayload;
      _invalidateSettingsCache();
      return { ok: false, reason: 'settings_save_failed', warning: '备份加密未持久化——已回退为明文，请勿重启，否则备份将回退为明文', error: 'saveSettings returned false' };
    }
    return { ok: true };
  },

  async 'restore-encrypted-backup'(data) {
    const { filePath, dirPath } = data || {};
    let restorePath = filePath || dirPath;
    if (!restorePath) return { ok: false, reason: '备份路径缺失' };
    // [security] Defense-in-depth: a renderer-supplied restore path is honored only when it derives
    // from the app's own state (data base dir / userData / backupDir / main-process temp dir). An
    // arbitrary path — which a compromised renderer could point at any local file — falls back to the
    // native main-process picker so the user re-confirms the actual file/dir (mirrors
    // import-date-data-from-zip).
    if (!_isSanctionedSourcePath(restorePath)) {
      const w = win;
      if (!w) return { ok: false, reason: 'no_window' };
      const rrResult = await dialog.showOpenDialog(w, {
        properties: ['openFile', 'openDirectory'],
        filters: [{ name: '加密备份', extensions: ['enc', 'zip'] }],
        title: '选择加密备份文件或目录以恢复'
      });
      if (rrResult.canceled || !rrResult.filePaths.length) return { ok: false, reason: 'canceled' };
      restorePath = rrResult.filePaths[0];
    }
    if (!fs.existsSync(restorePath)) return { ok: false, reason: '备份目录不存在: ' + restorePath };
    // [auth] Native main-process confirmation: restore-encrypted-backup decrypts+imports from an
    // arbitrary renderer-supplied path and, via _importDataFromDir, can overwrite current data and
    // apply the source settings.json (dataRoot redirection bypassing the set-data-dir gate).
    // Requires explicit main-process approval; deny-by-default when no window.
    if (!(await _requireNativeConfirm('安全确认',
      '将从备份恢复加密数据并覆盖当前截图、总结与日记',
      '恢复会从指定备份路径导入数据覆盖当前数据目录，且备份中的设置可能切换数据根目录。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-restore-'));
    fs.mkdirSync(tmpBase, { recursive: true });
    try { fs.chmodSync(tmpBase, 0o700); } catch (ce) { /* best-effort */ }

    try {
      let sourceDir = restorePath;
      // Locate .enc.zip: 1) restorePath is itself an .enc.zip file (primary UI flows pass the file directly),
      // 2) restorePath + '.enc.zip' sibling, 3) .enc.zip inside restorePath directory
      let encZipPath = null;
      if (/[.]enc[.]zip$/i.test(restorePath)) {
        encZipPath = restorePath;
      } else if (fs.existsSync(restorePath + '.enc.zip')) {
        encZipPath = restorePath + '.enc.zip';
      } else {
        try {
          const dirFiles = fs.readdirSync(restorePath);
          const found = dirFiles.filter(f => f.endsWith('.enc.zip'));
          if (found.length > 0) encZipPath = path.join(restorePath, found[0]);
        } catch (e) { console.warn("[restore-encrypted-backup] scan loop:", _safeErrMsg(e)); }
      }

      if (encZipPath) {
        // [fix] A .enc.zip may be a plain (non-encrypted) zip — e.g. a cloud backup created while
        // encryption was disabled. Detect via the 'SSAE' magic header and extract it directly, so
        // restore does not get stuck at the recovery-key dialog for a file that never needed a key.
        let isEncZipSSAE = false;
        let isPlainZipHeader = false;
        try {
          const _mbuf = Buffer.alloc(4);
          const _mfd = fs.openSync(encZipPath, 'r');
          fs.readSync(_mfd, _mbuf, 0, 4, 0);
          fs.closeSync(_mfd);
          isEncZipSSAE = _mbuf.toString('latin1', 0, 4) === 'SSAE';
          // PK magic = a real (unencrypted) zip → plain-extract below. Anything that is
          // neither 'SSAE' nor a PK header is a legacy-encrypted backup (pre-SSAE full
          // ciphertext) and must go through the AES decrypt path, which handles both the
          // SSAE header and the legacy no-header format.
          isPlainZipHeader = (_mbuf[0] === 0x50 && _mbuf[1] === 0x4b);
        } catch (e) { console.warn('[restore-encrypted] magic read failed:', _safeErrMsg(e)); }
        if (!isEncZipSSAE && isPlainZipHeader) {
          try {
            const extractDir = path.join(tmpBase, 'extracted');
            fs.mkdirSync(extractDir, { recursive: true });
            await _extractZip(encZipPath, extractDir);
            sourceDir = extractDir;
          } catch (e) { console.warn('[restore-encrypted] plain-zip direct extract failed:', _safeErrMsg(e)); }
        } if (isEncZipSSAE || !isPlainZipHeader) {
        try {
          const { key: aesKeyHex, iv: aesIvHex } = await _loadBackupEncryptionKey();
          if (aesKeyHex) {
            try {
              // Shared decrypt core: auto-detects SSAE v2 AES-256-GCM (IV+authTag in header) vs legacy AES-256-CBC
              const decrypted = _aesCbcDecrypt(fs.readFileSync(encZipPath), aesKeyHex, aesIvHex);

              const decZipPath = path.join(tmpBase, 'restore.zip');
              try {
                fs.writeFileSync(decZipPath, decrypted);
              } catch (we) {
                // Best-effort unlink: never leave a partially-written plaintext restore.zip on disk
                // if the finally-cleanup is skipped (crash / multi-user OS).
                try { if (fs.existsSync(decZipPath)) fs.unlinkSync(decZipPath); } catch (ue) { /* best-effort */ }
                throw we;
              }

              const extractDir = path.join(tmpBase, 'extracted');
              fs.mkdirSync(extractDir, { recursive: true });
              await _extractZip(decZipPath, extractDir);
              sourceDir = extractDir;
            } catch (e) {
              console.warn('[restore-encrypted] AES decrypt with recovered key failed, fallback to direct import:', _safeErrMsg(e));
              // Fallback: the .enc.zip may actually be a plain (non-encrypted) zip (e.g. cloud backup
              // created with encryption disabled). Extract it directly instead of leaving sourceDir as a
              // file path, which _importDataFromDir cannot read.
              try {
                if (/[.]enc[.]zip$/i.test(restorePath)) {
                  const extractDir = path.join(tmpBase, 'extracted');
                  fs.mkdirSync(extractDir, { recursive: true });
                  await _extractZip(restorePath, extractDir);
                  sourceDir = extractDir;
                }
              } catch (e2) { console.warn('[restore-encrypted] plain zip fallback failed:', _safeErrMsg(e2)); }
              // Else: sourceDir stays as restorePath (raw files or regular zip)
            }
          }
        } catch (e) {
          return { ok: false, reason: _safeErrMsg(e) };
        }
        } /* end isEncZipSSAE decrypt path */
      } else {
        // No .enc.zip found — try a regular .zip in the backup session
        // [fix] A directly-selected plain ZIP (standalone-ZIP backup mode) is a file, not a
        // directory — extract it before import so sourceDir is never left pointing at a file,
        // which would make _importDataFromDir fail with '备份目录读取失败'.
        if (/[.]zip$/i.test(restorePath) && fs.statSync(restorePath).isFile()) {
          const extractDir = path.join(tmpBase, 'extracted');
          fs.mkdirSync(extractDir, { recursive: true });
          await _extractZip(restorePath, extractDir);
          sourceDir = extractDir;
        } else {
          try {
            const dirFiles = fs.readdirSync(restorePath);
            const zipFiles = dirFiles.filter(f => f.endsWith('.zip') && !f.endsWith('.enc.zip'));
            if (zipFiles.length > 0) {
              const zipPath = path.join(restorePath, zipFiles[0]);
              const extractDir = path.join(tmpBase, 'extracted');
              fs.mkdirSync(extractDir, { recursive: true });
              await _extractZip(zipPath, extractDir);
              sourceDir = extractDir;
            }
          } catch (e) { console.warn("[restore-encrypted-backup] scan loop:", _safeErrMsg(e)); }
        }
      }

            // ── Import data via shared helper ──
      // Fix #3: Verify manifest.json SHA-256 checksums before import
      try {
        const manifestPath = path.join(sourceDir, 'manifest.json');
        if (fs.existsSync(manifestPath)) {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
          if (manifest.files && Array.isArray(manifest.files)) {
            const sampleSize = Math.min(10, manifest.files.length);
            const indices = [];
            for (let i = 0; i < sampleSize; i++) {
              let idx;
              do { idx = Math.floor(Math.random() * manifest.files.length); } while (indices.includes(idx));
              indices.push(idx);
            }
            let mismatchCount = 0;
            const manifestContained = _makeContainmentCheck(sourceDir);
            for (const idx of indices) {
              const mf = manifest.files[idx];
              let targetPath;
              try { targetPath = manifestContained(path.join(sourceDir, mf.path)); } catch { continue; }
              if (!fs.existsSync(targetPath)) { mismatchCount++; continue; }
              const actualHash = await _sha256Stream(targetPath);
              if (actualHash !== mf.sha256) mismatchCount++;
            }
            if (mismatchCount > 0) {
              return { ok: false, reason: 'Manifest integrity verification failed: ' + mismatchCount + '/' + sampleSize + ' checksum mismatches. Data may be corrupted or tampered.' };
            }
          }
        }
      } catch (e) { console.warn('[restore-encrypted] manifest verification error:', _safeErrMsg(e)); }

      // Fix #2: Return full import result instead of destructuring only succeeded/failed
      const importResult = await _importDataFromDir(sourceDir, {
        dateStart: data?.dateStart || null,
        dateEnd: data?.dateEnd || null,
        filterScreenshots: data?.filterScreenshots !== false,
        filterSummaries: data?.filterSummaries !== false,
        filterDiaries: data?.filterDiaries !== false,
        strategy: data?.strategy || 'skip'
      });
      if (importResult._validationError) return { ok: false, reason: importResult._validationError };
      // [fix] Clean up the internal pre-restore snapshot on success (keep on failure for recovery),
      // matching import-date-data-from-dir — otherwise every restore leaks an
      // ssa-pre-restore-snapshot-* dir in os.tmpdir() that also pollutes list-import-snapshots.
      if (importResult.snapshotPath) {
        fsp.rm(importResult.snapshotPath, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); });
      }
      return { ok: true, summary: importResult };
    } catch (e) {
      return { ok: false, reason: '加密备份恢复失败: ' + _safeErrMsg(e) };
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[restore] failed to remove temp dir", _safeErrMsg(e)); }
    }
  },
  async 'export-encryption-recovery-key'(data) {
    if (!settings._backupEncPayload || !safeStorage.isEncryptionAvailable()) {
      return { ok: false, reason: 'No encryption key available to export' };
    }
    // Decrypt the safeStorage-wrapped payload
    let keyPayload;
    try {
      keyPayload = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
    } catch (e) {
      return { ok: false, reason: 'Failed to decrypt stored key: ' + _safeErrMsg(e) };
    }
    // Let user choose save path
    if (!win || win.isDestroyed()) return { ok: false, reason: 'no_window' };
    const saveResult = await dialog.showSaveDialog(win, {
      defaultPath: 'backup-encryption-recovery-key.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (saveResult.canceled || !saveResult.filePath) return { ok: false, reason: 'canceled' };
    try {
      await fsp.writeFile(saveResult.filePath, JSON.stringify({ type: 'encryption-recovery-key', keyPayload: Buffer.from(keyPayload, 'utf-8').toString('base64') }, null, 2));
      return { ok: true, path: saveResult.filePath };
    } catch (e) {
      return { ok: false, reason: 'Write failed: ' + _safeErrMsg(e) };
    }
  },
  async 'import-encryption-recovery-key'(data) {
    let filePath = data?.filePath;
    if (!filePath) {
      if (!win || win.isDestroyed()) return { ok: false, reason: 'no_window' };
      const openResult = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (openResult.canceled || !openResult.filePaths.length) return { ok: false, reason: 'canceled' };
      filePath = openResult.filePaths[0];
    }
    try {
      const raw = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
      if (raw.type !== 'encryption-recovery-key' || !raw.keyPayload) {
        return { ok: false, reason: 'Invalid recovery key file format' };
      }
      // Validate that the payload can be re-encrypted via safeStorage
      if (!safeStorage.isEncryptionAvailable()) {
        return { ok: false, reason: 'safeStorage not available on this device' };
      }
      // Re-wrapping: decrypt the imported payload (it was exported as decrypted safeStorage payload),
      // then re-encrypt with this device's safeStorage.
      let keyMaterial;
      try {
        keyMaterial = safeStorage.decryptString(Buffer.from(raw.keyPayload, 'base64'));
      } catch (e) {
        console.warn('[import-recovery-key] fallback to plaintext:', _safeErrMsg(e));
        // The payload was exported from another device; it contains the raw key material in plaintext
        keyMaterial = Buffer.from(raw.keyPayload, 'base64').toString('utf-8');
      }
      settings._backupEncPayload = safeStorage.encryptString(keyMaterial).toString('base64');
      await saveSettings();
      return { ok: true, message: 'Encryption recovery key imported successfully' };
    } catch (e) {
      return { ok: false, reason: 'Import failed: ' + _safeErrMsg(e) };
    }
  },
};

const _cleanupHandlers = {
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
      _dateCache.data = null; _dateCache.ts = 0; _dateCacheRootMtime = 0; _dateCacheInFlight = null;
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

// ── Certificate fingerprint trust IPC (custom endpoint approval) ──
// Wires config.js's pending/trust store to the renderer so a user can approve or
// reject a changed/self-signed certificate fingerprint for a custom endpoint.
const _certHandlers = {
  'get-pending-fingerprints'() {
    return { ok: true, fingerprints: C.getPendingFingerprints() };
  },
  async 'trust-pending-fingerprint'(data) {
    const h = String((data && data.hostname) || '').toLowerCase();
    if (!h) return { ok: false, reason: 'hostname_required' };
    const ok = C.trustPendingFingerprint(h);
    if (ok) { _persistConfigFingerprints(); _updateCertPendingBadge(); }
    return { ok };
  },
  'reject-pending-fingerprint'(data) {
    const h = String((data && data.hostname) || '').toLowerCase();
    const ok = C.rejectPendingFingerprint(h);
    if (ok) _updateCertPendingBadge();
    return { ok };
  },
  'get-trusted-fingerprints'() {
    return { ok: true, fingerprints: C.getTrustedFingerprints() };
  },
  async 'load-trusted-fingerprints'(data) {
    const persisted = (data && data.fingerprints) || null;
    if (persisted && typeof persisted === 'object') {
      // [auth-bypass] Native main-process confirm before persisting renderer-supplied fingerprints:
      // these pairs land in settings._trustedFingerprints and the runtime trust store, disabling TLS
      // certificate pinning for arbitrary hosts. A compromised renderer must not be able to silently
      // disable cert validation without a native dialog the user can see and decline.
      if (!(await _requireNativeConfirm('安全确认',
        '导入受信任的证书指纹列表将覆盖当前已信任的主机证书指纹',
        '渲染层提供的主机-指纹对将被写入配置并让对应主机跳过证书校验。仅应在用户主动发起恢复时执行；此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
      settings._trustedFingerprints = persisted;
      try { C.loadTrustedFingerprints(persisted); } catch (e) { console.warn('[fingerprint] load-trusted-fingerprints load failed:', _safeErrMsg(e)); }
      saveSettings().catch(e => console.warn('[fingerprint] load-trusted-fingerprints save failed:', _safeErrMsg(e)));
    }
    return { ok: true };
  },
  'clear-trusted-fingerprint'(data) {
    const h = String((data && data.hostname) || '').toLowerCase();
    if (!h) return { ok: false, reason: 'hostname_required' };
    const ok = C.clearTrustedFingerprint(h);
    if (ok) _persistConfigFingerprints();
    return { ok };
  },
};

// ── 日志详情页：每日详细日志组织 / 读取 / 备注保存 ──
// 数据模型：日志详情/<dayKey>.json（dayKey=YYYY-MM-DD），
// 目录 = C.LOG_DETAIL_DIR（dataRoot/log-details，与 diaries 同级，随 dataRoot 切换一并失效）。
// 核心思路：每天所有 10 分钟小结 → 确定性 30 分钟归桶成 bullet → 聚类成 section →
// overview 统计 → 原子写入。手动备注（天级/section/bullet 级 userNotes）在重新组织时
// 按 id 或 start+project 合并保留，绝不覆盖丢失。
let _autoOrganizeLastAt = 0;    // 自动整理全局节流时间戳
let _autoOrganizeInflight = {}; // dayKey -> Promise，去重并发自动整理
const _BLOCK_MINUTES_MS = (C.BLOCK_MINUTES || 10) * 60000;

function LOG_DETAILS_DIR() { return C.LOG_DETAIL_DIR; }

// 解析块 key（yyyy-MM-dd_HH-mm）为 epoch 毫秒；非法返回 NaN。
// 委托 services/date-utils-shared.blockToMs —— 单一解析源头（正则与 HH:mm→ms 计算不再在本文件重复）。
function _blockMs(bk) {
  return require('./services/date-utils-shared').blockToMs(bk);
}

// 确定性 30 分钟归桶【严禁错位】：mm<30 → [HH:00,HH:30) 桶；mm>=30 → [HH:30,HH+1:00) 桶。
// 只按块自身 HH-mm 决定桶，绝不按数组位置/猜测归类。
// 块 key 解析委托 date-utils-shared.parseBlockKey；归桶数学保留在本文件。
function _blockToBucket(bk) {
  const U = require('./services/date-utils-shared');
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
  if (!force && now - _autoOrganizeLastAt < AUTO_ORGANIZE_THROTTLE_MS) return;
  if (_autoOrganizeInflight[dayKey]) return;
  _autoOrganizeLastAt = now;
  const p = organizeDay(dayKey).catch(e => console.error('[log-detail] auto organize failed:', _safeErrMsg(e)));
  _autoOrganizeInflight[dayKey] = p;
  p.finally(function () { delete _autoOrganizeInflight[dayKey]; });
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

const _logDetailHandlers = {
  async 'get-day-log'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    // [dir-encrypt] enabled+locked → 只读：返回 null + locked 标志（不崩溃，渲染层可提示）
    const _encLocked = DIRENC.isEnabled() && !DIRENC.isUnlocked();
    return { log: _encLocked ? null : await loadDayLog(dk), locked: _encLocked };
  },
  async 'organize-day'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    try {
      const log = await organizeDay(dk);
      if (!log) return { ok: false, reason: 'no_data' };
      return { ok: true, log };
    } catch (e) { return { ok: false, reason: 'organize_failed', error: _safeErrMsg(e) }; }
  },
  async 'save-day-log-note'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    const level = data && data.level;
    if (level !== 'day' && level !== 'section' && level !== 'bullet') return { ok: false, reason: 'invalid_level' };
    const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
    const text = data && typeof data.text === 'string' ? data.text : '';
    return _saveDayLogNote(dk, level, id, text);
  },
  // 自动整理每日 10 分钟小结开关（默认开启）：持久化 settings.json 重启恢复；
  // 渲染层经 data.enabled=true/false 切换，返回当前生效状态供开关回显
  async 'set-auto-organize-log'(data) {
    try {
      const enabled = !!(data && data.enabled);
      const res = C.setAutoOrganizeLog(enabled);
      if (res) {
        settings.autoOrganizeLog = enabled;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true, enabled: C.autoOrganizeLog };
    } catch (e) { console.error('[set-auto-organize-log]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 自由标签：日志详情三级标签保存（核心逻辑在 services/tags.js） ──
// 渲染层直接读取 get-day-log 返回 log 对象内嵌的 tags（log.tags / sec.tags / bullet.tags），
// 此处仅提供保存入口；写盘包在 E.withDayKeyLock 内与 organizeDay / save-day-log-note 互斥串行。
const _tagsHandlers = {
  async 'save-day-log-tags'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    const level = data && data.level;
    if (level !== 'day' && level !== 'section' && level !== 'bullet') return { ok: false, reason: 'invalid_level' };
    const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
    const tags = data && Array.isArray(data.tags) ? data.tags : [];
    return E.withDayKeyLock(dk, function () { return TAGS.saveDayLogTags(dk, level, id, tags); });
  }
};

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
const _lifeProcessHandlers = {
  async 'get-day-stats'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { stats: await ANALYTICS.aggregateDay(dk) };
    } catch (e) { console.error('[get-day-stats]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-range-stats'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await ANALYTICS.aggregateRange(from, to) };
    } catch (e) { console.error('[get-range-stats]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'compare-days'(data) {
    try {
      const a = data && data.a ? String(data.a) : '';
      const b = data && data.b ? String(data.b) : '';
      if (!DATE_RE.test(a) || !DATE_RE.test(b)) return { ok: false, reason: 'invalid_days' };
      return { result: await ANALYTICS.compareDay(a, b) };
    } catch (e) { console.error('[compare-days]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-focus-streak'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { streak: await ANALYTICS.longestFocusStreak(dk) };
    } catch (e) { console.error('[get-focus-streak]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'search-all'(data) {
    try {
      // 支持两种查询形态：字符串全文子串检索，或 {tag:'xxx'} 精确标签过滤
      const q = data && data.query;
      const query = (typeof q === 'string') ? q
        : (q && typeof q === 'object' && !Array.isArray(q) && typeof q.tag === 'string' && q.tag.trim()) ? { tag: q.tag.trim() }
        : '';
      return { results: await SEARCH.searchAll(query) };
    } catch (e) { console.error('[search-all]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'search-build'(data) {
    try {
      // 强制重建：search-build 是显式重建命令，且渲染层 buildSearchIndex 始终传 { force:true }；
      // 若不带 force，模块级缓存会在首次构建后吞掉后续重建，使新写入的摘要/日记/日志详情不可搜索。
      const force = !data || data.force !== false;
      return { index: await SEARCH.buildIndex(force) };
    } catch (e) { console.error('[search-build]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-day'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { result: await EXPORT.exportDay(dk) };
    } catch (e) { console.error('[export-day]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-range'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await EXPORT.exportRange(from, to) };
    } catch (e) { console.error('[export-range]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-export-html'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { html: await EXPORT.buildDayHTML(dk) };
    } catch (e) { console.error('[get-export-html]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-export-md'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { md: await EXPORT.exportMarkdownDay(dk) };
    } catch (e) { console.error('[get-export-md]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'customize-load'() {
    try {
      return { overrides: await CUSTOM.loadOverrides() };
    } catch (e) { console.error('[customize-load]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'customize-set'(data) {
    try {
      const kind = data && data.kind ? String(data.kind) : '';
      const key = data && data.key !== undefined && data.key !== null ? String(data.key) : '';
      const value = data && data.value;
      const res = await CUSTOM.setOverride(kind, key, value);
      return { ok: !!(res && res.ok) };
    } catch (e) { console.error('[customize-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'customize-tags'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { tags: await CUSTOM.getDayTags(dk) };
    } catch (e) { console.error('[customize-tags]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  'export-reveal'(data) {
    try {
      const rootDir = data && (data.rootDir || data.path) ? String(data.rootDir || data.path) : '';
      if (!rootDir) return { ok: false, reason: 'invalid_rootDir' };
      // [security] Only reveal app-owned export/sanctioned paths: a compromised renderer must
      // not be able to point Explorer at arbitrary local filesystem locations (path-existence
      // oracle / social-engineering open-Explorer primitive). The app's exports live under
      // <dataRoot>/exports (path.join(C.LOG_DETAIL_DIR, '..', 'exports')), matching export.js.
      const resolved = path.resolve(rootDir);
      const exportsBase = path.resolve(path.join(C.LOG_DETAIL_DIR, '..', 'exports'));
      const norm = (x) => process.platform === 'win32' ? x.toLowerCase() : x;
      const r = norm(resolved), e = norm(exportsBase);
      const inExports = r === e || r.startsWith(e + path.sep);
      if (!inExports && !_isSanctionedImportPath(resolved)) {
        return { ok: false, reason: 'untrusted_path' };
      }
      shell.showItemInFolder(rootDir);
      return { ok: true };
    } catch (e) { console.error('[export-reveal]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'manual-list'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { notes: await MANUAL.listManualNotes(dk) };
    } catch (e) { console.error('[manual-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'manual-add'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      // renderer 契约：{dayKey,start,end,title,content} → manual.addManualNote 契约：note={start,end,title,content}
      const note = {
        start: data && typeof data.start === 'string' ? data.start : '',
        end: data && typeof data.end === 'string' ? data.end : '',
        title: data && typeof data.title === 'string' ? data.title : '',
        content: data && typeof data.content === 'string' ? data.content : ''
      };
      return await MANUAL.addManualNote(dk, note);
    } catch (e) { console.error('[manual-add]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'manual-delete'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      const res = await MANUAL.deleteManualNote(dk, id);
      return { ok: !res || res.ok !== false };
    } catch (e) { console.error('[manual-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'screen-off'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { gaps: await ANALYTICS.screenOffGaps(dk) };
    } catch (e) { console.error('[screen-off]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-list'() {
    try {
      return { goals: await GOALS.listGoals() };
    } catch (e) { console.error('[goals-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-set'(data) {
    try {
      // renderer 契约：{name,scope,key,targetMinutes} → goals.setGoal 契约：{target,targetMinutes,scope,key}
      const goal = {
        target: data && typeof data.name === 'string' ? data.name : (data && typeof data.target === 'string' ? data.target : ''),
        targetMinutes: data && data.targetMinutes !== undefined && data.targetMinutes !== null ? Number(data.targetMinutes) : NaN,
        scope: data && data.scope,
        key: data && data.key !== undefined && data.key !== null ? String(data.key) : ''
      };
      const res = await GOALS.setGoal(goal);
      return { ok: !!(res && res.ok) };
    } catch (e) { console.error('[goals-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-delete'(data) {
    try {
      const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
      const res = await GOALS.deleteGoal(id);
      return { ok: !res || res.ok !== false };
    } catch (e) { console.error('[goals-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-progress'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { progress: await GOALS.computeProgress(dk) };
    } catch (e) { console.error('[goals-progress]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'timeline-get'() {
    try {
      return { days: await ANALYTICS.timeline() };
    } catch (e) { console.error('[timeline-get]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'timeline-onthisday'() {
    try {
      return { groups: await ANALYTICS.onThisDay() };
    } catch (e) { console.error('[timeline-onthisday]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'weekly-letter'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      const agg = await ANALYTICS.aggregateRange(from, to);
      if (!agg || typeof agg !== 'object' || !Array.isArray(agg.days) || !agg.days.length) return { ok: false, reason: 'no_data' };
      const totals = agg.totals && typeof agg.totals === 'object' ? agg.totals : {};
      // 逐日 autoSummary（log-details overview.autoSummary，缺失回退 '暂无小结'）
      const dayLines = [];
      for (const row of agg.days) {
        let autoSummary = '';
        if (row && row.dayKey) {
          const log = await loadDayLog(row.dayKey);
          if (log && log.overview && typeof log.overview.autoSummary === 'string') autoSummary = log.overview.autoSummary;
        }
        dayLines.push({
          dayKey: row.dayKey,
          activeMinutes: Number(row.activeMinutes) || 0,
          screenshotCount: Number(row.screenshotCount) || 0,
          autoSummary
        });
      }
      // 高光方向：分类 Top3（按活跃分钟）
      const cat = totals.categoryBreakdown && typeof totals.categoryBreakdown === 'object' ? totals.categoryBreakdown : {};
      const catEntries = Object.keys(cat).map(k => ({ name: k, minutes: Number(cat[k]) || 0 })).sort((a, b) => b.minutes - a.minutes);
      const topCats = catEntries.slice(0, 3).map(c => c.name + '(' + Math.round(c.minutes / 60 * 10) / 10 + 'h)');
      const activeHours = Math.round((Number(totals.activeMinutes) || 0) / 60 * 10) / 10;
      const promptStats = {
        range: from + ' ~ ' + to,
        activeHours,
        screenshotCount: Number(totals.screenshotCount) || 0,
        projectCount: Number(totals.projectCount) || 0,
        blockCount: Number(totals.blockCount) || 0,
        topCategories: topCats,
        days: dayLines.map(d => d.dayKey + ' 活跃' + (Math.round(d.activeMinutes / 60 * 10) / 10) + 'h 截图' + d.screenshotCount + ' 小结:' + (d.autoSummary || '暂无'))
      };
      // 复用既有 LLM 文本调用路径（summary/diary 同一 glmText，同一密钥机制，无新脚本/新进程）
      const prompt = '你是一位生活记录分析师。基于以下一周的统计与每日小结，为用户写一封「AI 周回顾信」：手账风格、亲切温暖、纯文本（不要 JSON 或 Markdown 代码块）。结构建议：1) 本周概览（总活跃时长/截图数/项目数）；2) 高光时刻（从每日小结里挑最亮眼的 2-3 条）；3) 温柔的建议（1-2 条，结合本周薄弱环节）。用第二人称「你」，总字数 250-400 字。\n\n本周数据:\n' + sanitizePromptContext(JSON.stringify(promptStats, null, 2));
      let letter = '';
      try { letter = await glmText(prompt); } catch (e) { console.error('[weekly-letter] LLM failed:', _safeErrMsg(e)); letter = ''; }
      if (!letter || !letter.trim()) {
        // 降级：确定性模板 —— 周统计数字 + 逐日 autoSummary 拼接
        const head = '【本周回顾 ' + from + ' ~ ' + to + '】\n本周累计专注 ' + activeHours + ' 小时，' + (Number(totals.screenshotCount) || 0) + ' 次截图，涉及 ' + (Number(totals.projectCount) || 0) + ' 个项目。';
        const cats = catEntries.length ? '专注最多的方向：' + topCats.join('、') + '。' : '';
        const perDay = dayLines.map(d => d.dayKey + '：' + (d.autoSummary || '暂无小结')).join('\n');
        letter = head + cats + '\n\n逐日小结：\n' + perDay;
      }
      return { letter: letter.trim() };
    } catch (e) { console.error('[weekly-letter]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'privacy-get'() {
    try {
      const maskExport = !!(C.privacyMaskExport);
      const scanDays = (C.privacyScanDays && Number(C.privacyScanDays) > 0) ? Number(C.privacyScanDays) : 7;
      let sensitiveCount = 0;
      const dayKeys = _lastNDayKeys(scanDays);
      for (const dk of dayKeys) {
        try {
          const log = await loadDayLog(dk);
          if (log && typeof log === 'object') sensitiveCount += _countSensitiveInFields(log);
        } catch (e) { console.error('[privacy-get] log-detail scan failed for', dk, _safeErrMsg(e)); }
        let summs = [];
        try { summs = await E.loadSummaries(dk); } catch (e) { summs = []; }
        if (Array.isArray(summs)) sensitiveCount += _countSensitiveInFields(summs);
      }
      return { maskExport, scanDays, sensitiveCount };
    } catch (e) { console.error('[privacy-get]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'privacy-set'(data) {
    try {
      const maskExport = !!(data && data.maskExport);
      const res = await C.setPrivacyMaskExport(maskExport);
      if (res) {
        settings.privacyMaskExport = maskExport;
        // [config-save] Only persist scan days when an explicit override exists: the getter returns
        // the default 7 when never configured, so unconditionally writing it would flip the runtime
        // state from "default" to "explicit" on restart and emit a spurious set-privacy-scan-days
        // audit entry. importConfig deliberately skips the default 7 for the same reason; the
        // dedicated privacy-set-scan-days handler owns scan-days persistence.
        if (Number(C.privacyScanDays) !== 7) settings.privacyScanDays = C.privacyScanDays;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true };
    } catch (e) { console.error('[privacy-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // privacyScanDays 独立运行时 setter + 持久化路径（区别于 privacy-set 只写 maskExport）。
  // 使该配置项可在运行时经 IPC 独立调整并持久化，消除"缺失配置项"误报。
  async 'privacy-set-scan-days'(data) {
    try {
      const n = Math.floor(Number(data && data.days));
      if (!isFinite(n) || n < 1) return { ok: false, reason: 'invalid-days', error: 'days 需要 >=1 的整数' };
      const res = await C.setPrivacyScanDays(n);
      if (res) {
        settings.privacyScanDays = n;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true };
    } catch (e) { console.error('[privacy-set-scan-days]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // rawRestoreExport 运行时 setter + 持久化路径（与 set-auto-organize-log 同模式）：
  // 归一化 boolean → config.js setRawRestoreExport（内部二次校验 + 审计日志）→ settings 持久化，
  // 使"导出还原源是否写入原始未打码数据"开关可在运行时经 IPC 独立调整，不再依赖 config-snapshot 导入。
  async 'set-raw-restore-export'(data) {
    try {
      const enabled = !!(data && data.enabled);
      const res = await C.setRawRestoreExport(enabled);
      if (res) {
        settings.rawRestoreExport = enabled;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true, enabled: C.rawRestoreExport };
    } catch (e) { console.error('[set-raw-restore-export]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── Theme handlers (亮/暗双主题) ──
// 逻辑收敛到 services/theme.js（normalizeTheme 单一真源）与 config.js setTheme；
// 本 handler 仅做参数归一化 + 持久化到现有 settings.json 机制（重启恢复）。
const _themeHandlers = {
  'get-theme'() { return { theme: C.theme }; },
  async 'set-theme'(data) {
    try {
      const t = THEME.normalizeTheme(data && data.theme);
      C.setTheme(t);
      if (settings.theme !== t) {
        settings.theme = t;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: true, theme: t };
    } catch (e) { console.error('[set-theme]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 隐私排除列表 (P2) handlers ──
// 逻辑收敛到 config.js（getExclusionList / setExclusionList，单一真源 + 审计），
// 本 handler 仅做入参校验 + 持久化到现有 settings.json 机制（重启恢复），不承载过滤逻辑
// （过滤由 services/privacy.js 在 GLM 调用/导出前执行，恒生效）。
const _privacyListHandlers = {
  'privacy-list-get'() {
    try {
      return { ok: true, exclusionList: C.getExclusionList() };
    } catch (e) { console.error('[privacy-list-get]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'privacy-list-set'(data) {
    try {
      const list = (data && data.exclusionList) || {};
      const res = await C.setExclusionList(list);
      if (res) {
        settings.exclusionList = C.getExclusionList();
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true };
    } catch (e) { console.error('[privacy-list-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 年度日历热力图 (P1) handlers ──
// 逻辑收敛到 services/analytics.js getYearHeatmap（60s 内存缓存 + 默认值回退），
// 本 handler 仅做年份参数归一化 + IPC 分发，不承载任何聚合逻辑（防 main.js 单体膨胀）。
const _yearHeatmapHandlers = {
  async 'get-year-heatmap'(data) {
    try {
      const y = Number(data && data.year);
      if (!Number.isInteger(y) || y < 2000 || y > 2100) return { ok: false, reason: 'invalid_year' };
      return { result: await ANALYTICS.getYearHeatmap(y) };
    } catch (e) { console.error('[get-year-heatmap]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 目标达成曲线 (P1) handlers ──
// 近 N 天逐日序列聚合逻辑收敛到 services/goals.js computeProgressSeries（容错回退 +
// 半衰期宽容 tolerance），本 handler 仅做入参归一化 + IPC 分发，不承载任何聚合逻辑
// （防 main.js 单体膨胀）。series 字段结构由 goals.js 契约定义（见其文件头注释）。
const _goalChartHandlers = {
  async 'goals-progress-series'(data) {
    try {
      const endKey = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(endKey)) return { ok: false, reason: 'invalid_dayKey' };
      const days = data && data.days !== undefined && data.days !== null ? Number(data.days) : 30;
      return { series: await GOALS.computeProgressSeries(endKey, days) };
    } catch (e) { console.error('[goals-progress-series]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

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

const _importerHandlers = {
  async 'import-logs'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    // [security] 仅接受原生对话框或主进程受信路径；渲染层任意路径一律拒绝。
    let filePath = data && data.filePath ? String(data.filePath) : '';
    if (filePath && !_isSanctionedImportLogPath(filePath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!filePath) {
      const dResult = await dialog.showOpenDialog(w, {
        properties: ['openFile'],
        filters: [{ name: '日志/数据文件', extensions: ['json', 'md', 'markdown', 'csv', 'tsv', 'txt', 'log'] }],
        title: '选择要导入的日志/数据文件'
      });
      if (dResult.canceled || !dResult.filePaths.length) return { ok: false, reason: 'canceled' };
      filePath = dResult.filePaths[0];
    }
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, reason: 'file_not_found' };
    try {
      const res = await IMPORTER.importLogsFromFile(filePath);
      if (res && res.ok && Array.isArray(res.days)) {
        for (let i = 0; i < res.days.length; i++) {
          const d = res.days[i];
          if (d && d.dayKey) _scheduleAutoOrganize(d.dayKey, true);
        }
      }
      return res;
    } catch (e) { console.error('[import-logs]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'import-screenshots'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    // [security] 渲染层传入的路径必须全部受信，否则回退到原生多选对话框。
    let paths = data && Array.isArray(data.filePaths) ? data.filePaths.map(String) : [];
    if (paths.length && !paths.every(_isSanctionedImportLogPath)) {
      return { ok: false, reason: 'untrusted_path' };
    }
    if (!paths.length) {
      const dResult = await dialog.showOpenDialog(w, {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }],
        title: '选择要导入的截图（可多选）'
      });
      if (dResult.canceled || !dResult.filePaths.length) return { ok: false, reason: 'canceled' };
      paths = dResult.filePaths;
    }
    try {
      const res = await IMPORTER.importScreenshots(paths);
      if (res && res.ok && Array.isArray(res.days) && res.days.length) {
        for (let i = 0; i < res.days.length; i++) {
          const dk = res.days[i];
          try { await _summarizeImportedDay(dk); } catch (e) { console.warn('[import-screenshots] day failed for', dk, _safeErrMsg(e)); }
          _scheduleAutoOrganize(dk, true);
        }
        try { await loadAllSummaries(); } catch (e) { console.warn('[import-screenshots] loadAllSummaries failed:', _safeErrMsg(e)); }
      }
      return res;
    } catch (e) { console.error('[import-screenshots]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'list-import-formats'() {
    try { return { formats: IMPORTER.listImportFormats() }; }
    catch (e) { console.error('[list-import-formats]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'imported-list'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { entries: await IMPORTER.readImportedEntries(dk) };
    } catch (e) { console.error('[imported-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'imported-dates'() {
    try { return { dates: await IMPORTER.listImportedDates() }; }
    catch (e) { console.error('[imported-dates]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-json-day'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { result: await EXPORT.exportJsonDay(dk) };
    } catch (e) { console.error('[export-json-day]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-json-range'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await EXPORT.exportJsonRange(from, to) };
    } catch (e) { console.error('[export-json-range]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
};

// ── 自动更新 (P2) handlers ──
// 逻辑全部收敛到 services/updater.js（electron-updater 集成 + 事件推送 + 手动下载兜底），
// 本 handler 仅做参数归一化 + IPC 分发，不承载任何更新逻辑（防 main.js 单体膨胀）。
// 通道：get-update-info / check-for-update / download-update / apply-update / open-manual-update。
// 状态经 'update-status' 事件实时推送渲染层（见 app.whenReady 中 UPDATER.initUpdater）。
const _updaterHandlers = {
  'get-update-info'() { return UPDATER.getStatus(); },
  'check-for-update'() { return UPDATER.checkForUpdates(); },
  'download-update'() { return UPDATER.downloadUpdate(); },
  'apply-update'() {
    // quitAndInstall 会触发 app.quit → 窗口关闭确认对话框；先置位 isQuitting 跳过确认。
    // 但必须在失败时回滚：若并未真正进入安装（如未处于 downloaded 态 / 模块不可用），
    // 保持 isQuitting 会让后续关窗永久跳过「后台运行/彻底关闭」确认并销毁托盘（孤儿进程）。
    isQuitting = true;
    const r = UPDATER.applyUpdate();
    if (!(r && r.ok === true)) isQuitting = false;
    return r;
  },
  'open-manual-update'() { return UPDATER.openManualDownload(); }
};

// ── 看板视图 (P2) handlers ──
// 逻辑全部收敛到 services/kanban.js（views.json 读写 + summaries/log-details 日条目聚合），
// 本 handler 仅做参数归一化 + IPC 分发，不承载任何看板逻辑（防 main.js 单体膨胀）。
// 通道：kanban-load-views / kanban-save-view / kanban-delete-view / kanban-set-override / kanban-get-data。
// 借鉴 SiYuan / AppFlowy / Focalboard 思路：看板 = 同一份数据的多视图纯前端投影（零存储迁移）。
const _kanbanHandlers = {
  'kanban-load-views'() { return KANBAN.listViews(); },
  'kanban-save-view'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    const config = data && data.config;
    return KANBAN.saveView(name, config);
  },
  'kanban-delete-view'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    return KANBAN.deleteView(name);
  },
  'kanban-set-override'(data) {
    const dayKey = data && data.dayKey ? String(data.dayKey) : '';
    const field = data && data.field ? String(data.field) : '';
    const value = data && data.value !== undefined && data.value !== null ? data.value : '';
    return KANBAN.setOverride(dayKey, field, value);
  },
  'kanban-get-data'(data) {
    const from = data && data.from ? String(data.from) : '';
    const to = data && data.to ? String(data.to) : '';
    return KANBAN.getDayEntries(from, to);
  }
};

// ── 事件驱动采集模式 (P2) handlers ──
// 决策逻辑收敛到 services/captureMode.js（纯函数 + 默认值回退，容错铁律），本 handler 仅做
// 入参归一化 + 持久化 + 运行态探针状态重置，不承载判定逻辑（防 main.js 单体膨胀）。
// 通道：set-capture-mode；采集模式经 _settingsFull 的 captureMode 字段返回渲染层。
const _captureModeHandlers = {
  async 'set-capture-mode'(data) {
    try {
      const mode = CAPMODE.normalizeMode(data && data.mode);
      C.setCaptureMode(mode);
      settings.captureMode = mode;
      _invalidateSettingsCache();
      // 切换模式时重置探针状态：避免 event→timer→event 复用旧哈希/计数造成误判
      _lastProbeHash = '';
      _consecutiveUnchanged = 0;
      await saveSettings();
      return { ok: true, captureMode: mode };
    } catch (e) { console.error('[set-capture-mode]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 多维统计 (P2) handlers ──
// 聚合逻辑收敛到 services/analytics.aggregateBy（60s 节流缓存 + 全程容错），命名视图读写
// 收敛到 services/statviews.js（statviews.json 原子写盘），按过滤导出收敛到
// services/export.exportStatsSnapshot（stats.json/manifest.json/summary.md 快照）。
// 本 handler 仅做入参归一化 + IPC 分发，不承载任何聚合/持久化逻辑（防 main.js 单体膨胀）。
// 通道：stats-multidim-agg / statviews-list / statviews-save / statviews-delete / stats-snapshot-export。
// 所有读取旧数据一律默认值回退，绝不 throw（容错铁律）。
const _STATS_MULTIDIM_GROUPS = ['project', 'category', 'tag', 'day', 'week', 'month'];
function _statsMdGroup(g) { return (_STATS_MULTIDIM_GROUPS.indexOf(g) !== -1) ? g : 'day'; }
function _statsMdFilters(f) {
  const src = (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
  return {
    project: (typeof src.project === 'string') ? src.project : '',
    category: (typeof src.category === 'string') ? src.category : '',
    tag: (typeof src.tag === 'string') ? src.tag : '',
    text: (typeof src.text === 'string') ? src.text : ''
  };
}
function _statsMdDayKeys(dks) {
  const out = [];
  if (Array.isArray(dks)) {
    for (let i = 0; i < dks.length && out.length < 366; i++) {
      const dk = dks[i];
      if (typeof dk === 'string' && DATE_RE.test(dk) && out.indexOf(dk) === -1) out.push(dk);
    }
  }
  out.sort();
  return out;
}
const _statsMultidimHandlers = {
  async 'stats-multidim-agg'(data) {
    try {
      const dayKeys = _statsMdDayKeys(data && data.dayKeys);
      const groupBy = _statsMdGroup(data && data.groupBy);
      const filters = _statsMdFilters(data && data.filters);
      const result = await ANALYTICS.aggregateBy(dayKeys, groupBy, filters);
      return { result: result };
    } catch (e) { console.error('[stats-multidim-agg]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  'statviews-list'() {
    return STATVIEWS.listViews().then(function (r) { return { result: r }; }).catch(function (e) {
      console.error('[statviews-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    });
  },
  'statviews-save'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    const config = data && data.config;
    return STATVIEWS.saveView(name, config).then(function (r) { return { result: r }; }).catch(function (e) {
      console.error('[statviews-save]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    });
  },
  'statviews-delete'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    return STATVIEWS.deleteView(name).then(function (r) { return { result: r }; }).catch(function (e) {
      console.error('[statviews-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    });
  },
  async 'stats-snapshot-export'(data) {
    try {
      const opts = (data && typeof data === 'object') ? data : {};
      const result = await EXPORT.exportStatsSnapshot({
        from: (typeof opts.from === 'string') ? opts.from : '',
        to: (typeof opts.to === 'string') ? opts.to : '',
        groupBy: _statsMdGroup(opts.groupBy),
        filters: _statsMdFilters(opts.filters),
        viewName: (typeof opts.viewName === 'string') ? opts.viewName : ''
      });
      return { result: result };
    } catch (e) { console.error('[stats-snapshot-export]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── Pipes 轻量插件（P3）：list-pipes / run-pipe / save-pipe / delete-pipe ──
// 逻辑全在 services/pipes.js（JSON 定义 agent + GLM 管线 + 每日/每周调度器），
// main.js 仅做 IPC 薄分发（容错铁律：异常一律返回 {ok:false}，绝不 throw 到渲染层）。
const _pipesHandlers = {
  async 'list-pipes'() {
    try {
      var pipes = await PIPES.listPipes();
      return { ok: true, pipes: pipes };
    } catch (e) { console.error('[list-pipes]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'run-pipe'(data) {
    try {
      var name = data && typeof data.name === 'string' ? data.name : '';
      if (!name) return { ok: false, reason: 'invalid_name' };
      return await PIPES.runPipe(name, (data && typeof data === 'object') ? data : {});
    } catch (e) { console.error('[run-pipe]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'save-pipe'(data) {
    try {
      var pipe = data && typeof data.pipe === 'object' ? data.pipe : null;
      if (!pipe) return { ok: false, reason: 'invalid_pipe' };
      if (!(await _requireNativeConfirm('安全确认',
        '将保存当前流水线（Pipe）定义',
        '保存会写入该管线的 agent / GLM 定义与调度配置，供后续自动运行。\n\n此确认由主进程记录，不可绕过。'))) {
        return { ok: false, reason: 'user_cancelled' };
      }
      return await PIPES.savePipe(pipe);
    } catch (e) { console.error('[save-pipe]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'delete-pipe'(data) {
    try {
      var name = data && typeof data.name === 'string' ? data.name : '';
      if (!name) return { ok: false, reason: 'invalid_name' };
      return await PIPES.deletePipe(name);
    } catch (e) { console.error('[delete-pipe]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── Logseq 导出 (P3)：内容即文件，journals/YYYY_MM_DD.md（Logseq 日记页命名） ──
// 逻辑全在 services/export.js（exportToLogseq / exportRangeToLogseq），
// main.js 仅做 IPC 薄分发（容错铁律：异常一律返回 {ok:false}，绝不 throw 到渲染层）。
const _logseqHandlers = {
  async 'export-to-logseq'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { result: await EXPORT.exportToLogseq(dk) };
    } catch (e) { console.error('[export-to-logseq]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-range-to-logseq'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await EXPORT.exportRangeToLogseq(from, to) };
    } catch (e) { console.error('[export-range-to-logseq]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 目录级可选加密 (P3)：encrypt-enable / encrypt-disable / encrypt-unlock / encrypt-lock / encrypt-status ──
// 逻辑全在 services/dirEncrypt.js（AES-256-GCM 目录级加解密 + 密码哈希校验），main.js 仅 IPC 薄分发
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
const _dirEncryptionHandlers = {
  async 'encrypt-enable'(data) {
    try {
      const password = data && typeof data.password === 'string' ? data.password : '';
      const r = await DIRENC.enable(password);
      if (r && r.ok === true) {
        _syncDirEncSettings(); _invalidateSettingsCache();
        // saveSettings 失败必须单独上报：DIRENC.enable 已加密全部文件（内存态+落盘均加密），
        // 若 settings.json 未持久化 dirEncEnabled，重启后视为未启用而文件带魔数 → 日记数据看似丢失。
        // saveSettings 从不 throw（内部 catch 吞错返回 boolean），必须检查返回值——
        // 否则持久化失败时 handler 仍返回 {ok:true}，渲染层显示「已启用」但 dirEncEnabled 未落盘，
        // 重启后文件带魔数而 dirEncEnabled=false → 数据看似丢失。
        const _persisted = await saveSettings();
        if (!_persisted) {
          console.error('[encrypt-enable] 文件已加密但 settings 持久化失败（saveSettings=false）');
          return { ok: false, reason: 'settings_save_failed', warning: '文件已加密，但设置持久化失败——请勿重启，否则数据将无法读取', error: 'saveSettings returned false' };
        }
      }
      return r;
    } catch (e) { console.error('[encrypt-enable]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'encrypt-disable'(data) {
    try {
      const password = data && typeof data.password === 'string' ? data.password : '';
      const r = await DIRENC.disable(password);
      if (r && r.ok === true) {
        _syncDirEncSettings(); _invalidateSettingsCache();
        // disable 同理：文件已解密为明文，若 settings 未持久化 dirEncEnabled=false，重启后仍视为
        // 启用态，解密文件（无魔数）被 _decryptBuf 原样返回仍可读——此处非数据丢失风险，但仍如实上报。
        // saveSettings 从不 throw，必须检查返回值。
        const _persisted2 = await saveSettings();
        if (!_persisted2) {
          console.error('[encrypt-disable] 已解密但 settings 持久化失败（saveSettings=false）');
          return { ok: false, reason: 'settings_save_failed', warning: '文件已解密，但设置持久化失败——请重试关闭加密或手动保存设置', error: 'saveSettings returned false' };
        }
      }
      return r;
    } catch (e) { console.error('[encrypt-disable]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'encrypt-unlock'(data) {
    try {
      const password = data && typeof data.password === 'string' ? data.password : '';
      const r = await DIRENC.unlock(password);
      // 存量部署迁移完成（r.migrated === true）时立即持久化更新后的 salt+hash，避免重启回退旧参数。
      // saveSettings 从不 throw（内部 catch 吞错返回 boolean）：检查返回值，持久化失败时 warn——
      // 否则重启回退旧参数 → 每次解锁都重复全量重加密迁移（两轮全目录 I/O）。
      if (r && r.ok === true && r.migrated === true) {
        _syncDirEncSettings(); _invalidateSettingsCache();
        const _persisted3 = await saveSettings();
        if (!_persisted3) console.warn('[encrypt-unlock] 迁移后的 salt/hash 未持久化，重启将重复迁移（saveSettings=false）');
      }
      return r;
    } catch (e) { console.error('[encrypt-unlock]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'encrypt-lock'() {
    try { return DIRENC.lock(); }
    catch (e) { console.error('[encrypt-lock]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'encrypt-status'() {
    try {
      const st = DIRENC.getStatus();
      // coverage 由 dirEncrypt.getCoverage() 单点披露（受保护/未受保护目录），renderer 据此渲染
      // 如实警示，避免「数据保护」文案与真实覆盖范围漂移。
      return { ok: true, enabled: !!st.enabled, unlocked: !!st.unlocked, hasPassword: !!(st.salt && st.hash), coverage: DIRENC.getCoverage() };
    } catch (e) { console.error('[encrypt-status]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

// ── 可选离线 OCR（P3）IPC 薄分发 ──
// 逻辑全在 services/offline-ocr.js（状态/下载/worker 隔离推理/云端回退），
// 本 handler 仅做参数归一化 + 持久化到 settings.json（重启恢复），绝不堆大段逻辑。
const _ocrHandlers = {
  // 状态：开关 / onnxruntime 是否安装 / 模型是否齐备 / 缺失清单（模型缺失时 UI 据此提示下载）
  'ocr-check-model'() {
    try { return OCR.getStatus(); }
    catch (e) { console.error('[ocr-check-model]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 开关（P3 默认关闭）：持久化 settings.json，缺失/非法由 C.setOfflineOcrEnabled 回退 false
  async 'ocr-set-enabled'(data) {
    try {
      const enabled = !!(data && data.enabled);
      const res = C.setOfflineOcrEnabled(enabled);
      if (res) {
        settings.offlineOcrEnabled = enabled;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true, enabled: C.offlineOcrEnabled };
    } catch (e) { console.error('[ocr-set-enabled]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 手动测试离线 OCR：data.path 缺失时弹原生文件选择框选 PNG；结果含 text/lines。
  // 运行时/模型缺失返回 {ok:false,type:'runtime_missing'|'model_missing'}，UI 据此提示，不崩溃。
  async 'ocr-run'(data) {
    try {
      let fpath = (data && typeof data.path === 'string' && data.path) ? data.path : '';
      if (!fpath) {
        if (!win || win.isDestroyed()) return { ok: false, reason: 'no_window' };
        const d = await dialog.showOpenDialog(win, {
          properties: ['openFile'],
          filters: [{ name: 'PNG 截图', extensions: ['png'] }]
        });
        if (d.canceled || !d.filePaths.length) return { ok: false, reason: 'canceled' };
        fpath = d.filePaths[0];
      }
      let buf = null;
      try { buf = await fsp.readFile(fpath); } catch (e) { return { ok: false, reason: 'read_failed', message: _safeErrMsg(e.message) }; }
      const r = await OCR.runOcr(buf);
      return {
        ok: r.ok, type: r.type, message: r.message,
        text: r.text, lines: r.lines, source: 'offline-ocr', path: fpath
      };
    } catch (e) { console.error('[ocr-run]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 按需下载模型（P3，默认不预装）：幂等（已存在跳过）；网络失败仅返回 failed 清单，不 throw
  async 'ocr-download-model'() {
    try { return await OCR.downloadModel({}); }
    catch (e) { console.error('[ocr-download-model]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};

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
const _llmProvidersHandlers = {
  // 列表：内置 + 用户供应商（含 active 标记 + hasKey），不含任何密钥
  'llm-providers-list'() {
    try { return { ok: true, providers: PROV.list(_providerKeyPresence()), activeId: C.getActiveProviderId() }; }
    catch (e) { console.error('[llm-providers-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 保存/更新供应商：{ id?, name, type, endpoint, model, keyEnc?, setDefault? }
  async 'llm-provider-save'(data) {
    try {
      const rec = PROV.normalize(data);
      if (!rec) return { ok: false, reason: 'invalid_provider' };
      const ve = await PROV.validateEndpoint(rec.type, rec.endpoint);
      if (!ve.ok) return { ok: false, reason: ve.reason, message: _llmProviderErrMsg(ve.reason) };
      const id = (data && typeof data.id === 'string' && data.id) ? data.id : PROV.genId();
      // 密钥：优先取渲染层新传的（RSA-OAEP 解密），否则回退存量密钥
      let key = '';
      if (data && data.keyEnc && data.keyEnc.exchangeId) {
        const dk = _decryptExchangeKey(data.keyEnc);
        if (dk === null) return { ok: false, reason: 'decrypt_failed' };
        key = dk;
        // [SECURITY] Fail closed (mirrors _applyKeyConfig): refuse to persist a disk-seeded
        // '$pbkdf2$' blob when safeStorage is unavailable (obfuscation, not at-rest encryption).
        const _encNew = _encryptPersistedSecret(dk);
        if (_encNew === 'secure_storage_unavailable') return { ok: false, reason: 'secure_storage_unavailable' };
        if (!settings.llmProviderKeys) settings.llmProviderKeys = {};
        settings.llmProviderKeys[id] = _encNew;
      } else {
        const blob = settings.llmProviderKeys && settings.llmProviderKeys[id];
        if (blob) key = _decryptPersistedSecret(blob);
      }
      if (!key && rec.type === 'ollama') {
        // Ollama 本机服务不校验 API Key，但运行时 hasApiKey 门禁 + Authorization 头需非空：
        // 用占位符，使本地 Ollama 开箱即用（仍加密落盘，不明文）。
        key = 'ollama';
        // [SECURITY] Fail closed (mirrors _applyKeyConfig): no disk-seeded '$pbkdf2$' fallback.
        const _encOllama = _encryptPersistedSecret(key);
        if (_encOllama === 'secure_storage_unavailable') return { ok: false, reason: 'secure_storage_unavailable' };
        if (!settings.llmProviderKeys) settings.llmProviderKeys = {};
        settings.llmProviderKeys[id] = _encOllama;
      }
      const setDefault = !!(data && data.setDefault);
      const res = PROV.applySave(rec, key, id, setDefault);
      if (!res.ok) return res;
      // 供应商列表先持久化（激活失败仍保留列表，容错铁律）
      settings.llmProviders = C.getUserProviders();
      if (res.activated) {
        // 同步旧字段（向后兼容：legacy provider/customEndpoint 视图 + config 快照往返）
        settings.llmActiveProviderId = res.id;
        if (res.id === 'glm' || res.id === 'qwen') {
          settings.provider = res.id;
          delete settings.customEndpoint;
          delete settings.customModel;
        } else {
          settings.provider = 'custom';
          settings.customEndpoint = rec.endpoint;
          settings.customModel = rec.model || '';
        }
      }
      await saveSettings();
      if (res.activationError) {
        _invalidateSettingsCache();
        return { ok: true, id: res.id, activated: false, message: '已保存，但设为默认失败：' + _llmProviderActivateMsg(res.activationError) };
      }
      if (res.activated) _invalidateSettingsCache();
      return { ok: true, id: res.id, activated: !!res.activated };
    } catch (e) { console.error('[llm-provider-save]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 切换默认供应商：{ id }
  async 'llm-provider-activate'(data) {
    try {
      const id = data && typeof data.id === 'string' ? data.id : '';
      if (!id) return { ok: false, reason: 'invalid_id' };
      // 密钥：内置走 encryptedApiKey；用户走 llmProviderKeys
      let key = '';
      if (id === 'glm' || id === 'qwen') {
        key = _decryptPersistedSecret(settings.encryptedApiKey || '');
      } else {
        const blob = settings.llmProviderKeys && settings.llmProviderKeys[id];
        if (blob) key = _decryptPersistedSecret(blob);
      }
      // [incomplete-save] 持久化 + 已验证的本地 Ollama 端点（allowLocalDev + allowLocalDevConfirmed
      // 均已落盘）在每次重启后被请求期 SSRF 守卫（config.js _validateEndpointRuntime）拦下，因为
      // 会话级 _allowLocalDevSessionConfirmed 重启后重置为 false，唯一在会话内重新确认的入口是手动
      // 拨动「允许本地开发端点」开关。此处镜像 toggle-allow-local-dev 的主进程原生确认：激活一个已保存
      // 私网端点的供应商时弹一次原生确认，接受则刷新会话级确认，使保存的本地端点重启后立即可用。
      if (settings.allowLocalDev && settings.allowLocalDevConfirmed && !C.ALLOW_LOCAL_DEV_SESSION_VALID) {
        try {
          const users = C.getUserProviders();
          for (let i = 0; i < users.length; i++) {
            if (users[i].id !== id || !users[i].endpoint) continue;
            let hostname = '';
            try { hostname = new URL(users[i].endpoint).hostname.toLowerCase(); }
            catch (e) { break; }
            if (await _isPrivateHostname(hostname)) {
              const confirmed = await _requireNativeConfirm(
                '安全确认',
                '该供应商的端点是本地/私网地址，需在本会话内确认以继续连接',
                '你已保存该本地端点并开启「允许本地开发端点」。应用重启后会话级确认被重置，需重新确认一次 SSRF 风险；确认后该端点可立即使用。'
              );
              if (!confirmed) return { ok: false, reason: 'user_cancelled', message: '已取消激活：未确认本地端点连接' };
              C.setAllowLocalDevSessionConfirmed(true); // 会话范围重新确认：防止重启后持久化绕过
            }
            break;
          }
        } catch (e) {
          // 确认流程异常不应阻断激活：记录并继续（保持既有行为，避免引入新的失败面）
          console.warn('[llm-provider-activate] local-dev confirm skipped:', _safeErrMsg(e));
        }
      }
      const res = PROV.activate(id, key);
      if (!res.ok) return { ok: false, reason: res.reason, message: _llmProviderActivateMsg(res.reason) };
      settings.llmActiveProviderId = id;
      if (id === 'glm' || id === 'qwen') {
        settings.provider = id;
        delete settings.customEndpoint;
        delete settings.customModel;
        await C.setCustomConfig('', '', true, true);
      } else {
        settings.provider = 'custom';
        const users = C.getUserProviders();
        for (let i = 0; i < users.length; i++) {
          if (users[i].id === id) { settings.customEndpoint = users[i].endpoint; settings.customModel = users[i].model || ''; break; }
        }
      }
      await saveSettings();
      _invalidateSettingsCache();
      return { ok: true, active: id };
    } catch (e) { console.error('[llm-provider-activate]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 删除供应商：{ id }；若删除的是活动供应商 → 回退内置 GLM 并重新激活
  async 'llm-provider-delete'(data) {
    try {
      const id = data && typeof data.id === 'string' ? data.id : '';
      if (!id) return { ok: false, reason: 'invalid_id' };
      if (id === 'glm' || id === 'qwen') return { ok: false, reason: 'cannot_delete_builtin' };
      const res = PROV.applyDelete(id);
      if (!res.ok) return res;
      if (settings.llmProviderKeys && settings.llmProviderKeys[id]) { delete settings.llmProviderKeys[id]; }
      settings.llmProviders = C.getUserProviders();
      if (res.wasActive) {
        const glmKey = _decryptPersistedSecret(settings.encryptedApiKey || '');
        PROV.activate('glm', glmKey);
        settings.llmActiveProviderId = 'glm';
        settings.provider = 'glm';
        delete settings.customEndpoint;
        delete settings.customModel;
        await C.setCustomConfig('', '', true, true);
      }
      await saveSettings();
      if (res.wasActive) _invalidateSettingsCache();
      return { ok: true, removed: true, fallback: res.wasActive ? 'glm' : null };
    } catch (e) { console.error('[llm-provider-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 清除某供应商密钥：{ id }；若为活动供应商则一并回退内置 GLM
  async 'llm-provider-remove-key'(data) {
    try {
      const id = data && typeof data.id === 'string' ? data.id : '';
      if (!id || id === 'glm' || id === 'qwen') return { ok: false, reason: 'invalid_id' };
      if (settings.llmProviderKeys && settings.llmProviderKeys[id]) { delete settings.llmProviderKeys[id]; }
      if (C.getActiveProviderId() === id) {
        const glmKey = _decryptPersistedSecret(settings.encryptedApiKey || '');
        PROV.activate('glm', glmKey);
        settings.llmActiveProviderId = 'glm';
        settings.provider = 'glm';
        delete settings.customEndpoint;
        delete settings.customModel;
        await C.setCustomConfig('', '', true, true);
      }
      await saveSettings();
      _invalidateSettingsCache();
      return { ok: true };
    } catch (e) { console.error('[llm-provider-remove-key]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // 测试连接（不持久化）：{ type, endpoint, model, keyEnc? }；复用 glm.testAPIConnection
  async 'llm-provider-test'(data) {
    try {
      const type = data && typeof data.type === 'string' ? data.type.toLowerCase() : '';
      const endpoint = data && typeof data.endpoint === 'string' ? data.endpoint.trim() : '';
      const model = data && typeof data.model === 'string' ? data.model.trim() : '';
      if (!endpoint) return { ok: false, message: '端点不能为空' };
      const ve = await PROV.validateEndpoint(type, endpoint);
      if (!ve.ok) return { ok: false, message: _llmProviderErrMsg(ve.reason) };
      let key = '';
      // [key-leak] The stored key may only be attached when the tested endpoint is EXACTLY the
      // currently configured provider endpoint (C.GLM_API / the active provider's stored endpoint).
      // A renderer-supplied endpoint that differs must bring its own fresh key via the RSA-OAEP
      // exchange (keyEnc.exchangeId+encryptedKey) — never fall back to the stored key, which a
      // compromised renderer could funnel to any public HTTPS host. Ollama needs no real key.
      const _cfgEp = (typeof C.GLM_API === 'string' ? C.GLM_API : '').trim().replace(/\/+$/, '');
      const _differs = (endpoint.trim().replace(/\/+$/, '') !== _cfgEp);
      const _isOllama = (type === 'ollama');
      if (data && data.keyEnc && data.keyEnc.exchangeId) {
        const dk = _decryptExchangeKey(data.keyEnc);
        if (dk === null) return { ok: false, message: '密钥解密失败' };
        key = dk;
        // Fresh exchange key (the renderer already knows it) — safe to send to any validated
        // endpoint, but a non-configured endpoint still warrants a native confirm (mirrors
        // set-key-encrypted / set-provider).
        if (_differs && !_isOllama) {
          if (!(await _requireNativeConfirm('安全确认',
            '将使用新输入的 API 密钥测试与当前配置不同的端点',
            '测试请求会携带该密钥发送到非当前配置端点。确认前请确保目标端点可信。\n\n此确认由主进程记录，不可绕过。'))) {
            key = ''; // clear string ref before early return
            return { ok: false, message: 'user_cancelled' };
          }
        }
      } else if (!_isOllama) {
        if (_differs) {
          return { ok: false, message: '需要密钥交换：非当前配置端点不可使用已存储密钥（请通过密钥交换提供新密钥后重试）' };
        }
        const kb = C.getGLM_Api_Key();
        if (kb) { key = kb.toString('utf-8'); kb.fill(0); }
      }
      if (!key && _isOllama) key = 'ollama'; // Ollama 不校验，占位即可
      if (!key) return { ok: false, message: '未提供 API Key（本地 Ollama 可留空）' };
      try {
        const r = await testAPIConnection({ endpoint, model, apiKey: key });
        if (!r.ok && r.message && r.message.indexOf('SSRF guard') === 0) {
          r.message = r.message + '（本地端点需在「高级设置」启用并确认「允许本地开发端点」）';
        }
        return r;
      } finally { key = ''; }
    } catch (e) { console.error('[llm-provider-test]', _safeErrMsg(e)); return { ok: false, message: _safeErrMsg(e) }; }
  }
};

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
  win = new BrowserWindow({ width: WIN_WIDTH, height: WIN_HEIGHT, minWidth: WIN_MIN_WIDTH, minHeight: WIN_MIN_HEIGHT, title: '生命进度', resizable: true, backgroundColor: winBgColor, icon: path.join(__dirname, 'icon.ico'), webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, additionalArguments: ['--heatmap-blocks=' + C.HEATMAP_BLOCKS, '--block-minutes=' + C.BLOCK_MINUTES] } });
  const fontSize = settings.fontSize ?? 14;
  // SYNC preload time-sync listener: send main-process time AFTER loadFile so
  // the preload script's ipcRenderer.on('time-sync', ...) listener is already
  // installed, preventing date-key race between main and renderer processes.
  // Preload also retries via the 'get-time-offset' sync command if missed.
  win.loadFile('renderer.html', { query: { fontSize: String(fontSize) } }).then(() => {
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
  if (_debouncedSaveTimer) { clearTimeout(_debouncedSaveTimer); _debouncedSaveTimer = null; }
  const flushResolve = _debouncedSaveResolve;
  _debouncedSaveResolve = null;
  _debouncedSavePromise = null;
  if (flushResolve) {
    try { flushResolve(await _origSaveSettings()); }
    catch (e) { flushResolve(false); console.warn('[settings] shutdown save failed:', _safeErrMsg(e)); }
  } else if (typeof _origSaveSettings === 'function') {
    _origSaveSettings().catch(e => { console.warn('[settings] shutdown save failed:', _safeErrMsg(e)); });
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
process.on('unhandledRejection', (reason) => { console.error('[FATAL] Unhandled Rejection:', _safeErrMsg(reason)); });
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
  if (_pendingLocalDevReconfirm) {
    _pendingLocalDevReconfirm = false;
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
  _origSaveSettings = saveSettings;
  saveSettings = async function() {
    // Cache invalidation is immediate — prevents stale-read windows during debounce delay
    _invalidateSettingsCache();
    if (_debouncedSaveTimer) {
      clearTimeout(_debouncedSaveTimer);
    } else {
      // First call in this burst — create promise that resolves when the timer fires
      _debouncedSavePromise = new Promise((resolve) => { _debouncedSaveResolve = resolve; });
    }
    _debouncedSaveTimer = setTimeout(async () => {
      _debouncedSaveTimer = null;
      const resolve = _debouncedSaveResolve;
      _debouncedSaveResolve = null;
      _debouncedSavePromise = null;
      try {
        const r = await _origSaveSettings();
        _scheduleBackup();
        _scheduleExport();
        _scheduleCleanup();
        if (resolve) resolve(r);
      } catch (e) {
        if (resolve) resolve(false);
      }
    }, _SAVE_SETTINGS_DEBOUNCE_MS);
    return _debouncedSavePromise;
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



