// handlers/cert.js — 证书指纹信任 (P1) IPC handlers
// 高风险专项拆分：从 main.js _certHandlers 拆出（工厂 + ctx 注入）
// 函数引用与稳定对象直接注入；saveSettings 可变绑定 → ctx.saveSettings() getter 实时取。
const C = require('../config');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;


module.exports = function createHandlers(ctx) {
  const { settings, _persistConfigFingerprints, _updateCertPendingBadge, _requireNativeConfirm } = ctx;
  return {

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
      ctx.saveSettings().catch(e => console.warn('[fingerprint] load-trusted-fingerprints save failed:', _safeErrMsg(e)));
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
};
