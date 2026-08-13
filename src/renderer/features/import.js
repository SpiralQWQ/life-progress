// renderer/features/import.js — 导入域：importLogsOpen/importScreenshotsOpen/showImportFormats/exportJson*/_renderImportedEntries。对应主进程 importer。
// P4 目录整改：源自 features2.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

async function importLogsOpen() {
  try {
    var r = await window.api.cmd('import-logs');
    if (_isErr(r)) {
      // masked 共享打码包被拒（restoreFullExport 返回 masked_export_restore）：
      // 明确告知用户该包 PII 已打码、为避免覆盖真实数据而拒绝还原，并提示使用未打码原始包。
      var rsn = (r && r.reason) || '未知原因';
      if (r && r.masked === true && rsn === 'masked_export_restore') showToast('⚠️ 这是共享打码导出包（PII 已 *** 打码），为避免覆盖真实数据已拒绝还原；自用迁移请使用未打码的原始导出包');
      else showToast('❌ 导入失败: ' + rsn);
      return;
    }
    var msg = '✅ 导入成功 · 格式[' + (r.format || '?') + '] 新增' + (r.added || 0) + '条 跳过' + (r.skipped || 0) + '条';
    if (r.usedLLM) msg += '（LLM兜底）';
    showToast(msg);
    try { loadDashboard(); } catch (e) { console.warn('[importLogsOpen] refresh dashboard', e); }
  } catch (e) { console.warn('[importLogsOpen]', e); showToast('❌ 导入失败'); }
}

// 打开多选文件选择器导入外部截图（按日期/小时归档并触发扫描+小结）。

async function importScreenshotsOpen() {
  try {
    var r = await window.api.cmd('import-screenshots');
    if (_isErr(r)) { showToast('❌ 截图导入失败: ' + ((r && r.reason) || '未知原因')); return; }
    showToast('✅ 截图导入 · 复制' + (r.copied || 0) + ' 跳过' + (r.skipped || 0) + ' 失败' + (r.failed || 0) + '，已触发扫描+小结');
    try { loadDashboard(); } catch (e) { console.warn('[importScreenshotsOpen] refresh dashboard', e); }
  } catch (e) { console.warn('[importScreenshotsOpen]', e); showToast('❌ 截图导入失败'); }
}

// 展示支持的外部导入格式清单。

async function showImportFormats() {
  try {
    var r = await window.api.cmd('list-import-formats');
    if (_isErr(r) || !r || !Array.isArray(r.formats)) { showToast('❌ 格式清单获取失败'); return; }
    var names = [];
    for (var i = 0; i < r.formats.length; i++) names.push(r.formats[i].name);
    showToast('📋 支持导入格式: ' + names.join('、'));
  } catch (e) { console.warn('[showImportFormats]', e); showToast('❌ 格式清单获取失败'); }
}

// 导出今日完整 JSON（与 importer.js 对称，可迁回）。

async function exportJsonToday() {
  try {
    var dk = todayStr();
    var r = await window.api.cmd('export-json-day', { dayKey: dk });
    if (_isErr(r)) { showToast('❌ 导出失败: ' + ((r && r.reason) || '未知原因')); return; }
    var res = r && r.result;
    var path = res && res.rootDir ? res.rootDir : '';
    showToast('✅ 已导出今日 JSON · ' + (path ? path : '（位置见导出目录）'));
  } catch (e) { console.warn('[exportJsonToday]', e); showToast('❌ 导出失败'); }
}

// 导出日期区间完整 JSON（export-json-range，与 importer.js 对称，可迁回）。
// from/to 读取 exportJsonFrom/exportJsonTo 日期输入；留空时以当前选中导出日期（calSelected）
// 或今天为终点，默认向前 7 天。复用 _runExportCmd 结果面板展示返回路径 + 文件清单。

async function exportJsonRangeNow() {
  var fromEl = document.getElementById('exportJsonFrom');
  var toEl = document.getElementById('exportJsonTo');
  var anchor = calSelected || todayStr();
  var to = (toEl && toEl.value) || anchor;
  var from = (fromEl && fromEl.value) || '';
  if (!from) {
    var d = new Date(to + 'T00:00:00');
    d.setDate(d.getDate() - 6);
    from = dateKey(d);
  }
  if (!from || !to) { showToast('⚠️ 请选择起止日期'); return; }
  if (from > to) { showToast('⚠️ 起始日期不能晚于结束日期'); return; }
  if (fromEl) fromEl.value = from;
  if (toEl) toEl.value = to;
  await _runExportCmd('export-json-range', { from: from, to: to }, '导出区间 JSON');
}

// 读取某日的导入条目并渲染「导入条目」区块（供日志详情页展示迁入数据）。
// 由 _dayLogRenderExtras（详情路径）与 _renderDayLogFallback（退回路径）调用。

async function _renderImportedEntries(box, dk) {
  var entries = [];
  try {
    var r = await window.api.cmd('imported-list', { dayKey: dk });
    if (r && Array.isArray(r.entries)) entries = r.entries;
  } catch (e) { console.warn('[loadImportedEntries]', e); }
  if (!entries.length) return;
  var sec = document.createElement('div'); sec.className = 'daylog-manual';
  sec.appendChild(_el('div', { className: 'daylog-manual-title', children: ['📥 导入条目'] }));
  entries.forEach(function (en) {
    var row = document.createElement('div'); row.className = 'daylog-manual-item';
    var mhd = _el('div', { className: 'daylog-manual-hd', children: [
      _el('span', { className: 'daylog-btime', children: [((en && (en.timeRange || en.date)) || '—')] }),
      _el('span', { className: 'daylog-manual-title-txt', children: [((en && en.project) || '未知项目') + ((en && en.category) ? ' · ' + en.category : '')] })
    ] });
    row.appendChild(mhd);
    if (en && en.description) row.appendChild(_el('div', { className: 'daylog-bdesc', children: [en.description] }));
    if (en && en.content && en.content !== (en.description || '')) row.appendChild(_el('div', { className: 'daylog-bdesc', children: [en.content] }));
    if (en && Array.isArray(en.tags) && en.tags.length) {
      var sw = document.createElement('div'); sw.className = 'daylog-soft';
      en.tags.forEach(function (t) { sw.appendChild(_el('span', { className: 'daylog-soft-chip', children: [t] })); });
      row.appendChild(sw);
    }
    sec.appendChild(row);
  });
  box.appendChild(sec);
}


// ═══════════════════════ 自动更新 (P2) · services/updater.js ═══════════════════════
// 纯新增区块：检查更新 / 下载更新 / 重启安装 / 手动下载兜底。
// IPC 契约（对应 preload CMD_WHITELIST + main.js _updaterHandlers）：
//   get-update-info     → {status, currentVersion, latestVersion, releaseNotes, progress, error, manualUrl, supported, packaged}
//   check-for-update    → {ok, status, reason?}
//   download-update     → {ok, status, reason?}
//   apply-update        → {ok}
//   open-manual-update  → {ok}
// 状态经 'update-status' 事件（preload onUpdateStatus）实时推送本区块渲染。
// 全部容错：IPC 失败 / 非 ok / 异常一律 toast + console.warn，绝不 throw 主流程。
// UI 函数 checkForUpdateNow / downloadUpdateNow / applyUpdateNow / openManualUpdate
// 已注册进 ALLOWED_CLICK_FNS。

// 最近一次已知的手动下载地址（用于错误状态下仍显示手动下载兜底按钮）。

