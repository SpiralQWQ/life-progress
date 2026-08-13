// renderer/features/updater.js — 自动更新域：checkForUpdateNow/downloadUpdateNow/applyUpdateNow/openManualUpdate。对应主进程 updater。
// P4 目录整改：源自 features2.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

var _updateUi = { manualUrl: '' };

// 渲染设置页「检查更新」区块：状态文本 + 按钮显隐（下载/安装/手动下载）。

function _updateRender(s) {
  if (!s) s = {};
  var st = document.getElementById('updateStatus');
  var dl = document.getElementById('updateDownloadBtn');
  var ap = document.getElementById('updateApplyBtn');
  var mn = document.getElementById('updateManualBtn');
  var status = s.status || 'idle';
  var latest = s.latestVersion || '';
  var current = s.currentVersion || '';
  // 持久化最近一次已知的手动下载地址（容错：后续状态若缺 manualUrl 仍可显示兜底按钮）。
  if (s.manualUrl) _updateUi.manualUrl = s.manualUrl;
  var mnUrl = s.manualUrl || _updateUi.manualUrl;
  var txt = '';
  switch (status) {
    case 'idle': txt = '尚未检查更新'; break;
    case 'checking': txt = '⏳ 正在检查更新...'; break;
    case 'available': txt = '🎉 发现新版本 ' + latest + '，可点击「下载更新」'; break;
    case 'not-available': txt = '✅ 已是最新版本（' + current + '）'; break;
    case 'downloading':
      var pct = Math.round(Number(s.progress && s.progress.percent) || 0);
      var tr = s.progress && s.progress.transferred;
      var tt = s.progress && s.progress.total;
      txt = '⏳ 下载中 ' + pct + '%';
      if (Number(tr) > 0 && Number(tt) > 0) txt += '（' + _formatBytes(tr) + ' / ' + _formatBytes(tt) + '）';
      break;
    case 'downloaded': txt = '✅ 更新已下载，点击「重启并安装」完成更新'; break;
    case 'error': txt = '❌ ' + (s.error || '更新失败'); break;
    case 'unsupported': txt = 'ℹ️ 当前为开发模式或未配置发布渠道，请手动下载更新'; break;
    default: txt = status || '';
  }
  if (st) {
    st.textContent = txt;
    st.style.display = 'block';
    // 状态色：错误保留 .set-status 的警示色（var(--warn)），其余恢复正常正文色。
    st.style.color = (status === 'error') ? '' : 'var(--text-body)';
  }
  // 按钮显隐：仅 available 显示下载；仅 downloaded 显示安装；有手动地址且非空闲/检查中则显示手动兜底。
  // 用 .csp-hidden 类控制（CSP style-src-attr 'none' 禁止内联 style 属性，故不走 style.display）。
  var showDl = (status === 'available');
  var showAp = (status === 'downloaded');
  var showMn = !!(mnUrl) && (status === 'available' || status === 'downloaded' || status === 'error' || status === 'unsupported');
  if (dl) dl.classList.toggle('csp-hidden', !showDl);
  if (ap) ap.classList.toggle('csp-hidden', !showAp);
  if (mn) mn.classList.toggle('csp-hidden', !showMn);
}

// 手动检查更新（点击「检查更新」）。

async function checkForUpdateNow() {
  try {
    var r = await window.api.cmd('check-for-update');
    if (_isErr(r)) {
      // 具体状态（unsupported/error）已由主进程经 update-status 事件推送渲染；
      // 仅当返回无 status 时补充 toast 提示，避免覆盖主进程推送的友好文案。
      if (!r || !r.status) showToast('❌ 检查更新失败: ' + ((r && r.reason) || '未知原因'));
      return;
    }
    // 其余状态经 update-status 事件推送渲染。
  } catch (e) { console.warn('[checkForUpdateNow]', e); showToast('❌ 检查更新失败'); }
}

// 下载更新（点击「下载更新」，仅在发现新版本后可用）。

async function downloadUpdateNow() {
  try {
    var r = await window.api.cmd('download-update');
    if (_isErr(r)) {
      showToast('❌ 下载更新失败: ' + ((r && r.reason) || '未知原因'));
      return;
    }
    // 进度经 download-progress → update-status 事件推送渲染。
  } catch (e) { console.warn('[downloadUpdateNow]', e); showToast('❌ 下载更新失败'); }
}

// 重启并安装（点击「重启并安装」，仅在下载完成后可用）。

async function applyUpdateNow() {
  try {
    var r = await window.api.cmd('apply-update');
    if (_isErr(r)) { showToast('❌ 安装失败: ' + ((r && r.reason) || '未知原因')); return; }
    // 成功后主进程会退出并安装，无需更多 UI 操作。
  } catch (e) { console.warn('[applyUpdateNow]', e); showToast('❌ 安装失败'); }
}

// 前往 GitHub Releases 手动下载（更新失败 / 无签名 / 未配置发布渠道时的兜底）。

async function openManualUpdate() {
  try {
    var r = await window.api.cmd('open-manual-update');
    if (_isErr(r)) { showToast('❌ 无法打开下载页: ' + ((r && r.reason) || '未知原因')); return; }
  } catch (e) { console.warn('[openManualUpdate]', e); showToast('❌ 无法打开下载页'); }
}

// 自动更新状态推送监听（preload 暴露 onUpdateStatus）。
if (window.api && window.api.onUpdateStatus) {
  window.api.onUpdateStatus(function (data) {
    _updateRender(data);
  });
}

// 启动时拉取一次当前更新状态（若设置页尚未被主进程推送过）。
if (window.api && window.api.cmd) {
  window.api.cmd('get-update-info').then(function (r) {
    if (r && !_isErr(r)) _updateRender(r);
  }).catch(function (e) { console.warn('[get-update-info]', e); });
}

// ═══════════════════════ KANBAN (P2) — 同一 JSON 纯前端投影 ═══════════════════════
// 借鉴 SiYuan / AppFlowy / Focalboard 思路：看板 = 同一份数据的多视图投影，零存储迁移。
// 数据逻辑（views.json 读写 + summaries/log-details 日条目聚合）收敛在 services/kanban.js，
// 本区块只做薄 UI：拉取日条目 → 过滤/排序/分列 → 渲染列卡片 → 拖拽改分组键。
// 约定：UI 函数均注册进 ALLOWED_CLICK_FNS（data-click/data-change/data-input 白名单）。

