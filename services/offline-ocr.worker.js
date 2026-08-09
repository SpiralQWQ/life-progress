// offline-ocr.worker.js — worker_threads 工作线程：独立线程内执行 PaddleOCR ONNX 推理
//
// 由 services/offline-ocr.js 的 runOcr() spawn；workerData = { modelDir }。
// 职责：加载 onnxruntime（node 原生优先 / web WASM 回退）→ 加载 det/cls/rec 三个
// ONNX 会话 + 字符表 → 对传入 PNG Buffer 执行 检测→裁剪→方向→识别 管线，把文字行
// 回传主线程。任何一步失败都回传 {ok:false, reason, message}，绝不 throw 出 worker
// （未捕获异常会让主线程的 Promise 走 error 事件兜底，但尽量在内部收敛）。
//
// 说明：运行时/模型均为按需安装（P3 默认不预装），本 worker 在缺失时快速回传
// runtime_missing / model_missing，保证主流程不卡顿。

'use strict';
var path = require('path');
var fs = require('fs');
var zlib = require('zlib');

var parentPort = null;
var workerData = null;
try { parentPort = require('worker_threads').parentPort; workerData = require('worker_threads').workerData; } catch (e) { parentPort = null; }

// ── 运行时：onnxruntime-node（原生）→ onnxruntime-web（WASM） ──
// rtName 记录实际加载的运行时，决定 executionProviders（node 用 cpu；web 用 wasm）。
var rt = null;
var rtName = '';
try { rt = require('onnxruntime-node'); rtName = 'node'; } catch (e) { rt = null; }
if (!rt || !rt.InferenceSession) {
  try { rt = require('onnxruntime-web'); rtName = 'web'; } catch (e) { rt = null; }
}
if (rt && !rt.InferenceSession) rt = null;
function _execProviders() {
  if (rtName === 'node') return ['cpu'];
  if (rtName === 'web') return ['wasm', 'cpu'];
  // 兜底：rtName 为空（onnxruntime-node/web 均加载失败）时返回 cpu 默认值
  console.warn('[offline-ocr] _execProviders: unexpected rtName="' + rtName + '", fallback to cpu');
  return ['cpu'];
}

var modelDir = (workerData && typeof workerData.modelDir === 'string') ? workerData.modelDir : '';
var DET_FILE = 'ch_PP-OCRv4_det_infer.onnx';
var REC_FILE = 'ch_PP-OCRv4_rec_infer.onnx';
var CLS_FILE = 'ch_ppocr_mobile_v2.0_cls_infer.onnx';
var DICT_FILE = 'ppocr_keys_v1.txt';

// ── 简易 PNG 解码（支持 8-bit 灰度/RGB/RGBA/灰Alpha，非隔行；隔行返回错误） ──
function _decodePng(buf) {
  var sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  if (!buf || buf.length < 24) throw new Error('非PNG文件');
  for (var si = 0; si < 8; si++) { if (buf[si] !== sig[si]) throw new Error('非PNG文件'); }
  var width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  var idat = [];
  var idatLen = 0;
  var MAX_IDAT = 64 * 1024 * 1024; // IDAT 压缩数据总长上限（防解压炸弹内存膨胀）
  var pos = 8;
  while (pos + 8 <= buf.length) {
    var len = buf.readUInt32BE(pos);
    // 块长必须完整落在缓冲区内，否则视为损坏/截断，直接报错而非把截断数据送入 inflateSync
    if (pos + 8 + len > buf.length) throw new Error('PNG 块长越界');
    var type = buf.toString('ascii', pos + 4, pos + 8);
    var data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') {
      idatLen += len;
      if (idatLen > MAX_IDAT) throw new Error('PNG 过大');
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (!width || !height) throw new Error('PNG 缺 IHDR');
  if (interlace !== 0) throw new Error('PNG 隔行暂不支持');
  if (bitDepth !== 8) throw new Error('PNG 位深暂仅支持 8-bit');
  // bytes per pixel（8-bit）：0=灰(1) 2=RGB(3) 4=灰+Alpha(2) 6=RGBA(4)
  var bpp = 0;
  if (colorType === 0) bpp = 1;
  else if (colorType === 2) bpp = 3;
  else if (colorType === 4) bpp = 2;
  else if (colorType === 6) bpp = 4;
  else throw new Error('PNG 颜色类型暂不支持: ' + String(colorType));
  if (!idat.length) throw new Error('PNG 缺 IDAT');
  var raw = zlib.inflateSync(Buffer.concat(idat));
  var stride = width * bpp;
  var out = new Uint8Array(width * height * 4);
  var prev = new Uint8Array(stride);
  var posR = 0;
  for (var y = 0; y < height; y++) {
    if (posR + stride + 1 > raw.length) throw new Error('PNG 数据不完整');
    var filterType = raw[posR]; posR++;
    var row = raw.subarray(posR, posR + stride); posR += stride;
    var recon = new Uint8Array(stride);
    var x;
    for (x = 0; x < stride; x++) {
      var a = (x >= bpp) ? recon[x - bpp] : 0;
      var b = prev[x];
      var c = (x >= bpp) ? prev[x - bpp] : 0;
      var v = row[x];
      if (filterType === 0) recon[x] = v;
      else if (filterType === 1) recon[x] = (v + a) & 0xFF;
      else if (filterType === 2) recon[x] = (v + b) & 0xFF;
      else if (filterType === 3) recon[x] = (v + ((a + b) >> 1)) & 0xFF;
      else if (filterType === 4) {
        var p = a + b - c;
        var pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        var pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        recon[x] = (v + pr) & 0xFF;
      } else throw new Error('PNG 过滤器类型非法: ' + String(filterType));
    }
    var rowOut = y * width * 4;
    var j = 0;
    for (x = 0; x < width; x++) {
      if (colorType === 0) { out[rowOut + x * 4] = recon[j]; out[rowOut + x * 4 + 1] = recon[j]; out[rowOut + x * 4 + 2] = recon[j]; out[rowOut + x * 4 + 3] = 255; j += 1; }
      else if (colorType === 4) { out[rowOut + x * 4] = recon[j]; out[rowOut + x * 4 + 1] = recon[j]; out[rowOut + x * 4 + 2] = recon[j]; out[rowOut + x * 4 + 3] = recon[j + 1]; j += 2; }
      else if (colorType === 2) { out[rowOut + x * 4] = recon[j]; out[rowOut + x * 4 + 1] = recon[j + 1]; out[rowOut + x * 4 + 2] = recon[j + 2]; out[rowOut + x * 4 + 3] = 255; j += 3; }
      else { out[rowOut + x * 4] = recon[j]; out[rowOut + x * 4 + 1] = recon[j + 1]; out[rowOut + x * 4 + 2] = recon[j + 2]; out[rowOut + x * 4 + 3] = recon[j + 3]; j += 4; }
    }
    prev.set(recon);
  }
  return { width: width, height: height, rgba: out };
}

// ── 双线性缩放 RGBA → RGBA（目标 w×h） ──
function _resizeRgba(rgba, sw, sh, tw, th) {
  var out = new Uint8Array(tw * th * 4);
  for (var y = 0; y < th; y++) {
    var sy = (y + 0.5) * sh / th - 0.5; if (sy < 0) sy = 0; if (sy > sh - 1) sy = sh - 1;
    var y0 = Math.floor(sy), y1 = Math.min(y0 + 1, sh - 1);
    var fy = sy - y0;
    for (var x = 0; x < tw; x++) {
      var sx = (x + 0.5) * sw / tw - 0.5; if (sx < 0) sx = 0; if (sx > sw - 1) sx = sw - 1;
      var x0 = Math.floor(sx), x1 = Math.min(x0 + 1, sw - 1);
      var fx = sx - x0;
      for (var c = 0; c < 4; c++) {
        var v = rgba[(y0 * sw + x0) * 4 + c] * (1 - fx) * (1 - fy)
              + rgba[(y0 * sw + x1) * 4 + c] * fx * (1 - fy)
              + rgba[(y1 * sw + x0) * 4 + c] * (1 - fx) * fy
              + rgba[(y1 * sw + x1) * 4 + c] * fx * fy;
        out[(y * tw + x) * 4 + c] = v;
      }
    }
  }
  return out;
}

// ── RGBA → 归一化 CHW float32（RGB 通道，mean/std 入参） ──
function _rgbaToNormalizedFloat(rgba, w, h, mean, std) {
  var arr = new Float32Array(3 * h * w);
  var i = 0;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var p = (y * w + x) * 4;
      arr[i] = (rgba[p] / 255 - mean[0]) / std[0]; i++;
      arr[i] = (rgba[p + 1] / 255 - mean[1]) / std[1]; i++;
      arr[i] = (rgba[p + 2] / 255 - mean[2]) / std[2]; i++;
    }
  }
  return arr;
}

// 从 onnxruntime 会话元数据读取某输入的维度 [n,c,h,w]；拿不到/动态返回 null
function _fixedInputDims(session, name) {
  try {
    var meta = session.inputMetadata;
    if (!meta || typeof meta.get !== 'function') return null;
    var dims = meta.get(name);
    if (!dims || !Array.isArray(dims.dimensions)) return null;
    var d = dims.dimensions.slice();
    for (var i = 0; i < d.length; i++) { if (!d[i] || d[i] < 0) return null; }
    return d;
  } catch (e) { return null; }
}

// 旋转 180°（RGBA 原地）
function _rotate180(rgba, w, h) {
  var out = new Uint8Array(rgba.length);
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var src = (y * w + x) * 4;
      var dst = ((h - 1 - y) * w + (w - 1 - x)) * 4;
      out[dst] = rgba[src]; out[dst + 1] = rgba[src + 1]; out[dst + 2] = rgba[src + 2]; out[dst + 3] = rgba[src + 3];
    }
  }
  return out;
}

// det 输出概率图 → 连通域 → 文本框列表（简化 DB 后处理）
function _boxesFromMask(prob, H, W, thresh) {
  var mask = new Uint8Array(H * W);
  var boxCount = 0;
  for (var i = 0; i < H * W; i++) {
    var p = prob[i];
    if (p >= thresh) { mask[i] = 1; boxCount++; }
  }
  if (boxCount < 3) return [];
  var visited = new Uint8Array(H * W);
  var boxes = [];
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var idx = y * W + x;
      if (mask[idx] !== 1 || visited[idx]) continue;
      // BFS 8 邻域
      var stack = [idx];
      visited[idx] = 1;
      var minX = x, maxX = x, minY = y, maxY = y;
      var count = 0;
      while (stack.length) {
        var cur = stack.pop();
        var cx = cur % W, cy = (cur - cx) / W;
        count++;
        if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
        for (var dy = -1; dy <= 1; dy++) {
          for (var dx = -1; dx <= 1; dx++) {
            var nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            var nIdx = ny * W + nx;
            if (mask[nIdx] === 1 && visited[nIdx] !== 1) { visited[nIdx] = 1; stack.push(nIdx); }
          }
        }
      }
      if (count >= 3) {
        boxes.push({ x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 });
      }
    }
  }
  return boxes;
}

// 读取字符表：每行一个字符。PaddleOCR 约定：rec 输出 label 0 = CTC blank，
// label i（i>=1）→ dict[i-1]。dict[0] 常为占位空行，按内容取即可。
function _loadDict(dir) {
  var p = path.join(dir, DICT_FILE);
  var raw = fs.readFileSync(p, 'utf-8');
  var lines = raw.split(/\r?\n/);
  var dict = [];
  for (var i = 0; i < lines.length; i++) {
    var s = lines[i].replace(/\r$/, '');
    if (s === '' && i === 0) { dict.push(''); continue; } // 首行占位 blank
    if (s !== '') dict.push(s);
  }
  return dict;
}

// 启动：加载会话（executionProviders 随实际运行时自适应）
function _loadSessions(dir) {
  var sessions = {};
  sessions.det = null; sessions.cls = null; sessions.rec = null;
  var detP = path.join(dir, DET_FILE);
  var recP = path.join(dir, REC_FILE);
  var clsP = path.join(dir, CLS_FILE);
  var eps = _execProviders();
  sessions.det = rt.InferenceSession.createSync(detP, { executionProviders: eps });
  sessions.rec = rt.InferenceSession.createSync(recP, { executionProviders: eps });
  try { if (fs.existsSync(clsP)) sessions.cls = rt.InferenceSession.createSync(clsP, { executionProviders: eps }); } catch (e) { sessions.cls = null; }
  sessions.dict = _loadDict(dir);
  return sessions;
}

// 构造某个推理模型的输入 feed：
//  - 模型为固定输入维度（全为正）→ 精确 resize 到该维度，Tensor 用固定形状；
//  - 模型为动态输入（含 -1/0）→ 按默认 H/W resize，Tensor 用实际形状。
// 返回 { feed, H, W }，H/W 供概率图尺寸与坐标回映使用。
function _feedFor(session, inputName, rgba, sw, sh, defH, defW, mean, std) {
  var fixed = _fixedInputDims(session, inputName);
  var H = (fixed && fixed.length >= 4) ? fixed[2] : defH;
  var W = (fixed && fixed.length >= 4) ? fixed[3] : defW;
  var r = _resizeRgba(rgba, sw, sh, W, H);
  var t = _rgbaToNormalizedFloat(r, W, H, mean, std);
  var f = {};
  f[inputName] = new rt.Tensor('float32', t, [1, 3, H, W]);
  return { feed: f, H: H, W: W };
}

// 主识别流程
function _runPipeline(buf) {
  var img = _decodePng(buf);
  var sw = img.width, sh = img.height;
  var rgba = img.rgba;

  // det 推理（检测限长 640，H/W 对齐 32；固定输入则精确 resize）
  var detInput = sessions.det.inputNames[0];
  var detOut = sessions.det.outputNames[0];
  var detScale = 640 / Math.max(sw, sh);
  var detH = Math.max(2, Math.round(sh * detScale / 32) * 32);
  var detW = Math.max(2, Math.round(sw * detScale / 32) * 32);
  var detFeed = _feedFor(sessions.det, detInput, rgba, sw, sh, detH, detW, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]);
  var detRes = sessions.det.runSync(detFeed.feed);
  var probOut = detRes[detOut] || Object.values(detRes)[0];
  var probData = probOut.data || probOut;
  var probH = detFeed.H, probW = detFeed.W;
  var probs = new Float32Array(probData.buffer, probData.byteOffset, probData.length);

  var boxes = _boxesFromMask(probs, probH, probW, 0.3);
  if (!boxes.length) return { ok: true, text: '', lines: [] };

  // 尺寸回映到原图
  var scaleX = sw / probW, scaleY = sh / probH;
  var pad = 2;
  var regions = [];
  for (var bi = 0; bi < boxes.length; bi++) {
    var b = boxes[bi];
    var x0 = Math.max(0, Math.floor(b.x0 * scaleX) - pad);
    var y0 = Math.max(0, Math.floor(b.y0 * scaleY) - pad);
    var x1 = Math.min(sw, Math.ceil(b.x1 * scaleX) + pad);
    var y1 = Math.min(sh, Math.ceil(b.y1 * scaleY) + pad);
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    regions.push({ x0: x0, y0: y0, x1: x1, y1: y1, yc: (y0 + y1) / 2 });
  }
  // 按 y 中心行序，再按 x 排序（简单版：y 主 x 次）
  regions.sort(function (a, b2) { return (a.yc - b2.yc) || (a.x0 - b2.x0); });

  var lines = [];
  for (var ri = 0; ri < regions.length; ri++) {
    var rg = regions[ri];
    var cw = rg.x1 - rg.x0, ch = rg.y1 - rg.y0;
    var crop = new Uint8Array(cw * ch * 4);
    for (var yy = 0; yy < ch; yy++) {
      var srcRow = (rg.y0 + yy) * sw;
      var dstRow = yy * cw;
      for (var xx = 0; xx < cw; xx++) {
        var sp = (srcRow + rg.x0 + xx) * 4;
        var dp = (dstRow + xx) * 4;
        crop[dp] = rgba[sp]; crop[dp + 1] = rgba[sp + 1]; crop[dp + 2] = rgba[sp + 2]; crop[dp + 3] = rgba[sp + 3];
      }
    }
    // cls 方向校正（可选，模型固定输入则精确 resize；失败不阻断）
    if (sessions.cls) {
      try {
        var clsInput = sessions.cls.inputNames[0];
        var clsOut = sessions.cls.outputNames[0];
        var clsFeed = _feedFor(sessions.cls, clsInput, crop, cw, ch, 48, 192, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]);
        var clsRes = sessions.cls.runSync(clsFeed.feed);
        var clsData = clsRes[clsOut] ? (clsRes[clsOut].data || clsRes[clsOut]) : null;
        if (clsData && clsData[0] < clsData[1]) { crop = _rotate180(crop, cw, ch); }
      } catch (e) { /* cls 失败不阻断 */ }
    }
    // rec 识别（高 32，宽按比例 ≤640；固定输入则精确 resize）
    var recText = '';
    try {
      var recInput = sessions.rec.inputNames[0];
      var recOut = sessions.rec.outputNames[0];
      var recFeed = _feedFor(sessions.rec, recInput, crop, cw, ch, 32, 640, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]);
      var recRes = sessions.rec.runSync(recFeed.feed);
      var recDataArr = recRes[recOut] || Object.values(recRes)[0];
      var recFlat = recDataArr.data || recDataArr;
      var clsCount = sessions.dict.length + 1; // label 0=blank，其余 = dict[i-1]
      // 帧数 = Math.floor(总长 / clsCount)：丢弃不足一帧的尾部，避免 Math.round 在
      // 最后一帧数据不足时越界读（recFlat[base+c2] 为 undefined）或漏取字符。
      var frames = Math.floor(recFlat.length / clsCount);
      var text = '';
      var prevL = -1;
      for (var t = 0; t < frames; t++) {
        var base = t * clsCount;
        var bestL = 0, bestV = -Infinity;
        for (var c2 = 0; c2 < clsCount; c2++) {
          var idx = base + c2;
          if (idx >= recFlat.length) break; // 防御：尾部帧数据不足时截断读取
          var v2 = recFlat[idx];
          if (v2 > bestV) { bestV = v2; bestL = c2; }
        }
        if (bestL === 0) { prevL = 0; continue; }
        if (bestL === prevL) continue;
        prevL = bestL;
        var c3 = (bestL - 1 < sessions.dict.length) ? sessions.dict[bestL - 1] : '';
        if (c3) text += c3;
      }
      recText = text;
    } catch (e) { recText = ''; }
    if (recText) lines.push(recText);
  }
  return { ok: true, text: lines.join(' '), lines: lines };
}

var sessions = null;
var initError = null;

function _ensureInit() {
  if (sessions) return { ok: true };
  if (initError) return { ok: false, reason: 'init_failed', message: initError };
  try {
    sessions = _loadSessions(modelDir);
    return { ok: true };
  } catch (e) {
    initError = String(e && e.message ? e.message : e);
    return { ok: false, reason: 'init_failed', message: initError };
  }
}

function _handleRun(buf) {
  if (!rt) {
    parentPort.postMessage({ ok: false, reason: 'runtime_missing', message: 'onnxruntime 未安装' });
    return;
  }
  if (!modelDir) {
    parentPort.postMessage({ ok: false, reason: 'model_missing', message: '模型目录未指定' });
    return;
  }
  var check = _checkFiles();
  if (!check.ok) {
    parentPort.postMessage({ ok: false, reason: 'model_missing', message: check.message });
    return;
  }
  var init = _ensureInit();
  if (!init.ok) {
    parentPort.postMessage({ ok: false, reason: init.reason || 'init_failed', message: init.message });
    return;
  }
  try {
    var result = _runPipeline(buf);
    parentPort.postMessage(result);
  } catch (e) {
    parentPort.postMessage({ ok: false, reason: 'infer_failed', message: String(e && e.message ? e.message : e) });
  }
}

function _checkFiles() {
  var need = [DET_FILE, REC_FILE, DICT_FILE];
  var missing = [];
  for (var i = 0; i < need.length; i++) {
    try { if (!fs.existsSync(path.join(modelDir, need[i]))) missing.push(need[i]); } catch (e) { missing.push(need[i]); }
  }
  if (missing.length) return { ok: false, message: '模型缺失: ' + missing.join(', ') };
  return { ok: true };
}

if (parentPort) {
  parentPort.on('message', function (msg) {
    if (msg && msg.type === 'run') {
      try { _handleRun(msg.buf); } catch (e) {
        parentPort.postMessage({ ok: false, reason: 'worker_error', message: String(e && e.message ? e.message : e) });
      }
    } else if (msg && msg.type === 'status') {
      var st = { ok: true, runtimeAvailable: !!rt, runtimeName: rt ? 'onnxruntime' : '', modelReady: false, missing: [] };
      if (modelDir) {
        var ck = _checkFiles();
        st.modelReady = ck.ok;
        st.missing = ck.ok ? [] : (ck.message || '').split(',').map(function (s) { return s.trim(); });
      }
      parentPort.postMessage({ ok: true, type: 'status', status: st });
    }
  });
  // 启动即预加载 ONNX 会话：把「模型初始化耗时」从单次请求超时中剥离。init 完成
  // （无论成败）都回传 ready 事件；主进程收到 ready 后才为请求武装单次推理超时
  // （OCR_TIMEOUT_MS），避免慢机器上模型加载超过该值被误判为卡死 → 误杀 worker →
  // 重建又重载模型的死循环。_ensureInit 在 worker 线程内同步执行，不阻塞主进程。
  var initRes;
  if (!rt) {
    initRes = { ok: false, reason: 'runtime_missing', message: 'onnxruntime 未安装' };
  } else {
    initRes = _ensureInit();
  }
  parentPort.postMessage({ type: 'ready', ok: initRes.ok, reason: initRes.reason || 'init_failed', message: initRes.message || '' });
}
