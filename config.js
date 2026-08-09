const path = require('path');
const net = require('net');
const dns = require('dns');
const fs = require('fs');
const CAPMODE = require('./services/captureMode'); // 采集模式决策（纯函数，无循环依赖）

// ── 运行时路径：打包后 __dirname 在只读 asar 中，数据目录跳到外层 ──
const isAsar = __dirname.includes('app.asar');
const BASE = isAsar ? path.resolve(__dirname, '..', '..') : __dirname;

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
// 派生密钥只驻留内存（services/dirEncrypt.js 解锁态）；main.js 经 settings.json 持久化。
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
const _configAuditLog = [];
const AUDIT_LOG_MAX = 100;
const AUDIT_LOG_FILE = 'audit-config.jsonl';
const AUDIT_LOG_PERSIST_MAX = 10000; // jsonl 有界上限：仅保留尾部最多 N 条
let _auditPersistFile = null;        // 当前行数对应的文件路径（dataRoot 变化时重算）
let _auditPersistLineCount = -1;     // -1 = 未知，需重新统计
let _ringPersisted = 0;              // 内存环形中已追加到当前审计文件的条数（防重复写入）
function _redactUrl(url) {
  try { var u = new URL(url); return u.protocol + '//' + u.hostname + (u.port ? ':' + u.port : '') + '/***'; }
  catch (e) { return typeof url === 'string' ? url.substring(0, 50) + '...' : String(url); }
}
// 掩码字符串值中内嵌的 URL 片段（复用 _redactUrl：保留 host 主体、掩码 path/query），
// 防止 error 消息等非结构字段把原始 URL 原样写入 audit-config.jsonl。
function _maskUrlFragments(s) {
  if (typeof s !== 'string' || !s) return s;
  return s.replace(/https?:\/\/[^\s"'<>]+/gi, function (m) { return _redactUrl(m); });
}
// 对可能携带敏感串的高危字段（error 消息 / DNS 解析出的内网 IP / 本地目录路径）统一掩码或截断。
// 本地目录/路径值脱敏：仅保留盘符（若有）+ 截断的 basename（末段），兼容 Windows 盘符
// （C:\...）与 Unix 绝对路径（/...、~/...）。整值即路径时套用，纯路径落盘审计日志
// 不再泄露用户主目录/绝对路径全貌。
function _isLocalPathLike(s) {
  if (typeof s !== 'string' || !s) return false;
  return /^[A-Za-z]:[\\/]/.test(s) || /^[\\/]/.test(s) || /^~[\\/]/.test(s);
}
function _maskLocalPath(p) {
  if (typeof p !== 'string' || !p) return p;
  var drive = '';
  var rest = p;
  var dm = /^([A-Za-z]:)/.exec(p);
  if (dm) { drive = dm[1]; rest = p.slice(2); }
  var segs = rest.split(/[\\/]+/).filter(function(x) { return x !== ''; });
  var base = segs.length ? segs[segs.length - 1] : rest;
  if (base.length > 24) base = base.substring(0, 24) + '...';
  return drive + '.../' + base;
}
function _redactSensitiveValue(v, allowLocalPath) {
  if (typeof v !== 'string') return (typeof v === 'number' || typeof v === 'boolean') ? v : '***';
  var masked = v;
  if (/^https?:\/\//i.test(v)) {
    masked = _redactUrl(v);
  } else {
    masked = _maskUrlFragments(v);
  }
  // 统一 IP 脱敏（两个分支都执行，避免 http(s) 前缀分支把私网/回环 host 原样带进审计日志）：
  // 值整体就是 IP（IPv4 或 IPv6，含回环 ::1、ULA fdxx::、链路本地 fe8x::、IPv4-mapped ::ffff:）→
  // 整值掩码；字符串内嵌私网/回环 IPv4 或 IPv6 前缀 → 原地掩码。
  if (net.isIP(masked)) {
    masked = 'x.x.x.x';
  } else {
    masked = masked
      .replace(/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})/g, 'x.x.x.x')
      .replace(/((?<![0-9a-f:])::1(?:%[0-9a-z]+)?|f[cd][0-9a-f]{2}:[0-9a-f:]*(?:%[0-9a-z]+)?|fe[89ab][0-9a-f]:[0-9a-f:]*(?:%[0-9a-z]+)?)/gi, 'x.x.x.x');
  }
  // 本地目录/路径值（非 URL、非 IP，如 dir/path 字段、dataRoot 等）：仅保留盘符 + 截断
  // basename，落实上方「本地目录路径统一掩码或截断」的注释意图——绝对路径/用户主目录不再
  // 原样写入 audit-config.jsonl 及其备份，仅保留可辨识的末段目录名。
  // 仅在调用方判定该字段本就是目录/路径字段（allowLocalPath=true，即 dir/path）时整值套用；
  // error 等散文消息即使以 / 或盘符开头也只做内嵌 URL/IP 脱敏，避免整条错误被折叠丢失取证上下文。
  if (allowLocalPath && _isLocalPathLike(masked)) {
    masked = _maskLocalPath(masked);
  }
  return masked.length > 60 ? masked.substring(0, 60) + '...' : masked;
}
function _redactDetail(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  var out = Array.isArray(obj) ? [] : {};
  for (var k in obj) {
    if (k === 'endpoint' || k === 'url') {
      out[k] = _redactUrl(obj[k]);
    } else if (/^(error|resolved|dir|path)$/i.test(k)) {
      // 高危字段：内网 IP（resolved）、URL 校验错误消息（error）、本地目录（dir/path）统一脱敏后再持久化。
      // 仅 dir/path 字段整值按本地路径掩码（其值确为目录路径）；error/resolved 不做路径折叠，
      // 只做内嵌 URL/IP 脱敏，保留取证上下文。
      out[k] = _redactSensitiveValue(obj[k], /^(dir|path)$/i.test(k));
    } else {
      // 其余字段：字符串值中若内嵌 URL 片段也做裁剪，避免敏感串随其他 detail 字段落盘
      out[k] = typeof obj[k] === 'string' ? _maskUrlFragments(obj[k]) : obj[k];
    }
  }
  return out;
}
function _auditFilePath() {
  return path.join(_dataRoot || BASE, AUDIT_LOG_FILE);
}
/**
 * 读取审计 JSONL 文件 → 逐行 JSON.parse → 校验合法条目（ts + action 字符串）→
 * 按 ts 去重并排序。返回去重后的合法条目数组；文件不存在/不可读/损坏返回 []。
 * 所有需要读取 audit-config.jsonl 做去重/回填/取证的地方统一复用，消除
 * _persistAuditEntry / persistConfigAudit / loadConfigAudit / importConfig
 * 等处的近似拷贝（读取 + JSON.parse + 去重），改动解析/去重规则只需改这一处。
 */
function _parseAuditFile(filePath) {
  try {
    const data = fs.readFileSync(filePath, 'utf8');
    const entries = [];
    const seen = new Set();
    data.split('\n').forEach(function(l) {
      l = l.trim();
      if (!l) return;
      try {
        const e = JSON.parse(l);
        if (e && e.ts && typeof e.action === 'string') {
          const k = JSON.stringify(e);
          if (!seen.has(k)) { seen.add(k); entries.push(e); }
        }
      } catch (e2) { /* 跳过损坏行 */ }
    });
    entries.sort(function(a, b) { return a.ts < b.ts ? -1 : (a.ts > b.ts ? 1 : 0); });
    return entries;
  } catch (e) { return []; }
}
function _trimAuditFile(f) {
  try {
    const data = fs.readFileSync(f, 'utf8');
    const lines = data.split('\n').filter(function(l) { return l.trim() !== ''; });
    if (lines.length > AUDIT_LOG_PERSIST_MAX) {
      fs.writeFileSync(f, lines.slice(-AUDIT_LOG_PERSIST_MAX).join('\n') + '\n');
    }
    _auditPersistLineCount = Math.min(lines.length, AUDIT_LOG_PERSIST_MAX);
  } catch (e) { _auditPersistLineCount = -1; }
}
function _persistAuditEntry(entry) {
  try {
    const f = _auditFilePath();
    const pathChanged = (_auditPersistFile !== f);
    if (pathChanged) { _auditPersistFile = f; _auditPersistLineCount = -1; _ringPersisted = 0; }
    if (_auditPersistLineCount < 0) {
      try {
        const data = fs.readFileSync(f, 'utf8');
        _auditPersistLineCount = data ? data.split('\n').filter(function(l) { return l.trim() !== ''; }).length : 0;
      } catch (e) { _auditPersistLineCount = 0; }
    }
    if (pathChanged) {
      // 数据根目录切换：_ringPersisted 已清零，仅追加尾部会让前缀条目在新文件上缺失，
      // 整环（含本次已 push 的 entry）重写到新文件，保持不变式 [0,_ringPersisted) 均落盘于当前文件。
      // 但 dataRoot 切回先前使用过的目录时，目标文件已含同批条目：先读取已有 JSON 行构造
      // Set 去重，仅追加文件中不存在的环形条目（A->B->A 反复切换不再重复累积审计条目）。
      const existing = new Set(_parseAuditFile(f).map(function(e) { return JSON.stringify(e); }));
      const toAppend = [];
      for (let i = 0; i < _configAuditLog.length; i++) {
        const k = JSON.stringify(_configAuditLog[i]);
        if (!existing.has(k)) { existing.add(k); toAppend.push(_configAuditLog[i]); }
      }
      if (toAppend.length > 0) {
        fs.appendFileSync(f, toAppend.map(function(e) { return JSON.stringify(e); }).join('\n') + '\n');
      }
      // existing 在循环内对每条待追加条目 add 过，existing.size 已含 toAppend，
      // 不能再加 toAppend.length（否则行数虚高、提前触发裁剪）。此处沿用上面
      // _auditPersistLineCount 已统计的既有非空行数，只加实际追加的条数。
      _auditPersistLineCount += toAppend.length;
    } else {
      fs.appendFileSync(f, JSON.stringify(entry) + '\n');
      _auditPersistLineCount++;
    }
    if (_auditPersistLineCount > AUDIT_LOG_PERSIST_MAX) _trimAuditFile(f);
    _markAuditTailDirty(); // 已向 live 审计文件追加条目：审计快照缓存失效
    return true;
  } catch (e) {
    // 持久化失败不阻断配置设置（非致命）
    return false;
  }
}
/**
 * 将当前内存环形中的条目追加持久化到 <dir>/audit-config.jsonl 并做有界裁剪。
 * dir 缺省为当前数据根目录；备份归档前调用，确保文件中包含最新条目。
 * 返回文件路径，失败返回 null。
 */
function persistConfigAudit(dir) {
  try {
    const live = _auditFilePath();
    const f = path.join(dir || (_dataRoot || BASE), AUDIT_LOG_FILE);
    // 目标文件即 live 审计文件（persistConfigAudit() 无参调用 = main.js 备份流程先 flush 再拷贝）：
    // 仅追加尚未落盘的环形尾部并同步 live 跟踪状态，_ringPersisted 持续推进保持
    // [0,_ringPersisted) 均落盘于当前 live 文件的不变量。
    if (f === live) {
      if (_ringPersisted < _configAuditLog.length) {
        const pending = _configAuditLog.slice(_ringPersisted);
        // _auditPersistFile 与 live 不一致（dataRoot 刚切换、_auditLog 尚未触发
        // _persistAuditEntry 的 pathChanged 整环重写）时，整环 append 可能与目标文件
        // 已有行重复：先读取已有 JSON 行构造 Set 去重，仅追加文件中不存在的条目，
        // 与 _persistAuditEntry pathChanged 分支同款去重，避免切换回旧目录重复累积。
        let toAppend = pending;
        if (_auditPersistFile !== f) {
          const existing = new Set(_parseAuditFile(f).map(function(e) { return JSON.stringify(e); }));
          toAppend = pending.filter(function(e) {
            const k = JSON.stringify(e);
            if (existing.has(k)) return false;
            existing.add(k);
            return true;
          });
        }
        if (toAppend.length > 0) {
          fs.appendFileSync(f, toAppend.map(function(e) { return JSON.stringify(e); }).join('\n') + '\n');
        }
        _ringPersisted = _configAuditLog.length;
      }
      _auditPersistFile = f; // 不变量：_auditPersistFile 恒为 live 文件
      _trimAuditFile(f);     // 有界裁剪并同步 _auditPersistLineCount
      _markAuditTailDirty(); // live 审计文件内容已变：审计快照缓存失效
      return f;
    }
    // 备份到其他目录：整环写入目标文件，但绝不改动 live 跟踪状态。
    // （旧实现把 _auditPersistFile/_ringPersisted 重指到备份目录，下一条 _auditLog 的
    // _persistAuditEntry 会以 pathChanged=true 把整环重复 append 到 live 文件。）
    // 同时与目标文件已有行去重，重复备份到同一目录不会累积重复块。
    if (_configAuditLog.length > 0) {
      const existing = new Set(_parseAuditFile(f).map(function(e) { return JSON.stringify(e); }));
      const toAppend = [];
      for (let i = 0; i < _configAuditLog.length; i++) {
        const k = JSON.stringify(_configAuditLog[i]);
        if (!existing.has(k)) { existing.add(k); toAppend.push(_configAuditLog[i]); }
      }
      if (toAppend.length > 0) {
        fs.appendFileSync(f, toAppend.map(function(e) { return JSON.stringify(e); }).join('\n') + '\n');
      }
      // 本地有界裁剪（不污染 live 的 _auditPersistLineCount，避免 live 裁剪判断用错行数）
      try {
        const data = fs.readFileSync(f, 'utf8');
        const lines = data.split('\n').filter(function(l) { return l.trim() !== ''; });
        if (lines.length > AUDIT_LOG_PERSIST_MAX) {
          fs.writeFileSync(f, lines.slice(-AUDIT_LOG_PERSIST_MAX).join('\n') + '\n');
        }
      } catch (e) { /* 裁剪失败非致命 */ }
    }
    return f;
  } catch (e) { return null; }
}
/**
 * 从 <dir>/audit-config.jsonl 读取持久化条目回填内存环形（新条目在后，
 * 环形仍受 AUDIT_LOG_MAX 约束）。返回加载条数，失败返回 0。
 * 用于 restore/取证：备份恢复后 key 设置 / endpoint 变更 / 指纹信任撤销的
 * 持久化审计轨迹可被恢复。
 */
function loadConfigAudit(dir) {
  try {
    const f = path.join(dir || (_dataRoot || BASE), AUDIT_LOG_FILE);
    const loaded = _parseAuditFile(f);
    if (loaded.length === 0) return 0;
    // 去重：_auditLog() 每次 push 已即时持久化到该文件，对同一目录重复 loadConfigAudit()
    // （或正常操作后再加载）会让已确认前缀的条目被重复 push 进环形，且后续
    // persistConfigAudit() 整环重写会把重复行写回磁盘，污染取证轨迹。
    // 仅追加与当前环形签名（JSON.stringify 全量：ts+action+detail）不重复的条目。
    const known = new Set(_configAuditLog.map(function(e) { return JSON.stringify(e); }));
    const fresh = loaded.filter(function(e) {
      const k = JSON.stringify(e);
      if (known.has(k)) return false;
      known.add(k);
      return true;
    });
    if (fresh.length > 0) {
      _configAuditLog.push.apply(_configAuditLog, fresh);
      // 回填的历史条目（旧 ts）可能被追加到环内新条目（如 startup 时 set-data-root 已入环）
      // 之后，导致环形时间线倒挂、溢出裁剪还会先丢最新条目：按 ts 升序重排保持与磁盘一致。
      _configAuditLog.sort(function(a, b) { return a.ts < b.ts ? -1 : (a.ts > b.ts ? 1 : 0); });
      while (_configAuditLog.length > AUDIT_LOG_MAX) _configAuditLog.shift();
      if (f !== _auditFilePath()) {
        // 备份/取证目录（dir !== live）回填：ts 排序已打乱「已确认前缀 [0,_ringPersisted)
        // ⊆ 当前 live 文件」的索引对应关系，环形内哪些条目已在 live 文件无法再按前缀确定
        // （回填的旧条目被排到已确认前缀之前、新条目排到其后）。置 _ringPersisted=0 并清
        // _auditPersistFile，强制下一次 persistConfigAudit() 整环按内容去重后 flush：
        // 既避免已落盘条目被重复 append，也避免回填条目被误当作「已确认前缀」而跳过落盘
        // （丢失取证条目）。
        _ringPersisted = 0;
        _auditPersistFile = null;
      }
    }
    // 仅当加载目录即 live 数据根（f === _auditFilePath()）时才更新 live 跟踪状态；
    // 加载备份/取证目录（dir !== live）只回填内存环形，绝不把 _auditPersistFile/_ringPersisted
    // 重指到非 live 文件（否则下一条 _auditLog 会把整环重复 append 到 live 文件）。
    if (f === _auditFilePath()) {
      _ringPersisted = _configAuditLog.length; // 从磁盘加载的条目已持久化，无需重复追加
      _auditPersistFile = f;                   // 加载自该文件，已确认前缀对应当前文件
      _auditPersistLineCount = -1;             // 行数与 _auditPersistFile 绑定：未知，下一次按新文件重新统计
    }
    return fresh.length;
  } catch (e) { return 0; }
}
function _auditLog(action, detail, result, opts) {
  const entry = { ts: new Date().toISOString(), action, detail: _redactDetail(detail || {}), result };
  if (opts && opts.persist === false) {
    // importConfig 的 audit-restore 完全幂等（toAppend 全被去重、无任何新条目落盘）时，
    // 'import-config' 标记仅 console.log：不 push 进内存环形、不推进 _ringPersisted/_auditPersistFile。
    // 若 push 并标记为「已落盘」（旧实现），环形会引入「已确认前缀内但磁盘上不存在」的孤儿条目，
    // 破坏不变量 [0,_ringPersisted) ⊆ 当前文件；下一次 import 的文件去重会把该孤儿条目从 preImport
    // 中重新 appendFileSync，导致每隔一次 no-op import 仍增长审计文件（幂等性在 S3+ 复现）。
    // 幂等恢复不产生任何审计足迹，符合「no-op 不落盘」的设计意图。
    console.log('[config:audit]', JSON.stringify(entry));
    return;
  }
  _configAuditLog.push(entry);
  if (_configAuditLog.length > AUDIT_LOG_MAX) {
    _configAuditLog.shift();
    // 环形溢出移出最旧一条；若其已确认落盘，则已确认前缀缩短 1（保持不变式 [0,_ringPersisted) 均已落盘）
    if (_ringPersisted > 0) _ringPersisted--;
  }
  // 仅当新条目成功落盘且其前方前缀已全部确认时，才把已确认前缀扩展到尾部，
  // 避免 persistConfigAudit 跳过落盘失败的条目（旧实现 Math.min(+1, len) 在满环+写盘失败时会永久丢失该条目），
  // 且仅当新条目紧邻已确认前缀并成功落盘时才即时写入并扩展前缀；
  // 前缀前存在落盘空洞（上次写入失败，或外部曾直接 push 未落盘条目）时延后到
  // persistConfigAudit 统一补齐，杜绝尾部条目先落盘、补齐时被重复追加（重复/乱序）。
  if (_ringPersisted === _configAuditLog.length - 1 && _persistAuditEntry(entry)) {
    _ringPersisted = _configAuditLog.length;
  }
  console.log('[config:audit]', JSON.stringify(entry));
}

// ── Private IP normalization for SSRF protection ──
// Normalizes any IP representation to standard dotted-decimal.
// Handles: hex integer (0x7f000001), decimal integer (2130706433),
// dotted-decimal with hex/octal parts (0x7f.0.0.1, 0177.0.0.1),
// IPv6-mapped IPv4 (::ffff:127.0.0.1), IPv4-compatible IPv6 (::127.0.0.1, ::a00:1,
//   0:0:0:0:0:0:HH:LL), bracketed IPv6 ([::1]), and standard IPv4/IPv6 addresses.
// Returns dotted-decimal string if input is a parseable IP, null otherwise.
// Byte-packing helpers (deduplicated): 32-bit integer and two-16-bit-component forms.
function _toDotted(n) {
  return ((n >>> 24) & 255) + '.' + ((n >>> 16) & 255) + '.' + ((n >>> 8) & 255) + '.' + (n & 255);
}
function _toDotted16(h, l) {
  return ((h >>> 8) & 255) + '.' + (h & 255) + '.' + ((l >>> 8) & 255) + '.' + (l & 255);
}
function _normalizeIP(str) {
  if (!str || typeof str !== 'string') return null;
  let s = str.trim();
  // Strip ALL trailing dots from IP literals ("10.0.0.1.", "127.0.0.1..", "10.0.0.1...")
  // — net.isIPv4/_normalizeIP would otherwise treat them as non-IP, letting an
  // SSRF guard (e.g. _isPrivateIP) fall through to DNS-only blocking. Single `.replace(/\.$/,'')`
  // only peeled one dot; "127.0.0.1.." (double trailing dot) still slipped through.
  s = s.replace(/\.+$/, '');
  // Strip brackets from bracketed IPv6 addresses (e.g. [::1], [::ffff:127.0.0.1])
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  // Already a standard IPv4
  if (net.isIPv4(s)) return s;
  // Handle IPv6 with embedded IPv4
  if (net.isIPv6(s)) {
    const v6lower = s.toLowerCase();
    // Direct dotted-decimal embedded (IPv4-mapped/compatible)
    const ddMatch = v6lower.match(/:(\d+\.\d+\.\d+\.\d+)$/);
    if (ddMatch) return ddMatch[1];
    const parts = v6lower.split(':').filter(function(p) { return p !== ''; });
    // ::ffff:HH:LL (IPv4-mapped hex component form)
    const ffffIdx = parts.indexOf('ffff');
    if (ffffIdx >= 0 && ffffIdx === parts.length - 3) {
      const high = parseInt(parts[parts.length - 2], 16);
      const low  = parseInt(parts[parts.length - 1], 16);
      return _toDotted16(high, low);
    }
    // ::HH:LL (IPv4-compatible hex component form: the :: represents 6 zero groups)
    if (v6lower.startsWith('::') && parts.length === 2) {
      const high = parseInt(parts[0], 16);
      const low  = parseInt(parts[1], 16);
      if (!isNaN(high) && !isNaN(low) && high >= 0 && high <= 0xFFFF && low >= 0 && low <= 0xFFFF) {
        return _toDotted16(high, low);
      }
    }
    // Explicit full form IPv4-compatible: 0:0:0:0:0:0:HH:LL
    if (parts.length === 8 && parts.slice(0, 6).every(function(g) { return g === '0' || g === '0000'; })) {
      const high = parseInt(parts[6], 16);
      const low  = parseInt(parts[7], 16);
      if (!isNaN(high) && !isNaN(low) && high >= 0 && high <= 0xFFFF && low >= 0 && low <= 0xFFFF) {
        return _toDotted16(high, low);
      }
    }
    return null; // Non-embedding IPv6 — no IPv4 address to extract
  }
  // Hex integer: 0x7f000001
  if (/^0[xX][0-9a-f]+$/i.test(s)) {
    const nx = parseInt(s, 16);
    if (nx >= 0 && nx <= 0xFFFFFFFF) {
      return _toDotted(nx);
    }
    return null;
  }
  // Octal integer: 017700000001 (leading-zero all-digits = octal, matching browser/curl inet_aton parsing)
  if (/^0[0-9]+$/.test(s)) {
    const no = parseInt(s, 8);
    if (!isNaN(no) && no >= 0 && no <= 0xFFFFFFFF) {
      return _toDotted(no);
    }
    return null;
  }
  // Decimal integer: 2130706433
  if (/^\d+$/.test(s)) {
    const nd = parseInt(s, 10);
    if (nd >= 0 && nd <= 4294967295) {
      return _toDotted(nd);
    }
    return null;
  }
  // Dotted-decimal with 2-4 parts, each hex/octal/decimal: 0x7f.0.0.1 or 0177.0.0.1,
  // plus classic shorthand forms browsers/curl accept: 127.1 (=127.0.0.1), 127.0.1 (=127.0.0.1)
  const dotParts = s.split('.');
  if (dotParts.length >= 2 && dotParts.length <= 4) {
    const nums = dotParts.map(function(p) {
      if (/^0[xX]/i.test(p)) return parseInt(p, 16);
      if (/^0\d+$/.test(p)) return parseInt(p, 8);
      return parseInt(p, 10);
    });
    // For N-part forms the first N-1 parts are single bytes (0-255); the last part fills the
    // remaining bytes: 2 parts -> 24-bit tail, 3 parts -> 16-bit tail, 4 parts -> 8-bit tail.
    const tailMax = [0xFFFFFF, 0xFFFF, 0xFF][dotParts.length - 2];
    let valid = true;
    for (let pi = 0; pi < nums.length - 1; pi++) {
      if (isNaN(nums[pi]) || nums[pi] < 0 || nums[pi] > 255) { valid = false; break; }
    }
    if (valid && (isNaN(nums[nums.length - 1]) || nums[nums.length - 1] < 0 || nums[nums.length - 1] > tailMax)) valid = false;
    if (valid) {
      const bytes = [0, 0, 0, 0];
      for (let bj = 0; bj < nums.length - 1; bj++) bytes[bj] = nums[bj];
      const tail = nums[nums.length - 1];
      if (dotParts.length === 2) { bytes[1] = (tail >>> 16) & 255; bytes[2] = (tail >>> 8) & 255; bytes[3] = tail & 255; }
      else if (dotParts.length === 3) { bytes[2] = (tail >>> 8) & 255; bytes[3] = tail & 255; }
      else { bytes[3] = tail & 255; }
      return bytes.join('.');
    }
  }
  return null; // Not a parseable IP
}

// ── Private IP detection for SSRF protection ──
// Detects private/reserved IP ranges across all representations.
// Delegates IP normalization to _normalizeIP() to avoid code duplication.
function _isPrivateIP(hostname) {
  let ip = hostname;
  // Strip brackets from bracketed IPv6 addresses (e.g. [::1], [::ffff:127.0.0.1])
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  // Quick checks for well-known private/host addresses
  if (ip === 'localhost' || ip === '127.0.0.1' || ip === '0.0.0.0' || ip === '::1') return true;
  // 归一化尾点 FQDN 形态（"foo.local." / "localhost."）后判 .local，与 _normalizeIP 的尾点剥离口径一致
  if (ip.replace(/\.+$/, '').endsWith('.local')) return true;
  // Full IPv6 addresses: check pure-IPv6 private ranges, then try to extract embedded IPv4
  if (net.isIPv6(ip)) {
    const v6lower = ip.toLowerCase();
    // Block IPv6 Unique Local Addresses (fc00::/7, fd00::/8) and link-local (fe80::/10)
    if (v6lower.startsWith('fd') || v6lower.startsWith('fc')) return true;
    if (/^fe[89ab]/.test(v6lower)) return true;
    // Deprecated IPv6 site-local (fec0::/10) — block as private for SSRF defense-in-depth
    if (/^fe[c-f]/.test(v6lower)) return true;
    // IPv6 loopback expanded form
    if (v6lower === '0:0:0:0:0:0:0:1') return true;
    // Try to extract embedded IPv4 via _normalizeIP (handles ::ffff:x.x.x.x,
    // ::ffff:HH:LL, ::HH:LL, 0:0:0:0:0:0:HH:LL, etc.) and recurse
    const normV6 = _normalizeIP(ip);
    if (normV6) return _isPrivateIP(normV6);
    return false; // Non-private IPv6
  }
  // Delegate to _normalizeIP for hex/integer/dotted-hex/octal representations,
  // then check the normalized dotted-decimal against private IP ranges
  const norm = _normalizeIP(ip);
  if (norm) {
    const n = norm.split('.').map(function(x) { return parseInt(x, 10); });
    return n[0] === 10 || n[0] === 127 || n[0] === 0 ||
      (n[0] === 169 && n[1] === 254) ||  // link-local (cloud metadata)
      (n[0] === 192 && n[1] === 168) ||
      (n[0] === 172 && n[1] >= 16 && n[1] <= 31);
  }
  return false; // Not an IP-like string
}

// ── Known cloud metadata hostnames for SSRF protection ──
const _METADATA_HOSTNAMES = [
  '169.254.169.254',           // AWS/GCP/Azure metadata IP (link-local)
  'metadata.google.internal',  // GCP metadata
  'metadata.azure.internal',   // Azure metadata
  'metadata.azure.com',        // Azure metadata alternate
  'metadata.azure.net',        // Azure metadata alternate
  '100.100.100.200',           // Alibaba Cloud metadata
  'instance-data',             // AWS instance-data
  'instance-data.amazonaws.com', // AWS instance-data
];
function _isMetadataHostname(hostname) {
  const h = hostname.toLowerCase();
  for (let i = 0; i < _METADATA_HOSTNAMES.length; i++) {
    if (h === _METADATA_HOSTNAMES[i]) return true;
  }
  // Wildcard patterns: *.compute.internal (AWS), *.ec2.internal (AWS)
  if (h.endsWith('.compute.internal') || h.endsWith('.ec2.internal')) return true;
  return false;
}

const _DNS_TIMEOUT_MS = 2000; // DNS resolution timeout for SSRF validation (default)

function clearApiKey() {
  if (_apiKeyBuffer) { _apiKeyBuffer.fill(0); _apiKeyBuffer = null; }
}
function setCompressLevel(level) {
  const prev = _compressLevel;
  _compressLevel = (level >= 1 && level <= 9) ? Math.round(level) : 9;
  if (_compressLevel !== prev) _auditLog('set-compress-level', { level: _compressLevel }, 'ok');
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
    if (provider !== prev || !!_apiKeyBuffer) _auditLog('set-provider', { provider }, 'ok');
    return true;
  }
  return false;
}
function setModel(model) {
  if (model === undefined || model === null) { console.warn('[config] setModel: model 为空'); return false; }
  const prev = _model;
  _model = model;
  if (model !== prev) _auditLog('set-model', { model }, 'ok');
  return true;
}
// Shared DNS-lookup wrapper: single Promise + settled guard + clearTimeout.
// `lookup` receives node's dns.lookup callback shape (err, result); on timeout the
// promise resolves with `fallback` so each caller keeps its own null-vs-[] contract.
function _withDnsTimeout(lookup, fallback) {
  return new Promise(function(resolve) {
    let settled = false;
    const timer = setTimeout(function() {
      if (!settled) { settled = true; resolve(fallback); }
    }, _DNS_TIMEOUT_MS);
    lookup(function(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ err: err, result: result });
    });
  });
}

async function _resolveHostname(hostname) {
  try {
    const r = await _withDnsTimeout(function(cb) { dns.lookup(hostname, cb); }, null);
    return r ? (r.err ? null : r.result) : null;
  } catch (e) { return null; }
}

// Resolve EVERY address a hostname maps to (not just the first dns.lookup result).
// A multi-A-record hostname mixing public + private IPs must be fully rejected —
// checking only a single address would let DNS-rebinding / round-robin hosts bypass
// the request-time SSRF guard.
async function _resolveAllRuntime(hostname) {
  const r = await _withDnsTimeout(function(cb) { dns.lookup(hostname, { all: true }, cb); }, []);
  if (!r || r.err || !Array.isArray(r.result)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < r.result.length; i++) {
    const a = r.result[i] && r.result[i].address;
    if (a && !seen.has(a)) { seen.add(a); out.push(a); }
  }
  return out;
}

// Request-time SSRF guard (complement to _validateEndpoint, which only runs at
// config-save time). _validateEndpointRuntime re-resolves + re-checks the endpoint
// hostname at fetch time so a DNS rebind / TTL flip between save and request cannot
// redirect a custom/cloud endpoint to a private/reserved or cloud-metadata address.
// Returns { ok, reason, host, resolved }; `host` is the validated origin hostname the
// caller should use to cap redirects; `resolved` is the set of validated public IPs
// that hostname resolved to on THIS check (empty when host is an IP literal / .local,
// or when the allowLocalDev bypass is in effect — i.e. no DNS involved in the check).
//
// ── 已知并接受的残余风险：DNS-rebinding TOCTOU ──
// 本函数解析并校验 hostname 的返回 IP 全为公网后放行，但消费方（glm.js _fetchWithAuth）
// 的 fetch 随后会独立地再次解析同一 hostname：若攻击者控制该域名，可在两次查询之间翻转
// A 记录指向私网/元数据地址，而连接时不再复核 IP。这是 DNS 型 SSRF 防护的固有局限
// （校验与连接各查一次 DNS，无法在不固定连接目标时消除）。判定为理论残余窗口而非应用
// 可达漏洞，故按「接受残余风险」处理，理由如下：
//   ① endpoint 是用户亲自配置的（非攻击者控制）：攻击者须先诱导用户配置其控制的域名，
//      配置路径本身（_validateEndpoint 保存期校验 + 重定向同源上限）已层层把关；
//   ② 保存期→请求期的窗口已被本函数关闭：每次请求都重新解析并校验，多 A 记录任一命中
//      私网/元数据即整单拒绝（_resolveAllRuntime 全量解析），重定向被限制在已校验的同源
//      host 内（glm.js 精确 origin-host 匹配 + 每次重定向目标再次 runtime 校验）；
//   ③ 校验与请求两次查询间隔在毫秒级且共享 OS DNS 缓存，实际翻转需主动 DNS rebinding，
//      且翻转后的 HTTPS 连接仍须通过证书指纹固定（PINNED_FINGERPRINTS / 动态信任）。
// 若未来需要彻底消除该窗口：本函数返回的 `resolved` 公网 IP 集合即「连接时固定 IP」所需
// 的数据——消费方可直接连到该校验通过的 IP，同时保留原 Host 头与 SNI（证书仍按域名
// 校验），从而不再进行第二次 DNS 解析，从根上消掉 TOCTOU。
async function _validateEndpointRuntime(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return { ok: false, reason: 'non-http(s)', host: null };
    }
    const h = url.hostname.toLowerCase();
    // ── 内置固定端点快速通道 ──
    // open.bigmodel.cn / dashscope.aliyuncs.com 是编译期固定的供应商常量（PROVIDERS），
    // ALLOWED_DOMAINS 白名单 + 证书指纹固定（PINNED_FINGERPRINTS）已覆盖，攻击者无法
    // DNS-rebind 一个非其控制的固定域名。故内置供应商每次请求跳过 dns.lookup(all:true)
    // 全量解析（慢 DNS 下可阻塞 ~20s 采集 tick 最长 2s），直接放行；DNS 运行时守卫仅
    // 保留给用户自配的 custom/未知端点。resolved:[] → createPinnedAgent 返回 null →
    // 消费方走普通 fetch（与 allowLocalDev 绕过路径行为一致），证书仍按域名校验。
    if (ALLOWED_DOMAINS.has(h)) {
      return { ok: true, reason: '', host: h, resolved: [] };
    }
    // Mirror _validateEndpoint's allowLocalDev gating (config-save path) so the
    // request-time guard agrees with save-time validation: when the user has fully
    // confirmed the SSRF risk (allowLocalDev=true + allowLocalDevConfirmed=true +
    // session confirmation valid within the 24h TTL), skip the private/metadata/DNS
    // checks so a confirmed local-LLM endpoint is actually usable at request time.
    // Otherwise keep every guard active on each request (DNS-rebind protection).
    let resolvedIps = []; // 本次校验解析并验证为公网、可供连接固定的 IP 集合
    if (!_allowLocalDev || !_allowLocalDevConfirmed || !_isLocalDevConfirmationValid()) {
      if (_isMetadataHostname(h)) return { ok: false, reason: 'metadata-hostname', host: h };
      if (_isPrivateIP(h)) return { ok: false, reason: 'private-ip', host: h };
      if (!net.isIP(h) && !h.endsWith('.local')) {
        const ips = await _resolveAllRuntime(h);
        for (let i = 0; i < ips.length; i++) {
          if (_isPrivateIP(ips[i])) {
            return { ok: false, reason: 'dns-private-ip', host: h, resolved: ips[i] };
          }
          if (_isMetadataHostname(ips[i])) {
            return { ok: false, reason: 'dns-metadata', host: h, resolved: ips[i] };
          }
        }
        resolvedIps = ips.slice(0);
        // Fallback: single-address OS resolver if the multi-address lookup returned nothing
        if (ips.length === 0) {
          const ip = await _resolveHostname(h);
          if (ip && (_isPrivateIP(ip) || _isMetadataHostname(ip))) {
            return { ok: false, reason: 'dns-private-ip', host: h, resolved: ip };
          }
          if (ip) resolvedIps = [ip];
        }
      }
    }
    return { ok: true, reason: '', host: h, resolved: resolvedIps };
  } catch (e) {
    return { ok: false, reason: 'invalid-url', host: null };
  }
}

// ── DNS-rebinding TOCTOU elimination: pinned-connection dispatcher ──
// _validateEndpointRuntime 已返回「本次解析并验证为公网」的 IP 集合（resolved）。
// 消费方（glm.js _fetchWithAuth）用它生成一个 undici Agent，其 net lookup 被钉死到
// 这些已验证的 IP：socket 直连公网 IP、不再做第二次 DNS 解析；URL 仍保留原 hostname，
// 故 Host 头与 TLS SNI（进而证书/指纹固定）仍按域名校验，从根上消除上方注释中「已知并
// 接受的残余风险」里的 DNS-rebinding TOCTOU。返回 null（IP 字面量 / .local /
// allowLocalDev 绕过，未涉及 DNS）时消费方继续走普通 fetch，行为不变。
const _PINNED_AGENT_CACHE = new Map(); // key: JSON.stringify([hostname, resolved])
const _PINNED_AGENT_CACHE_MAX = 32;
function createPinnedAgent(hostname, resolved) {
  if (!hostname || !resolved || resolved.length === 0) return null;
  const key = JSON.stringify([hostname, resolved]);
  const hit = _PINNED_AGENT_CACHE.get(key);
  if (hit) return hit;
  let UndiciAgent;
  try { UndiciAgent = require('undici').Agent; }
  catch (e) { return null; } // undici 不可用 → 退化为普通 fetch（保持现状，非致命）
  const agent = new UndiciAgent({
    connect: {
      lookup: function (h, opts, cb) {
        if (h !== hostname) { cb(new Error('SSRF guard: unpinned hostname ' + h)); return; }
        if (opts && opts.all) {
          const addrs = [];
          for (let i = 0; i < resolved.length; i++) {
            addrs.push({ address: resolved[i], family: net.isIPv6(resolved[i]) ? 6 : 4 });
          }
          cb(null, addrs);
          return;
        }
        const ip = resolved[0];
        cb(null, ip, net.isIPv6(ip) ? 6 : 4);
      }
    }
  });
  _PINNED_AGENT_CACHE.set(key, agent);
  if (_PINNED_AGENT_CACHE.size > _PINNED_AGENT_CACHE_MAX) {
    // 有界缓存：超出上限淘汰最旧项（Map 保持插入序）。被淘汰 Agent 无活动引用时由
    // GC 回收；keep-alive socket 会在 undici keepAliveTimeout 空闲超时后自动释放。
    const oldestKey = _PINNED_AGENT_CACHE.keys().next().value;
    _PINNED_AGENT_CACHE.delete(oldestKey);
  }
  return agent;
}

async function _validateEndpoint(endpoint, skipProviderCheck, skipSSRF) {
  if (!endpoint) {
    // 加载已持久化设置（skipSSRF=true）时允许空 endpoint：可恢复「无自定义 endpoint 但
    // 有自定义 model」的配置，否则 _customModel 会在 reload 时被清空。
    // 交互式保存（skipSSRF 未传）仍拒绝空 endpoint（= 清空语义，行为不变）。
    // 例外：provider 为 'custom' 时，空 endpoint = 自定义端点缺失，属于错误配置。
    // 即使 persisted-reload 路径也必须拒绝，否则 GLM_API 会携带自定义 model + 已配置
    // 的 API key 静默路由到 GLM 域名（open.bigmodel.cn），造成模型/端点错配。
    if (skipSSRF && _provider !== 'custom') return true;
    _auditLog('validate-endpoint', { endpoint }, 'empty');
    return false;
  }
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') {
      console.warn('[config] setCustomConfig: protocol must be https, got', _redactUrl(endpoint));
      _auditLog('validate-endpoint', { endpoint, reason: 'non-https' }, 'rejected');
      return false;
    }
    const h = url.hostname.toLowerCase();
    // 对非 custom 供应商做域名白名单过滤，仅允许 open.bigmodel.cn 和 dashscope.aliyuncs.com
    // skipProviderCheck=true 用于加载已持久化的设置时绕过此检查，避免在 reload 时清除用户之前保存的 endpoint
    if (_provider !== 'custom' && !skipProviderCheck) {
      if (!ALLOWED_DOMAINS.has(h)) {
        console.warn('[config] setCustomConfig: domain not allowed for provider ' + _provider + ':' + h);
        _auditLog('validate-endpoint', { endpoint, provider: _provider, reason: 'domain-not-allowed' }, 'rejected');
        return false;
      }
    }
    // 即使 allowLocalDev 开启，仍强制 HTTPS 协议（拒绝 http:），仅放宽 IP 范围限制。
    // 必须同时满足：allowLocalDev=true + 用户已确认 SSRF 风险（allowLocalDevConfirmed=true）
    // + 当前会话已重新确认（_allowLocalDevSessionConfirmed）且 24 小时窗口未过期，
    // 才绕过私网校验。会话标志防止重启后持久化绕过；24h TTL 防止长时间运行后确认过期。
    // skipSSRF=true 用于加载已持久化的设置时绕过私网/元数据/DNS 校验。
    // 持久化 endpoint 在保存时（set-custom-endpoint）已通过完整 SSRF 校验；
    // 重启 reload 时 _allowLocalDevSessionConfirmed 恒为 false，若重跑私网校验会
    // 每次启动都静默丢弃指向私网/保留 IP 的自定义 endpoint，导致配置无法 round-trip。
    if (!skipSSRF && (!_allowLocalDev || !_allowLocalDevConfirmed || !_isLocalDevConfirmationValid())) {
      // Cloud metadata hostname check (SSRF: blocks AWS/GCP/Azure metadata endpoints)
      if (_isMetadataHostname(h)) {
        console.warn('[config] setCustomConfig: metadata hostname not allowed:', h);
        _auditLog('validate-endpoint', { endpoint, hostname: h, reason: 'metadata-hostname' }, 'rejected');
        return false;
      }
      if (_isPrivateIP(h)) {
        console.warn('[config] setCustomConfig: private/reserved host not allowed:', h);
        _auditLog('validate-endpoint', { endpoint, hostname: h, reason: 'private-ip' }, 'rejected');
        return false;
      }
      // SSRF protection: DNS resolution for non-IP hostnames — verify resolved addresses are not private
      if (!net.isIP(h) && !h.endsWith('.local')) {
        const resolved = await _resolveHostname(h);
        if (resolved && _isPrivateIP(resolved)) {
          console.warn('[config] setCustomConfig: DNS resolved to private IP:', h, '->', resolved);
          _auditLog('validate-endpoint', { endpoint, hostname: h, resolved, reason: 'dns-private-ip' }, 'rejected');
          return false;
        }
        // Also check if resolved IP is a well-known metadata address
        if (resolved && _isMetadataHostname(resolved)) {
          console.warn('[config] setCustomConfig: DNS resolved to metadata address:', h, '->', resolved);
          _auditLog('validate-endpoint', { endpoint, hostname: h, resolved, reason: 'dns-metadata' }, 'rejected');
          return false;
        }
      }
    } else {
      // (c) SSRF bypass audit: skipSSRF (load-time reload of persisted config) or allowLocalDev
      // skips all private IP, metadata hostname, and DNS resolution checks.
      // Log the actual bypass reason (skipSSRF wins) for full traceability.
      // 真幂等：仅在 endpoint 相对当前状态真正变化时才写 bypass 审计。同一快照重复
      // reload/import 时 endpoint 未变，不应再产生 validate-endpoint 新行，否则
      // audit-config.jsonl 无上限增长，破坏「真幂等」不变量。
      const same = (endpoint || '') === _customEndpoint;
      if (!same) {
        const _bypassReason = skipSSRF ? 'persisted-reload-bypass' : 'allow-local-dev-bypass';
        _auditLog('validate-endpoint', { endpoint, hostname: h, reason: _bypassReason }, 'accepted');
      }
      return true;
    }
    _auditLog('validate-endpoint', { endpoint, hostname: h }, 'accepted');
    return true;
  } catch (e) {
    console.warn('[config] setCustomConfig: invalid URL:', _redactUrl(endpoint), e.message);
    _auditLog('validate-endpoint', { endpoint, reason: 'invalid-url', error: e.message }, 'rejected');
    return false;
  }
}

async function setCustomConfig(endpoint, model, skipProviderCheck, skipSSRF) {
  if (!(await _validateEndpoint(endpoint, skipProviderCheck, skipSSRF))) {
    _customEndpoint = '';
    _customModel    = '';
    _auditLog('set-custom-config', { endpoint, model, skipProviderCheck, skipSSRF }, 'rejected');
    return false;
  }
  const changed = (endpoint || '') !== _customEndpoint || (model || '') !== _customModel;
  _customEndpoint = endpoint || '';
  _customModel    = model || '';
  // 仅在值真正变化时写审计：importConfig 恢复（导出快照恒含 customEndpoint/customModel 字段，
  // 含空值）每次都会走这里；值未变的重复导入不应再产生 set-custom-config 新行，否则同一快照
  // 反复导入会持续增长审计文件，破坏「真幂等」不变量。
  if (changed) _auditLog('set-custom-config', { endpoint, model, skipProviderCheck, skipSSRF }, 'accepted');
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
  if (changed) _auditLog('set-user-providers', { count: out.length, ids: out.map(p => p.id) }, 'ok');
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
    _auditPersistFile = null;
    _ringPersisted = 0;
    _auditPersistLineCount = -1;
    _markAuditTailDirty(); // dataRoot 切换：live 审计文件路径变化，审计快照缓存失效
    _auditLog('set-data-root', { dir: _dataRoot }, 'ok');
  }
}
function setIntervalOverride(ms) {
  const prev = _intervalOverride;
  _intervalOverride = ms > 0 ? ms : 0;
  if (_intervalOverride !== prev) _auditLog('set-timing', { interval: _intervalOverride }, 'ok');
}
function setSummIntervalOverride(ms) {
  const prev = _summIntervalOverride;
  _summIntervalOverride = ms > 0 ? ms : 0;
  if (_summIntervalOverride !== prev) _auditLog('set-timing', { summInterval: _summIntervalOverride }, 'ok');
}
function setGlmApiAbortOverride(ms) {
  const prev = _glmApiAbortOverride;
  _glmApiAbortOverride = ms > 0 ? ms : 0;
  if (_glmApiAbortOverride !== prev) _auditLog('set-timing', { glmApiAbort: _glmApiAbortOverride }, 'ok');
}
function setSummAbortOverride(ms) {
  const prev = _summAbortOverride;
  _summAbortOverride = ms > 0 ? ms : 0;
  if (_summAbortOverride !== prev) _auditLog('set-timing', { summAbort: _summAbortOverride }, 'ok');
}
function setMaxW(w) {
  const prev = _maxW;
  _maxW = w > 0 ? w : 0;
  if (_maxW !== prev) _auditLog('set-timing', { maxW: _maxW }, 'ok');
}
function setMaxLogs(n) {
  const prev = _maxLogs;
  _maxLogs = n > 0 ? Math.floor(n) : 0;
  if (_maxLogs !== prev) _auditLog('set-timing', { maxLogs: _maxLogs }, 'ok');
}
function setCaptureMode(mode) {
  const prev = _captureMode;
  // 归一化交给 services/captureMode.js（非法/缺失 → 'timer' 默认），此处只存真值
  _captureMode = CAPMODE.normalizeMode(mode);
  if (_captureMode !== prev) _auditLog('set-timing', { captureMode: _captureMode }, 'ok');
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
    _auditLog('set-allow-local-dev', { from: prev, to: _allowLocalDev, confirmed: _allowLocalDevConfirmed }, 'ok');
  }
}
/** 要求用户在渲染进程确认 SSRF 风险后，显式调用此函数以允许 allowLocalDev 生效。 */
function setAllowLocalDevConfirmed(v) {
  _allowLocalDevConfirmed = !!v;
  _auditLog('set-allow-local-dev-confirm', { value: _allowLocalDevConfirmed }, 'ok');
}
/** 设置会话范围的 local-dev 确认标志。每次应用重启后重置。 */
function setAllowLocalDevSessionConfirmed(v) {
  _allowLocalDevSessionConfirmed = !!v;
  if (v) {
    _allowLocalDevConfirmTimestamp = Date.now();
  } else {
    _allowLocalDevConfirmTimestamp = 0;
  }
  _auditLog('set-allow-local-dev-session', { value: _allowLocalDevSessionConfirmed, ts: _allowLocalDevConfirmTimestamp }, 'ok');
}
function setInitialDelayOverride(ms) {
  const prev = _initialDelayOverride;
  _initialDelayOverride = ms > 0 ? ms : 0;
  if (_initialDelayOverride !== prev) _auditLog('set-timing', { initialDelay: _initialDelayOverride }, 'ok');
}
function setBackupPollMsOverride(ms) {
  const prev = _backupPollMsOverride;
  _backupPollMsOverride = ms > 0 ? ms : 0;
  if (_backupPollMsOverride !== prev) _auditLog('set-timing', { backupPollMs: _backupPollMsOverride }, 'ok');
}
function setCleanupPollMsOverride(ms) {
  const prev = _cleanupPollMsOverride;
  _cleanupPollMsOverride = ms > 0 ? ms : 0;
  if (_cleanupPollMsOverride !== prev) _auditLog('set-timing', { cleanupPollMs: _cleanupPollMsOverride }, 'ok');
}
function setActiveHourStart(v) {
  const prev = _activeHourStartOverride;
  _activeHourStartOverride = (v >= 0 && v <= 23) ? v : -1;
  if (_activeHourStartOverride !== prev) _auditLog('set-timing', { activeHourStart: _activeHourStartOverride }, 'ok');
}
function setActiveHourEnd(v) {
  const prev = _activeHourEndOverride;
  _activeHourEndOverride = (v >= 0 && v <= 23) ? v : -1;
  if (_activeHourEndOverride !== prev) _auditLog('set-timing', { activeHourEnd: _activeHourEndOverride }, 'ok');
}
function setCleanupRetentionDays(days) {
  const prev = _cleanupRetentionDays;
  _cleanupRetentionDays = days > 0 ? days : 0;
  if (_cleanupRetentionDays !== prev) _auditLog('set-timing', { cleanupRetentionDays: _cleanupRetentionDays }, 'ok');
}
function setCleanupStrategy(s) {
  const prev = _cleanupStrategy;
  _cleanupStrategy = s || '';
  if (_cleanupStrategy !== prev) _auditLog('set-timing', { cleanupStrategy: _cleanupStrategy }, 'ok');
}
function setCleanupSchedule(s) {
  const prev = _cleanupSchedule;
  _cleanupSchedule = s || '';
  if (_cleanupSchedule !== prev) _auditLog('set-timing', { cleanupSchedule: _cleanupSchedule }, 'ok');
}
function setCleanupTime(t) {
  const prev = _cleanupTime;
  _cleanupTime = t || '';
  if (_cleanupTime !== prev) _auditLog('set-timing', { cleanupTime: _cleanupTime }, 'ok');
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
    if (prev !== v) _auditLog('set-privacy-mask-export', { from: prev, to: v }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setPrivacyMaskExport:', e.message);
    return false;
  }
}
/** 设置导出还原源无损开关（运行时可变）。校验 boolean：合法则落内存，并沿用既有
 *  配置变更审计持久化（_auditLog → audit-config.jsonl）记录；非法或审计写盘失败
 *  仅 console.error，绝不 throw（不阻断调用方）。供 services/export.js 的
 *  _restoreRaw() 读取 C.rawRestoreExport，作为 opts.rawForRestore 之外的配置级开关。 */
function setRawRestoreExport(v) {
  if (typeof v !== 'boolean') {
    console.error('[config] setRawRestoreExport: 需要 boolean，收到 ' + typeof v + '（忽略）');
    return false;
  }
  try {
    const prev = _rawRestoreExport;
    _rawRestoreExport = v;
    if (prev !== v) _auditLog('set-raw-restore-export', { from: prev, to: v }, 'ok');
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
    if (prev !== val) _auditLog('set-privacy-scan-days', { from: prev, to: val }, 'ok');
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
    if (prev !== v) _auditLog('set-offline-ocr-enabled', { from: prev, to: v }, 'ok');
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
    if (prev !== v) _auditLog('set-auto-organize-log', { from: prev, to: v }, 'ok');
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
      _auditLog('set-exclusion-list', {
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
      _auditLog('set-theme', { from: prev, to: t }, 'ok');
    }
    return true;
  } catch (e) {
    console.error('[config] setTheme:', e.message);
    return false;
  }
}

// ── 目录级可选加密（P3）状态设置：enable/disable 成功后由 services/dirEncrypt.js 调用 ──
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
    if (prev !== next) _auditLog('set-dir-enc', { enabled: _dirEncEnabled, saltLen: _dirEncSalt.length, hashLen: _dirEncHash.length }, 'ok');
    return true;
  } catch (e) {
    console.error('[config] setDirEncState:', e.message);
    return false;
  }
}

// ── Certificate fingerprint dynamic trust management ──
// Default fingerprints are the initial trusted set; they can be dynamically
// updated at runtime via IPC notification when a certificate change is detected.
// PINNED_FINGERPRINTS is the frozen authoritative export; _trustedFingerprints
// is the mutable runtime working copy initialized from a deep-clone of it.
const _DEFAULT_FINGERPRINTS = {
  'open.bigmodel.cn': Object.freeze([
    'B7:25:BF:2C:D9:DB:8F:27:A5:D7:EC:E5:7A:B8:35:EF:6F:14:88:FA:66:62:95:5A:0D:B1:8A:E9:EF:B2:48:D2',
  ]),
  'dashscope.aliyuncs.com': Object.freeze([
    '9E:62:1F:EB:EA:35:7F:F4:46:0B:91:BF:8B:0B:4B:FE:65:4D:2E:10:0E:DB:C7:47:70:E7:65:19:D7:34:83:0E',
  ]),
};

// Mutable working copy of trusted fingerprints
let _trustedFingerprints = JSON.parse(JSON.stringify(_DEFAULT_FINGERPRINTS));

// Pending fingerprints awaiting user approval: { hostname: [fingerprint, ...] }
let _pendingFingerprints = {};
// Timestamp of when each pending entry was first created: { hostname: ms }
// Used for capacity eviction (oldest first) and 24h lazy cleanup.
let _pendingFingerprintAddedAt = {};
// Cap on the number of distinct hostnames kept in _pendingFingerprints.
// Pending entries must not accumulate without bound while awaiting approval.
const MAX_PENDING_FINGERPRINTS = 50;
// Per-host cap: a single (possibly cert-rotating / malicious) custom endpoint
// must not be able to accumulate an unbounded list of distinct fingerprints
// inside its own pending array either.
const MAX_PENDING_FINGERPRINTS_PER_HOST = 10;

// ── Certificate fingerprint auto-revocation (24h expiry) ──
// Dynamically-trusted fingerprints (those not in _DEFAULT_FINGERPRINTS) are
// automatically revoked after _CERT_REVOCATION_HOURS hours to limit the
// exposure window if a compromised certificate is mistakenly trusted.
// This serves as a basic CRL substitute for the certificate pinning mechanism.
const _CERT_REVOCATION_HOURS = 24;
const _CERT_REVOCATION_MS = _CERT_REVOCATION_HOURS * 60 * 60 * 1000;
const _REVOKE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // Check every hour
// Tracks when each dynamically-added fingerprint was trusted: { hostname: { fingerprint: timestamp_ms } }
let _dynamicTrustTimestamps = {};
let _revokeTimerId = null;

function _isDefaultFingerprint(hostname, fingerprint) {
  var defaults = _DEFAULT_FINGERPRINTS[hostname];
  return defaults && defaults.indexOf(fingerprint) !== -1;
}

function _deepCopyFingerprints(src) {
  var out = {};
  for (var host in src) {
    if (src.hasOwnProperty(host)) {
      out[host] = src[host].slice(0);
    }
  }
  return out;
}

// Called by main process (setCertificateVerifyProc) when verification fails.
// Stores the new fingerprint for user approval via IPC.
//
// Bounded + TTL: _pendingFingerprints is capped at MAX_PENDING_FINGERPRINTS
// distinct hostnames (oldest evicted first), and entries older than the 24h
// certificate revocation window are lazily dropped — stale pending fingerprints
// can no longer accumulate without bound while awaiting user approval.
function _cleanupStalePending() {
  var now = Date.now();
  for (var host in _pendingFingerprints) {
    if (!_pendingFingerprints.hasOwnProperty(host)) continue;
    var ts = _pendingFingerprintAddedAt[host] || 0;
    if (ts > 0 && (now - ts) >= _CERT_REVOCATION_MS) {
      delete _pendingFingerprints[host];
      delete _pendingFingerprintAddedAt[host];
      _auditLog('pending-fingerprint', { hostname: host, reason: '24h-expired' }, 'expired');
    }
  }
}

function setPendingFingerprint(hostname, fingerprint) {
  if (!hostname || !fingerprint) return false;
  var h = hostname.toLowerCase();
  _cleanupStalePending();
  if (!_pendingFingerprints[h]) {
    if (Object.keys(_pendingFingerprints).length >= MAX_PENDING_FINGERPRINTS) {
      // Evict the oldest pending hostname to enforce the capacity cap
      var oldestHost = null, oldestTs = Infinity;
      for (var host in _pendingFingerprints) {
        if (!_pendingFingerprints.hasOwnProperty(host)) continue;
        var ts = _pendingFingerprintAddedAt[host] || 0;
        if (ts < oldestTs) { oldestTs = ts; oldestHost = host; }
      }
      if (oldestHost) {
        delete _pendingFingerprints[oldestHost];
        delete _pendingFingerprintAddedAt[oldestHost];
        _auditLog('pending-fingerprint', { hostname: oldestHost, reason: 'capacity-evicted' }, 'evicted');
      }
    }
    _pendingFingerprints[h] = [];
    _pendingFingerprintAddedAt[h] = Date.now();
  }
  if (_pendingFingerprints[h].indexOf(fingerprint) === -1) {
    _pendingFingerprints[h].push(fingerprint);
    // Enforce the per-host cap: drop the oldest pending fingerprints, keeping
    // only the most recent MAX_PENDING_FINGERPRINTS_PER_HOST for this host.
    while (_pendingFingerprints[h].length > MAX_PENDING_FINGERPRINTS_PER_HOST) {
      _pendingFingerprints[h].shift();
    }
  }
  _auditLog('pending-fingerprint', { hostname: h, fingerprint: fingerprint.substring(0, 20) + '...' }, 'pending');
  return true;
}

// User approves the pending fingerprint — moves it to trusted list.
// Uses copy-on-write on _trustedFingerprints to avoid data race with
// setCertificateVerifyProc callback in main.js reading via isFingerprintTrusted().
function trustPendingFingerprint(hostname) {
  var h = hostname.toLowerCase();
  if (!_pendingFingerprints[h] || _pendingFingerprints[h].length === 0) {
    _auditLog('trust-pending-fingerprint', { hostname: h }, 'no-pending');
    return false;
  }
  var fps = _pendingFingerprints[h];
  // Copy-on-write: atomically replace _trustedFingerprints after mutation
  var newTrusted = _deepCopyFingerprints(_trustedFingerprints);
  if (!newTrusted[h]) newTrusted[h] = [];
  for (var i = 0; i < fps.length; i++) {
    if (newTrusted[h].indexOf(fps[i]) === -1) {
      newTrusted[h].push(fps[i]);
      // Track non-default fingerprints for auto-revocation
      if (!_isDefaultFingerprint(h, fps[i])) {
        if (!_dynamicTrustTimestamps[h]) _dynamicTrustTimestamps[h] = {};
        _dynamicTrustTimestamps[h][fps[i]] = Date.now();
      }
    }
  }
  _trustedFingerprints = newTrusted; // Atomic replacement
  delete _pendingFingerprints[h];
  delete _pendingFingerprintAddedAt[h];
  _auditLog('trust-pending-fingerprint', { hostname: h }, 'accepted');
  return true;
}

// User rejects the pending fingerprint.
function rejectPendingFingerprint(hostname) {
  var h = hostname.toLowerCase();
  if (!_pendingFingerprints[h]) {
    _auditLog('reject-pending-fingerprint', { hostname: h }, 'no-pending');
    return false;
  }
  delete _pendingFingerprints[h];
  delete _pendingFingerprintAddedAt[h];
  _auditLog('reject-pending-fingerprint', { hostname: h }, 'rejected');
  return true;
}

function getPendingFingerprints() {
  return _deepCopyFingerprints(_pendingFingerprints);
}

function hasPendingFingerprint(hostname) {
  var h = hostname.toLowerCase();
  return !!(_pendingFingerprints[h] && _pendingFingerprints[h].length > 0);
}

function getTrustedFingerprints() {
  return _deepCopyFingerprints(_trustedFingerprints);
}

// Check if a hostname:fingerprint pair is currently trusted.
// Fail-closed: a host with no pinned fingerprints is NOT automatically trusted.
// Returning true here would be a TOFU bypass — the first connection to any
// never-pinned host would accept ANY certificate with no chain/hostname
// validation and no user-approval prompt. Callers that want to allow unpinned
// hosts must do so explicitly (e.g. via Chromium's default TLS verification),
// not by treating an empty trust list as "trusted". An exact fingerprint match
// after trust-pending-fingerprint approval is the only path to trust.
function isFingerprintTrusted(hostname, fingerprint) {
  var h = hostname.toLowerCase();
  var fps = _trustedFingerprints[h];
  if (!fps || fps.length === 0) return false;
  return fps.indexOf(fingerprint) !== -1;
}

// ── Certificate fingerprint auto-revocation (24h expiry) ──

/**
 * Check all dynamically-trusted fingerprints and revoke any that have exceeded
 * the 24h revocation period. Removes expired fingerprints from _trustedFingerprints
 * and cleans up _dynamicTrustTimestamps.
 * Uses copy-on-write on _trustedFingerprints to avoid data race with
 * setCertificateVerifyProc callback in main.js reading via isFingerprintTrusted().
 */
function _autoRevokeExpiredFingerprints() {
  var now = Date.now();
  var toRemove = {};
  // Identify expired fingerprints (read-only phase)
  for (var host in _dynamicTrustTimestamps) {
    var fps = _dynamicTrustTimestamps[host];
    for (var fp in fps) {
      if (now - fps[fp] >= _CERT_REVOCATION_MS) {
        if (!toRemove[host]) toRemove[host] = [];
        toRemove[host].push(fp);
      }
    }
  }
  // Early exit if nothing to revoke — avoids unnecessary deep-copy
  var hostKeys = Object.keys(toRemove);
  if (hostKeys.length === 0) return;

  // Copy-on-write: create new object, modify it, then atomically replace
  var newTrusted = _deepCopyFingerprints(_trustedFingerprints);
  for (var idxHost = 0; idxHost < hostKeys.length; idxHost++) {
    var host = hostKeys[idxHost];
    var trusted = newTrusted[host];
    if (!trusted) continue;
    var revokeList = toRemove[host];
    for (var idxFp = 0; idxFp < revokeList.length; idxFp++) {
      var fp = revokeList[idxFp];
      var i = trusted.indexOf(fp);
      if (i !== -1) {
        trusted.splice(i, 1);
        _auditLog('auto-revoke-fingerprint', { hostname: host, fingerprint: fp.substring(0, 20) + '...' }, 'revoked');
      }
    }
    if (trusted.length === 0) delete newTrusted[host];
  }
  _trustedFingerprints = newTrusted; // Atomic replacement

  // Clean up dynamic trust timestamps
  for (var idxHost = 0; idxHost < hostKeys.length; idxHost++) {
    var host = hostKeys[idxHost];
    if (_dynamicTrustTimestamps[host]) {
      var revokeList = toRemove[host];
      for (var idxFp = 0; idxFp < revokeList.length; idxFp++) {
        delete _dynamicTrustTimestamps[host][revokeList[idxFp]];
      }
      if (Object.keys(_dynamicTrustTimestamps[host]).length === 0) {
        delete _dynamicTrustTimestamps[host];
      }
    }
  }
}

/**
 * Start periodic auto-revocation of expired dynamically-trusted certificate
 * fingerprints. Call once after app is ready. Safe to call multiple times
 * (stops any existing timer before starting a new one).
 */
function startFingerprintAutoRevoke() {
  stopFingerprintAutoRevoke();
  _revokeTimerId = setInterval(_autoRevokeExpiredFingerprints, _REVOKE_CHECK_INTERVAL_MS);
  // Run once immediately on next tick to avoid blocking startup
  if (typeof setImmediate !== 'undefined') {
    setImmediate(_autoRevokeExpiredFingerprints);
  } else {
    setTimeout(_autoRevokeExpiredFingerprints, 0);
  }
}

/**
 * Stop periodic auto-revocation. Call during graceful shutdown to clean up
 * the interval timer.
 */
function stopFingerprintAutoRevoke() {
  if (_revokeTimerId) {
    clearInterval(_revokeTimerId);
    _revokeTimerId = null;
  }
}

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
let _auditTailCache = null;        // 解析后的持久化审计尾部（ts 升序），null=需重建
let _auditTailCacheDirty = true;
function _markAuditTailDirty() { _auditTailCacheDirty = true; _auditTailCache = null; }
function _getAuditTailSnapshot() {
  if (_auditTailCacheDirty || _auditTailCache === null) {
    _auditTailCache = _parseAuditFile(_auditFilePath());
    _auditTailCacheDirty = false;
  }
  // 就地合并尚未落盘的环形尾部（[_ringPersisted, len)）：export 不再调用 persistConfigAudit()
  // 刷盘，尾部条目可能仍只在内存环形中；并入缓存视图且不改写磁盘/模块状态。
  if (_ringPersisted < _configAuditLog.length) {
    const merged = _auditTailCache.slice(0);
    const known = new Set(merged.map(function(e) { return JSON.stringify(e); }));
    for (let i = _ringPersisted; i < _configAuditLog.length; i++) {
      const k = JSON.stringify(_configAuditLog[i]);
      if (!known.has(k)) { known.add(k); merged.push(_configAuditLog[i]); }
    }
    merged.sort(function(a, b) { return a.ts < b.ts ? -1 : (a.ts > b.ts ? 1 : 0); });
    return merged.slice(-AUDIT_LOG_PERSIST_MAX);
  }
  return _auditTailCache.slice(-AUDIT_LOG_PERSIST_MAX);
}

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
    trustedFingerprints: _deepCopyFingerprints(_trustedFingerprints),
    trustedFingerprintTs: JSON.parse(JSON.stringify(_dynamicTrustTimestamps)),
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
    audit: _configAuditLog.slice(0),
    // auditFile 仅读「持久化尾部 + 未落盘环形尾部」的惰性缓存（_getAuditTailSnapshot）：
    // 不在此刷盘（不再调用 persistConfigAudit()）、不重读磁盘，导出为只读快照、零副作用。
    // 真实配置变更路径（_auditLog→_persistAuditEntry）已即时持久化环形；main.js 备份流程
    // 在 exportConfig 之后调用 C.persistConfigAudit() 把环形 flush 到 live 文件并随备份拷贝，
    // 缓存合并视图已含未落盘环形尾部，快照不会落后于环形、恢复可还原完整审计历史。
    auditFile: (function() { try { return _getAuditTailSnapshot(); } catch (e) { return []; } })(),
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
  const ringBeforeImport = new Set(_configAuditLog.map(function(e) { return JSON.stringify(e); }));

  // 原子性修复（restore-atomicity）：必须在应用任何字段之前先校验 snapshot.dataRoot。
  // 否则若 provider/model/customEndpoint 已改写后发现 dataRoot 无效而 return false，
  // 运行中的应用会停留在半恢复撕裂态（部分字段已改、部分未改），且失败路径不会走到
  // 末尾的 _auditLog('import-config')，既无回滚也无审计踪迹。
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
            loadedAny = loadedAny || !!module.exports.loadTrustedFingerprints({ [host]: { fingerprint: fp, ts } });
          }
        }
      } else if (typeof val === 'string' && val) {
        loadedAny = loadedAny || !!module.exports.loadTrustedFingerprints({ [host]: val });
      } else if (val && typeof val === 'object' && typeof val.fingerprint === 'string' && val.fingerprint) {
        loadedAny = loadedAny || !!module.exports.loadTrustedFingerprints({ [host]: val });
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
  // 传给 _auditLog({ persist: false })：'import-config' 标记仅 console.log、不 push 环形也不落盘，
  // 保证对同一快照重复导入既不增长审计文件、也不污染内存环形（真幂等，见 _auditLog）。
  // 判据②需「setter 阶段结束、audit-restore 开始前」的环形快照：audit-restore 每次导入都会把
  // 历史审计条目重复回填进环形（AUDIT_LOG_MAX=100 截断后，同一快照重复导入会把被挤出环形的旧
  // 条目再次推回）。若拿导入后最终环形与导入前环形对比，会把「回填历史」误判为「真变更」，
  // 导致 no-op 重复导入仍追加 import-config 标记、审计文件持续增长（幂等性被破坏）。
  // 仅对比 setter 新增条目（ringAfterSetters 相对 ringBeforeImport）才准确反映本次导入是否
  // 产生了真实的配置变更。
  const ringAfterSetters = new Set(_configAuditLog.map(function(e) { return JSON.stringify(e); }));
  let auditChanged = true;
  if ((Array.isArray(snapshot.audit) && snapshot.audit.length) || (Array.isArray(snapshot.auditFile) && snapshot.auditFile.length)) {
    // 优先使用 exportConfig() 携带的持久化 audit-config.jsonl 尾部（可达 AUDIT_LOG_PERSIST_MAX=10000 条），
    // 回退到仅含内存环形（AUDIT_LOG_MAX=100）的 snapshot.audit，保证恢复可还原完整审计历史。
    const source = (Array.isArray(snapshot.auditFile) && snapshot.auditFile.length) ? snapshot.auditFile : snapshot.audit;
    const preImport = _configAuditLog.slice(0); // 恢复前的会话内环形（可能已落盘到旧数据根文件）
    const ringKeys = new Set(preImport.map(function(e) { return JSON.stringify(e); })); // 环形去重：source 与恢复前环形重叠（备份文件已含同批条目）时不再重复 push，避免后续整环重写把重复行写回新文件
    let restoredAudit = 0;
    for (const e of source) {
      if (e && e.ts && typeof e.action === 'string') {
        const k = JSON.stringify(e);
        if (!ringKeys.has(k)) {
          ringKeys.add(k);
          _configAuditLog.push(e);
        }
        restoredAudit++;
      }
    }
    while (_configAuditLog.length > AUDIT_LOG_MAX) _configAuditLog.shift();
    // 恢复条目来自备份快照/文件：先与目标审计文件去重（备份恢复时 audit-config.jsonl 已随数据
    // 目录拷回，文件中已有同批条目，再整体视为未落盘会让 persistConfigAudit()/整环重写重复追加，
    // 重复污染取证轨迹），仅追加文件中尚不存在的条目（全新 dataRoot / 换机首次恢复时历史仍落盘，
    // 不因 _ringPersisted 已置满而丢失）。
    const f = _auditFilePath();
    const existing = new Set(_parseAuditFile(f).map(function(e) { return JSON.stringify(e); }));
    // 去重范围 = 恢复前环形（preImport）+ 全部恢复条目（source），两者共用 appended 集合折叠
    // 环内/源内/跨组重复。dataRoot 切换时（目标文件 f 异于 _auditPersistFile）恢复前会话条目
    // 在新目标文件上缺失，preImport 补写缺失项，保持 [0,_ringPersisted) 全落盘不变量；
    // 正常备份恢复（文件已拷回、条目均已在文件内）时被 existing 过滤，不产生重复追加。
    // 关键：对 source 全量去重（而非仅去重后的环形）。环形受 AUDIT_LOG_MAX=100 约束，若只遍历
    // 环形尾部，换机/全新 dataRoot 首次恢复会把超过 100 条的审计历史静默丢弃，违背
    // 「恢复可还原完整审计历史（≤ AUDIT_LOG_PERSIST_MAX=10000）」的设计意图。
    const toAppend = [];
    const appended = new Set(existing);
    // 按时间序落盘：恢复的旧条目（source）在前，会话内新条目（preImport）在后，
    // 避免 dataRoot 切换恢复时审计文件在边界处时间倒序（新条目先写、旧条目后写）。
    for (const e of source) {
      if (!e || !e.ts || typeof e.action !== 'string') continue;
      const k = JSON.stringify(e);
      if (!appended.has(k)) { appended.add(k); toAppend.push(e); }
    }
    for (const e of preImport) {
      const k = JSON.stringify(e);
      if (!appended.has(k)) { appended.add(k); toAppend.push(e); }
    }
    let appendOk = true; // 追加是否实际成功；失败时保留导入前 _ringPersisted，由后续 persist 重试
    if (toAppend.length) {
      try { fs.appendFileSync(f, toAppend.map(function(e) { return JSON.stringify(e); }).join('\n') + '\n'); }
      catch (e) { appendOk = false; /* 落盘失败非致命 */ }
    }
    // 真幂等：仅当本次导入真正产生变更时 'import-config' 标记才落盘。变更判据三选一：
    // ① toAppend>0：audit-restore 实际追加了新行（首次恢复/换机时文件缺失，环形条目补写入文件）；
    // ② 环形内容相对导入前有新增：setter 值变更会即时 push set-* 条目、audit-restore 新条目也会
    //    push 环形——不能用 toAppend 单独替代，因为 setter 的 set-* 条目已由 _persistAuditEntry
    //    即时落盘，文件去重后 toAppend 捕捉不到（否则真配置变更会漏记标记）；
    // ③ 受信指纹真正新增：loadTrustedFingerprints 不做审计，只能靠 applied 标记兜底。
    // 注意绝不能把「字段出现在快照中」当作「值已变更」：快照永远携带 provider/model/timing 等
    // 全部字段，setter 对相同值重放同样成功（note 记录 true），据此判定会让同一快照重复导入
    // 每次都追加标记，审计文件无限增长，违背「真幂等」不变量。
    auditChanged = toAppend.length > 0
      || Array.from(ringAfterSetters).some(function(k) { return !ringBeforeImport.has(k); })
      || applied.some(function(p) { return p[0] === 'trustedFingerprints' && !!p[1]; });
    _trimAuditFile(f); // 有界裁剪并同步行数统计（文件缺失时内部置 _auditPersistLineCount=-1）
    _markAuditTailDirty(); // importConfig 已改写 live 审计文件：审计快照缓存失效
    // Restored 条目视为已持久化：整环标记为已落盘（_ringPersisted = len）并把文件跟踪指向当前
    // 审计文件，persistConfigAudit() 将不再把恢复块重复追加到 live 文件，避免跨机/外源历史污染。
    // 仅当追加实际成功（toAppend 为空或 appendFileSync 未抛错）才推进已确认前缀：落盘失败
    // （ENOSPC/缺目录/EACCES）时保持 _ringPersisted 为导入前值，下一次 persistConfigAudit()/
    // _persistAuditEntry 会重试未落盘条目，避免恢复条目被误标为已落盘、随环形老化永久丢失。
    if (toAppend.length === 0 || appendOk) {
      _ringPersisted = _configAuditLog.length;
      _auditPersistFile = f;
    }
    note('audit', restoredAudit > 0);
  }
  _auditLog('import-config', { fields: applied }, 'ok', { persist: auditChanged });
  return true;
}

module.exports = {
  // SSRF protection: comprehensive private IP detection (exports for main.js)
  _normalizeIP,
  _isPrivateIP,
  _isMetadataHostname,
  _resolveHostname,
  _resolveAllRuntime,
  get INTERVAL()    { return _intervalOverride > 0 ? _intervalOverride : 20 * 1000; },
  get CAPTURE_MODE() { return _captureMode || CAPMODE.DEFAULT_MODE; },
  get INITIAL_DELAY() { return _initialDelayOverride > 0 ? _initialDelayOverride : 3000; },
  DIR_CACHE_TTL: 30000,  // Directory listing cache TTL (ms)
  get ROOT()        { if (!_cachedRoot) _cachedRoot = path.join(_dataRoot || BASE, 'screenshots'); return _cachedRoot; },
  get SUMM_DIR()    { if (!_cachedSummDir) _cachedSummDir = path.join(_dataRoot || BASE, 'summaries'); return _cachedSummDir; },
  get DIARY_DIR()   { if (!_cachedDiaryDir) _cachedDiaryDir = path.join(_dataRoot || BASE, 'diaries'); return _cachedDiaryDir; },
  // 日志详情页：每日详细日志目录（与 DIARY_DIR 同级，dataRoot 切换时随缓存一并失效）
  get LOG_DETAIL_DIR() { if (!_cachedLogDetailDir) _cachedLogDetailDir = path.join(_dataRoot || BASE, 'log-details'); return _cachedLogDetailDir; },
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
  validateEndpoint: _validateEndpoint,
  validateEndpointRuntime: _validateEndpointRuntime,
  createPinnedAgent,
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
  get CONFIG_AUDIT_LOG() { return _configAuditLog.slice(); },
  get CONFIG_AUDIT_LOG_FULL() { return _getAuditTailSnapshot(); },
  AUDIT_LOG_MAX,
  AUDIT_LOG_FILE,
  auditLog: _auditLog,
  persistConfigAudit,
  loadConfigAudit,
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
  // Authoritative frozen source. _DEFAULT_FINGERPRINTS (internal) and
  // PINNED_FINGERPRINTS (exported) share the same data — this export
  // is derived from _DEFAULT_FINGERPRINTS via deep-clone at module load.
  PINNED_FINGERPRINTS: (() => { const _f = {}; for (const _h in _DEFAULT_FINGERPRINTS) { _f[_h] = Object.freeze([..._DEFAULT_FINGERPRINTS[_h]]); } return Object.freeze(_f); })(),
  // Runtime fingerprint trust management
  setPendingFingerprint,
  trustPendingFingerprint,
  rejectPendingFingerprint,
  getPendingFingerprints,
  hasPendingFingerprint,
  getTrustedFingerprints,
  // Per-fingerprint trust timestamps for dynamic (non-default) fingerprints, keyed by
  // hostname then fingerprint -> ms. The config store is the authoritative source of when
  // each fingerprint was actually (re)trusted: a fingerprint re-trusted after full
  // auto-revoke carries a fresh timestamp here, while the stale settings copy still lists
  // the old host-level ts. main.js uses this to persist a host ts that reflects the
  // current trust time instead of an already-expired ts (which caused the perpetual
  // trust->revoke->trust loop).
  getDynamicTrustTimestamps: function getDynamicTrustTimestamps() {
    var out = {};
    for (var host in _dynamicTrustTimestamps) {
      if (_dynamicTrustTimestamps.hasOwnProperty(host)) {
        out[host] = Object.assign({}, _dynamicTrustTimestamps[host]);
      }
    }
    return out;
  },
  // Load persisted (settings) fingerprints into the dynamic store at startup so
  // user-approved custom-endpoint certificates survive a restart. Entries carry
  // their original trust timestamp so 24h auto-revocation keeps working.
  loadTrustedFingerprints: function loadTrustedFingerprints(persisted) {
    if (!persisted || typeof persisted !== 'object') return false;
    var merged = _deepCopyFingerprints(_trustedFingerprints);
    var added = false; // 是否真正新增了指纹（已存在的跳过不计数）——供 importConfig 判定「值是否变更」
    for (var host in persisted) {
      if (!persisted.hasOwnProperty(host)) continue;
      var entry = persisted[host];
      var fpsList = [];
      if (entry && typeof entry === 'object' && Array.isArray(entry.fingerprints)) {
        fpsList = entry.fingerprints;
      } else if (entry && typeof entry === 'object' && entry.fingerprint) {
        fpsList = [entry.fingerprint]; // legacy single-fingerprint entry
      } else if (typeof entry === 'string') {
        fpsList = [entry];
      }
      if (fpsList.length === 0) continue;
      if (!merged[host]) merged[host] = [];
      var ts = (entry && typeof entry === 'object' && entry.ts) || 0;
      for (var i = 0; i < fpsList.length; i++) {
        var fp = fpsList[i];
        if (typeof fp !== 'string' || merged[host].indexOf(fp) !== -1) continue;
        merged[host].push(fp);
        added = true;
        if (!_isDefaultFingerprint(host, fp)) {
          if (!_dynamicTrustTimestamps[host]) _dynamicTrustTimestamps[host] = {};
          _dynamicTrustTimestamps[host][fp] = ts || Date.now();
        }
      }
    }
    _trustedFingerprints = merged;
    return added;
  },
  // Remove a trusted fingerprint (in-memory store) — used by 'clear-trusted-fingerprint' IPC.
  clearTrustedFingerprint: function clearTrustedFingerprint(hostname) {
    var h = hostname.toLowerCase();
    var newTrusted = _deepCopyFingerprints(_trustedFingerprints);
    if (newTrusted[h]) {
      delete newTrusted[h];
      _trustedFingerprints = newTrusted;
    }
    delete _pendingFingerprints[h];
    delete _pendingFingerprintAddedAt[h];
    delete _dynamicTrustTimestamps[h];
    _auditLog('clear-trusted-fingerprint', { hostname: h }, 'cleared');
    return true;
  },
  isFingerprintTrusted,
  startFingerprintAutoRevoke,
  stopFingerprintAutoRevoke,
  CERT_REVOCATION_HOURS: _CERT_REVOCATION_HOURS,
};
