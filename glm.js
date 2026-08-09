// GLM API client — vision analysis + text generation
const C = require('./config');

const fsp = require('fs').promises;
const { _sanitizeError } = require('./services/helpers');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// PNG 文件魔数（8 字节固定签名），用于 readFile 分支的类型校验
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

// 错误信息截断长度：返回/抛出的 GLM 错误片段统一限长，避免 UI 展示被超长响应刷屏
const ERROR_MSG_MAX = 100; // analyze 返回消息 / glmText 非JSON警告 的错误片段上限
const TEST_ERR_MAX  = 80;  // glmText 抛错 / testAPIConnection 测试 的错误片段上限

// 重定向次数上限：_fetchWithAuth 手动跟随重定向链的最大跳数，超出即按 SSRF 防护抛错
const MAX_REDIRECTS = 5;

// ── 共享 fetch 封装：统一 AbortController + Authorization header ──
// apiKey can be a string (from external callers) or Buffer (from C.getGLM_Api_Key()).
// Buffer references are zeroed (.fill(0)) after the header string is consumed to minimize
// key-as-string lifetime in the V8 heap.
async function _fetchWithAuth(url, body, timeout, apiKey) {
  // Compute the auth material ONCE up front so a redirected request reuses the same
  // header, AND so the key Buffer is created BEFORE any guard that can throw. If the
  // empty-endpoint / SSRF guard below throws on an early path, a caller-supplied
  // Buffer must still reach the try/finally that zeroes it — computing keyBuf after
  // those guards would leave the key copy resident in the V8 heap. The key Buffer is
  // zeroed after the whole redirect chain completes — if it were zeroed after the
  // first hop, a redirected request would re-read an all-NUL Buffer and send a
  // garbage Authorization header.
  let bearerToken = '';
  let keyBuf = null; // non-null when we own a Buffer that must be zeroed
  if (apiKey instanceof Buffer) {
    bearerToken = apiKey.toString('utf-8');
    keyBuf = apiKey;
  } else if (apiKey) {
    bearerToken = apiKey; // string from external caller
  } else {
    keyBuf = C.getGLM_Api_Key();
    if (keyBuf instanceof Buffer) {
      bearerToken = keyBuf.toString('utf-8');
    }
  }
  try {
    // Empty-endpoint short-circuit: a custom provider with no configured endpoint must
    // never silently POST to GLM's domain (config.js GLM_API now returns '' for that
    // state instead of falling back to open.bigmodel.cn). Surface it as a clear,
    // non-retryable validation error (mirrors the empty-key guard below).
    if (!url) {
      const err = new Error('自定义端点未配置');
      err.name = 'GLMConfigError';
      throw err;
    }
    // Request-time SSRF guard: re-resolve + re-check the endpoint hostname on EVERY
    // request, not just at config-save time (config.js _validateEndpoint only runs on
    // save). Closes the DNS-rebinding / TTL-flip window where a validated hostname is
    // re-resolved to a private/reserved/cloud-metadata address between save and fetch.
    const v = await C.validateEndpointRuntime(url);
    if (!v.ok) {
      throw new Error('SSRF guard: endpoint blocked (' + (v.reason || 'invalid-url') + (v.host ? ': ' + v.host : '') + ')');
    }
    const originHost = v.host;
    // Eliminate the second DNS lookup (DNS-rebinding TOCTOU): the pinned dispatcher makes
    // the socket connect directly to the public IPs _validateEndpointRuntime already
    // resolved + validated, while the URL keeps the original hostname so the Host header
    // and TLS SNI (cert/fingerprint pinning) still validate against the hostname. Empty
    // v.resolved (IP literal / .local / allowLocalDev bypass) → null → plain fetch as before.
    const pinnedDispatcher = C.createPinnedAgent(originHost, v.resolved);
    // Empty-key short-circuit: never fire a request with an empty Bearer header —
    // that wastes quota/round-trips and surfaces as a cryptic 401 instead of a
    // clear "API Key 未配置" validation error. Non-retryable (GLMConfigError).
    if (!bearerToken) {
      const err = new Error('GLM API Key 未配置');
      err.name = 'GLMConfigError';
      throw err;
    }
    let redirects = 0;
    // drainBody: 排空响应体以归还连接池连接。提为循环外命名函数并在整个
    // 重定向链中复用同一个引用，避免每次迭代都重新创建闭包。
    const drainBody = async (r) => { try { return await r.arrayBuffer(); } catch (e) { return null; } };
    while (true) {
      const ac = new AbortController();
      const to = setTimeout(() => ac.abort(), timeout);
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + bearerToken },
          body: JSON.stringify(body),
          signal: ac.signal,
          redirect: 'manual',
          ...(pinnedDispatcher ? { dispatcher: pinnedDispatcher } : {}),
        });
        // Cap redirects to the already-validated origin host: a 3xx redirect to any
        // other host could point at a private/metadata address (SSRF via redirect).
        if (r.status >= 301 && r.status <= 308) {
          if (redirects >= MAX_REDIRECTS) { throw new Error('SSRF guard: redirect limit exceeded (' + MAX_REDIRECTS + ')'); }
          const loc = r.headers.get('location');
          await drainBody(r);
          if (!loc) throw new Error('SSRF guard: redirect without Location header');
          const ru = new URL(loc, url);
          // Block protocol downgrade: only https: is acceptable for a redirect target.
          if (ru.protocol !== 'https:') {
            throw new Error('SSRF guard: redirect to non-https blocked (' + ru.protocol + '//' + ru.host + ')');
          }
          const rh = ru.hostname.toLowerCase();
          // Exact origin-host match only: a subdomain suffix check (rh.endsWith('.' + originHost))
          // would accept ANY subdomain of the trusted API origin (e.g. evil.open.bigmodel.cn),
          // widening the trust boundary beyond what the provider redirect flow needs. If the
          // provider ever legitimately redirects to a fixed subdomain, add an explicit small allowlist.
          if (rh !== originHost) {
            throw new Error('SSRF guard: redirect to non-origin host blocked (' + rh + ')');
          }
          // Re-validate the redirect target at request time as well (defense in depth)
          const rv = await C.validateEndpointRuntime(ru.href);
          if (!rv.ok) {
            throw new Error('SSRF guard: redirect target blocked (' + (rv.reason || 'invalid') + ': ' + rh + ')');
          }
          url = ru.href;
          redirects++;
          continue;
        }
        return r;
      } finally { clearTimeout(to); }
    }
  } finally { if (keyBuf) keyBuf.fill(0); bearerToken = ''; }
}

// ── 通用重试封装：统一循环 + 退避 ──
async function _retryFetch(url, body, timeout, maxRetries, backoffFn) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const r = await _fetchWithAuth(url, body, timeout);
      if (r.ok) return { ok: true, response: r, attempts: i + 1, lastError: null };
      if (i === maxRetries - 1) return { ok: false, response: r, attempts: i + 1, lastError: null };
      // Non-final HTTP error (429/5xx): drain the body so undici returns the
      // connection to the pool before the retry backoff sleep. Without this,
      // sustained API errors leak every failed response and exhaust sockets
      // exactly when retries are needed most.
      await r.arrayBuffer().catch(() => null);
    } catch (e) {
      if (e.name === 'GLMConfigError') return { ok: false, response: null, attempts: i + 1, lastError: e };
      if (i === maxRetries - 1) return { ok: false, response: null, attempts: i + 1, lastError: e };
    }
    await sleep(backoffFn(i));
  }
  // Defensive-only: previously there was a trailing return here, but it was
  // unreachable — every path in the final loop iteration (ok / non-ok final /
  // GLMConfigError / other error) returns inside the loop, and all real callers
  // pass maxRetries >= 2. Removed as dead code.
}

async function analyze(fpath, buf) {
  // 截图画面分析 —— 读取图片 base64 后调用 GLM 识别用户活动
  // buf 重载：调用方已持有 Buffer（如 tick() 的 outBuf）时跳过二次 readFile 与 PNG 魔数校验，消除冗余读盘
  let b64;
  if (buf) {
    // 空 Buffer（如屏幕锁定/不可用导致 thumbnail 为空）不得跳过校验：
    // 否则会向 GLM 发送空 base64 浪费配额，且错误类型由 validation 变为 api。
    // 长度检查是 O(1) 内存判断，不违背"跳过 readFile 与魔数校验"的性能初衷。
    if (!buf.length) return { ok: false, type: 'validation', message: '非PNG文件' };
    b64 = buf.toString('base64');
  } else {
    const pngBuf = await fsp.readFile(fpath);
    if (pngBuf.length < PNG_MAGIC.length || !pngBuf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return { ok: false, type: 'validation', message: '非PNG文件' };
    b64 = pngBuf.toString('base64');
  }
  const body = { model: C.MODEL, ...C.GLM_ANALYZE_OPTIONS, messages: [{ role: 'user', content: [
    { type: 'text', text: '用5句简短中文总结屏幕中用户正在做什么。直接描述观察到的活动。不要加问候语。每句不超过30字。' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } }
  ] }] };
  const result = await _retryFetch(C.GLM_API, body, C.GLM_API_ABORT, C.GLM_ANALYZE_RETRIES, () => C.GLM_RETRY_BASE_MS);
  if (!result.ok) {
    if (result.lastError?.name === 'GLMConfigError') return { ok: false, type: 'validation', message: result.lastError.message || 'GLM API Key 未配置' };
    if (result.lastError?.name === 'AbortError') return { ok: false, type: 'timeout', message: 'GLM 超时' };
    if (result.response) {
      const t = await result.response.text().catch(() => '');
      return { ok: false, type: 'api', message: 'HTTP ' + result.response.status + ' ' + _sanitizeError(t).slice(0, ERROR_MSG_MAX) };
    }
    return { ok: false, type: 'network', message: _sanitizeError(result.lastError.message) };
  }
  let parsed;
  try { parsed = await result.response.json(); } catch (e) { return { ok: false, type: 'api', message: '非JSON响应' }; }
  // content 可能为字符串或块数组（BYO/OpenAI 兼容视觉端点 [{type:'text',text:...}]），需先规整再 trim
  const rawC = parsed.choices?.[0]?.message?.content;
  const text = typeof rawC === 'string' ? rawC.trim() : (Array.isArray(rawC) ? rawC.map(x => (typeof x === 'string' ? x : (x && x.text) || '')).join(' ').trim() : '');
  return text ? { ok: true, text } : { ok: false, type: 'api', message: '模型返回空' };
}

async function glmText(prompt, retries = C.GLM_TEXT_RETRIES) {
  const body = { model: C.MODEL, ...C.GLM_TEXT_OPTIONS, messages: [{ role: 'user', content: prompt }] };
  const result = await _retryFetch(C.GLM_API, body, C.SUMM_ABORT, retries, (i) => Math.pow(2, i) * C.GLM_RETRY_BASE_MS);
  if (!result.ok) {
    if (result.lastError) throw result.lastError;
    // HTTP-level error (429/5xx): drain the body and throw so callers (e.g.
    // summarizeBlock) don't persist a phantom ok:true '未知' summary and never
    // retry the block. Draining frees the connection before throwing.
    if (result.response) {
      const t = await result.response.text().catch(() => '');
      throw new Error('GLM HTTP ' + result.response.status + ' ' + _sanitizeError(t).slice(0, TEST_ERR_MAX));
    }
    return '';
  }
  try {
    const parsed = await result.response.json();
    return parsed.choices?.[0]?.message?.content?.trim() || '';
  } catch (e) {
    console.warn('[glmText] 非JSON响应:', _sanitizeError(e.message).slice(0, ERROR_MSG_MAX));
    return '';
  }
}

function validateSchema(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const arr = (k) => Array.isArray(obj[k]) ? obj[k].filter(x => typeof x === 'string') : [];
  const str = (s, d = '') => typeof obj[s] === 'string' ? obj[s] : d;
  const t3 = arr('top3');
  const top3 = t3.length ? t3 : arr('topThree');
  return {
    summary: str('summary'), top3,
    highlights: arr('highlights'), todos: arr('todos'), suggestions: arr('suggestions'), tips: str('tips'),
    project: str('project'), category: str('category'), description: str('description'), software: arr('software'),
  };
}

function _parseJSON(text) {
  try { return JSON.parse(text); } catch (e1) {
    console.warn('[glm._parseJSON] JSON parse failed:', _sanitizeError(e1.message).slice(0, 200));
  }
  const m = text.match(/\{[\s\S]*\}/); if (m) try { return JSON.parse(m[0]); } catch (e2) {
    console.warn('[glm._parseJSON] regex-extracted fragment parse failed:', _sanitizeError(e2.message).slice(0, 200));
  }
  return null;
}

function parseJSON(text) {
  const o = _parseJSON(text);
  if (!o) return null;
  const result = validateSchema(o);
  return result;
}
async function testAPIConnection(opts) {
  // 接受外部配置参数，用于保存前测试（不污染当前内存状态）
  const endpoint = opts?.endpoint || C.GLM_API;
  const model    = opts?.model    || C.MODEL;
  let keyBuf = null;
  let apiKey;
  if (opts?.apiKey) {
    apiKey = opts.apiKey; // string from external caller (e.g. IPC test)
  } else {
    // 直接持有 Buffer，避免 toString 产生不可清零的中间字符串副本；
    // 空判断用 length，仅在 _fetchWithAuth 内部构造一次可清零的 bearerToken
    keyBuf = C.getGLM_Api_Key();
  }
  if (!apiKey && !(keyBuf && keyBuf.length)) {
    if (keyBuf) keyBuf.fill(0);
    return { ok: false, message: 'API Key 为空' };
  }
  const body = { model, ...C.GLM_TEST_OPTIONS, messages: [{ role: 'user', content: '回复"ok"单词表示API正常' }] };
  // 自定义 API Key 测试时使用完整超时，默认 Key 测试则限制 15s 避免阻塞
  const timeout = opts?.apiKey ? C.GLM_API_ABORT : C.GLM_TEST_TIMEOUT_CAP_MS;
  try {
    const r = await _fetchWithAuth(endpoint, body, timeout, keyBuf || apiKey);
    if (!r.ok) { const t = await r.text().catch(() => ''); return { ok: false, message: 'HTTP ' + r.status + ' ' + _sanitizeError(t).slice(0, TEST_ERR_MAX) }; }
    return { ok: true, model: (await r.json()).model || model };
  } catch (e) {
    // 兜底清零：_fetchWithAuth 的 finally 已负责清零 keyBuf，但此处再保险一次，
    // 确保即使未来某条新路径绕过该 finally，调用方持有的 Buffer 副本也不会残留明文。
    if (keyBuf) keyBuf.fill(0);
    if (e.name === 'AbortError') return { ok: false, message: '连接超时（' + timeout / 1000 + 's）' };
    return { ok: false, message: _sanitizeError(e.message) };
  }
}

module.exports = { analyze, glmText, parseJSON, testAPIConnection };
