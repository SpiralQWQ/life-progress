// renderer/features/customize.js — 自定义域：renderCustomize/cust*（别名/分类/标签覆写）。对应主进程 customize。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

async function renderCustomize() {
  var aliasBox = $('custAliasBox'), catBox = $('custCatBox');
  if (aliasBox) { aliasBox.textContent = ''; aliasBox.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] })); }
  if (catBox) { catBox.textContent = ''; catBox.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] })); }
  var r = null;
  try { r = await window.api.cmd('customize-load', {}); } catch (e) { console.warn('[renderCustomize]', e); }
  var ov = _unwrapIpc(r, ['overrides', 'result']);
  if (!ov || typeof ov !== 'object') ov = {};
  _renderAliasEditor((ov.projectAliases || {}));
  _renderCatEditor((ov.categoryByProject || {}));
  custLoadDayTagsNow();
  renderGoals();
  renderPrivacy();
  renderPipes();
}

function _renderAliasEditor(aliases) {
  var box = $('custAliasBox'); if (!box) return;
  box.textContent = '';
  var keys = Object.keys(aliases);
  if (!keys.length) { box.appendChild(_el('div', { className: 'empty', children: ['暂无别名，可添加 raw → canonical 映射'] })); return; }
  keys.forEach(function (raw) {
    var row = _el('div', { className: 'cust-row' });
    row.appendChild(_el('span', { className: 'cust-row-key', children: [raw] }));
    row.appendChild(_el('span', { className: 'cust-row-arrow', children: ['→'] }));
    row.appendChild(_el('span', { className: 'cust-row-val', children: [String(aliases[raw])] }));
    var del = _el('button', { className: 'btn csp-btn-sm11 csp-btn-danger', children: ['✕ 删除'] });
    del.addEventListener('click', function () { custSetOverride('projectAliases', raw, null); });
    row.appendChild(del);
    box.appendChild(row);
  });
}

function custAddAlias() {
  var raw = $('custAliasRaw'), canon = $('custAliasCanon');
  var r = (raw && raw.value || '').trim(), c = (canon && canon.value || '').trim();
  if (!r) { showToast('⚠️ 请输入原始项目名'); return; }
  if (!c) { showToast('⚠️ 请输入规范化名称'); return; }
  custSetOverride('projectAliases', r, c);
}

function _renderCatEditor(cats) {
  var box = $('custCatBox'); if (!box) return;
  box.textContent = '';
  var keys = Object.keys(cats);
  if (!keys.length) { box.appendChild(_el('div', { className: 'empty', children: ['暂无分类覆盖，可添加 项目 → 分类 映射'] })); return; }
  keys.forEach(function (proj) {
    var row = _el('div', { className: 'cust-row' });
    row.appendChild(_el('span', { className: 'cust-row-key', children: [proj] }));
    row.appendChild(_el('span', { className: 'cust-row-arrow', children: ['→'] }));
    row.appendChild(_el('span', { className: 'cust-row-val', children: [String(cats[proj])] }));
    var del = _el('button', { className: 'btn csp-btn-sm11 csp-btn-danger', children: ['✕ 删除'] });
    del.addEventListener('click', function () { custSetOverride('categoryByProject', proj, null); });
    row.appendChild(del);
    box.appendChild(row);
  });
}

function custAddCategory() {
  var proj = $('custCatProject'), val = $('custCatValue');
  var p = (proj && proj.value || '').trim(), v = (val && val.value || '').trim();
  if (!p) { showToast('⚠️ 请输入项目名'); return; }
  if (!v) { showToast('⚠️ 请输入分类'); return; }
  custSetOverride('categoryByProject', p, v);
}

async function custSetOverride(kind, key, value) {
  var r = null;
  try { r = await window.api.cmd('customize-set', { kind: kind, key: key, value: value === undefined ? null : value }); } catch (e) { console.warn('[customize-set]', e); }
  if (r && r.ok === false) { showToast('❌ 保存失败: ' + (r.reason || '未知原因')); return; }
  showToast('✅ 已保存');
  renderCustomize();
}

async function custLoadDayTags(dk) {
  var key = (typeof dk === 'string' && dk) ? dk : todayStr();
  var st = $('custDayStatus');
  if (st) st.textContent = '📅 ' + key;
  var r = null;
  try { r = await window.api.cmd('customize-tags', { dayKey: key }); } catch (e) { console.warn('[customize-tags]', e); }
  var t = _unwrapIpc(r, ['tags', 'result']);
  if (!t || typeof t !== 'object') t = { tags: [], notes: '' };
  var tagsIn = $('custDayTags'), notesIn = $('custDayNotes');
  if (tagsIn) tagsIn.value = Array.isArray(t.tags) ? t.tags.join(', ') : '';
  if (notesIn) notesIn.value = t.notes || '';
}

function custLoadDayTagsNow() {
  var date = $('custDayDate');
  custLoadDayTags((date && date.value) || todayStr());
}

async function custSaveTags() {
  var date = $('custDayDate'), tagsIn = $('custDayTags'), notesIn = $('custDayNotes');
  var key = (date && date.value) || todayStr();
  var tags = (tagsIn && tagsIn.value || '').split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s; });
  var notes = (notesIn && notesIn.value || '').trim();
  custSetOverride('tagsByDay', key, { tags: tags, notes: notes });
}

// ═══════════════════════ 日志详情 · 手动补记 + 屏幕之外 ═══════════════════════
// 纯新增（不触碰既有 sections 渲染逻辑）：_renderDayLogDetail 末尾异步补充
// ① 屏幕之外间隔条（按时间插入 sections 之间，纯标注）② 📝 手动补记区块。
// IPC 契约：screen-off→{gaps}、manual-list→{notes}、manual-add→{ok,note|reason}、
// manual-delete→{ok}；main.js 由后端 Agent 侧提供。

