// renderer/features/search.js — 搜索域：doSearch/buildSearchIndex/doTagSearch + 标签辅助(_tag*/_dayLogTag*)。对应主进程 search/tags。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

async function doSearch() {
  // 标签精确过滤优先：搜索页 tag 输入框非空时走 doTagSearch（{tag:...} 对象查询）
  var tagInput = $('searchTagInput');
  if (tagInput && (tagInput.value || '').trim()) { doTagSearch(); return; }
  var input = $('searchInput'), box = $('searchResults'), st = $('searchStatus');
  if (!input || !box) return;
  var q = (input.value || '').trim();
  if (!q) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['请输入关键字'] }));
    return;
  }
  if (st) st.textContent = '⏳ 搜索中...';
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 搜索中...'] }));
  var r = null;
  try { r = await window.api.cmd('search-all', { query: q }); } catch (e) { console.warn('[doSearch]', e); }
  if (st) st.textContent = '';
  if (_isErr(r)) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['❌ 搜索失败: ' + ((r && (r.reason || r.error)) || '主进程未响应（IPC handler 缺失或超时）')] }));
    return;
  }
  var list = _unwrapIpc(r, ['results', 'result']);
  if (!Array.isArray(list)) list = [];
  box.textContent = '';
  if (!list.length) {
    box.appendChild(_el('div', { className: 'empty', children: ['🔍 未找到包含「' + q + '」的记录'] }));
    return;
  }
  if (st) st.textContent = '共 ' + list.length + ' 条结果';
  list.forEach(function (it) {
    var row = _el('div', { className: 'search-result' });
    var hd = _el('div', { className: 'search-result-hd' });
    hd.appendChild(_el('span', { className: 'search-result-type', children: [String(it.type || '')] }));
    if (it.score != null) hd.appendChild(_el('span', { className: 'search-result-score', children: ['匹配 ' + it.score] }));
    hd.appendChild(_el('span', { className: 'search-result-day', children: [String(it.dayKey || '')] }));
    row.appendChild(hd);
    row.appendChild(_el('div', { className: 'search-result-title', children: [String(it.title || '')] }));
    if (it.snippet) row.appendChild(_el('div', { className: 'search-result-snippet', children: [String(it.snippet)] }));
    row.addEventListener('click', function () {
      // [ux] Route by result type: only diary/log hits belong in the diary detail tab;
      // block (汇总) hits go to the dynamic heatmap, record hits to the gallery grid.
      var _t = String(it.type || '');
      var _dk = it.dayKey;
      // 非日期 dayKey（如 goals 哨兵 'goals'）不绑定具体日期，跳过导航避免无效跳转
      if (typeof _dk !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(_dk)) { showToast('该结果为长期目标等非日期条目，不绑定具体日期'); return; }
      if (_t === 'diary' || _t === 'log') { gotoDiaryDetail(_dk); return; }
      if (_t === 'block') {
        switchTab('dynamic').then(function () {
          var _blk = allSummaries.find(function (s) { return s.block && s.block.indexOf(_dk) === 0 && s.project === it.title; }) ||
            allSummaries.find(function (s) { return s.block && s.block.indexOf(_dk) === 0; });
          if (_blk) { _searchNavigateToHeatmapBlock(_blk.block, _dk, _blk); }
          else { loadSummariesData(heatmapOffset); showToast('已切换到 ' + _dk + ' 的汇总'); }
        }).catch(function (e) { console.warn('[search] switchTab dynamic', e); showToast('⚠️ 无法打开汇总视图'); });
        return;
      }
      switchTab('gallery').then(function () {
        loadGallery(_dk).then(function () { showToast('📋 已切换到 ' + _dk + ' 的记录'); }).catch(function (e) { console.warn('[search] loadGallery', e); });
      }).catch(function (e) { console.warn('[search] switchTab gallery', e); showToast('⚠️ 无法打开图库视图'); });
    });
    box.appendChild(row);
  });
}

async function buildSearchIndex() {
  var st = $('searchStatus');
  if (st) st.textContent = '⏳ 正在重建索引（首次可能较慢）...';
  var r = null;
  try { r = await window.api.cmd('search-build', { force: true }); } catch (e) { console.warn('[buildSearchIndex]', e); }
  if (!st) return;
  if (!r || r.ok === false) { st.textContent = '❌ 重建失败: ' + ((r && (r.reason || r.error)) || '主进程未响应（IPC handler 缺失或超时）'); }
  else {
    var stats = (r && r.index && typeof r.index === 'object') ? r.index : r;
    if (stats && (stats.indexedDays != null || stats.indexSize != null)) {
      st.textContent = '✅ 索引完成' + (stats.indexedDays != null ? ' · ' + stats.indexedDays + ' 天' : '') + (stats.indexSize != null ? ' · ' + stats.indexSize + ' 项' : '');
    } else { st.textContent = '✅ 索引已重建'; }
  }
}
// 搜索结果点击 → 选中该天并切到日记详情

function _tagCleanStr(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/[^0-9A-Za-z_\-一-鿿㐀-䶿豈-﫿 ]/g, '').replace(/\s+/g, ' ').trim();
}

// 标签文本 → 去重 + 清洗数组：按 空格/逗号/中文逗号/顿号/分号/中文分号 拆分后逐项清洗去重。

function _tagSplitClean(raw) {
  var parts = String(raw || '').split(/[\s,，、;；]+/);
  var out = [], seen = {};
  for (var i = 0; i < parts.length; i++) {
    var t = _tagCleanStr(parts[i]);
    if (!t || seen[t]) continue;
    seen[t] = true; out.push(t);
  }
  return out;
}

// 单层标签行：🏷 标签 + chips + 编辑按钮（点击打开 _dayLogOpenTagEditor）

function _dayLogTagRow(dayKey, level, id, tags) {
  var row = document.createElement('div'); row.className = 'daylog-tags';
  var lbl = document.createElement('span'); lbl.className = 'daylog-note-lbl'; lbl.textContent = '🏷 标签';
  var box = document.createElement('span'); box.className = 'daylog-tag-list';
  var arr = Array.isArray(tags) ? tags : [];
  if (!arr.length) {
    var empty = document.createElement('span'); empty.className = 'daylog-tag-empty'; empty.textContent = '（无标签）';
    box.appendChild(empty);
  } else {
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i];
      if (typeof v !== 'string' || !v.trim()) continue;
      var chip = document.createElement('span'); chip.className = 'daylog-tag-chip'; chip.textContent = '#' + v.trim();
      box.appendChild(chip);
    }
  }
  var ed = document.createElement('span'); ed.className = 'daylog-tag-edit'; ed.textContent = '🏷'; ed.title = '编辑标签';
  ed.addEventListener('click', function () { _dayLogOpenTagEditor(dayKey, level, id, arr); });
  row.appendChild(lbl); row.appendChild(box); row.appendChild(ed);
  return row;
}

// 标签编辑弹窗：输入框（以空格/逗号分隔）→ 拆分去重 → 白名单清洗 → save-day-log-tags → 刷新 + 重建索引

function _dayLogOpenTagEditor(dayKey, level, id, currentTags) {
  var arr = Array.isArray(currentTags) ? currentTags : [];
  var label = level === 'day' ? '天级标签' : (level === 'section' ? '段级标签' : '条级标签');
  var ov = document.createElement('div'); ov.className = 'daylog-note-overlay';
  ov.appendChild(_el('div', { className: 'daylog-note-modal', children: [
    _el('div', { className: 'daylog-note-hd', children: [label + ' · ' + dayKey] }),
    _el('input', { type: 'text', className: 'daylog-tag-input', placeholder: '用空格 / 逗号分隔多个标签，如：工作 学习 思考' }),
    _el('div', { className: 'daylog-tag-hint', children: ['仅支持中文 / 字母 / 数字 / _ / - / 空格，自动去重'] }),
    _el('div', { className: 'daylog-note-btns', children: [
      _el('button', { className: 'btn csp-btn-sm12', children: ['取消'] }),
      _el('button', { className: 'btn primary csp-btn-sm12', children: ['💾 保存'] }),
      _el('button', { className: 'btn csp-btn-sm12 csp-btn-danger', children: ['🗑 清除全部'] })
    ]})
  ]}));
  document.body.appendChild(ov);
  var inp = ov.querySelector('.daylog-tag-input');
  inp.value = arr.join(' ');
  inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
  function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }
  function _refresh() { if (calSelected === dayKey) loadDayLogDetail(dayKey); }
  ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
  var btns = ov.querySelectorAll('.daylog-note-btns .btn');
  btns[0].addEventListener('click', close);
  btns[1].addEventListener('click', async function () {
    btns[1].disabled = true;
    var tags = _tagSplitClean(inp.value);
    try {
      const r = await window.api.cmd('save-day-log-tags', { dayKey: dayKey, level: level, id: id, tags: tags });
      if (r && r.ok === false) { showToast('❌ 保存失败: ' + (r.reason || '未知原因')); btns[1].disabled = false; return; }
      showToast('✅ 标签已保存'); close();
      _refresh();
      buildSearchIndex(); // 后台重建索引，使新标签立即可按标签搜索
    } catch (e) { console.warn('[save-day-log-tags]', e); showToast('❌ 保存失败'); btns[1].disabled = false; }
  });
  btns[2].addEventListener('click', async function () {
    btns[2].disabled = true;
    try {
      const r = await window.api.cmd('save-day-log-tags', { dayKey: dayKey, level: level, id: id, tags: [] });
      if (r && r.ok === false) { showToast('❌ 清除失败: ' + (r.reason || '未知原因')); btns[2].disabled = false; return; }
      showToast('✅ 标签已清除'); close();
      _refresh();
      buildSearchIndex();
    } catch (e) { console.warn('[clear-day-log-tags]', e); showToast('❌ 清除失败'); btns[2].disabled = false; }
  });
}

// 搜索页「按标签精确过滤」：调用 search-all {tag:'xxx'}（单日去重，跳到日记详情）

async function doTagSearch() {
  var input = $('searchTagInput'), box = $('searchResults'), st = $('searchStatus');
  if (!box) return;
  var q = (input && input.value || '').trim();
  if (!q) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['请输入标签关键字'] }));
    return;
  }
  if (st) st.textContent = '⏳ 按标签搜索中...';
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 搜索中...'] }));
  var r = null;
  try { r = await window.api.cmd('search-all', { query: { tag: q } }); } catch (e) { console.warn('[doTagSearch]', e); }
  if (st) st.textContent = '';
  var list = _unwrapIpc(r, ['results', 'result']);
  if (!Array.isArray(list)) list = [];
  box.textContent = '';
  if (!list.length) {
    box.appendChild(_el('div', { className: 'empty', children: ['🏷 未找到含标签「' + q + '」的日期'] }));
    return;
  }
  if (st) st.textContent = '共 ' + list.length + ' 天含标签 #' + q;
  list.forEach(function (it) {
    var row = _el('div', { className: 'search-result' });
    var hd = _el('div', { className: 'search-result-hd' });
    hd.appendChild(_el('span', { className: 'search-result-type', children: ['tag'] }));
    hd.appendChild(_el('span', { className: 'search-result-day', children: [String(it.dayKey || '')] }));
    row.appendChild(hd);
    row.appendChild(_el('div', { className: 'search-result-title', children: [String(it.title || '')] }));
    if (it.snippet) row.appendChild(_el('div', { className: 'search-result-snippet', children: [String(it.snippet)] }));
    row.addEventListener('click', function () { gotoDiaryDetail(it.dayKey); });
    box.appendChild(row);
  });
}

// ═══════════════════════ THEME: 亮/暗双主题 ═══════════════════════
// 借鉴 Joplin / SiYuan 主题体系思路：轻量变量化，仅亮/暗两套 CSS 变量，不做主题市场。
// 切换写入 html[data-theme]（dark 为默认，light 为覆盖层，见 renderer.css），
// 并经 main.js 'set-theme' 持久化到 settings.json（重启恢复，见 main.js _applySettingsOverrides）。
// 容错铁律：任何非法输入一律回退 'dark'，绝不 throw。

