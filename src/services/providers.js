// providers.js — BYO-LLM 供应商列表管理（P3）：多供应商可配置面板
//
// 借鉴 AppFlowy BYO-LLM 面板 + Dayflow 本地/云端双模的「多供应商可配置」思路
// （只借鉴设计思想，不复制任何 GPL/AGPL 代码）：本地 Ollama / 云端 GLM / OpenAI
// 兼容端点可增删改，运行时仍复用既有 config.js 供应商机制
// （GLM_API / MODEL / getGLM_Api_Key）+ glm.js 管线，因此 services/qa.js 与
// 自动整理（summary.js 汇总 / organize-day）无需改动即自动跟随当前供应商；
// 默认供应商仍是 GLM（内置，不可删），不破坏现有行为。
//
// 职责边界（与 main.js 薄分发约定一致）：
//   - 本模块只做纯逻辑：归一化 / 类型感知 SSRF 校验 / 列表合并 / 运行时激活 / 删除回退。
//   - 密钥加解密 + settings.json 持久化由 main.js 负责（safeStorage/PBKDF2，
//     main.js 经 decryptFn 回调注入，本模块不 require('electron')）。
//   - 元数据注册表（_userProviders / _activeProviderId）驻留 config.js（单一真源，
//     随 exportConfig/importConfig 快照往返）；密钥永不明文落盘。
//
// 容错铁律：所有读取一律默认值回退、绝不 throw；路径/端点校验一律复用 config.js
// 既有 SSRF 防护（_validateEndpoint / _isPrivateIP / ALLOW_LOCAL_DEV 门禁）。

var C = require('../config');

// 用户可新增的供应商类型（glm/qwen 为内置，不可增删）
var USER_TYPES = ['openai', 'ollama'];

// 内置供应商（固定端点，兜底默认；密钥走既有 encryptedApiKey 单一存储）
function builtinProviders() {
  return [
    { id: 'glm', name: C.PROVIDERS.glm.name, type: 'glm', endpoint: C.PROVIDERS.glm.endpoint, model: C.PROVIDERS.glm.model },
    { id: 'qwen', name: C.PROVIDERS.qwen.name, type: 'qwen', endpoint: C.PROVIDERS.qwen.endpoint, model: C.PROVIDERS.qwen.model }
  ];
}

// 生成供应商唯一 id（时间戳 + 随机后缀）
function genId() {
  return 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

// 归一化渲染层传入的供应商记录（容错铁律：缺失/非法字段回退或 null，绝不 throw）
function normalize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
  var type = (typeof raw.type === 'string' ? raw.type.trim() : '').toLowerCase();
  if (type !== 'openai' && type !== 'ollama') return null;
  var endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim().slice(0, 500) : '';
  if (!name || !endpoint) return null;
  var model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 200) : '';
  // 缺模型（空串）→ 拒绝保存/激活：否则激活后 config.MODEL 返回 ''，glm.js 每次请求
  // 都会 POST model:""，UI 显示「已激活」但每次 GLM 调用必失败。
  if (!model) return null;
  return { name: name, type: type, endpoint: endpoint, model: model };
}

// 类型感知端点 SSRF 校验（复用既有防护）：
//   - https（OpenAI 兼容云端 / GLM 代理）：全量走 C.validateEndpoint（私网/元数据/DNS/allowLocalDev 门禁）。
//   - http（本地 Ollama 等明文）：仅放行本机/私网，且必须已启用并确认 allowLocalDev。
function validateEndpoint(type, endpoint) {
  try {
    if (!endpoint || typeof endpoint !== 'string') return { ok: false, reason: 'empty_endpoint' };
    var u;
    try { u = new URL(endpoint); } catch (e) { return { ok: false, reason: 'invalid_url' }; }
    var proto = u.protocol;
    if (proto === 'https:') {
      return C.validateEndpoint(endpoint, true).then(function (ok) {
        return ok ? { ok: true } : { ok: false, reason: 'ssrf_rejected' };
      });
    }
    if (proto === 'http:') {
      if (!C.ALLOW_LOCAL_DEV || !C.ALLOW_LOCAL_DEV_CONFIRMED) {
        return Promise.resolve({ ok: false, reason: 'local_dev_required' });
      }
      var h = u.hostname.toLowerCase();
      if (!C._isPrivateIP(h)) return Promise.resolve({ ok: false, reason: 'http_public_host' });
      return Promise.resolve({ ok: true, local: true });
    }
    return Promise.resolve({ ok: false, reason: 'non_http(s)' });
  } catch (e) {
    return Promise.resolve({ ok: false, reason: 'validate_error' });
  }
}

// 合并列表：内置 + 用户供应商（仅元数据，不含密钥）。keyPresence 由 main.js 计算。
function list(keyPresence) {
  var kp = keyPresence || {};
  var out = [];
  var builtins = builtinProviders();
  for (var i = 0; i < builtins.length; i++) {
    var b = builtins[i];
    out.push({
      id: b.id, name: b.name, type: b.type,
      endpoint: b.endpoint, model: b.model,
      builtin: true,
      hasKey: !!(kp[b.id]),
      active: (b.id === C.getActiveProviderId())
    });
  }
  var users = C.getUserProviders();
  for (var j = 0; j < users.length; j++) {
    var p = users[j];
    out.push({
      id: p.id, name: p.name, type: p.type,
      endpoint: p.endpoint, model: p.model || '',
      builtin: false,
      hasKey: !!(kp[p.id]),
      active: (p.id === C.getActiveProviderId())
    });
  }
  return out;
}

// 激活供应商为运行时当前供应商（复用既有 config 机制）：
//   - 内置 glm/qwen：固定端点 + 既有单一密钥存储（encryptedApiKey）。
//   - 用户供应商：映射到 'custom' 运行时（setProvider('custom', key) +
//     setCustomConfigRaw(endpoint, model)），GLM_API/MODEL/getGLM_Api_Key 直接复用。
// keyStr 由 main.js 解密后传入（明文仅驻留本调用栈）。
function activate(id, keyStr) {
  try {
    if (id === 'glm' || id === 'qwen') {
      C.setProvider(id, typeof keyStr === 'string' ? keyStr : '');
      C.setCustomConfigRaw('', '');
      C.setActiveProviderId(id);
      return { ok: true, active: id };
    }
    var rec = null;
    var users = C.getUserProviders();
    for (var i = 0; i < users.length; i++) if (users[i].id === id) { rec = users[i]; break; }
    if (!rec) return { ok: false, reason: 'provider_not_found' };
    // 端点缺失/非字符串（配置损坏或被手动改坏）→ 明确拒绝，避免运行时指向无效端点后
    // 底层 fetch 抛难排查的 TypeError，且不给调用方「已激活」假象
    if (!rec.endpoint || typeof rec.endpoint !== 'string') return { ok: false, reason: 'invalid_endpoint' };
    if (!keyStr) return { ok: false, reason: 'no_key' };
    C.setProvider('custom', keyStr);
    C.setCustomConfigRaw(rec.endpoint, rec.model);
    C.setActiveProviderId(id);
    return { ok: true, active: id };
  } catch (e) {
    return { ok: false, reason: 'activate_error' };
  }
}

// 保存/更新供应商：写入注册表；若 setDefault 或该供应商原为活动 → 一并激活。
// key 为已解密的新密钥（提供时）或已解密存量密钥（未提供时）；'' = 无密钥。
// 供应商列表先于激活结果持久化：即使激活失败（如无 Key），供应商仍保留在列表中，
// 由调用方展示激活失败原因（容错铁律，绝不 throw）。
function applySave(record, key, id, setDefault) {
  if (!record) return { ok: false, reason: 'invalid_provider' };
  var newId = (typeof id === 'string' && id) ? id : genId();
  var users = C.getUserProviders();
  var filtered = [];
  for (var i = 0; i < users.length; i++) if (users[i].id !== newId) filtered.push(users[i]);
  filtered.push({ id: newId, name: record.name, type: record.type, endpoint: record.endpoint, model: record.model || '' });
  C.setUserProviders(filtered);
  var wasActive = (C.getActiveProviderId() === newId);
  if (setDefault === true || wasActive) {
    var act = activate(newId, typeof key === 'string' ? key : '');
    if (!act.ok) return { ok: true, id: newId, activated: false, activationError: act.reason };
    return { ok: true, id: newId, activated: true };
  }
  return { ok: true, id: newId, activated: false };
}

// 删除供应商：从注册表移除；返回是否原为活动（main.js 据此回退内置 GLM 并重新激活）。
// 注意 wasActive 必须在移除前判定：getActiveProviderId() 对不存在的 id 回退 'glm'，
// 若在 setUserProviders 之后再查会把「活动供应商被删」误判为「非活动」。
function applyDelete(id) {
  var users = C.getUserProviders();
  var wasActive = (C.getActiveProviderId() === id);
  var filtered = [];
  for (var i = 0; i < users.length; i++) if (users[i].id !== id) filtered.push(users[i]);
  C.setUserProviders(filtered);
  return { ok: true, removed: true, wasActive: wasActive };
}

// 启动/导入恢复：按逻辑活动供应商恢复运行时。
// decrypt 为 main.js 注入的密钥解密回调（safeStorage/PBKDF2），本模块不依赖 electron。
function restoreActive(settings, decrypt) {
  try {
    var activeId = C.getActiveProviderId();
    if (activeId === 'glm' || activeId === 'qwen') {
      // 内置：保留持久化逻辑 id，显式恢复运行时供应商——不依赖 loadSettings 反推的
      // _provider 反写逻辑 id（否则持久化 qwen 选择会被静默改写为 glm）。
      // 内置 glm/qwen 共享 settings.encryptedApiKey 单一密钥，经 decrypt 回调解密。
      var builtinKey = (settings && settings.encryptedApiKey) ? decrypt(settings.encryptedApiKey) : '';
      if (activeId === 'qwen' && builtinKey) {
        // 持久化 qwen + 有 key → 显式恢复 qwen 运行时
        C.setProvider('qwen', builtinKey);
        C.setCustomConfigRaw('', '');
        C.setActiveProviderId('qwen');
        return { ok: true, active: 'qwen' };
      }
      if (activeId === 'qwen') {
        // 持久化 qwen 但 key 不可用（如备份恢复后需重输）→ 回退内置 GLM 并提示
        C.setProvider('glm', '');
        C.setCustomConfigRaw('', '');
        C.setActiveProviderId('glm');
        return { ok: false, reason: 'no_key' };
      }
      // activeId === 'glm'：显式恢复内置 GLM 运行时
      C.setProvider('glm', builtinKey);
      C.setCustomConfigRaw('', '');
      C.setActiveProviderId('glm');
      return { ok: true, active: 'glm' };
    }
    var rec = null;
    var users = C.getUserProviders();
    for (var i = 0; i < users.length; i++) if (users[i].id === activeId) { rec = users[i]; break; }
    if (!rec) {
      C.setActiveProviderId('glm');
      return { ok: false, reason: 'not_found' };
    }
    // 端点缺失/损坏 → 视为不可用，回退内置 GLM（与「无密钥回退」同语义），
    // 避免启动后运行时指向无效端点导致全部 LLM 调用静默失败
    if (!rec.endpoint || typeof rec.endpoint !== 'string') {
      C.setActiveProviderId('glm');
      return { ok: false, reason: 'invalid_endpoint' };
    }
    var blob = settings && settings.llmProviderKeys ? settings.llmProviderKeys[activeId] : null;
    var key = blob ? decrypt(blob) : '';
    if (!key) {
      // 无密钥（如备份恢复后需重输）：回退内置 GLM，避免运行时指向无效端点
      C.setProvider('glm', '');
      C.setCustomConfigRaw('', '');
      C.setActiveProviderId('glm');
      return { ok: false, reason: 'no_key' };
    }
    C.setProvider('custom', key);
    C.setCustomConfigRaw(rec.endpoint, rec.model);
    return { ok: true, active: activeId };
  } catch (e) {
    return { ok: false, reason: 'restore_error' };
  }
}

module.exports = {
  USER_TYPES: USER_TYPES.slice(),
  builtinProviders: builtinProviders,
  genId: genId,
  normalize: normalize,
  validateEndpoint: validateEndpoint,
  list: list,
  activate: activate,
  applySave: applySave,
  applyDelete: applyDelete,
  restoreActive: restoreActive
};
