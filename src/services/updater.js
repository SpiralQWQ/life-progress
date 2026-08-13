// services/updater.js — 自动更新 (P2)：electron-updater 集成
//
// 借鉴 Joplin 桌面版的 electron-updater 使用思路（仅借鉴模式，非复制代码）：
//   1) 主进程单例初始化 autoUpdater，autoDownload=false（下载需用户显式触发）；
//   2) 监听 checking-for-update / update-available / update-not-available /
//      download-progress / update-downloaded / error 事件，统一推送给渲染层；
//   3) 渲染层只负责展示状态与触发按钮，不做任何更新决策；
//   4) 无发布渠道 / 更新失败 / 下载文件校验不过 → 回退「前往 Releases 手动下载」。
//
// 容错铁律（与 helpers.js / theme.js / manual.js 一致）：
//   - 任何读取 / 事件处理 / 模块加载失败一律默认值回退，绝不 throw、绝不阻塞主流程；
//   - electron-updater 模块按需 lazy require，缺失时降级为「不支持 / 手动下载」；
//   - 所有状态字段对外输出前做类型归一化（非数字 → 0，非字符串 → ''）。
//
// 依赖：仅 require('electron') 与 require('electron-updater')（lazy）；
//       发布渠道信息读取 package.json build.publish（GitHub Releases 占位，用户可改）。

var _pkg = {};
try { _pkg = require('../../package.json'); } catch (e) { _pkg = {}; }

// ── 运行时状态（全部默认值回退）──────────────────────────────────────────
var _autoUpdater = null;          // lazy require('electron-updater').autoUpdater
var _send = null;                 // 事件推送回调 (payload) => void（initUpdater 注入）
var _status = 'idle';             // idle|checking|available|not-available|downloading|downloaded|error|unsupported
var _currentVersion = '';         // app.getVersion() 运行版本
var _latestVersion = '';          // 服务端最新版本
var _releaseNotes = '';           // 更新说明（透传，可为空）
var _progress = { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 };
var _error = '';                  // 最近一次错误信息（用户可读）
var _manualUrl = '';              // Releases 手动下载地址（publish 配置派生）
var _initialized = false;         // 事件监听只挂一次
var _checking = false;            // 防重复检查
var _downloading = false;         // 防重复下载
var _autoCheckScheduled = false;  // 启动自动检查只排一次

// ── 内部工具（全默认值回退，不 throw）───────────────────────────────────
function _safeMsg(e) {
  if (!e) return '';
  var m = typeof e.message === 'string' ? e.message : '';
  if (m) return m;
  try { return String(e); } catch (err) { return ''; }
}

function _isPackaged() {
  try {
    var app = require('electron').app;
    return !!(app && app.isPackaged);
  } catch (e) { return false; }
}

function _getAppVersion() {
  try {
    var app = require('electron').app;
    if (app && typeof app.getVersion === 'function') {
      var v = app.getVersion();
      if (v) return String(v);
    }
  } catch (e) { /* fallthrough */ }
  return (_pkg && typeof _pkg.version === 'string') ? _pkg.version : '';
}

// lazy 加载 electron-updater；失败则保持 null（外部走 unsupported / 手动下载路径）。
function _getAutoUpdater() {
  if (_autoUpdater) return _autoUpdater;
  try {
    var up = require('electron-updater');
    if (up && up.autoUpdater) { _autoUpdater = up.autoUpdater; }
  } catch (e) {
    _autoUpdater = null;
    console.warn('[updater] electron-updater 加载失败（回退手动下载）:', _safeMsg(e));
  }
  return _autoUpdater;
}

// 发布渠道可用性：打包环境 + autoUpdater 可加载才算「支持自动更新」。
function _supported() {
  if (!_isPackaged()) return false;
  return !!_getAutoUpdater();
}

// 从 package.json build.publish 派生 GitHub Releases 手动下载地址。
// 仅当 publish 中配置了 github provider 且带 owner/repo 时才生成；
// 否则返回 ''（手动下载按钮自动隐藏）。无硬编码地址。
function _buildManualUrl() {
  try {
    var pub = _pkg && _pkg.build && _pkg.build.publish;
    var list = Array.isArray(pub) ? pub : (pub ? [pub] : []);
    for (var i = 0; i < list.length; i++) {
      var p = list[i] || {};
      if (p.provider === 'github' && p.owner && p.repo) {
        return 'https://github.com/' + p.owner + '/' + p.repo + '/releases/latest';
      }
    }
  } catch (e) { /* fallthrough */ }
  return '';
}

// 构建对外状态快照（全部字段默认值回退，供 IPC / 渲染层消费）。
function getStatus() {
  var pct = Number(_progress.percent);
  var tr = Number(_progress.transferred);
  var tt = Number(_progress.total);
  var bps = Number(_progress.bytesPerSecond);
  // 手动下载地址未初始化时按 publish 配置惰性计算（容错：保证任何时候都可取）。
  var manualUrl = _manualUrl || _buildManualUrl();
  return {
    status: _status || 'idle',
    currentVersion: _currentVersion || '',
    latestVersion: _latestVersion || '',
    releaseNotes: _releaseNotes || '',
    progress: {
      percent: isFinite(pct) && pct >= 0 ? pct : 0,
      transferred: isFinite(tr) && tr >= 0 ? tr : 0,
      total: isFinite(tt) && tt >= 0 ? tt : 0,
      bytesPerSecond: isFinite(bps) && bps >= 0 ? bps : 0
    },
    error: _error || '',
    manualUrl: manualUrl,
    supported: _supported(),
    packaged: _isPackaged()
  };
}

// 推送最新状态给渲染层（推送回调异常只记日志，绝不 throw）。
function _sendStatus() {
  if (!_send) return;
  try { _send(getStatus()); } catch (e) { console.warn('[updater] 状态推送失败:', _safeMsg(e)); }
}

// 下载后完整性校验：electron-updater 自身会按 latest.yml 的 sha512 校验下载包
// （不匹配会拒绝安装），这里再补一道轻量防线 —— 每个返回的文件路径必须存在且非空。
function _verifyDownloadedFiles(paths) {
  var fs;
  try { fs = require('fs'); } catch (e) { fs = null; }
  var list = Array.isArray(paths) ? paths : [];
  if (!list.length) return { ok: false, reason: 'no_files' };
  if (!fs) return { ok: true, total: list.length }; // fs 不可用则放行（由 electron-updater 校验兜底）
  var okCount = 0;
  for (var i = 0; i < list.length; i++) {
    try {
      var st = fs.statSync(list[i]);
      if (st && typeof st.size === 'number' && st.size > 0) okCount++;
    } catch (e) { /* 单个文件缺失只计数，不 throw */ }
  }
  if (okCount < list.length) return { ok: false, reason: 'files_missing_or_empty', ok: okCount, total: list.length };
  return { ok: true, total: list.length };
}

// ── electron-updater 事件处理（统一汇入 _status / 推送）─────────────────
function _onChecking() {
  _status = 'checking';
  _error = '';
  _sendStatus();
}
function _onAvailable(info) {
  info = info || {};
  _status = 'available';
  _latestVersion = typeof info.version === 'string' ? info.version : (_latestVersion || '');
  _releaseNotes = (typeof info.releaseNotes === 'string' ? info.releaseNotes : '');
  _error = '';
  _sendStatus();
}
function _onNotAvailable(info) {
  info = info || {};
  _status = 'not-available';
  _latestVersion = typeof info.version === 'string' ? info.version : _latestVersion;
  _error = '';
  _sendStatus();
}
function _onProgress(prog) {
  prog = prog || {};
  _status = 'downloading';
  _progress = {
    percent: Number(prog.percent) || 0,
    transferred: Number(prog.transferred) || 0,
    total: Number(prog.total) || 0,
    bytesPerSecond: Number(prog.bytesPerSecond) || 0
  };
  _sendStatus();
}
function _onDownloaded(info) {
  info = info || {};
  _status = 'downloaded';
  _latestVersion = typeof info.version === 'string' ? info.version : (_latestVersion || '');
  _error = '';
  _sendStatus();
}
function _onError(err) {
  _status = 'error';
  _error = _safeMsg(err);
  _sendStatus();
}

// ── 对外 API ─────────────────────────────────────────────────────────────

// 初始化：注入推送回调，挂载事件监听（只挂一次），计算版本与手动下载地址。
// opts = { send }。幂等，可安全多次调用。
function initUpdater(opts) {
  opts = opts || {};
  if (opts && typeof opts.send === 'function') _send = opts.send;
  _currentVersion = _getAppVersion();
  _manualUrl = _buildManualUrl();
  if (_initialized) return;
  _initialized = true;
  var au = _getAutoUpdater();
  if (!au) return;
  try {
    // 关闭自动下载 / 自动退出安装：下载与安装均需用户显式触发（借鉴 Joplin 交互模式）。
    au.autoDownload = false;
    if ('autoInstallOnAppQuit' in au) au.autoInstallOnAppQuit = false;
  } catch (e) { console.warn('[updater] autoUpdater 配置设置失败:', _safeMsg(e)); }
  try {
    au.on('checking-for-update', _onChecking);
    au.on('update-available', _onAvailable);
    au.on('update-not-available', _onNotAvailable);
    au.on('download-progress', _onProgress);
    au.on('update-downloaded', _onDownloaded);
    au.on('error', _onError);
  } catch (e) { console.warn('[updater] autoUpdater 事件挂载失败:', _safeMsg(e)); }
}

// 启动检查更新（仅打包环境真正发起请求；否则状态置 unsupported 并推送）。
function checkForUpdates() {
  if (!_supported()) {
    _status = 'unsupported';
    _error = '';
    _sendStatus();
    return { ok: false, status: _status, reason: 'unsupported' };
  }
  if (_checking) return { ok: true, status: _status, alreadyChecking: true };
  var au = _getAutoUpdater();
  if (!au) {
    _status = 'error';
    _error = '自动更新模块不可用';
    _sendStatus();
    return { ok: false, status: _status, reason: 'unavailable' };
  }
  _checking = true;
  _status = 'checking';
  _error = '';
  _sendStatus();
  // 同步异常兜底：checkForUpdates 若同步 throw 也转为 error 状态，绝不向上抛。
  try {
    au.checkForUpdates().catch(function (err) {
      _checking = false;
      _status = 'error';
      _error = _safeMsg(err) || '检查更新失败';
      _sendStatus();
    }).finally(function () {
      _checking = false;
    });
  } catch (e) {
    _checking = false;
    _status = 'error';
    _error = _safeMsg(e) || '检查更新失败';
    _sendStatus();
  }
  return { ok: true, status: _status };
}

// 下载更新：仅当处于 available 时触发；下载完成做完整性校验后再置 downloaded。
function downloadUpdate() {
  if (_status !== 'available') return { ok: false, status: _status, reason: 'not_available' };
  if (_downloading) return { ok: true, status: 'downloading', alreadyDownloading: true };
  var au = _getAutoUpdater();
  if (!au) {
    _status = 'error';
    _error = '自动更新模块不可用';
    _sendStatus();
    return { ok: false, status: _status, reason: 'unavailable' };
  }
  _downloading = true;
  _status = 'downloading';
  _error = '';
  _progress = { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 };
  _sendStatus();
  // 同步异常兜底：downloadUpdate 若同步 throw 也转为 error 状态，绝不向上抛。
  try {
    au.downloadUpdate().then(function (paths) {
      _downloading = false;
      var iv = _verifyDownloadedFiles(paths);
      if (iv && iv.ok === false) {
        _status = 'error';
        _error = '下载文件完整性校验失败（' + (iv.reason || 'files_missing_or_empty') + '），请前往 Releases 手动下载';
        _sendStatus();
        return;
      }
      // update-downloaded 事件通常已置 downloaded；这里幂等兜底。
      _status = 'downloaded';
      _sendStatus();
    }).catch(function (err) {
      _downloading = false;
      _status = 'error';
      _error = '下载失败: ' + (_safeMsg(err) || '未知原因') + ' — 请前往 Releases 手动下载';
      _sendStatus();
    });
  } catch (e) {
    _downloading = false;
    _status = 'error';
    _error = '下载失败: ' + (_safeMsg(e) || '未知原因') + ' — 请前往 Releases 手动下载';
    _sendStatus();
  }
  return { ok: true, status: 'downloading' };
}

// 重启并安装：仅当已下载完成。调用方（main.js handler）需先置 isQuitting 绕过关闭确认。
function applyUpdate() {
  if (_status !== 'downloaded') return { ok: false, status: _status, reason: 'not_downloaded' };
  var au = _getAutoUpdater();
  if (!au) return { ok: false, status: _status, reason: 'unavailable' };
  try {
    au.quitAndInstall();
    return { ok: true };
  } catch (e) {
    console.warn('[updater] quitAndInstall 失败:', _safeMsg(e));
    return { ok: false, status: _status, reason: 'install_failed', error: _safeMsg(e) };
  }
}

// 打开 GitHub Releases 手动下载页（兜底路径）。无地址 / 打开失败只返回原因，不 throw。
function openManualDownload() {
  var url = _manualUrl || _buildManualUrl();
  if (!url) return { ok: false, reason: 'no_manual_url' };
  try {
    var shell = require('electron').shell;
    if (shell && typeof shell.openExternal === 'function') {
      shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false, reason: 'no_shell' };
  } catch (e) {
    console.warn('[updater] 打开 Releases 失败:', _safeMsg(e));
    return { ok: false, reason: 'open_failed', error: _safeMsg(e) };
  }
}

// 延迟启动自动检查（幂等，只排一次）。delayMs 非法或缺失时回退 5s。
function scheduleStartupCheck(delayMs) {
  if (_autoCheckScheduled) return;
  _autoCheckScheduled = true;
  var d = Number(delayMs);
  if (!isFinite(d) || d < 0) d = 5000;
  setTimeout(function () {
    if (!_supported()) return;
    checkForUpdates();
  }, d);
}

module.exports = {
  initUpdater: initUpdater,
  checkForUpdates: checkForUpdates,
  downloadUpdate: downloadUpdate,
  applyUpdate: applyUpdate,
  openManualDownload: openManualDownload,
  scheduleStartupCheck: scheduleStartupCheck,
  getStatus: getStatus,
  isSupported: _supported,
};
