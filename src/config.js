const path = require('path');
const net = require('net');
const dns = require('dns');
const fs = require('fs');
const CAPMODE = require('./services/capture-mode'); // 采集模式决策（纯函数，无循环依赖）
const AUDIT = require('./services/audit'); // P5 拆分：配置审计日志域迁 services/audit.js
const ENDPOINT = require('./services/endpoint'); // P5 拆分：端点校验域迁 services/endpoint.js
const FPRINT = require('./services/fingerprint'); // P5 拆分：证书指纹域迁 services/fingerprint.js

// ── 运行时路径：源码位于 src/ 子目录，项目根 = src/ 的上级；打包后 __dirname 在只读 asar 中，数据目录跳到外层 ──
// 开发：__dirname = .../LifeProgress/src → BASE = .../LifeProgress
// 打包 asar：__dirname = .../resources/app.asar/src → BASE = .../resources（asar 外两层）
const isAsar = __dirname.includes('app.asar');
const BASE = isAsar ? path.resolve(__dirname, '..', '..', '..') : path.resolve(__dirname, '..');
// ── 默认数据根目录（data/ 子目录）：数据与源码分离（目录重构 Z）──
// 所有数据 getter 使用 _dataRoot || DATA_ROOT；用户自定义 dataRoot 时仍走用户路径。
const DATA_ROOT = path.join(BASE, 'data');

// ── 供应商定义 ──
const PROVIDERS = {
  glm:    { name: 'GLM 智谱',         model: 'glm-4.6v-flashx',          endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', url: 'https://open.bigmodel.cn/' },
  qwen:   { name: 'Qwen 阿里百炼',     model: 'qwen-vl-max-latest',       endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', url: 'https://bailian.console.aliyun.com/' },
  custom: { name: '自定义(第三方)',    model: '',                          endpoint: '', url: '' },
};

// 预计算非 custom 供应商的 endpoint 域名白名单（_validateEndpoint 每次调用复用，
// 避免在每次 API 请求 / 重定向校验时重复 Object.entries().filter().map()）
const ALLOWED_DOMAINS = new Set(Object.entries(PROVIDERS).filter(([k]) => k !== 'custom').map(([, p]) => new URL(p.endpoint).hostname));

let _provider = 'glm';
let _apiKeyBuffer = null;  // Buffer for explicit zeroing, avoids API key lingering in V8 heap
// _apiKeyBuffer is the sole API key storage; consumers call getGLM_Api_Key() for a Buffer copy
// and MUST zero it via .fill(0) after the final string conversion. Use hasApiKey for truthy checks.
let _model    = '';  // 用户自定义模型名，空=用供应商默认
let _customEndpoint = '';
let _customModel    = '';
// ── BYO-LLM 供应商列表（P3）──
// 用户新增供应商的元数据（id/name/type/endpoint/model），密钥永不明文落盘：
// 密钥经 main.js safeStorage/PBKDF2 加密后存 settings.llmProviderKeys；
// 运行时活动供应商的密钥驻留 _apiKeyBuffer（唯一明文点，用后清零）。
// _activeProviderId 为「逻辑活动供应商」：'glm' | 'qwen' | <用户供应商 id>。
// 内置 glm/qwen 运行时用固定端点 + 单一 encryptedApiKey；用户供应商映射到
// 'custom' 运行时（setProvider('custom', key) + setCustomConfigRaw(endpoint, model)），
// 使既有 GLM_API/MODEL/getGLM_Api_Key getter 与 glm.js/qa.js/summary.js 全量复用，
// 默认仍是 GLM（不破坏现有）。
let _userProviders = [];    // [{ id, name, type, endpoint, model }] 仅元数据
let _activeProviderId = 'glm';
let _dataRoot       = '';  // 用户自定义数据根目录，空=用 BASE
let _captureMode    = '';  // '' = 使用默认值 'timer'（事件驱动采集模式，默认关）
let _intervalOverride = 0;      // 0 = 使用默认值 20s
let _summIntervalOverride = 0;  // 0 = 使用默认值 10min
let _glmApiAbortOverride = 0;   // 0 = 使用默认值 45s
let _summAbortOverride = 0;     // 0 = 使用默认值 120s
let _maxW = 0;                  // 0 = 使用默认值 1280
let _maxLogs = 0;               // 0 = 使用默认值 40
let _initialDelayOverride = 0;  // 0 = 使用默认值 3000ms
let _backupPollMsOverride = 0;  // 0 = 使用默认值 3600000 (1h)
let _cleanupPollMsOverride = 0; // 0 = 使用默认值 60000 (1min)
let _allowLocalDev = false;     // true = 绕过私网/IP 校验（--allow-local-dev）
let _allowLocalDevConfirmed = false; // 用户确认 SSRF 风险后方可生效
let _allowLocalDevSessionConfirmed = false; // 会话范围标志：每次重启后重置，需重新确认
let _allowLocalDevConfirmTimestamp = 0;      // 上次对话框确认的时间戳（ms）
const _ALLOW_LOCAL_DEV_CONFIRM_TTL_MS = 24 * 60 * 60 * 1000; // 24 小时重新确认窗口
let _compressLevel = 9;         // ZIP 压缩级别 1-9, 9=最高最小
let _activeHourStartOverride = -1; // -1 = 使用默认值 6
let _activeHourEndOverride = -1;   // -1 = 使用默认值 23
let _cleanupRetentionDays = 0;     // 0 = 使用默认值 30
let _cleanupStrategy = '';         // '' = 使用默认值 'delete'
let _cleanupSchedule = '';         // '' = 使用默认值 'manual'
let _cleanupTime = '';             // '' = 使用默认值 '02:00'
let _privacyMaskExport = true;     // 导出时对敏感内容打码（运行时可变）
let _rawRestoreExport = false;     // 导出还原源 JSON 是否写入原始未打码数据（运行时可变；缺省 false=共享打码导出）
let _privacyScanDays = 0;          // 0 = 使用默认值 7（扫描最近 N 天敏感串）
let _themeOverride = '';           // '' = 使用默认值 'dark'（亮/暗主题，仅 'dark'/'light'）
// ── 目录级可选加密（P3，默认关闭）状态 ──
// 仅持久化「开关 + 一次性验证哈希」（PBKDF2 salt + HMAC 绑定派生密钥的 hex），绝不存明文密码/密钥。
// 派生密钥只驻留内存（services/dir-encrypt.js 解锁态）；main.js 经 settings.json 持久化。
let _dirEncEnabled = false;        // 加密开关（默认关闭）
let _dirEncSalt = '';              // PBKDF2 salt（base64）
let _dirEncHash = '';              // 一次性验证哈希（hex，绑密钥，不可反推密码）
// ── 可选离线 OCR（P3，默认关闭）开关 ──
// 运行时开关：仅持久化布尔值，模型/运行时按需下载安装，默认不预装。
let _offlineOcrEnabled = false;    // 离线 OCR 开关（默认关闭）

// ── 安全审计日志：记录所有敏感配置变更 ──
// 双通道：内存环形（CONFIG_AUDIT_LOG，上限 AUDIT_LOG_MAX）为快速路径；
// 每条记录同时追加写入 <dataRoot>/audit-config.jsonl（有界），保证配置变更
// 审计轨迹在重启后仍可追溯，并随备份归档保留（restore 后可恢复取证）。

// ── Private IP normalization for SSRF protection ──
// Normalizes any IP representation to standard dotted-decimal.
// Handles: hex integer (0x7f000001), decimal integer (2130706433),
// dotted-decimal with hex/octal parts (0x7f.0.0.1, 0177.0.0.1),
// IPv6-mapped IPv4 (::ffff:127.0.0.1), IPv4-compatible IPv6 (::127.0.0.1, ::a00:1,
//   0:0:0:0:0:0:HH:LL), bracketed IPv6 ([::1]), and standard IPv4/IPv6 addresses.
// Returns dotted-decimal string if input is a parseable IP, null otherwise.
// Byte-packing helpers (deduplicated): 32-bit integer and two-16-bit-component forms.
function clearApiKey() {
  if (_apiKeyBuffer) { _apiKeyBuffer.fill(0); _apiKeyBuffer = null; }
}
function setCompressLevel(level) {
  const prev = _compressLevel;
  _compressLevel = (level >= 1 && level <= 9) ? Math.round(level) : 9;
  if (_compressLevel !== prev) AUDIT.auditLog('set-compress-level', { level: _compressLevel }, 'ok');
}
function setProvider(provider, apiKey) {
  if (!provider) { console.warn('[config] setProvider: provider 为空'); return false; }
  if (PROVIDERS[provider]) {
    const prev = _provider;
    _provider = provider;
    if (apiKey) {
      clearApiKey();
      _apiKeyBuffer = Buffer.from(apiKey, 'utf-8');
      apiKey = null; // Clear string ref — the original string can't be zeroed in V8 but this removes the reference
    } else if (provider === 'custom' || provider === prev || prev === 'custom') {
      // 自定义端点绝不能继承内置 key；同供应商重置（setProvider('glm','')）主动清 key；
      // 从 custom 切回内置（glm/qwen）时同样必须清 key：缓冲中的 key 属于自定义端点，
      // 不该被内置运行时继承（否则内置 GLM 会把自定义 key 发往固定端点）
      clearApiKey();
    }
    // else: built-in<->built-in with no new key -> keep the shared key (GLM/Qwen share settings.encryptedApiKey)
    // 审计：仅记录供应商切换或 API key 安装，绝不记录 key 本身（与 _redactDetail 思路一致）
    if (provider !== prev || !!_apiKeyBuffer) AUDIT.auditLog('set-provider', { provider }, 'ok');
    return true;
  }
  return false;
}
function setModel(model) {
  if (model === undefined || model === null) { console.warn('[config] setModel: model 为空'); return false; }
  const prev = _model;
  _model = model;
  if (model !== prev) AUDIT.auditLog('set-model', { model }, 'ok');
  return true;
}
// Shared DNS-lookup wrapper: single Promise + settled guard + clearTimeout.
// `lookup` receives node's dns.lookup callback shape (err, result); on timeout the
// promise resolves with `fallback` so each caller keeps its own null-vs-[] contract.
async function setCustomConfig(endpoint, model, skipProviderCheck, skipSSRF) {
  if (!(await ENDPOINT.validateEndpoint(endpoint, skipProviderCheck, skipSSRF))) {
    _customEndpoint = '';
    _customModel    = '';
    AUDIT.auditLog('set-custom-config', { endpoint, model, skipProviderCheck, skipSSRF }, 'rejected');
    return false;
  }
  const changed = (endpoint || '') !== _customEndpoint || (model || '') !== _customModel;
  _customEndpoint = endpoint || '';
  _customModel    = model || '';
  // 仅在值真正变化时写审计：importConfig 恢复（导出快照恒含 customEndpoint/customModel 字段，
  // 含空值）每次都会走这里；值未变的重复导入不应再产生 set-custom-config 新行，否则同一快照
  // 反复导入会持续增长审计文件，破坏「真幂等」不变量。
  if (changed) AUDIT.auditLog('set-custom-config', { endpoint, model, skipProviderCheck, skipSSRF }, 'accepted');
  return true;
}

// ── BYO-LLM 供应商列表（P3）：元数据注册表 + 逻辑活动供应商 ──
// 归一化并整体替换用户供应商列表（容错铁律：非法条目跳过，绝不 throw）。
// type 仅接受 'openai'（云端 OpenAI 兼容）/'ollama'（本地）；glm/qwen 为内置不可增删。
function setUserProviders(list) {
  if (!Array.isArray(list)) return false;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || typeof p !== 'object') continue;
    const id = typeof p.id === 'string' ? p.id.trim().slice(0, 40) : '';
    const name = typeof p.name === 'string' ? p.name.trim().slice(0, 60) : '';
    const type = (typeof p.type === 'string' ? p.type.trim() : '').toLowerCase();
    const endpoint = typeof p.endpoint === 'string' ? p.endpoint.trim().slice(0, 500) : '';
    const model = typeof p.model === 'string' ? p.model.trim().slice(0, 200) : '';
    if (!id || !name || !type || !endpoint) continue;
    if (type !== 'openai' && type !== 'ollama') continue;
    out.push({ id, name, type, endpoint, model });
  }
  // 仅在值真正变化时写审计：importConfig 恢复（快照恒含 userProviders 字段）每次都会走这里；
  // 值未变的重复导入不应再产生 set-user-providers 新行，否则同一快照反复导入会持续增长审计文件，
  // 与 setExclusionList/setCustomConfig 的「真幂等」change-guarded 审计模式保持一致。
  const changed = JSON.stringify(out) !== JSON.stringify(_userProviders);
  _userProviders = out;
  if (changed) AUDIT.auditLog('set-user-providers', { count: out.length, ids: out.map(p => p.id) }, 'ok');
  return true;
}
function getUserProviders() { return _userProviders.map(p => Object.assign({}, p)); }
// 设置逻辑活动供应商 id（'glm'/'qwen'/用户供应商 id；非法 → 回退 'glm'）
function setActiveProviderId(id) {
  const v = typeof id === 'string' && id ? id : 'glm';
  // 校验活动供应商 id 属于内置（glm/qwen）或当前用户注册表；非法/已删除的悬挂 id 立即回退 'glm'，
  // 避免 getActiveProviderId() 读取时静默回退造成「快照/审计显示已应用、运行时实为 glm」的不一致。
  if (v !== 'glm' && v !== 'qwen' && !_userProviders.some(function(p) { return p && p.id === v; })) {
    _activeProviderId = 'glm';
    return _activeProviderId;
  }
  _activeProviderId = v;
  return _activeProviderId;
}
function getActiveProviderId() {
  if (_activeProviderId === 'glm' || _activeProviderId === 'qwen') return _activeProviderId;
  const exists = _userProviders.some(p => p && p.id === _activeProviderId);
  return exists ? _activeProviderId : 'glm';
}
// BYO 供应商激活时设置自定义端点/模型（不重跑 SSRF：保存期已通过 validateEndpoint，
// 激活仅按 persisted-reload 语义重放，与 loadSettings 的 setCustomConfig(skip) 一致）。
// 复用 _customEndpoint/_customModel 运行时字段（GLM_API/MODEL getter 已读取）。
function setCustomConfigRaw(endpoint, model) {
  _customEndpoint = typeof endpoint === 'string' ? endpoint : '';
  _customModel    = typeof model === 'string' ? model : '';
  return true;
}
// Cached path getters — recompute only when _dataRoot changes
let _cachedRoot = null, _cachedSummDir = null, _cachedDiaryDir = null, _cachedLogDetailDir = null;
function _invalidatePathCache() { _cachedRoot = _cachedSummDir = _cachedDiaryDir = _cachedLogDetailDir = null; }
function setDataRoot(p) {
  const next = p || '';
  if (next !== _dataRoot) {
    _dataRoot = next;
    _invalidatePathCache();
    // live 审计文件路径随 dataRoot 变化：重置 live 跟踪状态（_auditPersistFile/_ringPersisted/
    // _auditPersistLineCount 只与 _auditFilePath() 绑定），下一条 _auditLog 以 pathChanged=true
    // 将整环写入新文件，保持 [0,_ringPersisted) 均落盘于当前 live 文件的不变量。
    AUDIT.resetForDataRootChange(); // dataRoot 切换：live 审计文件路径变化，审计状态由 services/audit 重置
    AUDIT.auditLog('set-data-root', { dir: _dataRoot }, 'ok');
  }
}
function setIntervalOverride(ms) {
  const prev = _intervalOverride;
  _intervalOverride = ms > 0 ? ms : 0;
  if (_intervalOverride !== prev) AUDIT.auditLog('set-timing', { interval: _intervalOverride }, 'ok');
}
function setSummIntervalOverride(ms) {
  const prev = _summIntervalOverride;
  _summIntervalOverride = ms > 0 ? ms : 0;
  if (_summIntervalOverride !== prev) AUDIT.auditLog('set-timing', { summInterval: _summIntervalOverride }, 'ok');
}
function setGlmApiAbortOverride(ms) {
  const prev = _glmApiAbortOverride;
  _glmApiAbortOverride = ms > 0 ? ms : 0;
  if (_glmApiAbortOverride !== prev) AUDIT.auditLog('set-timing', { glmApiAbort: _glmApiAbortOverride }, 'ok');
}
function setSummAbortOverride(ms) {
  const prev = _summAbortOverride;
  _summAbortOverride = ms > 0 ? ms : 0;
  if (_summAbortOverride !== prev) AUDIT.auditLog('set-timing', { summAbort: _summAbortOverride }, 'ok');
}
function setMaxW(w) {
  const prev = _maxW;
  _maxW = w > 0 ? w : 0;
  if (_maxW !== prev) AUDIT.auditLog('set-timing', { maxW: _maxW }, 'ok');
}
function setMaxLogs(n) {
  const prev = _maxLogs;
  _maxLogs = n > 0 ? Math.floor(n) : 0;
  if (_maxLogs !== prev) AUDIT.auditLog('set-timing', { maxLogs: _maxLogs }, 'ok');
}
function setCaptureMode(mode) {
  const prev = _captureMode;
  // 归一化交给 services/capture-mode.js（非法/缺失 → 'timer' 默认），此处只存真值
  _captureMode = CAPMODE.normalizeMode(mode);
  if (_captureMode !== prev) AUDIT.auditLog('set-timing', { captureMode: _captureMode }, 'ok');
}
/** 检查 local-dev 确认在当前会话中是否仍然有效（会话范围 + 24h TTL） */
function _isLocalDevConfirmationValid() {
  if (!_allowLocalDevSessionConfirmed) return false;
  if (_allowLocalDevConfirmTimestamp <= 0) return false;
  return (Date.now() - _allowLocalDevConfirmTimestamp) < _ALLOW_LOCAL_DEV_CONFIRM_TTL_MS;
}

function setAllowLocalDev(v, confirmed) {
  const prev = _allowLocalDev;
  const prevConfirmed = _allowLocalDevConfirmed;
  _allowLocalDev = !!v;
  if (confirmed !== undefined) _allowLocalDevConfirmed = !!confirmed;
  if (prev !== _allowLocalDev || prevConfirmed !== _allowLocalDevConfirmed) {
    AUDIT.auditLog('set-allow-local-dev', { from: prev, to: _allowLocalDev, confirmed: _allowLocalDevConfirmed }, 'ok');
  }
}
/** 要求用户在渲染进程确认 SSRF 风险后，显式调用此函数以允许 allowLocalDev 生效。 */
function setAllowLocalDevConfirmed(v) {
  _allowLocalDevConfirmed = !!v;
  AUDIT.auditLog('set-allow-local-dev-confirm', { value: _allowLocalDevConfirmed }, 'ok');
}
/** 设置会话范围的 local-dev 确认标志。每次应用重启后重置。 */
function setAllowLocalDevSessionConfirmed(v) {
  _allowLocalDevSessionConfirmed = !!v;
  if (v) {
    _allowLocalDevConfirmTimestamp = Date.now();
  } else {
    _allowLocalDevConfirmTimestamp = 0;
  }
  AUDIT.auditLog('set-allow-local-dev-session', { value: _allowLocalDevSessionConfirmed, ts: _allowLocalDevConfirmTimestamp }, 'ok');
}
function setInitialDelayOverride(ms) {
  const prev = _initialDelayOverride;
  _initialDelayOverride = ms > 0 ? ms : 0;
  if (_initialDelayOverride !== prev) AUDIT.auditLog('set-timing', { initialDelay: _initialDelayOverride }, 'ok');
}
function setBackupPollMsOverride(ms) {
  const prev = _backupPollMsOverride;
  _backupPollMsOverride = ms > 0 ? ms : 0;
  if (_backupPollMsOverride !== prev) AUDIT.auditLog('set-timing', { backupPollMs: _backupPollMsOverride }, 'ok');
}
function setCleanupPollMsOverride(ms) {
  const prev = _cleanupPollMsOverride;
  _cleanupPollMsOverride = ms > 0 ? ms : 0;
  if (_cleanupPollMsOverride !== prev) AUDIT.auditLog('set-timing', { cleanupPollMs: _cleanupPollMsOverride }, 'ok');
}
function setActiveHourStart(v) {
  const prev = _activeHourStartOverride;
  _activeHourStartOverride = (v >= 0 && v <= 23) ? v : -1;
  if (_activeHourStartOverride !== prev) AUDIT.auditLog('set-timing', { activeHourStart: _activeHourStartOverride }, 'ok');
}
function setActiveHourEnd(v) {
  const prev = _activeHourEndOverride;
  _activeHourEndOverride = (v >= 0 && v <= 23) ? v : -1;
  if (_activeHourEndOverride !== prev) AUDIT.auditLog('set-timing', { activeHourEnd: _activeHourEndOverride }, 'ok');
}
function setCleanupRetentionDays(days) {
  const prev = _cleanupRetentionDays;
  _cleanupRetentionDays = days > 0 ? days : 0;
  if (_cleanupRetentionDays !== prev) AUDIT.auditLog('set-timing', { cleanupRetentionDays: _cleanupRetentionDays }, 'ok');
}
function setCleanupStrategy(s) {
  const prev = _cleanupStrategy;
  _cleanupStrategy = s || '';
  if (_cleanupStrategy !== prev) AUDIT.auditLog('set-timing', { cleanupStrategy: _cleanupStrategy }, 'ok');
}
function setCleanupSchedule(s) {
  const prev = _cleanupSchedule;
  _cleanupSchedule = s || '';
  if (_cleanupSchedule !== prev) AUDIT.auditLog('set-timing', { cleanupSchedule: _cleanupSchedule }, 'ok');
}
function setCleanupTime(t) {
  const prev = _cleanupTime;
  _cleanupTime = t || '';
  if (_cleanupTime !== prev) AUDIT.auditLog('set-timing', { cleanupTime: _cleanupTime }, 'ok');
}
/**
 * 设置导出隐私打码开关（运行时可变）。校验 boolean：合法则落内存，并沿用既有
 * 配置变更审计持久化（_auditLog → audit-config.jsonl）记录；非法或审计写盘失败
 * 仅 console.error，绝不 throw（不阻断调用方）。
 */
function setPrivacyMaskExport(v) {
  if (typeof v !== 'boolean') {
    console.error('[config] setPrivacyMaskExport: 需要 boolean，收到 ' + typeof v + '（忽略）');
    return false;
  }
  try {
    const prev = _privacyMaskExport;
    _privacyMaskExport = v;
    if (prev !== v) AUDIT.auditLog('set-privacy-mask-export', { from: prev, to: v }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setPrivacyMaskExport:', e.message);
    return false;
  }
}
/** 设置导出还原源无损开关（运行时可变）。校验 boolean：合法则落内存，并沿用既有
 *  配置变更审计持久化（_auditLog → audit-config.jsonl）记录；非法或审计写盘失败
 *  仅 console.error，绝不 throw（不阻断调用方）。供 services/export/ 的
 *  _restoreRaw() 读取 C.rawRestoreExport，作为 opts.rawForRestore 之外的配置级开关。 */
function setRawRestoreExport(v) {
  if (typeof v !== 'boolean') {
    console.error('[config] setRawRestoreExport: 需要 boolean，收到 ' + typeof v + '（忽略）');
    return false;
  }
  try {
    const prev = _rawRestoreExport;
    _rawRestoreExport = v;
    if (prev !== v) AUDIT.auditLog('set-raw-restore-export', { from: prev, to: v }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setRawRestoreExport:', e.message);
    return false;
  }
}
/** 设置隐私敏感串扫描天数（运行时可变）。需 >=1 的整数；非法仅 console.error 不 throw。 */
function setPrivacyScanDays(n) {
  const num = typeof n === 'number' ? n : NaN;
  if (!isFinite(num) || num < 1) {
    console.error('[config] setPrivacyScanDays: 需要 >=1 的整数，收到 ' + String(n) + '（忽略）');
    return false;
  }
  const val = Math.floor(num);
  try {
    const prev = _privacyScanDays;
    _privacyScanDays = val;
    if (prev !== val) AUDIT.auditLog('set-privacy-scan-days', { from: prev, to: val }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setPrivacyScanDays:', e.message);
    return false;
  }
}

/** 设置离线 OCR 开关（运行时可变，默认关闭）。需 boolean；非法仅 console.error 不 throw。 */
function setOfflineOcrEnabled(v) {
  if (typeof v !== 'boolean') {
    console.error('[config] setOfflineOcrEnabled: 需要 boolean，收到 ' + typeof v + '（忽略）');
    return false;
  }
  try {
    const prev = _offlineOcrEnabled;
    _offlineOcrEnabled = v;
    if (prev !== v) AUDIT.auditLog('set-offline-ocr-enabled', { from: prev, to: v }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setOfflineOcrEnabled:', e.message);
    return false;
  }
}

// ── 日志详情页：自动整理每日 10 分钟小结开关（运行时可变，默认开启）──
// 持久化由 main.js 经 settings.json 完成（settings.autoOrganizeLog），
// IPC 命令 'set-auto-organize-log' 可切换；默认 true 与旧版「常开常量」行为一致，
// 且现在可真正关闭并跨重启保持（不再硬编码恒 true）。
let _autoOrganizeLog = true; // 自动整理开关（默认开启）
function setAutoOrganizeLog(v) {
  if (typeof v !== 'boolean') {
    console.error('[config] setAutoOrganizeLog: 需要 boolean，收到 ' + typeof v + '（忽略）');
    return false;
  }
  try {
    const prev = _autoOrganizeLog;
    _autoOrganizeLog = v;
    if (prev !== v) AUDIT.auditLog('set-auto-organize-log', { from: prev, to: v }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setAutoOrganizeLog:', e.message);
    return false;
  }
}

// ── 隐私排除列表（P2）：进程名 / 窗口关键词 / PII 正则集合 ──
// 借鉴 screenpipe 的排除列表 + PII 过滤思路（先本地后云端）：
//   - 进程名 / 窗口关键词 命中 → 整条记录从 GLM 请求 / 导出中剔除（不发送、不落盘）；
//   - PII 正则集合 命中 → 文本内原地打码为 ***（默认含手机号 / 银行卡号 / 邮箱，可追加）。
// 默认 PII 正则与 services/customize.js maskSensitive 三件套同源（保证未配置时行为不变）。
// 所有读取必须默认值回退、绝不 throw（容错铁律）。
var DEFAULT_PII_PATTERNS = [
  '\\d{17}[\\dXx]',                                    // 身份证号（18 位，末位数字或 X；需先于 16 位卡号）
  '(?:\\d[ -]?){16}',                                 // 银行卡号（每 4 位可含空格/横杠）
  '\\d{15}',                                          // 身份证号（15 位；置于 16 位卡号之后避免拆碎长数字串）
  '1[3-9]\\d{9}',                                      // 手机号（11 位，1 开头）
  '1[3-9]\\d[\\s-]?\\d{4}[\\s-]?\\d{4}',              // 手机号（允许 3-4-4 分隔写法）
  '0\\d{2,3}[\\s-]?\\d{7,8}',                         // 座机（区号 3-4 位 + 7-8 位，可含 -/空格）
  '[a-zA-Z0-9._%+\\-]+@[a-zA-Z0-9.\\-]+\\.[a-zA-Z]{2,}' // 邮箱
];
var _exclusionList = {
  processNames: [],        // 进程名（如 '支付宝' / 'banking.exe'）：命中 → 整条排除
  windowKeywords: [],      // 窗口关键词（如 '银行' / '支付'）：命中 → 整条排除
  piiRegex: DEFAULT_PII_PATTERNS.slice(0)             // PII 正则（默认三件套，可追加）
};
var _exclusionVersion = 0; // 配置变更版本号：services/privacy.js 以此缓存已编译正则
function _normStringList(arr, cap) {
  // 归一化字符串数组：非法项剔除、trim、去空、去重、限长；返回新数组（绝不 throw）。
  var out = [], seen = {};
  if (!Array.isArray(arr)) return out;
  for (var i = 0; i < arr.length && out.length < (cap || 200); i++) {
    if (typeof arr[i] !== 'string') continue;
    var s = arr[i].trim();
    if (!s || seen[s]) continue;
    seen[s] = true; out.push(s);
  }
  return out;
}
function getExclusionList() {
  return {
    processNames: _exclusionList.processNames.slice(0),
    windowKeywords: _exclusionList.windowKeywords.slice(0),
    piiRegex: _exclusionList.piiRegex.slice(0)
  };
}
function getExclusionVersion() { return _exclusionVersion; }
/** 设置排除列表（进程名/窗口关键词/PII 正则）。非法输入忽略；piiRegex 清空 → 回退默认三件套。 */
function setExclusionList(list) {
  try {
    var next = {
      processNames: _normStringList(list && list.processNames, 200),
      windowKeywords: _normStringList(list && list.windowKeywords, 200),
      piiRegex: _normStringList(list && list.piiRegex, 200)
    };
    // piiRegex 为空（用户清空）→ 回退默认三件套：绝不因误清空而禁用隐私打码
    if (next.piiRegex.length === 0) next.piiRegex = DEFAULT_PII_PATTERNS.slice(0);
    var changed = JSON.stringify(next) !== JSON.stringify(_exclusionList);
    if (changed) {
      _exclusionList = next;
      _exclusionVersion++;
      AUDIT.auditLog('set-exclusion-list', {
        processNames: next.processNames.length,
        windowKeywords: next.windowKeywords.length,
        piiRegex: next.piiRegex.length
      }, 'ok');
    }
    return true;
  } catch (e) {
    console.error('[config] setExclusionList:', e.message);
    return false;
  }
}

// ── Theme (亮/暗双主题) ──
// 标量运行时开关：仅接受 'dark' / 'light'，其余一律回退默认 'dark'（容错铁律，绝不 throw）。
// 持久化由 main.js 通过现有 settings.json 机制完成（settings.theme），
// 渲染层负责切换 html[data-theme]（dark 为默认，light 为覆盖层，详见 renderer.css）。
function setTheme(v) {
  try {
    const t = (typeof v === 'string' && v.toLowerCase() === 'light') ? 'light' : 'dark';
    const prev = _themeOverride === 'light' ? 'light' : 'dark';
    if (_themeOverride !== t) {
      _themeOverride = t;
      AUDIT.auditLog('set-theme', { from: prev, to: t }, 'ok');
    }
    return true;
  } catch (e) {
    console.error('[config] setTheme:', e.message);
    return false;
  }
}

// ── 目录级可选加密（P3）状态设置：enable/disable 成功后由 services/dir-encrypt.js 调用 ──
// 只接受 boolean + 字符串；非法输入忽略并返回 false（容错铁律，绝不 throw）。
// salt/hash 均为派生验证材料（非明文密码），落内存供持久化与校验；对 hash 变更做审计记录。
function setDirEncState(enabled, salt, hash) {
  try {
    const en = enabled === true;
    const s = (typeof salt === 'string' && salt) ? salt : '';
    const h = (typeof hash === 'string' && hash) ? hash : '';
    const prev = JSON.stringify([_dirEncEnabled, _dirEncSalt, _dirEncHash]);
    _dirEncEnabled = en;
    _dirEncSalt = s;
    _dirEncHash = h;
    const next = JSON.stringify([_dirEncEnabled, _dirEncSalt, _dirEncHash]);
    if (prev !== next) AUDIT.auditLog('set-dir-enc', { enabled: _dirEncEnabled, saltLen: _dirEncSalt.length, hashLen: _dirEncHash.length }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setDirEncState:', e.message);
    return false;
  }
}

// ── Certificate fingerprint dynamic trust management ──
// Default fingerprints are the initial trusted set; they can be dynamically
// updated at runtime via IPC notification when a certificate change is detected.
// ── Config snapshot export/import for backup/restore pipeline ──
// exportConfig() returns a plain, serializable snapshot of every config.js-held
// durable user-settable value (provider, model, custom endpoint/model, dataRoot,
// activeHours, cleanupPolicy, timing, compressLevel, allowLocalDev(+confirmed),
// trustedFingerprints, audit trail). importConfig(snapshot) validates the snapshot
// and applies it via the existing setters, so a backup/restore reproduces those
// values atomically instead of re-deriving state piecemeal in main.js (which risks
// partial restores — e.g. provider set but custom model/endpoint dropped, or
// cleanup policy lost).
// NOTE: main.js-held settings (backup schedule/time/retention/exclude-patterns/poll,
// cloud-backup enable/endpoint, appearance/visual, export filename prefix/schedule/
// history) are NOT part of this snapshot — they round-trip through the sanitized
// settings.json written alongside config-snapshot.json and re-applied in full by
// main.js's restore-from-backup flow (whole sanitized settings, minus the gated
// path/SSRF keys and sensitive key material).

// ── 审计快照惰性缓存：exportConfig 只读缓存，不在导出时刷盘/重读审计文件 ──
// exportConfig 的 auditFile 字段需要「已落盘历史 + 未落盘环形尾部」的完整视图。旧实现每次
// 导出都调用 persistConfigAudit() 刷盘并全文件重读，导出高频时重复磁盘 I/O 且带隐式状态
// 修改（_ringPersisted/_auditPersistFile/_auditPersistLineCount）。改为惰性缓存：仅当审计
// 内容真实变化（_persistAuditEntry/persistConfigAudit/importConfig 落盘、setDataRoot 切换）
// 时置脏重建；exportConfig 只读缓存并就地合并未落盘的环形尾部（[_ringPersisted, len)），
// 快照完整且零副作用。持久化职责保留在真实配置变更路径（_auditLog→_persistAuditEntry）。

function exportConfig() {
  return {
    provider: _provider,
    model: _model,
    customEndpoint: _customEndpoint,
    customModel: _customModel,
    llmProviders: getUserProviders(),
    llmActiveProviderId: getActiveProviderId(),
    dataRoot: _dataRoot,
    activeHours: {
      start: _activeHourStartOverride,
      end: _activeHourEndOverride,
    },
    cleanupPolicy: {
      retentionDays: _cleanupRetentionDays,
      strategy: _cleanupStrategy,
      schedule: _cleanupSchedule,
      time: _cleanupTime,
    },
    trustedFingerprints: FPRINT.getTrustedFingerprints(),
    trustedFingerprintTs: FPRINT.getDynamicTrustTimestamps(),
    timing: {
      interval: _intervalOverride,
      summInterval: _summIntervalOverride,
      glmApiAbort: _glmApiAbortOverride,
      summAbort: _summAbortOverride,
      initialDelay: _initialDelayOverride,
      maxW: _maxW,
      maxLogs: _maxLogs,
      backupPollMs: _backupPollMsOverride,
      cleanupPollMs: _cleanupPollMsOverride,
    },
    compressLevel: _compressLevel,
    privacyMaskExport: _privacyMaskExport,
    // 导出还原源无损开关（rawForRestore 的配置级等价）：随配置快照往返，备份恢复可还原
    rawRestoreExport: _rawRestoreExport,
    // 默认态（_privacyScanDays=0 → getter 兜底 7）往返损坏修复：导出有效值而非原始 0，
    // 否则 importConfig 收到 0 会触发 setPrivacyScanDays 的 <1 拒绝分支（刷错误日志 + 假成功审计）。
    privacyScanDays: _privacyScanDays > 0 ? _privacyScanDays : 7,
    // P2 隐私排除列表（进程名/窗口关键词/PII 正则）：随配置快照往返，备份恢复可还原
    exclusionList: getExclusionList(),
    // 亮/暗主题：导出有效值（'' 默认 → 'dark'），保证恢复后主题不回退
    theme: _themeOverride === 'light' ? 'light' : 'dark',
    // 可选离线 OCR（P3）开关：随配置快照往返，备份恢复可还原
    offlineOcrEnabled: _offlineOcrEnabled,
    // 日志详情页自动整理开关：随配置快照往返，备份恢复可还原
    autoOrganizeLog: _autoOrganizeLog,
    // 采集模式（事件驱动，默认 'timer'）：导出原始覆盖值（'' = 默认），保证快照完整还原采集模式
    captureMode: _captureMode,
    // 目录级可选加密（P3）状态：开关 + PBKDF2 salt + 一次性验证哈希随快照往返，
    // 备份恢复后运行时加密状态不丢失（否则 settings 为 true 而运行时为 false，
    // 读回加密日记/日志详情文件返回原始密文 → JSON.parse 失败 → 数据看似丢失）
    dirEnc: {
      enabled: _dirEncEnabled,
      salt: _dirEncSalt,
      hash: _dirEncHash,
    },
    // Secure-by-default marker: the API key is deliberately NEVER embedded in a config
    // snapshot (it stays in safeStorage / encrypted settings.json). Consumers of this
    // snapshot (main.js restore-from-backup flow + the restore UI) must treat a false
    // here as "API key not included in backup — re-enter it after restore" and surface
    // that gap to the user instead of silently leaving the app with no working key.
    apiKeyIncluded: false,
    allowLocalDev: _allowLocalDev,
    allowLocalDevConfirmed: _allowLocalDevConfirmed,
    audit: AUDIT.getConfigAuditLog(),
    // auditFile 仅读「持久化尾部 + 未落盘环形尾部」的惰性缓存（_getAuditTailSnapshot）：
    // 不在此刷盘（不再调用 persistConfigAudit()）、不重读磁盘，导出为只读快照、零副作用。
    // 真实配置变更路径（_auditLog→_persistAuditEntry）已即时持久化环形；main.js 备份流程
    // 在 exportConfig 之后调用 C.persistConfigAudit() 把环形 flush 到 live 文件并随备份拷贝，
    // 缓存合并视图已含未落盘环形尾部，快照不会落后于环形、恢复可还原完整审计历史。
    auditFile: (function() { try { return AUDIT.getAuditTailSnapshot(); } catch (e) { return []; } })(),
  };
}

/**
 * Apply a snapshot produced by exportConfig() via the existing setters.
 * Returns true on success. Every field is validated by its setter before being
 * applied; a malformed/absent snapshot field is skipped (never throws).
 * custom endpoint/model round-trip uses persisted-reload semantics
 * (skipProviderCheck + skipSSRF) so a previously validated endpoint is not
 * dropped on restore — matching the startup settings-reload path in main.js.
 */
async function importConfig(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    console.warn('[config] importConfig: snapshot 为空');
    return false;
  }
  const applied = [];
  const note = (k, v) => applied.push([k, !!v]);
  // 捕获导入前环形快照：判定本次导入是否真正产生新审计条目（setter 值变更即时 push 的 set-*
  // 条目、audit-restore 新 push 的恢复条目）。set-* 条目会被 setter 即时落盘到文件，toAppend
  // 的文件去重捕捉不到，只能靠环形内容前后对比识别「真变更」。
  const ringBeforeImport = AUDIT.getConfigAuditLog();

  // 原子性修复（restore-atomicity）：必须在应用任何字段之前先校验 snapshot.dataRoot。
  // 否则若 provider/model/customEndpoint 已改写后发现 dataRoot 无效而 return false，
  // 运行中的应用会停留在半恢复撕裂态（部分字段已改、部分未改），且失败路径不会走到
  // 末尾的 AUDIT.auditLog('import-config')，既无回滚也无审计踪迹。
  // 前置校验保证：dataRoot 无效 → 零变更直接返回 false；dataRoot 有效 → 再按序应用全部字段。
  if (typeof snapshot.dataRoot === 'string') {
    const candidate = snapshot.dataRoot;
    let rootOk = true;
    if (candidate) {
      // 校验恢复的 dataRoot：必须是绝对路径且已存在（或可创建）。
      // 否则（换机 / 盘符变更）恢复后 ROOT/SUMM_DIR/DIARY_DIR 会静默指向不存在路径，
      // 所有 viewer/export/backup 读到空目录且无任何用户可见报错。
      rootOk = false;
      try {
        if (path.isAbsolute(candidate)) {
          // 已存在时必须是目录：若 candidate 是普通文件，existsSync 为 true 会跳过 mkdirSync
          // 而 rootOk 误置 true，导致 ROOT/SUMM_DIR/DIARY_DIR 静默指向 file/screenshots 等无效路径。
          if (fs.existsSync(candidate)) {
            rootOk = fs.statSync(candidate).isDirectory();
          } else {
            fs.mkdirSync(candidate, { recursive: true });
            rootOk = true;
          }
        }
      } catch (e) { rootOk = false; }
    }
    if (rootOk) {
      setDataRoot(candidate);
      note('dataRoot', true);
    } else {
      console.warn('[config] importConfig: 快照 dataRoot 无效（非绝对路径或不可创建）:', candidate, '，保留当前 dataRoot');
      note('dataRoot', false);
      return false;
    }
  }

  if (typeof snapshot.provider === 'string' && snapshot.provider) {
    // API key is never stored in snapshots (secure by default) — keep any currently
    // loaded key so applying a snapshot never wipes a live API key on restore.
    // Security (key-routing): only carry the live key when the snapshot targets the
    // SAME runtime provider the key is bound to. If the snapshot switches endpoint
    // class (built-in glm/qwen <-> BYO 'custom'), the in-memory key belongs to the
    // OLD endpoint and must NOT be re-routed to the snapshot's provider — a BYO key
    // must never be sent to open.bigmodel.cn/dashscope, nor a built-in key to a
    // custom endpoint. On mismatch, switch with an empty key (setProvider clears the
    // buffer at the custom boundary) and surface a 'key-not-restored' note so the
    // restore UI can prompt the user to re-enter the key for the new provider.
    const hadKey = module.exports.hasApiKey;
    let keyStr = '';
    if (snapshot.provider === _provider && hadKey) {
      const curKey = module.exports.getGLM_Api_Key();
      if (curKey) {
        keyStr = curKey.toString('utf-8');
        curKey.fill(0);
      }
    }
    note('provider', setProvider(snapshot.provider, keyStr));
    keyStr = ''; // Clear string ref to minimize V8 heap lifetime (immutable string cannot be zeroed; mirrors setProvider's apiKey=null)
    // A live key that belonged to a different endpoint class was deliberately dropped
    // by the provider switch above; flag it so the UI prompts for re-entry.
    if (hadKey && !module.exports.hasApiKey) note('key-not-restored', true);
  }
  if (typeof snapshot.model === 'string') {
    note('model', setModel(snapshot.model));
  }
  if ('customEndpoint' in snapshot || 'customModel' in snapshot) {
    note('custom', await setCustomConfig(snapshot.customEndpoint || '', snapshot.customModel || '', true, true));
  }
  // BYO-LLM 供应商列表（P3）：元数据随快照往返（密钥永不在快照内，restore 后需重输）；
  // 非法条目由 setUserProviders 归一化跳过，缺失/非法字段不 throw。
  if (Array.isArray(snapshot.llmProviders)) {
    note('llmProviders', setUserProviders(snapshot.llmProviders));
  }
  if (typeof snapshot.llmActiveProviderId === 'string') {
    setActiveProviderId(snapshot.llmActiveProviderId);
    // 快照活动 id 已被 setUserProviders 归一化剔除或已删除时 setActiveProviderId 回退 'glm'：
    // 仅当回读一致才记为已应用，避免审计「恢复成功」但运行时实际是 glm 的不一致。
    note('llmActiveProviderId', getActiveProviderId() === snapshot.llmActiveProviderId);
  }
  if (snapshot.activeHours && typeof snapshot.activeHours === 'object') {
    if (typeof snapshot.activeHours.start === 'number') setActiveHourStart(snapshot.activeHours.start);
    if (typeof snapshot.activeHours.end === 'number') setActiveHourEnd(snapshot.activeHours.end);
    note('activeHours', true);
  }
  if (snapshot.cleanupPolicy && typeof snapshot.cleanupPolicy === 'object') {
    const p = snapshot.cleanupPolicy;
    if (typeof p.retentionDays === 'number') setCleanupRetentionDays(p.retentionDays);
    if (typeof p.strategy === 'string') setCleanupStrategy(p.strategy);
    if (typeof p.schedule === 'string') setCleanupSchedule(p.schedule);
    if (typeof p.time === 'string') setCleanupTime(p.time);
    note('cleanupPolicy', true);
  }
  if (snapshot.timing && typeof snapshot.timing === 'object') {
    const t = snapshot.timing;
    if (typeof t.interval === 'number') setIntervalOverride(t.interval);
    if (typeof t.summInterval === 'number') setSummIntervalOverride(t.summInterval);
    if (typeof t.glmApiAbort === 'number') setGlmApiAbortOverride(t.glmApiAbort);
    if (typeof t.summAbort === 'number') setSummAbortOverride(t.summAbort);
    if (typeof t.initialDelay === 'number') setInitialDelayOverride(t.initialDelay);
    if (typeof t.maxW === 'number') setMaxW(t.maxW);
    if (typeof t.maxLogs === 'number') setMaxLogs(t.maxLogs);
    if (typeof t.backupPollMs === 'number') setBackupPollMsOverride(t.backupPollMs);
    if (typeof t.cleanupPollMs === 'number') setCleanupPollMsOverride(t.cleanupPollMs);
    note('timing', true);
  }
  // 采集模式（事件驱动，默认 'timer'）：仅当快照携带非空覆盖值（'' = 默认态）时应用，
  // 空值跳过避免 setCaptureMode 把默认态翻转成显式 'timer'（假变更审计 + 状态污染）；
  // 非空值由 setCaptureMode 内部归一化（非法 → 'timer'），与其他 timing 覆盖项一致。
  if (typeof snapshot.captureMode === 'string' && snapshot.captureMode) {
    setCaptureMode(snapshot.captureMode);
    note('captureMode', true);
  }
  if (typeof snapshot.compressLevel === 'number') {
    setCompressLevel(snapshot.compressLevel);
    note('compressLevel', true);
  }
  if (typeof snapshot.allowLocalDev === 'boolean') {
    setAllowLocalDev(snapshot.allowLocalDev, typeof snapshot.allowLocalDevConfirmed === 'boolean' ? snapshot.allowLocalDevConfirmed : undefined);
    note('allowLocalDev', true);
  }
  if (typeof snapshot.privacyMaskExport === 'boolean') {
    setPrivacyMaskExport(snapshot.privacyMaskExport);
    note('privacyMaskExport', true);
  }
  if (typeof snapshot.rawRestoreExport === 'boolean') {
    setRawRestoreExport(snapshot.rawRestoreExport);
    note('rawRestoreExport', true);
  }
  // P2 隐私排除列表：快照缺失/非法字段由 setExclusionList 归一化回退，绝不 throw
  if (snapshot.exclusionList && typeof snapshot.exclusionList === 'object') {
    note('exclusionList', setExclusionList(snapshot.exclusionList));
  }
  if (typeof snapshot.privacyScanDays === 'number') {
    // 仅当快照值合法（>=1）且非「导出默认值」时才调用 setter（其拒绝 <1 会刷错误日志）：
    // exportConfig 对默认态（_privacyScanDays=0）导出 7（getter 兜底值），无实际覆盖值的
    // no-op 恢复若再调 setPrivacyScanDays(7) 会把运行时状态从「默认(0)」翻转为「显式 7」，
    // 并产生一条假的 {from:0,to:7} 审计条目（破坏真幂等、审计轨迹虚增）。
    // 默认值 7 → 跳过 setter、记录未应用；非法值（0 或 <1）同样跳过，不再产生假成功审计。
    note('privacyScanDays', (snapshot.privacyScanDays >= 1 && snapshot.privacyScanDays !== 7) ? setPrivacyScanDays(snapshot.privacyScanDays) : false);
  }
  // 亮/暗主题：缺失/非法值由 setTheme 内部回退 'dark'（容错铁律，绝不 throw）
  if (typeof snapshot.theme === 'string') {
    note('theme', setTheme(snapshot.theme));
  }
  // 可选离线 OCR（P3）开关：仅接受 boolean，缺失/非法跳过（容错铁律）
  if (typeof snapshot.offlineOcrEnabled === 'boolean') {
    note('offlineOcrEnabled', setOfflineOcrEnabled(snapshot.offlineOcrEnabled));
  }
  // 日志详情页自动整理开关：仅接受 boolean，缺失/非法跳过（容错铁律）
  if (typeof snapshot.autoOrganizeLog === 'boolean') {
    note('autoOrganizeLog', setAutoOrganizeLog(snapshot.autoOrganizeLog));
  }
  if (snapshot.trustedFingerprints && typeof snapshot.trustedFingerprints === 'object') {
    // exportConfig() writes fingerprints as { host: [fp, ...] } (array per host),
    // but loadTrustedFingerprints() expects the persisted-settings shape
    // { host: { fingerprint, ts } } or { host: "<fp>" }. Normalize so a restored
    // snapshot actually round-trips the trusted store instead of silently dropping it.
    let loadedAny = false;
    for (const host in snapshot.trustedFingerprints) {
      if (!snapshot.trustedFingerprints.hasOwnProperty(host)) continue;
      const val = snapshot.trustedFingerprints[host];
      if (Array.isArray(val)) {
        for (const fp of val) {
          if (typeof fp === 'string' && fp) {
            const ts = (snapshot.trustedFingerprintTs && snapshot.trustedFingerprintTs[host] && snapshot.trustedFingerprintTs[host][fp]) || 0;
            loadedAny = loadedAny || !!FPRINT.loadTrustedFingerprints({ [host]: { fingerprint: fp, ts } });
          }
        }
      } else if (typeof val === 'string' && val) {
        loadedAny = loadedAny || !!FPRINT.loadTrustedFingerprints({ [host]: val });
      } else if (val && typeof val === 'object' && typeof val.fingerprint === 'string' && val.fingerprint) {
        loadedAny = loadedAny || !!FPRINT.loadTrustedFingerprints({ [host]: val });
      }
    }
    note('trustedFingerprints', loadedAny);
  }
  // 目录级可选加密（P3）状态：开关 + salt + hash 随快照往返，恢复时经 setDirEncState 应用
  //（setter 内部对非 boolean/非字符串容错回退，绝不 throw）。若快照来自旧版本 exportConfig
  //（无 dirEnc 字段）则跳过，保持向后兼容。
  if (snapshot.dirEnc && typeof snapshot.dirEnc === 'object') {
    note('dirEnc', setDirEncState(snapshot.dirEnc.enabled, snapshot.dirEnc.salt, snapshot.dirEnc.hash));
  }
  // 幂等标记：audit-restore 完全去重（toAppend 空、无任何新条目落盘）时置 false，
  // 传给 AUDIT.auditLog({ persist: false })：'import-config' 标记仅 console.log、不 push 环形也不落盘，
  // 保证对同一快照重复导入既不增长审计文件、也不污染内存环形（真幂等，见 _auditLog）。
  // 判据②需「setter 阶段结束、audit-restore 开始前」的环形快照：audit-restore 每次导入都会把
  // 历史审计条目重复回填进环形（AUDIT_LOG_MAX=100 截断后，同一快照重复导入会把被挤出环形的旧
  // 条目再次推回）。若拿导入后最终环形与导入前环形对比，会把「回填历史」误判为「真变更」，
  // 导致 no-op 重复导入仍追加 import-config 标记、审计文件持续增长（幂等性被破坏）。
  // 仅对比 setter 新增条目（ringAfterSetters 相对 ringBeforeImport）才准确反映本次导入是否
  // 产生了真实的配置变更。
  const auditRestore = AUDIT.importAuditRestore({
    snapshotAudit: Array.isArray(snapshot.audit) ? snapshot.audit : [],
    snapshotAuditFile: Array.isArray(snapshot.auditFile) ? snapshot.auditFile : [],
    ringBefore: ringBeforeImport,
    hasTrustedFpApplied: applied.some(function(p) { return p[0] === 'trustedFingerprints' && !!p[1]; })
  });
  let auditChanged = auditRestore.auditChanged;
  note('audit', auditRestore.restoredAudit > 0);

  AUDIT.auditLog('import-config', { fields: applied }, 'ok', { persist: auditChanged });
  return true;
}

// P5 拆分：注入审计数据根 getter（_dataRoot || DATA_ROOT，随 setDataRoot 实时变化）
AUDIT.setAuditRoot(function() { return _dataRoot || DATA_ROOT; });
// P5 拆分：注入端点校验域依赖（allowedDomains + getState 实时取 config 状态）
ENDPOINT.setEndpointDeps({
  allowedDomains: ALLOWED_DOMAINS,
  getState: function() {
    return {
      provider: _provider,
      allowLocalDev: _allowLocalDev,
      allowLocalDevConfirmed: _allowLocalDevConfirmed,
      isLocalDevConfirmationValid: _isLocalDevConfirmationValid(),
      customEndpoint: _customEndpoint
    };
  }
});

module.exports = {
  // SSRF protection: comprehensive private IP detection (exports for main.js)
  _normalizeIP: ENDPOINT.normalizeIP,
  _isPrivateIP: ENDPOINT.isPrivateIP,
  _isMetadataHostname: ENDPOINT.isMetadataHostname,
  _resolveHostname: ENDPOINT.resolveHostname,
  _resolveAllRuntime: ENDPOINT.resolveAllRuntime,
  get INTERVAL()    { return _intervalOverride > 0 ? _intervalOverride : 20 * 1000; },
  get CAPTURE_MODE() { return _captureMode || CAPMODE.DEFAULT_MODE; },
  get INITIAL_DELAY() { return _initialDelayOverride > 0 ? _initialDelayOverride : 3000; },
  DIR_CACHE_TTL: 30000,  // Directory listing cache TTL (ms)
  get ROOT()        { if (!_cachedRoot) _cachedRoot = path.join(_dataRoot || DATA_ROOT, 'screenshots'); return _cachedRoot; },
  get SUMM_DIR()    { if (!_cachedSummDir) _cachedSummDir = path.join(_dataRoot || DATA_ROOT, 'summaries'); return _cachedSummDir; },
  get DIARY_DIR()   { if (!_cachedDiaryDir) _cachedDiaryDir = path.join(_dataRoot || DATA_ROOT, 'diaries'); return _cachedDiaryDir; },
  // 日志详情页：每日详细日志目录（与 DIARY_DIR 同级，dataRoot 切换时随缓存一并失效）
  get LOG_DETAIL_DIR() { if (!_cachedLogDetailDir) _cachedLogDetailDir = path.join(_dataRoot || DATA_ROOT, 'log-details'); return _cachedLogDetailDir; },
  // 日志详情页：自动整理每日 10 分钟小结开关（默认开启，运行时可变，可持久化）
  // 持久化由 main.js 经 settings.json（settings.autoOrganizeLog）+ IPC 'set-auto-organize-log' 完成；
  // 开关状态经 getter 实时读取，不再硬编码恒 true
  get autoOrganizeLog() { return _autoOrganizeLog; },
  setAutoOrganizeLog,
  get MAX_W()       { return _maxW > 0 ? _maxW : 1280; },
  get GLM_API_ABORT() { return _glmApiAbortOverride > 0 ? _glmApiAbortOverride : 45000; },
  get SUMM_INTERVAL() { return _summIntervalOverride > 0 ? _summIntervalOverride : 10 * 60 * 1000; },
  get SUMM_ABORT() { return _summAbortOverride > 0 ? _summAbortOverride : 120000; },
  get BACKUP_POLL_MS() { return _backupPollMsOverride > 0 ? _backupPollMsOverride : 3600000; },
  get CLEANUP_POLL_MS() { return _cleanupPollMsOverride > 0 ? _cleanupPollMsOverride : 60000; },
  get MAX_LOGS()    { return _maxLogs > 0 ? _maxLogs : 40; },
  get ALLOW_LOCAL_DEV() { return _allowLocalDev; },

  // 动态供应商接入
  PROVIDERS,
  setProvider,
  setModel,
  setCustomConfig,
  setCustomConfigRaw,
  // BYO-LLM 供应商列表（P3）：元数据注册表 + 逻辑活动供应商
  setUserProviders,
  getUserProviders,
  setActiveProviderId,
  getActiveProviderId,
  validateEndpoint: ENDPOINT.validateEndpoint,
  validateEndpointRuntime: ENDPOINT.validateEndpointRuntime,
  createPinnedAgent: ENDPOINT.createPinnedAgent,
  setDataRoot,
  setIntervalOverride,
  setCaptureMode,
  setSummIntervalOverride,
  setGlmApiAbortOverride,
  setSummAbortOverride,
  setMaxW,
  setMaxLogs,
  setAllowLocalDev,
  setAllowLocalDevConfirmed,
  setAllowLocalDevSessionConfirmed,
  get ALLOW_LOCAL_DEV_CONFIRMED() { return _allowLocalDevConfirmed; },
  get ALLOW_LOCAL_DEV_SESSION_VALID() { return _isLocalDevConfirmationValid(); },
  get CONFIG_AUDIT_LOG() { return AUDIT.getConfigAuditLog(); },
  get CONFIG_AUDIT_LOG_FULL() { return AUDIT.getAuditTailSnapshot(); },
  AUDIT_LOG_MAX: AUDIT.AUDIT_LOG_MAX,
  AUDIT_LOG_FILE: AUDIT.AUDIT_LOG_FILE,
  auditLog: AUDIT.auditLog,
  persistConfigAudit: AUDIT.persistConfigAudit,
  loadConfigAudit: AUDIT.loadConfigAudit,
  setInitialDelayOverride,
  setBackupPollMsOverride,
  setCleanupPollMsOverride,
  setCompressLevel,
  setActiveHourStart,
  setActiveHourEnd,
  setCleanupRetentionDays,
  setCleanupStrategy,
  setCleanupSchedule,
  setCleanupTime,
  // Privacy: runtime-overridable export masking + sensitive-scan window
  setPrivacyMaskExport,
  setRawRestoreExport,
  setPrivacyScanDays,
  // Privacy: P2 排除列表（进程名/窗口关键词/PII 正则）getter/setter + 版本号
  getExclusionList,
  setExclusionList,
  getExclusionVersion,
  // Theme: light/dark dual theme (persisted via main.js settings.json; default 'dark')
  setTheme,
  get theme() { return _themeOverride === 'light' ? 'light' : 'dark'; },
  // Optional offline OCR (P3, default off): runtime toggle only — model/runtime downloaded on demand
  setOfflineOcrEnabled,
  get offlineOcrEnabled() { return _offlineOcrEnabled; },
  // Directory-level optional encryption (P3): toggle + salted one-time verification hash.
  // Plaintext password/key is NEVER stored — only PBKDF2 salt + key-bound HMAC hash.
  setDirEncState,
  get dirEncEnabled() { return _dirEncEnabled; },
  get dirEncSalt()     { return _dirEncSalt; },
  get dirEncHash()     { return _dirEncHash; },
  // Config snapshot export/import for backup/restore pipeline
  exportConfig,
  importConfig,
  // R15：移除硬编码兜底模型名——`m || PROVIDERS[_provider]?.model` 已覆盖（provider 自带默认模型）；
  // 硬编码 'glm-4.6v-flashx' 若供应商更新默认模型会残留旧名导致视觉分析失败（违反『永远不要硬编码模型名』铁律）。
  get MODEL()          { const m = _provider === 'custom' ? _customModel : _model; return m || PROVIDERS[_provider]?.model || ''; },
  get GLM_API()        { if (_provider === 'custom') return _customEndpoint || ''; return PROVIDERS[_provider]?.endpoint || PROVIDERS.glm.endpoint; },
  /** getGLM_Api_Key — returns a Buffer copy of the API key (caller must .fill(0) after use, never convert to String() in middleware) */
  getGLM_Api_Key() {
    var b = _apiKeyBuffer;
    return b ? Buffer.from(b) : null;
  },
  /** hasApiKey — truthy check without creating a string copy (use instead of !!getGLM_Api_Key()) */
  get hasApiKey() { return !!_apiKeyBuffer; },
  get activeProvider() { return _provider; },
  get CUSTOM_ENDPOINT(){ return _customEndpoint || ''; },
  get CUSTOM_MODEL()   { return _customModel || ''; },

  // ── Active hour (overridable via setActiveHourStart/End) ──
  get ACTIVE_HOUR_START() { return _activeHourStartOverride >= 0 ? _activeHourStartOverride : 6; },
  get ACTIVE_HOUR_END()   { return _activeHourEndOverride >= 0 ? _activeHourEndOverride : 23; },

  // ── Cleanup policy (overridable via setCleanupRetentionDays/setCleanupStrategy/setCleanupSchedule/setCleanupTime) ──
  get CLEANUP_RETENTION_DAYS() { return _cleanupRetentionDays > 0 ? _cleanupRetentionDays : 30; },
  get CLEANUP_STRATEGY()       { return _cleanupStrategy || 'delete'; },
  get CLEANUP_SCHEDULE()       { return _cleanupSchedule || 'manual'; },
  get CLEANUP_TIME()           { return _cleanupTime || '02:00'; },

  // ── Privacy (overridable via setPrivacyMaskExport / setPrivacyScanDays) ──
  // 标量运行时开关，非路径依赖：沿用 CLEANUP_*/COMPRESS_LEVEL 等标量 getter 风格，
  // 不涉及 _invalidatePathCache（路径缓存仅对 ROOT/SUMM_DIR/DIARY_DIR/LOG_DETAIL_DIR 生效）。
  get privacyMaskExport() { return _privacyMaskExport; },
  get rawRestoreExport()  { return _rawRestoreExport; },
  get privacyScanDays()   { return _privacyScanDays > 0 ? _privacyScanDays : 7; },

  // ── Activity category definitions (single source of truth) ──
  // Used by: services/summary.js (prompt building), renderer.js (CATEGORY_STYLES),
  //           browser constants.js (browser-side mirror), renderer.css (CSS variables)
  CATEGORIES: Object.freeze({
    '工作': Object.freeze({ cls: 'wk',  cssVar: '--work',  color: '#6b9cf7' }),
    '学习': Object.freeze({ cls: 'sd',  cssVar: '--study', color: '#9b7cf7' }),
    '娱乐': Object.freeze({ cls: 'py',  cssVar: '--play',  color: '#5bc0c8' }),
    '社交': Object.freeze({ cls: 'sc',  cssVar: '--social',color: '#f09060' }),
    '空闲': Object.freeze({ cls: 'id',  cssVar: '--idle',  color: '#5a5a6e' }),
    '创作': Object.freeze({ cls: 'cr',  cssVar: '--create',color: '#e890c0' }),
    '系统': Object.freeze({ cls: 'sy',  cssVar: '--sys',   color: '#90b890' }),
    '未知': Object.freeze({ cls: 'un',  cssVar: '--unknown',  color: '#3a3a4a' }),
  }),

  // ── Analytics constants ──
  HEATMAP_DAYS: 84,
  WEEK_DAYS: 7,
  MONTH_DAYS: 30,
  TOP_N: 20,
  BLOCK_MINUTES: 10,
  HEATMAP_BLOCKS: 7 * 24,
  // 日志详情分段判定的空闲间隔阈值（分钟）— 单一真源，export.js/analytics.js/main.js 统一引用
  SECTION_GAP_IDLE_MINUTES: 45,
  // 单条活动记录描述截断长度 (used by services/summary.js prompt building)
  ACTIVITY_TRUNCATION: 80,

  // ── NDJSON 读取流式阈值：小于该值用 readFile 整体读入，否则用流式 readline
  // （services/helpers.js _readRecordsRaw 引用，单一真源，避免局部魔数漂移）──
  READ_STREAM_THRESHOLD: 10 * 1024 * 1024, // 10MB

  // ── appendRec 单文件大小上限：超过后走流式归档而非截断（services/helpers.js 引用，
  // 单一真源，避免局部魔数漂移；调大可防止超大 data.json 被重置时历史记录静默消失）──
  APPENDREC_FILE_SIZE_LIMIT: 50 * 1024 * 1024, // 50MB

  // ── Compression level for ZIP archives ──
  get COMPRESS_LEVEL() { return _compressLevel; },

  // ── GLM API 参数常量（供 glm.js 引用，消除硬编码） ──
  get GLM_ANALYZE_OPTIONS() { return { max_tokens: 500, temperature: 0.3 }; },
  get GLM_TEXT_OPTIONS()    { return { max_tokens: 2048, temperature: 0.3 }; },
  get GLM_TEST_OPTIONS()    { return { max_tokens: 10, temperature: 0.1 }; },  // testAPIConnection 连接测试参数
  GLM_ANALYZE_RETRIES: 2,          // analyze() 重试次数
  GLM_TEXT_RETRIES: 3,             // glmText() 默认重试次数
  GLM_RETRY_BASE_MS: 1000,         // 退避基数（analyze 平铺 1000ms；glmText 指数退避 base * 2^i）
  GLM_TEST_TIMEOUT_CAP_MS: 15000,  // 默认 Key 连接测试超时上限（自定义 Key 测试不受此限制）

  // ── Certificate pinning: SHA-256 fingerprints for API hosts ──
  // P5 拆分：指纹信任域迁 services/fingerprint.js（含 24h 自动吊销定时器），此处保留转发。
  PINNED_FINGERPRINTS: FPRINT.PINNED_FINGERPRINTS,
  setPendingFingerprint: FPRINT.setPendingFingerprint,
  trustPendingFingerprint: FPRINT.trustPendingFingerprint,
  rejectPendingFingerprint: FPRINT.rejectPendingFingerprint,
  getPendingFingerprints: FPRINT.getPendingFingerprints,
  hasPendingFingerprint: FPRINT.hasPendingFingerprint,
  getTrustedFingerprints: FPRINT.getTrustedFingerprints,
  getDynamicTrustTimestamps: FPRINT.getDynamicTrustTimestamps,
  loadTrustedFingerprints: FPRINT.loadTrustedFingerprints,
  clearTrustedFingerprint: FPRINT.clearTrustedFingerprint,
  isFingerprintTrusted: FPRINT.isFingerprintTrusted,
  startFingerprintAutoRevoke: FPRINT.startFingerprintAutoRevoke,
  stopFingerprintAutoRevoke: FPRINT.stopFingerprintAutoRevoke,
  CERT_REVOCATION_HOURS: FPRINT.CERT_REVOCATION_HOURS,
};
