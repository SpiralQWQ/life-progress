// services/fingerprint.js — 证书指纹信任域（P5 受控拆分：从 config.js 迁入）
// 证书固定（pinning）指纹管理：_DEFAULT_FINGERPRINTS 静态固定 + 动态信任（pending→trusted）
// + 24h 自动吊销（CRL 替代，带定时器）。自包含域：仅依赖 services/audit（审计已独立），
// 不依赖 config 运行时状态（无注入）。逻辑零改动（纯搬移 + module.exports 内联函数转普通函数）。
'use strict';
const AUDIT = require('./audit');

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

// Authoritative frozen export derived from _DEFAULT_FINGERPRINTS via deep-clone at module load.
const PINNED_FINGERPRINTS = (() => { const _f = {}; for (const _h in _DEFAULT_FINGERPRINTS) { _f[_h] = Object.freeze([..._DEFAULT_FINGERPRINTS[_h]]); } return Object.freeze(_f); })();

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
      AUDIT.auditLog('pending-fingerprint', { hostname: host, reason: '24h-expired' }, 'expired');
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
        AUDIT.auditLog('pending-fingerprint', { hostname: oldestHost, reason: 'capacity-evicted' }, 'evicted');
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
  AUDIT.auditLog('pending-fingerprint', { hostname: h, fingerprint: fingerprint.substring(0, 20) + '...' }, 'pending');
  return true;
}

// User approves the pending fingerprint — moves it to trusted list.
// Uses copy-on-write on _trustedFingerprints to avoid data race with
// setCertificateVerifyProc callback in main.js reading via isFingerprintTrusted().
function trustPendingFingerprint(hostname) {
  var h = hostname.toLowerCase();
  if (!_pendingFingerprints[h] || _pendingFingerprints[h].length === 0) {
    AUDIT.auditLog('trust-pending-fingerprint', { hostname: h }, 'no-pending');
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
  AUDIT.auditLog('trust-pending-fingerprint', { hostname: h }, 'accepted');
  return true;
}

// User rejects the pending fingerprint.
function rejectPendingFingerprint(hostname) {
  var h = hostname.toLowerCase();
  if (!_pendingFingerprints[h]) {
    AUDIT.auditLog('reject-pending-fingerprint', { hostname: h }, 'no-pending');
    return false;
  }
  delete _pendingFingerprints[h];
  delete _pendingFingerprintAddedAt[h];
  AUDIT.auditLog('reject-pending-fingerprint', { hostname: h }, 'rejected');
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
        AUDIT.auditLog('auto-revoke-fingerprint', { hostname: host, fingerprint: fp.substring(0, 20) + '...' }, 'revoked');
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

// Per-fingerprint trust timestamps for dynamic (non-default) fingerprints, keyed by
// hostname then fingerprint -> ms. The config store is the authoritative source of when
// each fingerprint was actually (re)trusted: a fingerprint re-trusted after full
// auto-revoke carries a fresh timestamp here, while the stale settings copy still lists
// the old host-level ts. main.js uses this to persist a host ts that reflects the
// current trust time instead of an already-expired ts (which caused the perpetual
// trust->revoke->trust loop).
function getDynamicTrustTimestamps() {
  var out = {};
  for (var host in _dynamicTrustTimestamps) {
    if (_dynamicTrustTimestamps.hasOwnProperty(host)) {
      out[host] = Object.assign({}, _dynamicTrustTimestamps[host]);
    }
  }
  return out;
}

// Load persisted (settings) fingerprints into the dynamic store at startup so
// user-approved custom-endpoint certificates survive a restart. Entries carry
// their original trust timestamp so 24h auto-revocation keeps working.
function loadTrustedFingerprints(persisted) {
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
}

// Remove a trusted fingerprint (in-memory store) — used by 'clear-trusted-fingerprint' IPC.
function clearTrustedFingerprint(hostname) {
  var h = hostname.toLowerCase();
  var newTrusted = _deepCopyFingerprints(_trustedFingerprints);
  if (newTrusted[h]) {
    delete newTrusted[h];
    _trustedFingerprints = newTrusted;
  }
  delete _pendingFingerprints[h];
  delete _pendingFingerprintAddedAt[h];
  delete _dynamicTrustTimestamps[h];
  AUDIT.auditLog('clear-trusted-fingerprint', { hostname: h }, 'cleared');
  return true;
}

module.exports = {
  PINNED_FINGERPRINTS,
  setPendingFingerprint,
  trustPendingFingerprint,
  rejectPendingFingerprint,
  getPendingFingerprints,
  hasPendingFingerprint,
  getTrustedFingerprints,
  getDynamicTrustTimestamps,
  loadTrustedFingerprints,
  clearTrustedFingerprint,
  isFingerprintTrusted,
  startFingerprintAutoRevoke,
  stopFingerprintAutoRevoke,
  CERT_REVOCATION_HOURS: _CERT_REVOCATION_HOURS,
};
