// renderer/features/kanban.js — 看板域：renderKanban/kanban*/_kanban*。对应主进程 kanban。
// P4 目录整改：源自 features2.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

var _kanban = {
  views: {},           // 命名视图：{ 视图名: 看板配置 }
  active: '',          // 当前激活视图名（'' = 模板/未保存）
  overrides: {},       // 拖拽分组键覆盖（服务端已应用进日条目，此处仅缓存展示）
  templates: [],       // 预置板模板：[{ id, name, icon, config }]
  config: null,        // 当前看板配置（groupBy / sortBy / order / rangeDays / template / filters）
  days: [],            // 日条目（kanban-get-data 返回）
  dirty: false,        // 当前看板与已保存视图是否不一致（未保存改动）
  _loading: false,     // 并发加载守卫
  _filterTimer: null,  // 过滤输入防抖
  _deleteArmedAt: 0    // 删除视图二次确认时间戳
};

function _kanbanDefaultConfig() {
  return {
    groupBy: 'project',
    sortBy: 'blocks',
    order: 'desc',
    rangeDays: 14,
    template: '',
    filters: { project: '', category: '', tag: '', text: '' }
  };
}

function _kanbanConfigFromStored(cfg) {
  var base = _kanbanDefaultConfig();
  var c = (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) ? cfg : {};
  var f = (c.filters && typeof c.filters === 'object' && !Array.isArray(c.filters)) ? c.filters : {};
  return {
    groupBy: (c.groupBy === 'project' || c.groupBy === 'category' || c.groupBy === 'tag') ? c.groupBy : base.groupBy,
    sortBy: (c.sortBy === 'day' || c.sortBy === 'name' || c.sortBy === 'blocks' || c.sortBy === 'records') ? c.sortBy : base.sortBy,
    order: (c.order === 'asc') ? 'asc' : 'desc',
    rangeDays: (typeof c.rangeDays === 'number' && c.rangeDays > 0) ? Math.min(366, Math.floor(c.rangeDays)) : base.rangeDays,
    template: (typeof c.template === 'string') ? c.template : base.template,
    filters: {
      project: (typeof f.project === 'string') ? f.project : '',
      category: (typeof f.category === 'string') ? f.category : '',
      tag: (typeof f.tag === 'string') ? f.tag : '',
      text: (typeof f.text === 'string') ? f.text : ''
    }
  };
}

function _kanbanCloneConfig(cfg) {
  return _kanbanConfigFromStored(cfg);
}
// dayKey 平移 delta 天（正=后移）；非法入参原样返回（容错铁律）。

function _kbShiftDay(dk, delta) {
  var d = new Date(dk + 'T00:00:00');
  if (isNaN(d.getTime())) return dk;
  d.setDate(d.getDate() + delta);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// ── 看板入口（switchTab('kanban') 触发） ──

async function renderKanban() {
  var board = $('kanbanBoard');
  if (!board) return;
  board.textContent = '';
  board.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] }));
  try {
    var r = await window.api.cmd('kanban-load-views');
    if (!_isErr(r)) {
      _kanban.views = (r && r.views && typeof r.views === 'object' && !Array.isArray(r.views)) ? r.views : {};
      _kanban.active = (r && typeof r.active === 'string') ? r.active : '';
      _kanban.overrides = (r && r.overrides && typeof r.overrides === 'object' && !Array.isArray(r.overrides)) ? r.overrides : {};
      _kanban.templates = Array.isArray(r && r.templates) ? r.templates : [];
    }
  } catch (e) { console.warn('[kanban] load views', e); }
  // 应用当前配置：有 active 视图 → 其配置；否则保留内存配置（默认/模板）
  if (_kanban.active && _kanban.views[_kanban.active]) {
    _kanban.config = _kanbanConfigFromStored(_kanban.views[_kanban.active]);
    _kanban.dirty = false;
  } else if (!_kanban.config || typeof _kanban.config !== 'object') {
    _kanban.config = _kanbanDefaultConfig();
  }
  kanbanInitToolbar();
  await kanbanRefresh();
}

// ── 工具栏填充（模板按钮 / 分组 / 排序 / 范围 / 视图下拉 / 过滤输入） ──

function kanbanInitToolbar() {
  var tplRow = $('kanbanTplRow');
  if (tplRow) {
    tplRow.textContent = '';
    for (var i = 0; i < _kanban.templates.length; i++) {
      var tpl = _kanban.templates[i];
      if (!tpl || !tpl.id) continue;
      var btn = _el('button', {
        className: 'kanban-tpl-btn' + ((_kanban.config.template === tpl.id) ? ' active' : ''),
        title: tpl.name,
        children: [(tpl.icon || '') + ' ' + tpl.name]
      });
      (function (id) {
        btn.addEventListener('click', function () { kanbanApplyTemplate(id); });
      })(tpl.id);
      tplRow.appendChild(btn);
    }
  }
  var gb = $('kanbanGroupBy');
  if (gb) {
    gb.innerHTML = '';
    gb.appendChild(_el('option', { value: 'project', children: ['项目'] }));
    gb.appendChild(_el('option', { value: 'category', children: ['分类'] }));
    gb.appendChild(_el('option', { value: 'tag', children: ['标签'] }));
    gb.value = _kanban.config.groupBy || 'project';
  }
  var sb = $('kanbanSortBy');
  if (sb) {
    sb.innerHTML = '';
    sb.appendChild(_el('option', { value: 'day', children: ['日期'] }));
    sb.appendChild(_el('option', { value: 'name', children: ['名称'] }));
    sb.appendChild(_el('option', { value: 'blocks', children: ['活跃块数'] }));
    sb.appendChild(_el('option', { value: 'records', children: ['记录数'] }));
    sb.value = _kanban.config.sortBy || 'day';
  }
  var rg = $('kanbanRange');
  if (rg) {
    rg.innerHTML = '';
    var curRange = Number(_kanban.config.rangeDays) || 14;
    var ranges = [7, 14, 30, 90, 180, 366];
    if (ranges.indexOf(curRange) === -1) ranges.push(curRange);
    ranges.sort(function (a, b) { return a - b; });
    for (var j = 0; j < ranges.length; j++) {
      rg.appendChild(_el('option', { value: String(ranges[j]), children: [ranges[j] + ' 天'] }));
    }
    rg.value = String(curRange);
  }
  var vs = $('kanbanViewSelect');
  if (vs) {
    vs.innerHTML = '';
    vs.appendChild(_el('option', { value: '', children: ['— 未保存 —'] }));
    var names = Object.keys(_kanban.views);
    names.sort();
    for (var k = 0; k < names.length; k++) {
      vs.appendChild(_el('option', { value: names[k], children: [names[k]] }));
    }
    vs.value = _kanban.active || '';
  }
  var fp = $('kanbanFilterProject'); if (fp) fp.value = _kanban.config.filters.project || '';
  var fc = $('kanbanFilterCategory'); if (fc) fc.value = _kanban.config.filters.category || '';
  var ft = $('kanbanFilterTag'); if (ft) ft.value = _kanban.config.filters.tag || '';
  var fx = $('kanbanFilterText'); if (fx) fx.value = _kanban.config.filters.text || '';
  kanbanUpdateStatus();
}

// 状态条：当前视图/模板 + 未保存标记

function kanbanUpdateStatus() {
  var st = $('kanbanStatus');
  if (!st) return;
  st.textContent = '';
  var groupNames = { project: '项目', category: '分类', tag: '标签' };
  var frag = document.createDocumentFragment();
  if (_kanban.active) {
    frag.appendChild(_el('span', { children: ['视图：'] }));
    frag.appendChild(_el('b', { children: [_kanban.active] }));
  } else if (_kanban.config && _kanban.config.template) {
    var tplName = _kanban.config.template;
    for (var i = 0; i < _kanban.templates.length; i++) {
      if (_kanban.templates[i] && _kanban.templates[i].id === _kanban.config.template) { tplName = _kanban.templates[i].name || tplName; break; }
    }
    frag.appendChild(_el('span', { children: ['模板：'] }));
    frag.appendChild(_el('b', { children: [tplName] }));
  } else {
    frag.appendChild(_el('span', { children: ['分组：'] }));
    frag.appendChild(_el('b', { children: [groupNames[_kanban.config.groupBy] || '项目'] }));
  }
  if (_kanban.dirty) frag.appendChild(_el('span', { className: 'kb-unsaved', children: [' · 未保存'] }));
  st.appendChild(frag);
}

// ── 数据加载与刷新 ──

async function kanbanRefresh() {
  if (_kanban._loading) return;
  _kanban._loading = true;
  var board = $('kanbanBoard');
  if (board) { board.textContent = ''; board.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] })); }
  kanbanSyncConfigFromUI();
  var rangeDays = Number(_kanban.config.rangeDays) || 14;
  var to = window.api.todayKey();
  var from = _kbShiftDay(to, -(rangeDays - 1));
  try {
    var r = await window.api.cmd('kanban-get-data', { from: from, to: to });
    if (!_isErr(r) && Array.isArray(r && r.days)) {
      _kanban.days = r.days;
      _kanban.rangeFrom = (r && r.from) || '';
      _kanban.rangeTo = (r && r.to) || '';
    } else {
      _kanban.days = [];
    }
  } catch (e) {
    console.warn('[kanban] get-data', e);
    _kanban.days = [];
  }
  _kanban._loading = false;
  kanbanUpdateStatus();
  kanbanRenderBoard();
}

// 从工具栏控件回读配置到 _kanban.config（数据-change/input 统一入口）

function kanbanSyncConfigFromUI() {
  if (!_kanban.config || typeof _kanban.config !== 'object') _kanban.config = _kanbanDefaultConfig();
  var cfg = _kanban.config;
  var gb = $('kanbanGroupBy'); if (gb) cfg.groupBy = gb.value || 'project';
  var sb = $('kanbanSortBy'); if (sb) cfg.sortBy = sb.value || 'day';
  var rg = $('kanbanRange'); if (rg) cfg.rangeDays = Number(rg.value) || 14;
  if (!cfg.filters || typeof cfg.filters !== 'object') cfg.filters = { project: '', category: '', tag: '', text: '' };
  var fp = $('kanbanFilterProject'); if (fp) cfg.filters.project = fp.value;
  var fc = $('kanbanFilterCategory'); if (fc) cfg.filters.category = fc.value;
  var ft = $('kanbanFilterTag'); if (ft) cfg.filters.tag = ft.value;
  var fx = $('kanbanFilterText'); if (fx) cfg.filters.text = fx.value;
}

// ── 模板 / 视图切换 ──

function kanbanApplyTemplate(id) {
  var tpl = null;
  for (var i = 0; i < _kanban.templates.length; i++) {
    if (_kanban.templates[i] && _kanban.templates[i].id === id) { tpl = _kanban.templates[i]; break; }
  }
  if (!tpl || !tpl.config) return;
  var cfg = tpl.config;
  _kanban.config = {
    groupBy: (cfg.groupBy === 'category' || cfg.groupBy === 'tag') ? cfg.groupBy : 'project',
    sortBy: (cfg.sortBy === 'day' || cfg.sortBy === 'name' || cfg.sortBy === 'blocks' || cfg.sortBy === 'records') ? cfg.sortBy : 'day',
    order: (cfg.order === 'asc') ? 'asc' : 'desc',
    rangeDays: (typeof cfg.rangeDays === 'number' && cfg.rangeDays > 0) ? cfg.rangeDays : 14,
    template: (tpl.id || ''),
    filters: { project: '', category: '', tag: '', text: '' }
  };
  _kanban.active = '';
  _kanban.dirty = true;
  kanbanInitToolbar();
  kanbanRefresh();
}


function kanbanApplyView() {
  var sel = $('kanbanViewSelect');
  if (!sel) return;
  var name = sel.value || '';
  if (!name) {
    _kanban.active = '';
    _kanban.dirty = true;
    kanbanUpdateStatus();
    return;
  }
  var cfg = _kanban.views[name];
  if (!cfg || typeof cfg !== 'object') { showToast('❌ 视图不存在: ' + name); return; }
  _kanban.config = _kanbanConfigFromStored(cfg);
  _kanban.active = name;
  _kanban.dirty = false;
  kanbanInitToolbar();
  kanbanRefresh();
}

// ── 视图保存 / 删除（Electron 无 window.prompt，用轻量 overlay 取名） ──

function kanbanSaveViewPrompt() {
  var box = $('kanbanPrompt');
  var input = $('kanbanPromptInput');
  if (!box || !input) return;
  input.value = _kanban.active || '我的看板';
  box.classList.add('open');
  setTimeout(function () { input.focus(); input.select(); }, 30);
}

async function kanbanPromptConfirm() {
  var box = $('kanbanPrompt');
  var input = $('kanbanPromptInput');
  if (!box || !input) return;
  var name = (input.value || '').trim();
  if (!name) { showToast('⚠️ 请输入视图名称'); return; }
  kanbanSyncConfigFromUI();
  try {
    var r = await window.api.cmd('kanban-save-view', { name: name, config: _kanbanCloneConfig(_kanban.config) });
    if (_isErr(r)) { showToast('❌ 保存视图失败: ' + ((r && r.reason) || '未知原因')); return; }
    box.classList.remove('open');
    _kanban.active = name;
    _kanban.views[name] = _kanbanCloneConfig(_kanban.config);
    _kanban.dirty = false;
    kanbanInitToolbar();
    kanbanUpdateStatus();
    showToast('✅ 视图「' + name + '」已保存');
  } catch (e) { console.warn('[kanban] save view', e); showToast('❌ 保存视图失败'); }
}

function kanbanPromptClose() {
  var box = $('kanbanPrompt');
  if (box) box.classList.remove('open');
}

function kanbanDeleteViewNow() {
  var name = _kanban.active;
  if (!name) { showToast('⚠️ 当前无命名视图可删除（模板/未保存）'); return; }
  var now = Date.now();
  if (!_kanban._deleteArmedAt || now - _kanban._deleteArmedAt > 3000) {
    _kanban._deleteArmedAt = now;
    showToast('⚠️ 再次点击「删除」确认删除视图「' + name + '」');
    return;
  }
  _kanban._deleteArmedAt = 0;
  _kanbanDeleteView(name);
}

async function _kanbanDeleteView(name) {
  try {
    var r = await window.api.cmd('kanban-delete-view', { name: name });
    if (_isErr(r)) { showToast('❌ 删除视图失败: ' + ((r && r.reason) || '未知原因')); return; }
    if (Object.prototype.hasOwnProperty.call(_kanban.views, name)) delete _kanban.views[name];
    _kanban.active = '';
    _kanban.dirty = true;
    kanbanInitToolbar();
    kanbanUpdateStatus();
    showToast('✅ 视图「' + name + '」已删除');
  } catch (e) { console.warn('[kanban] delete view', e); showToast('❌ 删除视图失败'); }
}

// ── 分组 / 排序 / 范围 / 过滤 ──

function kanbanChangeGroup() { kanbanSyncConfigFromUI(); _kanban.dirty = true; kanbanUpdateStatus(); kanbanRenderBoard(); }

function kanbanChangeSort() { kanbanSyncConfigFromUI(); _kanban.dirty = true; kanbanUpdateStatus(); kanbanRenderBoard(); }

function kanbanChangeRange() { kanbanSyncConfigFromUI(); _kanban.dirty = true; kanbanUpdateStatus(); kanbanRefresh(); }

function kanbanFilterTyped() {
  if (_kanban._filterTimer) clearTimeout(_kanban._filterTimer);
  _kanban._filterTimer = setTimeout(function () {
    _kanban._filterTimer = null;
    kanbanSyncConfigFromUI();
    _kanban.dirty = true;
    kanbanUpdateStatus();
    kanbanRenderBoard();
  }, 180);
}

function kanbanClearFilter() {
  var ids = ['kanbanFilterProject', 'kanbanFilterCategory', 'kanbanFilterTag', 'kanbanFilterText'];
  for (var i = 0; i < ids.length; i++) { var el = $(ids[i]); if (el) el.value = ''; }
  kanbanSyncConfigFromUI();
  _kanban.dirty = true;
  kanbanUpdateStatus();
  kanbanRenderBoard();
}

// ── 过滤 / 分列 / 排序（纯前端投影） ──

function kanbanFilterDays(days, filters) {
  var src = Array.isArray(days) ? days : [];
  var f = (filters && typeof filters === 'object') ? filters : {};
  var fp = String(f.project || '').toLowerCase().trim();
  var fc = String(f.category || '').toLowerCase().trim();
  var ft = String(f.tag || '').toLowerCase().trim();
  var fx = String(f.text || '').toLowerCase().trim();
  if (!fp && !fc && !ft && !fx) return src;
  var out = [];
  for (var i = 0; i < src.length; i++) {
    var d = src[i];
    if (!d || typeof d !== 'object') continue;
    var proj = String(d.project || '');
    var cat = String(d.category || '');
    var tagTxt = (Array.isArray(d.tags) ? d.tags.join(' ') : '');
    var textBlob = [String(d.description || ''), String(d.logNotes || ''), proj, cat, tagTxt].join(' ').toLowerCase();
    if (fp && proj.toLowerCase().indexOf(fp) === -1) continue;
    if (fc && cat.toLowerCase().indexOf(fc) === -1) continue;
    if (ft && tagTxt.toLowerCase().indexOf(ft) === -1) continue;
    if (fx && textBlob.indexOf(fx) === -1) continue;
    out.push(d);
  }
  return out;
}

// 卡片比较器：sortBy ∈ day|name|blocks|records，order ∈ asc|desc

function kanbanCardComparator(config) {
  var sortBy = (config && config.sortBy) || 'day';
  var order = (config && config.order === 'asc') ? 1 : -1;
  return function (a, b) {
    if (!a || !b) return 0;
    var av, bv;
    if (sortBy === 'name') { av = String(a.project || ''); bv = String(b.project || ''); }
    else if (sortBy === 'blocks') { av = Number(a.blocks) || 0; bv = Number(b.blocks) || 0; }
    else if (sortBy === 'records') { av = Number(a.records) || 0; bv = Number(b.records) || 0; }
    else { av = String(a.dayKey || ''); bv = String(b.dayKey || ''); }
    var cmp = (typeof av === 'number') ? (av - bv) : String(av).localeCompare(String(bv), 'zh-CN');
    return cmp * order;
  };
}

// 分列：project/category 每卡单列；tag 每卡可入多列（无标签 → 「未标签」列）。列内排序。

function kanbanColumnize(days, groupBy) {
  var cols = {};
  for (var i = 0; i < days.length; i++) {
    var d = days[i];
    if (!d || typeof d !== 'object') continue;
    if (groupBy === 'tag') {
      var tagList = (Array.isArray(d.tags) && d.tags.length) ? d.tags : ['未标签'];
      for (var t = 0; t < tagList.length; t++) {
        var tag = (typeof tagList[t] === 'string' && tagList[t]) ? tagList[t] : '未标签';
        if (!cols[tag]) cols[tag] = [];
        cols[tag].push(d);
      }
    } else if (groupBy === 'category') {
      var cat = String(d.category || '未分类');
      if (!cols[cat]) cols[cat] = [];
      cols[cat].push(d);
    } else {
      var proj = String(d.project || '未分类');
      if (!cols[proj]) cols[proj] = [];
      cols[proj].push(d);
    }
  }
  var ordered = {};
  var keys = Object.keys(cols).sort(function (a, b) {
    var aLast = (a === '未分类' || a === '未标签') ? 1 : 0;
    var bLast = (b === '未分类' || b === '未标签') ? 1 : 0;
    if (aLast !== bLast) return aLast - bLast;
    return a.localeCompare(b, 'zh-CN');
  });
  var cmp = kanbanCardComparator(_kanban.config);
  for (var k = 0; k < keys.length; k++) {
    cols[keys[k]].sort(cmp);
    ordered[keys[k]] = cols[keys[k]];
  }
  return ordered;
}

// ── 看板渲染 ──

function kanbanRenderBoard() {
  var board = $('kanbanBoard');
  if (!board) return;
  board.textContent = '';
  var groupBy = (_kanban.config && _kanban.config.groupBy) || 'project';
  var days = kanbanFilterDays(_kanban.days, _kanban.config.filters);
  if (!days.length) {
    board.appendChild(_el('div', {
      className: 'empty',
      children: [_kanban.days.length ? '🔍 无匹配当前过滤条件的数据' : '📭 当前日期范围暂无数据，试试调大「范围」或点击「刷新」']
    }));
    return;
  }
  var cols = kanbanColumnize(days, groupBy);
  var frag = document.createDocumentFragment();
  var keys = Object.keys(cols);
  for (var i = 0; i < keys.length; i++) {
    frag.appendChild(kanbanBuildColumn(keys[i], cols[keys[i]], groupBy));
  }
  board.appendChild(frag);
}


function kanbanBuildColumn(name, days, groupBy) {
  var col = _el('div', { className: 'kanban-col' });
  col._kbColumn = name;
  var head = _el('div', { className: 'kanban-col-head' });
  var dotCls = 'kanban-col-dot' + ((groupBy === 'category') ? (' ' + (_CAT_CLASS[name] || 'un')) : '');
  head.appendChild(_el('span', { className: dotCls }));
  head.appendChild(_el('span', { className: 'kanban-col-name', title: name, children: [name] }));
  head.appendChild(_el('span', { className: 'kanban-col-count', children: [String(days.length)] }));
  col.appendChild(head);
  var body = _el('div', { className: 'kanban-col-body' });
  body._kbColumn = name;
  for (var i = 0; i < days.length; i++) {
    body.appendChild(kanbanBuildCard(days[i], groupBy));
  }
  body.addEventListener('dragover', function (e) {
    if (!e.dataTransfer || !e.dataTransfer.types || e.dataTransfer.types.indexOf('text/plain') === -1) return;
    e.preventDefault();
    body.classList.add('over');
  });
  body.addEventListener('dragleave', function () { body.classList.remove('over'); });
  body.addEventListener('drop', function (e) {
    e.preventDefault();
    body.classList.remove('over');
    kanbanDrop(e, body);
  });
  col.appendChild(body);
  return col;
}

// 卡片 = 日条目：日期 / 描述预览 / 项目·分类·标签 chips / 块数·记录数 / 拖拽

function kanbanBuildCard(day, groupBy) {
  var field = (groupBy === 'category') ? 'category' : ((groupBy === 'tag') ? '' : 'project');
  var _kbDragging = false; // 拖拽标记：dragstart 置 true、dragend 置 false，防止拖拽结束后误触 click
  var card = _el('div', { className: 'kanban-card', style: 'cursor:pointer;' });
  card.title = day.dayKey + ' · ' + day.project + ' · ' + day.category;
  var top = _el('div', { className: 'kanban-card-top' });
  top.appendChild(_el('span', { className: 'kanban-card-date', children: [day.dayKey || ''] }));
  var hints = _el('span', { className: 'kanban-card-hints' });
  if (day.hasLog) hints.appendChild(_el('span', { title: '含日志详情', children: ['📘'] }));
  if (day.logNotes) hints.appendChild(_el('span', { title: '含备注', children: ['📝'] }));
  top.appendChild(hints);
  card.appendChild(top);
  var title = String(day.description || day.logNotes || '');
  if (title) {
    card.appendChild(_el('div', { className: 'kanban-card-title', title: title, children: [title] }));
  }
  var chips = _el('div', { className: 'kanban-card-chips' });
  if (day.project && groupBy !== 'project') {
    chips.appendChild(_el('span', { className: 'kanban-chip', title: '项目', children: [day.project] }));
  }
  if (day.category && groupBy !== 'category') {
    chips.appendChild(_el('span', { className: 'kanban-chip cat', title: '分类', children: [day.category] }));
  }
  var tagList = Array.isArray(day.tags) ? day.tags : [];
  for (var i = 0; i < tagList.length; i++) {
    chips.appendChild(_el('span', { className: 'kanban-chip', title: '标签', children: ['#' + tagList[i]] }));
  }
  card.appendChild(chips);
  var foot = _el('div', { className: 'kanban-card-foot' });
  foot.appendChild(_el('span', { className: 'kb-foot-item', children: ['⏱ ' + (Number(day.blocks) || 0) + ' 块'] }));
  foot.appendChild(_el('span', { className: 'kb-foot-item', children: ['📊 ' + (Number(day.records) || 0) + ' 条'] }));
  card.appendChild(foot);
  // 项目 / 分类分组下可拖拽改分组键；标签分组下卡片可属多列，禁用拖拽
  if (field) {
    card.draggable = true;
    card.addEventListener('dragstart', function (e) {
      _kbDragging = true;
      try {
        e.dataTransfer.setData('text/plain', JSON.stringify({ dayKey: day.dayKey, field: field }));
        if (e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(card, 20, 20);
        e.dataTransfer.effectAllowed = 'move';
        card.classList.add('dragging');
      } catch (err) { /* 忽略：某些环境下 setDragImage 不可用 */ }
    });
    card.addEventListener('dragend', function () { _kbDragging = false; card.classList.remove('dragging'); });
  } else {
    card.title = card.title + '（标签模式下不可拖拽移动）';
  }
  // 点击卡片 → 打开该日日志详情（钻取入口，同时间轴 _tlDayRow）；拖拽进行中的 click 忽略
  card.addEventListener('click', function () { if (_kbDragging) return; gotoDiaryDetail(day.dayKey); });
  return card;
}

// ── 拖拽落列：改变该日条目分组键 → 存 user-custom/views.json（覆盖层，不动源 JSON） ──

function kanbanDrop(e, body) {
  if (!body || !body._kbColumn) return;
  var raw = '';
  try { raw = (e.dataTransfer && e.dataTransfer.getData('text/plain')) || ''; } catch (err) { raw = ''; }
  if (!raw) return;
  var info = null;
  try { info = JSON.parse(raw); } catch (err) { info = null; }
  if (!info || typeof info.dayKey !== 'string' || !info.dayKey) return;
  var field = (info.field === 'category') ? 'category' : 'project';
  var newValue = String(body._kbColumn || '').trim();
  if (!newValue) return;
  var current = _kanbanDayValue(info.dayKey, field);
  if (current === newValue) return;
  _kanbanSetCardOverride(info.dayKey, field, newValue);
}


function _kanbanDayValue(dayKey, field) {
  for (var i = 0; i < _kanban.days.length; i++) {
    var d = _kanban.days[i];
    if (d && d.dayKey === dayKey) {
      return (field === 'category') ? String(d.category || '') : String(d.project || '');
    }
  }
  return '';
}


async function _kanbanSetCardOverride(dayKey, field, value) {
  try {
    var r = await window.api.cmd('kanban-set-override', { dayKey: dayKey, field: field, value: value });
    if (_isErr(r)) { showToast('❌ 保存分组失败: ' + ((r && r.reason) || '未知原因')); return; }
    var found = null;
    for (var i = 0; i < _kanban.days.length; i++) {
      if (_kanban.days[i] && _kanban.days[i].dayKey === dayKey) { found = _kanban.days[i]; break; }
    }
    if (found) {
      if (field === 'category') found.category = value;
      else found.project = value;
    }
    _kanban.dirty = true;
    showToast('✅ 已移动到「' + value + '」');
    kanbanUpdateStatus();
    kanbanRenderBoard();
  } catch (e) { console.warn('[kanban] set-override', e); showToast('❌ 保存分组失败'); }
}

// ═══════════════════════ 事件驱动采集模式 (P2) — 补充采集源（默认关） ═══════════════════════
// 决策逻辑收敛在 services/capture-mode.js（空闲跳过 / 静态屏跳过 / 活动恢复截图），本区块只做
// 薄 UI：设置页下拉切换采集模式 + 状态提示。约定：UI 函数均注册进 ALLOWED_CLICK_FNS。

