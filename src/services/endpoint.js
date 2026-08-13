// services/endpoint.js — 端点校验域（P5 受控拆分：从 config.js 迁入）
// SSRF 防护全家桶：IP 归一化/私网检测/云元数据 hostname/DNS 解析/端点校验/连接固定。
// 依赖注入：config 经 setEndpointDeps 注入 allowedDomains（ALLOWED_DOMAINS）与 getState
// 回调（实时取 provider/allowLocalDev/allowLocalDevConfirmed/isLocalDevConfirmationValid/customEndpoint）。
// 审计经 services/audit（config 拆分后独立），无循环依赖。逻辑零改动（纯搬移 + 状态改注入回调）。
'use strict';
const net = require('net');
const dns = require('dns');
const AUDIT = require('./audit');

// ── config 依赖注入（实时取 config 模块级状态）──
let _allowedDomains = new Set(); // ALLOWED_DOMAINS（PROVIDERS 派生白名单）
let _getState = function() { return {}; }; // () => ({ provider, allowLocalDev, allowLocalDevConfirmed, isLocalDevConfirmationValid, customEndpoint })
function setEndpointDeps(deps) {
  if (deps && deps.allowedDomains) _allowedDomains = deps.allowedDomains;
  if (deps && typeof deps.getState === 'function') _getState = deps.getState;
}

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
    const st = _getState();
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
    if (_allowedDomains.has(h)) {
      return { ok: true, reason: '', host: h, resolved: [] };
    }
    // Mirror _validateEndpoint's allowLocalDev gating (config-save path) so the
    // request-time guard agrees with save-time validation: when the user has fully
    // confirmed the SSRF risk (allowLocalDev=true + allowLocalDevConfirmed=true +
    // session confirmation valid within the 24h TTL), skip the private/metadata/DNS
    // checks so a confirmed local-LLM endpoint is actually usable at request time.
    // Otherwise keep every guard active on each request (DNS-rebind protection).
    let resolvedIps = []; // 本次校验解析并验证为公网、可供连接固定的 IP 集合
    if (!st.allowLocalDev || !st.allowLocalDevConfirmed || !st.isLocalDevConfirmationValid) {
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
  const st = _getState();
  if (!endpoint) {
    // 加载已持久化设置（skipSSRF=true）时允许空 endpoint：可恢复「无自定义 endpoint 但
    // 有自定义 model」的配置，否则 _customModel 会在 reload 时被清空。
    // 交互式保存（skipSSRF 未传）仍拒绝空 endpoint（= 清空语义，行为不变）。
    // 例外：provider 为 'custom' 时，空 endpoint = 自定义端点缺失，属于错误配置。
    // 即使 persisted-reload 路径也必须拒绝，否则 GLM_API 会携带自定义 model + 已配置
    // 的 API key 静默路由到 GLM 域名（open.bigmodel.cn），造成模型/端点错配。
    if (skipSSRF && st.provider !== 'custom') return true;
    AUDIT.auditLog('validate-endpoint', { endpoint }, 'empty');
    return false;
  }
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') {
      console.warn('[config] setCustomConfig: protocol must be https, got', AUDIT.redactUrl(endpoint));
      AUDIT.auditLog('validate-endpoint', { endpoint, reason: 'non-https' }, 'rejected');
      return false;
    }
    const h = url.hostname.toLowerCase();
    // 对非 custom 供应商做域名白名单过滤，仅允许 open.bigmodel.cn 和 dashscope.aliyuncs.com
    // skipProviderCheck=true 用于加载已持久化的设置时绕过此检查，避免在 reload 时清除用户之前保存的 endpoint
    if (st.provider !== 'custom' && !skipProviderCheck) {
      if (!_allowedDomains.has(h)) {
        console.warn('[config] setCustomConfig: domain not allowed for provider ' + st.provider + ':' + h);
        AUDIT.auditLog('validate-endpoint', { endpoint, provider: st.provider, reason: 'domain-not-allowed' }, 'rejected');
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
    if (!skipSSRF && (!st.allowLocalDev || !st.allowLocalDevConfirmed || !st.isLocalDevConfirmationValid)) {
      // Cloud metadata hostname check (SSRF: blocks AWS/GCP/Azure metadata endpoints)
      if (_isMetadataHostname(h)) {
        console.warn('[config] setCustomConfig: metadata hostname not allowed:', h);
        AUDIT.auditLog('validate-endpoint', { endpoint, hostname: h, reason: 'metadata-hostname' }, 'rejected');
        return false;
      }
      if (_isPrivateIP(h)) {
        console.warn('[config] setCustomConfig: private/reserved host not allowed:', h);
        AUDIT.auditLog('validate-endpoint', { endpoint, hostname: h, reason: 'private-ip' }, 'rejected');
        return false;
      }
      // SSRF protection: DNS resolution for non-IP hostnames — verify resolved addresses are not private
      if (!net.isIP(h) && !h.endsWith('.local')) {
        const resolved = await _resolveHostname(h);
        if (resolved && _isPrivateIP(resolved)) {
          console.warn('[config] setCustomConfig: DNS resolved to private IP:', h, '->', resolved);
          AUDIT.auditLog('validate-endpoint', { endpoint, hostname: h, resolved, reason: 'dns-private-ip' }, 'rejected');
          return false;
        }
        // Also check if resolved IP is a well-known metadata address
        if (resolved && _isMetadataHostname(resolved)) {
          console.warn('[config] setCustomConfig: DNS resolved to metadata address:', h, '->', resolved);
          AUDIT.auditLog('validate-endpoint', { endpoint, hostname: h, resolved, reason: 'dns-metadata' }, 'rejected');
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
      const same = (endpoint || '') === st.customEndpoint;
      if (!same) {
        const _bypassReason = skipSSRF ? 'persisted-reload-bypass' : 'allow-local-dev-bypass';
        AUDIT.auditLog('validate-endpoint', { endpoint, hostname: h, reason: _bypassReason }, 'accepted');
      }
      return true;
    }
    AUDIT.auditLog('validate-endpoint', { endpoint, hostname: h }, 'accepted');
    return true;
  } catch (e) {
    console.warn('[config] setCustomConfig: invalid URL:', AUDIT.redactUrl(endpoint), e.message);
    AUDIT.auditLog('validate-endpoint', { endpoint, reason: 'invalid-url', error: e.message }, 'rejected');
    return false;
  }
}

module.exports = {
  setEndpointDeps,
  normalizeIP: _normalizeIP,
  isPrivateIP: _isPrivateIP,
  isMetadataHostname: _isMetadataHostname,
  resolveHostname: _resolveHostname,
  resolveAllRuntime: _resolveAllRuntime,
  validateEndpoint: _validateEndpoint,
  validateEndpointRuntime: _validateEndpointRuntime,
  createPinnedAgent,
};
