// ═══════════════════════ GALLERY TAB + RECORDS BROWSER ═══════════════════════
// ── State ──
var _galleryDate = todayStr();
var _galleryItems = [], _galleryFiltered = [], _gallerySelected = new Set();
var _galleryViewerIdx = 0, _galleryCompareMode = false, _galleryCompareIndices = [];
var _galleryRecordsMode = false, _galleryRecords = [];
var _galleryRecordsExpanded = new Set();
var _galleryMultiMode = false;

// ── Toggle between gallery grid and records list mode ──
function toggleGalleryRecordsMode() {
  // [Issue 1] Guard: multi-day mode has no records view — records only load for
  // the single _galleryDate, so entering it here would break the grouped view.
  if (_galleryMultiMode) {
    showToast('⚠️ 多日模式下暂不支持活动记录');
    return;
  }
  _galleryRecordsMode = !_galleryRecordsMode;
  var btn = $('galleryRecordsToggle');
  if (btn) btn.textContent = _galleryRecordsMode ? '📋 截图浏览' : '📝 活动记录';
  if (_galleryRecordsMode) { loadGalleryRecords(); } else { renderGallery(); }
  var fb = document.querySelector(".gallery-filter-bar");
  if (fb) fb.style.display = _galleryRecordsMode ? "none" : "flex";
}

// ── Toggle between single-day and multi-day gallery mode ──
function switchGalleryMode() {
  _galleryMultiMode = !_galleryMultiMode;
  var toggleBtn = $('galleryModeToggle');
  if (toggleBtn) toggleBtn.textContent = _galleryMultiMode ? '📅 单日' : '📅 多日';
  var dateBar = $('galleryDateBar');
  var multiBar = $('galleryMultiDateBar');
  var filterBar = document.querySelector('.gallery-filter-bar');
  var batchBar = $('galleryBatchBar');
  var infoEl = $('galleryMultiInfo');
  // Exit records mode when entering multi-day mode
  if (_galleryMultiMode && _galleryRecordsMode) {
    _galleryRecordsMode = false;
    var rBtn = $('galleryRecordsToggle');
    if (rBtn) rBtn.textContent = '📝 活动记录';
  }
  if (dateBar) dateBar.style.display = _galleryMultiMode ? 'none' : '';
  if (multiBar) multiBar.style.display = _galleryMultiMode ? 'flex' : 'none';
  // Prefill multi-day range with last 7 days (ending today) when inputs are empty
  if (_galleryMultiMode) {
    var _gms = $('galleryMultiStartDate'), _gme = $('galleryMultiEndDate');
    if (_gms && !_gms.value) _gms.value = dateKey(new Date(Date.now() - 6 * MS_PER_DAY));
    if (_gme && !_gme.value) _gme.value = dateKey(new Date());
    // Re-render the grid immediately in multi-day mode so the prefilled 7-day
    // range shows right away instead of leaving the previous single-day grid stale.
    loadMultiDayGallery();
    // [Issue 1] Hide the single-day '📝 活动记录' toggle in multi-day mode — it
    // loads records for the stale single-day _galleryDate and would corrupt the
    // grouped multi-day view when toggled back.
    var _rT = $('galleryRecordsToggle'); if (_rT) _rT.style.display = 'none';
  }
  // [Issue 2] Keep filter bar visible (flex) in multi-day mode; when back to
  // single-day, restore per current records mode (none in records, flex otherwise)
  if (filterBar) filterBar.style.display = _galleryMultiMode ? 'flex' : (_galleryRecordsMode ? 'none' : 'flex');
  // [Issue 1] Hide regular batch bar in multi-day; a dedicated multi-day batch bar is used instead
  if (batchBar) batchBar.style.display = 'none';
  if (infoEl) infoEl.textContent = _galleryMultiMode ? '浏览多日截图，按日期分组' : '';
  if (!_galleryMultiMode) {
    // Hide multi-day batch bar & clear stale multi-day selection (display-update fix)
    var _mbb = $('galleryMultiBatchBar');
    if (_mbb) _mbb.style.display = 'none';
    _gallerySelected = new Set();
    // Reset back to single-day view with records mode off
    _galleryRecordsMode = false;
    var rBtn = $('galleryRecordsToggle');
    if (rBtn) { rBtn.textContent = '📝 活动记录'; rBtn.style.display = ''; }
    loadGallery();
  }
}

function renderMultiDayGallery() {
  var grid = $('galleryGrid'), cnt = $('galleryCount'), fc = $('galleryFilterCount'), multiCnt = $('galleryMultiDateCount');
  if (!grid) return;
  // Stale-completion guard: only render the multi-day layout while multi-day mode is active.
  // Without this, an in-flight loadMultiDayGallery() completing after the user toggled back to
  // single-day mode would overwrite the single-day grid with a multi-day grouped layout.
  if (!_galleryMultiMode) return;
  // Hide single-day chrome in multi-day mode: '🗑 删除当日全部截图' and the single-day
  // batch bar operate on the hidden _galleryDate, which is not the range on screen.
  var dda = $('galleryDeleteAllDate'); if (dda) dda.style.display = 'none';
  var sbb = $('galleryBatchBar'); if (sbb) sbb.style.display = 'none';
  var _rT = $('galleryRecordsToggle'); if (_rT) _rT.style.display = 'none';
  // Render from _galleryFiltered so the active search filter stays effective in
  // multi-day mode. Callers (loadMultiDayGallery / applyGalleryFilter / clearGalleryFilter
  // / batchDeleteMultiDay) keep _galleryFiltered in sync; the viewer navigates by
  // _galleryFiltered index.
  var items = _galleryFiltered;
  grid.textContent = '';
  grid.style.columnCount = '1'; // override CSS column-count 4 for date-grouped layout
  if (cnt) cnt.textContent = items.length + ' 张截图 (多日)';
  if (fc) fc.textContent = items.length < _galleryItems.length ? '筛选: ' + items.length + '/' + _galleryItems.length : '';
  if (multiCnt) multiCnt.textContent = items.length > 0 ? '共 ' + items.length + ' 张' : '';
  // [Issue 1] Show multi-day batch bar with items count and selection controls
  _showMultiDayBatchBar();
  if (!items.length) {
    var placeholder = document.createElement('div'); placeholder.className = 'placeholder';
    placeholder.textContent = _galleryFiltered.length < _galleryItems.length ? '🔍 无匹配结果' : '📭 所选日期范围内暂无截图';
    grid.appendChild(placeholder);
    return;
  }
  // Group by _date
  var groups = {};
  items.forEach(function(item) {
    var d = item._date || '';
    if (!groups[d]) groups[d] = [];
    groups[d].push(item);
  });
  var sortedDates = Object.keys(groups).sort();
  // Build index map once to avoid O(n^2) _galleryItems.indexOf lookups per render
  var idxMap = new Map(_galleryItems.map(function(it, i) { return [it, i]; }));
  sortedDates.forEach(function(dateKey) {
    // Date section header
    var header = document.createElement('div');
    header.style.cssText = 'width:100%;padding:10px 8px 6px;margin-top:8px;font-size:13px;font-weight:700;color:var(--accent);border-bottom:1px solid rgba(var(--accent-rgb),.25)';
    var today = todayStr();
    var label = dateKey === today ? dateKey + ' (今天)' : dateKey;
    header.textContent = label + '  —  ' + groups[dateKey].length + ' 张';
    grid.appendChild(header);
    // Items for this date
    groups[dateKey].forEach(function(item) {
      var _ri = idxMap.get(item);
      var realIdx = _ri === undefined ? -1 : _ri;
      var sel = realIdx !== -1 && _gallerySelected.has(realIdx);
      var gi = document.createElement('div'); gi.className = 'gallery-item' + (sel ? ' selected' : '');
      // [Issue 1] Add selection checkbox for multi-day batch operations
      var check = document.createElement('div'); check.className = 'gallery-item-check'; check.textContent = sel ? '✓' : '';
      check.addEventListener('click', function(e) { e.stopPropagation(); _multiDayToggleItem(realIdx); });
      gi.appendChild(check);
      var img = document.createElement('img');
      img.src = _safeImageUrl(item);
      img.alt = item.time || item.filename || '截图';
      img.loading = 'lazy';
      img.addEventListener('click', function() {
        // openGalleryViewer expects an index into _galleryFiltered
        var idx = _galleryFiltered.indexOf(item);
        if (idx !== -1) openGalleryViewer(idx);
      });
      gi.appendChild(img);
      var info = document.createElement('div'); info.className = 'gallery-item-info';
      var timeSpan = document.createElement('span'); timeSpan.className = 'gallery-item-time';
      timeSpan.textContent = (item.time || item.filename || '截图') + '  ' + (item._date || '');
      info.appendChild(timeSpan); gi.appendChild(info);
      grid.appendChild(gi);
    });
  });
  _updateMultiDaySelectedCount();
}

// [Issue 1] — Multi-day batch bar and selection helpers
function _showMultiDayBatchBar() {
  var mbb = $('galleryMultiBatchBar');
  if (!mbb) {
    // Create the multi-day batch bar once
    var insertAfter = $('galleryMultiDateBar') || $('galleryDateBar') || $('galleryGrid');
    if (!insertAfter) return;
    var parent = insertAfter.parentNode || insertAfter;
    if (!parent) return;
    mbb = document.createElement('div');
    mbb.id = 'galleryMultiBatchBar';
    mbb.className = 'gallery-batch-bar';
    mbb.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;flex-wrap:wrap;min-height:32px;border-top:1px solid var(--ov-a06);margin:2px 0 0';
    mbb.innerHTML =
      '<label class="csp-fr4 csp-wsnw csp-chk-gallery"><input type="checkbox" id="galleryMultiSelectAll" data-change="toggleAllMultiDayItems()"> 全选</label>' +
      '<span class="csp-desc12 csp-wsnw csp-fw6 csp-tbody" id="galleryMultiSelectedCount">已选 0 张</span>' +
      '<button class="btn csp-btn-sm12 csp-btn-accent" data-click="batchExportMultiDay">📦 导出选中</button>' +
      '<button class="btn csp-btn-sm12 csp-btn-danger" data-click="batchDeleteMultiDay">🗑️ 删除选中</button>' +
      '<span class="csp-f1"></span>' +
      '<button class="btn csp-btn-sm11 csp-tdim" data-click="clearMultiDaySelection">✕ 取消选择</button>';
    // Insert after the multi-date bar or date bar
    var ref = $('galleryMultiDateBar') || $('galleryDateBar');
    if (ref && ref.parentNode) {
      ref.parentNode.insertBefore(mbb, ref.nextSibling);
    } else {
      // Fallback: insert before gallery grid
      var gg = $('galleryGrid');
      if (gg && gg.parentNode) gg.parentNode.insertBefore(mbb, gg);
    }
  }
  mbb.style.display = 'flex';
  // data-change attribute on checkbox handles the event via delegation (no onchange duplicate)
  _updateMultiDaySelectedCount();
}

function _multiDayToggleItem(realIdx) {
  if (realIdx < 0 || realIdx >= _galleryItems.length) return;
  if (_gallerySelected.has(realIdx)) _gallerySelected.delete(realIdx);
  else _gallerySelected.add(realIdx);
  // Re-render to update checkmarks
  renderMultiDayGallery();
}

function _updateMultiDaySelectedCount() {
  var el = $('galleryMultiSelectedCount');
  if (el) el.textContent = '已选 ' + _gallerySelected.size + ' 张';
  var allCb = $('galleryMultiSelectAll');
  // Compare against the visible (_galleryFiltered) set so 全选 stays consistent
  // when a search filter is active in multi-day mode (matches single-day behavior).
  if (allCb) allCb.checked = _gallerySelected.size > 0 && _gallerySelected.size === _galleryFiltered.length;
}

function toggleAllMultiDayItems() {
  var cb = $('galleryMultiSelectAll');
  // Select only items currently visible in the filtered multi-day view, so
  // batch delete/export never touches items hidden by an active search filter.
  if (cb && cb.checked) { var idxMap = new Map(_galleryItems.map(function(it, i) { return [it, i]; })); _galleryFiltered.forEach(function(item) { var ri = idxMap.get(item); if (ri !== undefined) _gallerySelected.add(ri); }); }
  else _gallerySelected = new Set();
  renderMultiDayGallery();
}

function clearMultiDaySelection() {
  _gallerySelected = new Set();
  renderMultiDayGallery();
}

function _groupSelectedFilenamesByDate(indices) {
  if (indices.some(function(i){return i >= _galleryItems.length;})) { showToast('⚠️ 选择已过期，请重新选择'); return null; }
  var byDate = {};
  indices.forEach(function(i) {
    var item = _galleryItems[i];
    var d = item._date || '';
    if (!byDate[d]) byDate[d] = [];
    byDate[d].push(item.filename);
  });
  return byDate;
}

async function batchExportMultiDay() {
  if (_gallerySelected.size === 0) { showToast('⚠️ 请先选择截图'); return; }
  var byDate = _groupSelectedFilenamesByDate(Array.from(_gallerySelected));
  if (!byDate) return;
  var dateKeys = Object.keys(byDate);
  var totalExported = 0;
  for (var di = 0; di < dateKeys.length; di++) {
    var dk = dateKeys[di];
    var filenames = byDate[dk].filter(Boolean);
    if (!filenames.length) continue;
    try {
      var r = await window.api.cmd('export-screenshots', { dateKey: dk, filenames: filenames });
      if (r && r.ok) totalExported += filenames.length;
    } catch(e) { console.warn('[batchExportMultiDay]', dk, e); }
  }
  showToast('✅ 已导出 ' + totalExported + ' 张截图，共 ' + dateKeys.length + ' 天');
}

async function batchDeleteMultiDay() {
  if (_gallerySelected.size === 0) { showToast('⚠️ 请先选择截图'); return; }
  if (!confirm('⚠️ 确认删除选中的 ' + _gallerySelected.size + ' 张截图（跨多日）？此操作不可恢复！')) return;
  var selectedIdx = Array.from(_gallerySelected);
  var byDate = _groupSelectedFilenamesByDate(selectedIdx);
  if (!byDate) return;
  var dateKeys = Object.keys(byDate);
  var totalDeleted = 0;
  for (var di = 0; di < dateKeys.length; di++) {
    var dk = dateKeys[di];
    var filenames = byDate[dk].filter(Boolean);
    if (!filenames.length) continue;
    try {
      var r = await window.api.cmd('gallery-delete-screenshots', { dateKey: dk, filenames: filenames });
      if (r && r.ok) totalDeleted += filenames.length;
    } catch(e) { console.warn('[batchDeleteMultiDay]', dk, e); }
  }
  // Remove deleted items from _galleryItems
  var delSet = new Set(selectedIdx);
  _galleryItems = _galleryItems.filter(function(_, i) { return !delSet.has(i); });
  _gallerySelected = new Set();
  var _delIdxMap = new Map(_galleryItems.map(function(it, i) { return [it, i]; }));
  _galleryFiltered = _galleryFiltered.filter(function(item) { return _delIdxMap.get(item) !== undefined; });
  renderMultiDayGallery();
  showToast('✅ 已删除 ' + totalDeleted + ' 张截图，共 ' + dateKeys.length + ' 天');
}

async function loadMultiDayGallery() {
  var startInput = $('galleryMultiStartDate');
  var endInput = $('galleryMultiEndDate');
  var grid = $('galleryGrid');
  if (!startInput || !endInput || !grid) return;
  var startDate = startInput.value, endDate = endInput.value;
  if (!startDate || !endDate) { showToast('⚠️ 请选择起止日期'); return; }
  if (startDate > endDate) { showToast('⚠️ 起始日期不能晚于结束日期'); return; }
  grid.textContent='';grid.appendChild(_el('span',{style:'color:var(--dim);padding:20px;display:block;text-align:center',children:['⏳ 批量加载截图...']}));
  var allItems = [];
  var current = new Date(startDate + 'T12:00:00');
  var end = new Date(endDate + 'T12:00:00');
  while (current <= end) {
    var dk = dateKey(current);
    try {
      var r = await _fetchAllIPCData('get-screenshots', { dayKey: dk }, _scrExtractor);
      var items = r.items.map(function(item) {
        var obj = _normalizeScItem(item);
        obj._date = dk;
        return obj;
      });
      allItems = allItems.concat(items);
    } catch(e) {
      console.warn('[loadMultiDayGallery]', dk, e);
    }
    current.setDate(current.getDate() + 1);
  }
  // Stale-completion guard: if the user toggled back to single-day mode while this async load was
  // running, bail without overwriting the single-day grid state / _galleryItems.
  if (!_galleryMultiMode) return;
  _galleryItems = allItems;
  _galleryFiltered = allItems.slice();
  _gallerySelected = new Set();
  _galleryViewerIdx = 0;
  _galleryCompareMode = false;
  renderMultiDayGallery();
  showToast('✅ 已加载 ' + allItems.length + ' 张截图，共 ' + (Math.floor((new Date(endDate+'T12:00:00') - new Date(startDate+'T12:00:00')) / MS_PER_DAY) + 1) + ' 天');
}

async function loadGalleryRecords() {
  var grid = $('galleryGrid'), cnt = $('galleryCount');
  if (!grid) return;
  grid.textContent='';grid.appendChild(_el('span',{style:'color:var(--dim);padding:20px;display:block;text-align:center',children:['⏳ 加载活动记录...']}));
  try {
    var r = await _fetchAllIPCData('get-date-records', { dayKey: _galleryDate }, _recExtractor);
    _galleryRecords = r.items || [];
    // [ux] Remember the compressed-only archive hit so renderGalleryRecords can show it.
    _galleryRecords._archived = r.archived === true;
    _galleryRecords._archivePath = r.archivePath || '';
    _galleryRecords.sort(function(a,b) { return (a.time||'').localeCompare(b.time||''); });
    _galleryRecordsExpanded = new Set();
  } catch(e) {
    console.warn('[loadGalleryRecords]', e);
    _galleryRecords = [];
  }
  if (cnt) cnt.textContent = _galleryRecords.length + ' 条活动记录';
  renderGalleryRecords();
}

function renderGalleryRecords() {
  // [gallery-mode] Records mode bypasses renderGallery(): always hide the batch bar here too
  var bb = $('galleryBatchBar'); if (bb) bb.style.display = 'none';
  // Hide the destructive single-day delete-all button: records view is not the screenshot
  // grid, clicking it would wipe the whole day's screenshots under a single confirm.
  var _dda = $('galleryDeleteAllDate'); if (_dda) _dda.style.display = 'none';
  var grid = $('galleryGrid'), fc = $('galleryFilterCount');
  if (!grid) return;
  if (fc) fc.textContent = '';
  if (!_galleryRecords.length) {
    grid.textContent = '';
    var placeholder = document.createElement('div'); placeholder.className = 'placeholder';
    placeholder.textContent = _galleryRecords._archived
      ? ('📦 该日期活动记录已压缩归档：' + (_galleryRecords._archivePath || ''))
      : '📭 该日期暂无活动记录';
    if (_galleryRecords._archived) placeholder.title = '原始 hour 目录已删除，记录内容仅存于该 zip 中';
    grid.appendChild(placeholder);
    return;
  }
  grid.textContent = '';
  _galleryRecords.forEach(function(rec, idx) {
    var item = document.createElement('div');
    item.style.cssText = 'padding:8px 10px;margin:3px 0;border-radius:6px;background:var(--ov-a04);font-size:12px;line-height:1.5;cursor:pointer;transition:background .15s';
    item.addEventListener('mouseenter', function() { item.style.background = 'var(--ov-a08)'; });
    item.addEventListener('mouseleave', function() { item.style.background = _galleryRecordsExpanded.has(idx) ? 'rgba(var(--accent-rgb),.1)' : 'var(--ov-a04)'; });
    item.addEventListener('click', function() {
      if (_galleryRecordsExpanded.has(idx)) { _galleryRecordsExpanded.delete(idx); item.style.background = 'var(--ov-a04)'; }
      else { _galleryRecordsExpanded.add(idx); item.style.background = 'rgba(var(--accent-rgb),.1)'; }
      var body = item.querySelector('.gr-body');
      if (body) body.style.display = _galleryRecordsExpanded.has(idx) ? 'block' : 'none';
    });
    var header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center';
    var timeSpan = document.createElement('span');
    timeSpan.style.cssText = 'color:var(--accent);font-weight:600';
    timeSpan.textContent = rec.time || '--:--:--';
    header.appendChild(timeSpan);
    var catSpan = document.createElement('span');
    catSpan.style.cssText = 'font-size:10px;color:var(--dim)';
    catSpan.textContent = rec.category || '';
    header.appendChild(catSpan);
    item.appendChild(header);
    var textLine = document.createElement('div');
    textLine.style.cssText = 'margin-top:4px;color:var(--text-body)';
    textLine.textContent = (rec.text || rec.activity || '无分析内容').substring(0, TRUNC_SNIPPET_120);
    item.appendChild(textLine);
    // [Issue 3] Add "view screenshot" link per record
    if (rec.image || rec.filename) {
      var navBtn = document.createElement('button');
      navBtn.className = 'btn csp-btn-11';
      navBtn.style.cssText = 'margin-top:6px;font-size:10px;padding:2px 8px;display:inline-flex;align-items:center;gap:3px';
      navBtn.innerHTML = '🖼️ 查看截图';
      navBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        _navigateToScreenshotByRecord(rec, _galleryDate);
      });
      item.appendChild(navBtn);
    }
    var body = document.createElement('div');
    body.className = 'gr-body';
    body.style.cssText = 'margin-top:6px;padding-top:6px;border-top:1px solid var(--ov-a08);display:none;font-size:11px;color:var(--dim);line-height:1.6;white-space:pre-wrap';
    body.textContent = rec.text || rec.activity || '无详细分析内容';
    item.appendChild(body);
    grid.appendChild(item);
  });
}

// [Issue 3] Navigate from a record to the corresponding screenshot in gallery view
function _navigateToScreenshotByRecord(rec, dateKey) {
  // Switch out of records mode, load the date, find the matching screenshot
  var imageName = rec.image || rec.filename || '';
  if (!imageName && rec.time) {
    // Attempt to find by time pattern: screenshots are named with HHmm or HH-mm-ss
    var t = rec.time.replace(/[:-]/g, '');
    imageName = t.substring(0, 4); // HHmm partial match
    // We'll do a broader scan below
  }
  // Exit records mode
  if (_galleryRecordsMode) {
    toggleGalleryRecordsMode();
  }
  // Load the correct date if different
  if (dateKey && dateKey !== _galleryDate) {
    loadGallery(dateKey).then(function() {
      _findAndOpenScreenshot(imageName, rec);
    }).catch(function(e) { console.warn('[navigateToScreenshot] loadGallery', e); });
  } else {
    _findAndOpenScreenshot(imageName, rec);
  }
}
function _findAndOpenScreenshot(imageName, rec) {
  // Try to find a matching screenshot by filename or time
  var matchIdx = -1;
  for (var si = 0; si < _galleryFiltered.length; si++) {
    var item = _galleryFiltered[si];
    var itemName = item.filename || item.image || item.path || '';
    var match = false;
    if (imageName && itemName.indexOf(imageName) !== -1) match = true;
    if (!match && rec.time && item.time && item.time.indexOf(rec.time.substring(0,5)) !== -1) match = true;
    if (!match && rec.time && itemName) {
      // Try matching HHmm part of time
      var tClean = rec.time.replace(/[:-]/g, '').substring(0, 4);
      if (tClean && itemName.indexOf(tClean) !== -1) match = true;
    }
    if (match) { matchIdx = si; break; }
  }
  if (matchIdx !== -1) {
    openGalleryViewer(matchIdx);
    showToast('🖼️ 已定位到对应截图');
  } else {
    showToast('🔍 未找到匹配截图，请手动浏览');
  }
}

// ── Structured Records Browser (Issue 3) ──
var _recordsBrowseToken = 0; // monotonic token: stale openRecordsBrowser() invocations (rapid prev/next) must not render over the newest one
async function openRecordsBrowser(dk) {
  dk = dk || _galleryDate || todayStr();
  var overlay = document.getElementById('scPreviewOverlay');
  var grid = document.getElementById('scPreviewGrid');
  var dateEl = document.getElementById('scPreviewDate');
  if (!overlay || !grid) return;
  var token = ++_recordsBrowseToken; // claim this invocation; superseded ones abort after the await
  overlay.style.display = 'flex';
  var titleEl = document.getElementById('scPreviewTitle'); if (titleEl) titleEl.textContent = '📋 活动记录浏览';
  if (dateEl) dateEl.textContent = '📋 活动记录浏览 · ' + dk;
  grid.textContent = '';
  var loading = document.createElement('div');
  loading.style.cssText = 'padding:20px;text-align:center;color:var(--dim)';
  loading.textContent = '⏳ 加载记录...';
  grid.appendChild(loading);
  try {
    var r = await _fetchAllIPCData('get-date-records', { dayKey: dk }, _recExtractor);
    if (token !== _recordsBrowseToken) return; // a newer invocation superseded this one
    var records = r.items || [];
    records.sort(function(a,b){return (a.time||'').localeCompare(b.time||'');});
    grid.textContent = '';
    // Filter bar
    var filterBar = document.createElement('div');
    filterBar.style.cssText = 'display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap;align-items:center';
    // [missing-button] In-overlay prev/next-day navigation: re-invoke
    // openRecordsBrowser() with the adjacent date so the user can browse other
    // days without closing the overlay and changing the gallery date.
    // Uses the global dateKey() helper — the local param no longer shadows it
    function _recordsNav(delta) {
      var d = new Date(dk + 'T12:00:00');
      d.setDate(d.getDate() + delta);
      openRecordsBrowser(dateKey(d));
    }
    var prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'btn csp-btn-sm11';
    prevBtn.textContent = '◀ 前一天';
    prevBtn.addEventListener('click', function(){ _recordsNav(-1); });
    var nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'btn csp-btn-sm11';
    nextBtn.textContent = '后一天 ▶';
    nextBtn.addEventListener('click', function(){ _recordsNav(1); });
    var dateInput = document.createElement('input');
    dateInput.type = 'date';
    dateInput.value = dk;
    dateInput.style.cssText = 'flex:0 0 auto;padding:3px 6px;border-radius:4px;border:1px solid var(--ov-a1);background:var(--input-bg);color:var(--text-body);font-size:11px';
    dateInput.addEventListener('change', function(){ if (this.value && this.value !== dk) openRecordsBrowser(this.value); });
    filterBar.appendChild(prevBtn);
    filterBar.appendChild(dateInput);
    filterBar.appendChild(nextBtn);
    var hourFilter = document.createElement('input');
    hourFilter.placeholder = '🔍 按小时过滤 (如 14)';
    hourFilter.style.cssText = 'flex:1;min-width:100px;padding:4px 8px;border-radius:4px;border:1px solid var(--ov-a1);background:var(--input-bg);color:var(--text-body);font-size:11px';
    var actFilter = document.createElement('input');
    actFilter.placeholder = '🔍 按活动文本过滤';
    actFilter.style.cssText = 'flex:1;min-width:100px;padding:4px 8px;border-radius:4px;border:1px solid var(--ov-a1);background:var(--input-bg);color:var(--text-body);font-size:11px';
    var countLabel = document.createElement('span');
    countLabel.style.cssText = 'font-size:11px;color:var(--dim);white-space:nowrap';
    countLabel.textContent = records.length + ' 条';
    filterBar.appendChild(hourFilter);
    filterBar.appendChild(actFilter);
    filterBar.appendChild(countLabel);
    grid.appendChild(filterBar);
    // Table
    var table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:11px';
    var thead = document.createElement('thead');
    var headerRow = document.createElement('tr');
    ['时间', '活动内容', '分类', '截图'].forEach(function(h){
      var th = document.createElement('th');
      th.style.cssText = 'text-align:left;padding:4px 6px;border-bottom:1px solid var(--ov-a1);color:var(--accent);font-weight:600;white-space:nowrap';
      th.textContent = h;
      headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    tbody.id = 'recordsBrowserTbody';
    table.appendChild(tbody);
    grid.appendChild(table);
    function _renderRecords() {
      var hf = hourFilter.value.trim().toLowerCase();
      var af = actFilter.value.trim().toLowerCase();
      var filtered = records.filter(function(rec){
        if (hf && !(rec.time||'').toLowerCase().startsWith(hf)) return false;
        if (af && !(rec.text||rec.activity||'').toLowerCase().includes(af)) return false;
        return true;
      });
      countLabel.textContent = filtered.length + '/' + records.length + ' 条';
      tbody.textContent = '';
      filtered.forEach(function(rec){
        var tr = document.createElement('tr');
        tr.style.cssText = 'border-bottom:1px solid var(--ov-a04)';
        tr.addEventListener('mouseenter',function(){tr.style.background='var(--ov-a06)';});
        tr.addEventListener('mouseleave',function(){tr.style.background='';});
        var td1 = document.createElement('td');
        td1.style.cssText = 'padding:4px 6px;color:var(--accent);white-space:nowrap';
        td1.textContent = rec.time || '--:--:--';
        tr.appendChild(td1);
        var td2 = document.createElement('td');
        td2.style.cssText = 'padding:4px 6px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        td2.textContent = rec.text || rec.activity || '-';
        td2.title = rec.text || rec.activity || '';
        tr.appendChild(td2);
        var td3 = document.createElement('td');
        td3.style.cssText = 'padding:4px 6px;color:var(--dim)';
        td3.textContent = rec.category || '-';
        tr.appendChild(td3);
        var td4 = document.createElement('td');
        td4.style.cssText = 'padding:4px 6px';
        if (rec.img || rec.image) {
          var imgLink = document.createElement('a');
          imgLink.href = '#';
          imgLink.textContent = '👁';
          imgLink.title = '查看截图: ' + (rec.img||rec.image).split('/').pop();
          imgLink.style.cssText = 'color:var(--accent);text-decoration:none;font-size:11px';
          imgLink.addEventListener('click', function(e) {
            e.preventDefault();
            _navigateToScreenshotByRecord(rec, dk);
          });
          td4.appendChild(imgLink);
        } else {
          td4.textContent = '-';
          td4.style.cssText = 'padding:4px 6px;color:var(--dim)';
        }
        tr.appendChild(td4);
        tbody.appendChild(tr);
      });
    }
    hourFilter.addEventListener('input', function(){ if (_recordsFilterTimer) clearTimeout(_recordsFilterTimer); _recordsFilterTimer = setTimeout(function(){ _recordsFilterTimer = null; _renderRecords(); }, IPC_DEBOUNCE_DEFAULT_MS); });
    actFilter.addEventListener('input', function(){ if (_recordsFilterTimer) clearTimeout(_recordsFilterTimer); _recordsFilterTimer = setTimeout(function(){ _recordsFilterTimer = null; _renderRecords(); }, IPC_DEBOUNCE_DEFAULT_MS); });
    _renderRecords();
  } catch(e) {
    if (token !== _recordsBrowseToken) return; // stale invocation — don't overwrite newer day
    console.warn('[openRecordsBrowser]', e);
    grid.textContent='';grid.appendChild(_el('div',{className:'empty',style:'padding:20px;text-align:center;color:var(--danger)',children:['❌ 加载失败: '+e.message]}));
  }
}

// ── Load & Render ──
async function loadGallery(dateStr) {
  if (dateStr) _galleryDate = dateStr;
  _galleryRecordsMode = false;
  // Reset multi-day mode state: any loadGallery() (date nav, today, preview click,
  // thumbnail click, scPreview, heatmap, search results) must show a consistent single-day grid.
  if (_galleryMultiMode) {
    _galleryMultiMode = false;
    var gt = $('galleryModeToggle');
    if (gt) gt.textContent = '📅 多日';
    var gb = $('galleryMultiDateBar');
    if (gb) gb.style.display = 'none';
    var gd = $('galleryDateBar');
    if (gd) gd.style.display = '';
    var mbb = $('galleryMultiBatchBar');
    if (mbb) mbb.style.display = 'none';
    var gf = document.querySelector('.gallery-filter-bar');
    if (gf) gf.style.display = 'flex';
    var mi = $('galleryMultiInfo');
    if (mi) mi.textContent = '';
  }
  var toggleBtn = $('galleryRecordsToggle');
  if (toggleBtn) toggleBtn.textContent = '📝 活动记录';
  var picker = $('galleryDatePicker');
  if (picker) picker.value = _galleryDate;
  try {
    var r = await _fetchAllIPCData('get-screenshots', { dayKey: _galleryDate }, _scrExtractor);
    _galleryItems = (r.items || []).map(function(item) {
      return _normalizeScItem(item);
    });
    // [ux] Remember the compressed-only archive hit so renderGallery can show where the data is.
    _galleryItems._archived = r.archived === true;
    _galleryItems._archivePath = r.archivePath || '';
  } catch(e) {
    console.warn('[loadGallery]', e);
    _galleryItems = [];
  }
  _galleryFiltered = _galleryItems.slice();
  _gallerySelected = new Set();
  renderGallery();
}

function renderGallery() {
  if (_galleryRecordsMode) { var _bb = $('galleryBatchBar'); if (_bb) _bb.style.display = 'none'; renderGalleryRecords(); return; }
  var grid = $('galleryGrid'), cnt = $('galleryCount'), fc = $('galleryFilterCount'), bb = $('galleryBatchBar');
  if (grid) grid.style.columnCount = ''; // reset from multi-day column-count:1 override
  var _mbb = $('galleryMultiBatchBar'); if (_mbb) _mbb.style.display = 'none';
  var dda = $('galleryDeleteAllDate'); if (dda) dda.style.display = ''; // restore single-day delete-all
  // [CheckFix] Restore the single-day '📝 活动记录' toggle — it is hidden in multi-day
  // mode (switchGalleryMode/renderMultiDayGallery), and tab-switch/loadGallery resets of
  // _galleryMultiMode would otherwise leave it permanently display:none. renderGallery is
  // the common single-day renderer, so this one line covers every exit path.
  var _rgt = $('galleryRecordsToggle'); if (_rgt) _rgt.style.display = '';
  if (!grid) return;
  if (cnt) cnt.textContent = _galleryItems.length + ' 张截图';
  if (fc) fc.textContent = _galleryFiltered.length < _galleryItems.length ? '筛选: ' + _galleryFiltered.length + '/' + _galleryItems.length : '';
  if (bb) bb.style.display = _galleryItems.length > 0 ? 'flex' : 'none';
  if (!_galleryFiltered.length) {
    grid.textContent = '';
    var placeholder = document.createElement('div'); placeholder.className = 'placeholder';
    if (!_galleryItems.length && _galleryItems._archived) {
      placeholder.textContent = '📦 该日期截图已压缩归档：' + (_galleryItems._archivePath || '');
      placeholder.title = '原始 hour 目录已删除，截图内容仅存于该 zip 中';
    } else {
      placeholder.textContent = _galleryItems.length ? '🔍 无匹配结果' : '📭 该日期暂无截图';
    }
    grid.appendChild(placeholder);
    updateSelectedCount(); // keep compare-batch button state consistent even with zero filtered results
    return;
  }
  grid.textContent = '';
  // Build index map once to avoid O(n^2) _galleryItems.indexOf lookups per render
  var idxMap = new Map(_galleryItems.map(function(it, i) { return [it, i]; }));
  _galleryFiltered.forEach(function(item, idx) {
    var _ri = idxMap.get(item);
    var realIdx = _ri === undefined ? -1 : _ri;
    var sel = realIdx !== -1 && _gallerySelected.has(realIdx);
    var gi = document.createElement('div'); gi.className = 'gallery-item' + (sel ? ' selected' : '');
    gi.addEventListener('click', function() { openGalleryViewer(idx); });
    var check = document.createElement('div'); check.className = 'gallery-item-check'; check.textContent = sel ? '✓' : '';
    check.addEventListener('click', function(e) { e.stopPropagation(); toggleGalleryItem(idx); });
    gi.appendChild(check);
    var img = document.createElement('img');
    img.src = _safeImageUrl(item);
    img.alt = item.time || item.filename || '截图';
    img.loading = 'lazy';
    gi.appendChild(img);
    var info = document.createElement('div'); info.className = 'gallery-item-info';
    var timeSpan = document.createElement('span'); timeSpan.className = 'gallery-item-time';
    timeSpan.textContent = item.time || item.filename || '截图';
    info.appendChild(timeSpan); gi.appendChild(info);
    grid.appendChild(gi);
  });
  // Fix (Issue 4): Toggle CSS class for small item counts instead of inline columnCount manipulation
  var itemCount = _galleryFiltered.length;
  grid.classList.toggle('gallery-grid-few', itemCount > 0 && itemCount < 4);
  updateSelectedCount();
}

function updateSelectedCount() {
  var el = $('gallerySelectedCount');
  if (el) el.textContent = '已选 ' + _gallerySelected.size + ' 张';
  var allCb = $('gallerySelectAll');
  if (allCb) allCb.checked = _gallerySelected.size > 0 && _gallerySelected.size === _galleryFiltered.length;
  var cmpBtn = $('galleryCompareBatchBtn');
  if (cmpBtn) {
    // 筛选激活时对比功能被封锁（galleryCompareSelected 会拦截），此时隐藏按钮避免死按钮
    var hasActiveFilter = _galleryFiltered.length < _galleryItems.length;
    cmpBtn.style.display = (_gallerySelected.size >= 2 && !hasActiveFilter) ? 'inline-block' : 'none';
    cmpBtn.disabled = hasActiveFilter;
    cmpBtn.title = hasActiveFilter ? '请先关闭搜索筛选后使用对比功能' : '';
  }
}

function toggleGalleryItem(filterIdx) {
  var item = _galleryFiltered[filterIdx];
  if (!item) return;
  var realIdx = _galleryItems.indexOf(item);
  if (realIdx === -1) {
    // Fallback: find by matching filename, path, or time
    for (var _fi = 0; _fi < _galleryItems.length; _fi++) {
      if (_galleryItems[_fi].filename === item.filename ||
          _galleryItems[_fi].path === item.path ||
          (_galleryItems[_fi].time && item.time && _galleryItems[_fi].time === item.time)) {
        realIdx = _fi;
        break;
      }
    }
    if (realIdx === -1) return;
  }
  if (_gallerySelected.has(realIdx)) _gallerySelected.delete(realIdx);
  else _gallerySelected.add(realIdx);
  var grid = $('galleryGrid');
  if (grid) {
    var children = grid.children;
    for (var ci = 0; ci < children.length; ci++) {
      if (ci === filterIdx) {
        var gi = children[ci];
        gi.classList.toggle('selected', _gallerySelected.has(realIdx));
        var check = gi.querySelector('.gallery-item-check');
        if (check) check.textContent = _gallerySelected.has(realIdx) ? '✓' : '';
      }
    }
  }
  updateSelectedCount();
}

// ── Date Navigation ──
function galleryNavDate(delta) {
  delta = +delta; // coerce string from colon-dispatch to number
  if (isNaN(delta)) return; // NaN guard against corrupted data-click attribute
  var d = new Date(_galleryDate + 'T12:00:00');
  d.setDate(d.getDate() + delta);
  loadGallery(dateKey(d));
}
function galleryToday(e) { loadGallery(todayStr()); }

// ── Filter ──
function _rebuildCompareIndices() { _galleryCompareIndices = _galleryFiltered.map(function(_, i) { return i; }); }
function _clampGalleryViewerToCompare() {
  _rebuildCompareIndices();
  var cm = _galleryCompareIndices.length - 2;
  if (_galleryViewerIdx > cm) _galleryViewerIdx = Math.max(0, cm);
}

function applyGalleryFilter(e) {
  var q = ($('gallerySearchInput') || {}).value || '';
  _galleryFiltered = q ? _galleryItems.filter(function(item) {
    var txt = (item.time||'') + ' ' + (item.filename||'') + ' ' + (item.path||item.img||'');
    return txt.toLowerCase().indexOf(q.toLowerCase()) !== -1;
  }) : _galleryItems.slice();
  _gallerySelected = new Set();
  // Route by mode: keep multi-day grouping+filter active, single-day uses its grid
  if (_galleryMultiMode) renderMultiDayGallery();
  else renderGallery();
  // Stale viewer guard: clamp idx and refresh if overlay is visible
  var overlay = $('galleryOverlay');
  if (overlay && overlay.style.display !== 'none' && overlay.style.display !== '') {
    if (_galleryCompareMode) {
      // Rebuild compare indices against the new filtered list so the visible pair stays in sync
      _clampGalleryViewerToCompare();
      updateCompareView();
    } else {
      _galleryViewerIdx = Math.min(_galleryViewerIdx, _galleryFiltered.length - 1);
      updateSingleView();
    }
  }
}
function clearGalleryFilter(e) {
  var inp = $('gallerySearchInput');
  if (inp) inp.value = '';
  _galleryFiltered = _galleryItems.slice();
  _gallerySelected = new Set();
  if (_galleryMultiMode) renderMultiDayGallery();
  else renderGallery();
  // Stale viewer guard: keep the visible pair / single view in sync with the restored full list
  var overlay = $('galleryOverlay');
  if (overlay && overlay.style.display !== 'none' && overlay.style.display !== '') {
    if (_galleryCompareMode) {
      _clampGalleryViewerToCompare();
      updateCompareView();
    } else {
      _galleryViewerIdx = Math.min(_galleryViewerIdx, _galleryFiltered.length - 1);
      updateSingleView();
    }
  }
}

// ── Batch Selection ──
function toggleAllGalleryItems(e) {
  var cb = $('gallerySelectAll');
  if (cb && cb.checked) { var idxMap = new Map(_galleryItems.map(function(it, i) { return [it, i]; })); _galleryFiltered.forEach(function(item) { var ri = idxMap.get(item); if (ri !== undefined) _gallerySelected.add(ri); }); }
  else { _gallerySelected = new Set(); }
  renderGallery();
}
function clearGallerySelection(e) {
  _gallerySelected = new Set();
  renderGallery();
}

// ── Batch Operations ──
async function batchExportSelected(e) {
  if (_gallerySelected.size === 0) { showToast('⚠️ 请先选择截图'); return; }
  var indices = Array.from(_gallerySelected);
  if (indices.some(function(i){return i >= _galleryItems.length;})) return showToast('⚠️ 选择已过期，请重新选择');
  var filenames = indices.map(function(i) { return _galleryItems[i].filename; }).filter(Boolean);
  try {
    var r = await window.api.cmd('export-screenshots', { dateKey: _galleryDate, filenames: filenames });
    showToast(r && r.ok ? '✅ 已导出 ' + _gallerySelected.size + ' 张截图' : '❌ 导出失败: ' + ((r && r.reason)||'未知'));
  } catch(e) { showToast('❌ 导出失败: ' + e.message); }
}
// ── One-click gallery/dashboard export (Issue 5) ──
async function _exportDateAsZip(dayKey) {
  try {
    var r = await window.api.cmd('export-date-data', { dates: [dayKey], format: 'zip', includeScreenshots: true, includeRecords: true, includeDiaries: true, showDialog: false });
    showToast(r && r.ok ? '✅ ' + dayKey + ' 数据已导出' : '❌ 导出失败: ' + ((r && r.reason)||'未知'));
  } catch(e) { showToast('❌ 导出失败: ' + e.message); }
}
async function exportGalleryDate(dateKey) { _exportDateAsZip(dateKey || _galleryDate); }
async function exportDashboardDate() { _exportDateAsZip(dashDayKey); }
async function batchDeleteSelected(e) {
  if (_gallerySelected.size === 0) { showToast('⚠️ 请先选择截图'); return; }
  if (!confirm('⚠️ 确认删除选中的 ' + _gallerySelected.size + ' 张截图？此操作不可恢复！')) return;
  var indices = Array.from(_gallerySelected);
  if (indices.some(function(i){return i >= _galleryItems.length;})) return showToast('⚠️ 选择已过期，请重新选择');
  var filenames = indices.map(function(i) { return _galleryItems[i].filename; }).filter(Boolean);
  try {
    var r = await window.api.cmd('gallery-delete-screenshots', { dateKey: _galleryDate, filenames: filenames });
    if (r && r.ok) {
      var selSet = new Set(indices);
      _galleryItems = _galleryItems.filter(function(_, i) { return !selSet.has(i); });
      _galleryFiltered = _galleryItems.slice();
      _gallerySelected = new Set();
      renderGallery();
      showToast('✅ 已删除选中截图');
    } else showToast('❌ 删除失败: ' + ((r && r.reason)||'未知'));
  } catch(e) { showToast('❌ 删除失败: ' + e.message); }
}
async function galleryDeleteAllDate(e, el) {
  if (_galleryMultiMode) { showToast('⚠️ 多日模式下请使用右上角批量删除'); return; }
  if (!_galleryItems.length) { showToast('该日期没有可删除的截图（或截图未加载）'); return; }
  if (!confirm('⚠️ 确认删除 ' + _galleryDate + ' 的所有截图？此操作不可恢复！')) return;
  var btn = e.target.closest('[data-click]');
  var origBtnText = btn.textContent;
  btn.textContent = '⏳ 删除中...';
  btn.disabled = true;
  // Busy overlay on gallery grid
  var grid = document.getElementById('galleryGrid');
  var busyOverlay = document.createElement('div');
  busyOverlay.id = 'galleryDeletingOverlay';
  busyOverlay.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:var(--sh-a5);z-index:10;font-size:14px;color:var(--white);border-radius:8px';
  busyOverlay.textContent = '⏳ 删除中...';
  if (grid) { grid._savedPos = grid.style.position; grid.style.position = 'relative'; grid.appendChild(busyOverlay); }
  var filenames = _galleryItems.map(function(item) { return item.filename; }).filter(Boolean);
  try {
    var r = await window.api.cmd('gallery-delete-screenshots', { dateKey: _galleryDate, filenames: filenames });
    if (r && r.ok) {
      _galleryItems = []; _galleryFiltered = []; _gallerySelected = new Set();
      renderGallery();
      showToast('✅ 已删除 ' + _galleryDate + ' 的全部截图');
    } else showToast('❌ 删除失败: ' + ((r && r.reason)||'未知'));
  } catch(err) { showToast('❌ 删除失败: ' + err.message); }
  finally {
    btn.textContent = origBtnText;
    btn.disabled = false;
    if (grid && grid._savedPos !== undefined) { grid.style.position = grid._savedPos; delete grid._savedPos; }
    var ov = document.getElementById('galleryDeletingOverlay');
    if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
  }
}

// ── Gallery Viewer ──
function openGalleryViewer(filterIdx) {
  var item = _galleryFiltered[filterIdx];
  if (!item) return;
  _galleryViewerIdx = filterIdx;
  _galleryCompareMode = false;
  showGalleryViewer();
}

function _galleryKeydown(e) {
  var ov = $('galleryOverlay');
  if (!ov || ov.style.display === 'none') return;
  if (e.key === 'ArrowLeft') {
    if (_galleryCompareMode) galleryCompareNav(-1);
    else galleryNav(-1);
  } else if (e.key === 'ArrowRight') {
    if (_galleryCompareMode) galleryCompareNav(1);
    else galleryNav(1);
  } else if (e.key === 'Escape') closeGalleryViewer();
}
// Global Escape fallback: when scPreviewOverlay (records browser / gallery analysis)
// is open but the gallery overlay is NOT visible, close scPreviewOverlay — otherwise
// Escape would be a keyboard dead end. The gallery's own _galleryKeydown owns Escape
// whenever the gallery overlay is on top.
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Escape') return;
  var sp = document.getElementById('scPreviewOverlay');
  var galOv = document.getElementById('galleryOverlay');
  if (!sp || sp.style.display === 'none') return;
  if (galOv && galOv.style.display !== 'none') return;
  closeScPreview();
});
function showGalleryViewer() {
  // Dedupe: remove any previously-registered keydown handler before re-adding,
  // so repeated showGalleryViewer() calls (openGalleryViewer/toggleGalleryCompare/
  // galleryCompareSelected) never stack listeners; closeGalleryViewer() can then
  // fully clean up with a single removeEventListener.
  document.removeEventListener('keydown', _galleryKeydown);
  document.addEventListener('keydown', _galleryKeydown);
  var overlay = $('galleryOverlay'), sv = $('gallerySingleView'), cv = $('galleryCompareView'), cmpBtn = $('galleryCompareBtn');
  if (!overlay) return;
  overlay.style.display = 'flex';
  if (_galleryCompareMode) {
    if (sv) sv.style.display = 'none';
    if (cv) cv.style.display = 'flex';
    if (cmpBtn) { cmpBtn.textContent = '✕ 退出对比'; cmpBtn.style.display = 'inline-block'; cmpBtn.classList.toggle('active', true); }
    updateCompareView();
  } else {
    if (sv) sv.style.display = 'flex';
    if (cv) cv.style.display = 'none';
    if (cmpBtn) { cmpBtn.innerHTML = '&#x21D4; 并排对比'; cmpBtn.style.display = _galleryFiltered.length >= 2 ? 'inline-block' : 'none'; cmpBtn.classList.toggle('active', false); }
    updateSingleView();
  }
}

function closeGalleryViewer(e) {
  document.removeEventListener('keydown', _galleryKeydown);
  var overlay = $('galleryOverlay');
  if (overlay) overlay.style.display = 'none';
  _galleryCompareMode = false;
}

function updateSingleView() {
  var item = _galleryFiltered[_galleryViewerIdx];
  if (!item) return;
  var img = $('galleryViewerImg'), info = $('galleryViewerInfo');
  if (img) { img.classList.remove('broken'); img.src = _safeImageUrl(item); }
  var dateLabel = item._date ? item._date + ' ' : '';
  if (info) info.textContent = dateLabel + (item.time || item.filename || '截图') + ' · ' + (_galleryViewerIdx + 1) + ' / ' + _galleryFiltered.length;
}

// Issue 18: Shared helper for delta normalization
function normalizeDelta(dir) { return (typeof dir === 'object' && dir !== null) ? 1 : Number(dir); }
function galleryNav(dir, e) {
  dir = normalizeDelta(dir);
  var ni = _galleryViewerIdx + dir;
  if (ni < 0 || ni >= _galleryFiltered.length) return;
  _galleryViewerIdx = ni;
  updateSingleView();
}

// ── Gallery analysis records (Issue 18: per-screenshot activity text) ──
async function showGalleryAnalysis() {
  if (!window._galAnalysisGen) window._galAnalysisGen = 0; var myGen = ++window._galAnalysisGen;
  // In compare mode _galleryViewerIdx is a PAIR index into _galleryCompareIndices; resolve the real filtered index
  var fIdx = _galleryViewerIdx;
  if (_galleryCompareMode && _galleryCompareIndices && _galleryCompareIndices.length) {
    var _ci = _galleryCompareIndices[_galleryViewerIdx];
    if (_ci != null && _ci >= 0 && _ci < _galleryFiltered.length) fIdx = _ci;
  }
  var item = _galleryFiltered[fIdx];
  if (!item) { showToast('⚠️ 无法获取截图信息'); return; }
  var filename = item.filename || (item.path || item.img || '').replace(/\\/g,'/').split('/').pop() || '';
  var dayKey = (item && item._date) || _galleryDate;
  var analysisOverlay = document.getElementById('scPreviewOverlay');
  var contentEl = document.getElementById('scPreviewGrid');
  var dateEl = document.getElementById('scPreviewDate');
  if (!analysisOverlay || !contentEl) { showToast('❌ 预览组件未找到'); return; }
  contentEl.textContent='';contentEl.appendChild(_el('span',{style:'color:var(--dim)',children:['⏳ 获取分析记录...']}));
  // Hide gallery overlay first to prevent stacked overlay confusion
  var galOv = $('galleryOverlay');
  if (galOv) { galOv.style.display = 'none'; window._scPreviewIsFromGallery = true; }
  analysisOverlay.style.display = 'flex';
  var titleEl = document.getElementById('scPreviewTitle'); if (titleEl) titleEl.textContent = '🔎 分析记录';
  if (dateEl) dateEl.textContent = '分析记录 · ' + filename;
  try {
    var maxAttempts = 3;
    for (var attempt = 0; attempt < maxAttempts; attempt++) {
      var r = await window.api.cmd('get-hour-records', { dayKey: dayKey, filename: filename });
      if (r && r.records && r.records.length) {
        if (window._galAnalysisGen !== myGen) return;
        contentEl.textContent='';
        r.records.forEach(function(rec, idx) {
          var recDiv=_el('div',{style:'padding:8px;margin:4px 0;border-radius:6px;background:var(--ov-a04);font-size:12px;line-height:1.5',children:[_el('span',{style:'color:var(--accent);font-weight:600',children:['#'+(idx+1)]}),document.createTextNode(' '),_el('span',{style:'color:var(--text-body)',children:[rec.text||rec.activity||'']})]});
          if(rec.time)recDiv.appendChild(_el('span',{style:'color:var(--dim);margin-left:8px',children:[rec.time]}));
          contentEl.appendChild(recDiv);
        });
        return;
      }
      if (r && r.reason === 'not_found' && attempt < maxAttempts - 1) {
        await new Promise(function(resolve) { setTimeout(resolve, 500); });
        continue;
      }
      break;
    }
    if (window._galAnalysisGen !== myGen) return;
    contentEl.textContent='';contentEl.appendChild(_el('div',{className:'empty',style:'padding:20px;text-align:center;color:var(--dim)',children:['📭 该截图暂无分析记录',document.createElement('br'),_el('small',{children:['分析记录可能在 data.json 中未被索引']})]}));
  } catch(e) {
    if (window._galAnalysisGen !== myGen) return;
    console.warn('[showGalleryAnalysis]', e);
    contentEl.textContent='';contentEl.appendChild(_el('div',{className:'empty',style:'padding:20px;text-align:center;color:var(--dim)',children:['❌ 获取分析记录失败',document.createElement('br'),_el('small',{children:[e.message||'IPC handler get-hour-records 返回异常']})]}));
  }
}

// Issue 3: Open current gallery item's containing folder in file manager
function openGalleryInExplorer() {
  var item = _galleryFiltered[_galleryViewerIdx];
  if (!item || !item.path) { showToast('⚠️ 无法获取文件路径'); return; }
  window.api.cmd('open-file', { path: item.path }).catch(function(e) { console.warn('[openGalleryInExplorer]', e); });
}

// [missing-button] Delete the currently-viewed gallery screenshot directly from the lightbox
async function deleteCurrentGalleryItem() {
  // In compare mode _galleryViewerIdx is a PAIR index into _galleryCompareIndices (which
  // may be non-sequential after galleryCompareSelected), so resolve the real filtered index.
  var fIdx = _galleryViewerIdx;
  if (_galleryCompareMode && _galleryCompareIndices && _galleryCompareIndices.length) {
    var _ci = _galleryCompareIndices[_galleryViewerIdx];
    if (_ci != null && _ci >= 0 && _ci < _galleryFiltered.length) fIdx = _ci;
  }
  var item = _galleryFiltered[fIdx];
  if (!item) { showToast('⚠️ 无法获取当前截图'); return; }
  if (!confirm('⚠️ 确认删除当前截图？此操作不可恢复！')) return;
  var filename = item.filename || (item.path || item.img || '').replace(/\\/g, '/').split('/').pop() || '';
  if (!filename) { showToast('❌ 无法确定文件名'); return; }
  var dayKey = (item._date) || _galleryDate;
  try {
    var r = await window.api.cmd('gallery-delete-screenshots', { dateKey: dayKey, filenames: [filename] });
    if (!(r && r.ok)) { showToast('❌ 删除失败: ' + ((r && r.reason) || '未知')); return; }
    // Remove from _galleryItems (real index) and _galleryFiltered (viewer index), preserving filter state
    var realIdx = _galleryItems.indexOf(item);
    if (realIdx === -1) {
      for (var _di = 0; _di < _galleryItems.length; _di++) {
        if (_galleryItems[_di].filename === filename) { realIdx = _di; break; }
      }
    }
    if (realIdx !== -1) _galleryItems.splice(realIdx, 1);
    _galleryFiltered.splice(fIdx, 1);
    _gallerySelected = new Set();
    if (_galleryMultiMode) renderMultiDayGallery(); else renderGallery();
    if (!_galleryFiltered.length) { closeGalleryViewer(); showToast('✅ 已删除当前截图'); return; }
    // Advance to the next item (clamped to the new last index)
    _galleryViewerIdx = Math.min(_galleryViewerIdx, _galleryFiltered.length - 1);
    if (_galleryCompareMode) {
      _clampGalleryViewerToCompare();
      updateCompareView();
    } else {
      updateSingleView();
    }
    showGalleryViewer();
    showToast('✅ 已删除当前截图');
  } catch(e) { showToast('❌ 删除失败: ' + e.message); }
}

// [missing-button] Copy the currently-viewed gallery screenshot's path to clipboard
function copyGalleryPath() {
  // In compare mode _galleryViewerIdx is a PAIR index into _galleryCompareIndices; resolve
  // the real filtered index (left image of the current pair) so we copy the visible item.
  var fIdx = _galleryViewerIdx;
  if (_galleryCompareMode && _galleryCompareIndices && _galleryCompareIndices.length) {
    var _ci = _galleryCompareIndices[_galleryViewerIdx];
    if (_ci != null && _ci >= 0 && _ci < _galleryFiltered.length) fIdx = _ci;
  }
  var item = _galleryFiltered[fIdx];
  var path = item && (item.path || item.img || '');
  if (!path) { showToast('⚠️ 无法获取文件路径'); return; }
  function _done() { showToast('✅ 已复制路径: ' + path); }
  function _fail() { showToast('❌ 复制失败'); }
  try {
    navigator.clipboard.writeText(path).then(_done).catch(function() {
      var ta = document.createElement('textarea');
      ta.value = path;
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); _done(); } catch(e2) { _fail(); }
      document.body.removeChild(ta);
    });
  } catch(e) { _fail(); }
}

function toggleGalleryCompare(e) {
  _galleryCompareMode = !_galleryCompareMode;
  if (_galleryCompareMode) {
    if (_galleryFiltered.length < 2) { showToast('⚠️ 需要至少 2 张截图进行对比'); _galleryCompareMode = false; return; }
    if (_galleryViewerIdx >= _galleryFiltered.length - 1) _galleryViewerIdx = _galleryFiltered.length - 2;
    // Fix: populate _galleryCompareIndices so updateCompareView() doesn't index into an empty array
    _rebuildCompareIndices();
  }
  showGalleryViewer();
}

function updateCompareView() {
  var lIdx = _galleryCompareIndices[_galleryViewerIdx];
  var rIdx = _galleryCompareIndices[_galleryViewerIdx + 1];
  var lItem = lIdx != null ? _galleryFiltered[lIdx] : null;
  var rItem = rIdx != null ? _galleryFiltered[rIdx] : null;
  var lImg = $('galleryCompareImgL'), rImg = $('galleryCompareImgR');
  var lLabel = $('galleryCompareLabelL'), rLabel = $('galleryCompareLabelR'), info = $('galleryViewerInfo');
  if (lItem) {
    if (lImg) { lImg.classList.remove('broken'); lImg.src = _safeImageUrl(lItem); }
    if (lLabel) lLabel.textContent = lItem.time || lItem.filename || '左图';
  }
  if (rItem) {
    if (rImg) { rImg.classList.remove('broken'); rImg.src = _safeImageUrl(rItem); }
    if (rLabel) rLabel.textContent = rItem.time || rItem.filename || '右图';
  }
  if (info) info.textContent = (_galleryViewerIdx + 1) + '-' + (_galleryViewerIdx + 2) + ' / ' + _galleryCompareIndices.length;
}

function galleryCompareNav(dir, e) {
  dir = normalizeDelta(dir);
  var maxIdx = _galleryCompareIndices.length - 2;
  var ni = _galleryViewerIdx + dir;
  if (ni < 0 || ni > maxIdx) return;
  _galleryViewerIdx = ni;
  updateCompareView();
}

function galleryCompareSelected(e) {
  if (_gallerySelected.size < 2) { showToast('⚠️ 请至少选择 2 张截图进行对比'); return; }
  if (_galleryFiltered.length < _galleryItems.length) { showToast('⚠️ 请关闭搜索筛选后使用对比功能'); return; }
  var selectedIndices = Array.from(_gallerySelected).map(function(realIdx) { return _galleryFiltered.indexOf(_galleryItems[realIdx]); }).filter(function(i) { return i >= 0; }).sort();
  if (selectedIndices.length < 2) { showToast('⚠️ 选择的截图无效'); return; }
  _galleryCompareIndices = selectedIndices;
  _galleryViewerIdx = 0;
  _galleryCompareMode = true;
  showGalleryViewer();
}

// ── Toast (each call creates a new element; toasts self-remove after fade) ──
function showToast(msg, duration) {
  // 类型保护：msg 可能被调用方传入非字符串（如 Error 对象/数字），
  // 直接 .startsWith 会抛 TypeError 中断 toast 流程。统一转字符串。
  msg = String(msg == null ? '' : msg);
  duration = duration || TOAST_DEFAULT_DURATION_MS;
  var container = $('toastContainer');
  var toast = document.createElement('div');
  var modClass = msg.startsWith('✅') ? 'toast-success' : msg.startsWith('❌') ? 'toast-error' : 'toast-info';
  toast.className = 'toast ' + modClass;
  toast.textContent = msg;
  toast.style.opacity = '1';
  toast.style.transform = '';
  container.appendChild(toast);
  setTimeout(function() {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-4px)';
    setTimeout(function() {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, TOAST_CLEANUP_MS);
  }, duration);
}

// ═══════════════════════ DATA MANAGEMENT (Settings Tab) ═══════════════════════
let _dataDates = [];
let _selectedDataDates = new Set();
let _activeExportId = null; // [missing-abort-control] exportId of the in-flight export, so ✕ 取消导出 can abort it
let _dataDateFilter = '';
let _dataDateFilterTimer = null; // debounce for dataDateFilter keystrokes → coalesce renderDataDateGrid() DOM rebuilds
let _dataDatePresence = {}; // Issue 12: map of dateKey -> {screenshots:bool, summaries:bool, diaries:bool}

// data-date-chip / rawdata-table / ddp styles are in renderer.css (single source of truth)

async function loadDataDates() {
  try {
    const r = await window.api.cmd('get-data-dates');
    _dataDates = (r && r.dates) || [];
    // Preserve the user's selection across settings-tab reloads / post-cleanup
    // refreshes: keep only previously-selected dates that still exist, instead
    // of unconditionally clearing the set (breaks select→export→select workflows).
    _selectedDataDates = new Set(Array.from(_selectedDataDates).filter(function(d){ return _dataDates.includes(d); }));
    // Issue 12: Load per-date data presence for enriched chip badges
    _dataDatePresence = {};
    // Aggregate storage stats ride along in the same round-trip (no separate
    // get-storage-stats IPC needed), falling back to loadStorageStats if absent.
    let presenceStats = null;
    try {
      const presenceR = await window.api.cmd('get-storage-stats-by-date', { dates: _dataDates });
      if (presenceR && presenceR.dates) {
        _dataDatePresence = presenceR.dates;
      }
      if (presenceR && presenceR.stats) {
        presenceStats = presenceR.stats;
      }
    } catch(_pe) {
      console.warn('[loadDataDates] get-storage-stats-by-date failed', _pe);
    }
    renderDataDateGrid();
    if (presenceStats) _renderStorageStats('storageStatsMgmt', presenceStats);
    else loadStorageStats('storageStatsMgmt');
  } catch(e) { console.warn('[loadDataDates]', e); }
}

function _renderStorageStats(containerId, stats) {
  if (!stats) return;
  var container = document.getElementById(containerId);
  if (!container) return;
  var totalCount = stats.screenshots.count + stats.summaries.count + stats.diaries.count + (stats.audit ? stats.audit.count : 0);
  var totalSize = stats.screenshots.size + stats.summaries.size + stats.diaries.size + (stats.audit ? stats.audit.size : 0);
  container.textContent = '';
  var grid = _el('div',{style:'display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;text-align:center'});
  [['📷 截图',stats.screenshots.count,_formatBytes(stats.screenshots.size)],['📊 汇总',stats.summaries.count,_formatBytes(stats.summaries.size)],['📖 日记',stats.diaries.count,_formatBytes(stats.diaries.size)]].forEach(function(cell){
    var cellDiv = _el('div',{children:[
      _el('div',{style:'font-size:22px;font-weight:700;color:var(--accent)',children:[String(cell[1])]}),
      _el('div',{style:'font-size:11px;color:var(--dim)',children:[cell[0]]}),
      _el('div',{style:'font-size:10px;color:var(--dim)',children:[cell[2]]})
    ]});
    grid.appendChild(cellDiv);
  });
  container.appendChild(grid);
  var totalDiv = _el('div',{style:'text-align:center;margin-top:8px;font-size:12px;color:var(--dim);border-top:1px solid var(--ov-a06);padding-top:8px',children:['总计: '+totalCount+' 文件 · '+_formatBytes(totalSize)]});
  container.appendChild(totalDiv);
}
async function loadStorageStats(containerId) {
  try {
    const r = await window.api.cmd('get-storage-stats');
    if (!r || !r.ok) return;
    _renderStorageStats(containerId, r);
  } catch(e) { console.warn('[loadStorageStats]', e); }
}

function renderDataDateGrid() {
  const grid = document.getElementById('dataDateGrid');
  if (!grid) return;
  var filtered = _dataDateFilter ? _dataDates.filter(function(d){return d.indexOf(_dataDateFilter)!==-1}) : _dataDates;
  if (!filtered.length) {
    grid.textContent = '';
    var msg = document.createElement('span'); msg.style.cssText = 'font-size:12px;color:var(--dim)';
    msg.textContent = _dataDateFilter ? '🔍 无匹配日期' : (_dataDates.length ? '📅 共 ' + _dataDates.length + ' 个日期，点击选择' : '⏳ 加载中...');
    grid.appendChild(msg);
    return;
  }
  grid.textContent = '';
  filtered.forEach(function(d){
    var sel = _selectedDataDates.has(d) ? ' selected' : '';
    var chip = document.createElement('span'); chip.className = 'data-date-chip' + sel; chip.dataset.date = d;
    // Issue 12: Add data presence indicator badges
    var pres = _dataDatePresence[d] || {};
    var badges = '';
    if (pres.screenshots) badges += '<span class="ddp-badge ddp-ss" title="含截图"></span>';
    if (pres.summaries) badges += '<span class="ddp-badge ddp-sum" title="含汇总"></span>';
    if (pres.diaries) badges += '<span class="ddp-badge ddp-dia" title="含日记"></span>';
    if (badges){chip.textContent='';var _bs=_el('span',{className:'ddp-badges'});_bs.innerHTML=badges;chip.appendChild(_bs);chip.appendChild(_el('span',{children:[d]}));}
    else chip.textContent = d;
    chip.title = '单击选择 · 悬停预览缩略图 · 双击查看整页截图';
    chip.style.cursor = 'pointer';
    chip.addEventListener('click', function() { toggleDataDate(d); });
    chip.addEventListener('dblclick', function() { openScPreview(d); });
    chip.addEventListener('mouseenter', function() { _scheduleStripLoad(d); });
    grid.appendChild(chip);
  });
}

function toggleDataDate(d) {
  if (_selectedDataDates.has(d)) _selectedDataDates.delete(d);
  else _selectedDataDates.add(d);
  // Direct DOM toggle on the clicked chip instead of full innerHTML rebuild
  const chips = document.querySelectorAll('.data-date-chip');
  for (const chip of chips) {
    if (chip.dataset.date === d) {
      chip.classList.toggle('selected');
      return;
    }
  }
  // Fallback: full rebuild if chip not found in DOM
  renderDataDateGrid();
}

function selectAllDataDates() {
  // Read the filter state internally: dispatched as a bare handler (fn(e)), so no arg may be trusted.
  var filtered = _dataDateFilter ? _dataDates.filter(function(d){return d.indexOf(_dataDateFilter)!==-1}) : _dataDates;
  filtered.forEach(function(d){_selectedDataDates.add(d);});
  renderDataDateGrid();
}

function deselectAllDataDates() {
  _selectedDataDates = new Set();
  renderDataDateGrid();
}

// ── Inline thumbnail strip for data management (Issue 1: UX gap) ──
let _stripDate = '';
let _stripObserver = null;
let _stripDebounceTimer = null;

function closeDataThumbStrip() {
  var strip = document.getElementById('dataThumbStrip');
  if (strip) strip.style.display = 'none';
  _stripDate = '';
  if (_stripDebounceTimer) { clearTimeout(_stripDebounceTimer); _stripDebounceTimer = null; }
  if (_stripObserver) { _stripObserver.disconnect(); _stripObserver = null; }
}

async function _loadThumbStrip(dateKey) {
  var strip = document.getElementById('dataThumbStrip');
  var grid = document.getElementById('dataThumbStripGrid');
  var dateEl = document.getElementById('dataThumbStripDate');
  var countEl = document.getElementById('dataThumbStripCount');
  if (!strip || !grid) return;
  // Skip if same date already loaded and strip is visible
  if (_stripDate === dateKey && strip.style.display !== 'none') return;
  _stripDate = dateKey;
  strip.style.display = 'block';
  if (dateEl) dateEl.textContent = '📅 ' + dateKey;
  if (countEl) countEl.textContent = '';
  // Clean up previous observer
  if (_stripObserver) { _stripObserver.disconnect(); _stripObserver = null; }
  grid.textContent = '';
  var loading = document.createElement('div');
  loading.className = 'data-thumbstrip-loading';
  loading.textContent = '⏳';
  grid.appendChild(loading);
  try {
    var r = await _fetchAllIPCData('get-screenshots', { dayKey: dateKey }, _scrExtractor);
    var items = r.items;
    if (typeof items[0] === 'string') {
      items = items.map(_normalizeScItem);
    }
    grid.textContent = '';
    if (!items.length) {
      var emptyMsg = document.createElement('div');
      emptyMsg.className = 'data-thumbstrip-empty';
      emptyMsg.textContent = '该日期暂无截图';
      grid.appendChild(emptyMsg);
      return;
    }
    // Show first 12 thumbnails
    var thumbs = items.slice(0, MAX_STRIP_THUMBNAILS);
    if (countEl) countEl.textContent = thumbs.length + '/' + items.length + ' 张';
    // Set up IntersectionObserver for lazy loading
    _stripObserver = new IntersectionObserver(function(entries) {
      entries.forEach(function(entry) {
        if (entry.isIntersecting) {
          var img = entry.target.querySelector('img');
          if (img && img.hasAttribute('data-src')) {
            img.src = img.getAttribute('data-src');
            img.removeAttribute('data-src');
          }
          _stripObserver.unobserve(entry.target);
        }
      });
    }, { root: grid, rootMargin: '80px' });
    thumbs.forEach(function(item) {
      var itemDiv = document.createElement('div');
      itemDiv.className = 'data-thumbstrip-item';
      itemDiv.title = (item.time || '') + ' — ' + (item.filename || '截图');
      var img = document.createElement('img');
      img.alt = item.time || item.filename || '截图';
      img.loading = 'lazy';
      var safePath = _safeImageUrl(item);
      // Store actual src in data-src for IntersectionObserver lazy load
      if (safePath) img.setAttribute('data-src', safePath);
      itemDiv.appendChild(img);
      var info = document.createElement('div');
      info.className = 'data-thumbstrip-info';
      info.textContent = item.time || item.filename || '';
      itemDiv.appendChild(info);
      // Click → open gallery tab for the date
      itemDiv.addEventListener('click', function() {
        switchTab('gallery');
        loadGallery(dateKey);
      });
      grid.appendChild(itemDiv);
      _stripObserver.observe(itemDiv);
    });
  } catch(e) {
    console.warn('[dataThumbStrip]', e);
    grid.textContent = '';
    var errMsg = document.createElement('div');
    errMsg.className = 'data-thumbstrip-error';
    errMsg.textContent = '加载失败';
    grid.appendChild(errMsg);
  }
}

function _scheduleStripLoad(dateKey) {
  // Throttle: skip when this date is already loaded/loading (an IPC already
  // produced it), and coalesce rapid chip hovers so only the last one fires
  // after the mouse pauses 200ms — avoids a get-screenshots IPC per chip hover
  // while the filter is being typed and the date list rebuilt.
  if (_stripDate === dateKey) return;
  if (_stripDebounceTimer) clearTimeout(_stripDebounceTimer);
  _stripDebounceTimer = setTimeout(function() { _stripDebounceTimer = null; _loadThumbStrip(dateKey); }, 200);
}

function applyDataDateFilter() {
  // Update the filter string immediately (cheap) but debounce the expensive
  // full grid rebuild so typing a filter over a large date list doesn't churn
  // O(n) DOM per keystroke. Same pattern as _filterDebounceTimer.
  var inp = document.getElementById('dataDateFilter');
  _dataDateFilter = (inp && inp.value.trim()) || '';
  if (_dataDateFilterTimer) clearTimeout(_dataDateFilterTimer);
  _dataDateFilterTimer = setTimeout(function() { _dataDateFilterTimer = null; renderDataDateGrid(); }, 250);
}

// ── Shared data management IPC wrapper ──
function _clearDmsTimer(){if(window._dmsTimer){clearTimeout(window._dmsTimer);window._dmsTimer=null;}}
function _autoClearDms(){_clearDmsTimer();window._dmsTimer=setTimeout(function(){var _st=document.getElementById('dataMgmtStatus');if(_st)_st.style.display='none';var _ob=document.getElementById('btnOpenExportDir');if(_ob)_ob.style.display='none';},DETAIL_AUTO_CLOSE_MS);}
async function _withDataMgmtStatus(cmd, args, confirmMsg, statusLabel, onSuccess, requireDates) {
  args = args || {};
  var dates = args.dates || Array.from(_selectedDataDates);
  // requireDates defaults to true; pass false for ops that scan all dates internally (e.g. repair-data-integrity)
  if (requireDates !== false && !dates.length) { showToast('⚠️ 请先选择日期'); return null; }
  if (confirmMsg && !confirm(confirmMsg)) return null;
  var status = document.getElementById('dataMgmtStatus');
  // [Issue 7] Show export progress container at start of export/compress operations
  var isExportOp = cmd && (cmd.indexOf('export') !== -1 || cmd.indexOf('compress') !== -1);
  var progContainer = document.getElementById('exportProgressContainer');
  var progFill = document.getElementById('exportProgressFill');
  var progLabel = document.getElementById('exportProgressLabel');
  var cancelBtn = document.getElementById('exportCancelBtn');
  // [missing-abort-control] Generate + remember an exportId so ✕ 取消导出 can abort this export.
  // Only real export ops support abort in main.js: compress-date-data registers no
  // AbortController (unlike export-date-data), so it must NOT show the cancel button —
  // clicking it would just toast 取消失败 while the compress keeps running.
  var supportsAbort = isExportOp && !(cmd.indexOf('compress') !== -1);
  if (isExportOp) {
    if (progContainer) {
      progContainer.style.display = 'flex';
      if (progFill) progFill.style.width = '0%';
      if (progLabel) progLabel.textContent = '0%';
    }
  }
  if (supportsAbort) {
    _activeExportId = 'export_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
    args.exportId = _activeExportId;
    if (cancelBtn) cancelBtn.style.display = 'inline-block';
  }
  try {
    if (status) { status.textContent = '⏳ ' + statusLabel + '中...'; status.style.display = 'block'; status.style.color = ''; }
    var r = await window.api.cmd(cmd, args);
    var wasAborted = r && r.reason === 'export_aborted';
    if (r && r.ok) {
      if (onSuccess) onSuccess(r, dates);
    } else if (wasAborted) {
      // [missing-abort-control] User clicked ✕ 取消导出 → main returned export_aborted: hide bar + toast cancellation
      showToast('✕ 已取消导出');
      if (status) { status.textContent = '✕ 已取消导出'; status.style.color = 'var(--work)'; _autoClearDms(); }
      _hideExportProgress(progContainer, progFill, progLabel, cancelBtn, '0%', '已取消');
    } else {
      showToast('❌ ' + statusLabel + '失败: ' + ((r && r.reason) || '未知'));
      if (status) { status.textContent = '❌ 失败: ' + ((r && r.reason) || '未知'); status.style.color = 'var(--danger)'; _autoClearDms(); }
    }
    // [Issue 7] Mark progress complete and hide container after a brief delay (skip when aborted)
    if (isExportOp && progContainer && !wasAborted) {
      if (progFill) progFill.style.width = '100%';
      if (progLabel) progLabel.textContent = '100%';
      setTimeout(function() { _hideExportProgress(progContainer, progFill, progLabel, cancelBtn); }, 2500);
    }
    _activeExportId = null;
    return r;
  } catch(e) {
    showToast('❌ ' + statusLabel + '失败: ' + e.message);
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; _autoClearDms(); }
    // [Issue 7] Hide progress container on error
    if (isExportOp && progContainer) {
      _hideExportProgress(progContainer, progFill, progLabel, cancelBtn, '0%', '失败');
    }
    _activeExportId = null;
    return null;
  }
}
async function compressSelectedDates() {
  await _withDataMgmtStatus('compress-date-data', { dates: Array.from(_selectedDataDates) }, '确认压缩 ' + _selectedDataDates.size + ' 个日期的截图？将打包为 ZIP 文件', '压缩', function(r) {
    var results = r.results || [];
    var ok = results.filter(function(x){return x.ok;}).length;
    var fail = results.filter(function(x){return !x.ok;}).length;
    showToast('✅ 压缩完成: ' + ok + ' 成功' + (fail ? ', ' + fail + ' 失败' : ''));
    var status = document.getElementById('dataMgmtStatus');
    if (status) { status.textContent = '✅ 压缩完成' + (fail ? ' (' + fail + ' 失败)' : ''); status.style.color = 'var(--work)'; _autoClearDms(); }
  });
}

async function deleteSelectedScreenshots() {
  await _withDataMgmtStatus('delete-date-screenshots', { dates: Array.from(_selectedDataDates) }, '⚠️ 确认删除 ' + _selectedDataDates.size + ' 个日期的所有截图？此操作不可恢复！', '删除', function(r) {
    showToast('✅ 已删除 ' + (r.deleted || 0) + ' 张截图' + (r.failed ? ', ' + r.failed + ' 失败' : ''));
    var status = document.getElementById('dataMgmtStatus');
    if (status) { status.textContent = '✅ 删除完成，共 ' + (r.deleted || 0) + ' 张'; status.style.color = 'var(--work)'; _autoClearDms(); }
    _selectedDataDates = new Set();
    renderDataDateGrid();
  });
}

async function exportSelectedDates() {
  var formatEl = document.getElementById('exportFormatSelect');
  var format = (formatEl && formatEl.value) || 'zip';
  var includeScreenshots = false;
  // [misleading-ui] Read 🖼 含缩略图 for ALL formats (not just pdf) so ZIP export honors it.
  var scrnCb = document.getElementById('includeScreenshotsCheck');
  if (scrnCb) includeScreenshots = scrnCb.checked;

  // allScreenshots: true → include every screenshot in the PDF (not just PDF_THUMB_LIMIT)
  var allScrCb = document.getElementById('allScreenshotsCheck');
  var allScreenshots = !!(allScrCb && allScrCb.checked);
  await _withDataMgmtStatus('export-date-data', { dates: Array.from(_selectedDataDates), format: format, includeScreenshots: includeScreenshots, allScreenshots: allScreenshots, includeRecords: true, includeDiaries: true, showDialog: format !== 'zip' }, null, '导出', function(r) {
    // Issue [1] fix: 'images' format now auto-ZIPs on backend; no longer shows '建议打包为ZIP' hint
    showToast('✅ 导出成功');
    var status = document.getElementById('dataMgmtStatus');
    if (status) { status.textContent = '✅ 已导出到桌面，' + (r.size ? '(' + _formatBytes(r.size) + ')' : ''); status.style.color = 'var(--work)'; _autoClearDms(); }

    if (r && (r.path || r.exportDir)) {
      // Remove any previously appended button so repeated exports don't stack duplicates
      var oldBtn = document.getElementById('btnOpenExportDir');
      if (oldBtn && oldBtn.parentNode) oldBtn.parentNode.removeChild(oldBtn);

      var openBtn = document.createElement("button");

      openBtn.id = "btnOpenExportDir";

      openBtn.className = "btn";

      openBtn.style.cssText = "font-size:11px;padding:2px 10px;margin-left:8px";

      openBtn.textContent = "📂 打开导出文件夹";

      var targetPath = r.path || r.exportDir;
      openBtn.addEventListener("click", function() { window.api.cmd("open-file", { path: targetPath }).catch(function(){}); });

      var st = document.getElementById("dataMgmtStatus");

      if (st && st.parentNode) st.parentNode.appendChild(openBtn);

    }

    // Issue 13: Refresh export history display after export completes
    loadBackupInfo();
  });
}

// ── Custom date range export (Issue 6) ──
async function exportDateRange() {
  var start = document.getElementById('exportDateStart');
  var end = document.getElementById('exportDateEnd');
  var fmt = document.getElementById('exportRangeFormatSelect');
  if (!start || !end) { showToast('⚠️ 请选择起止日期'); return; }
  var startVal = start.value;
  var endVal = end.value;
  if (!startVal || !endVal) { showToast('⚠️ 请选择起止日期'); return; }
  if (startVal > endVal) { showToast('⚠️ 起始日期不能晚于结束日期'); return; }
  var dates = [];
  var cur = new Date(startVal + 'T00:00:00');
  var last = new Date(endVal + 'T00:00:00');
  while (cur <= last) {
    dates.push(dateKey(cur));
    cur.setDate(cur.getDate() + 1);
  }
  var format = (fmt && fmt.value) || 'zip';
  await _withDataMgmtStatus('export-date-data', { dates: dates, format: format, includeScreenshots: true, includeRecords: true, includeDiaries: true, showDialog: format !== 'zip' }, null, '自定义导出', function(r) {
    showToast('✅ 自定义范围导出成功');
    var status = document.getElementById('dataMgmtStatus');
    if (status) { status.textContent = '✅ 已导出 ' + dates.length + ' 天数据'; status.style.color = 'var(--work)'; _autoClearDms(); }
  });
}

// Issue 15: Batch diary regeneration from data management tab
async function batchRegenerateDiary() {
  var dates = Array.from(_selectedDataDates);
  if (!dates.length) { showToast('⚠️ 请先选择日期'); return; }
  if (!confirm('确认批量生成 ' + dates.length + ' 个日期的日记？')) return;
  var status = document.getElementById('dataMgmtStatus');
  if (status) { status.textContent = '⏳ 批量生成日记中 (' + dates.length + ' 天)...'; status.style.display = 'block'; status.style.color = ''; }
  var ok = 0, fail = 0, locked = 0, _batchCancel = false;
  // Inject progress bar
  var progressWrap = document.createElement('div');
  progressWrap.style.cssText = 'margin:8px 0;text-align:center';
  var progressEl = document.createElement('progress');
  progressEl.id = 'batchDiaryProgress';
  progressEl.max = dates.length;
  progressEl.value = 0;
  progressEl.style.cssText = 'width:80%;height:8px;border-radius:4px';
  progressWrap.appendChild(progressEl);
  var cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn';
  cancelBtn.style.cssText = 'font-size:11px;padding:2px 10px;margin-left:8px';
  cancelBtn.textContent = '✕ 取消';
  cancelBtn.addEventListener('click', function() { _batchCancel = true; });
  progressWrap.appendChild(cancelBtn);
  if (status && status.parentNode) status.parentNode.insertBefore(progressWrap, status.nextSibling);
  for (var i = 0; i < dates.length; i++) {
    if (_batchCancel) { showToast('⏹ 已取消'); break; }
    try {
      var r = await window.api.cmd('generate-diary', { dayKey: dates[i] });
      // 目录加密锁定（只读）：单独计数并提示先解锁，而非误报为普通失败
      if (r && r.locked) { locked++; }
      else if (r && r.diary) ok++;
      else fail++;
    } catch(e) { fail++; }
    progressEl.value = i + 1;
    if (status) status.textContent = '⏳ 批量生成日记: ' + (i + 1) + '/' + dates.length + ' (' + dates[i] + ') — ' + ok + ' 成功, ' + fail + ' 失败' + (locked ? ', ' + locked + ' 锁定跳过' : '');
  }
  // Clean up progress bar
  if (progressWrap.parentNode) progressWrap.parentNode.removeChild(progressWrap);
  showToast('✅ 批量日记生成完成: ' + ok + ' 成功' + (fail ? ', ' + fail + ' 失败' : '') + (locked ? ', ' + locked + ' 天因目录加密未解锁跳过——请先在隐私设置解锁' : ''));
  if (status) {
    status.textContent = '✅ 批量日记: ' + ok + ' 成功' + (fail ? ', ' + fail + ' 失败' : '') + (locked ? ', ' + locked + ' 锁定跳过' : '');
    status.style.color = (fail || locked) ? 'var(--warn)' : 'var(--work)';
    _autoClearDms();
  }
}

async function exportSettings() {
  try {
    var r = await window.api.cmd('get-all-settings');
    if (!r) { showToast('❌ 无法获取设置'); return; }
    var blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'life_progress_settings_' + new Date().toISOString().substring(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('✅ 设置已导出到下载文件夹');
  } catch(e) {
    showToast('❌ 导出设置失败: ' + e.message);
  }
}

async function importSettings() {
  var input = _getFileInput('.json');
  input.onchange = async function(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      var text = await new Promise(function(resolve, reject) {
        var reader = new FileReader();
        reader.onload = function(){resolve(reader.result);};
        reader.onerror = function(){reject(new Error('读取文件失败'));};
        reader.readAsText(file);
      });
      var settings = JSON.parse(text);
      var applied = 0;
      // ── Provider restore (must precede model so an imported qwen/custom model maps to
      // the right endpoint; also switches _provider to 'custom' so set-custom-endpoint
      // below passes the domain whitelist). ──
      var _providerRestored = false;
      if (settings.activeProvider) {
        try {
          var _pr = await window.api.cmd('set-provider', { provider: settings.activeProvider });
          if (_pr && _pr.ok) { _providerRestored = true; applied++; }
          else console.warn('[importSettings] set-provider rejected:', _pr && _pr.reason);
        } catch(ex) { console.warn('[importSettings] set-provider failed:', ex); }
      }
      // ── Core settings ──
      if (settings.model) {
        var mr = await window.api.cmd('set-model', { model: settings.model });
        if (mr && mr.ok) applied++;
      }
      if (settings.interval != null) {
        var _ir = await window.api.cmd('set-interval', { value: settings.interval });
        if (_ir && _ir.ok === true) applied++; else console.warn('[importSettings] set-interval rejected');
      }
      // ── Capture mode (event-driven, default off) ──
      if (settings.captureMode != null) {
        var cmr = await window.api.cmd('set-capture-mode', { mode: settings.captureMode });
        if (cmr && cmr.ok) applied++;
      }
      // ── Summary / timing settings (silent=true syncs DOM w/o toast; explicit IPC persists) ──
      // R13：以下设置命令统一检查返回——仅 ok:true 才 applied++（原实现 try 成功但 ok:false 仍计数虚高）。
      if (settings.summInterval != null) { try { applySummInterval(settings.summInterval, true); const _r1 = await window.api.cmd('set-summ-interval', { value: settings.summInterval }); if (_r1 && _r1.ok === true) applied++; } catch(ex){} }
      if (settings.glmApiAbort != null) { try { applyGlmApiAbort(settings.glmApiAbort, true); const _r2 = await window.api.cmd('set-glm-api-abort', { value: settings.glmApiAbort }); if (_r2 && _r2.ok === true) applied++; } catch(ex){} }
      if (settings.summAbort != null) { try { applySummAbort(settings.summAbort, true); const _r3 = await window.api.cmd('set-summ-abort', { value: settings.summAbort }); if (_r3 && _r3.ok === true) applied++; } catch(ex){} }
      if (settings.initialDelay != null) { try { applyInitialDelay(settings.initialDelay, true); const _r4 = await window.api.cmd('set-initial-delay', { value: settings.initialDelay }); if (_r4 && _r4.ok === true) applied++; } catch(ex){} }
      // ── Display / data limits ──
      // R14：以下 5 处统一检查 IPC 返回——仅 ok:true 才 applied++ + 同步 DOM，失败保持原状态。
      if (settings.maxW != null) {
        var _mwr = await window.api.cmd('set-maxw', { value: settings.maxW });
        if (_mwr && _mwr.ok === true) {
          var _mw = document.getElementById('maxWSelect');
          if (_mw) _mw.value = String(settings.maxW);
          applied++;
        } else console.warn('[importSettings] set-maxw rejected');
      }
      if (settings.maxLogs != null) {
        var _mlr = await window.api.cmd('set-maxlogs', { value: settings.maxLogs });
        if (_mlr && _mlr.ok === true) {
          var _ml = document.getElementById('maxLogsInput');
          if (_ml) _ml.value = String(settings.maxLogs);
          applied++;
        } else console.warn('[importSettings] set-maxlogs rejected');
      }
      if (settings.compressLevel != null) {
        var _clr = await window.api.cmd('set-compress-level', { value: settings.compressLevel });
        if (_clr && _clr.ok === true) {
          var _cl = document.getElementById('compressLevelSelect');
          if (_cl) _cl.value = String(settings.compressLevel);
          applied++;
        } else console.warn('[importSettings] set-compress-level rejected');
      }
      // ── Active hours ──
      if (settings.activeHours) {
        var ahStart = settings.activeHours.start, ahEnd = settings.activeHours.end;
        if (ahStart != null || ahEnd != null) {
          var ahPayload = {};
          if (ahStart != null) ahPayload.start = ahStart;
          if (ahEnd != null) ahPayload.end = ahEnd;
          var _ahr = await window.api.cmd('set-active-hours', ahPayload);
          if (_ahr && _ahr.ok === true) {
            if (ahStart != null) { var _ahs = document.getElementById('activeHourStart'); if (_ahs) _ahs.value = String(ahStart); }
            if (ahEnd != null) { var _ahe = document.getElementById('activeHourEnd'); if (_ahe) _ahe.value = String(ahEnd); }
            applied++;
          } else console.warn('[importSettings] set-active-hours rejected');
        }
      }
      // ── Diary interval ──
      if (settings.diaryInterval != null) {
        var _dir = await window.api.cmd('set-diary-interval', { value: settings.diaryInterval });
        if (_dir && _dir.ok === true) {
          var _di = document.getElementById('diaryIntervalSelect');
          if (_di) _di.value = String(settings.diaryInterval);
          applied++;
        } else console.warn('[importSettings] set-diary-interval rejected');
      }
      // ── Visual / appearance settings (apply* functions update CSS + persist via IPC) ──
      if (settings.fontSize != null) { try { applyFontSize(settings.fontSize); applied++; } catch(ex){} }
      if (settings.bgOpacity != null) { try { applyBgOpacity(settings.bgOpacity); applied++; } catch(ex){} }
      if (settings.bgColor) { try { applyBgColor(settings.bgColor); applied++; } catch(ex){} }
      if (settings.flashIntensity != null) { try { applyFlash(settings.flashIntensity); applied++; } catch(ex){} }
      if (settings.flowIntensity != null) { try { applyFlow(settings.flowIntensity); applied++; } catch(ex){} }
      // ── Theme (light/dark) ──
      if (settings.theme) { try { applyTheme(settings.theme); applied++; } catch(ex){} }
      // ── Appearance images (background / AI avatar / user avatar) ──
      // Persisted as absolute paths under userData/appearance; set-appearance-image validates
      // containment + magic bytes, copies into userData/appearance, and persists. Failures are
      // surfaced so a user's appearance choices are never silently lost.
      if (settings.appearance && (settings.appearance.bg || settings.appearance.aiAvatar || settings.appearance.userAvatar)) {
        var _apprKeys = { bg: 'bg', aiAvatar: 'ai', userAvatar: 'user' };
        for (var _ak in _apprKeys) {
          var _ap = settings.appearance[_ak];
          if (!_ap) continue;
          try {
            var _ar = await window.api.cmd('set-appearance-image', { type: _apprKeys[_ak], path: _ap });
            if (_ar && _ar.ok) { applyAppearanceSetting(_apprKeys[_ak], _ar.path, _ar.fileUrl); applied++; }
            else { console.warn('[importSettings] set-appearance-image rejected:', _ar && _ar.reason); showToast('⚠️ 自定义外观图片无法随设置导入，请重新选择'); }
          } catch(ex) { console.warn('[importSettings] set-appearance-image failed:', ex); showToast('⚠️ 自定义外观图片无法随设置导入，请重新选择'); }
        }
      }
      // ── Backup directory (set-backup-dir IPC validates the path and persists) ──
      if (settings.backupDir) {
        try {
          var _bdr = await window.api.cmd('set-backup-dir', { path: settings.backupDir });
          if (_bdr && _bdr.ok) {
            var _bdDisplay = document.getElementById('backupDirDisplay');
            if (_bdDisplay) _bdDisplay.textContent = _bdr.path;
            applied++;
          } else {
            console.warn('[importSettings] set-backup-dir rejected:', _bdr && _bdr.reason);
            showToast('⚠️ 备份目录无效，请手动选择: ' + ((_bdr && _bdr.reason) || '未知错误'));
          }
        } catch(ex) {
          console.warn('[importSettings] set-backup-dir failed:', ex);
          showToast('⚠️ 备份目录设置失败，请手动选择');
        }
      }
      // ── Backup exclude patterns ──
      // R13：检查返回——仅 ok:true 才 applied++（原实现 try 成功但 cmd 返回 ok:false 仍计数，导入摘要虚高）。
      if (settings.backupExcludePatterns != null) {
        try { const _per = await window.api.cmd('set-backup-exclude-patterns', { patterns: settings.backupExcludePatterns }); if (_per && _per.ok === true) applied++; else console.warn('[importSettings] set-backup-exclude-patterns rejected'); } catch(ex){}
      }
      // ── Backup poll interval ──
      if (settings.backupPollInterval != null) {
        try { const _pir = await window.api.cmd('set-backup-poll-interval', { minutes: settings.backupPollInterval }); if (_pir && _pir.ok === true) applied++; else console.warn('[importSettings] set-backup-poll-interval rejected'); } catch(ex){}
      }
      // ── Cleanup policy (retention days, strategy, schedule, time, poll interval) ──
      var _cleanupPolicyImported = false;
      if (settings.cleanupRetentionDays != null) {
        // Retention-days-only send would reset strategy/schedule/time to backend defaults
        // (main.js fills missing fields with defaults), so flag forces saveCleanupPolicy()
        // below to persist the full DOM-based policy and avoid clobbering existing values.
        var _cpr = await window.api.cmd('set-cleanup-policy', { retentionDays: settings.cleanupRetentionDays });
        if (_cpr && _cpr.ok === true) {
          var _crd = document.getElementById('cleanupRetentionDays');
          if (_crd) { _crd.value = settings.cleanupRetentionDays; _cleanupPolicyImported = true; }
          applied++;
        } else console.warn('[importSettings] set-cleanup-policy rejected');
      }
      if (settings.cleanupStrategy) {
        var _cs = document.getElementById('cleanupStrategy');
        if (_cs) { _cs.value = settings.cleanupStrategy; _cleanupPolicyImported = true; }
        applied++;
      }
      if (settings.cleanupSchedule) {
        var _csch = document.getElementById('cleanupSchedule');
        if (_csch) { _csch.value = settings.cleanupSchedule; toggleCleanupTimeInput(settings.cleanupSchedule); _cleanupPolicyImported = true; }
        applied++;
      }
      if (settings.cleanupTime) {
        var _cti = document.getElementById('cleanupTimeInput');
        if (_cti) { _cti.value = settings.cleanupTime; _cleanupPolicyImported = true; }
      }
      if (settings.cleanupPollMs != null) {
        var _cpir = await window.api.cmd('set-cleanup-poll-interval', { minutes: Math.round(settings.cleanupPollMs / 60000) });
        if (_cpir && _cpir.ok === true) {
          var _cpi = document.getElementById('cleanupPollIntervalInput');
          if (_cpi) _cpi.value = Math.round(settings.cleanupPollMs / 60000);
          applied++;
        } else console.warn('[importSettings] set-cleanup-poll-interval rejected');
      }
      // Persist the full cleanup policy (strategy/schedule/time) — these were previously only written
      // to the DOM, so imported values silently reverted on the next settings load or app restart.
      if (_cleanupPolicyImported) {
        try { saveCleanupPolicy(); } catch(ex) { console.warn('[importSettings] saveCleanupPolicy failed:', ex); }
      }
      // ── Allow local development ──
      if (settings.allowLocalDev != null) {
        var _ald = document.getElementById('allowLocalDevCb');
        var _aldRes = await window.api.cmd('toggle-allow-local-dev', { enable: settings.allowLocalDev });
        if (_ald) _ald.checked = !!(_aldRes && _aldRes.ok ? settings.allowLocalDev : false);
        if (_aldRes && _aldRes.ok) applied++;
      }
      // ── Data root directory ──
      if (settings.path) {
        // settings.path is C.ROOT (<base>/screenshots) from the settings export
        // (main.js _settingsFull); strip the /screenshots suffix before storing so
        // set-data-dir derives C.ROOT = <base>/screenshots instead of double-nesting
        // into screenshots/screenshots.
        var _cleanRoot = settings.path.replace(/[/\\]screenshots$/i, '');
        // R13：检查返回——set-data-dir 可能因用户取消原生确认/路径非法返回 ok:false，
        // 此时 UI 若显示新路径而实际未变会谎报数据根目录。仅 ok:true 才同步 DOM + applied++。
        var _ddr = await window.api.cmd('set-data-dir', { path: _cleanRoot });
        if (_ddr && _ddr.ok === true) {
          var _dd = document.getElementById('setDataDir');
          if (_dd) _dd.textContent = _cleanRoot;
          var _spd = document.getElementById('setDataPathDisplay');
          if (_spd) _spd.textContent = _cleanRoot;
          applied++;
        } else {
          console.warn('[importSettings] set-data-dir rejected:', _ddr && (_ddr.reason || _ddr.error));
        }
      }
      // ── Custom endpoint & model ──
      // R13：检查返回——set-custom-endpoint 可能被 SSRF 防护（域名白名单/私有 IP）拒绝、set-custom-model-id
      // 可能持久化失败，此时 UI 同步未落盘状态会谎报。仅 ok:true 才同步 DOM + applied++。
      if (settings.customEndpoint != null) {
        var _cer = await window.api.cmd('set-custom-endpoint', { endpoint: settings.customEndpoint });
        if (_cer && _cer.ok === true) {
          var _cep = document.getElementById('setCustomEndpoint');
          if (_cep) _cep.value = settings.customEndpoint;
          applied++;
        } else { console.warn('[importSettings] set-custom-endpoint rejected:', _cer && (_cer.reason || _cer.error)); }
      }
      if (settings.customModel != null) {
        var _cmr = await window.api.cmd('set-custom-model-id', { modelId: settings.customModel });
        if (_cmr && _cmr.ok === true) {
          var _cmi = document.getElementById('setCustomModelId');
          if (_cmi) _cmi.value = settings.customModel;
          applied++;
        } else { console.warn('[importSettings] set-custom-model-id rejected:', _cmr && (_cmr.reason || _cmr.error)); }
      }
      // ── Trusted certificate fingerprints: restore so a custom endpoint whose cert was
      // previously approved isn't rejected after import (re-trusts in memory + persists). ──
      if (settings.trustedFingerprints && typeof settings.trustedFingerprints === 'object' && Object.keys(settings.trustedFingerprints).length > 0) {
        try { await window.api.cmd('load-trusted-fingerprints', { fingerprints: settings.trustedFingerprints }); } catch(ex) { console.warn('[importSettings] load-trusted-fingerprints failed:', ex); }
      }
      // ── Backup schedule / retention / encrypt / cloud endpoint ──
      // R13：以下各设置命令统一检查返回，仅 ok:true 才同步 DOM + applied++（失败保持原状态，避免 UI 谎报）。
      if (settings.backupSchedule != null) {
        var _bsr = await window.api.cmd('set-backup-schedule', { schedule: settings.backupSchedule, backupTime: settings.backupTime || '02:00' });
        if (_bsr && _bsr.ok === true) {
          var _bs = document.getElementById('backupScheduleSelect');
          if (_bs) _bs.value = settings.backupSchedule;
          applied++;
        } else { console.warn('[importSettings] set-backup-schedule rejected:', _bsr && (_bsr.reason || _bsr.error)); }
      }
      if (settings.backupRetentionDays != null) {
        var _brr = await window.api.cmd('set-backup-retention', { days: settings.backupRetentionDays });
        if (_brr && _brr.ok === true) {
          var _br = document.getElementById('backupRetentionDays');
          if (_br) _br.value = settings.backupRetentionDays;
          applied++;
        } else { console.warn('[importSettings] set-backup-retention rejected:', _brr && (_brr.reason || _brr.error)); }
      }
      if (settings.backupEncrypt != null) {
        var _ber = await window.api.cmd('set-backup-encrypt', { encrypt: settings.backupEncrypt });
        var _be = document.getElementById('backupEncryptCheck');
        // R11：仅当主进程确认持久化成功才同步 checkbox——safeStorage 不可用 / saveSettings 失败时
        // main 已回滚（ok:false），此处仍设 checked 会显示「已开启」而实际明文备份，状态矛盾。
        // R12：applied++ 仅计入成功——被拒时导入摘要「N 项设置已导入」不得虚高。
        if (_ber && _ber.ok === true) { if (_be) _be.checked = !!settings.backupEncrypt; applied++; }
        else {
          console.warn('[importSettings] set-backup-encrypt rejected:', _ber && (_ber.warning || _ber.reason));
          if (_be) _be.checked = false; // 保持明文实际状态（safeStorage 不可用等）
          showToast('⚠️ 备份加密导入失败: ' + ((_ber && (_ber.warning || _ber.reason)) || '未知原因'));
        }
      }
      if (settings.backupCloudEndpoint != null) {
        // R13：检查返回——set-cloud-backup-endpoint 可能被用户取消原生确认/HTTP 端点拒绝/私有 IP 拦截，
        // ok:false 时仍置 checkbox true 会谎报「云备份已启用」。仅 ok:true 才同步 DOM + applied++。
        var _cber = await window.api.cmd('set-cloud-backup-endpoint', { endpoint: settings.backupCloudEndpoint, enabled: settings.cloudBackupEnabled !== false });
        if (_cber && _cber.ok === true) {
          var _cbe = document.getElementById('cloudBackupEndpoint');
          if (_cbe) _cbe.value = settings.backupCloudEndpoint;
          var _cben = document.getElementById('cloudBackupEnabled');
          if (_cben) _cben.checked = !!(settings.cloudBackupEnabled !== false);
          applied++;
        } else { console.warn('[importSettings] set-cloud-backup-endpoint rejected:', _cber && (_cber.reason || _cber.error)); }
      }
      // ── Export filename prefix & schedule ──
      // R13：检查返回——仅 ok:true 才 applied++（原实现 try 成功但 ok:false 仍计数）。
      if (settings.exportFilenamePrefix != null) {
        // R15：DOM 同步也移入 ok:true 分支——ok:false 时仍覆盖输入框会谎报已导入
        try {
          const _epr = await window.api.cmd('set-export-prefix', { prefix: settings.exportFilenamePrefix });
          if (_epr && _epr.ok === true) {
            var _epi = document.getElementById('exportPrefixInput');
            if (_epi) _epi.value = settings.exportFilenamePrefix;
            applied++;
          } else console.warn('[importSettings] set-export-prefix rejected');
        } catch(ex){}
      }
      if (settings.exportSchedule && (settings.exportSchedule.schedule !== undefined || settings.exportSchedule.exportTime !== undefined || settings.exportSchedule.enabled !== undefined || settings.exportSchedule.format !== undefined)) {
        // R17/R18：归一化有效 schedule——disabled → 'none'；enabled 但缺 schedule → 补 'daily'
        //（否则 enabled:true+schedule:'none' 的惰性定时器永不触发且 UI 显示关闭——镜像 R16/R17 的边界态）。
        var _effSched = (settings.exportSchedule.enabled === false) ? 'none'
          : (settings.exportSchedule.schedule || (settings.exportSchedule.enabled === true ? 'daily' : 'none'));
        var _esr = await window.api.cmd('set-export-schedule', {
          schedule: _effSched,
          exportTime: settings.exportSchedule.exportTime,
          enabled: settings.exportSchedule.enabled,
          format: settings.exportSchedule.format
        });
        // R15：DOM 同步（_ess/_est/_esf）也移入 ok:true 分支——ok:false 时仍赋值会谎报已导入
        if (_esr && _esr.ok === true) {
          var _ess = document.getElementById('exportScheduleSelect');
          if (_ess && _effSched != null) _ess.value = _effSched;
          var _est = document.getElementById('exportScheduleTime');
          // R18：同步 DOM 前验证 exportTime 格式——main 端 set-export-schedule 用正则拒绝畸形时间但
          // 返回 ok:true，原实现 DOM 显示未持久化的时间（input[type=time] 会把非法值清空成 blank）。
          if (_est && settings.exportSchedule.exportTime != null && /^\d{1,2}:\d{2}$/.test(String(settings.exportSchedule.exportTime))) {
            _est.value = settings.exportSchedule.exportTime;
          }
          if (_est) _est.style.display = (_effSched === 'daily' || _effSched === 'weekly') ? 'inline-block' : 'none';
          var _esf = document.getElementById('exportScheduleFormat');
          if (_esf && settings.exportSchedule.format != null) _esf.value = settings.exportSchedule.format;
          applied++;
        } else console.warn('[importSettings] set-export-schedule rejected:', _esr && (_esr.reason || _esr.error));
        // R14：删除末尾无条件 applied++——L5992 已按 ok:true 计一次，此处再计会虚高（成功计2、失败计1）
      }
      // ── Privacy config (mask export / scan days / exclusion list) ──
      if (settings.privacyMaskExport != null) {
        try { var _pm = await window.api.cmd('privacy-set', { maskExport: !!settings.privacyMaskExport }); if (_pm && _pm.ok) applied++; } catch(ex) { console.warn('[importSettings] privacy-set failed:', ex); }
      }
      if (settings.privacyScanDays != null && Number(settings.privacyScanDays) > 0) {
        try { var _ps = await window.api.cmd('privacy-set-scan-days', { days: Number(settings.privacyScanDays) }); if (_ps && _ps.ok) applied++; } catch(ex) { console.warn('[importSettings] privacy-set-scan-days failed:', ex); }
      }
      if (settings.exclusionList && typeof settings.exclusionList === 'object' && Object.keys(settings.exclusionList).length > 0) {
        try { var _pl = await window.api.cmd('privacy-list-set', { exclusionList: settings.exclusionList }); if (_pl && _pl.ok) applied++; } catch(ex) { console.warn('[importSettings] privacy-list-set failed:', ex); }
      }
      showToast('✅ 设置已导入 (' + applied + ' 项)' + ((settings.model && !_providerRestored) ? ' ⚠️ 供应商未恢复，请在 API 设置中确认' : ''));
      var st = document.getElementById('setStatus');
      if (st) { st.textContent = '✅ 设置导入完成' + ((settings.model && !_providerRestored) ? '（⚠️ 供应商未恢复，请在 API 设置中确认）' : ''); st.style.color = 'var(--work)'; st.style.display = 'block'; setTimeout(function(){st.style.display='none';}, 3000); }
      loadSettingsTab();
    } catch(e) {
      showToast('❌ 导入失败: ' + e.message);
    }
  };
  input.click();
}

async function importDateData() {
  // Import ZIP: select file, then extract and import via backend handler (Issue 4)
  var filterScreenshots = !document.getElementById('importFilterScreenshots') || document.getElementById('importFilterScreenshots').checked;
  var filterSummaries = !document.getElementById('importFilterSummaries') || document.getElementById('importFilterSummaries').checked;
  var filterDiaries = !document.getElementById('importFilterDiaries') || document.getElementById('importFilterDiaries').checked;
  var dateStart = document.getElementById('importDateStart') ? document.getElementById('importDateStart').value : '';
  var dateEnd = document.getElementById('importDateEnd') ? document.getElementById('importDateEnd').value : '';
  var strategyEl = document.getElementById('importStrategySelect');
  var input = _getFileInput('.zip');
  input.onchange = async function(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var filePath = file.path || file.name;
    var status = document.getElementById('dataMgmtStatus');
    try {
      if (status) { status.textContent = '⏳ 正在解压导入...'; status.style.display = 'block'; status.style.color = ''; }
      var r = await window.api.cmd('import-date-data-from-zip', {
        filePath: filePath,
        strategy: (strategyEl && strategyEl.value) || 'skip',
        filterScreenshots: filterScreenshots,
        filterSummaries: filterSummaries,
        filterDiaries: filterDiaries,
        dateStart: dateStart || undefined,
        dateEnd: dateEnd || undefined
      });
      if (r && r.ok && r.summary) {
        showToast('✅ 导入完成: ' + r.summary.succeeded + ' 成功' + (r.summary.failed ? ', ' + r.summary.failed + ' 失败' : ''));
        if (status) {
          status.textContent = '✅ 导入完成: ' + r.summary.succeeded + ' 成功' + (r.summary.failed ? ', ' + r.summary.failed + ' 失败' : '');
          status.style.color = 'var(--work)';
        }
        await loadDataDates();
        // Issue [3]: Auto-refresh snapshot list after import completes
        window.loadImportSnapshots();
      } else {
        showToast('❌ 导入失败: ' + ((r && r.reason) || '未知'));
        if (status) { status.textContent = '❌ 失败: ' + ((r && r.reason) || '未知'); status.style.color = 'var(--danger)'; }
      }
    } catch(e) {
      showToast('❌ 导入失败: ' + e.message);
      if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; }
    }
  };
  input.click();
}

// Shared preview result display helper (used for both DIR and ZIP preview)
function _showPreviewResult(r, status) {
  var panel = document.getElementById('importDiagnosisPanel');
  if (r && r.ok && r.summary) {
    var s = r.summary;
    if (panel) { panel.style.display = 'block'; panel.innerHTML = _renderImportDiagnosis(s); }
    status.textContent = '✅ 扫描完成，请看上方「导入诊断」结果';
    status.style.color = 'var(--work)';
    status.style.display = 'block';
  } else {
    if (panel) panel.style.display = 'none';
    status.textContent = '⚠️ 预览失败: ' + ((r && r.reason) || '未知');
    status.style.color = 'var(--warn)';
    status.style.display = 'block';
  }
}

// [+诊断] 导入诊断面板渲染：粗层（要导入/已有/将新增/完整性）+ 细层按天明细（可展开）。
// 数据来自 preview-import-dir/zip 返回的 summary.days（按天统计，main.js _scanImportDir 计算）。
function _renderImportDiagnosis(s) {
  var d = s.days;
  var shotDays = d && Array.isArray(d.import.screenshots) ? d.import.screenshots : [];
  var summDays = d && Array.isArray(d.import.summaries) ? d.import.summaries : [];
  var diaryDays = d && Array.isArray(d.import.diaries) ? d.import.diaries : [];
  var exSumm = d && Array.isArray(d.existing.summaries) ? d.existing.summaries : [];
  var exDiary = d && Array.isArray(d.existing.diaries) ? d.existing.diaries : [];
  var exShot = d && Array.isArray(d.existing.screenshots) ? d.existing.screenshots : [];
  var newSumm = d && Array.isArray(d.new.summaries) ? d.new.summaries : [];
  var newDiary = d && Array.isArray(d.new.diaries) ? d.new.diaries : [];
  var shotTotal = (s.byType && s.byType.screenshots) || 0;
  var missing = d && Array.isArray(d.completeness.missingDiaryDays) ? d.completeness.missingDiaryDays : [];
  var esc = function (v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
  var _joinDays = function (arr, n) { return arr.slice(0, n).map(esc).join('、') + (arr.length > n ? ' 等共' + arr.length + ' 天' : ''); };

  var h = '<div style="border:1px solid var(--border);border-radius:8px;padding:10px 12px;background:var(--bg-soft)">';
  h += '<div style="font-weight:bold;margin-bottom:8px">📦 导入诊断</div>';
  // 粗层：要导入 / 已有 / 将新增 / 完整性
  h += '<div>要导入：截图 <b>' + shotDays.length + '</b> 天(<b>' + shotTotal + '</b>张) · 汇总 <b>' + summDays.length + '</b> 天 · 日记 <b>' + diaryDays.length + '</b> 天</div>';
  if (exShot.length || exSumm.length || exDiary.length) {
    h += '<div style="color:var(--warn);margin-top:4px">你已有：' + (exShot.length ? '截图 <b>' + exShot.length + '</b> 天' : '') + (exSumm.length ? (exShot.length ? ' · ' : '') + '汇总 <b>' + exSumm.length + '</b> 天' : '') + (exDiary.length ? ((exShot.length || exSumm.length) ? ' · ' : '') + '日记 <b>' + exDiary.length + '</b> 天' : '') + ' ⚠️ 将与这些天冲突</div>';
  }
  if (newSumm.length || newDiary.length) {
    h += '<div style="margin-top:4px">将新增：' + (newSumm.length ? '汇总 <b>' + newSumm.length + '</b> 天' : '') + (newDiary.length ? (newSumm.length ? ' · ' : '') + '日记 <b>' + newDiary.length + '</b> 天' : '') + '</div>';
  }
  if (missing.length) {
    h += '<div style="color:var(--danger);margin-top:4px">⚠️ 完整性提醒：有 <b>' + shotDays.length + '</b> 天截图但仅 <b>' + diaryDays.length + '</b> 天日记，' + missing.length + ' 天可能漏记（' + _joinDays(missing, 8) + '）</div>';
  }
  // 细层（展开/收起）
  h += '<button class="btn csp-btn-sm12 csp-btn-accent" data-click="toggleImportDiagnosisDetail" style="margin-top:8px">📋 展开/收起按天明细</button>';
  h += '<div id="importDiagDetail" style="display:none;margin-top:8px;line-height:1.8">';
  h += '<div><b>📷 截图天（' + shotDays.length + '）</b>：' + (shotDays.length ? _joinDays(shotDays, 30) : '—') + '</div>';
  h += '<div><b>📋 汇总天（' + summDays.length + '）</b>：' + (summDays.length ? _joinDays(summDays, 30) : '—') + '</div>';
  h += '<div><b>📖 日记天（' + diaryDays.length + '）</b>：' + (diaryDays.length ? _joinDays(diaryDays, 30) : '—') + '</div>';
  if (exSumm.length || exDiary.length) {
    h += '<div><b>🔀 冲突天（导入与本地都有）</b>：汇总 ' + (exSumm.length ? _joinDays(exSumm, 20) : '—') + ' · 日记 ' + (exDiary.length ? _joinDays(exDiary, 20) : '—') + '</div>';
  }
  if (missing.length) {
    h += '<div style="color:var(--danger)"><b>🕳 有截图没日记（可能漏记）</b>：' + _joinDays(missing, 20) + '</div>';
  }
  h += '</div>';
  h += '<div style="color:var(--desc);margin-top:8px;font-size:12px">冲突天数较多时，可用下方「导入策略」下拉选择处理方式：<b>跳过重复</b>=保留本地冲突天 · <b>覆盖</b>=用导入数据覆盖本地冲突天 · <b>合并</b>=两者合并。确认后用「📂 从 ZIP 恢复」或「📁 从备份目录恢复」按钮执行导入。</div>';
  h += '</div>';
  return h;
}

// [+诊断] 展开/收起导入诊断的按天明细
function toggleImportDiagnosisDetail() {
  var el = document.getElementById('importDiagDetail');
  if (el) el.style.display = (el.style.display === 'none') ? 'block' : 'none';
}

async function previewImport() {
  var strategyEl = document.getElementById('importStrategySelect');
  var dateStart = document.getElementById('importDateStart') ? document.getElementById('importDateStart').value : '';
  var dateEnd = document.getElementById('importDateEnd') ? document.getElementById('importDateEnd').value : '';
  var status = document.getElementById('dataMgmtStatus');
  // Ask user: ZIP file or backup directory?
  var useZip = confirm('预览 ZIP 备份文件还是备份目录？\n\n确定 = 选择 .zip 文件\n取消 = 扫描备份目录');
  if (useZip) {
    var input = _getFileInput('.zip');
    input.onchange = async function(e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var filePath = file.path || file.name;
      try {
        if (status) { status.textContent = '⏳ 扫描 ZIP 文件...'; status.style.display = 'block'; status.style.color = ''; }
        var r = await window.api.cmd('preview-import-zip', {
          filePath: filePath,
          strategy: (strategyEl && strategyEl.value) || 'skip',
          dateStart: dateStart || undefined,
          dateEnd: dateEnd || undefined
        });
        _showPreviewResult(r, status);
      } catch(e) {
        if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; status.style.display = 'block'; }
      }
    };
    input.click();
    return;
  }
  try {
    if (status) { status.textContent = '⏳ 扫描备份目录...'; status.style.display = 'block'; status.style.color = ''; }
    var r = await window.api.cmd('preview-import-dir', {
      strategy: (strategyEl && strategyEl.value) || 'skip',
      dateStart: dateStart || undefined,
      dateEnd: dateEnd || undefined
    });
    _showPreviewResult(r, status);
  } catch(e) {
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; status.style.display = 'block'; }
  }
}

async function importDateDataFromDir() {
  var filterScreenshots = !document.getElementById('importFilterScreenshots') || document.getElementById('importFilterScreenshots').checked;
  var filterSummaries = !document.getElementById('importFilterSummaries') || document.getElementById('importFilterSummaries').checked;
  var filterDiaries = !document.getElementById('importFilterDiaries') || document.getElementById('importFilterDiaries').checked;
  var dateStart = document.getElementById('importDateStart') ? document.getElementById('importDateStart').value : '';
  var dateEnd = document.getElementById('importDateEnd') ? document.getElementById('importDateEnd').value : '';
  var strategyEl = document.getElementById('importStrategySelect');
  var status = document.getElementById('dataMgmtStatus');
  try {
    if (status) { status.textContent = '⏳ 正在导入...'; status.style.display = 'block'; status.style.color = ''; }
    var r = await window.api.cmd('import-date-data-from-dir', {
      filterScreenshots: filterScreenshots,
      filterSummaries: filterSummaries,
      filterDiaries: filterDiaries,
      dateStart: dateStart || undefined,
      dateEnd: dateEnd || undefined,
      strategy: (strategyEl && strategyEl.value) || 'skip'
    });
    if (r && r.ok && r.summary) {
      var s = r.summary;
      showToast('✅ 导入完成: ' + s.succeeded + ' 成功' + (s.failed ? ', ' + s.failed + ' 失败' : ''));
      if (status) {
        status.textContent = '✅ 导入完成: ' + s.succeeded + ' 成功' + (s.failed ? ', ' + s.failed + ' 失败' : '');
        status.style.color = 'var(--work)';
      }
      await loadDataDates();
      // Issue [3]: Auto-refresh snapshot list after import completes
      window.loadImportSnapshots();
    } else {
      if (r && r.reason === 'canceled') {
        if (status) { status.textContent = ''; status.style.display = 'none'; }
        return;
      }
      showToast('❌ 导入失败: ' + ((r && r.reason) || '未知'));
      if (status) { status.textContent = '❌ 失败: ' + ((r && r.reason) || '未知'); status.style.color = 'var(--danger)'; }
    }
  } catch(e) {
    showToast('❌ 导入失败: ' + e.message);
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; }
  }
}

async function verifyDataIntegrity() {
  var status = document.getElementById('dataMgmtStatus');
  try {
    if (status) { status.textContent = '🔍 正在验证 PNG 与 data.json 对应关系...'; status.style.display = 'block'; status.style.color = ''; }
    var r = await window.api.cmd('verify-data-integrity');
    if (r && r.ok) {
      if (r.valid) {
        if (status) {
          status.textContent = '✅ 数据完整性正常 | ' + r.totalPngs + ' 张截图, ' + r.totalRecords + ' 条记录, ' + r.totalDates + ' 个日期';
          status.style.color = 'var(--work)';
        }
      } else {
        var info = [];
        if (r.totalPngs != null) info.push(r.totalPngs + ' 张截图');
        if (r.totalRecords != null) info.push(r.totalRecords + ' 条记录');
        if (r.totalDates != null) info.push(r.totalDates + ' 个日期');
        if (status) {
          status.textContent = '⚠️ 数据不一致: 截图缺记录 ' + r.missingFromDataJson + ' 处, 记录缺截图 ' + r.orphanedRecords + ' 处 | ' + info.join(', ');
          status.style.color = 'var(--warn)';
        }
        if (r.issues && r.issues.length && status) {
          var detailDiv = document.createElement('div');
          detailDiv.style.cssText = 'font-size:11px;margin-top:6px;line-height:1.6';
          r.issues.forEach(function(issue, idx) {
            if (idx > 0) detailDiv.appendChild(document.createElement('br'));
            detailDiv.appendChild(document.createTextNode(DOMPurify.sanitize(issue,{ALLOWED_TAGS:[]})));
          });
          status.appendChild(detailDiv);
        }
      }
    } else {
      if (status) { status.textContent = '⚠️ 验证失败: ' + ((r && r.reason) || '未知错误'); status.style.color = 'var(--warn)'; }
    }
    if (status) status.style.display = 'block';
  } catch(e) {
    if (status) { status.textContent = '❌ 验证失败: ' + e.message; status.style.color = 'var(--danger)'; status.style.display = 'block'; }
  }
}

async function repairDataIntegrity() {
  // repair-data-integrity scans all dates server-side; skip the date-requirement pre-check
  await _withDataMgmtStatus('repair-data-integrity', {}, null, '修复', function(r) {
    showToast('修复完成: ' + r.removedOrphans + '条删除, ' + r.insertedPlaceholders + '条占位');
    var status = document.getElementById('dataMgmtStatus');
    if (status) { status.textContent = '✅ 已修复: 删除 ' + (r.removedOrphans||0) + ' 条孤立, 插入 ' + (r.insertedPlaceholders||0) + ' 条占位'; status.style.color = 'var(--work)'; status.style.display = 'block'; }
  }, false);
}

async function searchDataContent() {
  var input = document.getElementById('dataSearchInput');
  var resultsEl = document.getElementById('dataSearchResults');
  var query = input && input.value.trim();
  if (!query) { showToast('⚠️ 请输入搜索关键词'); return; }
  if (!resultsEl) return;
  resultsEl.style.display = 'block';
  resultsEl.textContent='';resultsEl.appendChild(_el('span',{style:'color:var(--dim)',children:['⏳ 搜索中...']}));
  try {
    // Issue 15: Use single server-side search-data IPC instead of N+2 calls
    var r = await window.api.cmd('search-data', { query: query, limit: SEARCH_LIMIT });
    var sumHits = (r && r.summaries) || [];
    var diaryHits = (r && r.diaries) || [];
    var recHits = (r && r.records) || [];
    var totalHits = sumHits.length + diaryHits.length + recHits.length;
    if (!totalHits) {
      resultsEl.textContent='';resultsEl.appendChild(_el('span',{style:'color:var(--dim)',children:['🔍 未找到匹配 "'+query+'" 的内容']}));
      return;
    }
    // [Issue 5] Build clickable search results using DOM elements for navigation
    resultsEl.textContent = '';
    resultsEl.appendChild(_el('div',{style:'margin-bottom:6px;font-weight:600',children:['🔍 搜索结果: ' + totalHits + ' 条']}));
    // Helper: create a clickable result item
    // LINT: .innerHTML is banned outside of static-init blocks (XSS prevention).
    // All dynamic content must use DOM API (createElement/createTextNode) via _el() helper.
    function _makeResultItem(children, clickHandler) {
      var d = document.createElement('div');
      d.style.cssText = 'padding:5px 8px;margin:2px 0;border-radius:4px;background:var(--ov-a04);font-size:11px;cursor:pointer;transition:background .15s';
      (Array.isArray(children) ? children : [children]).forEach(function(c) {
        if (c instanceof Node) d.appendChild(c);
        else if (c != null) d.appendChild(document.createTextNode(String(c)));
      });
      d.addEventListener('mouseenter', function(){d.style.background='rgba(var(--accent-rgb),.15)';});
      d.addEventListener('mouseleave', function(){d.style.background='var(--ov-a04)';});
      if (clickHandler) d.addEventListener('click', clickHandler);
      return d;
    }
    if (sumHits.length) {
      resultsEl.appendChild(_el('div',{style:'margin-bottom:4px',children:[_el('strong',{children:['汇总匹配 (' + sumHits.length + '):']})]}));
      var maxShown = Math.min(sumHits.length, MAX_ROWS);
      for (var k = 0; k < maxShown; k++) {
        var s = sumHits[k];
        var blockKey = (s.block || s.timeRange || '').substring(0, TRUNC_BLOCK_KEY);
        var datePart = (s.block || s.timeRange || '').substring(0, TRUNC_DATE_PART);
        resultsEl.appendChild(_makeResultItem([
          _el('span',{style:'color:var(--accent)',children:[s.timeRange||'']}),
          ' ' + (s.project||'') + ' ' + (s.description||'').substring(0, TRUNC_SNIPPET_80)
        ], function() {
          switchTab('dynamic').then(function() {
            setTimeout(function() { _searchNavigateToHeatmapBlock(blockKey, datePart, s); }, IPC_DEBOUNCE_DEFAULT_MS);
          }).catch(function(e){console.warn('[search] nav dynamic', e);});
        }));
      }
      if (sumHits.length > MAX_ROWS) resultsEl.appendChild(_el('div',{style:'font-size:11px;color:var(--dim);padding:2px 8px',children:['...还有 ' + (sumHits.length - MAX_ROWS) + ' 条']}));
    }
    if (recHits.length) {
      resultsEl.appendChild(_el('div',{style:'margin:4px 0',children:[_el('strong',{children:['活动记录匹配 (' + recHits.length + '):']})]}));
      var maxR = Math.min(recHits.length, MAX_ROWS);
      for (var n = 0; n < maxR; n++) {
        (function(recRef) {
          var targetDate = recRef.date || '';
          resultsEl.appendChild(_makeResultItem([
            _el('span',{style:'color:var(--accent)',children:[recRef.date||'', ' ', recRef.time||'']}),
            ' ' + (recRef.activity||'').substring(0, TRUNC_SNIPPET_100)
          ], function() {
            switchTab('gallery').then(function(){
              // [ux] Deep-link to the exact matching screenshot instead of a dead-end day grid
              _navigateToScreenshotByRecord(recRef, targetDate);
            }).catch(function(e){console.warn('[search] switchTab gallery',e);});
          }));
        })(rec);
      }
    }
    if (diaryHits.length) {
      resultsEl.appendChild(_el('div',{style:'margin:4px 0',children:[_el('strong',{children:['日记匹配 (' + diaryHits.length + '):']})]}));
      var maxD = Math.min(diaryHits.length, MAX_ROWS);
      for (var m = 0; m < maxD; m++) {
        (function(diaryEntry) {
          var diaryDate = '';
          var diaryText = diaryEntry || '';
          if (typeof diaryEntry === 'string') {
            var dateMatch = diaryEntry.match(/(\d{4}-\d{2}-\d{2})/);
            if (dateMatch) diaryDate = dateMatch[1];
          }
          resultsEl.appendChild(_makeResultItem(['📖 ', diaryText.substring(0, TRUNC_SNIPPET_120)], function() {
            switchTab('diary').then(function(){
              if (diaryDate) {
                var dp = diaryDate.split('-');
                var y = parseInt(dp[0], 10), mo = parseInt(dp[1], 10), d = parseInt(dp[2], 10);
                if (!isNaN(y) && !isNaN(mo) && !isNaN(d) && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
                  calYear = y; calMonth = mo; calSelected = diaryDate;
                  renderCalendar();
                  loadDiary(diaryDate).catch(function(e){console.warn('[search] loadDiary',e);});
                }
              }
              showToast('📖 已切换到日记' + (diaryDate ? ' - ' + diaryDate : ''));
            }).catch(function(e){console.warn('[search] switchTab diary',e);});
          }));
        })(diaryHits[m]);
      }
    }
    // Issue 4: Add export buttons for search results
    var exportBar = document.createElement('div');
    exportBar.style.cssText = 'margin-top:8px;display:flex;gap:6px;justify-content:flex-end';
    var _searchExportData = { query: query, summaries: sumHits, records: recHits, diaries: diaryHits, total: totalHits };
    var jsonBtn = document.createElement('button');
    jsonBtn.className = 'btn';
    jsonBtn.style.cssText = 'font-size:11px;padding:2px 10px';
    jsonBtn.textContent = '📥 导出 JSON';
    jsonBtn.addEventListener('click', function() {
      var blob = new Blob([JSON.stringify(_searchExportData, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'search_' + query.replace(/[^a-zA-Z0-9一-鿿]/g, '_').substring(0, 30) + '.json';
      document.body.appendChild(a); a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast('✅ 搜索结果已导出为 JSON');
    });
    exportBar.appendChild(jsonBtn);
    var csvBtn = document.createElement('button');
    csvBtn.className = 'btn';
    csvBtn.style.cssText = 'font-size:11px;padding:2px 10px';
    csvBtn.textContent = '📥 导出 CSV';
    csvBtn.addEventListener('click', function() {
      function _csvEsc(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }
      var csvRows = [_csvEsc('类型'), _csvEsc('日期'), _csvEsc('内容')].join(',');
      sumHits.forEach(function(s) { csvRows += '\n' + [_csvEsc('汇总'), _csvEsc(s.timeRange||''), _csvEsc((s.project||'') + ' ' + (s.description||'').substring(0,TRUNC_SNIPPET_80))].join(','); });
      recHits.forEach(function(r) { csvRows += '\n' + [_csvEsc('记录'), _csvEsc((r.date||'') + ' ' + (r.time||'')), _csvEsc((r.activity||'').substring(0,TRUNC_SNIPPET_100))].join(','); });
      diaryHits.forEach(function(d) { csvRows += '\n' + [_csvEsc('日记'), _csvEsc(d), _csvEsc('')].join(','); });
      var bom = '﻿';
      var blob = new Blob([bom + csvRows], { type: 'text/csv;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'search_' + query.replace(/[^a-zA-Z0-9一-鿿]/g, '_').substring(0, 30) + '.csv';
      document.body.appendChild(a); a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast('✅ 搜索结果已导出为 CSV');
    });
    exportBar.appendChild(csvBtn);
    resultsEl.appendChild(exportBar);
  } catch(e) {
    resultsEl.textContent='';resultsEl.appendChild(_el('span',{style:'color:var(--danger)',children:['❌ 搜索失败: '+e.message]}));
  }
}

// [Issue 5] Navigate to a heatmap block by block key from search results
function _searchNavigateToHeatmapBlock(blockKey, datePart, summaryItem) {
  if (!blockKey) { showToast('⚠️ 无法定位: 缺少时间块标识'); return; }
  // Try to find and scroll to the matching heatmap block via _hmCellMap (Map<blockKey, HTMLElement>)
  // Heatmap cells use class 'hm-cell' (not '.hm-block') and carry no data-block attr; _hmCellMap is the authoritative lookup.
  var hmGrid = document.getElementById('heatmapGrid');
  if (hmGrid && _hmCellMap) {
    var cell = _hmCellMap.get(blockKey);
    if (cell && cell.isConnected) {
      cell.scrollIntoView({ behavior: 'smooth', block: 'center' });
      cell.style.outline = '2px solid var(--accent)';
      setTimeout(function() { cell.style.outline = ''; }, 3000);
      showToast('📍 已定位到时间块: ' + blockKey);
      return;
    }
  }
  // Fallback: target block is outside the current heatmap offset window.
  // Load the target block's window via loadSummariesData, then re-locate.
  function _locateAndScroll() {
    var hmGrid2 = document.getElementById('heatmapGrid');
    if (hmGrid2 && _hmCellMap) {
      var cell2 = _hmCellMap.get(blockKey);
      if (cell2 && cell2.isConnected) {
        cell2.scrollIntoView({ behavior: 'smooth', block: 'center' });
        cell2.style.outline = '2px solid var(--accent)';
        setTimeout(function() { cell2.style.outline = ''; }, 3000);
        showToast('📍 已定位到时间块: ' + blockKey);
        return true;
      }
    }
    return false;
  }
  var p = window.api.parseBlockKey(blockKey);
  if (p) {
    var bt = window.api.blockToMs(blockKey);
    if (!isNaN(bt)) {
      var winMs = HEATMAP_BLOCKS * BLOCK_DURATION_MS;
      var offset = Math.max(0, Math.floor((Date.now() - bt) / winMs));
      loadSummariesData(offset).then(function() {
        if (!_locateAndScroll()) {
          showToast('📊 已加载 ' + (datePart || p.date) + ' 的数据，未找到该时间块，请在动态页用「更早」进一步调整');
        }
      }).catch(function(e) {
        console.warn('[search] loadSummariesData for block', e);
        showToast('⚠️ 该日期数据未加载，请在动态页用「更早」加载后再试');
      });
      return;
    }
  }
  showToast('📊 该日期数据未加载，请在动态页用「更早」加载后再试');
}



// [Issue 6] Unified data browser: show screenshots, summaries, diary side by side
async function loadDataBrowser() {
  var dateInput = document.getElementById('dataBrowserDate');
  var container = document.getElementById('dataBrowserContainer');
  var status = document.getElementById('dataBrowserStatus');
  var screenshotsEl = document.getElementById('dataBrowserScreenshots');
  var summariesEl = document.getElementById('dataBrowserSummaries');
  var diaryEl = document.getElementById('dataBrowserDiary');
  if (!dateInput || !container) return;
  var selectedDate = dateInput.value;
  if (!selectedDate) { showToast('⚠️ 请先选择日期'); return; }
  if (status) status.textContent = '⏳ 加载中...';
  container.style.display = 'block';
  // Show the data browser row if hidden
  var row = document.getElementById('dataBrowserRow');
  if (row) row.style.display = 'flex';
  try {
    // Load screenshots
    if (screenshotsEl) {
      screenshotsEl.textContent='';screenshotsEl.appendChild(_el('span',{style:'color:var(--dim);font-size:10px',children:['⏳ 加载截图...']}));
    }
    // Load summaries — always query IPC for the exact date. The in-memory
    // allSummaries cache only holds the current heatmap offset window, so a
    // historical date could be missing from it and silently return []. The
    // per-dayKey IPC read is authoritative and cheap (single JSON file).
    var summaries = [];
    try {
      var sumR = await window.api.cmd('get-summaries', { dayKey: selectedDate });
      summaries = (sumR && sumR.summaries) || [];
    } catch(e) {
      console.warn('[dataBrowser] summary IPC failed', e);
    }
    // Load diary
    var diaryText = '';
    try {
      var diaryR = await window.api.cmd('get-diary', { dayKey: selectedDate });
      if (diaryR && diaryR.diary) {
        diaryText = typeof diaryR.diary === 'string' ? diaryR.diary : JSON.stringify(diaryR.diary, null, 2);
      }
    } catch(e) { console.warn('[dataBrowser] diary', e); }
    // Load screenshots
    var scrR = await _fetchAllIPCData('get-screenshots', { dayKey: selectedDate }, _scrExtractor);
    var screenshots = scrR.items;

    // Render screenshots
    if (screenshotsEl) {
      screenshotsEl.textContent = '';
      if (!screenshots.length) {
        screenshotsEl.appendChild(_el('span', {style:'color:var(--dim);font-size:10px', children:['📭 无截图']}));
      } else {
        screenshots.forEach(function(item) {
          var imgWrapper = document.createElement('div');
          imgWrapper.style.cssText = 'position:relative;cursor:pointer;border-radius:4px;overflow:hidden';
          var img = document.createElement('img');
          var src = _safeImageUrl(item); // file:/// URLs from E.toFileUrl; whitelist-checked against screenshot root
          img.src = src;
          img.style.cssText = 'width:100%;height:60px;object-fit:cover;border-radius:4px';
          img.loading = 'lazy';
          img.addEventListener('click', function() {
            // Open gallery for this date
            switchTab('gallery').then(function() {
              loadGallery(selectedDate);
            }).catch(function(e){console.warn('[dataBrowser] switchTab gallery',e);});
          });
          imgWrapper.appendChild(img);
          var timeLabel = document.createElement('div');
          timeLabel.style.cssText = 'font-size:8px;color:var(--dim);text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
          timeLabel.textContent = item.time || item.filename || '';
          imgWrapper.appendChild(timeLabel);
          screenshotsEl.appendChild(imgWrapper);
        });
      }
    }

    // Render summaries
    if (summariesEl) {
      summariesEl.textContent = '';
      if (!summaries.length) {
        summariesEl.appendChild(_el('span', {style:'color:var(--dim);font-size:10px', children:['📭 无汇总数据']}));
      } else {
        summaries.forEach(function(s) {
          var item = document.createElement('div');
          item.style.cssText = 'padding:4px 6px;margin:2px 0;border-radius:4px;background:var(--ov-a04);font-size:10px;line-height:1.4;cursor:pointer';
          item.addEventListener('click', function() {
            var blockKey = s.block || '';
            var datePart = blockKey.substring(0, TRUNC_DATE_PART);
            switchTab('dynamic').then(function() {
              setTimeout(function() { _searchNavigateToHeatmapBlock(blockKey, datePart, s); }, IPC_DEBOUNCE_DEFAULT_MS);
            }).catch(function(e){console.warn('[dataBrowser] nav dynamic',e);});
          });
          var timeSpan = document.createElement('span');
          timeSpan.style.cssText = 'color:var(--accent);font-weight:600';
          timeSpan.textContent = s.timeRange || s.block || '';
          item.appendChild(timeSpan);
          var descDiv = document.createElement('div');
          descDiv.style.cssText = 'color:var(--text-body)';
          descDiv.textContent = (s.description || '').substring(0, TRUNC_SNIPPET_100);
          item.appendChild(descDiv);
          summariesEl.appendChild(item);
        });
      }
    }

    // Render diary
    if (diaryEl) {
      diaryEl.textContent = diaryText || '📭 该日期暂无日记';
    }

    if (status) status.textContent = '✅ 已加载 ' + selectedDate + ' 的数据';
  } catch(e) {
    console.warn('[dataBrowser]', e);
    if (status) status.textContent = '❌ 加载失败: ' + e.message;
    showToast('❌ 数据浏览器加载失败');
  }
}

// ═══════════════════════ BACKUP HANDLERS (Settings Tab) ═══════════════════════
/* selectBackupDir — open native dialog to pick backup folder */
window.selectBackupDir = async function(e) {
  var status = document.getElementById('backupStatus');
  try {
    if (status) { status.textContent = '⏳ 选择备份目录...'; status.style.display = 'block'; status.style.color = ''; }
    var r = await window.api.cmd('select-backup-dir');
    if (r && r.ok) {
      var display = document.getElementById('backupDirDisplay');
      if (display) display.textContent = r.path || '已设置';
      if (status) { status.textContent = '✅ 备份目录已设置'; status.style.color = 'var(--work)'; }
    } else if (r && r.reason === 'canceled') {
      if (status) { status.textContent = ''; status.style.display = 'none'; }
    } else {
      if (status) { status.textContent = '❌ ' + ((r && r.reason) || '未知错误'); status.style.color = 'var(--danger)'; }
    }
  } catch(e) {
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; }
  }
};

/* backupNow — full (incremental=false), incremental, or standalone single-ZIP backup.
   'standalone' (from data-click="backupNow:standalone") produces a portable
   single-file ZIP for cross-device transfer via backup-data { standaloneZip: true }. */
window.backupNow = async function(isIncremental, e) {
  var standalone = isIncremental === 'standalone';
  var incremental = standalone ? false : (isIncremental === true || isIncremental === 'true');
  var status = document.getElementById('backupStatus');
  try {
    if (status) { status.textContent = standalone ? '⏳ 正在导出单文件 ZIP 备份...' : '⏳ 备份中...'; status.style.display = 'block'; status.style.color = ''; }
    showToast(standalone ? '⏳ 正在生成备份 zip...' : '⏳ 备份中...');
    var r = await window.api.cmd('backup-data', standalone ? { standaloneZip: true } : { incremental: incremental });
    if (r && r.ok) {
      if (r.skipped) {
        if (status) { status.textContent = '⏭ 已跳过（1 秒内重复触发或备份进行中）'; status.style.display = 'block'; status.style.color = ''; }
        return;
      }
      // R11：加密失败（保留明文 session dir）时状态行必须用警告样式而非成功样式——
      // 否则与 onBackupNotification 的「⚠️ 备份加密失败」警告并存且矛盾（依赖状态行判断的用户误以为已加密）。
      if (r.localEncryptionFailed) {
        if (status) { status.textContent = '⚠️ ' + (standalone ? '单文件 ZIP 备份完成但加密失败（明文存储）' : '备份完成但加密失败（明文存储）') + ' · ' + _formatBytes(r.totalSize || 0) + ' · ' + (r.totalFiles || 0) + ' 个文件'; status.style.color = 'var(--warn)'; status.style.display = 'block'; setTimeout(function(){status.style.display='none';}, 8000); }
        return;
      }
      var backupMsg = '✅ ' + (standalone ? '单文件 ZIP 备份完成' : '备份完成') + ' · ' + _formatBytes(r.totalSize || 0) + ' · ' + (r.totalFiles || 0) + ' 个文件';
      if (standalone) {
        if (r.standaloneZipPath) { backupMsg += ' · 📦 ' + r.standaloneZipPath; }
        else { backupMsg += ' · ⚠️ ZIP 生成失败，已保留会话目录'; }
      }
      if (r.cloudUpload) {
        if (r.cloudUpload.ok) { backupMsg += ' · ☁️ 云上传成功'; }
        else { backupMsg += ' · ⚠️ 云上传失败: ' + (r.cloudUpload.reason || '未知错误'); showToast('⚠️ 云备份上传失败: ' + (r.cloudUpload.reason || '未知错误')); }
      }
      if (status) { status.textContent = backupMsg; status.style.color = 'var(--work)'; }
      showToast(backupMsg);
      await loadBackupInfo();
      await loadRestorePoints();
    } else {
      if (status) { status.textContent = '❌ ' + (standalone ? '单文件 ZIP 备份失败: ' : '备份失败: ') + ((r && r.reason) || '未知'); status.style.color = 'var(--danger)'; }
      showToast('❌ 备份失败: ' + ((r && r.reason) || '未知'));
    }
  } catch(e) {
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; }
    showToast('❌ 备份失败: ' + e.message);
  }
};

/* setBackupSchedule — set daily/weekly/none backup plan */
window.setBackupSchedule = async function(value, e) {
  try {
    // Show time input when daily or weekly is selected
    var timeInput = document.getElementById('backupScheduleTime');
    if (timeInput) timeInput.style.display = (value === 'daily' || value === 'weekly') ? 'inline-block' : 'none';
    var timeVal = timeInput ? timeInput.value : '02:00';
    await window.api.cmd('set-backup-schedule', { schedule: value, backupTime: timeVal });
    var status = document.getElementById('backupStatus');
    if (status) { status.textContent = '✅ 备份计划已设置'; status.style.color = 'var(--work)'; status.style.display = 'block'; setTimeout(function(){status.style.display='none';}, 2000); }
  } catch(e) {
    console.warn('[setBackupSchedule]', e);
  }
};
/* setBackupTime — save backup schedule time */
window.setBackupTime = async function(value, e) {
  try {
    await window.api.cmd('set-backup-schedule', { schedule: document.getElementById('backupScheduleSelect').value, backupTime: value });
    var _bs1 = document.getElementById('backupStatus');
    if (_bs1) { _bs1.textContent = '✅ 备份时间已保存'; _bs1.style.color = 'var(--work)'; _bs1.style.display = 'block'; setTimeout(function(){_bs1.style.display='none';}, 2000); }
  } catch(e) {
    console.warn('[setBackupTime]', e);
    showToast('❌ 保存失败: ' + ((e && e.message) || e));
  }
};

/* setBackupRetention — days to keep backup files */
window.setBackupRetention = async function(value, e) {
  try {
    var days = parseInt(value, 10) || 0;
    await window.api.cmd('set-backup-retention', { days: days });
    var _bs2 = document.getElementById('backupStatus');
    if (_bs2) { _bs2.textContent = '✅ 保留天数已保存'; _bs2.style.color = 'var(--work)'; _bs2.style.display = 'block'; setTimeout(function(){_bs2.style.display='none';}, 2000); }
  } catch(e) {
    console.warn('[setBackupRetention]', e);
    showToast('❌ 保存失败: ' + ((e && e.message) || e));
  }
};

/* setBackupEncrypt — toggle AES-256 encryption on backups */
window.setBackupEncrypt = async function(checked, e) {
  var _cb = document.getElementById('backupEncryptCheck');
  // R11：change 事件触发时 DOM 已翻转为新值，_cb.checked 捕获的正是新值（回滚写回相同值 = 空操作）。
  // checked 参数即 change 后的新值，调用前状态为其取反。
  var _prevChecked = !checked;
  try {
    var _r = await window.api.cmd('set-backup-encrypt', { encrypt: !!checked });
    // 主进程返回 {ok:false, warning}（如 settings_save_failed：加密未持久化，勿重启否则回退明文）→ 如实上报
    if (_r && _r.ok === false) {
      // R10：main 已回滚内存态（可能保持原样或回退明文），UI 必须回滚 checkbox 到调用前状态，
      // 否则显示「已开启」而实际未持久化/已回退——误导用户。
      if (_cb) _cb.checked = _prevChecked;
      showToast('❌ ' + (_r.warning || (_r.reason || '备份加密设置失败')));
      return;
    }
    var _bs3 = document.getElementById('backupStatus');
    if (_bs3) { _bs3.textContent = '✅ 备份加密已更新'; _bs3.style.color = 'var(--work)'; _bs3.style.display = 'block'; setTimeout(function(){_bs3.style.display='none';}, 2000); }
  } catch(e) {
    console.warn('[setBackupEncrypt]', e);
    if (_cb) _cb.checked = _prevChecked;
    showToast('❌ 保存失败: ' + ((e && e.message) || e));
  }
};

/* applyBackupPollInterval — set backup scheduler check interval (minutes) */
window.applyBackupPollInterval = async function(value, e) {
  try {
    var minutes = parseInt(value, 10) || 60;
    await window.api.cmd('set-backup-poll-interval', { minutes: minutes });
    var _bs4 = document.getElementById('backupStatus');
    if (_bs4) { _bs4.textContent = '✅ 轮询间隔已保存'; _bs4.style.color = 'var(--work)'; _bs4.style.display = 'block'; setTimeout(function(){_bs4.style.display='none';}, 2000); }
  } catch(e) {
    console.warn('[applyBackupPollInterval]', e);
    showToast('❌ 保存失败: ' + ((e && e.message) || e));
  }
};

/* _relativeTime — convert timestamp ms to human-readable relative time string (e.g. '2 小时前') */
function _relativeTime(ts) {
  var diff = Date.now() - new Date(ts).getTime();
  if (diff < 0) return '刚刚';
  var minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' 小时前';
  var days = Math.floor(hours / 24);
  if (days < 30) return days + ' 天前';
  var months = Math.floor(days / 30);
  if (months < 12) return months + ' 个月前';
  return Math.floor(months / 12) + ' 年前';
}

/* loadBackupInfo — refresh backup dir, schedule, retention, encrypt, records into DOM */
async function loadBackupInfo() {
  try {
    var r = await window.api.cmd('get-backup-config');
    if (!r) return;
    var dirDisplay = document.getElementById('backupDirDisplay');
    if (dirDisplay) dirDisplay.textContent = r.backupDir || '未设置';
    var schedule = document.getElementById('backupScheduleSelect');
    if (schedule && r.schedule) schedule.value = r.schedule;
    var timeInput = document.getElementById('backupScheduleTime');
    if (timeInput) {
      timeInput.value = r.backupTime || '02:00';
      timeInput.style.display = (r.schedule === 'daily' || r.schedule === 'weekly') ? 'inline-block' : 'none';
    }
    var retention = document.getElementById('backupRetentionDays');
    if (retention && r.retentionDays != null) retention.value = r.retentionDays;
    var encrypt = document.getElementById('backupEncryptCheck');
    if (encrypt && r.encrypt != null) encrypt.checked = !!r.encrypt;
    var poll = document.getElementById('backupPollIntervalInput');
    // Display next scheduled backup time
    var nextBackupEl = document.getElementById('nextBackupTime');
    if (nextBackupEl && r.nextBackupMs != null) {
      var nextDate = new Date(Date.now() + r.nextBackupMs);
      nextBackupEl.textContent = '⏰ 下次备份: ' + nextDate.toLocaleString('zh-CN', {hour12:false});
    } else if (nextBackupEl) {
      nextBackupEl.textContent = '';
    }
    if (poll && r.pollInterval != null) poll.value = r.pollInterval;
    var excludeInput = document.getElementById('backupExcludePatterns');
    if (excludeInput && r.backupExcludePatterns != null) excludeInput.value = r.backupExcludePatterns;
    // Render backup history with mini bar chart (issue 4)
    var histDisplay = document.getElementById('backupInfoDisplay');
    if (histDisplay && r.backupHistory && r.backupHistory.length) {
      histDisplay.textContent = '';
      var maxSize = 0;
      r.backupHistory.forEach(function(h){if(h.size>maxSize)maxSize=h.size;});
      var chartContainer = document.createElement('div');
      chartContainer.style.cssText = 'display:flex;gap:3px;align-items:flex-end;height:36px;margin-bottom:6px;padding:0 2px';
      r.backupHistory.slice(0, 14).forEach(function(h){
        var pct = maxSize>0?Math.round(h.size/maxSize*100):0;
        var bar = document.createElement('div');
        bar.style.cssText = 'flex:1;background:var(--accent);border-radius:2px 2px 0 0;height:'+Math.max(3,pct)+'%;min-height:3px;opacity:0.7';
        bar.title = new Date(h.time).toLocaleDateString('zh-CN')+' · '+_formatBytes(h.size)+' · '+h.type;
        chartContainer.appendChild(bar);
      });
      histDisplay.appendChild(chartContainer);
      var list = document.createElement('div');
      list.style.cssText = 'font-size:11px;line-height:1.7;color:var(--dim)';
      r.backupHistory.slice(0, 5).forEach(function(h){
        var entry = document.createElement('div');
        entry.style.cssText = 'padding:2px 0;display:flex;align-items:center;gap:4px';
        var ts = new Date(h.time).toLocaleString('zh-CN',{hour12:false});
        var sz = _formatBytes(h.size);
        // Issue [2]: Freshness color-coded indicator
        var ageMs = Date.now() - new Date(h.time).getTime();
        var ageHours = ageMs / 3600000;
        var freshnessColor;
        if (ageHours < 24) freshnessColor = 'var(--work)';       // green  — <24h
        else if (ageHours < 48) freshnessColor = 'var(--warn)';    // yellow — 24-48h
        else freshnessColor = 'var(--danger)';                      // red    — >48h
        var dot = document.createElement('span');
        dot.style.cssText = 'display:inline-block;width:7px;height:7px;border-radius:50%;background:' + freshnessColor + ';flex-shrink:0';
        entry.appendChild(dot);
        var label = document.createElement('span');
        label.textContent = ts+' · '+(h.type||'full')+' · '+sz+(h.result==='success'?' ✅':' ❌');
        entry.appendChild(label);
        // Add relative time badge
        var relSpan = document.createElement('span');
        relSpan.style.cssText = 'font-size:10px;color:' + freshnessColor + ';margin-left:auto;flex-shrink:0';
        relSpan.textContent = _relativeTime(h.time);
        entry.appendChild(relSpan);
        list.appendChild(entry);
      });
      histDisplay.appendChild(list);
    } else if (histDisplay) {
      histDisplay.textContent='';histDisplay.appendChild(_el('span',{style:'color:var(--dim)',children:['无备份记录']}));
    }
    // Also update export history (always execute, regardless of backup history; issue 8)
    var expDisplay = document.getElementById('exportInfoDisplay');
    if (expDisplay) {
      try {
        // get-export-history merged into get-backup-config response (redundant-ipc)
        var expR = r;
        if (expR && expR.history && expR.history.length) {
          expDisplay.textContent = '';
          expR.history.slice(0, 5).forEach(function(h){
            var entry = document.createElement('div');
            entry.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:2px 0';
            var label = document.createElement('span');
            label.textContent = new Date(h.time).toLocaleString('zh-CN',{hour12:false})+' · '+(h.format||h.type||'')+' · '+(h.size?_formatBytes(h.size):'')+' · '+ (h.dates?h.dates.join(', '):'');
            entry.appendChild(label);
            if (h.path) {
              var openBtn = document.createElement('button');
              openBtn.className = 'btn';
              openBtn.style.cssText = 'font-size:10px;padding:1px 6px;margin-left:4px;cursor:pointer';
              openBtn.textContent = '📂';
              openBtn.title = '打开导出文件夹';
              openBtn.addEventListener('click', function(ev) { ev.stopPropagation(); window.api.cmd('open-file', { path: h.path }).catch(function(){}); });
              entry.appendChild(openBtn);
            }
            expDisplay.appendChild(entry);
          });
        }
      } catch(e){}
    }
    loadCloudBackupSettings(r.cloud);
  } catch(e) {
    console.warn('[loadBackupInfo]', e);
  }
}

/* loadCleanupSettings — restore cleanup policy UI from saved config */
async function loadCleanupSettings(config) {
  try {
    var r = config ? { config: config } : await window.api.cmd('config', { full: true });
    if (!r || !r.config) return;
    var c = r.config;
    if (c.cleanupRetentionDays != null) { var crd = document.getElementById('cleanupRetentionDays'); if (crd) crd.value = c.cleanupRetentionDays; }
    if (c.cleanupStrategy) { var cs = document.getElementById('cleanupStrategy'); if (cs) cs.value = c.cleanupStrategy; }
    if (c.cleanupSchedule) { var csch = document.getElementById('cleanupSchedule'); if (csch) { csch.value = c.cleanupSchedule; toggleCleanupTimeInput(c.cleanupSchedule); } }
    else { var _cschDef = document.getElementById('cleanupSchedule'); if (_cschDef) toggleCleanupTimeInput(_cschDef.value); }
    if (c.cleanupTime) { var cti = document.getElementById('cleanupTimeInput'); if (cti) cti.value = c.cleanupTime; }
    if (c.cleanupPollMs != null) { var cpi = document.getElementById('cleanupPollIntervalInput'); if (cpi) cpi.value = Math.round(c.cleanupPollMs / 60000); }
  } catch(e) { console.warn('[loadCleanupSettings]', e); }
}

/* setCloudBackupEndpoint — save cloud backup endpoint URL + enabled flag */
window.setCloudBackupEndpoint = async function(e) {
  var enabled = document.getElementById('cloudBackupEnabled').checked;
  var endpoint = document.getElementById('cloudBackupEndpoint').value.trim();
  var status = document.getElementById('cloudBackupStatus');
  try {
    var r = await window.api.cmd('set-cloud-backup-endpoint', { endpoint: endpoint, enabled: enabled });
    if (status) {
      status.textContent = r && r.ok ? '✅ 云备份设置已保存' : '❌ ' + ((r && r.reason) || '保存失败');
      status.style.color = r && r.ok ? 'var(--work)' : 'var(--danger)';
      status.style.display = 'block';
      setTimeout(function() { status.style.display = 'none'; }, 3000);
    }
  } catch(e) {
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; status.style.display = 'block'; }
  }
};

/* restoreEncryptedBackup — pick .enc.zip file and restore AES-256 encrypted backup via IPC */
window.restoreEncryptedBackup = async function(e) {
  var status = document.getElementById('backupStatus');
  var input = _getFileInput('.zip,.enc.zip,.enc');
  input.onchange = async function(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    if (status) { status.textContent = '⏳ 正在恢复加密备份...'; status.style.color = ''; status.style.display = 'block'; }
    try {
      var r = await window.api.cmd('restore-encrypted-backup', { filePath: file.path || file.name });
      if (r && r.ok) {
        var _keyNote2 = (r.summary && r.summary.apiKeyNotIncluded) ? ' ⚠️ API Key 未包含在备份中 — 恢复后请重新输入' : '';
        // R15：锁定明文源被拒时给出可操作引导（否则用户只见『N 失败』的交互死路）
        var _lockNote2 = (r.summary && r.summary.lockedRejected) ? ' ⚠️ ' + r.summary.lockedRejected + ' 个日志详情文件因目录加密锁定未解锁而跳过——请先在隐私设置解锁后重试' : '';
        if (status) { status.textContent = '✅ 加密备份恢复成功！' + _keyNote2 + _lockNote2; status.style.color = 'var(--work)'; }
        showToast('✅ 加密备份恢复成功' + _keyNote2 + _lockNote2);
        loadBackupInfo();
        loadRestorePoints();
        // Issue [3]: Auto-refresh snapshot list after restore
        try { window.loadImportSnapshots(); } catch(ex) { console.warn('[snapshot] auto-refresh after restore:', ex); }
      } else {
        if (status) { status.textContent = '⚠️ ' + ((r && r.reason) || '恢复失败'); status.style.color = 'var(--warn)'; }
      }
    } catch(err) {
      if (status) { status.textContent = '❌ 恢复失败: ' + (err.message || err); status.style.color = 'var(--danger)'; }
    }
  };
  input.click();
};

/* exportRecoveryKey — export the AES-256 backup encryption recovery key via main's save dialog */
window.exportRecoveryKey = async function() {
  var status = document.getElementById('backupStatus');
  if (status) { status.textContent = '⏳ 正在导出恢复密钥...'; status.style.color = ''; status.style.display = 'block'; }
  try {
    var r = await window.api.cmd('export-encryption-recovery-key');
    if (r && r.ok) {
      if (status) { status.textContent = '✅ 恢复密钥已导出: ' + (r.path || ''); status.style.color = 'var(--work)'; status.style.display = 'block'; }
      showToast('✅ 恢复密钥已导出' + (r.path ? ' → ' + r.path : ''));
    } else {
      if (status) { status.textContent = '⚠️ ' + ((r && r.reason) || '导出失败'); status.style.color = 'var(--warn)'; status.style.display = 'block'; }
    }
  } catch(e) {
    if (status) { status.textContent = '❌ 导出失败: ' + (e.message || e); status.style.color = 'var(--danger)'; status.style.display = 'block'; }
  }
};

/* importRecoveryKey — pick a recovery-key JSON/TXT file and import it into safeStorage */
window.importRecoveryKey = async function() {
  var status = document.getElementById('backupStatus');
  var input = _getFileInput('.json,.txt');
  input.multiple = false;
  input.onchange = async function(ev) {
    var file = ev.target.files && ev.target.files[0];
    if (!file) return;
    if (!confirm('确认导入恢复密钥？导入后将替换当前备份加密密钥。')) return;
    if (status) { status.textContent = '⏳ 正在导入恢复密钥...'; status.style.color = ''; status.style.display = 'block'; }
    try {
      var r = await window.api.cmd('import-encryption-recovery-key', { filePath: file.path || file.name });
      if (r && r.ok) {
        if (status) { status.textContent = '✅ ' + (r.message || '恢复密钥导入成功'); status.style.color = 'var(--work)'; status.style.display = 'block'; }
        showToast('✅ 恢复密钥导入成功');
        loadBackupInfo();
      } else {
        if (status) { status.textContent = '❌ ' + ((r && r.reason) || '导入失败'); status.style.color = 'var(--danger)'; status.style.display = 'block'; }
      }
    } catch(err) {
      if (status) { status.textContent = '❌ 导入失败: ' + (err.message || err); status.style.color = 'var(--danger)'; status.style.display = 'block'; }
    }
  };
  input.click();
};

/* restoreBackupFiles — file-level restore: pick specific backup filenames + a date (restoreDateStart) and restore via IPC */
window.restoreBackupFiles = async function() {
  var status = document.getElementById('dataMgmtStatus') || document.getElementById('backupStatus');
  var dayKey = (((document.getElementById('restoreDateStart') || {}).value) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
    if (status) { status.textContent = '⚠️ 请先在上方「日期」选择器选择一个具体日期'; status.style.color = 'var(--warn)'; status.style.display = 'block'; }
    return;
  }
  var input = _getFileInput('');
  input.multiple = true;
  input.onchange = async function(ev) {
    var fl = ev.target.files || [];
    var files = [];
    for (var i = 0; i < fl.length; i++) files.push(fl[i].name);
    if (!files.length) return;
    if (!confirm('确认从备份中恢复 ' + files.length + ' 个文件（日期 ' + dayKey + '）？')) return;
    if (status) { status.textContent = '⏳ 正在文件级恢复 ' + files.length + ' 个文件...'; status.style.color = ''; status.style.display = 'block'; }
    try {
      var r = await window.api.cmd('restore-backup-files', { files: files, dayKey: dayKey });
      if (r && r.ok) {
        var msg = '✅ 文件级恢复完成' + (r.summary ? ' (' + r.summary.succeeded + ' 文件)' : '') + (r.warning ? ' — ' + r.warning : '') + ((r.summary && r.summary.sessions && r.summary.sessions.some(function(s){ return s.apiKeyNotIncluded; })) ? ' ⚠️ API Key 未包含在备份中 — 恢复后请重新输入' : '');
        if (status) { status.textContent = msg; status.style.color = 'var(--work)'; status.style.display = 'block'; }
        showToast(msg);
        loadRestorePoints();
      } else {
        if (status) { status.textContent = '❌ ' + ((r && r.reason) || '恢复失败'); status.style.color = 'var(--danger)'; status.style.display = 'block'; }
      }
    } catch(err) {
      if (status) { status.textContent = '❌ 恢复失败: ' + (err.message || err); status.style.color = 'var(--danger)'; status.style.display = 'block'; }
    }
  };
  input.click();
};

/* checkBackupSizeSettings — get backup file size from IPC and display in backupStatus */
window.checkBackupSizeSettings = async function(e) {
  var status = document.getElementById('backupStatus');
  if (!status) return;
  status.textContent = '🔍 正在扫描备份文件信息...';
  status.style.color = 'var(--dim)';
  try {
    var r = await window.api.cmd('get-backup-size');
    if (r && r.size != null) {
      var bytes = Number(r.size);
      var sz = _formatBytes(bytes);
      var detail = r.path ? '（' + r.path + '）' : '';
      status.textContent = '📊 备份文件大小: ' + sz + ' ' + detail;
      status.style.color = 'var(--work)';
    } else {
      status.textContent = '⚠️ 未检测到备份文件，请先备份';
      status.style.color = 'var(--warn)';
    }
  } catch(e) {
    status.textContent = '⚠️ 无法获取备份信息: ' + (e.message || e);
    status.style.color = 'var(--warn)';
  }
};

/* checkBackupIntegritySettings — verify backup integrity from IPC and display in backupStatus */
window.checkBackupIntegritySettings = async function(e) {
  var status = document.getElementById('backupStatus');
  if (!status) return;
  status.textContent = '🔍 正在验证备份文件完整性...';
  status.style.color = 'var(--dim)';
  try {
    var r = await window.api.cmd('verify-backup-integrity');
    if (r && r.valid) {
      var info = [];
      if (r.fileCount) info.push(r.fileCount + ' 个文件');
      if (r.dateCount) info.push(r.dateCount + ' 个日期');
      var detail = info.length ? '（' + info.join('，') + '）' : '';
      status.textContent = '✅ 备份文件完整性验证通过 ' + detail;
      status.style.color = 'var(--work)';
    } else if (r && r.reason) {
      status.textContent = '⚠️ ' + r.reason;
      status.style.color = 'var(--warn)';
    } else {
      status.textContent = '⚠️ 备份文件不完整或已损坏，建议重新备份';
      status.style.color = 'var(--warn)';
    }
  } catch(e) {
    status.textContent = '⚠️ 无法验证备份完整性: ' + (e.message || e);
    status.style.color = 'var(--warn)';
  }
};

/* estimateBackupSize — estimate total size of screenshots/summaries/diaries and display result */
window.estimateBackupSize = async function(e) {
  var status = document.getElementById('backupStatus');
  if (!status) return;
  status.textContent = '🔍 正在估算备份大小...';
  status.style.color = 'var(--dim)';
  try {
    var r = await window.api.cmd('estimate-backup-size');
    if (r && r.estimatedSize != null) {
      var bytes = Number(r.estimatedSize);
      var sz = _formatBytes(bytes);
      var detail = r.fileCount ? '（约 ' + r.fileCount + ' 个文件）' : '';
      status.textContent = '📐 估算备份大小: ' + sz + ' ' + detail;
      status.style.color = 'var(--work)';
    } else {
      status.textContent = '⚠️ 无法估算备份大小';
      status.style.color = 'var(--warn)';
    }
  } catch(e) {
    status.textContent = '⚠️ 估算失败: ' + (e.message || e);
    status.style.color = 'var(--warn)';
  }
};

/* setBackupExcludePatterns — persist exclude glob patterns (called via data-change) */
window.setBackupExcludePatterns = async function(value, e) {
  try {
    var patterns = (value || '').trim();
    await window.api.cmd('set-backup-exclude-patterns', { patterns: patterns });
  } catch(e) {
    console.warn('[setBackupExcludePatterns]', e);
  }
};

/* saveBackupExcludePatterns — read input and save exclude patterns (called via data-click save button) */
window.saveBackupExcludePatterns = async function(e) {
  var input = document.getElementById('backupExcludePatterns');
  var status = document.getElementById('backupStatus');
  if (!input) return;
  var patterns = input.value.trim();
  try {
    var r = await window.api.cmd('set-backup-exclude-patterns', { patterns: patterns });
    if (r && r.ok) {
      if (status) { status.textContent = '✅ 排除模式已保存'; status.style.color = 'var(--work)'; status.style.display = 'block'; setTimeout(function(){status.style.display='none';}, 2000); }
    } else {
      if (status) { status.textContent = '⚠️ 保存失败'; status.style.color = 'var(--warn)'; status.style.display = 'block'; }
    }
  } catch(e) {
    if (status) { status.textContent = '❌ ' + (e.message || e); status.style.color = 'var(--danger)'; status.style.display = 'block'; }
    console.warn('[saveBackupExcludePatterns]', e);
  }
};

/* loadImportSnapshots — list pre-restore snapshots from tmpdir into snapshotRestoreList */
window.loadImportSnapshots = async function(e) {
  var list = document.getElementById('snapshotRestoreList');
  if (!list) return;
  list.textContent = '加载中...';
  try {
    var r = await window.api.cmd('list-import-snapshots');
    // Issue [3]: Update count badge
    var badge = document.getElementById('snapshotCountBadge');
    if (!badge) {
      var refreshBtn = document.querySelector('[data-click="loadImportSnapshots"]');
      if (refreshBtn && refreshBtn.parentNode) {
        badge = document.createElement('span');
        badge.id = 'snapshotCountBadge';
        badge.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 5px;border-radius:8px;font-size:10px;font-weight:bold;color:var(--white);margin-left:6px;vertical-align:middle';
        refreshBtn.parentNode.insertBefore(badge, refreshBtn);
      }
    }
    var count = (r && r.ok && r.snapshots) ? r.snapshots.length : 0;
    if (badge) {
      if (count > 0) {
        badge.textContent = '' + count;
        badge.style.background = 'var(--accent)';
        badge.style.display = 'inline-flex';
      } else {
        badge.style.display = 'none';
      }
    }
    if (!r || !r.ok || !r.snapshots || !r.snapshots.length) {
      list.textContent = '暂无快照。执行导入操作时会自动创建数据快照。';
      return;
    }
    list.textContent = '';
    r.snapshots.forEach(function(snap) {
      var item = document.createElement('div');
      item.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border-radius:6px;background:var(--ov-a04);margin-bottom:4px;gap:6px;flex-wrap:wrap';
      var label = document.createElement('span');
      label.style.cssText = 'font-size:12px;flex:1;min-width:140px';
      label.textContent='';label.appendChild(_el('span',{style:'color:var(--dim)',children:['📸']}));label.appendChild(document.createTextNode(' '));label.appendChild(_el('strong',{children:[snap.dateLabel]}));label.appendChild(document.createTextNode(' · ' + snap.fileCount + ' 文件 · '));label.appendChild(_el('span',{style:'font-size:11px;color:var(--dim)',children:[snap.name.substring(0, 50)]}));
      var btn = document.createElement('button');
      btn.className = 'btn';
      btn.style.cssText = 'font-size:11px;padding:3px 10px;border-color:var(--danger);color:var(--danger)';
      btn.textContent = '回滚到此快照';
      btn.addEventListener('click', function() {
        restoreFromSnapshot(snap.path, snap.dateLabel);
      });
      item.appendChild(label);
      item.appendChild(btn);
      list.appendChild(item);
    });
  } catch(e) {
    list.textContent = '加载失败: ' + DOMPurify.sanitize(e.message || e,{ALLOWED_TAGS:[]});
  }
};

/* restoreFromSnapshot — confirm, call IPC restore-from-snapshot, then show toast with rollback path */
async function restoreFromSnapshot(snapshotPath, label) {
  if (!confirm('确认回滚到快照 "' + (label || '') + '"？\n\n当前数据将临时备份到临时目录作为恢复失败时的回滚保护（恢复成功后自动清理），之后用快照数据覆盖。')) return;
  var list = document.getElementById('snapshotRestoreList');
  if (list) list.textContent = '⏳ 正在恢复...';
  try {
    var r = await window.api.cmd('restore-from-snapshot', { snapshotPath: snapshotPath });
    if (r && r.ok) {
      var rollbackMsg = '✅ 已从快照恢复！' + (r.succeeded ? ' (成功 ' + r.succeeded + ' 文件)' : '');
      if (r.rollbackPath) rollbackMsg += ' 回滚路径: ' + r.rollbackPath;
      showToast(rollbackMsg);
      if (list) {
        list.textContent = '✅ 快照恢复完成';
        list.style.color = 'var(--work)';
        setTimeout(function() { if (list) { list.style.color = ''; window.loadImportSnapshots(); } }, 2500);
      }
    } else {
      showToast('❌ 快照恢复失败: ' + ((r && r.reason) || '未知错误'));
      if (list) { list.textContent = '❌ 恢复失败'; list.style.color = 'var(--danger)'; }
    }
  } catch(e) {
    showToast('❌ 快照恢复失败: ' + (e.message || e));
    if (list) { list.textContent = '❌ 恢复失败: ' + DOMPurify.sanitize(e.message || e,{ALLOWED_TAGS:[]}); list.style.color = 'var(--danger)'; }
  }
}

/* loadCloudBackupSettings — read cloud backup config into DOM.
   Accepts config merged into get-backup-config (redundant-ipc); falls back to IPC when standalone. */
async function loadCloudBackupSettings(cfg) {
  try {
    var r = cfg || (await window.api.cmd('get-cloud-backup-settings'));
    if (!r) return;
    var enabledCb = document.getElementById('cloudBackupEnabled');
    var endpointInput = document.getElementById('cloudBackupEndpoint');
    if (enabledCb && r.enabled != null) enabledCb.checked = !!r.enabled;
    if (endpointInput && r.endpoint) endpointInput.value = r.endpoint;
  } catch(e) {
    console.warn('[loadCloudBackupSettings]', e);
  }
}

// ── Settings handlers referenced by data-input/data-change/data-key ──
function applyActiveHours() {
  var start = document.getElementById('activeHourStart').value;
  var end = document.getElementById('activeHourEnd').value;
  var s = parseInt(start, 10), e = parseInt(end, 10);
  if (s === e) { showToast('⚠️ 活跃起始时与结束时不能相同'); return; }
  window.api.cmd('set-active-hours', { start: s, end: e }).then(function(r) {
    if (!r || !r.ok) { showToast('⚠️ 无效的活跃时段：起始时需 ≤ 结束时'); return; }
    // Keep renderer globals + Monitor-tab hour-window chart in sync with the persisted window
    ACTIVE_HOUR_START = s;
    ACTIVE_HOUR_END = e;
    _lastBarsHash = null;
    renderBars();
    var st = document.getElementById('lifeRhythmStatus');
    if (st) { st.textContent = '✅ 活跃时段已更新'; st.style.color = 'var(--work)'; st.style.display = 'block'; setTimeout(function(){st.style.display='none';}, 2000); }
  }).catch(function(err){console.warn('[activeHours]',err);});
}
function applyDiaryInterval(value) {
  window.api.cmd('set-diary-interval', { value: parseInt(value, 10) }).catch(function(e){console.warn('[diaryInterval]',e);});
  showToast('✅ 已保存');
}
function applyExportPrefix(value) {
  window.api.cmd('set-export-prefix', { prefix: value || '' }).then(function(r) {
    showToast(r && r.ok ? '✅ 已保存' : '❌ 保存失败: ' + ((r && r.reason) || '未知'));
  }).catch(function(e){ console.warn('[exportPrefix]',e); showToast('❌ 保存失败'); });
}
function applyCustomEndpoint(value) {
  value = value || '';
  if (value && !/^https?:\/\//.test(value)) {
    showToast('⚠️ 自定义 API endpoint 需要以 http:// 或 https:// 开头');
    return;
  }
  window.api.cmd('set-custom-endpoint', { endpoint: value }).then(function(r) {
    showToast(r && r.ok ? '✅ 已保存' : '❌ 保存失败: ' + ((r && r.reason) || '未知'));
  }).catch(function(e){ console.warn('[customEndpoint]',e); showToast('❌ 保存失败'); });
}
function applyCustomModelId(value) {
  window.api.cmd('set-custom-model-id', { modelId: value || '' }).then(function(r) {
    showToast(r && r.ok ? '✅ 已保存' : '❌ 保存失败: ' + ((r && r.reason) || '未知'));
  }).catch(function(e){ console.warn('[customModelId]',e); showToast('❌ 保存失败'); });
}
function applyAllowLocalDev() {
  var cb = document.getElementById('allowLocalDevCb');
  if (!cb) return;
  // SSRF confirmation handled by main-process dialog.showMessageBox — not by renderer confirm()
  window.api.cmd('toggle-allow-local-dev', { enable: cb.checked }).then(function(res) {
    if (!res || !res.ok) {
      cb.checked = false;  // user cancelled the native dialog
      showToast('⚠️ 已取消：未确认允许访问本地/局域网地址');
      _flashToggle(cb);
    }
  }).catch(function(e){
    console.warn('[toggle-allow-local-dev]', e);
    cb.checked = false;
    showToast('❌ 设置失败：IPC 出错，本地/局域网访问未启用');
    _flashToggle(cb);
  });
}
function _flashToggle(cb) {
  if (!cb) return;
  cb.style.boxShadow = '0 0 0 3px var(--warn)';
  setTimeout(function(){ cb.style.boxShadow = ''; }, 700);
}
function toggleCleanupTimeInput(value) {
  var el = document.getElementById('cleanupTimeInput');
  if (el) el.style.display = value === 'daily' ? 'inline-block' : 'none';
}
async function loadAuditLog() {
  const container = document.getElementById('auditLogContainer');
  const countEl = document.getElementById('auditLogCount');
  const status = document.getElementById('auditLogStatus');
  if (!container) return;
  try {
    container.textContent = '';
    container.appendChild(_el('span',{style:'color:var(--dim)',children:['加载中...']}));
    const r = await window.api.cmd('get-config-audit-log');
    const entries = (r && r.entries) || [];
    container.textContent = '';
    if (!entries.length) {
      container.appendChild(_el('span',{style:'color:var(--dim)',children:['暂无审计记录']}));
      if (countEl) countEl.textContent = '';
      return;
    }
    if (countEl) countEl.textContent = '共 ' + entries.length + ' 条';
    entries.forEach(function(e){
      var detailStr = e.detail ? JSON.stringify(e.detail) : '';
      if (detailStr.length > AUDIT_LOG_TRUNCATION) detailStr = detailStr.substring(0, AUDIT_LOG_TRUNCATION) + '...';
      var entryDiv = _el('div',{style:'padding:6px 8px;margin:2px 0;border-radius:4px;background:var(--ov-a04)'});
      entryDiv.appendChild(_el('span',{style:'color:var(--accent)',children:[esc(e.ts||'')]}));
      entryDiv.appendChild(document.createTextNode(' '));
      entryDiv.appendChild(_el('span',{style:'color:'+(e.result==='accepted'||e.result==='ok'?'var(--work)':'var(--warn)')+';font-weight:600',children:[esc(e.action||'')]}));
      entryDiv.appendChild(document.createTextNode(' '));
      entryDiv.appendChild(_el('span',{style:'color:var(--dim)',children:[esc(e.result||'')]}));
      if (detailStr) {
        entryDiv.appendChild(document.createElement('br'));
        entryDiv.appendChild(_el('span',{style:'color:var(--dim);font-size:10px',children:[esc(detailStr)]}));
      }
      container.appendChild(entryDiv);
    });
    if (status) { status.textContent = '已更新 ' + new Date().toLocaleTimeString(); status.style.display = 'block'; setTimeout(function(){status.style.display='none';}, 2000); }
  } catch(e) {
    container.textContent = '';
    container.appendChild(_el('span',{style:'color:var(--danger)',children:['加载失败: '+esc(e.message)]}));
  }
}
function applyCleanupPollInterval(value) {
  var minutes = parseInt(value, 10) || 1;
  window.api.cmd('set-cleanup-poll-interval', { minutes: minutes }).catch(function(e){console.warn('[cleanupPollInterval]',e);});
}
function _readCleanupPolicy() {
  var days = parseInt(document.getElementById('cleanupRetentionDays').value, 10) || 30;
  var strategy = document.getElementById('cleanupStrategy').value;
  var schedule = document.getElementById('cleanupSchedule').value;
  var payload = { retentionDays: days, strategy: strategy, schedule: schedule };
  var pollInput = document.getElementById('cleanupPollIntervalInput');
  if (pollInput) payload.cleanupPollInterval = parseInt(pollInput.value, 10) || 1;
  return payload;
}
function saveCleanupPolicy() {
  var payload = _readCleanupPolicy();
  var schedule = payload.schedule;
  if (schedule === 'daily') {
    var timeEl = document.getElementById('cleanupTimeInput');
    if (timeEl) payload.cleanupTime = timeEl.value || '02:00';
  }
  window.api.cmd('set-cleanup-policy', payload).then(function(r) {
    var st = document.getElementById('cleanupStatus');
    if (st) {
      st.textContent = r && r.ok ? '✅ 清理策略已保存' : '❌ ' + ((r && r.reason) || '保存失败');
      st.style.color = r && r.ok ? 'var(--work)' : 'var(--danger)';
      st.style.display = 'block';
      setTimeout(function() { st.style.display = 'none'; }, 3000);
      loadStorageStats('storageStatsContent'); loadDataDates();  // refresh stats after cleanup
    }
  }).catch(function(e) {
    var st = document.getElementById('cleanupStatus');
    if (st) { st.textContent = '❌ ' + (e.message || e); st.style.color = 'var(--danger)'; st.style.display = 'block'; }
  });
}
// Issue 16: Persist cleanup time incrementally to avoid clobbering other cleanup settings
// NOTE: reads all cleanup fields from DOM so unsaved form changes are never silently lost
function applyCleanupTime(value) {
  try {
    var payload = _readCleanupPolicy();
    payload.cleanupTime = value || '02:00';
    window.api.cmd('set-cleanup-policy', payload).catch(function(e) {
      console.warn('applyCleanupTime set-cleanup-policy failed:', e);
    });
  } catch(e) {
    // Fallback: bare call — backend must handle partial merge gracefully
    window.api.cmd('set-cleanup-policy', { cleanupTime: value || '02:00' }).catch(function(e) {
      console.warn('applyCleanupTime fallback set-cleanup-policy failed:', e);
    });
  }
}
// Issue 2: Close the log analysis detail panel
function closeLogAnalysis() {
  var panel = document.getElementById('logAnalysisPanel');
  if (panel) panel.style.display = 'none';
}
function applyCleanupNow() {
  var st = document.getElementById('cleanupStatus');
  if (st) { st.textContent = '⏳ 正在执行清理...'; st.style.color = ''; st.style.display = 'block'; }
  window.api.cmd('apply-cleanup').then(function(r) {
    if (st) {
      st.textContent = r && r.ok ? '✅ 清理完成' : '❌ ' + ((r && r.reason) || '清理失败');
      st.style.color = r && r.ok ? 'var(--work)' : 'var(--danger)';
      st.style.display = 'block';
      setTimeout(function() { st.style.display = 'none'; }, 3000);
      loadStorageStats('storageStatsContent'); loadDataDates();  // refresh stats after cleanup
    }
  }).catch(function(e) {
    if (st) { st.textContent = '❌ ' + (e.message || e); st.style.color = 'var(--danger)'; st.style.display = 'block'; }
  });
}
function onDashDateChange(value) {
  setDashDayKey(value);
  _lastHeatmapSig='';
  // loadDashboard() already delivers heatmap via get-dashboard-full; drop the redundant
  // standalone get-heatmap IPC (Issue: redundant-IPC).
  // Debounce the heavy get-dashboard-full IPC (~400ms) so rapid date inputs (e.g. calendar
  // clicks) only fire the last one, avoiding an IPC burst (Issue: dash-date-change-debounce).
  if (dashDateDebounceTimer) clearTimeout(dashDateDebounceTimer);
  dashDateDebounceTimer = setTimeout(function() {
    dashDateDebounceTimer = null;
    loadDashboard();
  }, 400);
  // Refresh screenshot preview for the newly selected date (Issue: interaction-dead-end)
  // Kept immediate — _refreshPreviewForPeriod already carries its own seq guard.
  _refreshPreviewForPeriod(value);
}

// ═══════════════════════ Global data-* Event Delegation ═══════════════════════
// Routes data-click / data-input / data-change / data-key to the corresponding
// window functions.  Catches const-defined createApplySetting results that are
// NOT on window via the _M map (same-script lexical capture).
(function() {
  var _M = {
    applyInterval: applyInterval,
    applySummInterval: applySummInterval,
    applyGlmApiAbort: applyGlmApiAbort,
    applySummAbort: applySummAbort,
    applyInitialDelay: applyInitialDelay,
    applyMaxW: applyMaxW,
    applyMaxLogs: applyMaxLogs,
    applyCompressLevel: applyCompressLevel,
    applyFontSize: applyFontSize,
    applyBgOpacity: applyBgOpacity,
    applyBgColor: applyBgColor,
    applyFlash: applyFlash,
    applyFlow: applyFlow,
  };
  // Whitelist of permitted data-click function names (XSS mitigation: blocks arbitrary window[name] dispatch)
  const ALLOWED_CLICK_FNS = new Set([
    'toggle','switchTab','captureNow','openDir',
    'manualDiaryNow','clearLogs','openKeyUrl','skipSetup','openSetupOverlay','toggleGearPop','setIntervalFromGear','setIntervalFromGearCustom','toggleFailDetail','openTodayDir','closeLightbox','lightboxPrev','lightboxNext','toggleLogDetail','toggleDynamicDetail','confirmExportPreview','cancelExportPreview',
    'selectModel','applyCustomModel','saveApiKey',
    'loadEarlierHeatmap','resetHeatmapOffset','closeDetail','closeDetailForce',
    'filterBySw','applyFilter','clearFilter','debouncedFilter','calPrevMonth','calNextMonth','calGoToday','drillToDynamic',
    'selectDate','setPeriod','exportDashboardReport','toggleDashboard','toggleDashboardCompare',
    'switchDayLogMode','loadDayLogDetail','organizeDayLog','dayLogManualAdd',
    'loadDashboard','onDashDateChange','onDashComparePeriodChange',
    'setQADatePreset','clearQA','askQAWithDate',
    'saveSettingsTab','testConnectionOnly','resetDataDir','selectDataDir',
    'clearAllData','selectImage','resetImage',
    'loadGallery','galleryNav','galleryNavDate','galleryToday',
    'applyGalleryFilter','clearGalleryFilter','toggleAllGalleryItems','clearGallerySelection',
    'batchExportSelected','batchDeleteSelected','galleryDeleteAllDate',
    'openGalleryViewer','closeGalleryViewer','toggleGalleryCompare','galleryCompareNav','galleryCompareSelected',
    'showGalleryAnalysis','toggleGalleryItem',
    'switchGalleryMode','loadMultiDayGallery',
    'backupNow','selectBackupDir','setBackupSchedule','setBackupRetention','setBackupEncrypt',
    'exportRecoveryKey','importRecoveryKey','restoreBackupFiles',
    'applyBackupPollInterval','setCloudBackupEndpoint',
    'showTestSuccess','showTestFail','closeTestOverlay',
    'applyActiveHours','applyDiaryInterval','applyExportPrefix','applyCustomEndpoint','applyCustomModelId','applyAllowLocalDev',
    'toggleCleanupTimeInput','loadAuditLog','applyCleanupPollInterval','saveCleanupPolicy','applyCleanupNow','applyCleanupTime','closeLogAnalysis',
    'viewRawData','closeRawData','toggleRawDataView','deleteRawDataDiary','closeScPreview','openScPreview',
	    'openDataThumbnails','editData','saveEditedData','loadRestorePoints',
    'compressSelectedDates','deleteSelectedScreenshots','exportSelectedDates',
    'selectAllDataDates','deselectAllDataDates','applyDataDateFilter',
    'exportSettings','importSettings','importDateData','previewImport','importDateDataFromDir',
    'toggleImportDiagnosisDetail',
    'verifyDataIntegrity','repairDataIntegrity','searchDataContent',
    'checkBackupSizeSettings','checkBackupIntegritySettings',
    'estimateBackupSize','setBackupExcludePatterns','saveBackupExcludePatterns',
    'restoreEncryptedBackup',
    'loadImportSnapshots', 'restoreFromSnapshot',
    'loadDataBrowser',
    'renderVisionModels','renderSetupModels',
    'openGalleryInExplorer',
    'copyGalleryPath','deleteCurrentGalleryItem',
    'batchRegenerateDiary',
    'saveExportSchedule','saveExportScheduleFormat','saveExportScheduleTime',
    // [Issue 1] Multi-day gallery batch operations
    'toggleAllMultiDayItems','clearMultiDaySelection','batchExportMultiDay','batchDeleteMultiDay',
    // Wave A UI: stats / search / export / customize tabs
    'renderStats','renderStatsNow','renderWeekly','compareTodayYesterday',
    'doSearch','doTagSearch','buildSearchIndex',
    'exportTodayMD','exportTodayFull','exportThisWeek','exportTodayHTML',
    'exportDocReport','exportFullData','goExportDoc','goExportFull',
    'exportTodayLogseq','exportThisWeekLogseq',
    'custAddAlias','custAddCategory','custSaveTags','custLoadDayTags','custLoadDayTagsNow',
    // Goals tracking UI (customize tab) — Wave C2
    'goalAdd','goalDelete','goalLoadProgress','goalLoadProgressNow','renderGoals',
    // Goal achievement curve (P1): near-30-day actual/target dual-line canvas
    'goalChartLoad','goalChartLoadNow',
    // Wave C3: timeline / weekly letter / privacy
    'renderLifeTimeline','generateWeeklyLetter','copyWeeklyLetter',
    'renderPrivacy','applyPrivacyMask','privacyScan',
    // P2 隐私排除列表（进程名/窗口关键词/PII 正则 编辑 + 保存 + 恢复默认）
    'renderPrivacyList','privacyListSave','privacyListReset',
    // Annual calendar heatmap (P1): GitHub-style 7xN week grid on stats tab
    'renderYearHeatmap','closeYearHeatmap',
    // External import / migration (P1): importer.js + export.js JSON full export
    'importLogsOpen','importScreenshotsOpen','showImportFormats','exportJsonToday','exportJsonRangeNow',
    // Auto-update (P2): check / download / apply / manual-download fallback
    'checkForUpdateNow','downloadUpdateNow','applyUpdateNow','openManualUpdate',

    // _M-scoped ApplySetting functions (const, not on window, but called via data-click/data-input/data-change)
    'applyInterval','applySummInterval','applyGlmApiAbort','applySummAbort','applyInitialDelay',
    'applyMaxW','applyMaxLogs','applyCompressLevel',
    // Event-driven capture mode (P2): settings dropdown 采集模式
    'applyCaptureMode',
    // Auto-organize log toggle (P3): 自动整理日志开关
    'applyAutoOrganizeLog',
    'applyFontSize','applyBgOpacity','applyBgColor','applyFlash','applyFlow',
    // Theme (light/dark dual theme): switch html[data-theme] + persist to settings
    'applyTheme',
    'setBackupTime',
    // Kanban view (P2): 同一 JSON 纯前端投影 — toolbar / filter / view-save / prompt
    'kanbanRefresh','kanbanApplyView','kanbanSaveViewPrompt','kanbanPromptConfirm','kanbanPromptClose',
    'kanbanDeleteViewNow','kanbanChangeGroup','kanbanChangeSort','kanbanChangeRange',
    'kanbanFilterTyped','kanbanClearFilter',
    // Multi-dimensional stats (P2): 组合过滤 + 命名视图 + 按过滤导出快照
    'statsMdToggle','statsMdApplyView','statsMdSaveViewPrompt','statsMdPromptConfirm','statsMdPromptClose',
    'statsMdDeleteView','statsMdRender','statsMdChangeRange','statsMdCustomDateChanged',
    'statsMdRenderDebounced','statsMdClearFilter','statsMdExportSnapshot',
    // Diary raw-view multi-date delete prompt (Electron 无 window.prompt，复用 kanbanPrompt 模式)
    'diaryDeletePromptOpen','diaryDeletePromptConfirm','diaryDeletePromptClose',
    // Pipes 轻量插件 (P3): JSON 定义 AI agent — 列表 / 新建保存 / 运行 / 启停 / 编辑 / 删除
    'renderPipes','pipesSave','pipesRun','pipesToggle','pipesEdit','pipesDelete',
    // 目录级可选加密 (P3): diaries + log-details 整体 AES-GCM — 启用 / 关闭 / 解锁 / 锁定
    'renderDirEnc','dirEncEnable','dirEncDisable','dirEncUnlock','dirEncLock',
    // 可选离线 OCR (P3): 状态渲染 / 开关 / 手动识别测试 / 按需下载模型 / 刷新状态
    'renderOfflineOcr','ocrSetEnabled','ocrRunTest','ocrDownloadModel','ocrRefreshStatus',
    // BYO-LLM 供应商面板 (P3): 列表渲染 / 新增 / 编辑 / 测试 / 保存 / 取消 / 删除 / 清 Key / 切换默认 / 类型联动
    'renderLlmProviders','llmProviderNew','llmProviderEdit','llmProviderTest','llmProviderSave',
    'llmProviderCancel','llmProviderDelete','llmProviderRemoveKey','llmProviderActivate','llmProviderTypeChanged',
  ]);
  function _resolve(name) {
    if (!name) return undefined;
    // Reject names with special characters (parens, dots, brackets) to prevent function toString/constructor access
    if (/[().\[\]]/.test(name)) { console.warn('[security] blocked special chars in data-click call to', name); return undefined; }
    // Check whitelist first
    if (!ALLOWED_CLICK_FNS.has(name)) { console.warn('[security] blocked data-click call to', name); return undefined; }
    var val = window[name] || _M[name];
    // DOM clobbering protection: ensure resolved value is a function before returning
    return typeof val === 'function' ? val : undefined;
  }

  // Handle fn() / fn(arg) / fn(this.value) / fn(this.checked)
  function _callParen(raw, el, e) {
    var m = raw.match(/^(\w[\w$]*)\s*\(\s*([^)]*)\s*\)$/);
    if (!m) return false;
    var fn = _resolve(m[1]);
    if (typeof fn !== 'function') return true; // consumed but no-op
    var a = (m[2] || '').trim();
    if (!a)                                     { fn(e); }
    else if (a === 'event')                     { fn(e); }
    else if (a === 'this.value')                { fn(el.value, e); }
    else if (a === 'this.checked')              { fn(el.checked, e); }
    else { var n = Number(a); fn(isNaN(n) || a === '' ? a : n, e); }
    return true;
  }

  // Handle fn:arg1:arg2... (colon-separated args, event appended)
  function _callColon(raw, el, e) {
    if (raw.indexOf(':') === -1) return false;
    var parts = raw.split(':');
    var fn   = _resolve(parts[0]);
    if (typeof fn !== 'function') return true;
    fn.apply(null, parts.slice(1).concat([e]));
    return true;
  }

  // Handle bare function name (no args passed)
  function _callBare(raw, el, e) {
    var fn = _resolve(raw);
    if (typeof fn === 'function') fn(e);
  }

  // ── click ─────────────────────────────────────────────
  document.addEventListener('click', function(e) {
    var el = e.target.closest('[data-click]');
    if (!el) return;
    var raw = (el.getAttribute('data-click') || '').trim();
    if (!raw) return;
    if (_callParen(raw, el, e)) return;
    if (_callColon(raw, el, e)) return;
    _callBare(raw, el, e);
  });

  // ── tab-switch via data-tab ──────────────────────────
  document.addEventListener('click', function(e) {
    var el = e.target.closest('[data-tab]');
    if (!el) return;
    var tab = el.getAttribute('data-tab');
    if (!tab) return;
    var fn = window.switchTab;
    if (typeof fn === 'function') fn(tab);
  });

  // ── input ─────────────────────────────────────────────
  document.addEventListener('input', function(e) {
    var el = e.target.closest('[data-input]');
    if (!el) return;
    var raw = (el.getAttribute('data-input') || '').trim();
    if (!raw) return;
    if (_callParen(raw, el, e)) return;
    if (_callColon(raw, el, e)) return;
    _callBare(raw, el, e);
  });

  // ── change ────────────────────────────────────────────
  document.addEventListener('change', function(e) {
    var el = e.target.closest('[data-change]');
    if (!el) return;
    var raw = (el.getAttribute('data-change') || '').trim();
    if (!raw) return;
    if (_callParen(raw, el, e)) return;
    if (_callColon(raw, el, e)) return;
    _callBare(raw, el, e);
  });

  // ── mouseenter (via mouseover — mouseenter does not bubble) ──
  document.addEventListener('mouseover', function(e) {
    var el = e.target.closest('[data-mouseenter]');
    if (!el) return;
    // Guard: use relatedTarget for proper mouseenter simulation (fires on first entry even when landing on child elements)
    if (el.contains(e.relatedTarget)) return;
    var raw = (el.getAttribute('data-mouseenter') || '').trim();
    if (!raw) return;
    if (_callParen(raw, el, e)) return;
    if (_callColon(raw, el, e)) return;
    _callBare(raw, el, e);
  });

  // ── mouseout ──────────────────────────────────────────
  document.addEventListener('mouseout', function(e) {
    var el = e.target.closest('[data-mouseout]');
    if (!el) return;
    var raw = (el.getAttribute('data-mouseout') || '').trim();
    if (!raw) return;
    if (_callParen(raw, el, e)) return;
    if (_callColon(raw, el, e)) return;
    _callBare(raw, el, e);
  });

  // ── keydown ───────────────────────────────────────────
  document.addEventListener('keydown', function(e) {
    var el = e.target.closest('[data-key]');
    if (!el) return;
    var raw = (el.getAttribute('data-key') || '').trim();
    if (!raw) return;
    // Pattern: if(event.key==='Enter')fnName()
    var km = raw.match(/^if\(event\.key==='([^']+)'\)(\w[\w$]*)\(\)$/);
    if (km && e.key === km[1]) {
      var fn = _resolve(km[2]);
      if (typeof fn === 'function') fn(e);
    }
  });
})();

// ── Global error handler for images (CSP-safe replacement for inline onerror) ──
// Handles data-fallback SVG image replacement + broken gallery image class
document.addEventListener('error', function(e) {
  var target = e.target;
  if (target.tagName !== 'IMG') return;
  // data-fallback: replace failed src with inline SVG data URI
  var fb = target.getAttribute('data-fallback');
  if (fb && !target.dataset.fallbackApplied) {
    // One-time marker: prevents infinite retry loop when the fallback itself fails to load.
    target.dataset.fallbackApplied = '1';
    var safeFb = _safeImgSrc(fb);
    if (!safeFb) return; // non-allowlisted data:/fallback → drop, never load as img src
    e.preventDefault();
    target.src = safeFb;
    return;
  }
  // Gallery image: mark as broken to hide it
  if (target.closest('.gallery-item') || target.id === 'galleryViewerImg' || target.closest('.gallery-viewer')) {
    target.classList.add('broken');
    if (target.id === 'galleryViewerImg') {
      var info = document.getElementById('galleryViewerInfo');
      if (info) info.textContent = '（截图加载失败）';
    }
  }
}, true);
