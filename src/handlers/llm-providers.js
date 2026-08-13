// handlers/llm-providers.js — BYO-LLM 供应商面板 (P3) IPC handlers
// 高风险专项拆分：从 main.js _llmProvidersHandlers 拆出（工厂 + ctx 注入）
// 供应商列表/校验/激活逻辑收敛在 services/providers.js（模块内 require）；
// saveSettings 可变绑定 → ctx.saveSettings() getter 实时取；
// 密钥加解密（_decryptExchangeKey/_encryptPersistedSecret/_decryptPersistedSecret）与
// LLM 文案/SSRF 辅助函数（_llmProviderErrMsg/_llmProviderActivateMsg/_providerKeyPresence/
// _isPrivateHostname/_requireNativeConfirm/_invalidateSettingsCache）经 ctx 注入。
const C = require('../config');
const PROV = require('../services').providers;
const { testAPIConnection } = require('../glm');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;


module.exports = function createHandlers(ctx) {
  const { settings, _llmProviderErrMsg, _llmProviderActivateMsg, _decryptExchangeKey, _encryptPersistedSecret, _decryptPersistedSecret, _providerKeyPresence, _isPrivateHostname, _requireNativeConfirm, _invalidateSettingsCache } = ctx;
  return {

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
      await ctx.saveSettings();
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
      await ctx.saveSettings();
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
      await ctx.saveSettings();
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
      await ctx.saveSettings();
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
};
