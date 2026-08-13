// services/audit.js — 配置审计日志域（P5 受控拆分：从 config.js 迁入）
// 记录所有敏感配置变更：双通道 = 内存环形（CONFIG_AUDIT_LOG，上限 AUDIT_LOG_MAX）+ 追加写
// <dataRoot>/audit-config.jsonl（有界 AUDIT_LOG_PERSIST_MAX），重启可追溯、随备份归档保留。
// config.js require 本服务并注入数据根 getter（setAuditRoot），services 不依赖 config（无循环依赖）。
// 逻辑零改动（P1-P5 拆分纪律：纯搬移 + 数据根取值改注入 getter）。
'use strict';
const net = require('net');
const path = require('path');
const fs = require('fs');

const _configAuditLog = [];
const AUDIT_LOG_MAX = 100;
const AUDIT_LOG_FILE = 'audit-config.jsonl';
const AUDIT_LOG_PERSIST_MAX = 10000; // jsonl 有界上限：仅保留尾部最多 N 条
let _auditPersistFile = null;        // 当前行数对应的文件路径（dataRoot 变化时重算）
let _auditPersistLineCount = -1;     // -1 = 未知，需重新统计
let _ringPersisted = 0;              // 内存环形中已追加到当前审计文件的条数（防重复写入）
let _auditTailCache = null;          // 解析后的持久化审计尾部（ts 升序），null=需重建
let _auditTailCacheDirty = true;
let _getAuditRoot = null;            // 由 config 注入：() => _dataRoot || DATA_ROOT（随 setDataRoot 实时）

// 数据根 getter 注入（config 加载时调用；services 不 require config，避免循环依赖）。
function setAuditRoot(getter) { _getAuditRoot = typeof getter === 'function' ? getter : null; }

function _auditFilePath() {
  return path.join(_getAuditRoot ? _getAuditRoot() : '', AUDIT_LOG_FILE);
}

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
    const f = path.join(dir || (_getAuditRoot ? _getAuditRoot() : ''), AUDIT_LOG_FILE);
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
    const f = path.join(dir || (_getAuditRoot ? _getAuditRoot() : ''), AUDIT_LOG_FILE);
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

// ── 审计快照惰性缓存：exportConfig 只读缓存，不在导出时刷盘/重读审计文件 ──
// exportConfig 的 auditFile 字段需要「已落盘历史 + 未落盘环形尾部」的完整视图。旧实现每次
// 导出都调用 persistConfigAudit() 刷盘并全文件重读，导出高频时重复磁盘 I/O 且带隐式状态
// 修改（_ringPersisted/_auditPersistFile/_auditPersistLineCount）。改为惰性缓存：仅当审计
// 内容真实变化（_persistAuditEntry/persistConfigAudit/importConfig 落盘、setDataRoot 切换）
// 时置脏重建；exportConfig 只读缓存并就地合并未落盘的环形尾部（[_ringPersisted, len)），
// 快照完整且零副作用。持久化职责保留在真实配置变更路径（_auditLog→_persistAuditEntry）。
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

// dataRoot 切换：live 审计文件路径变化，重置 live 跟踪状态 + 快照缓存失效
// （原 config.setDataRoot 内联逻辑，P5 拆分后由 services/audit 自持）。
function resetForDataRootChange() {
  _auditPersistFile = null;
  _ringPersisted = 0;
  _auditPersistLineCount = -1;
  _markAuditTailDirty();
}

/**
 * importConfig 的审计恢复协调（P5 拆分：从 config.js importConfig 迁入，逻辑零改动）。
 * 把快照审计历史 + 当前内存环形合并去重落盘到 live 审计文件，维护
 * 环形/文件/已确认前缀不变量。opts: { snapshotAudit, snapshotAuditFile,
 * ringBefore（importConfig 开始时的环形快照数组）, hasTrustedFpApplied }。
 * 返回 { restoredAudit, auditChanged }。
 */
function importAuditRestore(opts) {
  const snapshotAudit = opts.snapshotAudit;
  const snapshotAuditFile = opts.snapshotAuditFile;
  const ringBeforeImport = new Set((opts.ringBefore || []).map(function(e) { return JSON.stringify(e); }));
  const hasTrustedFpApplied = opts.hasTrustedFpApplied === true;
  let auditChanged = true;
  let restoredAudit = 0;
  if ((Array.isArray(snapshotAudit) && snapshotAudit.length) || (Array.isArray(snapshotAuditFile) && snapshotAuditFile.length)) {
    // 优先使用 exportConfig() 携带的持久化 audit-config.jsonl 尾部（可达 AUDIT_LOG_PERSIST_MAX=10000 条），
    // 回退到仅含内存环形（AUDIT_LOG_MAX=100）的 snapshot.audit，保证恢复可还原完整审计历史。
    const source = (Array.isArray(snapshotAuditFile) && snapshotAuditFile.length) ? snapshotAuditFile : snapshotAudit;
    // setter 阶段结束、audit-restore 开始前的环形快照：判定本次导入是否真正产生新审计条目。
    const ringAfterSetters = new Set(_configAuditLog.map(function(e) { return JSON.stringify(e); }));
    const preImport = _configAuditLog.slice(0); // 恢复前的会话内环形（可能已落盘到旧数据根文件）
    const ringKeys = new Set(preImport.map(function(e) { return JSON.stringify(e); })); // 环形去重：source 与恢复前环形重叠（备份文件已含同批条目）时不再重复 push，避免后续整环重写把重复行写回新文件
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
      || hasTrustedFpApplied;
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
  }
  return { restoredAudit, auditChanged };
}

module.exports = {
  setAuditRoot,
  auditLog: _auditLog,
  persistConfigAudit,
  loadConfigAudit,
  getConfigAuditLog: function() { return _configAuditLog.slice(); },
  getAuditTailSnapshot: _getAuditTailSnapshot,
  redactUrl: _redactUrl,
  resetForDataRootChange,
  importAuditRestore,
  AUDIT_LOG_MAX,
  AUDIT_LOG_FILE,
};
