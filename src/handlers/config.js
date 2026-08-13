// handlers/config.js — 设置/密钥/供应商配置 (P1) IPC handlers
// 高风险专项拆分：从 main.js _configHandlers 拆出（工厂 + ctx 注入）
// 函数引用与稳定对象（settings/_ephemeralKeyStore/_LogRingBuffer）直接注入；
// saveSettings 在模块加载后被防抖包装重赋值（可变绑定）→ ctx.saveSettings() getter 实时取；
// 监控运行时可变状态（logs/diaryTimer/summTimer/startTimeout/win）经 ctx.run accessor 惰性取值，
// 其中 logs/diaryTimer 在 handler 内会重新赋值 → 需要 get+set。
const crypto = require('crypto');
const { dialog } = require('electron');
const C = require('../config');
const S = require('../main-state');
const { testAPIConnection } = require('../glm');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;


module.exports = function createHandlers(ctx) {
  const { settings, _ephemeralKeyStore, _LogRingBuffer, _settingsFull, _requireNativeConfirm, _applyKeyConfig, _invalidateSettingsCache, _syncLlmActiveFromProvider, _diaryTick, startSummCycle, _numSetting, _sanitizeExportPrefix, _providersSnapshot, run } = ctx;
  return {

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
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    S._diaryIntervalMs = minutes * 60000;
    if (run.diaryTimer) clearInterval(run.diaryTimer);
    run.diaryTimer = setInterval(() => _diaryTick(), S._diaryIntervalMs);
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-interval'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setIntervalOverride(val * 1000);
    settings.interval = val;
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    if (run.summTimer) clearInterval(run.summTimer);
    if (run.startTimeout) clearTimeout(run.startTimeout);
    startSummCycle();
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-glm-api-abort'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setGlmApiAbortOverride(val * 1000);
    settings.glmApiAbort = val;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-summ-abort'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setSummAbortOverride(val * 1000);
    settings.summAbort = val;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-initial-delay'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setInitialDelayOverride(val * 1000);
    settings.initialDelay = val;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-maxw'(data) {
    const val = _numSetting(data, { min: 0 });
    if (val && val.ok === false) return val;
    C.setMaxW(val);
    settings.maxW = val;
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    const old = run.logs.slice();
    run.logs = new _LogRingBuffer(cap);
    run.logs.replace(old.slice(0, cap));
    _invalidateSettingsCache();
    await ctx.saveSettings();
    if (run.win && !run.win.isDestroyed()) run.win.webContents.send('status-update', { logs: run.logs.slice() });
    return { ok: true };
  },
  async 'set-compress-level'(data) {
    const val = _numSetting(data);
    if (val && val.ok === false) return val;
    C.setCompressLevel(val);
    settings.compressLevel = val;
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    _invalidateSettingsCache(); await ctx.saveSettings();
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
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-custom-model-id'(data) {
    const modelId = data?.modelId || '';
    // [SSRF] Validate endpoint BEFORE persisting (mirrors set-custom-endpoint): only persist the
    // model id after (re-)validation passes; an empty modelId is the clear semantics and allowed.
    const valid = await C.setCustomConfig(settings.customEndpoint, modelId);
    if (!valid && modelId) return { ok: false, reason: 'invalid_endpoint' };
    settings.customModel = modelId;
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'toggle-allow-local-dev'(data) {
    const enable = data?.enable === true;
    // [17] Main-process native confirmation: when enabling local-dev, show dialog to prevent SSRF bypass.
    // This check uses win state only — NOT renderer-passed flags — to prevent XSS bypass.
    // The renderer no longer has an IPC command to directly set this flag (CMD_WHITELIST removed).
    if (enable && run.win && !run.win.isDestroyed()) {
      const confirmResult = await dialog.showMessageBox(run.win, {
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
    _invalidateSettingsCache(); await ctx.saveSettings();
    return { ok: true };
  },
  async 'set-export-prefix'(data) {
    if (!data || typeof data.prefix !== 'string') return { ok: false, reason: 'invalid_prefix' };
    const clean = _sanitizeExportPrefix(data.prefix);
    if (!clean) return { ok: false, reason: 'invalid_prefix' };
    settings.exportFilenamePrefix = clean;
    await ctx.saveSettings();
    _invalidateSettingsCache();
    return { ok: true };
  },

  };
};
