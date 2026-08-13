// handlers/cloud-backup.js — 云备份 (P1) IPC handlers
// 高风险专项拆分：从 main.js _cloudBackupHandlers 拆出（ctx 注入 settings/_redactCloudEndpoint 等）
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const https = require('https'); // 端点可达性 HEAD 探测


module.exports = function createHandlers(ctx) {
  const { settings, _redactCloudEndpoint, _isPrivateHostname, _requireNativeConfirm, _encryptBackupEndpoint, _invalidateSettingsCache, saveSettings } = ctx;
  return {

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
};
