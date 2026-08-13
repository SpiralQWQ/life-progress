// ═══════════════════════ SETUP OVERLAY ═══════════════════════

// Shared provider/model helpers (dedup checkApiKey + openKeyUrl)
function _modelListFor(sel) { return VISION_MODELS[sel.value] || VISION_MODELS.glm; }
// Known-provider portal fallback so the settings-tab link still works when
// window._cachedProviders was never populated (user skipped the setup overlay).
const _KNOWN_PROVIDER_URLS = { glm: 'https://open.bigmodel.cn/', qwen: 'https://bailian.console.aliyun.com/' };
// Returns the provider's official portal URL, else '' so callers can detect
// custom providers without a portal (openKeyUrl toasts instead of opening).
function _providerUrlFor(providers, id) {
  if (!id) return '';
  const p = (providers || []).find(v => v.id === id);
  if (p && p.url) return p.url;
  return _KNOWN_PROVIDER_URLS[id] || '';
}
async function checkApiKey() {
  try {
    const r = await window.api.cmd('get-key-status');
    if (!r.hasKey) {
      // 加载供应商列表
      const p = await window.api.cmd('get-providers');
      const sel = document.getElementById('providerSelect');
      if (p && p.providers) {
        sel.textContent='';p.providers.forEach(function(v){sel.appendChild(_el('option',{value:v.id,children:[v.name]}));});
        window._cachedProviders = p.providers;
        const updateSetupUrl = () => {
          var kul = document.getElementById('keyUrlLink'); if (kul) { kul.textContent = '前往 ' + (p.providers.find(v => v.id === sel.value)?.name || '') + ' 官网获取'; kul.href = '#'; }
          // URL opened via data-click="openKeyUrl:providerSelect" — no duplicate onclick

        };
        sel.onchange = () => {
          _activeModel = ''; updateSetupUrl(); renderSetupModels();
          // 初始化到新供应商的第一个模型
          const models = _modelListFor(sel);
          if (models.length) _activeModel = models[0].name;
        };
        updateSetupUrl();
        if (!_activeModel) {
          const models = _modelListFor(sel);
          if (models.length) _activeModel = models[0].name;
        }
        renderSetupModels();
      }
      document.getElementById('setupOverlay').style.display = 'flex';
    }
  } catch(e) { console.warn('[checkApiKey]',e); }
}

// ── Shared RSA-OAEP ephemeral-key encryption (used by save + test paths) ──
// Fetches an ephemeral RSA public key from main, encrypts the plaintext key,
// and returns the exchangeId + ciphertext so the caller can send it via IPC.
async function _encryptKeyWithEphemeral(key) {
  let exchange;
  try {
    exchange = await window.api.cmd('get-key-exchange');
  } catch(e) {
    throw new Error('密钥交换请求失败: ' + (e.message || String(e)));
  }
  if (!exchange.ok) throw new Error(exchange.reason || '密钥交换失败');
  let encryptedKeyBase64;
  try {
    const derBytes = Uint8Array.from(atob(exchange.publicKey), function(c) { return c.charCodeAt(0); });
    const publicKey = await crypto.subtle.importKey(
      'spki', derBytes,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false, ['encrypt']
    );
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'RSA-OAEP' }, publicKey, new TextEncoder().encode(key)
    );
    encryptedKeyBase64 = btoa(String.fromCharCode.apply(null, new Uint8Array(ciphertext)));
  } catch(e) {
    throw new Error('密钥加密失败: ' + (e.message || String(e)));
  }
  return { exchangeId: exchange.exchangeId, encryptedKeyBase64: encryptedKeyBase64 };
}

// ── Secure API key save: encrypt with ephemeral RSA key before IPC ──
async function _saveKeySecurely({ provider, key, customEndpoint, customModel }) {
  // 1) Exchange ephemeral key and encrypt the API key
  const { exchangeId, encryptedKeyBase64 } = await _encryptKeyWithEphemeral(key);

  // 2) Send encrypted key via secure IPC
  const r = await window.api.cmd('set-key-encrypted', {
    exchangeId: exchangeId,
    encryptedKey: encryptedKeyBase64,
    provider: provider,
    customEndpoint: customEndpoint,
    customModel: customModel
  });
  if (!r.ok) throw new Error(r.reason || '保存失败');
  return r;
}

// 无状态 API Key 测试：与 _saveKeySecurely 一致，先经 RSA-OAEP 临时密钥交换加密再发 IPC，
// 明文 Key 不进入 IPC 通道（key-leak 修复）。主进程在内存中解密并在请求后清除。
async function _testApiKeySecurely({ provider, key, model, endpoint }) {
  let encryptedKeyBase64 = '';
  try {
    const enc = await _encryptKeyWithEphemeral(key);
    encryptedKeyBase64 = enc.encryptedKeyBase64;
    return await window.api.cmd('test-api', {
      exchangeId: enc.exchangeId,
      encryptedKey: encryptedKeyBase64,
      provider: provider,
      model: model,
      endpoint: endpoint
    });
  } finally {
    encryptedKeyBase64 = '';
  }
}

async function saveApiKey() {
  const provider = document.getElementById('providerSelect').value || 'glm';
  const inp = document.getElementById('apiKeyInput');
  const status = document.getElementById('setupStatus');
  const btn = document.getElementById('setupBtn');
  const key = inp.value.trim();
  if (!key) { status.textContent = '⚠️ Key 不能为空'; status.style.display = 'block'; return; }
  btn.disabled = true; btn.textContent = '⏳ 测试连接中...';
  try {
    // 无状态测试：传入当前选中的模型 + 自定义端点/模型
    const customEndpoint = document.getElementById('setupCustomEndpoint')?.value?.trim() || '';
    const customModel = document.getElementById('setupCustomModelId')?.value?.trim() || '';
    const testModel = customModel || _activeModel || '';
    const test = await _testApiKeySecurely({ provider, key, model: testModel, endpoint: customEndpoint });
    if (test.ok) {
      // 通过 → 持久化（含自定义供应商配置）
      const r = await _saveKeySecurely({ provider, key, customEndpoint, customModel });
      if (!r.ok) throw new Error(r.reason || '保存失败');
      _configCache = null; // invalidate stale cache
      if (_activeModel) await window.api.cmd('set-model', { model: _activeModel });
      document.getElementById('setupOverlay').style.display = 'none';
      // 动态启动后台定时器（无需 reload）
      window.api.cmd('start-summary-cycle').catch(function(e){console.warn('[start-summary-cycle]',e);});
      showTestSuccess(provider, _activeModel || test.model || '******');
    } else {
      status.textContent = '❌ API 连接失败: ' + (test.message || '未知错误'); status.style.display = 'block';
      status.style.color = 'var(--danger)';
    }
  } catch (e) {
    status.textContent = '❌ 错误: ' + e.message; status.style.display = 'block';
  }
  finally { btn.disabled = false; btn.textContent = '✅ 确认并启动'; }
}
function openKeyUrl(selectId, e) {
  const sel = document.getElementById(selectId || 'providerSelect');
  const providers = window._cachedProviders || [];
  const url = _providerUrlFor(providers, sel?.value);
  if (!url) { showToast('ⓘ 自定义供应商无官方门户，请手动输入端点'); return; }
  if (e && e.preventDefault) e.preventDefault();
  window.api.cmd('open-url', { url }).catch(function(e){console.warn('[openUrl]',e);});
}
// ── Setup overlay close helpers ──
function skipSetup() {
  var o = document.getElementById('setupOverlay');
  if (o) o.style.display = 'none';
}
// Re-open the first-config overlay on demand (API Key 未配置时的兜底入口：
// 用户点「稍后设置」关闭首次弹层后，仍能从开始按钮/设置页重新触发配置)
async function openSetupOverlay() {
  try {
    const p = await window.api.cmd('get-providers');
    const sel = document.getElementById('providerSelect');
    if (p && p.providers && sel) {
      sel.textContent='';
      p.providers.forEach(function(v){sel.appendChild(_el('option',{value:v.id,children:[v.name]}));});
      window._cachedProviders = p.providers;
      if (!_activeModel) { const models = _modelListFor(sel); if (models.length) _activeModel = models[0].name; }
      renderSetupModels();
    }
  } catch(e) { console.warn('[openSetupOverlay]', e); }
  const o = document.getElementById('setupOverlay');
  if (o) o.style.display = 'flex';
}
// ── Migration overlay: backup file selection and restore ──
// ── Singleton hidden file input for import/migration ──
let _fileInput = null;
function _getFileInput(accept) {
  if (!_fileInput) {
    _fileInput = document.createElement('input');
    _fileInput.type = 'file';
    _fileInput.style.display = 'none';
    document.body.appendChild(_fileInput);
  }
  _fileInput.accept = accept || '';
  _fileInput.value = '';   // Reset so re-selecting the same file triggers onchange
  return _fileInput;
}

// Backup size / integrity checks are wired via checkBackupSizeSettings / checkBackupIntegritySettings
// (renderer.html Settings panel, target element `backupStatus`). The former migration-overlay variants
// referencing a nonexistent `migrationStatus` element were removed as dead code.

// [Issue 2] Shared rebuild for the raw-data category <select> ('rawDataCatSelect').
// Called from two scopes: when the raw-data overlay opens (preferActiveFilter=true →
// restore the active dashboard drill-down category first, else keep the current
// selection) and at raw-data header injection time (preferActiveFilter=false →
// preserve whatever is currently selected, if the option still exists).
function _rebuildRawDataCatSelect(sel, preferActiveFilter) {
  if (!sel) return;
  var curVal = sel.value;
  sel.innerHTML = '';
  var allOpt = document.createElement('option');
  allOpt.value = ''; allOpt.textContent = '所有';
  sel.appendChild(allOpt);
  Object.keys(_CAT_CLASS).forEach(function(c){
    var opt = document.createElement('option');
    opt.value = c; opt.textContent = c;
    sel.appendChild(opt);
  });
  var matchVal = '';
  if (preferActiveFilter && _rawDataFilter.field === 'category' && _rawDataFilter.value) matchVal = _rawDataFilter.value;
  else if (curVal) matchVal = curVal;
  if (matchVal && sel.querySelector('option[value="' + matchVal.replace(/"/g, '') + '"]')) sel.value = matchVal;
}

// ── Raw data viewer — colon-separated data-click handlers ──
// These functions are called by _callColon in renderer.js's click delegation,
// which splits "viewRawData:all" into fn="viewRawData" and arg="all", then calls window.fn(arg).
async function viewRawData(type) {
  var overlay = document.getElementById('rawDataOverlay');
  var content = document.getElementById('rawDataContent');
  var title = document.getElementById('rawDataTitle');
  if (!overlay || !content) return;
  _rawViewType = (type==='summary'||type==='records'||type==='diary'||type==='all'||type==='hourly') ? type : null;
  _diaryRawDates = []; // reset on each open; repopulated below once diaries load
  var t = {all:'所有 JSON 数据', summary:'汇总 JSON', diary:'日记 JSON', records:'截图记录 JSON', hourly:'小时数据 JSON'};
  if (title) title.textContent = t[type] || '原始数据';
  overlay.style.display = 'flex';
  // UX guard: the '🗑️ 删除该日记' button must only appear on the diary raw view.
  // For summary/records/hourly/all views the JSON aggregates many dates, and
  // deleteRawDataDiary would otherwise default to deleting TODAY's diary.
  var rawDelBtn = document.getElementById('rawDataDeleteBtn');
  if (rawDelBtn) {
    if (type === 'diary') {
      rawDelBtn.style.display = 'inline-block';
      rawDelBtn.textContent = '🗑️ 删除该日记';
    } else {
      rawDelBtn.style.display = 'none';
    }
  }
  // Issue 3: Refresh category filter dropdown when overlay opens
  _rebuildRawDataCatSelect(document.getElementById('rawDataCatSelect'), true);
  // Reset load offset on fresh open; the raw overlay is a modal so offset can
  // only be > 0 when "load more" re-opens the SAME paginated type — in that case
  // keep the previously rendered JSON so the next batch merges on top of it.
  if (_rawDataLoadOffset === 0) {
    content.textContent = '加载中...';
    _rawDataCache[type] = {}; // fresh open: start a clean in-memory cache for pagination merge
  }
  try {
    // 1) Get date list from backend's directory scan
    var datesR = await (window.api && window.api.cmd('get-data-dates'));
    var allDates = (datesR && datesR.dates) || [];
    var dates = allDates;

    // Pagination: for all/records/hourly, cap at RAW_DATA_PAGE_SIZE dates per batch
    var isPaginated = (type === 'all' || type === 'records' || type === 'hourly') && allDates.length > RAW_DATA_PAGE_SIZE;
    if (type === 'all' || type === 'records' || type === 'hourly') {
      // Slice from current offset, so "load more" picks up the next batch
      dates = allDates.slice(_rawDataLoadOffset, _rawDataLoadOffset + RAW_DATA_PAGE_SIZE);
      // Advance offset so next "load more" picks up from where we left off
      _rawDataLoadOffset += dates.length;
    }

    var result = {};
    // Merge with previously loaded data in memory (no DOM round-trip on 'load more')
    if ((type === 'all' || type === 'records' || type === 'hourly') && _rawDataLoadOffset > 0 && _rawDataCache && _rawDataCache[type]) {
      result = _rawDataCache[type];
    }

    // Shared chunked IPC fetch: summaries/diaries/records/hourly per date (see
    // _fetchAllByDate above — single source of truth for the fetch policy).
    var fetched = await _fetchAllByDate(type, dates);
    if (type === 'summary' || type === 'all') {
      result.summaries = Object.assign({}, result.summaries, fetched.summaries);
    }
    if (type === 'diary' || type === 'all') {
      result.diaries = Object.assign({}, result.diaries, fetched.diaries);
    }
    if (type === 'records' || type === 'all') {
      result.records = Object.assign({}, result.records, fetched.records);
    }
    if (type === 'hourly') {
      result.hours = Object.assign({}, result.hours, fetched.hours);
    }

    // Track the diary dayKeys actually shown in this view, so deleteRawDataDiary
    // targets the diary the user sees instead of silently deleting TODAY's diary.
    if (type === 'diary' || type === 'all') {
      _diaryRawDates = Object.keys(result.diaries || {});
    }

    if (type === 'all') {
      result.dates = (result.dates || []).concat(dates);
      try {
        var hR = await (window.api && window.api.cmd('get-hourly'));
        result.hourly = (hR && hR.hourly) || {};
      } catch(e) {}
    }

    // Keep the accumulated JSON in memory so the next 'load more' merges into it
    // without round-tripping through the DOM (avoids re-parsing textContent).
    if (type === 'all' || type === 'records' || type === 'hourly') {
      _rawDataCache[type] = result;
    }
    var jsonStr = JSON.stringify(result, null, 2);
    content.textContent = jsonStr;

    // [Issue 4] Add download and copy-to-clipboard action buttons
    (function() {
      var actionBar = document.getElementById('rawDataActionBar');
      if (!actionBar) {
        actionBar = document.createElement('div');
        actionBar.id = 'rawDataActionBar';
        actionBar.style.cssText = 'display:flex;gap:6px;justify-content:flex-end;padding:4px 0;margin-top:4px';
        var parent = content.parentNode || content;
        var existingLoadMore = document.getElementById('rawDataLoadMoreBtn');
        if (existingLoadMore) parent.insertBefore(actionBar, existingLoadMore);
        else parent.appendChild(actionBar);
      } else {
        actionBar.textContent = '';
      }
      // jsonStr is declared once above in viewRawData() scope and reused here
      // Download button
      var dlBtn = document.createElement('button');
      dlBtn.className = 'btn csp-btn-sm11 csp-btn-accent';
      dlBtn.textContent = '📥 下载 JSON';
      dlBtn.addEventListener('click', function() {
        var blob = new Blob([jsonStr], { type: 'application/json' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (type || 'data') + '_data.json';
        document.body.appendChild(a); a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('✅ JSON 文件已下载');
      });
      actionBar.appendChild(dlBtn);
      // Copy to clipboard button
      var cpBtn = document.createElement('button');
      cpBtn.className = 'btn csp-btn-sm11 csp-btn-work';
      cpBtn.textContent = '📋 复制到剪贴板';
      cpBtn.addEventListener('click', function() {
        try {
          navigator.clipboard.writeText(jsonStr).then(function() {
            showToast('✅ 已复制到剪贴板');
          }).catch(function() {
            var ta = document.createElement('textarea');
            ta.value = jsonStr;
            ta.style.position = 'fixed'; ta.style.left = '-9999px';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); showToast('✅ 已复制到剪贴板'); }
            catch(e2) { showToast('❌ 复制失败'); }
            document.body.removeChild(ta);
          });
        } catch(e) { showToast('❌ 复制失败: ' + e.message); }
      });
      actionBar.appendChild(cpBtn);
    })();

    // Add "load more" button at bottom of overlay for paginated types (all/records/hourly)
    if ((type === 'all' || type === 'records' || type === 'hourly') && isPaginated && _rawDataLoadOffset < allDates.length) {
      var loadMoreBtn = document.getElementById('rawDataLoadMoreBtn');
      if (!loadMoreBtn) {
        loadMoreBtn = document.createElement('button');
        loadMoreBtn.id = 'rawDataLoadMoreBtn';
        loadMoreBtn.className = 'btn';
        loadMoreBtn.style.cssText = 'display:block;margin:12px auto;font-size:12px;padding:6px 20px';
        loadMoreBtn.textContent = '📂 加载更多 (' + (allDates.length - _rawDataLoadOffset) + ' 天剩余)';
        loadMoreBtn.addEventListener('click', function() {
          viewRawData(type); // same paginated type: offset>0 appends the next batch
        });
        content.parentNode.appendChild(loadMoreBtn);
      } else {
        loadMoreBtn.textContent = '📂 加载更多 (' + (allDates.length - _rawDataLoadOffset) + ' 天剩余)';
        loadMoreBtn.style.display = 'block';
      }
    } else {
      var existingBtn = document.getElementById('rawDataLoadMoreBtn');
      if (existingBtn) existingBtn.style.display = 'none';
    }

    // Interaction-dead-end fix: drill-down (category/software/hour) sets _rawDataFilter but only the
    // table view honors it — auto-switch to table view, toast the active filter, and keep a visible badge
    // (the badge also stays on top when the user toggles back to the pure JSON view).
    if (_rawDataFilter && _rawDataFilter.field && _rawDataFilter.value) {
      var _fldMap = {category:'分类', software:'软件', hour:'小时'};
      var _fldName = _fldMap[_rawDataFilter.field] || _rawDataFilter.field;
      _rawDataTableView = true;
      showToast('已按' + _fldName + '「' + _rawDataFilter.value + '」筛选，表格已显示明细');
      var _fb = document.getElementById('rawDataFilterBadge');
      if (!_fb) {
        _fb = document.createElement('div');
        _fb.id = 'rawDataFilterBadge';
        _fb.style.cssText = 'font-size:12px;color:var(--info-blue);background:rgba(var(--info-blue-rgb),.12);border:1px solid rgba(var(--info-blue-rgb),.35);border-radius:4px;padding:2px 8px;margin:4px 0';
        (content.parentNode || content).insertBefore(_fb, content);
      }
      _fb.textContent = '🔍 当前筛选：' + _fldName + ' = ' + _rawDataFilter.value;
    }
    // Apply the current view state (table vs raw JSON)
    var _vwc = document.getElementById('rawDataContent'), _vww = document.getElementById('rawDataTableWrap'), _vwb = document.getElementById('rawDataViewToggle');
    if (_rawDataTableView) {
      if (_vwc) _vwc.style.display = 'none';
      if (_vww) _vww.style.display = 'block';
      if (_vwb) _vwb.textContent = '📄 纯文本';
      renderRawDataTable();
    } else {
      if (_vwc) _vwc.style.display = 'block';
      if (_vww) _vww.style.display = 'none';
      if (_vwb) _vwb.textContent = '📊 表格';
    }
  } catch(e) {
    content.textContent = '加载失败: ' + (e.message || e);
  }
}
function closeRawData() {
  var o = document.getElementById('rawDataOverlay');
  if (o) o.style.display = 'none';
  _rawDataFilter = {field:'',value:''}; // Issue 1: Reset dashboard drill-down filter
  var _badge = document.getElementById('rawDataFilterBadge'); // remove persistent filter badge on close
  if (_badge) _badge.remove();
  // Reset to raw JSON view when closing
  _rawDataTableView = false;
  _rawDataLoadOffset = 0; // reset pagination for next open
  _rawDataCache = {}; // drop the in-memory pagination cache when the overlay closes
  _diaryRawDates = []; // reset diary-view anchor so a later delete can't target a stale date
  // Issue 2: Clear stale table body and head so old rows don't persist
  var tbody = document.getElementById('rawDataTableBody');
  var thead = document.getElementById('rawDataTableHead');
  if (tbody) tbody.innerHTML = '';
  if (thead) thead.innerHTML = '';
  var c = document.getElementById('rawDataContent'), w = document.getElementById('rawDataTableWrap');
  var b = document.getElementById('rawDataViewToggle');
  // Reset edit state
  var editArea = document.getElementById('rawDataEditArea');
  var saveBtn = document.getElementById('rawDataSaveBtn');
  var deleteBtn = document.getElementById('rawDataDeleteBtn');
  if (editArea) { editArea.style.display = 'none'; editArea.value = ''; }
  if (saveBtn) saveBtn.style.display = 'none';
  if (deleteBtn) deleteBtn.style.display = 'inline-block';
  if (c) c.style.display = 'block';
  if (w) w.style.display = 'none';
  if (b) { b.style.display = 'inline-block'; b.textContent = '📊 表格'; }
  _editDataType = null;
  _rawViewType = null;
  var loadMoreBtn = document.getElementById('rawDataLoadMoreBtn');
  if (loadMoreBtn) loadMoreBtn.remove(); // re-created fresh on next open so its 'load more' closure uses the correct type (avoids stale type closure bug)
}
let _rawDataTableView = false; // false = raw JSON, true = table view
let _rawDataLoadOffset = 0; // tracks how many dates have been loaded for pagination in viewRawData
let _rawDataCache = {}; // in-memory accumulated raw JSON per paginated type (all/records/hourly); avoids DOM round-trip on 'load more'
let _diaryRawDates = []; // dayKeys of diaries shown in the current diary raw view (deleteRawDataDiary anchor)
let _rawDataTableSortCol = -1, _rawDataTableSortAsc = true;
var _rawTableCache = { dataType: null, data: null }; // per-dataType cache: avoids re-fetching ALL rows from disk on sort/filter-only re-renders

function toggleRawDataView() {
  var c = document.getElementById('rawDataContent'), w = document.getElementById('rawDataTableWrap');
  var b = document.getElementById('rawDataViewToggle');
  if (!b) return;
  _rawDataTableView = !_rawDataTableView;
  if (_rawDataTableView) {
    // Switch to table view
    if (c) c.style.display = 'none';
    if (w) w.style.display = 'block';
    b.textContent = '📄 纯文本';
    renderRawDataTable();
  } else {
    // Switch to raw JSON view
    if (c) c.style.display = 'block';
    if (w) w.style.display = 'none';
    b.textContent = '📊 表格';
  }
}

// ── Edit summaries/diary data via editable textarea ──
async function editData(type) {
  if (type !== 'summary' && type !== 'diary') {
    showToast('⚠️ 暂不支持编辑 ' + type);
    return;
  }
  var dates = Array.from(_selectedDataDates);
  if (dates.length === 0) {
    // [Issue 2] Fall back to the dates actually shown in the current raw-data
    // overlay (_diaryRawDates for the diary view; backend date list for summary)
    // instead of dead-ending on the "select dates first" toast when the edit
    // action is triggered from the raw-data viewer (e.g. chart drill-down).
    if (type === 'diary' && _diaryRawDates && _diaryRawDates.length) {
      dates = _diaryRawDates.slice();
    } else {
      try {
        var _dR = await (window.api && window.api.cmd('get-data-dates'));
        dates = (_dR && _dR.dates) || [];
      } catch(e) { dates = []; }
    }
    if (dates.length === 0) {
      showToast('⚠️ 没有可编辑的日期数据');
      return;
    }
    showToast('💡 已使用当前视图中的 ' + dates.length + ' 个日期');
  }
  _editDataType = type;
  var overlay = document.getElementById('rawDataOverlay');
  var title = document.getElementById('rawDataTitle');
  var content = document.getElementById('rawDataContent');
  var editArea = document.getElementById('rawDataEditArea');
  var saveBtn = document.getElementById('rawDataSaveBtn');
  var toggleBtn = document.getElementById('rawDataViewToggle');
  var deleteBtn = document.getElementById('rawDataDeleteBtn');

  if (!overlay || !editArea) return;

  var t = type === 'summary' ? '编辑汇总 JSON' : '编辑日记 JSON';
  if (title) title.textContent = t;

  // Hide normal display, show edit area
  if (content) content.style.display = 'none';
  if (toggleBtn) toggleBtn.style.display = 'none';
  if (deleteBtn) deleteBtn.style.display = 'none';
  editArea.style.display = 'block';
  if (saveBtn) saveBtn.style.display = 'inline-block';

  overlay.style.display = 'flex';
  editArea.value = '加载中...';
  editArea.disabled = true;

  try {
    var loadedData = {};
    for (var i = 0; i < dates.length; i++) {
      var dk = dates[i];
      if (type === 'summary') {
        var r = await window.api.cmd('get-summaries', { dayKey: dk });
        loadedData[dk] = (r && r.summaries) || [];
      } else {
        var r = await window.api.cmd('get-diary', { dayKey: dk });
        loadedData[dk] = (r && r.diary) || null;
      }
    }
    editArea.value = JSON.stringify(loadedData, null, 2);
    editArea.disabled = false;
  } catch(e) {
    // Re-enable the textarea so the partial content stays editable and the
    // editor is not left permanently disabled with no retry affordance.
    editArea.value = '加载失败: ' + (e.message || e);
    editArea.disabled = false;
  }
}

async function saveEditedData() {
  var editArea = document.getElementById('rawDataEditArea');
  var type = _editDataType;
  if (!editArea || !type) return;

  try {
    // If the editor shows the load-failure placeholder, refuse to save with a
    // dedicated toast instead of the misleading 'JSON 格式错误'.
    if ((editArea.value || '').indexOf('加载失败') === 0) {
      showToast('❌ 数据加载失败，无法保存');
      return;
    }
    var data = JSON.parse(editArea.value);
    // Only summary is array-typed (save-summaries requires an array); diary/others save as object.
    // The records/hourly dead branches are removed — no UI button invokes them, and there is no records save IPC.
    var saveCmd = type === 'summary' ? 'save-summaries' : 'save-diary';

    for (var dk in data) {
      if (Object.prototype.hasOwnProperty.call(data, dk)) {
        var r = await window.api.cmd(saveCmd, { dayKey: dk, data: data[dk] });
        if (!r || !r.ok) {
          showToast('❌ 保存 ' + dk + ' 失败: ' + ((r && r.reason) || '未知错误'));
          return;
        }
      }
    }
    // Refresh dashboard/heatmap/timeline caches from disk so edited data shows immediately
    try {
      var sumR = await window.api.cmd('get-summaries');
      if (sumR && Array.isArray(sumR.summaries)) {
        allSummaries = sumR.summaries;
        _allSummariesRev = sumR.summaries.slice().reverse();
        _summariesRevGen++;
        if (activeTab === 'dynamic') { renderHeatmap(); renderTimeline(); }
      }
    } catch(e) {}
    showToast('✅ 保存成功');
    closeRawData();
  } catch(e) {
    showToast('❌ JSON 格式错误: ' + e.message);
  }
}

// ── Restore points ──
async function loadRestorePoints() {
  var list = document.getElementById('restorePointsList');
  if (!list) return;
  // Issue 5: Inject restore controls bar (strategy, date range, type filters) once
  if (!document.getElementById('restoreControlsBar')) {
    var controlsBar = document.createElement('div');
    controlsBar.id = 'restoreControlsBar';
    controlsBar.style.cssText = 'display:flex;align-items:center;gap:6px;padding:6px 0;flex-wrap:wrap;border-bottom:1px solid var(--ov-a06);margin-bottom:6px';
    controlsBar.appendChild(_el('span',{style:'font-size:11px;color:var(--dim)',children:['策略:']}));
    controlsBar.appendChild(_el('select',{id:'restoreStrategy',style:'font-size:11px;background:var(--ov-a08);border:1px solid var(--ov-a12);border-radius:4px;color:var(--text-body);padding:2px 6px',children:[
      _el('option',{value:'skip',children:['跳过重复']}),
      _el('option',{value:'overwrite',selected:'',children:['覆盖']}),
      _el('option',{value:'merge',children:['合并']})
    ]}));
    controlsBar.appendChild(_el('span',{style:'font-size:11px;color:var(--dim)',children:['日期:']}));
    controlsBar.appendChild(createDateRangePicker('restoreDateStart', 'restoreDateEnd'));
    var _restoreCk = function(id,title,txt){return _el('label',{style:'font-size:11px;color:var(--dim);display:inline-flex;align-items:center;gap:2px',title:title,children:[_el('input',{type:'checkbox',id:id,checked:''}),txt]});};
    controlsBar.appendChild(_restoreCk('restoreFilterScreenshots','包含截图','截图'));
    controlsBar.appendChild(_restoreCk('restoreFilterSummaries','包含汇总','汇总'));
    controlsBar.appendChild(_restoreCk('restoreFilterDiaries','包含日记','日记'));
    list.parentNode.insertBefore(controlsBar, list);
  }
  // [restore-gap] Local recovery copies section — a sibling of the points list so the
  // list.textContent='' reset below never clears it. Filled by loadRecoverableCopies().
  if (!document.getElementById('restoreRecoverableWrap')) {
    var rcWrap = document.createElement('div');
    rcWrap.id = 'restoreRecoverableWrap';
    rcWrap.style.cssText = 'margin-top:10px;border-top:1px solid var(--ov-a06);padding-top:8px';
    list.parentNode.insertBefore(rcWrap, list.nextSibling);
  }
  loadRecoverableCopies();
  list.textContent = '';
  var loadingMsg = document.createElement('span');
  loadingMsg.style.color = 'var(--dim)';
  loadingMsg.textContent = '加载中...';
  list.appendChild(loadingMsg);
  try {
    var r = await window.api.cmd('get-restore-points');
    if (!r || !r.points || !r.points.length) {
      list.textContent = '';
      var emptyMsg = document.createElement('span');
      emptyMsg.style.color = 'var(--dim)';
      emptyMsg.textContent = '没有可用的恢复点。请先设置备份目录并进行备份。';
      list.appendChild(emptyMsg);
      return;
    }
    list.textContent = '';
    for (var i = 0; i < r.points.length; i++) {
      (function(point) {
        var sizeStr = _formatBytes(point.size);
        var item = document.createElement('div');
        item.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border-radius:6px;background:var(--ov-a04);margin-bottom:4px';

        var label = document.createElement('span');
        label.textContent='';label.appendChild(_el('strong',{children:[point.label]}));label.appendChild(document.createTextNode(' · ' + point.fileCount + ' 文件 · ' + sizeStr));

        var btn = document.createElement('button');
        btn.className = 'btn';
        btn.style.cssText = 'font-size:11px;padding:3px 10px;border-color:var(--accent);color:var(--accent)';
        btn.textContent = '恢复';
        btn.addEventListener('click', function() { restoreFromPoint(point); });

        // [+view] '浏览' — inspect the backup/restore point's actual contents (dates/hours/
        // data.json/PNG counts) before restoring, instead of restoring blindly or opening the dir.
        // Standalone *.enc.zip single-file points are excluded (browse reads a directory).
        if ((point.sessionDir || '').indexOf('.enc.zip') === -1) {
          var btnBrowse = document.createElement('button');
          btnBrowse.className = 'btn';
          btnBrowse.style.cssText = 'font-size:11px;padding:3px 10px;margin-left:6px;border-color:var(--dim);color:var(--dim)';
          btnBrowse.textContent = '浏览';
          btnBrowse.addEventListener('click', function() {
            (async function() {
              var st = document.getElementById('dataMgmtStatus');
              if (st) { st.textContent = '⏳ 扫描备份内容...'; st.style.display = 'block'; st.style.color = ''; }
              try {
                var br = await window.api.cmd('browse-backup-dir', { dirPath: point.sessionDir });
                if (!br || !br.ok) {
                  if (st) { st.textContent = '❌ 浏览失败: ' + ((br && br.reason) || '未知'); st.style.color = 'var(--danger)'; st.style.display = 'block'; }
                  return;
                }
                var rows = ['📂 备份内容 — ' + point.label];
                if (br.summary) {
                  var s = br.summary;
                  rows.push('共 ' + s.totalFiles + ' 文件 · 截图 ' + (s.byType ? s.byType.screenshots : '?') + ' · data.json ' + (s.byType ? s.byType.dataJson : '?') + ' · 汇总 ' + (s.byType ? s.byType.summaries : '?') + ' · 日记 ' + (s.byType ? s.byType.diaries : '?'));
                }
                var n = 0;
                for (var di = 0; di < (br.dates || []).length && n < 200; di++) {
                  var d = br.dates[di];
                  rows.push('  ' + d.date + ': ' + d.hourCount + ' 小时 · ' + d.screenshotCount + ' 截图 · data.json ' + d.dataJsonCount);
                  n++;
                }
                for (var hi = 0; hi < (br.hours || []).length && n < 400; hi++) {
                  var h = br.hours[hi];
                  rows.push('    ' + h.hour + ': ' + h.pngCount + ' PNG' + (h.hasDataJson ? ' + data.json' : ''));
                  n++;
                }
                if (br.files) {
                  rows.push('汇总 JSON: ' + ((br.files.summaries && br.files.summaries.length) ? br.files.summaries.join(', ') : '(无)'));
                  rows.push('日记 JSON: ' + ((br.files.diaries && br.files.diaries.length) ? br.files.diaries.join(', ') : '(无)'));
                }
                if (st) {
                  st.textContent = '';
                  st.style.display = 'block';
                  st.style.color = 'var(--work)';
                  var detailDiv = document.createElement('div');
                  detailDiv.style.cssText = 'font-size:11px;line-height:1.7;white-space:pre-wrap;max-height:300px;overflow-y:auto;margin-top:4px';
                  detailDiv.textContent = rows.join('\n');
                  st.appendChild(detailDiv);
                }
              } catch(e) {
                if (st) { st.textContent = '❌ 浏览失败: ' + (e.message || e); st.style.color = 'var(--danger)'; st.style.display = 'block'; }
              }
            })();
          });
          item.appendChild(btnBrowse);
        }
        // [+files] '文件级恢复' — restore only specific backup files (picked via file dialog) for the
        // date chosen in the restore controls bar; delegates to window.restoreBackupFiles (restore-backup-files)
        var btnFile = document.createElement('button');
        btnFile.className = 'btn';
        btnFile.style.cssText = 'font-size:11px;padding:3px 10px;margin-left:6px;border-color:var(--warn);color:var(--warn)';
        btnFile.textContent = '📂 文件级恢复';
        btnFile.addEventListener('click', function() { window.restoreBackupFiles(); });
        item.appendChild(btnFile);

        item.appendChild(label);
        item.appendChild(btn);
        list.appendChild(item);
      })(r.points[i]);
    }
  } catch(e) {
    list.textContent = '';
    var errMsg = document.createElement('span');
    errMsg.style.color = 'var(--danger)';
    errMsg.textContent = '加载失败: ' + DOMPurify.sanitize(e.message || e,{ALLOWED_TAGS:[]});
    list.appendChild(errMsg);
  }
}

// [restore-gap] Surface appendRec's local recovery copies (.bak.*/.overflow.*) — the
// pre-truncation / corrupt-content records sweepDataArtifacts keeps for
// CLEANUP_RETENTION_DAYS but that no backup copy loop captures and no other UI lists.
// Rendered into the sibling #restoreRecoverableWrap so the points-list reset doesn't clear it.
async function loadRecoverableCopies() {
  var wrap = document.getElementById('restoreRecoverableWrap');
  if (!wrap) return;
  wrap.textContent = '';
  var rr;
  try { rr = await window.api.cmd('get-recoverable-copies', {}); } catch(e) { wrap.style.display = 'none'; return; }
  if (!rr || !rr.ok || !rr.copies || !rr.copies.length) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';
  var head = document.createElement('div');
  head.style.cssText = 'font-size:12px;color:var(--warn);margin-bottom:6px';
  head.textContent = '💾 本地可恢复副本（截断/损坏前的 data.json 记录，尚未被任何备份捕获）— ' + rr.copies.length + ' 个';
  wrap.appendChild(head);
  rr.copies.forEach(function(c) {
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;background:var(--ov-a04);margin-bottom:4px';
    var info = document.createElement('span');
    info.style.cssText = 'font-size:11px;color:var(--text-body);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    info.title = c.path;
    info.textContent = (c.date || '') + ' · ' + (c.kind === 'bak' ? '损坏前' : '超限截断前') + ' · ' + c.records + ' 条记录（当前 ' + c.currentRecords + '）· ' + _formatBytes(c.size) + (c.compare ? ' · ' + c.compare : '');
    var btn = document.createElement('button');
    btn.className = 'btn';
    btn.style.cssText = 'font-size:11px;padding:3px 10px;border-color:var(--accent);color:var(--accent)';
    btn.textContent = '恢复为 data.json';
    btn.addEventListener('click', function() { restoreRecoverableCopy(c); });
    row.appendChild(info);
    row.appendChild(btn);
    wrap.appendChild(row);
  });
}
// [restore-gap] Promote a listed recovery copy back to its date's data.json (delegates to
// the restore-recoverable-copy IPC, which validates the path stays under the data root).
async function restoreRecoverableCopy(c) {
  var st = document.getElementById('dataMgmtStatus');
  if (st) { st.textContent = '⏳ 恢复 ' + (c.date || '') + ' 的副本到 data.json ...'; st.style.display = 'block'; st.style.color = ''; }
  var res;
  try { res = await window.api.cmd('restore-recoverable-copy', { path: c.path }); } catch(e) { res = { ok: false, reason: e.message || String(e) }; }
  if (st) {
    st.style.display = 'block';
    if (res && res.ok) { st.textContent = '✅ 已恢复 ' + res.records + ' 条记录到 ' + (c.date || '') + ' 的 data.json'; st.style.color = 'var(--work)'; }
    else { st.textContent = '❌ 恢复失败: ' + ((res && res.reason) || '未知'); st.style.color = 'var(--danger)'; }
  }
}

async function restoreFromPoint(point) {
  // Issue 5: Read import options from controls instead of hardcoded values
  var strategy = (document.getElementById('restoreStrategy')||{}).value || 'overwrite';
  var dateStart = (document.getElementById('restoreDateStart')||{}).value || '';
  var dateEnd = (document.getElementById('restoreDateEnd')||{}).value || '';
  var filterScreenshots = (document.getElementById('restoreFilterScreenshots')||{}).checked !== false;
  var filterSummaries = (document.getElementById('restoreFilterSummaries')||{}).checked !== false;
  var filterDiaries = (document.getElementById('restoreFilterDiaries')||{}).checked !== false;

  // Preview before restore: show expected impact
  var previewInfo = '';
  try {
    var previewR = await window.api.cmd('preview-import-dir', {
      dirPath: point.sessionDir,
      strategy: strategy,
      dateStart: dateStart || undefined,
      dateEnd: dateEnd || undefined
    });
    if (previewR && previewR.ok && previewR.summary) {
      var s = previewR.summary;
      previewInfo = s.totalFiles + ' 文件 (新增 ' + (s.byAction?.['新增']||0) + ', 跳过 ' + (s.byAction?.['跳过']||0) + ')';
      showToast('🔍 预览: ' + previewInfo);
    }
  } catch(e) { /* preview best-effort */ }

  if (!confirm('确认从恢复点 "' + point.label + '" 恢复数据？' + (previewInfo ? '\n' + previewInfo : ''))) return;
  try {
    // Decide encrypted-vs-plain with real facts, not a path substring:
    //  1) standalone single-file restore points (sessionDir IS a *.enc.zip file), or
    //  2) backup encryption is currently enabled → the session is stored as <sessionDir>.enc.zip
    //     (backup-data removes the plaintext dir when encrypt is on), so route through
    //     restore-encrypted-backup, which locates the sibling <sessionDir>.enc.zip, detects
    //     plain-vs-SSAE zips via the magic header, and errors clearly if nothing is found.
    var isEncrypted = (point.sessionDir || '').indexOf('.enc.zip') !== -1;
    if (!isEncrypted) {
      try {
        var _backupCfg = await window.api.cmd('get-backup-config');
        if (_backupCfg && _backupCfg.encrypt) isEncrypted = true;
      } catch (e) { /* best-effort: fall back to plaintext import */ }
    }
    var r;
    if (isEncrypted) {
      r = await window.api.cmd('restore-encrypted-backup', {
        dirPath: point.sessionDir,
        filterScreenshots: filterScreenshots,
        filterSummaries: filterSummaries,
        filterDiaries: filterDiaries,
        strategy: strategy,
        dateStart: dateStart || undefined,
        dateEnd: dateEnd || undefined
      });
    } else {
      // Plain directory backup: use import-date-data-from-dir with dirPath and user-selected strategy/filters
      r = await window.api.cmd('import-date-data-from-dir', {
        dirPath: point.sessionDir,
        filterScreenshots: filterScreenshots,
        filterSummaries: filterSummaries,
        filterDiaries: filterDiaries,
        strategy: strategy,
        dateStart: dateStart || undefined,
        dateEnd: dateEnd || undefined
      });
    }
    if (r && r.ok) {
      var _keyNotice = (r.summary && r.summary.apiKeyNotIncluded) ? ' ⚠️ API Key 未包含在备份中 — 恢复后请重新输入' : '';
      // R16：从还原点恢复也展示 lockedRejected 引导（与独立按钮 restoreEncryptedBackup 一致——
      // 否则锁定被拒的日志详情被静默跳过且无『请先解锁』提示，形成交互死路）
      var _lockNotice = (r.summary && r.summary.lockedRejected) ? ' ⚠️ ' + r.summary.lockedRejected + ' 个日志详情文件因目录加密锁定未解锁而跳过——请先在隐私设置解锁后重试' : '';
      showToast('✅ 从 "' + point.label + '" 恢复成功！' + (r.summary ? ' (' + r.summary.succeeded + ' 文件)' : '') + _keyNotice + _lockNotice);
      var _rst = document.getElementById('dataMgmtStatus');
      if (_rst) { _rst.textContent = '✅ 恢复完成' + (r.summary ? ' (' + r.summary.succeeded + ' 文件)' : '') + _keyNotice + _lockNotice; _rst.style.color = 'var(--work)'; _autoClearDms(); }
      loadRestorePoints();
    } else {
      showToast('❌ 恢复失败: ' + ((r && r.reason) || '未知错误'));
      var _rst2 = document.getElementById('dataMgmtStatus');
      if (_rst2) { _rst2.textContent = '❌ 恢复失败'; _rst2.style.color = 'var(--danger)'; _autoClearDms(); }
    }
  } catch(e) {
    showToast('❌ 恢复失败: ' + (e.message || e));
    var _rst3 = document.getElementById('dataMgmtStatus');
    if (_rst3) { _rst3.textContent = '❌ 恢复失败'; _rst3.style.color = 'var(--danger)'; _autoClearDms(); }
  }
}

async function renderRawDataTable(useCache) {
  var tbody = document.getElementById('rawDataTableBody');
  var thead = document.getElementById('rawDataTableHead');
  if (!tbody || !thead) return;
  // Dynamic columns based on current data type context
  var dataType = _editDataType || _rawViewType || 'summary';
  var cols;
  if (dataType === 'diary') {
    cols = [
      { key: 'date',       label: '日期' },
      { key: 'summary',    label: '简短总结' },
      { key: 'top3',       label: '三件最重要的事' },
      { key: 'highlights', label: '高光时刻' },
      { key: 'todos',      label: '遗漏待办' },
    ];
  } else if (dataType === 'records') {
    cols = [
      { key: 'time',     label: '时间' },
      { key: 'activity', label: '活动描述' },
      { key: 'category', label: '分类' },
    ];
  } else if (dataType === 'hourly') {
    // Hourly view: aggregate rows from result.hours into {hour, count}
    cols = [
      { key: 'hour',  label: '小时' },
      { key: 'count', label: '条数' },
    ];
  } else if (dataType === 'all') {
    // 'All' view: combined summaries + records + diary + hourly rows with a type
    // column, so the table mirrors what the raw JSON pane shows for 'all'.
    cols = [
      { key: 'type',    label: '类型' },
      { key: 'date',    label: '日期' },
      { key: 'content', label: '内容' },
    ];
  } else {
    // Default: summary mode
    cols = [
      { key: 'block',       label: 'Block' },
      { key: 'timeRange',   label: '时间' },
      { key: 'project',     label: '项目' },
      { key: 'category',    label: '分类' },
      { key: 'description', label: '描述' },
      { key: 'software',    label: '软件' },
      { key: 'recordCount', label: '截图数' },
    ];
  }
  // Load appropriate data based on type
  var data = [];
  if (useCache && _rawTableCache.dataType === dataType && _rawTableCache.data !== null) {
    data = _rawTableCache.data.slice(); // sort/filter-only re-render: reuse cached rows, zero IPC round-trips
  } else {
  if (dataType === 'diary') {
    try {
      // Load diary data via IPC, batched in chunks for efficiency
      var diaryDatesR = await window.api.cmd('get-diary-dates');
      var diaryDateList = (diaryDatesR && diaryDatesR.dates) || [];
      var diaryFetched = await _fetchAllByDate('diary', diaryDateList);
      Object.keys(diaryFetched.diaries).forEach(function(dk) {
        var entry = diaryFetched.diaries[dk];
        data.push({
          date: dk,
          summary: entry.summary || '',
          top3: (entry.top3 || []).join('; '),
          highlights: (entry.highlights || []).join('; '),
          todos: (entry.todos || []).join('; '),
        });
      });
    } catch(e) { console.warn('[renderRawDataTable] diary data load failed', e); }
  } else if (dataType === 'records') {
    try {
      // Load records data via IPC, batched in chunks for efficiency
      var recDatesR = await window.api.cmd('get-data-dates');
      var recDateList = (recDatesR && recDatesR.dates) || [];
      var recordsFetched = await _fetchAllByDate('records', recDateList);
      Object.keys(recordsFetched.records).forEach(function(dk) {
        recordsFetched.records[dk].forEach(function(rec) {
          data.push({
            time: rec.time || rec._time || dk,
            activity: rec.activity || rec.text || '',
            category: rec.category || '',
          });
        });
      });
    } catch(e) { console.warn('[renderRawDataTable] records data load failed', e); }
  } else if (dataType === 'hourly') {
    // Hourly view: records are fetched+grouped by _hourDir in _fetchAllByDate
    // ('hours'), then aggregated to one {hour, count} row per hour bucket.
    try {
      var hrDatesR = await window.api.cmd('get-data-dates');
      var hrDateList = (hrDatesR && hrDatesR.dates) || [];
      var hoursFetched = await _fetchAllByDate('hourly', hrDateList);
      var hourCounts = {};
      Object.keys(hoursFetched.hours).forEach(function(dk) {
        var byHour = hoursFetched.hours[dk];
        Object.keys(byHour).forEach(function(hDir) {
          hourCounts[hDir] = (hourCounts[hDir] || 0) + byHour[hDir].length;
        });
      });
      Object.keys(hourCounts).forEach(function(hDir) {
        data.push({ hour: hDir, count: hourCounts[hDir] });
      });
    } catch(e) { console.warn('[renderRawDataTable] hourly data load failed', e); }
  } else if (dataType === 'all') {
    // Combined 'all' view: one row per summary block / record / diary / hour bucket,
    // with a 'type' column so the table matches the raw JSON (viewRawData('all')).
    try {
      var allDatesR = await window.api.cmd('get-data-dates');
      var allDateList = (allDatesR && allDatesR.dates) || [];
      // Single _fetchAllByDate('all') call: each date's get-date-records IPC runs
      // once, and both the 记录 and 小时 consumers share the fetched records/hours.
      var allData = await _fetchAllByDate('all', allDateList);
      Object.keys(allData.summaries).forEach(function(dk) {
        (allData.summaries[dk] || []).forEach(function(blk) {
          data.push({ type: '汇总', date: dk, content: blk.description || blk.project || blk.block || '' });
        });
      });
      Object.keys(allData.records).forEach(function(dk) {
        (allData.records[dk] || []).forEach(function(rec) {
          data.push({ type: '记录', date: dk, content: rec.activity || rec.text || '' });
        });
      });
      Object.keys(allData.diaries).forEach(function(dk) {
        data.push({ type: '日记', date: dk, content: allData.diaries[dk].summary || '' });
      });
      Object.keys(allData.hours).forEach(function(dk) {
        var byHour = allData.hours[dk];
        Object.keys(byHour).forEach(function(hDir) {
          data.push({ type: '小时', date: dk, content: hDir + ' (' + byHour[hDir].length + ' 条)' });
        });
      });
    } catch(e) { console.warn('[renderRawDataTable] all data load failed', e); }
  } else {
    // Summary mode: do NOT rely on the window-limited allSummaries cache.
    // Iterate the merged date list and fetch each date via IPC, chunked like
    // the diary/records branches above.
    try {
      var summDatesR = await window.api.cmd('get-data-dates');
      var summDateList = (summDatesR && summDatesR.dates) || [];
      var summaryFetched = await _fetchAllByDate('summary', summDateList);
      Object.keys(summaryFetched.summaries).forEach(function(dk) {
        data = data.concat(summaryFetched.summaries[dk]);
      });
    } catch(e) { console.warn('[renderRawDataTable] summary data load failed', e); }
  }
    _rawTableCache.dataType = dataType;
    _rawTableCache.data = data.slice();
  }
  // Issue 1+3: Apply raw data filter (set by dashboard chart clicks or category dropdown)
  if (_rawDataFilter && _rawDataFilter.field && _rawDataFilter.value) {
    var _fv = _rawDataFilter.value;
    if (dataType === 'diary') {
      data = data.filter(function(s){ return s.date && s.date.indexOf(_fv) !== -1; });
    } else if (dataType === 'records') {
      data = data.filter(function(s){ return (_fv === '' || (s.time||'').indexOf(_fv) !== -1); });
    } else if (dataType === 'hourly') {
      data = data.filter(function(s){ return (s.hour||'').indexOf(_fv) !== -1; });
    } else if (dataType === 'all') {
      data = data.filter(function(s){ return (s.type||'').indexOf(_fv) !== -1 || (s.date||'').indexOf(_fv) !== -1 || (s.content||'').indexOf(_fv) !== -1; });
    } else {
      if (_rawDataFilter.field === 'category') {
        data = data.filter(function(s){ return s.category === _fv; });
      } else if (_rawDataFilter.field === 'software') {
        data = data.filter(function(s){ return (s.software||[]).some(function(sw){ return typeof sw === 'string' && sw.indexOf(_fv) !== -1; }); });
      } else if (_rawDataFilter.field === 'hour') {
        data = data.filter(function(s){ return (s.timeRange||s.block||'').indexOf(_fv) !== -1; });
      }
    }
  }
  if (!data.length) {
    tbody.textContent='';tbody.appendChild(_el('tr',{children:[_el('td',{style:'color:var(--dim);padding:20px;text-align:center',children:['无数据，请先加载动态页面']})]}));
    thead.innerHTML = '';
    return;
  }
  // Build table headers (sortable)
  var sorted = data.slice();
  if (_rawDataTableSortCol >= 0 && _rawDataTableSortCol < cols.length) {
    var col = cols[_rawDataTableSortCol];
    sorted.sort(function(a, b) {
      var va = a[col.key], vb = b[col.key];
      if (col.key === 'recordCount' || col.key === 'count') {
        va = Number(va) || 0; vb = Number(vb) || 0;
      } else {
        va = String(va || ''); vb = String(vb || '');
      }
      return _rawDataTableSortAsc ? (va > vb ? 1 : va < vb ? -1 : 0) : (va < vb ? 1 : va > vb ? -1 : 0);
    });
  }
  // Render header
  thead.innerHTML = '';
  var tr = document.createElement('tr');
  cols.forEach(function(col, idx) {
    var th = document.createElement('th');
    th.style.cssText = 'padding:6px 8px;text-align:left;border-bottom:1px solid var(--ov-a1);cursor:pointer;white-space:nowrap;user-select:none;font-size:11px';
    th.textContent = col.label + (_rawDataTableSortCol === idx ? (_rawDataTableSortAsc ? ' ▲' : ' ▼') : '');
    th.addEventListener('click', function() {
      if (_rawDataTableSortCol === idx) {
        _rawDataTableSortAsc = !_rawDataTableSortAsc;
      } else {
        _rawDataTableSortCol = idx;
        _rawDataTableSortAsc = true;
      }
      renderRawDataTable(true); // re-sort cached rows in place; skip the full IPC re-fetch
    });
    tr.appendChild(th);
  });
  thead.appendChild(tr);
  // Render body
  tbody.innerHTML = '';
  sorted.forEach(function(s) {
    var tr2 = document.createElement('tr');
    tr2.style.cssText = 'border-bottom:1px solid var(--ov-a04)';
    tr2.addEventListener('mouseenter', function() { tr2.style.background = 'var(--ov-a04)'; });
    tr2.addEventListener('mouseleave', function() { tr2.style.background = ''; });
    var vals;
    if (dataType === 'diary') {
      var summary = s.summary || '';
      if (summary.length > TRUNC_SNIPPET_80) summary = summary.substring(0, TRUNC_SNIPPET_80) + '...';
      vals = [s.date || '-', summary, (s.top3 || '').substring(0, TRUNC_SNIPPET_120), (s.highlights || '').substring(0, TRUNC_SNIPPET_120), (s.todos || '').substring(0, TRUNC_SNIPPET_120)];
    } else if (dataType === 'records') {
      var activity = s.activity || '';
      if (activity.length > TRUNC_SNIPPET_100) activity = activity.substring(0, TRUNC_SNIPPET_100) + '...';
      vals = [s.time || '-', activity, s.category || '-'];
    } else if (dataType === 'hourly') {
      vals = [s.hour || '-', String(s.count ?? '-')];
    } else if (dataType === 'all') {
      var allContent = s.content || '';
      if (allContent.length > TRUNC_SNIPPET_120) allContent = allContent.substring(0, TRUNC_SNIPPET_120) + '...';
      vals = [s.type || '-', s.date || '-', allContent];
    } else {
      var swText = (s.software && s.software.length) ? s.software.join(', ') : '-';
      var desc = s.description || '';
      if (desc.length > TRUNC_SNIPPET_80) desc = desc.substring(0, TRUNC_SNIPPET_80) + '...';
      vals = [s.block || '-', s.timeRange || '-', s.project || '-', s.category || '-',
       desc, swText, String(s.recordCount ?? '-')];
    }
    vals.forEach(function(val) {
      var td = document.createElement('td');
      td.style.cssText = 'padding:4px 8px;font-size:11px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      td.textContent = val;
      td.title = val;
      td.addEventListener('click', function() {
        if (this.style.whiteSpace === 'normal') { this.style.whiteSpace = 'nowrap'; this.style.maxWidth = '200px'; }
        else { this.style.whiteSpace = 'normal'; this.style.maxWidth = '400px'; }
      });
      tr2.appendChild(td);
    });
    tbody.appendChild(tr2);
  });
  // Update title to show count
  var title = document.getElementById('rawDataTitle');
  var typeLabel = dataType === 'diary' ? '日记' : dataType === 'records' ? '活动记录' : dataType === 'hourly' ? '小时数据' : dataType === 'all' ? '全部' : '汇总';
  if (title) title.textContent = typeLabel + '数据 · ' + sorted.length + ' 条';
}
async function deleteRawDataDiary(dataType) {
  // data-click="deleteRawDataDiary" is invoked bare, so dataType is actually
  // the click Event. Only accept explicit string types; anything else is a
  // diary deletion (the only raw view that still shows the delete button).
  var effectiveType = (typeof dataType === 'string' && (dataType === 'summary' || dataType === 'records')) ? dataType : 'diary';
  if (effectiveType === 'diary' && _rawViewType === 'diary' && _diaryRawDates) {
    // Delete the diary the user is actually viewing in the raw overlay, never TODAY's by default.
    if (_diaryRawDates.length === 1) {
      _performRawDiaryDelete(_diaryRawDates[0], 'diary');
    } else if (_diaryRawDates.length > 1) {
      // The JSON aggregates several diaries — require the exact dayKey up front.
      // Electron renderer 无 window.prompt：走轻量 overlay 输入 YYYY-MM-DD（同 kanbanPrompt 模式）。
      diaryDeletePromptOpen();
    } else {
      showToast('❌ 当前日记视图没有可删除的日记');
    }
    return;
  }
  // Not opened from the diary raw view (summary/records path): keep legacy behavior.
  _performRawDiaryDelete((activeTab === 'diary' && calSelected) ? calSelected : todayStr(), effectiveType);
}

// 日记 JSON 多日期视图删除（Electron 无 window.prompt，复用 kanban-prompt overlay 输入日期）
function diaryDeletePromptOpen() {
  var box = $('diaryDeletePrompt');
  var hint = $('diaryDeletePromptHint');
  var input = $('diaryDeletePromptInput');
  if (!box || !input) return;
  if (hint) hint.textContent = '当前「日记 JSON」视图含 ' + _diaryRawDates.length + ' 个日期日记：' + _diaryRawDates.join('、') + '。输入要删除的日期（YYYY-MM-DD）';
  input.value = '';
  box.classList.add('open');
  setTimeout(function () { input.focus(); }, 30);
}
function diaryDeletePromptClose() {
  var box = $('diaryDeletePrompt');
  if (box) box.classList.remove('open');
}
function diaryDeletePromptConfirm() {
  var input = $('diaryDeletePromptInput');
  if (!input) return;
  var pick = String(input.value || '').trim();
  if (!pick || _diaryRawDates.indexOf(pick) === -1) { showToast('❌ 已取消：日期不在当前日记视图中'); return; }
  diaryDeletePromptClose();
  _performRawDiaryDelete(pick, 'diary');
}
async function _performRawDiaryDelete(dayKey, effectiveType) {
  var typeLabel = effectiveType === 'summary' ? '汇总' : effectiveType === 'records' ? '记录' : '日记';
  if (!confirm('确认删除 ' + dayKey + ' 的' + typeLabel + '?')) return;
  try {
    var r;
    if (effectiveType === 'diary' || !effectiveType) { r = await window.api.cmd('delete-date-files', { dayKey: dayKey }); }
    else { r = await window.api.cmd('delete-date-files', { dayKey: dayKey, type: effectiveType }); }
    if (r && r.ok) {
      showToast('✅ ' + typeLabel + '已删除');
      closeRawData();
    } else {
      showToast('❌ 删除失败: ' + ((r && r.reason) || '未知'));
    }
  } catch(e) {
    showToast('❌ 删除失败: ' + e.message);
  }
}
function closeScPreview() {
  var o = document.getElementById('scPreviewOverlay');
  if (o) o.style.display = 'none';
  var grid = document.getElementById('scPreviewGrid');
  if (grid) { grid.textContent=''; grid.appendChild(_el('div',{className:'empty',style:'padding:20px;text-align:center;color:var(--dim)',children:['选择日期查看截图...']})); }
  var date = document.getElementById('scPreviewDate');
  if (date) date.textContent = '';
  // Restore gallery overlay when returning from showGalleryAnalysis
  if (window._scPreviewIsFromGallery) {
    window._scPreviewIsFromGallery = false;
    var galOv = document.getElementById('galleryOverlay');
    if (galOv) galOv.style.display = 'flex';
  }
}

// ── Path safety: validate screenshot paths are within known root ──
function _isSafeImagePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  // Decode %XX repeatedly until stable so double-encoded traversal like
  // %252e%252e%252f (which survives a single decode and hides literal '..')
  // cannot smuggle a parent-directory reference past the checks below. The
  // loop stops on an undecodable sequence (e.g. a literal '%' in a filename)
  // and keeps the last stable form.
  var decoded = filePath;
  for (var _d = 0; _d < 10; _d++) {
    var _prevDec = decoded;
    try { decoded = decodeURIComponent(decoded); } catch (e) { break; }
    if (decoded === _prevDec) break;
  }
  // Normalize separators
  var normalized = decoded.replace(/\\/g, '/');
  // Accept file:/// URLs (main-process E.toFileUrl output, used by get-screenshots).
  // The URL-encoded payload was already fully decoded by the loop above, so
  // just strip the scheme prefix and re-validate the decoded path below.
  if (/^file:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^file:\/\/\//i, '');
    // pathToFileURL() emits file:///D:/... (a leading slash before the Windows
    // drive letter). Strip it so the drive-prefix and root-prefix checks below
    // match; otherwise every legit file:/// screenshot URL is rejected.
    if (normalized.charAt(0) === '/' && /^\/[a-zA-Z]:\//.test(normalized)) normalized = normalized.substring(1);
    normalized = normalized.replace(/\\/g, '/');
  }
  // Block path traversal sequences (evaluated on the fully-decoded value)
  if (normalized.indexOf('..') !== -1) return false;
  // Must be an absolute path (drive letter on Windows, or leading / on POSIX)
  if (!/^[a-zA-Z]:[/]/.test(normalized) && normalized[0] !== '/') return false;
  // Verify the path starts with the known screenshot root, using a trailing
  // separator to prevent partial-directory-name bypass (e.g. root
  // "/screenshots" vs malicious "/screenshots2/file.png"). This check runs
  // unconditionally: _screenshotRootPath may be empty during a pre-loadConfig
  // race, so fall back to the eagerly-fetched default root (_defaultRootPath);
  // if that is also unknown, reject rather than skip the containment check.
  var _root = (_screenshotRootPath || _defaultRootPath || '').replace(/\\/g, '/');
  if (!_root) return false;
  var _rootSep = _root.replace(/\/+$/, '').toLowerCase() + '/';
  if (normalized.toLowerCase().indexOf(_rootSep) !== 0) return false;
  return true;
}

// ── Data management: open thumbnail preview for selected dates ──
var _scPreviewDates = null;  // full selected-date list for ◀ ▶ multi-day stepping
var _scPreviewIdx = 0;       // current index within _scPreviewDates
async function openDataThumbnails() {
  var selectedDates = [];
  // Read from the global _selectedDataDates Set used by the chip-based date grid
  if (typeof _selectedDataDates !== 'undefined' && _selectedDataDates instanceof Set) {
    selectedDates = Array.from(_selectedDataDates);
  }
  if (selectedDates.length === 0) {
    // Fall back to today (window.api.todayKey uses main-process time-synced offset, not UTC)
    var today = todayStr();
    selectedDates = [today];
  }
  // Show thumbnails for the first selected date; keep the full list so the
  // ◀ ▶ day-stepper can reach every selected date (not just the first).
  _scPreviewDates = selectedDates;
  _scPreviewIdx = 0;
  await openScPreview(selectedDates[0], selectedDates);
}

async function openScPreview(dateKey, dateList) {
  var overlay = document.getElementById('scPreviewOverlay');
  var grid = document.getElementById('scPreviewGrid');
  var dateEl = document.getElementById('scPreviewDate');
  if (!overlay || !grid) return;
  // Multi-date mode: enable the ◀ ▶ stepper when a full date list is passed
  // (or was cached by openDataThumbnails); single-date callers stay single-date.
  var multi = Array.isArray(dateList) && dateList.length > 0;
  if (multi) { _scPreviewDates = dateList; }
  if (!_scPreviewDates) _scPreviewIdx = 0;
  if (_scPreviewIdx >= (_scPreviewDates ? _scPreviewDates.length : 1)) _scPreviewIdx = 0;
  // Inject ◀ ▶ day-stepper buttons into the header once; they advance an index
  // through _scPreviewDates and re-invoke openScPreview for the next date.
  var header = overlay.querySelector('.scpreview-header');
  var prevBtn = overlay.querySelector('.scpreview-prev-day');
  if (header && !prevBtn) {
    prevBtn = document.createElement('button');
    prevBtn.className = 'scpreview-prev-day btn csp-btn-sm11';
    prevBtn.textContent = '◀';
    prevBtn.title = '上一日期';
    header.insertBefore(prevBtn, header.firstChild);
    prevBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!_scPreviewDates || !_scPreviewDates.length) return;
      _scPreviewIdx = (_scPreviewIdx - 1 + _scPreviewDates.length) % _scPreviewDates.length;
      openScPreview(_scPreviewDates[_scPreviewIdx], _scPreviewDates);
    });
    var nextBtn = document.createElement('button');
    nextBtn.className = 'scpreview-next-day btn csp-btn-sm11';
    nextBtn.textContent = '▶';
    nextBtn.title = '下一日期';
    header.appendChild(nextBtn);
    nextBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!_scPreviewDates || !_scPreviewDates.length) return;
      _scPreviewIdx = (_scPreviewIdx + 1) % _scPreviewDates.length;
      openScPreview(_scPreviewDates[_scPreviewIdx], _scPreviewDates);
    });
  }
  prevBtn = overlay.querySelector('.scpreview-prev-day');
  var nextBtn = overlay.querySelector('.scpreview-next-day');
  if (prevBtn) prevBtn.style.display = multi ? '' : 'none';
  if (nextBtn) nextBtn.style.display = multi ? '' : 'none';
  overlay.style.display = 'flex';
  var titleEl = document.getElementById('scPreviewTitle'); if (titleEl) titleEl.textContent = '🖼️ 截图预览';
  if (dateEl) dateEl.textContent = '📅 ' + dateKey + (multi ? ' · 第 ' + (_scPreviewIdx + 1) + '/' + _scPreviewDates.length + ' 天' : '');
  grid.textContent = '';
  var loading = document.createElement('div');
  loading.className = 'empty';
  loading.style.cssText = 'padding:20px;text-align:center;color:var(--dim)';
  loading.textContent = '⏳ 加载中...';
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
      emptyMsg.className = 'empty';
      emptyMsg.style.cssText = 'padding:20px;text-align:center;color:var(--dim)';
      emptyMsg.textContent = '该日期暂无截图' + (multi ? '（可用 ◀ ▶ 切换其他已选日期）' : '');
      grid.appendChild(emptyMsg);
      return;
    }
    items.forEach(function(item) {
      var itemDiv = document.createElement('div');
      itemDiv.className = 'scpreview-item';
      itemDiv.addEventListener('click', function() {
        _galleryDate = dateKey;
        closeScPreview();
        switchTab('gallery');
        loadGallery(dateKey);
      });
      var img = document.createElement('img');
      img.src = _safeImageUrl(item);
      img.alt = item.time || item.filename || '截图';
      img.loading = 'lazy';
      img.addEventListener('error', function() { this.style.display = 'none'; });
      itemDiv.appendChild(img);
      var info = document.createElement('div');
      info.className = 'scpreview-item-info';
      var timeSpan = document.createElement('span');
      timeSpan.className = 'scpreview-item-time';
      timeSpan.textContent = item.time || item.filename || '';
      info.appendChild(timeSpan);
      itemDiv.appendChild(info);
      grid.appendChild(itemDiv);
    });
  } catch(e) {
    console.warn('[openScPreview]', e);
    grid.textContent = '';
    var errMsg = document.createElement('div');
    errMsg.className = 'empty';
    errMsg.style.cssText = 'padding:20px;text-align:center;color:var(--danger)';
    errMsg.textContent = '加载失败';
    grid.appendChild(errMsg);
  }
}

// ── Overlay click delegation: close overlay when clicking its background ──
// Whitelist of permitted data-overlay function names (XSS mitigation: same pattern as ALLOWED_CLICK_FNS)
const ALLOWED_OVERLAY_FNS = new Set([
  'closeGalleryViewer','skipSetup','closeRawData','closeScPreview',
  // Kanban save-view prompt (P2): 点击遮罩关闭
  'kanbanPromptClose',
  // statsMd save-view prompt: 点击遮罩关闭 (same pattern as kanban)
  'statsMdPromptClose',
  // diary raw-view multi-date delete prompt: 点击遮罩关闭 (same pattern as kanban)
  'diaryDeletePromptClose'
]);
document.addEventListener('click', function(e) {
  // Quick guard: skip if no overlay element is currently visible
  var visibleOverlay = document.querySelector('[data-overlay]:not([style*="display: none"])');
  if (!visibleOverlay) return;
  var el = e.target.closest('[data-overlay]');
  if (!el || e.target !== el) return;
  var name = el.getAttribute('data-overlay');
  if (!ALLOWED_OVERLAY_FNS.has(name)) { console.warn('[security] blocked data-overlay call to', name); return; }
  var fn = window[name];
  if (typeof fn === 'function') fn();
});

// ── Generic apply* settings factory: syncs paired DOM elements + debounced IPC call ──
// Debounce map keyed by IPC command name; each command gets its own timer so
// rapid slider drags only fire the final value once the user stops adjusting.
var _debounceTimers = {};
function _debouncedIpc(ipcCmd, value, delay, onFire) {
  if (_debounceTimers[ipcCmd]) clearTimeout(_debounceTimers[ipcCmd]);
  _debounceTimers[ipcCmd] = setTimeout(function() {
    _debounceTimers[ipcCmd] = null;
    window.api.cmd(ipcCmd, { value: value }).catch(function(e) { console.warn('[' + ipcCmd + ']', e); });
    if (onFire) onFire();
  }, delay || IPC_DEBOUNCE_DEFAULT_MS);
}
// Debounced IPC write for visual-customization settings. Mirrors createApplySetting's
// per-setting debounce pattern: the real IPC command stays 'set-visual-setting' with a
// {key,value} payload while the debounce timer is keyed per-setting
// (e.g. 'set-visual-setting:fontSize') so dragging one slider/color never cancels a
// pending write from another.
function _debouncedVisualIpc(key, value) {
  var timerKey = 'set-visual-setting:' + key;
  if (_debounceTimers[timerKey]) clearTimeout(_debounceTimers[timerKey]);
  _debounceTimers[timerKey] = setTimeout(function() {
    _debounceTimers[timerKey] = null;
    window.api.cmd('set-visual-setting', { key: key, value: value }).catch(function(e) { console.warn('[set-visual-setting:' + key + ']', e); });
    showToast('✅ 已保存');
  }, IPC_DEBOUNCE_SETTINGS_MS);
}
function createApplySetting(sliderId, inputId, displayId, ipcCmd, formatFn, onApply) {
  return function(value, silent) {
    if (sliderId) $(sliderId).value = value;
    if (inputId) $(inputId).value = value;
    if (displayId) $(displayId).textContent = formatFn ? formatFn(value) : value;
    if (onApply) onApply(value);
    // Only a literal boolean true is the silent flag. UI event dispatch (_callParen)
    // invokes these as fn(this.value, e) with the event object as 2nd arg — that must
    // still perform the debounced IPC write, not be treated as silent.
    if (silent === true) return; // UI-only restore: skip debounced IPC write + cache invalidation
    if (ipcCmd) {
      // Toast fires in the debounce onFire so rapid slider drags (data-input fires per
      // tick) produce exactly ONE confirmation once the user stops adjusting.
      _debouncedIpc(ipcCmd, value, IPC_DEBOUNCE_SETTINGS_MS, function() { showToast('✅ 已保存'); });
      _configCache = null; // invalidate so next loadSettingsTab refetches
    }
  };
}
const applyInterval      = createApplySetting('intervalSlider',     'intervalInput',     'setInterval',     'set-interval',      v => v + 's', function(v){ screenshotInterval = Number(v); if(running) updateBtn(); });
const applySummInterval  = createApplySetting('summIntervalSlider', 'summIntervalInput', 'setSummInterval', 'set-summ-interval',  v => v + 'min');
const applyGlmApiAbort   = createApplySetting('glmApiAbortSlider',  null,                'setGlmApiAbort',  'set-glm-api-abort',  v => v + 's');
const applySummAbort     = createApplySetting('summAbortSlider',    null,                'setSummAbort',    'set-summ-abort',     v => v + 's');
const applyInitialDelay  = createApplySetting('initialDelaySlider', 'initialDelayInput', 'setInitialDelay', 'set-initial-delay',  v => v + 's');
const applyMaxW          = createApplySetting(null, null, null, 'set-maxw');
const applyMaxLogs       = createApplySetting(null, null, null, 'set-maxlogs', null, function(v){ _maxLogsCfg = Number(v) || 40; if (_lastLogs && _lastLogs.length) { _lastLogsHash = ''; updateLogs(_lastLogs); } });
const applyCompressLevel = createApplySetting(null, null, null, 'set-compress-level');

// ── Visual customization apply* functions (set CSS vars + persist) ──
// silent===true mirrors createApplySetting: UI-only restore — skip the set-visual-setting IPC write.
function applyFontSize(value, silent) {
  value = Number(value);
  if (isNaN(value)) return;
  document.documentElement.style.setProperty('--content-font-size', value + 'px');
  document.getElementById('fontSizeVal').textContent = value;
  var _fsl = document.getElementById('fontSizeSlider'); if (_fsl) _fsl.value = value;
  if (silent === true) return;
  _debouncedVisualIpc('fontSize', value);
}
function applyBgOpacity(value, silent) {
  var num = Number(value);
  if (isNaN(num)) return;
  var dec = num / 100;
  document.documentElement.style.setProperty('--bg-opacity', dec.toString());
  document.getElementById('bgOpacityVal').textContent = Math.round(dec * 100) + '%';
  var _bso = document.getElementById('bgOpacitySlider'); if (_bso) _bso.value = num;
  if (silent === true) return;
  _debouncedVisualIpc('bgOpacity', dec);
}
function applyBgColor(value, silent) {
  if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value)) return;
  var r = parseInt(value.slice(1,3), 16).toString();
  var g = parseInt(value.slice(3,5), 16).toString();
  var b = parseInt(value.slice(5,7), 16).toString();
  if (isNaN(r) || isNaN(g) || isNaN(b)) return;
  document.documentElement.style.setProperty('--bg-color', r + ',' + g + ',' + b);
  // 标记已自定义背景色，亮色主题的 body::after 覆盖层据此让位（见 renderer.css），
  // 使 applyBgColor 写入 :root 的颜色在亮色模式下同样生效
  document.documentElement.setAttribute('data-bg-custom', '1');
  document.getElementById('bgColorVal').textContent = value;
  var _bpc = document.getElementById('bgColorPicker'); if (_bpc) _bpc.value = value;
  if (silent === true) return;
  _debouncedVisualIpc('bgColor', value);
}
function _applyIntensity(key, value, opVar, durVar, layerId, labelEl, labelFmt, durFn, silent) {
  value = Number(value);
  var op = value / 100;
  var dur = durFn(value);
  document.documentElement.style.setProperty(opVar, op.toString());
  document.documentElement.style.setProperty(durVar, dur + 's');
  document.getElementById(labelEl).textContent = labelFmt(value);
  // 同步滑条位置（flashSlider/flowSlider，由 layerId 推导）
  var _isl = document.getElementById(layerId.replace('Layer', 'Slider')); if (_isl) _isl.value = value;
  // Stop animation when off to avoid wasteful GPU work
  var layer = document.getElementById(layerId);
  if (layer) layer.style.animation = value === 0 ? 'none' : '';
  if (silent === true) return;
  _debouncedVisualIpc(key, value);
}
function applyFlash(value, silent) { _applyIntensity('flashIntensity', value, '--flash-op', '--flash-dur', 'flashLayer', 'flashVal', function(v){ return v > 0 ? v + '%' : '关'; }, function(v){ return v > 0 ? Math.max(2, 8 - v / 20) : 6; }, silent); }
function applyFlow(value, silent) { _applyIntensity('flowIntensity', value, '--flow-op', '--flow-dur', 'flowLayer', 'flowVal', function(v){ return v > 0 ? v + '%' : '关'; }, function(v){ return v > 0 ? Math.max(5, 25 - v / 5) : 20; }, silent); }

// ═══════════════════════ SETTINGS TAB ═══════════════════════
// ── Vision Model Selector ──
let _activeModel = ''; // 当前用户选中的模型名
// R15：此列表仅为 UI 展示候选（含价格/备注），不参与 API 调用链——实际可用性由 _testApiKeySecurely
// 连接测试校验（模型不存在时 set-model/test 返回 ok:false 有提示），供应商默认模型经 config.PROVIDERS
// 动态读取（config.js MODEL getter 已移除硬编码兜底）。不在此硬编码 API 调用模型名。
const VISION_MODELS = {
  glm: [
    { name: 'glm-5v-turbo',     note: '最新 · 最强', badge: '新',  price: '5元/百万tokens' },
    { name: 'glm-4.6v',         note: '高清视觉',    badge: '',    price: '1元' },
    { name: 'glm-4.6v-flashx',  note: '默认 · 快速', badge: '快',  price: '0.15元' },
    { name: 'glm-4.6v-flash',   note: '免费 · 轻量', badge: '免费', price: '免费' },
    { name: 'glm-4.5v',         note: '旧版视觉',    badge: '',    price: '2元' },
  ],
  qwen: [
    { name: 'qwen-vl-max-latest',  note: '默认 · 最强', badge: '强',  price: '约3元' },
    { name: 'qwen-vl-plus-latest', note: '性价比之选', badge: '',    price: '约1.5元' },
    { name: 'qwen2.5-vl-72b',      note: '72B 旗舰',  badge: '旗舰', price: '约4元' },
    { name: 'qwen2.5-vl-32b',      note: '32B 均衡',  badge: '',    price: '约2元' },
    { name: 'qwen2.5-vl-7b',       note: '7B 轻量',   badge: '轻',  price: '约0.5元' },
  ],
  // Issue 7: Handle custom provider — don't fallback to GLM models
  custom: [
    { name: '(自定义)', note: '在下方输入模型名', badge: '', price: '' },
  ],
};

async function selectModel(modelName, skipPersist) {
  _activeModel = modelName;
  if (!skipPersist) {
    try { await window.api.cmd('set-model', { model: modelName }); } catch(e) { console.error('selectModel', e); }
  }
  const s = document.getElementById('modelStatus');
  if (s) { s.textContent = '✅ 已切换至 ' + modelName; s.style.color = 'var(--work)'; s.style.display = 'block'; setTimeout(() => { s.style.display = 'none'; }, 2500); }
  // 刷新列表选中状态
  // setup overlay 全屏置顶遮住设置页，需同步重绘 setup 模型列表，否则点击选中无任何可见反馈（⬅ 标记不动）
  const _so = document.getElementById('setupOverlay');
  if (_so && _so.style.display === 'flex') renderSetupModels();
  const sel = document.getElementById('setProviderSelect');
  if (sel) renderVisionModels(sel.value);
  if (!skipPersist) loadConfig(); // 同步监控页配置
}
async function applyCustomModel() {
  const inp = document.getElementById('customModelInput');
  const val = inp.value.trim();
  if (!val) return;
  await selectModel(val);
  inp.value = '';
}

function renderModelsList(containerId, providerId, clickable, skipPersist) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const models = VISION_MODELS[providerId] || VISION_MODELS.glm;
  container.innerHTML = '';
  models.forEach(m => {
    const isActive = _activeModel && _activeModel === m.name;
    const isDefault = !_activeModel && m.name === (VISION_MODELS[providerId] || VISION_MODELS.glm)[0].name;
    const selected = isActive || isDefault;
    const div = document.createElement('div');
    div.style.cssText = _safeCssText(`display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;cursor:${clickable ? 'pointer' : 'default'};${selected ? 'background:rgba(var(--accent-rgb),.15)' : ''}`);
    div.style.transition = 'background .15s';
    if (clickable) {
      div.addEventListener('click', () => {
        if (m.name === '(自定义)') return;
        selectModel(m.name, skipPersist);
      });
      div.addEventListener('mouseenter', () => { if (!selected) div.style.background = 'var(--ov-a04)'; });
      div.addEventListener('mouseleave', () => { if (!selected) div.style.background = ''; });
    }

    const code = document.createElement('code');
    code.style.cssText = 'font-size:13px;color:var(--accent);flex:1;font-weight:' + (selected ? '600' : '400');
    code.textContent = m.name + (selected ? ' ⬅' : '');
    div.appendChild(code);

    const noteSpan = document.createElement('span');
    noteSpan.style.cssText = 'font-size:11px;color:var(--dim)';
    noteSpan.textContent = m.note;
    div.appendChild(noteSpan);

    if (m.price) {
      const priceSpan = document.createElement('span');
      priceSpan.style.cssText = 'font-size:10px;color:var(--dim);padding:1px 6px;border-radius:4px;background:var(--ov-a06)';
      priceSpan.textContent = m.price;
      div.appendChild(priceSpan);
    }

    if (m.badge) {
      const badgeSpan = document.createElement('span');
      badgeSpan.style.cssText = 'font-size:10px;font-weight:600;padding:1px 7px;border-radius:5px;background:var(--accent);color:var(--white)';
      badgeSpan.textContent = m.badge;
      div.appendChild(badgeSpan);
    }

    container.appendChild(div);
  });
}
function renderSetupModels() {
  const sel = document.getElementById('providerSelect');
  const ref = document.getElementById('setupVisionRef');
  const list = document.getElementById('setupVisionList');
  if (sel && ref && list) { ref.style.display = 'block'; renderModelsList('setupVisionList', sel.value, true, true); }
  const cf = document.getElementById('setupCustomFields'); if (cf) cf.classList.toggle('visible', sel && sel.value === 'custom');
}
function renderVisionModels(providerId) {
  renderModelsList('visionModelsList', providerId, true);
  const cmEl = document.getElementById('customModelInput'); if (cmEl) cmEl.value = '';
  const cf = document.getElementById('setCustomFields'); if (cf) cf.classList.toggle('visible', providerId === 'custom');
}
async function loadSettingsTab() {
  try {
    // Always fetch fresh settings: in-session changes applied from the settings
    // tab (which don't refresh _configCache) must not be clobbered by stale cache.
    const d = await window.api.cmd('config', { full: true });
    if (!d) { showToast('⚠️ 无法获取配置信息'); return; }
    _configCache = d;
    const providers = d.providers || [];
    const current = d.current || 'glm';
    const hasKey = d.hasKey;
    const c = d.config;
    if (!c) { showToast('⚠️ 配置数据不完整'); return; }
    if (providers.length) {
      const sel = document.getElementById('setProviderSelect');
      sel.textContent='';providers.forEach(function(v){var opt=_el('option',{value:v.id,children:[v.name]});if(v.id===current)opt.setAttribute('selected','');sel.appendChild(opt);});
      sel.onchange = () => {
  const link = document.getElementById('setKeyUrlLink');
  _activeModel = '';
  renderVisionModels(sel.value);
  const models = VISION_MODELS[sel.value] || VISION_MODELS.glm;
  if (models.length) _activeModel = models[0].name;
  // Do NOT persist model here — provider is only saved on explicit "Save Settings" click.
  // Persisting model without provider would cause a stale provider + new model on restart.
  if (link) link.textContent = '前往 ' + (providers.find(v => v.id === sel.value)?.name || '') + ' 官网获取 Key 和模型 ID';
};
      document.getElementById('setCurrentProvider').textContent = (providers.find(v => v.id === current)?.name || current) + ' · ' + (hasKey ? '✅ 已配置' : '❌ 未配置');
      renderVisionModels(current);
    }
    if (c) {
      _activeModel = c.model;
      document.getElementById('setModel').textContent = c.model;
      document.getElementById('setInterval').textContent = c.interval + 's';
      document.getElementById('setScreen').textContent = (c.screen?.width ?? '-') + '×' + (c.screen?.height ?? '-');
      document.getElementById('setDataDir').textContent = (c.path || '-').replace(/[/\\]screenshots$/i, '');
      var spd = document.getElementById('setDataPathDisplay'); if (spd) spd.textContent = (c.path || '-').replace(/[/\\]screenshots$/i, '');
      var ds = document.getElementById('dataDirStatus'); if (ds) { ds.textContent = '📂 当前数据目录: ' + ((c.path || '默认').replace(/[/\\]screenshots$/i, '')); ds.style.display = 'block'; ds.style.color = 'var(--text)'; }
      document.getElementById('setVersion').textContent = c.version || '-';
      // 刷新模型列表选中状态
      const sel = document.getElementById('setProviderSelect');
      if (sel) renderVisionModels(sel.value);
    }
    // 视觉设置恢复：从缓存配置读取滑条位置并应用 CSS（Config 已包含 visual settings）
    // silent=true: UI-only restore — no redundant set-visual-setting IPC write
    if (c) {
      if (c.fontSize != null) applyFontSize(c.fontSize, true);
      if (c.bgOpacity != null) applyBgOpacity(Math.round(c.bgOpacity * 100), true);
      if (c.bgColor) applyBgColor(c.bgColor, true);
      if (c.flashIntensity != null) applyFlash(c.flashIntensity, true);
      if (c.flowIntensity != null) applyFlow(c.flowIntensity, true);
      if (c.theme) applyTheme(c.theme, true);
    }
    // Restore slider/input positions from _configCache.config (fixes issue 17)
    if (_configCache) {
      var _cc = _configCache.config || _configCache;
      // silent=true: UI-only restore — no redundant debounced IPC write / _configCache invalidation
      if (_cc.interval != null) applyInterval(_cc.interval, true);
      if (_cc.captureMode != null) { var _cms = document.getElementById('captureModeSelect'); if (_cms) _cms.value = String(_cc.captureMode); renderCaptureModeHint(_cc.captureMode); }
      if (_cc.autoOrganizeLog != null) { var _aot = document.getElementById('autoOrganizeLogToggle'); if (_aot) _aot.checked = !!_cc.autoOrganizeLog; var _aoh = document.getElementById('setAutoOrganizeHint'); if (_aoh) _aoh.textContent = _cc.autoOrganizeLog ? '开启' : '关闭'; }
      if (_cc.summInterval != null) applySummInterval(_cc.summInterval, true);
      if (_cc.glmApiAbort != null) applyGlmApiAbort(_cc.glmApiAbort, true);
      if (_cc.summAbort != null) applySummAbort(_cc.summAbort, true);
      if (_cc.initialDelay != null) applyInitialDelay(_cc.initialDelay, true);
      if (_cc.maxW != null) { var _mw = document.getElementById('maxWSelect'); if (_mw) _mw.value = String(_cc.maxW); }
      if (_cc.maxLogs != null) { var _ml = document.getElementById('maxLogsInput'); if (_ml) _ml.value = String(_cc.maxLogs); _maxLogsCfg = Number(_cc.maxLogs) || 40; if (_lastLogs && _lastLogs.length) { _lastLogsHash = ''; updateLogs(_lastLogs); } }
      if (_cc.compressLevel != null) { var _cl = document.getElementById('compressLevelSelect'); if (_cl) _cl.value = String(_cc.compressLevel); }
      if (_cc.activeHours) {
        if (_cc.activeHours.start != null) { var _ahs = document.getElementById('activeHourStart'); if (_ahs) _ahs.value = String(_cc.activeHours.start); }
        if (_cc.activeHours.end != null) { var _ahe = document.getElementById('activeHourEnd'); if (_ahe) _ahe.value = String(_cc.activeHours.end); }
      }
      if (_cc.diaryInterval != null) { var _di = document.getElementById('diaryIntervalSelect'); if (_di) _di.value = String(_cc.diaryInterval); }
      if (_cc.allowLocalDev != null) { var _ald = document.getElementById('allowLocalDevCb'); if (_ald) _ald.checked = !!_cc.allowLocalDev; }
      // Restore custom provider fields
      if (_cc.customEndpoint != null) { var _cep = document.getElementById('setCustomEndpoint'); if (_cep) _cep.value = _cc.customEndpoint; }
      if (_cc.customModel != null) { var _cmi = document.getElementById('setCustomModelId'); if (_cmi) _cmi.value = _cc.customModel; }
      if (_cc.cloudBackupEnabled != null) { var _cben = document.getElementById('cloudBackupEnabled'); if (_cben) _cben.checked = !!_cc.cloudBackupEnabled; }
      if (_cc.backupCloudEndpoint != null) { var _cbe = document.getElementById('cloudBackupEndpoint'); if (_cbe) _cbe.value = _cc.backupCloudEndpoint; }
      if (_cc.exportFilenamePrefix != null) { var _epi = document.getElementById('exportPrefixInput'); if (_epi) _epi.value = _cc.exportFilenamePrefix; }
    }
  } catch(e) { console.warn('[loadSettingsTab]', e); showToast('⚠️ 设置加载失败'); }
  loadDataDates();
  loadBackupInfo();
  loadRestorePoints();
  loadCleanupSettings(_cc);
  loadExportSchedule();
  // Issue [3]: Auto-load snapshot list when settings tab becomes visible
  try { window.loadImportSnapshots(); } catch(e) { console.warn('[snapshot] auto-load:', e); }
  // BYO-LLM 供应商面板（P3）：设置页可见时加载列表
  renderLlmProviders();
}
async function saveSettingsTab() {
  const provider = document.getElementById('setProviderSelect').value;
  const inp = document.getElementById('setApiKeyInput');
  const status = document.getElementById('setStatus');
  const btn = document.getElementById('setSaveBtn');
  const key = inp.value.trim();
  if (!key) { status.textContent = '⚠️ 输入 API Key'; status.style.display = 'block'; return; }
  btn.disabled = true; const orig = btn.textContent; btn.textContent = '⏳ 测试连接中...';
  try {
    // 无状态测试：传入当前选中模型（含自定义输入），不碰当前内存/磁盘状态
    const customModel = document.getElementById('setCustomModelId')?.value?.trim();
    const testModel = customModel || _activeModel || '';
    const test = await _testApiKeySecurely({ provider, key, model: testModel });
    if (test.ok) {
      // 通过 → 持久化（set-key 自动落盘）, 携带 customEndpoint/customModel (Issue 3)
      const customEndpoint = (document.getElementById('setCustomEndpoint')?.value?.trim()) || '';
      const customModelInp = (document.getElementById('setCustomModelId')?.value?.trim()) || '';
      const r = await _saveKeySecurely({ provider, key, customEndpoint, customModel: customModelInp });
      if (!r.ok) throw new Error(r.reason || '保存失败');
      // 同步保存模型选择
      if (testModel) { await window.api.cmd('set-model', { model: testModel }); _activeModel = testModel; }
      await loadConfig();
      showTestSuccess(provider, test.model || '******');
      status.textContent = '✅ 配置已保存'; status.style.color = 'var(--work)'; status.style.display = 'block';
      // 成功不清空输入，安全提示（保持 password 类型不暴露 Key）
      inp.style.borderColor = 'var(--work)';
      document.getElementById('setCurrentProvider').textContent = (document.getElementById('setProviderSelect').selectedOptions?.[0]?.text || provider) + ' · ✅ 已配置';
      setTimeout(() => { status.style.display = 'none'; }, 3000);
    } else {
      // 失败 → 不持久化、不倒回、不污染任何状态
      showTestFail(test.message || '连接测试失败');
      status.textContent = '❌ API 连接失败，配置未保存'; status.style.color = 'var(--danger)'; status.style.display = 'block';
    }
  } catch (e) {
    status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; status.style.display = 'block';
  }
  finally { btn.disabled = false; btn.textContent = orig; }
}

// ── testConnectionOnly (Issue 1: missing-function) ──
async function testConnectionOnly() {
  const provider = document.getElementById('setProviderSelect').value;
  const inp = document.getElementById('setApiKeyInput');
  const key = inp ? inp.value.trim() : '';
  if (!key) { showToast('⚠️ 请先输入 API Key'); return; }
  try {
    const customModel = document.getElementById('setCustomModelId')?.value?.trim();
    const testModel = customModel || _activeModel || '';
    const test = await _testApiKeySecurely({ provider, key, model: testModel });
    if (test.ok) {
      showTestSuccess(provider, test.model || '******');
    } else {
      showTestFail(test.message || '连接测试失败');
    }
  } catch (e) {
    showTestFail(e.message);
  }
}

// ── resetDataDir (Issue 2: missing-function) ──
async function resetDataDir() {
  var ds = document.getElementById('dataDirStatus');
  try {
    const r = await window.api.cmd('set-data-dir', { path: null });
    if (r && r.ok) {
      const display = document.getElementById('setDataDir');
      if (display) display.textContent = (r.dataRoot || '默认').replace(/[/\\]screenshots$/i, '');
      const spd = document.getElementById('setDataPathDisplay');
      if (spd) spd.textContent = (r.dataRoot || '默认').replace(/[/\\]screenshots$/i, '');
      showToast('✅ 数据目录已恢复为默认');
      if (ds) { ds.textContent = '✅ 数据目录已恢复为默认'; ds.style.display = 'block'; ds.style.color = 'var(--work)'; }
    } else {
      showToast('❌ 重置失败: ' + ((r && r.reason) || '未知'));
      if (ds) { ds.textContent = '❌ 重置失败: ' + ((r && r.reason) || '未知'); ds.style.display = 'block'; ds.style.color = 'var(--danger)'; }
    }
  } catch (e) {
    showToast('❌ 重置失败: ' + e.message);
    if (ds) { ds.textContent = '❌ 重置失败: ' + e.message; ds.style.display = 'block'; ds.style.color = 'var(--danger)'; }
  }
}

// ── selectDataDir (Issue 14: missing function) ──
async function selectDataDir() {
  try {
    var migrateCb = document.getElementById('migrateOnDirChange');
    var doMigrate = migrateCb && migrateCb.checked;
    // Save old data root before changing
    var oldRoot = null;
    if (doMigrate) {
      var cur = document.getElementById('setDataDir');
      if (cur && cur.textContent && cur.textContent !== '-' && cur.textContent !== '默认') {
        oldRoot = cur.textContent;
      }
    }
    var r = await window.api.cmd('select-data-dir');
    if (r && r.ok) {
      var display = document.getElementById('setDataDir');
      var spd = document.getElementById('setDataPathDisplay');
      // Trigger migration if checkbox was checked and we have old data root
      var migFailed = false;
      if (doMigrate && oldRoot && r.path && oldRoot !== r.path) {
        showToast('🔄 正在迁移数据...');
        var migResult = await window.api.cmd('migrate-data-dir', { from: oldRoot, to: r.path });
        if (migResult && migResult.ok) {
          showToast('✅ 数据已迁移至新目录 (' + (migResult.fileCount || 0) + ' 个文件)');
        } else {
          migFailed = true;
          showToast('⚠️ 数据迁移未完成: ' + ((migResult && migResult.reason) || '请手动复制'));
        }
      }
      if (migFailed) {
        // Don't persist the new root after a failed migration: the destination may be
        // empty/partial, and switching would strand existing data on the old root.
        return;
      }
      // Persist the chosen root in the main process. 'select-data-dir' only returns a
      // path without persisting it; without 'set-data-dir' the import/apply-settings
      // branch keeps re-setting the old C.ROOT, so file I/O stays on the old root.
      var setRes = await window.api.cmd('set-data-dir', { path: r.path });
      var ds = document.getElementById('dataDirStatus');
      if (setRes && setRes.ok) {
        // setRes.dataRoot is C.ROOT (<base>/screenshots); the UI always shows the
        // base root without the /screenshots suffix (see startup + importSettings).
        var newRoot = (setRes.dataRoot || r.path || '').replace(/[/\\]screenshots$/i, '');
        if (display) display.textContent = newRoot || '已设置';
        if (spd) spd.textContent = newRoot || '已设置';
        if (ds) { ds.textContent = '✅ 数据目录已切换: ' + (newRoot || '已设置'); ds.style.display = 'block'; ds.style.color = 'var(--work)'; }
        if (!doMigrate) showToast('✅ 数据目录已更新');
      } else {
        if (display) display.textContent = r.path || '已设置';
        if (spd) spd.textContent = r.path || '已设置';
        showToast('⚠️ 目录已选择但应用失败: ' + ((setRes && setRes.reason) || '未知'));
        if (ds) { ds.textContent = '⚠️ 目录已选择但应用失败: ' + ((setRes && setRes.reason) || '未知'); ds.style.display = 'block'; ds.style.color = 'var(--warn)'; }
      }
    } else if (r && r.reason === 'canceled') {
      // user cancelled, do nothing
    } else {
      showToast('❌ 选择失败: ' + ((r && r.reason) || '未知'));
      var ds2 = document.getElementById('dataDirStatus'); if (ds2) { ds2.textContent = '❌ 选择失败: ' + ((r && r.reason) || '未知'); ds2.style.display = 'block'; ds2.style.color = 'var(--danger)'; }
    }
  } catch(e) {
    showToast('❌ 选择失败: ' + e.message);
    var ds3 = document.getElementById('dataDirStatus'); if (ds3) { ds3.textContent = '❌ 选择失败: ' + e.message; ds3.style.display = 'block'; ds3.style.color = 'var(--danger)'; }
  }
}

// ── API 测试结果弹窗（单例复用）──
let _testOverlay = null;
function showTestSuccess(providerName, modelHint) {
  if (_testOverlay) { _testOverlay.remove(); _testOverlay = null; }
  const overlay = document.createElement('div'); overlay.className = 'test-overlay';
  const modal = document.createElement('div'); modal.className = 'test-modal glass';
  // Checkmark
  const icon = document.createElement('div'); icon.style.cssText = 'font-size:40px;text-align:center;margin-bottom:10px'; icon.textContent = '✅'; modal.appendChild(icon);
  // Title
  const title = document.createElement('h3'); title.style.cssText = 'text-align:center;margin:0 0 6px;color:var(--work)'; title.textContent = '连接成功！'; modal.appendChild(title);
  // Provider hint
  const hint = document.createElement('p'); hint.style.cssText = 'text-align:center;font-size:13px;color:var(--dim);margin:0 0 14px'; hint.textContent = DOMPurify.sanitize(providerName,{ALLOWED_TAGS:[]}) + ' · ' + DOMPurify.sanitize(modelHint,{ALLOWED_TAGS:[]}); modal.appendChild(hint);
  // Body text
  const body = document.createElement('p'); body.style.cssText = 'text-align:center;font-size:13px;color:var(--text-body);margin:0 0 16px;line-height:1.6';
  body.textContent='';
  body.appendChild(document.createTextNode('🎉 API 配置正确'));
  body.appendChild(document.createElement('br'));
  body.appendChild(document.createTextNode('请前往 '));
  body.appendChild(_el('strong',{children:['📡 监控']}));
  body.appendChild(document.createTextNode(' 页面点击 '));
  body.appendChild(_el('strong',{children:['▶ 开始']}));
  body.appendChild(document.createElement('br'));
  body.appendChild(_el('span',{style:'font-size:12px;color:var(--dim)',children:['监控默认关闭，需要手动开启']}));
  modal.appendChild(body);
  // Buttons
  const btnRow = document.createElement('div'); btnRow.style.cssText = 'display:flex;gap:10px;justify-content:center';
  var goBtn = document.createElement('button'); goBtn.className = 'btn primary'; goBtn.textContent = '📡 去监控页';
  goBtn.addEventListener('click', function() { closeTestOverlay(this); switchTab('monitor'); }); btnRow.appendChild(goBtn);
  var okBtn = document.createElement('button'); okBtn.className = 'btn'; okBtn.textContent = '知道了';
  okBtn.addEventListener('click', function() { closeTestOverlay(this); }); btnRow.appendChild(okBtn);
  modal.appendChild(btnRow);
  overlay.appendChild(modal); document.body.appendChild(overlay); _testOverlay = overlay;
}
function showTestFail(errMsg) {
  if (_testOverlay) { _testOverlay.remove(); _testOverlay = null; }
  const overlay = document.createElement('div'); overlay.className = 'test-overlay';
  var modal = document.createElement('div'); modal.className = 'test-modal glass'; modal.style.cssText = 'border-color:rgba(var(--danger-rgb),.3)';
  var icon = document.createElement('div'); icon.style.cssText = 'font-size:40px;text-align:center;margin-bottom:10px'; icon.textContent = '❌'; modal.appendChild(icon);
  var title = document.createElement('h3'); title.style.cssText = 'text-align:center;margin:0 0 6px;color:var(--danger)'; title.textContent = '连接失败'; modal.appendChild(title);
  var msg = document.createElement('p'); msg.style.cssText = 'text-align:center;font-size:13px;color:var(--dim);margin:0 0 12px;word-break:break-all'; msg.textContent = DOMPurify.sanitize(errMsg,{ALLOWED_TAGS:[]}); modal.appendChild(msg);
  var tips = document.createElement('p'); tips.style.cssText = 'text-align:center;font-size:12px;color:var(--text-body);margin:0 0 16px;line-height:1.6';
  tips.appendChild(document.createTextNode('请检查：'));
  tips.appendChild(document.createElement('br'));
  tips.appendChild(document.createTextNode('① 供应商选择是否正确'));
  tips.appendChild(document.createElement('br'));
  tips.appendChild(document.createTextNode('② API Key 是否有效'));
  tips.appendChild(document.createElement('br'));
  tips.appendChild(document.createTextNode('③ 模型名是否支持（可试试默认模型）'));
  tips.appendChild(document.createElement('br'));
  tips.appendChild(document.createTextNode('④ 网络连接是否正常'));
  modal.appendChild(tips);
  var btnRow = document.createElement('div'); btnRow.style.cssText = 'text-align:center';
  var closeBtn = document.createElement('button'); closeBtn.className = 'btn'; closeBtn.textContent = '关闭';
  closeBtn.addEventListener('click', function() { closeTestOverlay(this); }); btnRow.appendChild(closeBtn);
  modal.appendChild(btnRow); overlay.appendChild(modal); document.body.appendChild(overlay); _testOverlay = overlay;
}
function closeTestOverlay(el) {
  if (_testOverlay) { _testOverlay.remove(); _testOverlay = null; }
}
async function clearAllData() {
  if (!confirm('⚠️ 确认清除所有截图、汇总、日记和设置？此操作不可恢复！')) return;
  const status = document.getElementById('setClearStatus');
  try {
    status.textContent = '⏳ 清除中...'; status.style.display = 'block';
    const r = await window.api.cmd('clear-all-data');
    if (r.ok) { status.textContent = '✅ 已清除，应用将关闭'; status.style.color = 'var(--work)'; setTimeout(() => { window.api.cmd('quit').catch(function(){}); }, 1500); }
    else { status.textContent = '❌ ' + (r.reason || '失败'); status.style.color = 'var(--danger)'; }
  } catch (e) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; }
}

// ═══════════════════════ APPEARANCE (background + avatars) ═══════════════════════
let _customAiAvatarUrl = '', _customUserAvatarUrl = '';
// User QA avatar default: inline SVG data-URI (blue "我" bubble) so the global
// img error handler terminates after one failure — no avatar_user.jpg asset shipped.
const USER_AVATAR_SVG = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2232%22 height=%2232%22%3E%3Crect width=%2232%22 height=%2232%22 fill=%22%234B6EF2%22 rx=%225%22/%3E%3Ctext x=%2216%22 y=%2220%22 text-anchor=%22middle%22 fill=%22%23fff%22 font-size=%2214%22 font-family=%22sans-serif%22%3E%E6%88%91%3C/text%3E%3C/svg%3E';
const AI_AVATAR_SVG = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2232%22 height=%2232%22%3E%3Crect width=%2232%22 height=%2232%22 fill=%22%23333%22 rx=%225%22/%3E%3Ctext x=%2216%22 y=%2220%22 text-anchor=%22middle%22 fill=%22%23fff%22 font-size=%2214%22 font-family=%22sans-serif%22%3EAI%3C/text%3E%3C/svg%3E';
// img-src CSP must keep `data:` (inline-SVG avatar fallbacks), but CSP cannot
// express a MIME prefix. _safeImgSrc() narrows it at runtime: any data: URI that
// is not exactly one of the two known avatar SVGs above is rejected, so no other
// data: payload can ever be loaded as an <img> src (closes the broad-allow data:
// widening flagged in the CSP audit). Non-data: srcs pass through unchanged.
function _safeImgSrc(v) {
  if (!v || typeof v !== 'string') return '';
  if (/^data:/i.test(v)) return (v === USER_AVATAR_SVG || v === AI_AVATAR_SVG) ? v : '';
  return v; // file:/// or relative asset paths keep existing policy
}

function _applyBgStyle(fileUrl) {
  // CSP: No dynamic <style> element needed — body::before in renderer.css uses
  // var(--appearance-bg, ...) via the background-image property (split out of the
  // background shorthand) with a CSS-gradient fallback; position/size/repeat are
  // declared separately. Setting or removing --appearance-bg on :root via
  // element.style.setProperty is sufficient and does not require a style-src
  // nonce or 'unsafe-inline' for style elements.
  if (fileUrl) {
    if (typeof fileUrl !== 'string') { document.documentElement.style.removeProperty('--appearance-bg'); return; }
    try { var u = new URL(fileUrl); if (u.protocol !== 'file:') { document.documentElement.style.removeProperty('--appearance-bg'); return; } } catch (e) { document.documentElement.style.removeProperty('--appearance-bg'); return; }
    if (!/\.(png|jpg|jpeg|gif|bmp|webp)$/i.test(fileUrl)) { document.documentElement.style.removeProperty('--appearance-bg'); return; }
    document.documentElement.style.setProperty('--appearance-bg', 'url("' + u.href + '")');
  } else {
    document.documentElement.style.removeProperty('--appearance-bg');
  }
}
function _updateAvatarElements(selector, url, fallback) {
  document.querySelectorAll(selector).forEach(img => { img.src = _safeImgSrc(url || fallback); img.setAttribute('data-fallback', _safeImgSrc(fallback)); });
}

function applyAppearanceSetting(type, path, fileUrl) {
  const u = fileUrl || '';
  switch (type) {
    case 'bg':
      _applyBgStyle(u);
      { const el = document.getElementById('bgPreviewImg'); if (el) { if (u) { el.src = u; el.style.display = 'block'; } else { el.style.display = 'none'; el.src = ''; } } }
      break;
    case 'ai':
      _customAiAvatarUrl = _safeImgSrc(u);
      { const el = document.getElementById('aiAvatarPreviewImg'); if (el) { if (u) { el.src = _safeImgSrc(u); el.style.display = 'block'; } else { el.style.display = 'none'; el.src = ''; } } }
      _updateAvatarElements('.qa-msg.ai .qa-av img', _safeImgSrc(u), '../assets/avatar_ai.png');
      break;
    case 'user':
      _customUserAvatarUrl = _safeImgSrc(u);
      { const el = document.getElementById('userAvatarPreviewImg'); if (el) { if (u) { el.src = _safeImgSrc(u); el.style.display = 'block'; } else { el.style.display = 'none'; el.src = ''; } } }
      _updateAvatarElements('.qa-msg.user .qa-av img', _safeImgSrc(u), USER_AVATAR_SVG);
      break;
  }
}

async function selectImage(type) {
  const r = await window.api.cmd('select-image', { type });
  if (!r || !r.ok) {
    if (r?.reason !== 'canceled') {
      const st = document.getElementById('appearanceStatus');
      if (st) { st.textContent = '❌ 选择失败: ' + (r?.reason || '未知'); st.style.color = 'var(--danger)'; st.style.display = 'block'; setTimeout(() => { st.style.display = 'none'; }, 3000); }
    }
    return;
  }
  applyAppearanceSetting(type, r.path, r.fileUrl);
  const st = document.getElementById('appearanceStatus');
  if (st) { st.textContent = '✅ ' + (type === 'bg' ? '背景' : type === 'ai' ? 'AI 头像' : '我的头像') + ' 已更新'; st.style.color = 'var(--work)'; st.style.display = 'block'; setTimeout(() => { st.style.display = 'none'; }, 2500); }
}

async function resetImage(type) {
  await window.api.cmd('reset-appearance', { type });
  applyAppearanceSetting(type, '', '');
  const st = document.getElementById('appearanceStatus');
  if (st) { st.textContent = '↩ 已重置为默认'; st.style.color = 'var(--text-body)'; st.style.display = 'block'; setTimeout(() => { st.style.display = 'none'; }, 2500); }
}

async function loadAppearanceSettings() {
  try {
    const r = await window.api.cmd('get-appearance');
    if (!r) return;
    if (r.bg) applyAppearanceSetting('bg', r.bg, r.bgFileUrl);
    if (r.aiAvatar) applyAppearanceSetting('ai', r.aiAvatar, r.aiAvatarFileUrl);
    if (r.userAvatar) applyAppearanceSetting('user', r.userAvatar, r.userAvatarFileUrl);
  } catch(e) { console.warn('[loadAppearanceSettings]', e); }
}

async function loadVisualSettings() {
  try {
    var vr = await window.api.cmd('get-visual-settings');
    if (vr) {
      if (vr.fontSize != null) applyFontSize(vr.fontSize, true);
      if (vr.bgOpacity != null) applyBgOpacity(Math.round(vr.bgOpacity * 100), true);
      if (vr.bgColor) applyBgColor(vr.bgColor, true);
      if (vr.flashIntensity != null) applyFlash(vr.flashIntensity, true);
      if (vr.flowIntensity != null) applyFlow(vr.flowIntensity, true);
    }
  } catch(e) { console.warn('[loadVisualSettings]', e); }
}

// Shared preview renderer — used by onUpdate and the period/day-change watcher
// (Issue: interaction-dead-end) so both paths render through identical logic.
function _renderPreviewImg(u,dateKey) {
  currentPreviewImg = u;
  while(previewBox.firstChild)previewBox.removeChild(previewBox.firstChild);
  previewBox.appendChild(_buildPreviewImg(u,dateKey));
}

// ═══════════════════════ MAIN UPDATE ═══════════════════════
window.api.onUpdate((data)=>{
  if(data.count!==undefined){countEl.textContent=data.count;}
  if(data.nextAt)startCnt(data.nextAt);
  if(data.lastImg && data.lastImg!==currentPreviewImg){ _renderPreviewImg(data.lastImg); }
  if(data.lastAct){_lastActStatus=data.lastAct;activity.textContent=data.lastAct;activity.className='act-box glass';updateBtn();}
  if(data.analyzing!==undefined&&data.analyzing!==analyzing){analyzing=data.analyzing;updateBtn();}
  if(data.logs){updateLogs(data.logs);
    // Populate hourly map from log timestamps for bar chart
    hourlyMap={};data.logs.forEach(function(l){if(l.time){var h=l.time.substring(0,2);hourlyMap[h]=(hourlyMap[h]||0)+1;}});renderBars();
  }
  if(data.running!==undefined&&data.running!==running){running=data.running;updateBtn();}
  if(data.summaries!==undefined&&_editDataType!=='summary'){
    // Lightweight content signature — skip tearing down and rebuilding the 168-cell heatmap
    // + full timeline DOM when summaries merely arrived again (e.g. on a capture tick) without
    // their content having changed. Signature covers len + last block + FIRST block + desc hashes:
    // last-summarizedAt/block only missed mid-array content changes (same len + same tail) that
    // would otherwise leave heatmap/timeline stale. O(1) string concat per tick.
    var _l0=data.summaries.length?data.summaries[0]:null;
    var _l1=data.summaries.length?data.summaries[data.summaries.length-1]:null;
    var _sig=(data.summaries.length||0)+':'+(_l1?(_l1.summarizedAt||0):0)+':'+(_l1?(_l1.block||''):'')+':'+(_l0?(_l0.block||''):'')+':'+(_l0?String(_l0.description||'').length:0)+':'+(_l1?String(_l1.description||'').length:0);
    if(_sig!==_lastSummariesSig){_lastSummariesSig=_sig;allSummaries=data.summaries;_allSummariesRev=data.summaries.slice().reverse();_summariesRevGen++;if(activeTab==='dynamic'){renderHeatmap();renderTimeline();}}
  }
  if(summBadge){if(data.isSummarizing||data.queueLen>0){summBadge.style.display='inline';summBadge.textContent=data.queueLen>0?`汇总 ${data.queueDone}/${data.queueLen}`:'汇总中';summBadge.style.background='var(--summ-badge)';}else{summBadge.style.display='none';}}
});

if(summBadge){summBadge.style.display='none';}updateBtn();_initTodayStats();(async () => { await loadConfig(); checkApiKey(); loadAppearanceSettings(); loadVisualSettings(); loadTheme(); })();
// Compare mode starts inactive — disable the period selector so it isn't a
// clickable-but-inert control on first paint (Issue: missing-button-ux).
(function(){
  var sel = document.getElementById('dashComparePeriodSel');
  if (sel) sel.disabled = true;
})();
// Inject records toggle button into gallery toolbar
(function(){
  var ddb = $('galleryDeleteAllDate');
  if (ddb && ddb.parentNode) {
    var tb = document.createElement('button');
    tb.id = 'galleryRecordsToggle';
    tb.className = 'btn';
    tb.style.cssText = 'font-size:12px;border-color:var(--accent);color:var(--accent);margin-right:4px';
    tb.textContent = '📝 活动记录';
    tb.addEventListener('click', toggleGalleryRecordsMode);
    ddb.parentNode.insertBefore(tb, ddb);
  }
  // Issue 15: Inject batch diary regeneration button into data management toolbar
  var dmb = $('batchRegenerateDiaryBtn');
  if (!dmb) {
    var dmToolbar = document.querySelector('#dataMgmtCard .csp-action-row');
    if (dmToolbar) {
      var bdrb = document.createElement('button');
      bdrb.id = 'batchRegenerateDiaryBtn';
      bdrb.className = 'btn';
      bdrb.style.cssText = 'font-size:12px;margin-left:4px';
      bdrb.textContent = '📝 批量生成日记';
      bdrb.addEventListener('click', batchRegenerateDiary);
      dmToolbar.appendChild(bdrb);
    }
  }
  // Issue 6: Inject date range selection controls into data management card
  var drCard = document.getElementById('dataMgmtCard');
  if (drCard) {
    var drContainer = document.createElement('div');
    drContainer.id = 'dataDateRangeContainer';
    drContainer.style.cssText = 'display:flex;align-items:center;gap:6px;padding:6px 0;margin-top:4px;flex-wrap:wrap';
    drContainer.appendChild(_el('span',{style:'font-size:11px;color:var(--dim)',children:['日期范围:']}));
    drContainer.appendChild(createDateRangePicker('dataDateRangeStart', 'dataDateRangeEnd', {
      inputStyle: 'font-size:11px;background:var(--ov-a08);border:1px solid var(--ov-a12);border-radius:4px;color:var(--text-body);padding:2px 6px;width:130px',
      onApply: function(start, end) {
        if (!start || !end) { showToast('⚠️ 请选择起始和结束日期'); return; }
        if (start > end) { showToast('⚠️ 起始日期不能晚于结束日期'); return; }
        var selected = 0;
        _dataDates.forEach(function(d) { if (d >= start && d <= end) { _selectedDataDates.add(d); selected++; } });
        renderDataDateGrid();
        var countEl = document.getElementById('dateRangeCount');
        if (countEl) countEl.textContent = '已选 ' + selected + ' 天';
        showToast('✅ 已选择 ' + selected + ' 个日期');
      },
      btnText: '选择范围'
    }));
    drContainer.appendChild(_el('span',{id:'dateRangeCount',style:'font-size:11px;color:var(--dim)'}));
    var dateGrid = drCard.querySelector('#dataDateGrid');
    if (dateGrid) {
      dateGrid.parentNode.insertBefore(drContainer, dateGrid.nextSibling);
    } else {
      drCard.insertBefore(drContainer, drCard.firstChild);
    }
  }
  // ── Inject gallery record browser + export buttons (Issues 3, 5) ──
  var gtbContainer = $('galleryRecordsToggle');
  if (gtbContainer && gtbContainer.parentNode) {
    var rbBtn = document.createElement('button');
    rbBtn.className = 'btn';
    rbBtn.style.cssText = 'font-size:12px;border-color:var(--work);color:var(--work);margin-right:4px';
    rbBtn.textContent = '📋 记录浏览';
    rbBtn.addEventListener('click', function(){ openRecordsBrowser(_galleryDate); });
    gtbContainer.parentNode.insertBefore(rbBtn, gtbContainer);
    var expBtn = document.createElement('button');
    expBtn.className = 'btn';
    expBtn.style.cssText = 'font-size:12px;margin-right:4px';
    expBtn.textContent = '📤 导出此日';
    expBtn.addEventListener('click', function(){ exportGalleryDate(_galleryDate); });
    gtbContainer.parentNode.insertBefore(expBtn, gtbContainer);
  }
  // ── Inject dashboard export button (Issue 5) ──
  // dashCompareBtn is now in renderer.html static markup with data-click binding
  var dashTopBar = document.querySelector('.dash-top');
  if (dashTopBar) {
    var dExpBtn = document.createElement('button');
    dExpBtn.className = 'period-btn';
    dExpBtn.style.cssText = 'font-size:11px';
    dExpBtn.textContent = '📤 导出此日';
    dExpBtn.addEventListener('click', function(){ exportDashboardDate(); });
    dashTopBar.insertBefore(dExpBtn, dashTopBar.querySelector('#dashRangeLabel'));
  }
  // ── Inject custom date range export into data management (Issue 6) ──
  var exportFieldset = document.querySelector('#dataMgmtCard fieldset legend');
  if (exportFieldset && exportFieldset.textContent.indexOf('数据操作') !== -1) {
    var fs = exportFieldset.closest('fieldset');
    if (fs) {
      var rangeRow = document.createElement('div');
      rangeRow.style.cssText = 'padding:8px 0 0;border-top:1px dashed var(--ov-a08);margin-top:8px';
      rangeRow.appendChild(_el('div',{style:'font-size:11px;color:var(--dim);margin-bottom:4px',children:['📅 自定义日期范围导出']}));
      var exportWrapper = _el('div',{id:'exportRangeWrapper',style:'display:flex;gap:6px;align-items:center;flex-wrap:wrap'});
      rangeRow.appendChild(exportWrapper);
      exportWrapper.appendChild(createDateRangePicker('exportDateStart', 'exportDateEnd', {
        inputStyle: 'padding:3px 6px;border-radius:4px;border:1px solid var(--ov-a1);background:var(--input-bg);color:var(--text-body);font-size:11px'
      }));
      exportWrapper.appendChild(_el('select',{id:'exportRangeFormatSelect',style:'padding:3px 6px;border-radius:4px;border:1px solid var(--ov-a1);background:var(--input-bg);color:var(--text-body);font-size:11px',children:[
        _el('option',{value:'zip',children:['ZIP']}),
        _el('option',{value:'json',children:['JSON']}),
        _el('option',{value:'csv',children:['CSV']}),
        _el('option',{value:'xlsx',children:['XLSX']})
      ]}));
      exportWrapper.appendChild(_el('button',{className:'btn csp-btn-sm11 csp-btn-accent',id:'btnExportDateRange',children:['📝 导出范围']}));
      fs.appendChild(rangeRow);
      document.getElementById('btnExportDateRange').addEventListener('click', exportDateRange);
    }
  }
})();
// Inject copy button for raw JSON viewer
(function(){
  var rawDataHeader = document.getElementById('rawDataHeader');

  if (!rawDataHeader) { rawDataHeader = document.querySelector('.rawdata-header'); if (rawDataHeader) rawDataHeader.id = 'rawDataHeader'; }
  if (rawDataHeader) {
    var copyBtn = document.createElement('button');
    copyBtn.id = 'rawDataCopyBtn';
    copyBtn.className = 'btn';
    copyBtn.style.cssText = 'font-size:12px;padding:3px 10px;margin-left:4px';
    copyBtn.textContent = '📋 复制';
    copyBtn.addEventListener('click', function() {
      var content = document.getElementById('rawDataContent');
      if (!content || !content.textContent || content.textContent === '加载中...') {
        showToast('⚠️ 无可复制的内容');
        return;
      }
      navigator.clipboard.writeText(content.textContent).then(function() {
        showToast('✅ 已复制到剪贴板');
      }).catch(function() {
        showToast('❌ 复制失败');
      });
    });
    rawDataHeader.appendChild(copyBtn);
    // Issue 21: Inject Export JSON button
    var exportJsonBtn = document.createElement('button');
    exportJsonBtn.className = 'btn';
    exportJsonBtn.style.cssText = 'font-size:12px;padding:3px 10px;margin-left:4px';
    exportJsonBtn.textContent = '📥 导出 JSON';
    exportJsonBtn.addEventListener('click', function() {
      var content = document.getElementById('rawDataContent');
      if (!content || !content.textContent || content.textContent === '加载中...') { showToast('⚠️ 无可导出的内容'); return; }
      var blob = new Blob([content.textContent], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a'); a.href = url; a.download = 'raw_data_' + new Date().toISOString().substring(0, 10) + '.json';
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
      showToast('✅ JSON 已导出');
    });
    rawDataHeader.appendChild(exportJsonBtn);
    // Issue 3: Inject category filter dropdown into raw data viewer header
    var catFilterDiv = document.createElement('span');
    catFilterDiv.id = 'rawDataCatFilter';
    catFilterDiv.style.cssText = 'margin-left:8px;display:inline-flex;align-items:center;gap:4px';
    var catLabel = document.createElement('label');
    catLabel.style.cssText = 'font-size:11px;color:var(--dim)';
    catLabel.textContent = '类别:';
    catFilterDiv.appendChild(catLabel);
    var catSelect = document.createElement('select');
    catSelect.id = 'rawDataCatSelect';
    catSelect.style.cssText = 'font-size:11px;background:var(--ov-a08);border:1px solid var(--ov-a12);border-radius:4px;color:var(--text-body);padding:2px 6px';
    catSelect.addEventListener('change', function() {
      _rawDataFilter = {field: 'category', value: this.value};
      var _bd = document.getElementById('rawDataFilterBadge');
      if (this.value) {
        if (!_bd) {
          var _content = document.getElementById('rawDataContent');
          _bd = document.createElement('div');
          _bd.id = 'rawDataFilterBadge';
          _bd.style.cssText = 'font-size:12px;color:var(--info-blue);background:rgba(var(--info-blue-rgb),.12);border:1px solid rgba(var(--info-blue-rgb),.35);border-radius:4px;padding:2px 8px;margin:4px 0';
          (_content && _content.parentNode ? _content.parentNode : document.body).insertBefore(_bd, _content);
        }
        _bd.textContent = '🔍 当前筛选：分类 = ' + this.value;
      } else if (_bd) {
        _bd.remove(); // "所有" selected: no active filter, drop stale badge
      }
      renderRawDataTable(true); // filter-only change: reuse cached rows, no re-fetch
    });
    catFilterDiv.appendChild(catSelect);
    rawDataHeader.appendChild(catFilterDiv);
    // Update category options when categories are available
    function _populateCatFilter() {
      _rebuildRawDataCatSelect(document.getElementById('rawDataCatSelect'), false);
    }
    _populateCatFilter();
  }
})();
// Inject storage stats refresh button
(function(){
  var ssMgmt = document.getElementById('storageStatsMgmt');
  if (ssMgmt) {
    var refreshBtn = document.createElement('button');
    refreshBtn.id = 'storageStatsRefreshBtn';
    refreshBtn.className = 'btn';
    refreshBtn.style.cssText = 'font-size:11px;padding:2px 10px;margin-left:8px';
    refreshBtn.textContent = '🔄 刷新';
    refreshBtn.addEventListener('click', async function() {
      try {
        var r = await window.api.cmd('get-storage-stats', { bypassCache: true });
        if (r && r.ok) {
          _renderStorageStats('storageStatsContent', r);
          showToast('✅ 存储统计已刷新');
        }
      } catch(e) { console.warn('[storageRefresh]', e); }
    });
    var header = ssMgmt.querySelector('.csp-section-header') || ssMgmt.firstChild;
    if (header && header.parentNode) {
      var wrapper = document.createElement('span');
      wrapper.style.cssText = 'display:inline-flex;align-items:center';
      wrapper.appendChild(refreshBtn);
      header.parentNode.insertBefore(wrapper, header.nextSibling);
    }
  }
})();
// Inject scroll-to-latest button for monitor log panel (Issue 16)
(function(){
  if (document.getElementById('scrollToLatestBtn')) return;
  var logPanel = document.querySelector('.monitor-right') || document.getElementById('tab-monitor');
  if (!logPanel) return;
  var btn = document.createElement('button');
  btn.id = 'scrollToLatestBtn';
  btn.className = 'btn';
  btn.style.cssText = 'display:none;position:fixed;bottom:20px;right:20px;z-index:100;font-size:12px;padding:6px 14px;border-radius:20px;box-shadow:0 2px 8px var(--sh-a3)';
  btn.textContent = '⬇ 最新';
  btn.addEventListener('click', function() { if (logBox) { logBox.scrollTop = 0; } btn.style.display = 'none'; });
  document.body.appendChild(btn);
  if (logBox) {
    logBox.addEventListener('scroll', function() {
      btn.style.display = logBox.scrollTop > 200 ? 'inline-block' : 'none';
    });
  }
})();
// Wire up thumbnail strip close button (Issue 1)
(function(){
  var closeBtn = document.getElementById('dataThumbStripClose');
  if (closeBtn) closeBtn.addEventListener('click', closeDataThumbStrip);
})();
// Inject date navigation into dynamic tab (Issue 5)
(function(){
  var dynTab = $('tab-dynamic');
  if (!dynTab) return;
  // Check if already injected
  if (document.getElementById('dynDateNav')) return;
  var navBar = document.createElement('div');
  navBar.id = 'dynDateNav';
  navBar.style.cssText = 'display:flex;align-items:center;gap:6px;padding:8px 12px;margin-bottom:6px;flex-wrap:wrap';
  var prevBtn = document.createElement('button');
  prevBtn.className = 'btn';
  prevBtn.style.cssText = 'font-size:11px;padding:2px 8px';
  prevBtn.textContent = '◀ 前一天';
  prevBtn.addEventListener('click', function() { _navigateDynDate(-1); });
  navBar.appendChild(prevBtn);
  var dateInput = document.createElement('input');
  dateInput.type = 'date';
  dateInput.id = 'dynDatePicker';
  dateInput.value = todayStr();
  dateInput.style.cssText = 'font-size:11px;background:var(--ov-a08);border:1px solid var(--ov-a12);border-radius:4px;color:var(--text-body);padding:2px 6px;width:140px';
  dateInput.addEventListener('change', function() { _goDynDate(this.value); });
  navBar.appendChild(dateInput);
  var nextBtn = document.createElement('button');
  nextBtn.className = 'btn';
  nextBtn.style.cssText = 'font-size:11px;padding:2px 8px';
  nextBtn.textContent = '后一天 ▶';
  nextBtn.addEventListener('click', function() { _navigateDynDate(1); });
  navBar.appendChild(nextBtn);
  var todayBtn = document.createElement('button');
  todayBtn.className = 'btn';
  todayBtn.style.cssText = 'font-size:11px;padding:2px 8px;margin-left:4px';
  todayBtn.textContent = '📅 今天';
  todayBtn.addEventListener('click', function() { _goDynDate(todayStr()); });
  navBar.appendChild(todayBtn);
  var _dynDateNavLabel = document.createElement('span');
  _dynDateNavLabel.id = 'dynDateLabel';
  _dynDateNavLabel.style.cssText = 'font-size:11px;color:var(--dim);margin-left:4px';
  _dynDateNavLabel.textContent = '';
  navBar.appendChild(_dynDateNavLabel);
  // Prepend to dynamic tab content
  dynTab.insertBefore(navBar, dynTab.firstChild);
  function _navigateDynDate(delta) {
    var picker = document.getElementById('dynDatePicker');
    if (!picker) return;
    var d = new Date(picker.value + 'T12:00:00');
    d.setDate(d.getDate() + delta);
    var dk = dateKey(d);
    _goDynDate(dk);
  }
  function _goDynDate(dk) {
    var picker = document.getElementById('dynDatePicker');
    if (picker) picker.value = dk;
    var target = new Date(dk + 'T00:00:00');
    var now = new Date();
    now.setHours(0, 0, 0, 0);
    var diffMs = now - target;
    var diffBlocks = Math.max(0, Math.round(diffMs / BLOCK_DURATION_MS));
    var offset = Math.max(0, Math.floor(diffBlocks / HEATMAP_BLOCKS));
    var lbl = document.getElementById('dynDateLabel');
    if (lbl) {
      var daysAgo = Math.round(diffMs / MS_PER_DAY);
      lbl.textContent = daysAgo === 0 ? '(今天)' : daysAgo === 1 ? '(昨天)' : '(' + daysAgo + '天前)';
    }
    loadSummariesData(offset);
  }
})();
// ── Export schedule IPC handlers ──
window._saveExportSchedule = async function(patch) {
  var scheduleEl = document.getElementById('exportScheduleSelect');
  var formatEl = document.getElementById('exportScheduleFormat');
  var timeInput = document.getElementById('exportScheduleTime');
  var schedule = (scheduleEl && scheduleEl.value) || 'none';
  var format = (formatEl && formatEl.value) || 'xlsx';
  var p = patch || {};
  var mergedSchedule = p.schedule || schedule;
  var mergedFormat = p.format || format;
  var mergedTime = p.exportTime || (timeInput ? timeInput.value : '') || '02:00';
  if (timeInput) timeInput.style.display = (mergedSchedule === 'daily' || mergedSchedule === 'weekly') ? 'inline-block' : 'none';
  try {
    // R15：检查返回 ok——preload 已把 invoke 拒绝转换为 resolved {ok:false}，await 不会抛错，
    // 原 catch 对 IPC 失败无效，失败路径永远落到 ✅。成功才显示✅，失败如实提示。
    var r = await window.api.cmd('set-export-schedule', { schedule: mergedSchedule, format: mergedFormat, exportTime: mergedTime });
    var st = document.getElementById('exportScheduleStatus');
    if (r && r.ok) {
      if (st) { st.textContent = '✅ 定时导出已设置'; st.style.color = 'var(--work)'; st.style.display = 'block'; setTimeout(function(){st.style.display='none';}, 2000); }
    } else {
      console.warn('[saveExportSchedule] rejected:', r && (r.reason || r.error));
      if (st) { st.textContent = '❌ 定时导出设置失败'; st.style.color = 'var(--danger)'; st.style.display = 'block'; setTimeout(function(){st.style.display='none';}, 3000); }
    }
  } catch(e) { console.warn('[saveExportSchedule]', e); showToast('❌ 保存失败: ' + ((e && e.message) || e)); }
};
window.saveExportSchedule = function(value) { return window._saveExportSchedule({ schedule: value }); };
window.saveExportScheduleFormat = function(value) { return window._saveExportSchedule({ format: value }); };
window.saveExportScheduleTime = function(value) { return window._saveExportSchedule({ exportTime: value || '02:00' }); };
async function loadExportSchedule() {
  try {
    var r = await window.api.cmd('get-export-schedule');
    if (!r) return;
    // R16：enabled===false 时强制 schedule='none'——杜绝「默认 enabled:false + schedule:'daily'」的旧数据
    // 或手改 settings.json 的不一致状态导致 UI 误显示『每日』、用户改格式时意外开启每日自动导出。
    var effSchedule = (r.enabled === false) ? 'none' : (r.schedule || 'none');
    var scheduleEl = document.getElementById('exportScheduleSelect');
    if (scheduleEl && effSchedule) scheduleEl.value = effSchedule;
    // enabled is omitted — schedule select's 'none' value implies disabled
    var formatEl = document.getElementById('exportScheduleFormat');
    if (formatEl && r.format) formatEl.value = r.format;
    var timeInput = document.getElementById('exportScheduleTime');
    if (timeInput) {
      timeInput.value = r.exportTime || '02:00';
      timeInput.style.display = (effSchedule === 'daily' || effSchedule === 'weekly') ? 'inline-block' : 'none';
    }
  } catch(e) { console.warn('[loadExportSchedule]', e); }
}
// Validate fontSize query parameter from loadFile to prevent reflected XSS
try {
  var _qs = new URLSearchParams(window.location.search);
  var _fs = _qs.get('fontSize');
  if (_fs) {
    var _fsNum = parseInt(_fs, 10);
    if (_fsNum >= 8 && _fsNum <= 48 && String(_fsNum) === _fs) {
      applyFontSize(_fsNum);
    }
  }
} catch(_qse) { console.warn('[fontSize query]', _qse); }

// ── Shared screenshot response extractor (get-screenshots → screenshots|files|images) ──
function _scrExtractor(res) { return (res && res.screenshots) || (res && res.files) || (res && res.images) || []; }
function _recExtractor(res) { return (res && res.records) || []; }
// Normalize a screenshot item: string path → { path, filename, time }
function _normalizeScItem(item) {
  return typeof item === 'string' ? { path: item, filename: item.replace(/\\/g, '/').split('/').pop(), time: '' } : item;
}

// ── Backup progress listener (preload exposes onBackupProgress) ──
if (window.api && window.api.onBackupProgress) {
  window.api.onBackupProgress(function(data) {
    if (!data) return;
    var pct = data.total > 0 ? Math.round(data.current / data.total * 100) : 0;
    var st = document.getElementById('backupStatus');
    var _bpLabel = (data.phase === 'upload') ? (_formatBytes(data.current) + '/' + _formatBytes(data.total)) : (data.current + '/' + data.total);
    if (st) st.textContent = '⏳ 备份中 ' + pct + '% (' + _bpLabel + ')';
  });
}

// ── Import progress listener (preload exposes onImportProgress) ──
if (window.api && window.api.onImportProgress) {
  window.api.onImportProgress(function(data) {
    if (!data) return;
    var pct = data.total > 0 ? Math.round(data.current / data.total * 100) : 0;
    var st = document.getElementById('dataMgmtStatus');
    if (st) { st.textContent = '⏳ 导入中 ' + pct + '% (' + data.current + '/' + data.total + ')'; st.style.display = 'block'; st.style.color = ''; }
  });
}

// ── Backup notification (preload exposes onBackupNotification, set up UI handler here) ──
if (window.api && window.api.onBackupNotification) {
  window.api.onBackupNotification(function(data) {
    if (!data) return;
    if (data.ok) {
      // R9：备份加密失败但保留了明文 session dir —— 必须醒目警告（隐私契约静默降级不可接受）
      if (data.localEncryptionFailed) {
        showToast('⚠️ 备份加密失败，备份已以明文存储——请检查磁盘空间/密钥后重试');
        loadBackupInfo();
        return;
      }
      showToast('✅ 备份完成' + ((data.totalSize || data.totalFiles) ? ' (' + _formatBytes(data.totalSize || 0) + ' · ' + (data.totalFiles || 0) + ' 个文件)' : ''));
      loadBackupInfo();
    } else if (data.error) {
      showToast('❌ 备份失败: ' + data.error);
    } else {
      showToast('💾 备份通知');
    }
  });
}

// ── Export notification (preload exposes onExportNotification; scheduled auto-export result toast) ──
if (window.api && window.api.onExportNotification) {
  window.api.onExportNotification(function(data) {
    if (!data) return;
    showToast((data.ok ? '✅ ' : '❌ ') + (data.message || (data.ok ? '自动导出完成' : '自动导出失败')));
  });
}

// ── Export progress toast: reuse a single DOM node so high-frequency ticks don't churn toasts ──
var _exportProgressToast = null;
var _exportProgressToastTimer = null;
function _updateExportProgressToast(msg) {
  var container = document.getElementById('toastContainer');
  if (!_exportProgressToast) {
    _exportProgressToast = document.createElement('div');
    _exportProgressToast.className = 'toast toast-info';
    _exportProgressToast.style.opacity = '1';
    _exportProgressToast.style.transform = '';
    container.appendChild(_exportProgressToast);
  }
  _exportProgressToast.textContent = msg;
  // Reset the fade-out timer on every tick so the toast stays visible during the export
  if (_exportProgressToastTimer) clearTimeout(_exportProgressToastTimer);
  _exportProgressToastTimer = setTimeout(function() {
    if (_exportProgressToast && _exportProgressToast.parentNode) {
      _exportProgressToast.parentNode.removeChild(_exportProgressToast);
    }
    _exportProgressToast = null;
    _exportProgressToastTimer = null;
  }, TOAST_DEFAULT_DURATION_MS + TOAST_CLEANUP_MS);
}
function _hideExportProgressToast() {
  if (_exportProgressToastTimer) { clearTimeout(_exportProgressToastTimer); _exportProgressToastTimer = null; }
  if (_exportProgressToast && _exportProgressToast.parentNode) {
    _exportProgressToast.parentNode.removeChild(_exportProgressToast);
  }
  _exportProgressToast = null;
}

// ── Export progress notification (wires to progress bar in data management section) ──
if (window.api && window.api.onExportProgress) {
  window.api.onExportProgress(function(data) {
    if (!data) return;
    var current = data.current || 0;
    var total = data.total || 1;
    var pct = Math.round(current / total * 100);
    // Update progress bar if visible
    var container = document.getElementById('exportProgressContainer');
    var fill = document.getElementById('exportProgressFill');
    var label = document.getElementById('exportProgressLabel');
    var cancelBtn = document.getElementById('exportCancelBtn');
    // [missing-abort-control] Track the active exportId + reveal ✕ 取消导出 while an export is running
    if (data.exportId) _activeExportId = data.exportId;
    if (container) container.style.display = 'flex';
    if (fill) fill.style.width = pct + '%';
    if (label) label.textContent = pct + '%';
    if (cancelBtn && _activeExportId) cancelBtn.style.display = 'inline-block';
    // Update a single reused toast instead of creating a new DOM node per tick
    _updateExportProgressToast('📤 导出中 ' + pct + '% (' + current + '/' + total + ')');
    // Hide progress bar + toast on completion
    if (current >= total) {
      _hideExportProgressToast();
      if (cancelBtn) cancelBtn.style.display = 'none';
      _activeExportId = null;
      if (container) setTimeout(function() { container.style.display = 'none'; }, 3000);
    }
  });
}

// [missing-abort-control] ✕ 取消导出 button — aborts the in-flight export via IPC
(function() {
  var cancelBtn = document.getElementById('exportCancelBtn');
  if (!cancelBtn) return;
  cancelBtn.addEventListener('click', function() {
    if (!_activeExportId || !window.api || !window.api.cmd) return;
    cancelBtn.disabled = true;
    window.api.cmd('abort-export', { exportId: _activeExportId }).then(function(r) {
      cancelBtn.disabled = false;
      // The export call itself resolves with {ok:false, reason:'export_aborted'}, which
      // _withDataMgmtStatus handles by hiding the bar + toasting the cancellation.
      if (!r || !r.ok) showToast('⚠️ 取消失败: ' + ((r && r.reason) || '未知'));
    }).catch(function(e) {
      cancelBtn.disabled = false;
      showToast('⚠️ 取消失败: ' + e.message);
    });
  });
})();

// [missing-abort-control] Shared helper to hide/clear the export progress UI (success / error / abort paths)
function _hideExportProgress(container, fill, label, btn, width, text) {
  if (fill && width !== undefined) fill.style.width = width;
  if (label && text !== undefined) label.textContent = text;
  if (btn) btn.style.display = 'none';
  if (container) container.style.display = 'none';
}

// ── Certificate pending fingerprint (custom endpoint approval dialog) ──
// Main sends 'cert-pending-fingerprint' when a custom endpoint's cert fingerprint
// is not yet trusted; prompt the user to trust or reject it via IPC.
if (window.api && window.api.onCertPendingFingerprint) {
  window.api.onCertPendingFingerprint(function(data) {
    if (!data || !data.hostname) return;
    var h = data.hostname;
    var shortFp = data.fingerprint ? data.fingerprint.substring(0, 24) : '';
    var trust = window.confirm(
      '检测到自定义端点证书指纹未受信任\n\n主机: ' + h + '\n指纹: ' + shortFp + '...\n\n是否信任此证书指纹？\n(点击“取消”则拒绝该证书)'
    );
    var cmd = trust ? 'trust-pending-fingerprint' : 'reject-pending-fingerprint';
    window.api.cmd(cmd, { hostname: h }).then(function(r) {
      if (r && r.ok) {
        showToast(trust ? '✅ 已信任证书指纹: ' + h : '⏹ 已拒绝证书指纹: ' + h);
      } else {
        showToast('⚠️ 证书指纹处理失败: ' + ((r && r.reason) || '未知错误'));
      }
    }).catch(function(e) { console.warn('[cert-pending-fingerprint]', e); });
  });
}

// ── Log fallback warning (preload exposes onLogFallbackWarning) ──
// Main sends 'log-fallback-warning' when the in-memory log ring overflows and
// falls back to a disk queue — surfaced as a toast so truncated/queued logs
// are not silently dropped.
if (window.api && window.api.onLogFallbackWarning) {
  window.api.onLogFallbackWarning(function(data) {
    if (!data) return;
    var qs = (typeof data.queueSize === 'number') ? data.queueSize : 0;
    showToast('⚠️ 日志写入异常，已切换至内存队列' + (qs > 0 ? '（待写入 ' + qs + ' 条）' : '') + '，数据可能延迟落盘', 6000);
  });
}

// ── Watch export format select to show/hide screenshot thumbnail option ──
(function() {
  var fmtSel = document.getElementById('exportFormatSelect');
  var scrnLbl = document.getElementById('includeScreenshotsLabel');
  var allLbl = document.getElementById('allScreenshotsLabel');
  if (fmtSel && scrnLbl) {
    function toggleScreenshotOption() {
      // [misleading-ui] ZIP now honors 🖼 含缩略图 → show the toggle for ZIP too;
      // hidden for images/xlsx/csv/json where it has no meaning.
      var fmt = fmtSel.value;
      scrnLbl.style.display = (fmt === 'pdf' || fmt === 'zip') ? 'inline-flex' : 'none';
      // allScreenshots 仅对 PDF 生效（后端限制缩略图数量）
      if (allLbl) allLbl.style.display = (fmt === 'pdf') ? 'inline-flex' : 'none';
    }
    fmtSel.addEventListener('change', toggleScreenshotOption);
    toggleScreenshotOption();
  }
})();
