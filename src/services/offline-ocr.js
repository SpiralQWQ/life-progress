// offline-ocr.js — 可选离线 OCR（P3）：PaddleOCR → ONNX Runtime，worker 隔离执行
//
// 架构（借鉴 eSearch PaddleOCR→ONNX WASM 同栈思路，仅借鉴思路，非复制代码）：
//   - 云端优先：glm.js analyze() 失败时回退到本地离线 OCR（analyzeWithFallback），
//     两者并存：云端识别语义、离线识别屏幕文字。
//   - worker 隔离：runOcr() 把图片 Buffer 交给 worker_threads 工作线程做推理，
//     主进程事件循环不被阻塞；worker 内用 onnxruntime（优先 onnxruntime-node 原生，
//     回退 onnxruntime-web WASM）加载 PaddleOCR 三件套 ONNX 模型
//     （det 检测 + cls 方向 + rec 识别）。
//   - 模型按需下载：默认不预装；downloadModel() 从 PaddleOCR 官方模型仓库拉取
//     ONNX 模型文件到 <dataRoot>/ocr-models。模型文件为公开数据（Apache-2.0），
//     不含任何密钥/敏感信息。
//   - 容错铁律：运行时缺失 / 模型缺失 / 下载失败 / 推理失败一律返回
//     {ok:false, reason, message}，绝不 throw、绝不影响主流程。
//
// 模型目录：<dataRoot>/ocr-models = path.join(C.LOG_DETAIL_DIR, '..', 'ocr-models')
//   （与 manual-notes 同款「由既有 config getter 反推兄弟目录」，dataRoot 运行时
//     切换后自动跟随，绝不硬编码绝对路径。）
//
// 路径依赖：config getter 仅用 C.LOG_DETAIL_DIR（主任务规定的 ROOT/SUMM_DIR/
//   DIARY_DIR/LOG_DETAIL_DIR 之一）；其余一律 path.join 相对派生。

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const https = require('https');
const C = require('../config');
const helpers = require('./helpers');

// ── PaddleOCR 公开模型清单（P3 按需下载，默认不预装） ──
// 均为 PaddleOCR 官方公开分发的模型/字表（Apache-2.0），不含密钥。
// det = 文本检测，rec = 文本识别，cls = 方向分类，dict = 字符表。
// 每个模型支持多个候选下载地址（urls），下载器按顺序尝试：官方 ONNX 路径为主，
// 官方字表走 raw.githubusercontent；若官方 ONNX 路径暂不可达，UI 会清晰提示下载失败，
// 绝不崩溃（PaddleOCR 官方当前主要分发 .tar/safetensors，ONNX 由社区转换，地址可能漂移，
// 维护者可在此追加新的镜像候选即可）。
var MODEL_FILES = [
  { name: 'ch_PP-OCRv4_det_infer.onnx', urls: [
    'https://paddleocr.bj.bcebos.com/PP-OCRv4/chinese/ch_PP-OCRv4_det_infer.onnx'
  ]},
  { name: 'ch_PP-OCRv4_rec_infer.onnx', urls: [
    'https://paddleocr.bj.bcebos.com/PP-OCRv4/chinese/ch_PP-OCRv4_rec_infer.onnx'
  ]},
  { name: 'ch_ppocr_mobile_v2.0_cls_infer.onnx', urls: [
    'https://paddleocr.bj.bcebos.com/dygraph_v2.0/ch/ch_ppocr_mobile_v2.0_cls_infer.onnx'
  ]},
  { name: 'ppocr_keys_v1.txt', urls: [
    'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/ppocr_keys_v1.txt'
  ]},
];

// 单次离线 OCR 推理超时：超出按失败返回，避免拖慢截图主循环
var OCR_TIMEOUT_MS = 30000;
// 模型初始化超时（独立于单次推理超时）：worker 首次加载 ONNX 会话耗时可能远超
// OCR_TIMEOUT_MS（慢机器/WASM）。就绪前请求用此更宽松的超时，收到 ready 后才换成
// OCR_TIMEOUT_MS，避免模型加载耗时被误判为卡死 → 误杀 worker → 重建又重载模型。
var OCR_INIT_TIMEOUT_MS = 120000;
// 连续队首超时阈值：单个请求超时只失败该条目（worker 继续处理在途请求）；仅当
// 连续多次队首超时（worker 疑似楔死、结果永不到达）达到该阈值才终止重建，防止
// 黑屏与队列无限堆积。
var OCR_MAX_CONSECUTIVE_TIMEOUTS = 3;
// 队列容量上限：OCR 推理串行执行、单次最长 OCR_TIMEOUT_MS，突发并发（并行截图 +
// 手动测试）会无限堆积截图 Buffer 与待决条目；超上限的请求立即失败，防止内存无界增长。
var OCR_MAX_PENDING = 8;
// 模型下载单个文件超时
var DOWNLOAD_TIMEOUT_MS = 120000;
// 下载重定向最大跳数（SSRF 保守策略：协议 https + 域名白名单 + 精确路径三层校验）
var MAX_REDIRECTS = 5;
// 允许的下载域名（第一层：域名白名单，防下载逻辑被 SSRF 利用）
var _ALLOWED_DL_HOSTS = { 'paddleocr.bj.bcebos.com': true, 'raw.githubusercontent.com': true };
// 允许下载的精确 URL 集合（第二层：完整 origin+path 精确匹配，从 MODEL_FILES.urls 派生）。
// 仅域名白名单不足以防 SSRF——即使白名单域名被攻破/重定向漂移，攻击者也无法借其拉取任意路径；
// 路径级白名单与模型清单自动保持同步（维护者新增候选 URL 时无需另改白名单）。
var _ALLOWED_DL_URLS = null;
function _allowedDownloadUrlSet() {
  if (_ALLOWED_DL_URLS) return _ALLOWED_DL_URLS;
  var set = {};
  var urls = [];
  for (var i = 0; i < MODEL_FILES.length; i++) {
    var cands = (Array.isArray(MODEL_FILES[i].urls) && MODEL_FILES[i].urls.length) ? MODEL_FILES[i].urls : (MODEL_FILES[i].url ? [MODEL_FILES[i].url] : []);
    for (var j = 0; j < cands.length; j++) urls.push(cands[j]);
  }
  for (var k = 0; k < urls.length; k++) {
    try {
      var u = new URL(urls[k]);
      if (u.protocol === 'https:' && _ALLOWED_DL_HOSTS[u.hostname]) set[u.origin + u.pathname + u.search] = true;
    } catch (e) { /* 非法候选忽略，仅当存在合法候选时下载才放行 */ }
  }
  _ALLOWED_DL_URLS = set;
  return set;
}
// 下载目标三层校验：协议 https + 域名白名单 + 完整路径精确匹配。合法返回 true，绝不 throw。
function _allowedDownloadTarget(u) {
  if (!u || typeof u !== 'object') return false;
  if (u.protocol !== 'https:') return false;
  if (!_ALLOWED_DL_HOSTS[u.hostname]) return false;
  return _allowedDownloadUrlSet()[u.origin + u.pathname + u.search] === true;
}

function ocrModelsDir() {
  // 由 C.LOG_DETAIL_DIR 反推 <dataRoot>/ocr-models（兄弟目录，随 dataRoot 切换自动跟随）
  return path.join(C.LOG_DETAIL_DIR, '..', 'ocr-models');
}

function isEnabled() {
  // 离线 OCR 开关（config.js getter，缺失/非法一律回退 false）
  try { return !!(C && C.offlineOcrEnabled); } catch (e) { return false; }
}

// ── 就绪缓存：避免每次 runOcr() 都重新 require onnxruntime / stat 模型文件 ──
// _resolveRuntime() 依赖 require（未安装时每次 throw+re-catch 两次），进程内模块加载
// 结果恒定（npm 包不会在运行期被安装），故做进程级缓存；checkModel() 每次做 4 次磁盘
// stat，模型文件仅经 downloadModel/clearModels 变化，故按 modelDir 键 + 短 TTL
// （MODEL_CHECK_TTL_MS）缓存，目录切换（dataRoot 迁移）自动失效、下载/清理后显式失效。
// 由此 runOcr() 每次调用 getStatus() 由 require+stat 降为 O(1)——worker 已对运行时与
// 模型做过校验，无需每条截图反复探测。
var _runtimeCache = undefined;      // undefined=未求值；null=已求值且不可用
var _modelCheckDir = '';            // 缓存对应模型目录
var _modelCheckTs = 0;              // 缓存时间戳（ms）
var _modelCheckResult = null;       // 缓存 {modelReady, missing, modelDir}
var MODEL_CHECK_TTL_MS = 5000;

// 惰性解析 onnxruntime：优先 node（原生），回退 web（WASM）。
// 未安装时返回 null（绝不 throw）——调用方据此走「未就绪」路径。
function _resolveRuntime() {
  if (_runtimeCache !== undefined) return _runtimeCache;
  try {
    var rt = require('onnxruntime-node');
    if (rt && rt.InferenceSession) { _runtimeCache = { name: 'onnxruntime-node', api: rt }; return _runtimeCache; }
  } catch (e) { /* 未安装，尝试 WASM */ }
  try {
    var web = require('onnxruntime-web');
    if (web && web.InferenceSession) { _runtimeCache = { name: 'onnxruntime-web', api: web }; return _runtimeCache; }
  } catch (e) { /* 两者都未安装 */ }
  _runtimeCache = null;
  return null;
}

// 检查模型文件是否齐全：返回 { modelReady, missing: [文件名...] }
// 结果按 modelDir + 短 TTL 缓存；目录切换或 TTL 过期才重查，避免每次调用都做磁盘 stat。
function checkModel() {
  var dir = ocrModelsDir();
  var now = Date.now();
  if (_modelCheckDir === dir && (now - _modelCheckTs) < MODEL_CHECK_TTL_MS && _modelCheckResult) {
    return _modelCheckResult;
  }
  var missing = [];
  for (var i = 0; i < MODEL_FILES.length; i++) {
    var p = path.join(dir, MODEL_FILES[i].name);
    try {
      if (!fs.existsSync(p)) missing.push(MODEL_FILES[i].name);
    } catch (e) {
      missing.push(MODEL_FILES[i].name);
    }
  }
  _modelCheckDir = dir;
  _modelCheckTs = now;
  _modelCheckResult = { modelReady: missing.length === 0, missing: missing, modelDir: dir };
  return _modelCheckResult;
}

// 离线 OCR 完整状态：开关 / 运行时 / 模型齐备度。任何异常一律回退默认值，绝不 throw。
function getStatus() {
  var enabled = isEnabled();
  var rt = _resolveRuntime();
  var model = checkModel();
  var missing = Array.isArray(model.missing) ? model.missing.slice() : [];
  var message = '';
  if (!enabled) {
    message = '离线 OCR 未开启';
  } else if (!rt) {
    message = 'onnxruntime 未安装（npm i onnxruntime-node onnxruntime-web）';
  } else if (!model.modelReady) {
    message = 'OCR 模型缺失，请下载（缺 ' + missing.length + ' 个文件）';
  } else {
    message = '离线 OCR 就绪';
  }
  return {
    ok: true,
    enabled: enabled,
    runtimeAvailable: !!rt,
    runtimeName: rt ? rt.name : '',
    modelReady: model.modelReady,
    missingModels: missing,
    modelDir: model.modelDir,
    message: message
  };
}

// ── 单文件下载：https 流式拉取 → .tmp 原子改名；协议 https + 域名白名单 + 精确路径三层校验 ──
function _downloadFile(url, destPath) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(url); } catch (e) { reject(new Error('非法下载地址')); return; }
    if (!_allowedDownloadTarget(u)) { reject(new Error('下载地址未在白名单: ' + (u.hostname || 'unknown') + (u.pathname || ''))); return; }
    // 每写者唯一临时名（pid + 时间戳 + 随机后缀，与 _atomicWriteJson 同款方案）：
    // 并发下载同一模型（IPC + 重试）各自写/改名独立的 .tmp 文件，避免互写对方残留、
    // 破坏彼此 payload；fail()/成功后该精确 tmpPath 已被 unlink/rename 清理。
    var tmpPath = destPath + '.tmp.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2);
    var redirects = 0;
    var req = null;
    // 统一失败路径兜底：任何 reject 分支先清理残留 .tmp（rename 成功后 tmpPath 已不存在，
    // unlink 为 noop），避免多次失败在 ocr-models 目录累积临时文件、以及重试复用残留。
    function fail(err) {
      try { fs.unlink(tmpPath, function () {}); } catch (e) {}
      reject(err);
    }
    function attempt(href) {
      var ac = new AbortController();
      var to = setTimeout(function () { try { ac.abort(); } catch (e) {} }, DOWNLOAD_TIMEOUT_MS);
      req = https.get(href, { headers: { 'User-Agent': 'LifeProgress/offline-ocr' }, signal: ac.signal }, function (res) {
        if (res.statusCode >= 301 && res.statusCode <= 308 && res.headers.location) {
          if (redirects >= MAX_REDIRECTS) { clearTimeout(to); res.resume(); fail(new Error('重定向次数超限')); return; }
          var ru;
          try { ru = new URL(res.headers.location, href); } catch (e) { clearTimeout(to); res.resume(); fail(new Error('非法重定向地址')); return; }
          // 重定向目标同样走三层校验（协议 + 域名 + 精确路径），防止经重定向跳出白名单
          if (!_allowedDownloadTarget(ru)) { clearTimeout(to); res.resume(); fail(new Error('重定向目标未在白名单: ' + (ru.hostname || 'unknown') + (ru.pathname || ''))); return; }
          redirects++;
          clearTimeout(to);
          res.resume();
          attempt(ru.href);
          return;
        }
        if (res.statusCode !== 200) { clearTimeout(to); res.resume(); fail(new Error('HTTP ' + res.statusCode)); return; }
        var ws = fs.createWriteStream(tmpPath);
        res.pipe(ws);
        ws.on('finish', function () {
          ws.close(function () {
            clearTimeout(to);
            fs.rename(tmpPath, destPath, function (err) {
              if (err) { fail(err); return; }
              resolve(true);
            });
          });
        });
        ws.on('error', function (err) { clearTimeout(to); fail(err); });
        res.on('error', function (err) { clearTimeout(to); fail(err); });
      });
      req.on('error', function (err) {
        clearTimeout(to);
        // AbortError（超时）转成可读的中文错误
        if (err && err.name === 'AbortError') fail(new Error('下载超时'));
        else fail(err);
      });
    }
    attempt(u.href);
  });
}

// 按需下载全部模型文件到 <dataRoot>/ocr-models（幂等：已存在跳过）。
// opts.onProgress(name, ratio) 逐文件回调进度。任何失败仅记录到 results，不 throw。
async function downloadModel(opts) {
  var onProgress = (opts && typeof opts.onProgress === 'function') ? opts.onProgress : null;
  var dir = ocrModelsDir();
  try { await fsp.mkdir(dir, { recursive: true }); } catch (e) {
    return { ok: false, reason: 'mkdir_failed', message: helpers._sanitizeError(String(e && e.message ? e.message : e)) };
  }
  var results = [];
  var failed = [];
  for (var i = 0; i < MODEL_FILES.length; i++) {
    var mf = MODEL_FILES[i];
    var dest = path.join(dir, mf.name);
    try {
      if (fs.existsSync(dest)) {
        results.push({ name: mf.name, ok: true, skipped: true });
        if (onProgress) onProgress(mf.name, 1);
        continue;
      }
      // 逐个候选地址尝试：任一成功即完成；全部失败记录最后一条错误
      var cands = (Array.isArray(mf.urls) && mf.urls.length) ? mf.urls : (mf.url ? [mf.url] : []);
      var lastErr = null;
      var done = false;
      for (var ci = 0; ci < cands.length; ci++) {
        try { await _downloadFile(cands[ci], dest); done = true; break; }
        catch (e) { lastErr = e; }
      }
      if (!done) throw (lastErr || new Error('无可用下载地址'));
      results.push({ name: mf.name, ok: true });
      if (onProgress) onProgress(mf.name, 1);
    } catch (e) {
      failed.push(mf.name);
      results.push({ name: mf.name, ok: false, error: helpers._sanitizeError(String(e && e.message ? e.message : e)) });
    }
  }
  // 模型文件可能已变化：失效模型检查缓存，下次 getStatus()/runOcr() 按真实磁盘重查
  _modelCheckDir = '';
  _modelCheckTs = 0;
  _modelCheckResult = null;
  return { ok: failed.length === 0, results: results, failed: failed, modelDir: dir };
}

// 删除已下载的模型文件（P3：卸载离线 OCR 时清理磁盘）。
async function clearModels() {
  var dir = ocrModelsDir();
  var removed = 0;
  for (var i = 0; i < MODEL_FILES.length; i++) {
    var p = path.join(dir, MODEL_FILES[i].name);
    try { if (fs.existsSync(p)) { await fsp.unlink(p); removed++; } } catch (e) { /* 忽略单个失败 */ }
  }
  // 模型文件已删除：失效模型检查缓存
  _modelCheckDir = '';
  _modelCheckTs = 0;
  _modelCheckResult = null;
  return { ok: true, removed: removed };
}

// ── 常驻 worker：避免每次推理都重新 spawn + 重载 PaddleOCR ONNX 模型（秒级 CPU） ──
// 策略：维护单个长生命周期 Worker，惰性创建并按 modelDir 缓存；仅当 ocrModelsDir()
// 变化或 worker 意外退出时才重建。每次调用 postMessage({type:'run', buf})，返回结果
// 按 FIFO 顺序匹配（worker 内 runSync 串行执行、返回保序），绝不逐次 terminate；
// shutdownOcr() 在应用退出时统一 terminate 一次。
var _ocrWorker = null;      // 当前 Worker 实例（或 null）
var _ocrWorkerDir = '';     // 该 Worker 绑定的模型目录
var _ocrShutdown = false;   // 已进入关闭状态，禁止再创建 worker
var _ocrReady = false;      // 当前 worker 是否已回传 ready（模型初始化完成/失败）
var _ocrConsecutiveTimeouts = 0; // 连续队首超时计数（达阈值才判定楔死并重建）
var _pendingQueue = [];     // FIFO 待决 { resolve, timer, stale }，与 worker 返回顺序对齐

// worker 'message'：弹出队首待决并按结果 resolve；超时自决的 stale 项在队列中占位保序。
// ready 事件（模型初始化完成/失败）只更新就绪状态与超时排期，不弹出队首。
function _onOcrWorkerMessage(msg) {
  // 任何 message 都证明 worker 线程存活且在推进 → 重置连续超时计数
  _ocrConsecutiveTimeouts = 0;
  if (msg && msg.type === 'ready') {
    _ocrReady = true;
    if (msg.ok === true) {
      // 初始化完成：把初始化阶段排队的请求统一换成单次推理超时
      _armPendingTimers();
    } else {
      // 初始化失败（模型损坏/加载异常）：队中请求立即失败，不再干等超时；
      // worker 保留（initError 已缓存，后续请求会快速回传同样的错误）
      var fmsg = msg.message || 'OCR 模型初始化失败';
      var q = _pendingQueue; _pendingQueue = [];
      for (var i = 0; i < q.length; i++) {
        clearTimeout(q[i].timer);
        if (!q[i].stale) q[i].resolve({ ok: false, type: msg.reason || 'init_failed', message: fmsg });
      }
    }
    return;
  }
  var entry = _pendingQueue.shift();
  if (!entry) return;
  clearTimeout(entry.timer);
  if (entry.stale) return; // 该请求已超时自决，丢弃迟到的结果
  if (!msg || typeof msg !== 'object') { entry.resolve({ ok: false, type: 'worker_error', message: 'worker 无有效返回' }); return; }
  if (msg.ok === true) {
    entry.resolve({ ok: true, text: msg.text || '', lines: Array.isArray(msg.lines) ? msg.lines : [] });
  } else {
    entry.resolve({ ok: false, type: msg.reason || 'worker_error', message: msg.message || '离线 OCR 识别失败' });
  }
}

// 为队中所有未超时条目统一武装单次推理超时（ready 到达后调用：把初始化阶段排队的
// OCR_INIT_TIMEOUT_MS 计时换成 OCR_TIMEOUT_MS）
function _armPendingTimers() {
  for (var i = 0; i < _pendingQueue.length; i++) {
    var e = _pendingQueue[i];
    if (e.stale) continue;
    clearTimeout(e.timer);
    e.timer = _scheduleRequestTimeout(e);
  }
}

// 单条请求超时定时器（闭包捕获独立的 entry，避免循环 var 共享）
function _scheduleRequestTimeout(entry) {
  return setTimeout(function () { _onRequestTimeout(entry); }, OCR_TIMEOUT_MS);
}

// 单条请求超时：只让该条目失败（stale 占位保序），worker 继续处理在途请求；仅当
// 连续多次队首超时（worker 疑似楔死、结果永不到达）达到阈值才终止重建，避免单次
// 慢推理（大截图/CPU 密集 WASM）触发整仓重载模型的死循环。
function _onRequestTimeout(entry) {
  if (entry.stale) return;
  entry.stale = true; // 保序：对应响应到达时仍占队首，直接丢弃
  entry.resolve({ ok: false, type: 'timeout', message: '离线 OCR 超时' });
  _ocrConsecutiveTimeouts++;
  // 楔死判定：仅当 worker 已回传 ready（模型初始化完成/失败，进入稳态）且连续超时达阈值
  // 时才重建。每条 worker 消息都会清零 _ocrConsecutiveTimeouts，故达阈值 = 这些超时期间
  // worker 全程静默（真楔死）。初始化阶段（_ocrReady=false）的超时只失败该请求，绝不在
  // 模型加载中途杀线程 → 慢机器模型加载不会被误杀成重建循环。
  // 重建条件：本次超时条目恰为队首，或队首已是超时占位（stale 且未被响应弹出）——队首
  // stale 说明 worker 对首个请求已静默至少一个超时周期且永远不再回话，属真楔死。注意
  // 不能只判 _pendingQueue[0]===entry：队首超时后以 stale 占位永驻队首，后续新请求都排在
  // 其后、其超时永远不满足队首条件，会导致楔死永不重建（每请求都超时 30s 且无法恢复）。
  if (_ocrReady && _ocrConsecutiveTimeouts >= OCR_MAX_CONSECUTIVE_TIMEOUTS) {
    var head = _pendingQueue.length ? _pendingQueue[0] : null;
    if (head === entry || (head && head.stale)) {
      // 终止线程并重建：_onOcrWorkerFail 清空全部待决并按失败 resolve（消除卡死与队列
      // 无限堆积）；迟到回复因 _ocrWorker 已换代会被陈旧守卫丢弃，不会错配给后续条目。
      var w = _ocrWorker;
      _onOcrWorkerFail('worker_timeout', 'OCR 引擎超时卡死，已重启，请重试');
      if (w) { try { Promise.resolve(w.terminate()).catch(function () {}); } catch (e2) {} }
    }
  }
}

// worker 异常退出：清空全部待决（含定时器），重置常驻引用与就绪状态以便下次重建
function _onOcrWorkerFail(type, msg) {
  var q = _pendingQueue; _pendingQueue = [];
  for (var i = 0; i < q.length; i++) {
    clearTimeout(q[i].timer);
    if (!q[i].stale) q[i].resolve({ ok: false, type: type, message: msg });
  }
  _ocrWorker = null;
  _ocrWorkerDir = '';
  _ocrReady = false;
  _ocrConsecutiveTimeouts = 0;
}

// 惰性获取常驻 worker：目录未变且存活 → 复用；否则重建。失败返回 null（绝不 throw）。
function _ensureOcrWorker() {
  var dir = ocrModelsDir();
  if (_ocrWorker && _ocrWorkerDir === dir) return _ocrWorker;
  if (_ocrShutdown) return null;
  var Worker = null;
  try { Worker = require('worker_threads').Worker; } catch (e) { Worker = null; }
  if (!Worker) return null;
  // 旧常驻 worker（目录切换重建时仍存活）须显式 terminate，否则成为孤儿线程，继续占用
  // 已加载的 ONNX 模型内存直到进程退出（崩溃路径下 _ocrWorker 已被清空，此处为 null，no-op）。
  var oldWorker = _ocrWorker;
  // 重建前清空上一代 worker 遗留的未决请求：崩溃路径下队列已被 _onOcrWorkerFail
  // 清空（此处 no-op）；目录切换路径下旧 worker 仍存活、其请求还留在队首，而
  // 陈旧守卫会丢弃旧 worker 的迟到消息，若不清理，新 worker 的保序结果会与这些
  // 旧条目错位（串结果/新请求超时）。立即以「已取消」resolve，避免 30s 超时拖尾。
  if (_pendingQueue.length) {
    var oldQ = _pendingQueue; _pendingQueue = [];
    for (var i = 0; i < oldQ.length; i++) {
      clearTimeout(oldQ[i].timer);
      if (!oldQ[i].stale) oldQ[i].resolve({ ok: false, type: 'worker_replaced', message: 'OCR 引擎重建，请求已取消' });
    }
  }
  var w = null;
  try {
    w = new Worker(path.join(__dirname, 'offline-ocr.worker.js'), { workerData: { modelDir: dir } });
    w.unref(); // 常驻 worker 不阻塞进程退出；真正关闭由 shutdownOcr() 显式 terminate
  } catch (e) {
    if (oldWorker) { try { Promise.resolve(oldWorker.terminate()).catch(function () {}); } catch (e2) {} }
    _ocrWorker = null; _ocrWorkerDir = '';
    return null;
  }
  w.on('message', function (msg) {
    // 与 error/exit 相同的陈旧事件守卫：旧 worker 迟到的 message 不得弹走新
    // worker 队首的待决请求，否则会把旧 worker 的结果错配给新请求（丢真结果/串结果）。
    if (_ocrWorker !== w) return;
    _onOcrWorkerMessage(msg);
  });
  w.on('error', function (err) {
    // 仅当该 worker 仍是当前常驻 worker 时才清理；旧 worker 的迟到 error/exit
    // 事件不得误清新 worker 的待决队列，否则会丢掉有效 OCR 结果并泄漏 worker。
    if (_ocrWorker !== w) return;
    _onOcrWorkerFail('worker_error', helpers._sanitizeError(String(err && err.message ? err.message : err)));
  });
  w.on('exit', function (code) {
    if (_ocrWorker !== w) return; // 同上：忽略非当前 worker 的 exit 事件
    _onOcrWorkerFail('worker_exit', 'worker 意外退出（code ' + String(code) + '）');
  });
  _ocrWorker = w;
  _ocrWorkerDir = dir;
  // 新 worker 尚未就绪：就绪前请求走 OCR_INIT_TIMEOUT_MS，收到 ready 后才武装单次
  // 推理超时；同时清零上一代的连续超时计数。
  _ocrReady = false;
  _ocrConsecutiveTimeouts = 0;
  // 新 worker 已安装：旧 worker（若存活）的迟到 message/error/exit 已被上面的陈旧守卫
  // 丢弃，此处显式 terminate 回收其线程与模型内存（崩溃路径下 oldWorker 为 null，no-op）。
  if (oldWorker) { try { Promise.resolve(oldWorker.terminate()).catch(function () {}); } catch (e2) {} }
  return w;
}

// 离线 OCR 推理：复用常驻 worker_threads Worker 隔离执行（PaddleOCR 模型仅首次加载）。
// buf = PNG Buffer；返回 {ok, text, lines, type?, message?}。绝不 throw。
async function runOcr(buf) {
  if (!buf || !Buffer.isBuffer(buf) || !buf.length) {
    return { ok: false, type: 'validation', message: '空图片' };
  }
  if (!isEnabled()) {
    return { ok: false, type: 'disabled', message: '离线 OCR 未开启' };
  }
  var st = getStatus();
  if (!st.runtimeAvailable) {
    return { ok: false, type: 'runtime_missing', message: st.message };
  }
  if (!st.modelReady) {
    return { ok: false, type: 'model_missing', message: 'OCR 模型未下载，请先下载' };
  }
  var worker = _ensureOcrWorker();
  if (!worker) {
    return { ok: false, type: 'worker_unavailable', message: _ocrShutdown ? '离线 OCR 已关闭' : '当前环境不支持 worker_threads 或 spawn 失败' };
  }
  // 队列容量保护：每条待决都持有完整 PNG Buffer 且最长等待 OCR_TIMEOUT_MS，突发并发
  // 会无限堆积内存。超上限立即拒绝（busy），与 worker_replaced 取消路径同构，绝不入队/postMessage。
  if (_pendingQueue.length >= OCR_MAX_PENDING) {
    return { ok: false, type: 'busy', message: '离线 OCR 队列已满（最多 ' + OCR_MAX_PENDING + ' 条），请稍后重试' };
  }
  return new Promise(function (resolve) {
    var entry = { resolve: resolve, timer: null, stale: false };
    // 就绪后才武装单次推理超时 OCR_TIMEOUT_MS；就绪前的请求（首个请求触发 worker
    // 预加载 ONNX 会话）使用更宽松的 OCR_INIT_TIMEOUT_MS，慢机器上模型加载耗时
    // 不会被误判为卡死。ready 到达后 _armPendingTimers 会把仍在队的请求统一换成
    // OCR_TIMEOUT_MS。
    entry.timer = setTimeout(function () { _onRequestTimeout(entry); }, _ocrReady ? OCR_TIMEOUT_MS : OCR_INIT_TIMEOUT_MS);
    _pendingQueue.push(entry);
    try {
      worker.postMessage({ type: 'run', buf: buf });
    } catch (e) {
      var msg = helpers._sanitizeError(String(e && e.message ? e.message : e));
      entry.stale = true;
      clearTimeout(entry.timer);
      _onOcrWorkerFail('worker_error', msg);
      // 与超时楔死路径一致：_onOcrWorkerFail 已把 _ocrWorker 引用置空，但 worker
      // 线程本身可能仍存活（postMessage 抛错若因消息序列化失败，如 Buffer 过大），
      // 必须显式 terminate 回收线程与其已加载的 ONNX 模型内存；若 worker 已崩溃/
      // 终止则 terminate 为 no-op。否则残留孤儿 worker 线程直到进程退出（与本次
      // 资源泄漏修复目标同类的泄漏）。
      if (worker) { try { Promise.resolve(worker.terminate()).catch(function () {}); } catch (e2) {} }
      resolve({ ok: false, type: 'worker_error', message: msg });
    }
  });
}

// 应用退出时统一 terminate 常驻 worker（幂等，可重复调用）
function shutdownOcr() {
  _ocrShutdown = true;
  var w = _ocrWorker;
  _ocrWorker = null;
  _ocrWorkerDir = '';
  var q = _pendingQueue; _pendingQueue = [];
  for (var i = 0; i < q.length; i++) {
    clearTimeout(q[i].timer);
    if (!q[i].stale) q[i].resolve({ ok: false, type: 'worker_shutdown', message: '离线 OCR 已关闭' });
  }
  if (w) {
    try { w.terminate(); } catch (e) {}
  }
}

// 云端优先、离线回退：glm.js 语义识别失败 → 离线 OCR 文字识别。
// 仅当：① 云端失败；② 失败原因非「非PNG」（离线同样需要有效图片）；③ 离线开关开启。
async function analyzeWithFallback(fpath, buf) {
  var glm = null;
  try { glm = require('../glm'); } catch (e) { glm = null; }
  var cloud = null;
  if (glm && typeof glm.analyze === 'function') {
    try { cloud = await glm.analyze(fpath, buf); } catch (e) {
      cloud = { ok: false, type: 'cloud_error', message: helpers._sanitizeError(String(e && e.message ? e.message : e)) };
    }
  }
  if (cloud && cloud.ok) return cloud;
  // 非有效图片不降级：离线 OCR 同样无法处理空/非图片输入
  if (cloud && cloud.type === 'validation' && typeof cloud.message === 'string' && cloud.message.indexOf('非PNG') !== -1) {
    return cloud;
  }
  if (!isEnabled()) return cloud;
  var b = buf;
  if (!b && fpath) {
    try { b = await fsp.readFile(fpath); } catch (e) { b = null; }
  }
  if (!b) return cloud;
  var r = await runOcr(b);
  if (r && r.ok) {
    var prefix = r.text ? '[离线OCR] ' + r.text : '[离线OCR] 识别为空';
    return { ok: true, text: prefix, source: 'offline-ocr', lines: r.lines || [] };
  }
  // 离线失败时保留云端错误信息（不吞错，便于 UI 提示）
  return cloud;
}

module.exports = {
  ocrModelsDir: ocrModelsDir,
  isEnabled: isEnabled,
  getStatus: getStatus,
  checkModel: checkModel,
  downloadModel: downloadModel,
  clearModels: clearModels,
  runOcr: runOcr,
  shutdownOcr: shutdownOcr,
  analyzeWithFallback: analyzeWithFallback
};
