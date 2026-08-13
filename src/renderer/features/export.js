// renderer/features/export.js — 导出域：renderExport/exportToday*/exportThisWeek*/exportDocReport/_runExportCmd + 日记详情 gotoDiaryDetail。对应主进程 export。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

async function gotoDiaryDetail(dk) {
  if (typeof dk !== 'string' || !dk) return;
  await switchTab('diary');
  if (!diaryDates || !diaryDates.length) {
    try { var dr = await window.api.cmd('get-diary-dates'); if (dr && dr.dates) diaryDates = dr.dates; } catch (e) { console.warn('[gotoDiaryDetail]', e); }
  }
  calSelected = dk; renderCalendar();
  switchDayLogMode('detail');
}

// ── 导出页 ──

function renderExport(dk) {
  var key = (typeof dk === 'string' && dk) ? dk : (calSelected || todayStr());
  var lbl = $('exportDayLabel');
  if (lbl) lbl.textContent = '📅 当前导出日期: ' + key + ' · ';
}

function exportTodayMD() { _previewThenExport('get-export-md', { dayKey: calSelected || todayStr() }, '导出今日 MD'); }

function exportTodayFull() { _previewThenExport('export-day', { dayKey: calSelected || todayStr() }, '导出今日完整'); }

function exportThisWeek() {
  var d = new Date(); var to = todayStr(); d.setDate(d.getDate() - 6); var from = dateKey(d);
  _previewThenExport('export-range', { from: from, to: to }, '导出本周');
}

function exportTodayHTML() { _previewThenExport('get-export-html', { dayKey: calSelected || todayStr() }, '生成 HTML'); }
// Logseq 导出 (P3)：内容即文件，journals/YYYY_MM_DD.md 每日一页（复用 _runExportCmd 结果面板）

function exportTodayLogseq() { _runExportCmd('export-to-logseq', { dayKey: calSelected || todayStr() }, '导出到 Logseq'); }

function exportThisWeekLogseq() {
  var d = new Date(); var to = todayStr(); d.setDate(d.getDate() - 6); var from = dateKey(d);
  _runExportCmd('export-range-to-logseq', { from: from, to: to }, '导出本周到 Logseq');
}
// [轮6-导出分层] 📄 文档报告：一键生成今日 Markdown + HTML（顺序执行，result 面板显示后者，两个文件均已导出）

async function exportDocReport() {
  var dk = calSelected || todayStr();
  var status = $('exportStatus');
  if (status) status.textContent = '⏳ 正在生成今日报告（Markdown + HTML）...';
  await _runExportCmd('get-export-md', { dayKey: dk }, '导出今日报告(Markdown)');
  await _runExportCmd('get-export-html', { dayKey: dk }, '导出今日报告(HTML)');
  if (status) status.textContent = '✅ 今日报告已生成（Markdown + HTML 两个文件）';
}
// [轮6-导出分层] 📦 完整数据：今天/本周完整目录包（含截图/压缩归档，供存档/换机）

function exportFullData() {
  var range = document.getElementById('exportFullRange') ? document.getElementById('exportFullRange').value : 'today';
  if (range === 'week') exportThisWeek();
  else exportTodayFull();
}
// [轮6-导出分层] 设置页数据管理顶部入口：切到导出页并触发对应导出

function goExportDoc() { switchTab('export'); exportDocReport(); }

function goExportFull() { switchTab('export'); exportFullData(); }

// [轮6-导出预览] 导出前先估算：文件清单 + 总大小（摘要 + 可展开清单），确认后才真正导出。
// 只对按日期/范围的导出生效（exportToday*/exportThisWeek）；报告/完整数据保持原流程。
let _pendingExport = null;

async function _previewThenExport(cmd, params, label) {
  const _box = $('exportResult');
  if (_box) { _box.textContent = ''; _box.appendChild(_el('div', { className: 'empty', children: ['⏳ 计算导出内容...'] })); }
  try {
    const res = await window.api.cmd('estimate-export', params);
    if (!res || !res.ok) { showToast('⚠️ 导出预览失败'); return; }
    if (res.count === 0) {
      const box = $('exportResult'); if (box) { box.textContent = ''; box.appendChild(_el('div', { className: 'empty', children: ['⚠️ 该日期范围没有可导出的数据'] })); }
      return;
    }
    _pendingExport = { cmd: cmd, params: params, label: label };
    renderExportPreview(res);
  } catch (e) { console.warn('[export-preview]', e); showToast('⚠️ 导出预览失败'); }
}

function renderExportPreview(res) {
  const box = $('exportResult'); if (!box) return;
  box.textContent = '';
  const wrap = document.createElement('div'); wrap.className = 'export-result-wrap';
  wrap.appendChild(_el('div', { className: 'csp-desc13 csp-mb6', children: [
    '📦 本次将导出 ' + res.count + ' 个文件 · 共 ' + _fmtFileSize(res.totalSize) + ' · ' +
    '截图 ' + res.breakdown.screenshots + ' · 汇总 ' + res.breakdown.summaries + ' · 日记 ' + res.breakdown.diaries +
    (res.breakdown.logDetails ? ' · 详情 ' + res.breakdown.logDetails : '') +
    (res.breakdown.manualNotes ? ' · 手动 ' + res.breakdown.manualNotes : '')
  ]}));
  if (res.files && res.files.length) {
    const det = document.createElement('details'); det.className = 'export-preview-list';
    det.appendChild(_el('summary', { className: 'csp-desc12 csp-pointer', children: ['📄 查看文件清单（' + res.count + ' 个）'] }));
    const list = document.createElement('div'); list.className = 'export-preview-items';
    res.files.slice(0, 100).forEach(function (f) {
      list.appendChild(_el('div', { className: 'export-preview-item', children: [_el('span', { className: 'export-file-name', children: [String(f.name || '')] }), _el('span', { className: 'export-file-size', children: [_fmtFileSize(f.size)] })] }));
    });
    if (res.truncated) list.appendChild(_el('div', { className: 'csp-desc12 csp-tdim', children: ['…共 ' + res.count + ' 个，仅显示前 100'] }));
    det.appendChild(list);
    wrap.appendChild(det);
  }
  wrap.appendChild(_el('div', { className: 'csp-jcsb csp-mt8', children: [
    _el('button', { className: 'btn primary', 'data-click': 'confirmExportPreview()', children: ['✅ 确认导出'] }),
    _el('button', { className: 'btn', 'data-click': 'cancelExportPreview()', children: ['取消'] })
  ]}));
  box.appendChild(wrap);
}

function confirmExportPreview() {
  const p = _pendingExport; _pendingExport = null;
  if (!p) return;
  _runExportCmd(p.cmd, p.params, p.label);
}

function cancelExportPreview() {
  _pendingExport = null;
  const box = $('exportResult'); if (!box) return;
  box.textContent = ''; box.appendChild(_el('div', { className: 'empty', children: ['已取消导出'] }));
}

async function _runExportCmd(cmd, params, label) {
  var status = $('exportStatus'), box = $('exportResult');
  if (status) status.textContent = '⏳ ' + label + '...';
  if (box) { box.textContent = ''; box.appendChild(_el('div', { className: 'empty', children: ['⏳ ' + label + '...'] })); }
  var r = null;
  try { r = await window.api.cmd(cmd, params); } catch (e) { console.warn('[' + cmd + ']', e); }
  if (status) status.textContent = '';
  if (!box) return;
  box.textContent = '';
  if (_isErr(r)) {
    box.appendChild(_el('div', { className: 'empty', children: ['❌ ' + label + '失败: ' + ((r && (r.reason || r.error)) || '未知原因')] }));
    return;
  }
  var res = _unwrapIpc(r, ['result']);
  if (res && res.ok === false) {
    box.appendChild(_el('div', { className: 'empty', children: ['❌ ' + label + '失败: ' + ((res.reason || res.error) || '未知原因')] }));
    return;
  }
  var rootDir = res && (res.rootDir || res.path);
  var files = (res && Array.isArray(res.files)) ? res.files : null;
  var md = _unwrapIpc(res, 'md'); if (typeof md !== 'string') md = null;
  var html = _unwrapIpc(res, 'html'); if (typeof html !== 'string') html = null;
  var wrap = document.createElement('div'); wrap.className = 'export-result-wrap';
  if (res && res.truncated) {
    wrap.appendChild(_el('div', { className: 'export-warn', style: 'margin:6px 0;padding:8px 10px;border:1px solid var(--warn);background:rgba(var(--warn-rgb),.06);color:var(--warn);border-radius:6px;font-size:12px', children: ['⚠ 导出的日期范围天数超过上限，已自动截断为最近的日期（最早的部分未包含）。如需更早数据，请缩小日期范围分批导出。'] }));
  }
  if (rootDir) {
    wrap.appendChild(_el('div', { className: 'export-path', children: ['📁 导出路径: ', String(rootDir)] }));
    var reveal = _el('button', { className: 'btn csp-btn-sm12', children: ['📂 打开文件夹'] });
    reveal.addEventListener('click', function () { revealExport(String(rootDir), params && params.dayKey); });
    wrap.appendChild(_el('div', { className: 'csp-mt6', children: [reveal] }));
  }
  if (files && files.length) {
    var fl = document.createElement('div'); fl.className = 'export-filelist';
    var total = 0;
    files.forEach(function (f) {
      total += Number(f.size) || 0;
      fl.appendChild(_el('div', { className: 'export-file', children: [_el('span', { className: 'export-file-name', children: [String(f.relative || '')] }), _el('span', { className: 'export-file-size', children: [_fmtFileSize(f.size)] })] }));
    });
    fl.appendChild(_el('div', { className: 'export-file export-file-total', children: [_el('span', { className: 'export-file-name', children: ['合计'] }), _el('span', { className: 'export-file-size', children: [_fmtFileSize(total)] })] }));
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['📄 文件清单 (' + files.length + ')'] }));
    wrap.appendChild(fl);
  } else if (md != null) {
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['📄 Markdown 预览 (' + md.length + ' 字符)'] }));
    wrap.appendChild(_el('pre', { className: 'export-md-preview', children: [md.length > 6000 ? md.substring(0, 6000) + '\n...（内容过长已截断）' : md] }));
    var copy = _el('button', { className: 'btn csp-btn-sm12', children: ['📋 复制全文'] });
    copy.addEventListener('click', function () { _clipText(md); showToast('✅ 已复制'); });
    wrap.appendChild(_el('div', { className: 'csp-mt6', children: [copy] }));
  } else if (html != null) {
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['🖨 HTML 已生成 (' + html.length + ' 字符，可打印为 PDF)'] }));
    wrap.appendChild(_el('pre', { className: 'export-md-preview', children: [html.length > 4000 ? html.substring(0, 4000) + '\n...（内容过长已截断）' : html] }));
    var hcopy = _el('button', { className: 'btn csp-btn-sm12', children: ['📋 复制 HTML'] });
    hcopy.addEventListener('click', function () { _clipText(html); showToast('✅ 已复制'); });
    wrap.appendChild(_el('div', { className: 'csp-mt6', children: [hcopy] }));
  } else {
    wrap.appendChild(_el('div', { className: 'empty', children: ['✅ ' + label + ' 完成'] }));
  }
  box.appendChild(wrap);
}

async function revealExport(path, dk) {
  try { await window.api.cmd('export-reveal', { path: path, dayKey: dk }); }
  catch (e) { console.warn('[revealExport]', e); showToast('❌ 无法打开文件夹'); }
}

// ── 自定义页 ──

