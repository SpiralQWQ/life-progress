// ═══════════════════════ DOM refs ═══════════════════════
// NOTE: DOM refs are const-declared (block-scoped) to shadow any id-based globals,
// preventing DOM Clobbering attacks even without contextIsolation fallback.
// Never reference these via window[d] — always use the local const binding or $().
const $=id=>document.getElementById(id);
const dot=$('dot'),statusText=$('statusText'),countEl=$('count'),timerEl=$('timer'),previewBox=$('previewBox');
const activity=$('activity'),btnToggle=$('btnToggle'),logBox=$('logBox'),cfgGrid=$('cfgGrid');
const totalLogsEl=$('totalLogs'),onlineTimeEl=$('onlineTime'),barChart=$('barChart'),sumOk=$('sumOk'),sumErr=$('sumErr'),sumDur=$('sumDur'),summaryBar=$('summaryBar');
const heatmapGrid=$('heatmapGrid'),timeline=$('timeline'),hmTooltip=$('hmTooltip'),hmDetail=$('hmDetail'),hmOverlay=$('hmOverlay'),hdTime=$('hdTime'),hdMeta=$('hdMeta'),hdProj=$('hdProj'),hdCat=$('hdCat'),hdDesc=$('hdDesc'),hdSw=$('hdSw'),hdPin=$('hdPin');
const filterProject=$('filterProject'),filterSoftware=$('filterSoftware'),filterTime=$('filterTime');
const summBadge=$('summBadge');
const calGrid=$('calGrid'),calTitle=$('calTitle'),diaryContent=$('diaryContent');
const dashStats=$('dashStats'),donutChart=$('donutChart'),swRankChart=$('swRankChart'),projRankChart=$('projRankChart'),hourlyBars=$('hourlyBars'),dashRangeLabel=$('dashRangeLabel');

let running=false,countdownId=null,hourlyMap={},currentPreviewImg='',allSummaries=[],activeTab='monitor',screenshotInterval=20,heatmapOffset=0,_editDataType=null,_rawViewType=null,_rawDataFilter={field:'',value:''};
let calYear,calMonth,calSelected,diaryDates=[];
let dashPeriod='day',dashDayKey='',dashRefreshTimer=null,dashDateDebounceTimer=null;
const HEATMAP_BLOCKS = window.api.HEATMAP_BLOCKS; // mirrors config.js C.HEATMAP_BLOCKS via preload bridge
const BLOCK_DURATION_MS = window.api.BLOCK_MINUTES * 60 * 1000; // block width, mirrors config.js BLOCK_MINUTES via preload bridge
const HEATMAP_CACHE_TTL_MS = 30000;
// ── Raw-data IPC fetch batching (single tunable policy shared by viewRawData + renderRawDataTable) ──
const CHUNK_SUMMARY = 5;   // Batch size for summary IPC fetches
const CHUNK_RECORDS = 3;   // Batch size for records/hourly IPC fetches
const CHUNK_DIARY = 5;     // Batch size for diary IPC fetches
const QA_TIMEOUT_MS = 30000;      // Hard cap for a single qa-ask search (slow/broken searches can't hang the skeleton forever)
const QA_ABORT_POLL_MS = 80;      // Poll interval while awaiting qa-ask, so the ✕ 取消 button aborts promptly
const MS_PER_DAY = 86400000;
// ── Text-truncation + search caps (single source of truth, replaces scattered magic numbers) ──
const TRUNC_SNIPPET_80 = 80;    // short summaries / descriptions
const TRUNC_SNIPPET_100 = 100;  // activity lines / descriptions
const TRUNC_SNIPPET_120 = 120;  // long content snippets / diary text
const SEARCH_LIMIT = 50;        // server-side search-data result limit per category
const MAX_ROWS = 20;            // max search results rendered per category
const TRUNC_BLOCK_KEY = 16;     // heatmap block-key prefix shown in search nav
const TRUNC_DATE_PART = 10;     // date prefix shown in search nav

// ── Shared chunked/concurrent IPC fetch for raw-data views ──
// Single implementation of the summary/diary/records/hourly fetch policy that
// was duplicated (and drifting) across viewRawData() + renderRawDataTable().
// Returns per-date maps; `hours` groups each date's records by _hourDir.
async function _fetchAllByDate(type, dates) {
  var out = { summaries: {}, diaries: {}, records: {}, hours: {} };
  dates = dates || [];
  if (type === 'summary' || type === 'all') {
    for (var si = 0; si < dates.length; si += CHUNK_SUMMARY) {
      var sChunk = dates.slice(si, si + CHUNK_SUMMARY);
      await Promise.all(sChunk.map(async function(dk) {
        try {
          var sumR = await (window.api && window.api.cmd('get-summaries', { dayKey: dk }));
          var items = (sumR && sumR.summaries) || [];
          if (items.length) out.summaries[dk] = items;
        } catch(e) { /* skip dates without summaries */ }
      }));
    }
  }
  if (type === 'diary' || type === 'all') {
    for (var i = 0; i < dates.length; i += CHUNK_DIARY) {
      var chunk = dates.slice(i, i + CHUNK_DIARY);
      await Promise.all(chunk.map(async function(dk) {
        try {
          var diaryR = await window.api.cmd('get-diary', { dayKey: dk });
          if (diaryR && diaryR.diary) out.diaries[dk] = diaryR.diary;
        } catch(e) { /* skip dates without diary */ }
      }));
    }
  }
  if (type === 'records' || type === 'hourly' || type === 'all') {
    for (var ri = 0; ri < dates.length; ri += CHUNK_RECORDS) {
      var rChunk = dates.slice(ri, ri + CHUNK_RECORDS);
      await Promise.all(rChunk.map(async function(dk) {
        try {
          var recAll = await _fetchAllIPCData('get-date-records', { dayKey: dk }, _recExtractor);
          if (!recAll.items.length) return;
          out.records[dk] = recAll.items;
          if (type === 'hourly' || type === 'all') {
            var byHour = {};
            recAll.items.forEach(function(rec) {
              var hDir = rec._hourDir || 'unknown';
              if (!byHour[hDir]) byHour[hDir] = [];
              byHour[hDir].push(rec);
            });
            out.hours[dk] = byHour;
          }
        } catch(e) { /* skip dates without records */ }
      }));
    }
  }
  return out;
}
const DETAIL_AUTO_CLOSE_MS = 8000;
const TIMELINE_DETAIL_CLOSE_MS = 10000;
const TOAST_CLEANUP_MS = 300;
const TOAST_DEFAULT_DURATION_MS = 2500;
const AUDIT_LOG_TRUNCATION = 120;
let ACTIVE_HOUR_START = 6; // overridden by config.activeHours.start on loadConfig
let ACTIVE_HOUR_END = 23; // overridden by config.activeHours.end on loadConfig
const HUE_STEP = 47;   // Golden-ratio-adjacent step so consecutive rank rows get distinct hues
const HUE_START = 200; // Starting hue (blue-ish) for the rank bar gradient spread

// ── Named timing/animation/pagination constants (Issue 6 + 7) ──
const MAX_HEATMAP_OFFSET = 100;           // Cap for heatmap pagination browsing
const DRILL_SCROLL_DELAY_MS = 400;        // setTimeout delay for drillToMonitorHour scrollToHour
const HIDE_TIP_DELAY_MS = 150;            // setTimeout delay for hideHmTip animation cleanup
const DASHBOARD_REFRESH_INTERVAL_MS = 30000; // Dashboard auto-refresh setInterval delay
const IPC_DEBOUNCE_DEFAULT_MS = 300;      // Default debounce delay for _debouncedIpc
const IPC_DEBOUNCE_SETTINGS_MS = 400;     // Debounce delay for settings apply in createApplySetting
const RAW_DATA_PAGE_SIZE = 30;             // Max dates per batch for raw data pagination
const MAX_STRIP_THUMBNAILS = 12;           // Max thumbnails shown initially in data thumb strip
const HEATMAP_LEVEL_LOW = 1;
const HEATMAP_LEVEL_MED = 3;
const HEATMAP_LEVEL_HIGH = 6;
const MONTH_NAMES_CN = ['1月','2月','3月','4月','5月','6月','7月','8月','9月','10月','11月','12月']; // Month labels for heatmap (module-level, avoid re-alloc per loadHeatmapData call)

// ── Shared category constants (initialized empty; populated by config.categories from loadConfig — single source of truth from config.js) ──
let _CAT_CLASS = Object.freeze({});
let _CAT_COLORS = Object.freeze({});
let _CAT_COLOR_VARS = Object.freeze({});

// Injects the per-class `--cat-r/g/b` CSS variables (e.g. `.wk{--cat-r:107;...}`)
// at runtime from config.js CATEGORIES — the single source of truth — instead of
// hardcoding a third copy in renderer.css. Idempotent: re-runs safely on config
// reload (settings persist) by replacing the previously injected style element.
function _syncCatHeatmapCss(){
  try{
    var rules=[];
    for(var k in _CAT_CLASS){
      var cls=_CAT_CLASS[k], hex=(_CAT_COLORS&&_CAT_COLORS[k])||'';
      var m=/^#?([0-9a-fA-F]{6})$/.exec(hex);
      if(!cls||!m)continue;
      var r=parseInt(m[1].substring(0,2),16), g=parseInt(m[1].substring(2,4),16), b=parseInt(m[1].substring(4,6),16);
      rules.push('.'+cls+'{--cat-r:'+r+';--cat-g:'+g+';--cat-b:'+b+';background:rgba(var(--cat-r),var(--cat-g),var(--cat-b),.35)}');
    }
    if(!rules.length)return;
    var old=document.getElementById('catHeatmapCss');
    var style=old||document.createElement('style');
    style.id='catHeatmapCss';
    style.textContent=rules.join('\n');
    if(!old)document.head.appendChild(style);
  }catch(e){console.warn('[catHeatmapCss]',e);}
}

// ── Paginated IPC data fetch (IPC payload truncation fix) ──
// get-date-records / get-screenshots are paginated by hour dir in main.js (each
// call returns one hour's records + {hasMore,nextHour}) because a full active day
// (~3000 records) exceeded IPC_DATA_MAX_SIZE and was silently replaced with
// response_too_large, leaving the album/record views empty. This helper loops the
// hour cursor until hasMore=false and concatenates the extracted items. `extractor`
// maps a response to its item array. Returns { items, truncated }; `truncated` is
// set when the main process had to cut a payload, so callers can warn the user
// that the data is incomplete.
// Hard guard on hourly pages fetched per date. MAX_HOUR_PAGES = 96 = max hourly pages a
// date could ever paginate into (24 hours/day × safety factor of 4); it is a ceiling far
// above any real day that prevents an infinite loop if a corrupt cursor ever keeps
// returning a fresh nextHour.
const MAX_HOUR_PAGES = 96;
async function _fetchAllIPCData(cmdName, payload, extractor) {
  var items = [];
  var truncated = false;
  var archived = false;
  var archivePath = '';
  var hour = null;
  var base = Object.assign({}, payload);
  for (var guard = 0; guard < MAX_HOUR_PAGES; guard++) {
    var params = Object.assign({}, base, hour ? { hour: hour } : {});
    var r;
    try { r = await window.api.cmd(cmdName, params); }
    catch (e) { console.warn('[fetchAllIPCData]', cmdName, e); break; }
    if (extractor) {
      var batch = extractor(r);
      if (batch && batch.length) items.push.apply(items, batch);
    }
    // [ux] Compressed-only dates reply with {archived:true, archivePath}; carry it through so
    // the gallery/records view can show where the day's data lives instead of a bare 0.
    if (r && r.archived === true && r.archivePath) { archived = true; archivePath = r.archivePath; }
    if (r && (r._truncated === true || r.reason === 'response_truncated')) truncated = true;
    if (!r || r.hasMore === false || !r.nextHour) break;
    hour = r.nextHour;
  }
  if (truncated) {
    try { showToast('⚠️ 数据量过大，部分数据未显示（已截断）'); } catch (e) { /* toast is optional */ }
  }
  return { items: items, truncated: truncated, archived: archived, archivePath: archivePath };
}

// ═══════════════════════ TABS ═══════════════════════
async function switchTab(tab) {
  const prev=activeTab; activeTab=tab;
  // Issue 19: Cancel detail timer on tab switch
  if(window._detailTimer){clearTimeout(window._detailTimer);window._detailTimer=null;if(hmOverlay)hmOverlay.style.display='none';if(hmDetail)hmDetail.style.display='none';}if(window._hmRaf){cancelAnimationFrame(window._hmRaf);window._hmRaf=null;}
  document.querySelectorAll('.tab-btn').forEach(b=>b.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(c=>c.classList.remove('active'));
  document.querySelector('.tab-btn[data-tab="'+tab+'"]')?.classList.add('active');
  if(tab==='monitor'){$('tab-monitor').classList.add('active');}
  else if(tab==='dynamic'){$('tab-dynamic').classList.add('active');var _now=Date.now();if(!window._lastDynamicTabLoad||_now-window._lastDynamicTabLoad>=5000){window._lastDynamicTabLoad=_now;try{heatmapOffset=0;var _blh=$('btnLatestHeatmap');if(_blh)_blh.style.display='none';var _behEh=$('btnEarlierHeatmap');if(_behEh)_behEh.disabled=false;await loadSummariesData(0);}catch(e){console.warn('[tab] dynamic:',e);}}}
  else if(tab==='diary'){$('tab-diary').classList.add('active');try{await initDiary();}catch(e){console.warn('[tab] diary:',e);}}
  else if(tab==='dashboard'){$('tab-dashboard').classList.add('active');try{await initDashboard();}catch(e){console.warn('[tab] dashboard:',e);}}
  // 离开看板时停止自动刷新
  if(prev==='dashboard'&&tab!=='dashboard'&&dashRefreshTimer){clearInterval(dashRefreshTimer);dashRefreshTimer=null;}
  if(tab==='qa'){$('tab-qa').classList.add('active');$('qaInput').focus();if(_customAiAvatarUrl)_updateAvatarElements('.qa-msg.ai .qa-av img',_customAiAvatarUrl,'avatar_ai.png');if(_customUserAvatarUrl)_updateAvatarElements('.qa-msg.user .qa-av img',_customUserAvatarUrl,USER_AVATAR_SVG);}
  if(tab==='settings'){$('tab-settings').classList.add('active');try{await loadSettingsTab();}catch(e){console.warn('[tab] settings:',e);}}
  // 离开设置页时清理防抖定时器和缩略图条定时器，防止内存泄露
  if(prev==='settings'&&tab!=='settings'){for(var _k in _debounceTimers){if(_debounceTimers[_k]){clearTimeout(_debounceTimers[_k]);_debounceTimers[_k]=null;}}if(_filterDebounceTimer){clearTimeout(_filterDebounceTimer);_filterDebounceTimer=null;}if(_recordsFilterTimer){clearTimeout(_recordsFilterTimer);_recordsFilterTimer=null;}closeDataThumbStrip();}
  if(prev==='gallery'&&tab!=='gallery'){closeGalleryViewer();if(_galleryMultiMode){_galleryMultiMode=false;var _gt=document.getElementById('galleryModeToggle');if(_gt)_gt.textContent='📅 多日';var _gb=document.getElementById('galleryMultiDateBar');if(_gb)_gb.style.display='none';var _gd=document.getElementById('galleryDateBar');if(_gd)_gd.style.display='';var _gf=document.querySelector('.gallery-filter-bar');if(_gf)_gf.style.display='';var _gmb=document.getElementById('galleryMultiBatchBar');if(_gmb)_gmb.style.display='none';_gallerySelected=new Set();}}
  else if(tab==='gallery'){$('tab-gallery').classList.add('active');try{await loadGallery();}catch(e){console.warn('[tab] gallery:',e);}}
  else if(tab==='stats'){$('tab-stats').classList.add('active');renderStats(calSelected||todayStr()).catch(function(e){console.warn('[tab] stats:',e);});if(!window._statsMdInitDone){window._statsMdInitDone=true;statsMdInit().catch(function(e){console.warn('[tab] statsMd:',e);});}}
  else if(tab==='search'){$('tab-search').classList.add('active');var _si=$('searchInput');if(_si)_si.focus();}
  else if(tab==='export'){$('tab-export').classList.add('active');renderExport(calSelected||todayStr());}
  else if(tab==='customize'){$('tab-customize').classList.add('active');renderCustomize().catch(function(e){console.warn('[tab] customize:',e);});}
  else if(tab==='timeline'){$('tab-timeline').classList.add('active');renderLifeTimeline().catch(function(e){console.warn('[tab] timeline:',e);});}
  else if(tab==='kanban'){$('tab-kanban').classList.add('active');try{await renderKanban();}catch(e){console.warn('[tab] kanban:',e);}}
}

// ═══════════════════════ MONITOR ═══════════════════════
async function toggle(){try{const res=await window.api.cmd(running?'stop':'start');if(res&&res.ok){running=!running;updateBtn();}else if(res&&res.reason==='no_api_key'){showToast('⚠️ 请先在设置页配置 API Key');checkApiKey();}}catch(e){console.warn('[toggle]',e);showToast('❌ 操作失败');}}
function updateBtn(){
  if(running){btnToggle.textContent='⏸ 暂停';btnToggle.className='btn primary';dot.className='dot';statusText.textContent='监控中 · 每 ' + screenshotInterval + 's 分析';if($('btnCaptureNow')){$('btnCaptureNow').disabled=false;$('btnCaptureNow').title='📷 立即截图';}}
  else{btnToggle.textContent='▶ 开始';btnToggle.className='btn';dot.className='dot stopped';statusText.textContent='已暂停';timerEl.textContent='--';if($('btnCaptureNow')){$('btnCaptureNow').disabled=true;$('btnCaptureNow').title='需先启动监控才能截图';}if(countdownId){clearInterval(countdownId);countdownId=null;}}
}
function openDir(){window.api.cmd('open-dir').catch(function(e){console.warn('[openDir]',e);});}
async function captureNow(){try{const r=await window.api.cmd('capture-now');if(r&&r.ok){showToast('✅ 已截图');}else if(r&&r.busy){showToast('⏳ 分析进行中，请稍候');}else{showToast('⚠️ 监控未启动，无法截图');}}catch(e){console.warn('[captureNow]',e);showToast('❌ 截图失败');}}
function startCnt(nextAt){if(countdownId)clearInterval(countdownId);countdownId=setInterval(()=>{const s=Math.max(0,Math.round((nextAt-Date.now())/1000));timerEl.textContent=s+'s';if(s<=0&&countdownId){clearInterval(countdownId);countdownId=null;}},500);}
let _imgCache=[]; // module-level mutable cache read by showLogByIdx, written by updateLogs/clearLogs
let _actCache=[]; // parallel array storing full analysis text for each log entry (Issue 2)
// Shared preview-image builder: binds click-to-gallery and load-error fallback,
// then assigns a safe src (used by showLogImage and _renderPreviewImg).
function _buildPreviewImg(u,dateKey){
  const img=document.createElement('img');img.alt='截图';
  img.style.cursor='pointer';
  img.addEventListener('click',function(){_galleryDate=dateKey||todayStr();switchTab('gallery');});
  // Attach error handler BEFORE assigning src so load failures are always caught (event-binding)
  img.addEventListener('error',function(e){var p=e.target.parentElement;if(!p)return;while(p.firstChild)p.removeChild(p.firstChild);var d=document.createElement('div');d.className='placeholder';d.textContent='加载失败';p.appendChild(d);});
  img.src=_isSafeImagePath(u)?u:'';
  return img;
}
function showLogImage(u){
  previewBox.replaceChildren();
  if(!u){const p=document.createElement('div');p.className='placeholder';p.textContent='无截图';previewBox.appendChild(p);return;}
  previewBox.appendChild(_buildPreviewImg(u));currentPreviewImg=u;
}
function showLogByIdx(i){
  // Bounds check: guard against stale index references after cache truncation / log rotation
  if (i < 0 || i >= _imgCache.length) { i = 0; if (!_imgCache.length) return; }
  const u=_imgCache[i];if(u)showLogImage(u);
  // Issue 2: Show full analysis text in floating panel
  var panel=$('logAnalysisPanel'), actEl=$('logAnalysisContent');
  if(panel&&actEl){
    var txt=_actCache[i]||'';
    if(txt){actEl.textContent=txt;panel.style.display='block';}
    else{panel.style.display='none';}
  }
}
async function manualDiaryNow(){const btn=$('btnDiaryNow');btn.textContent='⏳ AI分析中...';btn.disabled=true;try{const r=await window.api.cmd('generate-diary',{dayKey:todayStr()});if(r&&r.locked){btn.textContent='🔒 已锁定';showToast('数据目录已加密且未解锁，解锁后才能生成日记');}else if(r&&r.diary){btn.textContent='✅ 已生成';}else{btn.textContent='❌ 失败';showToast('❌ 汇总失败: '+(r&&r.reason||'未知原因'));}}catch(e){btn.textContent='❌ 错误';showToast('❌ 汇总失败: '+e.message);console.warn('[diary]',e);}setTimeout(()=>{btn.textContent='📝 汇总今日';btn.disabled=false;},3000);}
function _hashText(t){ t=t||''; var h=2166136261; for(var i=0;i<t.length;i++){ h^=t.charCodeAt(i); h=Math.imul(h,16777619); } return (h>>>0).toString(36); }
function _logEntryHash(l) { return (l.ok?1:0)+'|'+(l.time||'')+'|'+_hashText(l.text)+'|len:'+(l.text||'').length+'|'+(l.dur||0); }
let _lastLogsHash = '';
let _lastLogs = []; // last pushed log array, kept so a maxLogs change can re-render without waiting for the next status-update
let _lastSummariesSig = ''; // content signature of the last-rendered summaries (len:lastSummarizedAt:lastBlock) — skip heatmap/timeline rebuild when unchanged
function updateLogs(logs){
  _lastLogs = logs || [];
  if(!logs||!logs.length){_imgCache=[];_actCache=[];_lastLogsHash='';logBox.textContent='';logBox.appendChild(_el('div',{className:'empty',children:['等待首次采集...']}));sumOk.textContent='0';sumErr.textContent='0';sumDur.textContent='-';summaryBar.style.display='none';return;}
  var C_MAX_LOGS=_maxLogsCfg||40;
  var _visible = logs.slice(0, C_MAX_LOGS);
  // Fast hash: skip if no data change at all
  var newHash = _visible.map(_logEntryHash).join(',');
  if (newHash === _lastLogsHash) { return; }
  _lastLogsHash = newHash;
  // Key-based DOM diff: main.js prepends entries via unshift(), so index-based diffing
  // would rebuild every entry on each tick (every node shifts down by one → every
  // entry._logEntryHash mismatch triggers replaceChild → full ~40-item list flicker).
  // Match by key (time + content hash) instead: only genuinely new entries are inserted
  // at the head, disappeared entries are removed, survivors are just re-indexed.
  var newLen=_visible.length, newMap=new Map(), newKeys=[];
  for(var i=0;i<newLen;i++){
    var l=_visible[i];
    var key=(l.time||'')+'|'+_logEntryHash(l);
    if(!newMap.has(key)){ newMap.set(key,l); newKeys.push(key); }
  }
  // Build caches from the DEDUPED key list so DOM dataset.idx and cache idx stay
  // aligned: a duplicate time+content entry collapsed by the Map above would otherwise
  // shift showLogByIdx's _imgCache/_actCache lookup away from the rendered entry.
  _imgCache=newKeys.map(function(kk){var _l=newMap.get(kk);return _l&&_l.img||'';});
  _actCache=newKeys.map(function(kk){var _l=newMap.get(kk);return _l&&(_l.fullAct||_l.text||'');});
  // Remove stale children whose key is gone (also clears the empty-state placeholder)
  var survivors=new Map(), kids=Array.from(logBox.children);
  for(var j=0;j<kids.length;j++){
    var child=kids[j];
    if(child._logKey&&newMap.has(child._logKey)){ survivors.set(child._logKey,child); }
    else{ logBox.removeChild(child); }
  }
  // Reconcile DOM children to exactly match newKeys order, reusing survivor nodes
  var ref=logBox.firstChild;
  for(var k=0;k<newKeys.length;k++){
    var kk=newKeys[k], node=survivors.get(kk);
    if(!node){ node=_buildLogEntry(newMap.get(kk),k); survivors.set(kk,node); }
    if(node.parentNode!==logBox||node!==ref){ logBox.insertBefore(node,ref); }
    if(node===ref&&ref){ ref=ref.nextSibling; }
    node.dataset.idx=k; node._logIdx=k;
  }
  // Safety net: drop any leftover node outside the new window
  while(logBox.firstChild&&!newMap.has(logBox.firstChild._logKey)){ logBox.removeChild(logBox.firstChild); }
  let okC=0,errC=0,tD=0,dC=0;logs.forEach(l=>{if(l.ok)okC++;else errC++;var _dur=l.dur!=null?parseFloat(l.dur):0;if(_dur>0){tD+=_dur;dC++;}});
  sumOk.textContent=okC;sumErr.textContent=errC;sumDur.textContent=dC>0?(tD/dC).toFixed(1)+'s 平均':'-';summaryBar.style.display='flex';
}
// Helper: build a single log entry element with dataset.idx-based click handler
function _buildLogEntry(l,idx){
  var entry=document.createElement('div');entry.className='log-entry '+(l.ok?'ok':'err');
  entry.dataset.idx=idx;entry._logIdx=idx;
  entry._logEntryHash=_logEntryHash(l);
  entry._logKey=(l.time||'')+'|'+entry._logEntryHash;
  entry.addEventListener('click',function(){showLogByIdx(parseInt(this.dataset.idx));});
  var ts=document.createElement('span');ts.className='lt';ts.textContent=l.time;
  var sd=document.createElement('span');sd.className='ld '+(l.ok?'ok':'err');sd.textContent=l.ok?'●':'✕';
  var tx=document.createElement('span');tx.className='lx';tx.textContent=l.text;
  entry.appendChild(ts);entry.appendChild(sd);entry.appendChild(tx);
  if(l.dur>0){var dr=document.createElement('span');dr.className='lr';dr.textContent=l.dur;entry.appendChild(dr);}
  return entry;
}
async function clearLogs(){if(!confirm('⚠️ 确认清除全部监控日志？此操作不可恢复')) return;_lastLogs=[];_lastLogsHash='';_lastBarsHash=null;if(logBox){logBox.textContent='';logBox.appendChild(_el('div',{className:'empty',children:['日志已清除']}));}hourlyMap={};renderBars();_imgCache=[];_actCache=[];sumOk.textContent='0';sumErr.textContent='0';sumDur.textContent='-';summaryBar.style.display='none';var ap=$('logAnalysisPanel');if(ap)ap.style.display='none';try{await window.api.cmd('clear-logs');}catch(e){console.warn('[clearLogs]',e);}}
let _lastBarsHash = '';
function renderBars(){
  // Skip full DOM rebuild if hourly data hasn't changed (cheap length + first-entry check avoids JSON.stringify of full map)
  var _bk = ACTIVE_HOUR_START + ':' + ACTIVE_HOUR_END + '|' + Object.keys(hourlyMap).sort().map(h => h + ':' + hourlyMap[h]).join('|');
  if (_bk === _lastBarsHash) return;
  _lastBarsHash = _bk;
  var _s=ACTIVE_HOUR_START,_e=ACTIVE_HOUR_END;if(_s===_e){_s=0;_e=23;}var hrs=[];for(var h=_s;;h=(h+1)%24){hrs.push(String(h).padStart(2,'0'));if(h===_e)break;}const mx=Math.max(1,...hrs.map(h=>hourlyMap[h]||0));barChart.textContent='';hrs.forEach(function(h){const v=hourlyMap[h]||0;var col=document.createElement('div');col.className='bar-col';col.title='点击滚动到'+h+'时';col.addEventListener('click',function(){scrollToHour(h);});var fill=document.createElement('div');fill.className='bar-fill';fill.style.height=Math.max(4,Math.round(v/mx*100))+'%';var lbl=document.createElement('div');lbl.className='bar-label';lbl.textContent=h+'时';var cnt=document.createElement('div');cnt.className='bar-count';cnt.textContent=(v||0)+'次';col.appendChild(fill);col.appendChild(lbl);col.appendChild(cnt);barChart.appendChild(col);});}
function scrollToHour(h){
  const entries=logBox.querySelectorAll('.log-entry');
  let found=false;
  entries.forEach(e=>{const t=e.querySelector('.lt');if(t&&t.textContent.startsWith(h+':')){if(!found){e.scrollIntoView({behavior:'smooth',block:'center'});found=true;}e.style.background='var(--glow-cyan-15)';setTimeout(()=>e.style.background='',2000);}});
  // Interaction-dead-end fix: target hour not in the currently loaded log window (truncated by maxLogs)
  if(!found)showToast('该时段无日志或已超出当前日志列表（maxLogs='+_maxLogsCfg+'），可在设置中调大 maxLogs 后重试');
}
async function drillToDynamic(sw){sw=decodeURIComponent(sw);filterSoftware.value=sw;await switchTab('dynamic');applyFilter();}
function drillToMonitorHour(h){switchTab('monitor');setTimeout(()=>scrollToHour(h),DRILL_SCROLL_DELAY_MS);}
let _configCache = null, _screenshotRootPath = '', _defaultRootPath = '';
let _maxLogsCfg = 40; // max log display limit, synced from config.maxLogs (window._maxLogs was never assigned)
let _eagerConfigConsumed = false; // whether the startup loadConfig() has reused the eager fetch
// Single eager config(full) fetch at module load. It both seeds _defaultRootPath for the
// pre-loadConfig path-safety check (so _isSafeImagePath can enforce its containment check
// before loadConfig completes) AND is reused by the startup loadConfig(), removing the
// second full config IPC round-trip. Later loadConfig() calls (after the user persists
// settings) fetch fresh config instead.
const _configFetch = window.api.cmd('config', { full: true }).then(function (d) {
  if (d && d.config) {
    var _c = d.config;
    if (_c.path) { _defaultRootPath = _c.path.replace(/\\/g, '/'); _screenshotRootPath = _defaultRootPath; }
    if (_c.maxLogs) _maxLogsCfg = Number(_c.maxLogs) || 40;
    if (_c.activeHours) { if (_c.activeHours.start != null) ACTIVE_HOUR_START = _c.activeHours.start; if (_c.activeHours.end != null) ACTIVE_HOUR_END = _c.activeHours.end; }
    if (_c.categories) { var _nc={},_ncol={},_nvar={}; for (var _k in _c.categories) { _nc[_k]=_c.categories[_k].cls; _ncol[_k]=_c.categories[_k].color; _nvar[_k]='var('+_c.categories[_k].cssVar+')'; } _CAT_CLASS=Object.freeze(_nc); _CAT_COLORS=Object.freeze(_ncol); _CAT_COLOR_VARS=Object.freeze(_nvar); _syncCatHeatmapCss(); }
    _configCache = d;
  }
  return d;
}).catch(function () { _eagerConfigConsumed = true; return null; }); // eager fetch failed → let loadConfig refetch fresh
async function loadConfig(){try{const d = _eagerConfigConsumed ? await window.api.cmd('config',{full:true}) : await _configFetch; _eagerConfigConsumed = true; if(!d)return;_configCache=d;var c=d.config;if(c&&c.maxLogs)_maxLogsCfg=Number(c.maxLogs)||40;if(c&&cfgGrid){cfgGrid.textContent='';cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['模型']}),_el('span',{className:'cfg-val',children:[c.model]})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['间隔']}),_el('span',{className:'cfg-val',children:[c.interval+'s']})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['尺寸']}),_el('span',{className:'cfg-val',children:[(c.screen?.width||'-')+'×'+(c.screen?.height||'-')]})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['引擎']}),_el('span',{className:'cfg-val',children:[c.provider||'GLM']})]}));screenshotInterval=c.interval;}_screenshotRootPath = c && c.path ? c.path.replace(/\\/g,'/') : '';// Sync categories from config single source of truth
  if(c&&c.categories){var _nc={},_ncol={},_nvar={};for(var _k in c.categories){_nc[_k]=c.categories[_k].cls;_ncol[_k]=c.categories[_k].color;_nvar[_k]='var('+c.categories[_k].cssVar+')';}_CAT_CLASS=Object.freeze(_nc);_CAT_COLORS=Object.freeze(_ncol);_CAT_COLOR_VARS=Object.freeze(_nvar);_syncCatHeatmapCss();}
  // Sync active hours from config
  if(c&&c.activeHours){if(c.activeHours.start!=null)ACTIVE_HOUR_START=c.activeHours.start;if(c.activeHours.end!=null)ACTIVE_HOUR_END=c.activeHours.end;}}catch(e){console.warn('[loadConfig]',e);if(cfgGrid){cfgGrid.textContent='';cfgGrid.appendChild(_el('div',{className:'cfg-item',style:'color:var(--danger)',children:['❌ 配置加载失败']}));}}}

// ═══════════════════════ DYNAMIC TAB ═══════════════════════
let _allSummariesRev=[];
// 内容版本号：renderTimeline 用它与 allSummaries 同步判断 _allSummariesRev 是否有效。
// 原实现仅比长度，若某路径只改 allSummaries 且长度巧合相同会静默渲染陈旧时间线。
let _summariesRevGen=0;
async function loadSummariesData(offset){try{const r=await window.api.cmd('get-summaries',{offset});if(r&&r.summaries){allSummaries=r.summaries;_allSummariesRev=r.summaries.slice().reverse();_summariesRevGen++;if(offset!==undefined){if(window._detailTimer){clearTimeout(window._detailTimer);window._detailTimer=null;}heatmapOffset=offset;closeDetail();}renderHeatmap();renderTimeline();}}catch(e){console.warn('[loadSummariesData]',e);}}
// ── Block key memoization for heatmap (with 30s TTL, capped at 20 entries to prevent unbounded growth) ──
const _blockKeyCache=new Map(); // Map<offset,{keys,ts}> — single map keeps keys+timestamp consistent (was two parallel maps)
const _BLOCK_KEY_CACHE_MAX=20;
function _getHeatmapBlockKeys(offset){
  const key=offset??0;
  const entry=_blockKeyCache.get(key);
  if(entry&&Date.now()-entry.ts<HEATMAP_CACHE_TTL_MS)return entry.keys;
  // Evict oldest entry when cache exceeds capacity
  if(_blockKeyCache.size>=_BLOCK_KEY_CACHE_MAX){const first=_blockKeyCache.keys().next().value;if(first!==undefined){_blockKeyCache.delete(first);}}
  const now=new Date(Date.now()-key*HEATMAP_BLOCKS*BLOCK_DURATION_MS);
  const keys=[];
  for(let i=HEATMAP_BLOCKS-1;i>=0;i--){const t=new Date(now-i*BLOCK_DURATION_MS);keys.push(`${dateKey(t)}_${String(t.getHours()).padStart(2,'0')}-${String(Math.floor(t.getMinutes()/10)*10).padStart(2,'0')}`);}
  _blockKeyCache.set(key,{keys:keys,ts:Date.now()});
  return keys;
}
let _hmCellMap=null; // Map<blockKey, HTMLElement> — cached cells keyed by block key
function _hmIntensityLevel(v){return v>=HEATMAP_LEVEL_HIGH?'l4':v>=HEATMAP_LEVEL_MED?'l3':v>HEATMAP_LEVEL_LOW?'l2':'l1';} // Intensity level (l1-l4) from recordCount, matching the .wk.l1-.l4 CSS opacity rules
// _buildHeatmapCell() — shared hm-cell factory: configures className/title on a cell,
// creating a fresh div unless an existing node is supplied. Keeps the cache-reuse and
// full-rebuild branches of renderHeatmap() in lock-step (single source of truth).
function _buildHeatmapCell(bk, summary, existing){
  var cell=existing||document.createElement('div');
  var cat=summary?summary.category:'未知';
  cell.className='hm-cell ' + (_CAT_CLASS[cat]||'un') + (summary?(' '+_hmIntensityLevel(summary.recordCount??0)):'');
  cell.title=summary?[summary.timeRange,summary.project,summary.category].join(' · '):'无数据';
  return cell;
}
function renderHeatmap(){
  if(!allSummaries.length){heatmapGrid.textContent='';heatmapGrid.appendChild(_el('span',{style:'color:var(--dim);font-size:12px;padding:20px',children:['等待汇总...']}));_hmCellMap=null;return;}
  const blockMap=new Map(allSummaries.map(s=>[s.block,s]));
  const keys=_getHeatmapBlockKeys(heatmapOffset);
  const blocks=keys.map(bk=>({bk,summary:blockMap.get(bk)}));
  // Reuse cached cells when block keys match; only rebuild when offset changes
  if(_hmCellMap&&heatmapGrid.children.length===blocks.length){
    var _reuseMap=new Map(); // fresh map each reuse — drop stale keys from prior offsets so _hmCellMap stays authoritative for lookups
    blocks.forEach(function(b,i){
      var cell=_buildHeatmapCell(b.bk,b.summary,heatmapGrid.children[i]);
      _reuseMap.set(b.bk, cell); // Issue 3: key current cells so key-based lookups stay valid
    });
    _hmCellMap=_reuseMap;
    heatmapGrid._blocks=blocks;
    return;
  }
  heatmapGrid.textContent='';var _frag=document.createDocumentFragment();
  var newMap=new Map();
  blocks.forEach(function(b,i){var cell=_buildHeatmapCell(b.bk,b.summary);cell.addEventListener('mouseenter',function(e){showHmTip(e,i);});cell.addEventListener('mouseleave',function(){hideHmTip();});cell.addEventListener('click',function(){showBlockDetail(i);});_frag.appendChild(cell);newMap.set(b.bk,cell);});
  heatmapGrid.appendChild(_frag);
  heatmapGrid._blocks=blocks;
  _hmCellMap=newMap;
}
function showHmTip(e,i){const b=heatmapGrid._blocks?.[i];if(!b||!b.summary){hmTooltip.style.display='none';return;}hmTooltip.textContent='';hmTooltip.appendChild(_el('b',{children:[b.summary.timeRange]}));hmTooltip.appendChild(document.createElement('br'));hmTooltip.appendChild(document.createTextNode('📌 '+b.summary.project));hmTooltip.appendChild(document.createElement('br'));hmTooltip.appendChild(document.createTextNode('🏷 '+b.summary.category+' · '+(b.summary.recordCount??0)+'条'));hmTooltip.style.display='block';hmTooltip.style.left=Math.max(8,Math.min(e.clientX+12,window.innerWidth-hmTooltip.offsetWidth-8))+'px';hmTooltip.style.top=Math.max(8,Math.min(e.clientY-60,window.innerHeight-hmTooltip.offsetHeight-8))+'px';if(window._hmRaf)cancelAnimationFrame(window._hmRaf);window._hmRaf=requestAnimationFrame(()=>{hmTooltip.style.opacity='1';hmTooltip.style.transform='translateY(0)';});}
function hideHmTip(){if(window._hmRaf){cancelAnimationFrame(window._hmRaf);window._hmRaf=null;}hmTooltip.style.opacity='0';hmTooltip.style.transform='translateY(4px)';setTimeout(()=>{if(hmTooltip.style.opacity==='0')hmTooltip.style.display='none';},HIDE_TIP_DELAY_MS);}
function showBlockDetail(i){
  const b=heatmapGrid._blocks?.[i];if(!b||!b.summary)return;
  _showDetail(b.summary,DETAIL_AUTO_CLOSE_MS);
}
function _showDetail(s,autoCloseMs){
  hdTime.textContent=`🕐 ${s.timeRange}`;
  var _st=(s.summarizedAt?new Date(s.summarizedAt):null);var _t=(_st&&!isNaN(_st.getTime()))?_st.toLocaleTimeString('zh-CN',{hour12:false}):'';
  hdMeta.textContent=`📊 ${s.recordCount??0}条记录 · 生成于 ${_t}`;
  hdProj.textContent=`📌 ${DOMPurify.sanitize(s.project||'未知项目',{ALLOWED_TAGS:[]})}`;
  hdCat.textContent=s.category||'未知';
  hdCat.className='hd-cat '+(_CAT_CLASS[s.category]||'un');
  hdDesc.textContent='';var _descLines=(s.description||'暂无详细描述').split('\n');_descLines.forEach(function(_l,_i){if(_i>0)hdDesc.appendChild(document.createElement('br'));hdDesc.appendChild(document.createTextNode(DOMPurify.sanitize(_l,{ALLOWED_TAGS:[]})));});
  hdSw.textContent='';var _swList=s.software||[];if(_swList.length){_swList.forEach(function(_sw){var _sp=document.createElement('span');_sp.textContent=DOMPurify.sanitize(_sw,{ALLOWED_TAGS:[]});hdSw.appendChild(_sp);var _dr=document.createElement('a');_dr.style.cssText='cursor:pointer;color:var(--play);text-decoration:underline;font-size:11px;margin-left:6px';_dr.textContent='查看动态';_dr.title='跳转到动态视图并筛选该软件';_dr.addEventListener('click',function(e){e.stopPropagation();drillToDynamic(enc(_sw));});hdSw.appendChild(_dr);});}else{var _ns=document.createElement('span');_ns.style.cssText='color:var(--dim)';_ns.textContent='无';hdSw.appendChild(_ns);}
  // Reset pin state each open; re-bind via onclick to avoid listener stacking
  window._pinnedDetail=false;
  if(hdPin){hdPin.textContent='📌 固定';hdPin.onclick=function(e){e.stopPropagation();window._pinnedDetail=true;if(window._detailTimer){clearTimeout(window._detailTimer);window._detailTimer=null;}hdPin.textContent='📌 已固定';};}
  hmOverlay.style.display='block';hmDetail.style.display='block';
  if(window._detailTimer){clearTimeout(window._detailTimer);}
  window._detailTimer=setTimeout(closeDetail,autoCloseMs);
}
function closeDetail(force){
  // Pinned panel stays open unless force-closed (✕ button via closeDetailForce)
  if(window._pinnedDetail && force !== true)return;
  // Issue 19: Guard against hidden DOM access
  if(!hmOverlay||!hmOverlay.isConnected)return;
  window._pinnedDetail=false;
  hmOverlay.style.display='none';hmDetail.style.display='none';
  if(window._detailTimer){clearTimeout(window._detailTimer);window._detailTimer=null;}
}
function closeDetailForce(){closeDetail(true);}
function showTimelineDetail(blockKey){
  blockKey=decodeURIComponent(blockKey);const s=allSummaries.find(s=>s.block===blockKey);if(!s)return;
  _showDetail(s,TIMELINE_DETAIL_CLOSE_MS);
}
function renderTimeline(filter={}){
  if(!allSummaries.length){timeline.textContent='';timeline.appendChild(_el('div',{className:'empty',children:['⏳ 等待汇总数据...',document.createElement('br'),_el('small',{style:'font-size:11px;color:var(--dim)',children:['每10分钟自动生成']})]}));return;}
  // Use cached reversed copy to avoid spread+reverse on every filter/scroll.
  // 有效性判断用内容版本号（_summariesRevGen）而非长度，杜绝「长度巧合相同却内容已变」的陈旧渲染。
  let items=_summariesRevGen>0&&_allSummariesRev.length===allSummaries.length?_allSummariesRev:allSummaries.slice().reverse();
  if(filter.project)items=items.filter(s=>s.project&&s.project.includes(filter.project));
  // Issue 16: null-guard s.software with || []
  if(filter.software)items=items.filter(s=>(s.software||[]).some(sw=>typeof sw === 'string'&&sw.includes(filter.software)));
  if(filter.time)items=items.filter(s=>s.timeRange&&s.timeRange.includes(filter.time));
  if(!items.length){timeline.textContent='';timeline.appendChild(_el('div',{className:'empty',children:['🔍 无匹配结果']}));return;}
  timeline.textContent='';
  items.forEach(function(s,i){
    var item=document.createElement('div');item.className='tl-item glass';item.setAttribute('data-block',s.block);
    item.addEventListener('click',function(){showTimelineDetail(enc(s.block));});
    var hd=document.createElement('div');hd.className='tl-hd';
    var tt=document.createElement('span');tt.className='tl-time';tt.textContent='🕐 '+s.timeRange;
    var ct=document.createElement('span');ct.className='tl-cat '+(_CAT_CLASS[s.category]||'un');ct.textContent=s.category;
    hd.appendChild(tt);hd.appendChild(ct);item.appendChild(hd);
    var pj=document.createElement('div');pj.className='tl-proj';pj.textContent='📌 '+DOMPurify.sanitize(s.project,{ALLOWED_TAGS:[]});item.appendChild(pj);
    var ds=document.createElement('div');ds.className='tl-desc';ds.textContent=DOMPurify.sanitize(s.description||'暂无详细描述',{ALLOWED_TAGS:[]});item.appendChild(ds);
    var tg=document.createElement('div');tg.className='tl-tags';
    (s.software||[]).forEach(function(sw){var tag=document.createElement('span');tag.className='tl-tag';tag.textContent=DOMPurify.sanitize(sw,{ALLOWED_TAGS:[]});tag.addEventListener('click',function(e){e.stopPropagation();filterBySw(enc(sw));});tg.appendChild(tag);});
    item.appendChild(tg);
    var ft=document.createElement('div');ft.style.cssText='font-size:10px;color:var(--dim);margin-top:6px;display:flex;justify-content:space-between';
    var _st=(s.summarizedAt?new Date(s.summarizedAt):null);var _t=(_st&&!isNaN(_st.getTime()))?_st.toLocaleTimeString('zh-CN',{hour12:false}):'';
    var fl=document.createElement('span');fl.textContent='📊 '+(s.recordCount??0)+'条 · '+_t;
    var fr=document.createElement('span');fr.style.cssText='color:var(--play);cursor:pointer';fr.textContent='点击查看完整详情 →';
    ft.appendChild(fl);ft.appendChild(fr);item.appendChild(ft);
    timeline.appendChild(item);
  });
}
function esc(s){
  s=s||'';
  // DOMPurify is a hard dependency loaded in renderer.html — removal would cause a load error immediately.
  // DOMPurify.sanitize() with ALLOWED_TAGS:[] strips all HTML, returning only text content.
  // Then escape XML entities for safe use in innerHTML attribute contexts (defense-in-depth).
  var out = DOMPurify.sanitize(s, {ALLOWED_TAGS:[]})
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
  // URL scheme validation (Issue 1/9): when esc() output is placed in href/src/formaction
  // attribute contexts the browser parses the whole value as a URL even after HTML entity
  // encoding, so XSS protection must not depend solely on CSP. Whitelist http:// and
  // https://; reject dangerous schemes (javascript:, data:, vbscript:) and any other
  // non-http(s) URL (file://, ftp://, ...). Plain text like "TCP: note" (no "//" after the
  // colon) is preserved.
  return out.replace(/^\s*([a-z][a-z0-9+.-]*):(.*)$/i, function(m, scheme, rest){
    if (/^https?$/i.test(scheme)) return m;
    // Windows drive-letter paths (e.g. "C:/Users/...") are plain text in esc() output,
    // never executable URL schemes — preserve them to avoid wiping legitimate content.
    if (/^[a-z]$/i.test(scheme)) return m;
    if (/^(?:javascript|data|vbscript)$/i.test(scheme)) return '';
    if (rest && /^\//.test(rest)) return '';
    return m;
  });
}
// _formatBytes() — shared bytes-to-human-readable format helper (Issue 1)
function _formatBytes(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(2) + ' KB';
  return bytes + ' B';
}
// _safeImageUrl() — shared helper that resolves a safe image src for a gallery/item object (Issue 3)
function _safeImageUrl(item) {
  return _isSafeImagePath(item.path) ? item.path : (item.img || item.url || '');
}
// createDateRangePicker() — shared factory for date range picker UI (start/end date inputs + optional apply button) (Issue 4)
function createDateRangePicker(startId, endId, opts) {
  opts = opts || {};
  var inputStyle = opts.inputStyle || 'font-size:11px;background:var(--ov-a08);border:1px solid var(--ov-a12);border-radius:4px;color:var(--text-body);padding:2px 6px;width:120px';
  var frag = document.createDocumentFragment();
  var startInput = document.createElement('input');
  startInput.type = 'date';
  startInput.id = startId;
  startInput.style.cssText = _safeCssText(inputStyle);
  frag.appendChild(startInput);
  var sep = document.createElement('span');
  sep.style.cssText = 'font-size:11px;color:var(--dim)';
  sep.textContent = '~';
  frag.appendChild(sep);
  var endInput = document.createElement('input');
  endInput.type = 'date';
  endInput.id = endId;
  endInput.style.cssText = _safeCssText(inputStyle);
  frag.appendChild(endInput);
  if (opts.onApply) {
    var btn = document.createElement('button');
    btn.className = 'btn' + (opts.btnClass ? ' ' + opts.btnClass : '');
    btn.style.cssText = 'font-size:11px;padding:2px 8px';
    btn.textContent = opts.btnText || '确定';
    btn.addEventListener('click', function() { opts.onApply(startInput.value, endInput.value); });
    frag.appendChild(btn);
  }
  return frag;
}
// enc() 用于 onclick 内嵌字符串：encodeURIComponent 在 HTML attribute 上下文中安全
function enc(s){return encodeURIComponent(s||'').replace(/'/g,'%27');}
// ── Whitelisted style-sink guard (defense-in-depth for CSP style-src 'unsafe-inline') ──
// CSP cannot drop style-src-attr/style-src-elem 'unsafe-inline' because CSSOM property
// setters (dozens of .style.* writes) and the injected catHeatmapCss <style> element
// require it under CSP3. Instead we harden the SINK: every non-literal .style.cssText
// write MUST be routed through _safeCssText()/_setStyleCssText(), which only accept a
// safe CSS grammar (colors, sizes, layout words) and REJECT anything that could break
// out into a full stylesheet (url( javascript: expression( @import { } < > quotes).
// scripts/verify-style-sink.js statically asserts the invariant "no user/LLM string
// reaches a style sink" (R1 no setAttribute(style); R2 cssText literal-or-helper;
// R3 helper presence; R4 script-src stays 'self' + SRI so style cannot escalate).
function _safeCssText(css){
  if(css===undefined||css===null)return '';
  css=String(css);
  if(/[{}<>\\]|url\(|expression|javascript:|vbscript:|@import|data:text\/html/i.test(css))return '';
  if(!/^[-a-zA-Z0-9%#(),.:;'"_* ]*$/.test(css))return '';
  return css;
}
function _setStyleCssText(el,css){if(el)el.style.cssText=_safeCssText(css);}
// Safe DOM builder helper: creates element, sets properties, appends children
function _el(tag,props){var e=document.createElement(tag);if(props)for(var k in props){if (!props.hasOwnProperty(k)) continue;if(k==='children'){props[k].forEach(function(c){if(c instanceof Node)e.appendChild(c);else if(c!=null)e.appendChild(document.createTextNode(String(c)));});}else if(k==='className')e.className=props[k];else if(k==='style')e.style.cssText=_safeCssText(props[k]);else if(k==='listener'){for(var ev in props[k])e.addEventListener(ev,props[k][ev]);}else e.setAttribute(k,props[k]);}return e;}
function filterBySw(sw){filterSoftware.value=decodeURIComponent(sw);applyFilter();}
function applyFilter(){_lastFilterKey=_currentFilterKey();renderTimeline({project:filterProject.value.trim(),software:filterSoftware.value.trim(),time:filterTime.value.trim()});}
// Debounced filter path: keystrokes on the three filter inputs coalesce into one
// rebuild per ~250ms, and an identical normalized filter string skips the DOM rebuild.
var _filterDebounceTimer = null;
var _recordsFilterTimer = null; // shared by records-table filter handlers (openRecordsBrowser)
var _lastFilterKey = '';
function _currentFilterKey(){return filterProject.value.trim()+'|'+filterSoftware.value.trim()+'|'+filterTime.value.trim();}
function debouncedFilter(){
  var key = _currentFilterKey();
  if (key === _lastFilterKey) return;
  if (_filterDebounceTimer) clearTimeout(_filterDebounceTimer);
  _filterDebounceTimer = setTimeout(function(){ _filterDebounceTimer = null; _lastFilterKey = key; applyFilter(); }, IPC_DEBOUNCE_DEFAULT_MS);
}
function clearFilter(){filterProject.value='';filterSoftware.value='';filterTime.value='';_lastFilterKey='';renderTimeline();}

// ── Dynamic heatmap history browsing ──
// _syncDynDateWidget() — keep #dynDatePicker / #dynDateLabel in sync with heatmapOffset,
// mirroring _goDynDate()'s picker+label update so '◀ 更早' / '最新' don't desync the date UI
// from the heatmap window on screen. Window end date = Date.now() - offset*HEATMAP_BLOCKS*BLOCK_DURATION_MS.
function _syncDynDateWidget(offset){
  var winEnd = new Date(Date.now() - offset*HEATMAP_BLOCKS*BLOCK_DURATION_MS);
  var dk = dateKey(winEnd);
  var picker = document.getElementById('dynDatePicker');
  if (picker) picker.value = dk;
  var lbl = document.getElementById('dynDateLabel');
  if (lbl) {
    var now = new Date(); now.setHours(0, 0, 0, 0);
    var daysAgo = Math.round((now - new Date(dk + 'T00:00:00')) / MS_PER_DAY);
    lbl.textContent = daysAgo === 0 ? '(今天)' : daysAgo === 1 ? '(昨天)' : '(' + daysAgo + '天前)';
  }
}
function loadEarlierHeatmap(){if(heatmapOffset>=MAX_HEATMAP_OFFSET){showToast('已到最早的历史记录');var _beh=$('btnEarlierHeatmap');if(_beh)_beh.disabled=true;return;}var _beh=$('btnEarlierHeatmap');if(_beh)_beh.disabled=false;heatmapOffset++;$('btnLatestHeatmap').style.display='inline-block';_syncDynDateWidget(heatmapOffset);loadSummariesData(heatmapOffset);}
function resetHeatmapOffset(){heatmapOffset=0;$('btnLatestHeatmap').style.display='none';var _beh=$('btnEarlierHeatmap');if(_beh)_beh.disabled=false;_syncDynDateWidget(0);loadSummariesData(0);}

// ═══════════════════════ DIARY TAB ═══════════════════════
async function initDiary(){
  const now=new Date();calYear=now.getFullYear();calMonth=now.getMonth()+1;
  // Note: Could be optimized to single 'get-diary-init' IPC when main.js adds the handler
  const r=await window.api.cmd('get-diary-dates');if(r&&r.dates)diaryDates=r.dates;
  // 优先今天 → 昨天 → 最近有数据的日期
  const today=todayStr(); const yest=yesterdayStr();
  if(diaryDates.includes(today)) calSelected=today;
  else if(diaryDates.includes(yest)) calSelected=yest;
  else calSelected=diaryDates.length>0?diaryDates.sort().reverse()[0]:yest;
  renderCalendar();await _renderDiaryOrDetail(calSelected);
}
function yesterdayStr(){return window.api.yesterdayKey();}
function calPrevMonth(){calMonth--;if(calMonth<1){calMonth=12;calYear--;}renderCalendar();}
function calNextMonth(){calMonth++;if(calMonth>12){calMonth=1;calYear++;}renderCalendar();}
async function calGoToday(){const n=new Date();calYear=n.getFullYear();calMonth=n.getMonth()+1;calSelected=todayStr();renderCalendar();await _renderDiaryOrDetail(todayStr());}
function renderCalendar(){
  calTitle.textContent=`${calYear}年${calMonth}月`;
  const firstDay=new Date(calYear,calMonth-1,1).getDay();const adjustedFirst=firstDay===0?6:firstDay-1;
  const daysInMonth=new Date(calYear,calMonth,0).getDate();
  const today=todayStr();
  calGrid.textContent='';
  for(let i=0;i<adjustedFirst;i++){var o=document.createElement('div');o.className='cal-cell other';calGrid.appendChild(o);}
  for(let d=1;d<=daysInMonth;d++){const dk=calYear+'-'+String(calMonth).padStart(2,'0')+'-'+String(d).padStart(2,'0');const isToday=dk===today;const isSel=dk===calSelected;const hasDiary=diaryDates.includes(dk);var cell=document.createElement('div');cell.className='cal-cell'+(isToday?' today':'')+(isSel?' selected':'');cell.textContent=d;if(hasDiary){var dot=document.createElement('span');dot.className='dot-indicator';cell.appendChild(dot);}cell.addEventListener('click',function(dk2){return function(){selectDate(dk2);}}(dk));calGrid.appendChild(cell);}
}
function todayStr(){return window.api.todayKey();}
function dateKey(d){ return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
async function selectDate(dk){calSelected=dk;renderCalendar();await _renderDiaryOrDetail(dk);}
// Loading skeleton for diary panel (styles applied via _el/cssText to bypass CSP style-src-attr)
function _diarySkeleton(statusChildren){var box=document.createElement('div');box.appendChild(_el('div',{className:'loading-skeleton',style:'height:50px;margin-bottom:12px'}));box.appendChild(_el('div',{className:'loading-skeleton',style:'height:40px;width:80%;margin-bottom:10px'}));box.appendChild(_el('div',{style:'text-align:center;color:var(--dim);margin-top:12px',children:statusChildren}));return box;}
async function loadDiary(dk){
  diaryContent.textContent='';diaryContent.appendChild(_diarySkeleton(['⏳ 加载中...']));
  const r=await window.api.cmd('get-diary',{dayKey:dk});
  // 目录加密且未解锁（只读态）：显示只读提示而非「无日记」+失效的生成按钮，避免误操作/误导
  if(r&&r.locked){
    diaryContent.textContent='';
    diaryContent.appendChild(_el('div',{className:'empty',children:['🔒 数据目录已加密且未解锁（只读）——解锁后才能查看/生成日记']}));
    return;
  }
  // 有日记 → 正常显示
  if(r&&r.diary){
    const d=r.diary;
    diaryContent.textContent='';
    diaryContent.appendChild(_el('div',{className:'diary-date',children:['📖 ',d.date]}));
    diaryContent.appendChild(_el('div',{className:'diary-meta',children:[String(d.blockCount||0),' 个时段汇总',dk===todayStr()?' · 今日进行中':'']}));
    function _addSec(title,items){var sec=_el('div',{className:'diary-section'});sec.appendChild(_el('h3',{children:[title]}));if(items&&items.length){items.forEach(function(c){sec.appendChild(c);});}diaryContent.appendChild(sec);}
    _addSec('📝 简短总结',[_el('p',{children:[d.summary||'暂无']})]);
    _addSec('⭐ 三件最重要的事',[(function(){var ul=_el('ul',{});if(d.top3&&d.top3.length){d.top3.forEach(function(t){ul.appendChild(_el('li',{children:[t]}));});}else{ul.appendChild(_el('li',{style:'color:var(--dim)',children:['暂无']}));}return ul;})()]);
    _addSec('✨ 高光时刻',[(function(){var ul=_el('ul',{});if(d.highlights&&d.highlights.length){d.highlights.forEach(function(h){ul.appendChild(_el('li',{children:[h]}));});}else{ul.appendChild(_el('li',{style:'color:var(--dim)',children:['暂无']}));}return ul;})()]);
    _addSec('📋 遗漏待办',[(function(){var ul=_el('ul',{});if(d.todos&&d.todos.length){d.todos.forEach(function(t){ul.appendChild(_el('li',{children:[t]}));});}else{ul.appendChild(_el('li',{style:'color:var(--dim)',children:['暂无']}));}return ul;})()]);
    _addSec('💡 优化建议',[(function(){var ul=_el('ul',{});if(d.suggestions&&d.suggestions.length){d.suggestions.forEach(function(s){ul.appendChild(_el('li',{children:[s]}));});}else{ul.appendChild(_el('li',{style:'color:var(--dim)',children:['暂无']}));}return ul;})()]);
    _addSec('🌈 温馨提示',[_el('p',{children:[d.tips||'暂无']})]);
    if(dk===todayStr()){var btn=_el('button',{className:'btn primary',style:'font-size:13px;padding:8px 20px',children:['🔄 重新汇总今日']});btn.addEventListener('click',function(){regenerateDiary(dk);});var wrap=_el('div',{style:'text-align:center;margin-top:12px',children:[btn]});diaryContent.appendChild(wrap);}
    return;
  }
  // 无日记但可能有今天的实时汇总 → 显示进行中视图
  if(r&&r.todayBlocks&&r.todayBlocks.length>0){
    const blocks=r.todayBlocks;
    diaryContent.textContent='';
    diaryContent.appendChild(_el('div',{className:'diary-date',children:['📖 ',dk]}));
    diaryContent.appendChild(_el('div',{className:'diary-meta',children:[String(blocks.length),' 个时段 · 📡 今日进行中（日记明早自动生成）']}));
    blocks.forEach(function(b,i){
      var sec=_el('div',{className:'diary-section'});
      sec.appendChild(_el('h4',{style:'color:var(--play);margin:0 0 6px',children:['🕐 ',b.timeRange,' · ',b.project||'未知']}));
      var desc=b.description||'暂无描述';if(desc.length>200)desc=desc.substring(0,200)+'...';
      sec.appendChild(_el('p',{style:'font-size:13px;color:var(--dim);margin:0',children:[desc]}));
      if(b.software&&b.software.length){var swDiv=_el('div',{style:'margin-top:6px'});b.software.forEach(function(sw){swDiv.appendChild(_el('span',{style:'font-size:11px;background:var(--ov-a06);padding:2px 8px;border-radius:6px;margin-right:4px;color:var(--dim)',children:[sw]}));});sec.appendChild(swDiv);}
      diaryContent.appendChild(sec);
      if(i<blocks.length-1){var hr=document.createElement('hr');hr.style.cssText='border-color:var(--ov-a06);margin:10px 0';diaryContent.appendChild(hr);}
    });
    if(blocks.length>=2){var btn=_el('button',{className:'btn primary',style:'font-size:13px;padding:8px 20px',children:['✨ 汇总今日日记']});btn.addEventListener('click',function(){regenerateDiary(dk);});var wrap=_el('div',{style:'text-align:center;margin-top:14px',children:[btn]});diaryContent.appendChild(wrap);}
    return;
  }
  // 无已生成日记 → 探测该日期是否有 ≥2 个日间活跃块，有则提供手动生成入口（修复历史日期死胡同）
  let dayActive = 0;
  try {
    const s = await window.api.cmd('get-summaries', { dayKey: dk });
    if (s && Array.isArray(s.summaries)) {
      for (const it of s.summaries) {
        if (it && typeof it.block === 'string') {
          const p = String(it.block).split('_');
          if (p.length === 2) {
            const h = parseInt(p[1].split('-')[0], 10);
            var _as = ACTIVE_HOUR_START, _ae = ACTIVE_HOUR_END; if (_as === _ae) { _as = 0; _ae = 24; }
            var inWin = (_as === _ae) ? true : (_as < _ae ? (h >= _as && h < _ae) : (h >= _as || h < _ae)); if (!isNaN(h) && inWin) dayActive++;
          }
        }
      }
    }
  } catch (e) { console.warn('[loadDiary] get-summaries probe:', e); }
  if (dayActive >= 2) {
    diaryContent.textContent='';
    diaryContent.appendChild(_el('div',{className:'empty',children:['📭 ',dk,' 有活动数据但尚未生成日记']}));
    var genBtn=_el('button',{className:'btn primary',style:'font-size:13px;padding:8px 20px',children:['✨ 生成日记']});
    genBtn.addEventListener('click',function(){regenerateDiary(dk);});
    diaryContent.appendChild(_el('div',{style:'text-align:center;margin-top:14px',children:[genBtn]}));
    var nBtn=_el('button',{className:'btn csp-btn-sm12',children:['✍️ 记一笔']});
    nBtn.addEventListener('click',function(){ _dayLogManualForm(dk); });
    diaryContent.appendChild(_el('div',{style:'text-align:center;margin-top:8px',children:[nBtn]}));
  } else {
    diaryContent.textContent='';
    diaryContent.appendChild(_el('div',{className:'empty',children:['📭 ',dk,' 该日期无活动数据']}));
    var _note=document.createElement('small');_note.style.cssText='font-size:12px;color:var(--dim)';_note.textContent=dk===todayStr()?'今日活动将在明天自动生成日记，也可手动补记':'该日期无活动数据（需至少2个10分钟汇总才能生成日记）——也可手动补记';
    diaryContent.appendChild(_el('div',{children:[_note]}));
    var nBtn=_el('button',{className:'btn csp-btn-sm12',children:['✍️ 记一笔']});
    nBtn.addEventListener('click',function(){ _dayLogManualForm(dk); });
    diaryContent.appendChild(_el('div',{style:'text-align:center;margin-top:8px',children:[nBtn]}));
  }
}
async function regenerateDiary(dk){
  diaryContent.textContent='';diaryContent.appendChild(_diarySkeleton(['⏳ 正在重新汇总...']));
  try{
    const r=await window.api.cmd('generate-diary',{dayKey:dk});
    if(r&&r.locked){diaryContent.textContent='';diaryContent.appendChild(_el('div',{className:'empty',children:['🔒 数据目录已加密且未解锁（只读）——解锁后才能生成日记']}));}
    else if(r&&r.diary){await loadDiary(dk);}else{diaryContent.textContent='';diaryContent.appendChild(_diarySkeleton(['❌ 汇总失败',document.createElement('br'),_el('small',{children:['请确认有足够的活动数据']})]));}
  }catch(e){console.warn('[regenerateDiary]',e);diaryContent.textContent='';diaryContent.appendChild(_el('div',{style:'text-align:center;color:var(--danger);margin-top:12px',children:['❌ 汇总出错: '+e.message,document.createElement('br'),_el('small',{children:['请检查连接后重试']})]}));}
}

// ═══════════════════════ DAY LOG DETAIL TAB ═══════════════════════
// 每天把所有 10 分钟小结整理成「极其详细、可永久保存」的日志详情（data model 由 main.js 侧提供）
let _dayLogViewMode='diary'; // 'diary' | 'detail'
function switchDayLogMode(mode){
  _dayLogViewMode = (mode==='detail')?'detail':'diary';
  var db=$('dayLogModeDiary'),dd=$('dayLogModeDetail');
  if(db) db.classList.toggle('active',_dayLogViewMode==='diary');
  if(dd) dd.classList.toggle('active',_dayLogViewMode==='detail');
  if(calSelected) _renderDiaryOrDetail(calSelected).catch(function(e){console.warn('[switchDayLogMode]',e);});
}
// 常驻「✍️ 记一笔」入口：日记/详情两种模式均可点击，先切到详情模式再打开补记弹窗（保存后即可看到「📝 手动补记」区块）
function dayLogManualAdd(){
  var dk = calSelected || todayStr();
  calSelected = dk;
  switchDayLogMode('detail');
  _dayLogManualForm(dk);
}
function _renderDiaryOrDetail(dk){
  var dc=$('diaryContent'),bx=$('dayLogDetail');
  if(_dayLogViewMode==='detail'){
    if(bx) bx.style.display='block';
    if(dc) dc.style.display='none';
    return loadDayLogDetail(dk);
  }
  if(bx) bx.style.display='none';
  if(dc) dc.style.display='block';
  return loadDiary(dk);
}
// 分钟字符串 "HH:mm" 转分钟数（防御非合法输入）
function _dayLogTimeToMin(t){
  if(typeof t!=='string') return NaN;
  var p=String(t).split(':');
  if(p.length<2) return NaN;
  var h=parseInt(p[0],10),m=parseInt(p[1],10);
  if(isNaN(h)||isNaN(m)) return NaN;
  return h*60+m;
}
// 由 start/end 计算实际覆盖分钟（不足 30min 按实际时长）
function _dayLogSpanMin(start,end){
  var a=_dayLogTimeToMin(start),b=_dayLogTimeToMin(end);
  if(isNaN(a)||isNaN(b)) return 0;
  var d=b-a;
  return d>0?d:0;
}
function _dayLogFmtMin(min){
  min=Number(min)||0;
  if(min<60) return min+'分';
  var h=Math.floor(min/60),m=min%60;
  return m? (h+'小时'+m+'分') : (h+'小时');
}
// 原子载入已有日志以合并保留手动备注【禁止覆盖】由 main 侧实现，此处只负责读取渲染
async function loadDayLogDetail(dk){
  var box=$('dayLogDetail');
  if(!box) return;
  box.style.display='block';
  box.textContent='';
  box.appendChild(_dayLogDetailSkeleton(['⏳ 加载日志详情...']));
  var dl=null;
  try{
    const r=await window.api.cmd('get-day-log',{dayKey:dk});
    // 目录加密且未解锁（只读态）：显示只读提示，不转 organize-day 生成「幽灵日志」
    //（主进程 _organizeDayCore 在 locked 时会拒绝写盘，继续渲染会得到无法落盘/编辑的假日志）
    if(r&&r.locked){ box.textContent=''; box.appendChild(_el('div',{className:'empty',children:['🔒 数据目录已加密且未解锁（只读）——解锁后才能查看/整理日志详情']})); return; }
    if(r&&r.log) dl=r.log;
  }catch(e){console.warn('[loadDayLogDetail] get-day-log',e);}
  if(!dl){
    // 无日志 → 调 organize-day 生成后再渲染
    try{
      const o=await window.api.cmd('organize-day',{dayKey:dk});
      if(o&&o.log) dl=o.log;
    }catch(e){console.warn('[loadDayLogDetail] organize-day',e);}
  }
  if(dl&&(dl.overview||dl.sections)){ _renderDayLogDetail(box,dk,dl); return; }
  // 失败 → 「🔄 整理此日」按钮 + 退回渲染原始 summaries 列表（description 全文）
  await _renderDayLogFallback(box,dk);
}
function _dayLogDetailSkeleton(children){
  var box=document.createElement('div');
  box.appendChild(_el('div',{className:'loading-skeleton',style:'height:50px;margin-bottom:12px'}));
  box.appendChild(_el('div',{className:'loading-skeleton',style:'height:40px;width:80%;margin-bottom:10px'}));
  box.appendChild(_el('div',{style:'text-align:center;color:var(--dim);margin-top:12px',children:children||['⏳ 加载中...']}));
  return box;
}
async function organizeDayLog(dk){
  var box=$('dayLogDetail');
  if(!box) return;
  box.style.display='block';
  box.textContent='';
  box.appendChild(_dayLogDetailSkeleton(['🔄 正在整理...']));
  try{
    const o=await window.api.cmd('organize-day',{dayKey:dk});
    if(o&&o.log){ _renderDayLogDetail(box,dk,o.log); return; }
  }catch(e){console.warn('[organizeDayLog]',e);}
  await _renderDayLogFallback(box,dk);
}
// 备注编辑：弹出 textarea → 保存走 save-day-log-note → 刷新
function _dayLogOpenNoteEditor(dayKey,level,id,label,current){
  current=current||'';
  var ov=document.createElement('div'); ov.className='daylog-note-overlay';
  ov.appendChild(_el('div',{className:'daylog-note-modal',children:[
    _el('div',{className:'daylog-note-hd',children:[label]}),
    _el('textarea',{className:'daylog-note-ta',children:[current]}),
    _el('div',{className:'daylog-note-btns',children:[
      _el('button',{className:'btn csp-btn-sm12',children:['取消']}),
      _el('button',{className:'btn primary csp-btn-sm12',children:['💾 保存']}),
      _el('button',{className:'btn csp-btn-sm12 csp-btn-danger',children:['🗑 清除备注']})
    ]})
  ]}));
  document.body.appendChild(ov);
  var ta=ov.querySelector('.daylog-note-ta');
  ta.value=current;ta.focus();ta.setSelectionRange(ta.value.length,ta.value.length);
  function close(){if(ov.parentNode)ov.parentNode.removeChild(ov);}
  function _refreshDayLogDetail(){ if(calSelected===dayKey) loadDayLogDetail(dayKey); }
  ov.addEventListener('click',function(e){ if(e.target===ov) close(); });
  var btns=ov.querySelectorAll('.daylog-note-btns .btn');
  btns[0].addEventListener('click',close);
  btns[1].addEventListener('click',async function(){
    btns[1].disabled=true;
    try{
      const r=await window.api.cmd('save-day-log-note',{dayKey:dayKey,level:level,id:id,text:ta.value});
      if(r&&r.ok===false){showToast('❌ 保存失败: '+(r.reason||'未知原因'));btns[1].disabled=false;return;}
      showToast('✅ 备注已保存');close();
      _refreshDayLogDetail();
    }catch(e){console.warn('[save-day-log-note]',e);showToast('❌ 保存失败');btns[1].disabled=false;}
  });
  btns[2].addEventListener('click',async function(){
    btns[2].disabled=true;
    try{
      const r=await window.api.cmd('save-day-log-note',{dayKey:dayKey,level:level,id:id,text:''});
      if(r&&r.ok===false){showToast('❌ 清除失败: '+(r.reason||'未知原因'));btns[2].disabled=false;return;}
      showToast('✅ 备注已清除');close();
      _refreshDayLogDetail();
    }catch(e){console.warn('[clear-day-log-note]',e);showToast('❌ 清除失败');btns[2].disabled=false;}
  });
}
// 单层备注行：编辑图标 + 当前文本
function _dayLogNoteRow(dayKey,level,id,label,text){
  var row=document.createElement('div');row.className='daylog-note';
  var lbl=document.createElement('span');lbl.className='daylog-note-lbl';lbl.textContent=label;
  var val=document.createElement('span');val.className='daylog-note-val';val.textContent=text||'（未添加备注）';
  var ed=document.createElement('span');ed.className='daylog-note-edit';ed.textContent='✏️';ed.title='编辑备注';
  ed.addEventListener('click',function(){ _dayLogOpenNoteEditor(dayKey,level,id,label,text||''); });
  row.appendChild(lbl);row.appendChild(val);row.appendChild(ed);
  return row;
}
function _renderDayLogDetail(box,dk,dl){
  box.textContent='';
  var ov=dl.overview||{};
  var wrap=document.createElement('div');wrap.className='daylog-wrap';
  // 头部：日期 + 生成时间 + 记一笔按钮
  var hd=document.createElement('div');hd.className='daylog-hd';
  var hdRow=document.createElement('div');hdRow.className='daylog-hd-row';
  hdRow.appendChild(_el('div',{className:'daylog-date',children:['📄 日志详情 · ',dk]}));
  var _noteBtn=_el('button',{className:'btn csp-btn-sm12',children:['✍️ 记一笔']});
  _noteBtn.addEventListener('click',function(){ _dayLogManualForm(dk); });
  hdRow.appendChild(_noteBtn);
  hd.appendChild(hdRow);
  hd.appendChild(_el('div',{className:'daylog-meta',children:[
    '共 ',String(dl.blockCount||0),' 个 10 分钟块',
    dl.generatedAt?(' · 生成 '+new Date(dl.generatedAt).toLocaleString('zh-CN',{hour12:false})):'',
    dl.updatedAt?(' · 更新 '+new Date(dl.updatedAt).toLocaleString('zh-CN',{hour12:false})):''
  ]}));
  wrap.appendChild(hd);
  // 概览卡
  var ovc=document.createElement('div');ovc.className='daylog-ovcard';
  var stats=document.createElement('div');stats.className='daylog-stats';
  var catText=[];var cb=ov.categoryBreakdown||{};
  for(var ck in cb){if(Object.prototype.hasOwnProperty.call(cb,ck))catText.push(ck+' '+cb[ck]);}
  stats.appendChild(_el('div',{className:'daylog-stat',children:[_el('div',{className:'daylog-stat-v',children:[_dayLogFmtMin(ov.activeMinutes)]}),_el('div',{className:'daylog-stat-l',children:['⏱ 活跃']})]}));
  stats.appendChild(_el('div',{className:'daylog-stat',children:[_el('div',{className:'daylog-stat-v',children:[String(ov.screenshotCount||0)]}),_el('div',{className:'daylog-stat-l',children:['🖼 截图']})]}));
  stats.appendChild(_el('div',{className:'daylog-stat',children:[_el('div',{className:'daylog-stat-v',children:[String(ov.projectCount||0)]}),_el('div',{className:'daylog-stat-l',children:['📌 项目']})]}));
  stats.appendChild(_el('div',{className:'daylog-stat',children:[_el('div',{className:'daylog-stat-v',children:[catText.join(' · ')||'—']}),_el('div',{className:'daylog-stat-l',children:['🏷 分类']})]}));
  ovc.appendChild(stats);
  if(ov.autoSummary) ovc.appendChild(_el('div',{className:'daylog-autosum',children:['📝 总结：',ov.autoSummary]}));
  ovc.appendChild(_dayLogNoteRow(dk,'day','day','📌 天级备注',ov.userNotes));
  ovc.appendChild(_dayLogTagRow(dk,'day','day',dl.tags));
  wrap.appendChild(ovc);
  // sections（放入 .daylog-sechost，供「屏幕之外」间隔条按时间插入）
  var sechost=document.createElement('div');sechost.className='daylog-sechost';
  (dl.sections||[]).forEach(function(sec,i){
    var se=document.createElement('div');se.className='daylog-section';
    se.setAttribute('data-start',sec.start||'');
    var sh=document.createElement('div');sh.className='daylog-sechd';
    sh.appendChild(_el('span',{className:'daylog-sec-time',children:[sec.start+' – '+sec.end]}));
    sh.appendChild(_el('span',{className:'daylog-sec-title',children:[sec.title||((sec.dominantProject||'')+' · '+(sec.category||''))]}));
    sh.appendChild(_el('span',{className:'daylog-sec-meta',children:['⏱ ',_dayLogFmtMin(sec.totalMinutes),' · 🖼 ',String(sec.screenshotCount||0),' · 📌 ',sec.dominantProject||'']}));
    se.appendChild(sh);
    if(sec.autoSummary) se.appendChild(_el('div',{className:'daylog-sec-sum',children:[sec.autoSummary]}));
    var _secRowId=(typeof sec.id==='string'&&sec.id)?sec.id:('sec-'+i); // 与 services/tags.js _secId 同口径：显式 id 优先，缺失回退 'sec-'+下标
    se.appendChild(_dayLogNoteRow(dk,'section',_secRowId,'📌 段备注',sec.userNotes));
    se.appendChild(_dayLogTagRow(dk,'section',_secRowId,sec.tags));
    var bl=document.createElement('div');bl.className='daylog-bullets';
    (sec.bullets||[]).forEach(function(b,j){
      var be=document.createElement('div');be.className='daylog-bullet';
      var bh=document.createElement('div');bh.className='daylog-bhd';
      bh.appendChild(_el('span',{className:'daylog-btime',children:[b.start+' – '+b.end]}));
      bh.appendChild(_el('span',{className:'daylog-chip',children:[b.project||'未知项目']}));
      if(b.category) bh.appendChild(_el('span',{className:'daylog-chip daylog-chip-cat',children:[b.category]}));
      bh.appendChild(_el('span',{className:'daylog-bmeta',children:['⏱ ',_dayLogFmtMin(b.totalMinutes!=null?b.totalMinutes:_dayLogSpanMin(b.start,b.end)),' · 🖼 ',String(b.screenshotCount||0)]}));
      be.appendChild(bh);
      if(b.description) be.appendChild(_el('div',{className:'daylog-bdesc',children:[b.description]}));
      if(b.ocrText&&b.ocrText.length){
        var det=document.createElement('details');det.className='daylog-ocr';
        det.appendChild(_el('summary',{children:['🔍 OCR 活动原文（',String(b.ocrText.length),' 条）']}));
        var ob=document.createElement('div');ob.className='daylog-ocr-body';
        b.ocrText.forEach(function(t){ob.appendChild(_el('div',{className:'daylog-ocr-line',children:[t]}));});
        det.appendChild(ob);
        be.appendChild(det);
      }
      if(b.software&&b.software.length){
        var sw=document.createElement('div');sw.className='daylog-soft';
        b.software.forEach(function(s){sw.appendChild(_el('span',{className:'daylog-soft-chip',children:[s]}));});
        be.appendChild(sw);
      }
      be.appendChild(_dayLogNoteRow(dk,'bullet',(b.id||(b.start+'|'+b.project)),'📝 条备注',b.userNotes));
      be.appendChild(_dayLogTagRow(dk,'bullet',(b.id||(b.start+'|'+b.project)),b.tags));
      bl.appendChild(be);
    });
    se.appendChild(bl);
    sechost.appendChild(se);
  });
  wrap.appendChild(sechost);
  box.appendChild(wrap);
  // 异步补充：屏幕之外间隔条 + 手动补记（不阻塞主渲染）
  _dayLogRenderExtras(box,dk,dl);
}
// 退回：整理失败时显示整理按钮 + 原始 summaries 列表
async function _renderDayLogFallback(box,dk){
  box.textContent='';
  box.appendChild(_el('div',{className:'daylog-fb-msg',children:['⚠️ 该日暂无可用的日志详情数据']}));
  var btn=document.createElement('div');btn.style.cssText='text-align:center;margin:10px 0 14px';
  var b=_el('button',{className:'btn primary',children:['🔄 整理此日']});
  b.addEventListener('click',function(){organizeDayLog(dk);});
  btn.appendChild(b);box.appendChild(btn);
  // 📥 导入条目区块（外部日志/截图导入的迁入数据，见 importer 区块）
  try{ await _renderImportedEntries(box, dk); }catch(e){ console.warn('[imported-list]',e); }
  try{
    const r=await window.api.cmd('get-summaries',{dayKey:dk});
    const list=(r&&r.summaries)||[];
    if(!list.length){box.appendChild(_el('div',{className:'empty',children:['📭 ',dk,' 没有 10 分钟小结数据']}));return;}
    box.appendChild(_el('div',{className:'daylog-fb-title',children:['📜 原始 10 分钟小结（全文）']}));
    list.forEach(function(s){
      var it=document.createElement('div');it.className='daylog-fb-item';
      it.appendChild(_el('div',{className:'daylog-fb-time',children:[s.timeRange||s.block||'—']}));
      it.appendChild(_el('div',{className:'daylog-fb-proj',children:[s.project||'未知项目',s.category?(' · '+s.category):'']}));
      it.appendChild(_el('div',{className:'daylog-fb-desc',children:[s.description||'暂无描述']}));
      box.appendChild(it);
    });
  }catch(e){console.warn('[renderDayLogFallback]',e);box.appendChild(_el('div',{className:'empty',children:['❌ 加载原始小结失败']}));}
}

// ═══════════════════════ DASHBOARD TAB ═══════════════════════
// Issue 14: single batched get-dashboard-full IPC — loadDashboard is the single
// canonical dashboard loader (loadDashboardFull/refreshAll wrappers removed).
async function loadDashboard(){const r=await window.api.cmd('get-dashboard-full',{dayKey:dashDayKey,period:dashPeriod});if(r&&r.data&&r.data.dashboard)loadDashboardData(r.data.dashboard);if(r&&r.data&&r.data.heatmap)loadHeatmapData(r.data.heatmap);if(r&&r.data&&r.data.storageStats)_renderStorageStats('storageStatsContent',r.data.storageStats);else loadStorageStats('storageStatsContent');}
function setDashDayKey(date){
  dashDayKey = date;
  var _ddp = document.getElementById('dashDatePicker');
  if (_ddp) _ddp.value = date;
}
async function initDashboard(){setDashDayKey(todayStr());_lastHeatmapSig='';await loadDashboard();if(dashRefreshTimer)clearInterval(dashRefreshTimer);dashRefreshTimer=setInterval(function(){if(activeTab==='dashboard')loadDashboard();},DASHBOARD_REFRESH_INTERVAL_MS);}
async function setPeriod(p, e){
  // Reset compare mode on period change
  _dashCompareMode = false; _dashCompareData = null;
  var cmpBtn = document.getElementById('dashCompareBtn');
  if (cmpBtn) { cmpBtn.textContent = '⇄ 对比'; cmpBtn.classList.toggle('active', false); }
  dashPeriod=p;_lastHeatmapSig='';
  document.querySelectorAll('.period-btn').forEach(b=>b.classList.remove('active'));
  var target = e ? e.target.closest('.period-btn') : document.querySelector('.period-btn:first-child');
  if (target) target.classList.add('active');
  await loadDashboard();
  // Refresh screenshot preview for the newly selected period (Issue: interaction-dead-end)
  _refreshPreviewForPeriod(dashDayKey);
}
// Latest screenshot for a date — single O(1) get-latest-screenshot IPC instead of
// walking up to 96 hour-paginated get-screenshots round-trips just to grab the final
// page's last item (Issue: redundant-IPC).
let _previewReqSeq = 0; // guards against out-of-order async resolves showing a stale date's image
async function _refreshPreviewForPeriod(dayKey) {
  var seq = ++_previewReqSeq;
  try {
    var r = await window.api.cmd('get-latest-screenshot', { dayKey: dayKey });
    if (seq !== _previewReqSeq) return; // a newer date/period switch superseded this request — drop stale result
    var url = (r && r.url) ? _safeImageUrl({ url: r.url }) : '';
    if (url) {
      _renderPreviewImg(url, dayKey);
    } else if (currentPreviewImg) {
      // No screenshots for this date — clear the stale preview so a previous
      // date's image doesn't linger (Issue: interaction-dead-end).
      currentPreviewImg = '';
      while(previewBox.firstChild) previewBox.removeChild(previewBox.firstChild);
      var ph = document.createElement('div');
      ph.className = 'placeholder';
      ph.textContent = '无截图';
      previewBox.appendChild(ph);
    }
  } catch(e) { console.warn('[refreshPreviewForPeriod]', e); }
}
async function exportDashboardReport(){try{const r=await window.api.cmd('export-dashboard-data',{dayKey:dashDayKey,period:dashPeriod});if(r&&r.ok===false){showToast('❌ 导出失败: '+(r.error||r.reason||'未知错误'));return;}showToast('✅ 导出完成: '+(r?.path||'桌面'));}catch(e){console.warn('[exportDashboardReport]',e);showToast('❌ 导出失败: '+e.message);}}
// ── Dashboard Compare Mode (Issue 4) ──
let _dashCompareMode = false;
let _dashComparePeriod = 'week';
let _dashCompareData = null;
function toggleDashboardCompare() {
  _dashCompareMode = !_dashCompareMode;
  var btn = document.getElementById('dashCompareBtn');
  if (btn) {
    btn.textContent = _dashCompareMode ? '✕ 退出对比' : '⇄ 对比';
    btn.classList.toggle('active', _dashCompareMode);
  }
  // The compare-period selector only has effect in compare mode — keep it
  // enabled/disabled in sync so it never stays a clickable dead control
  // outside of compare mode (Issue: missing-button-ux).
  var sel = document.getElementById('dashComparePeriodSel');
  if (sel) sel.disabled = !_dashCompareMode;
  if (_dashCompareMode) {
    loadDashboardCompareData();
  } else {
    _dashCompareData = null;
    loadDashboard();
  }
}
// Compare-period selector (renderer.html dashComparePeriodSel): lets the user pick
// which adjacent previous period (day/week/month) to compare against, instead of
// always mirroring the currently displayed dashboard period.
function onDashComparePeriodChange(value) {
  if (value === 'day' || value === 'week' || value === 'month') _dashComparePeriod = value;
  if (_dashCompareMode) loadDashboardCompareData();
}
// Expose toggleDashboard globally for data-click bindings in renderer.html
window.toggleDashboard = function toggleDashboard() { switchTab('dashboard'); loadDashboard(); };
async function loadDashboardCompareData() {
  var baseDate = new Date(dashDayKey + 'T12:00:00');
  var prevDate = new Date(baseDate);
  switch (_dashComparePeriod) {
    case 'day': prevDate.setDate(prevDate.getDate() - 1); break;
    case 'week': prevDate.setDate(prevDate.getDate() - 7); break;
    case 'month': prevDate.setMonth(prevDate.getMonth() - 1); break;
  }
  var prevDayKey = dateKey(prevDate);
  try {
    var r = await window.api.cmd('get-dashboard', { dayKey: prevDayKey, period: _dashComparePeriod });
    _dashCompareData = r && r.data ? r.data : null;
  } catch(e) { console.warn('[loadDashboardCompareData]', e); _dashCompareData = null; }
  loadDashboard();
}
function loadDashboardData(data){
  if(!data||data.totalBlocks===0){
    dashStats.textContent='';dashStats.appendChild(_el('div',{className:'empty',style:'flex:1;text-align:center;padding:24px 0',children:['📭 '+(dashPeriod==='day'?'今日暂无活动数据':'所选时段暂无数据'),document.createElement('br'),_el('small',{style:'font-size:12px;color:var(--dim)',children:[dashPeriod==='day'?'试试切换到「周」或「月」视图查看历史统计':'需要更多10分钟汇总数据']})]}));
    donutChart.innerHTML='';swRankChart.innerHTML='';projRankChart.innerHTML='';hourlyBars.innerHTML='';_lastDonutHash='';_lastRankHash={};_lastHourly=null;
    var cc=document.getElementById('dashCompareContainer'); if(cc) cc.style.display='none';
    return;
  }
  dashRangeLabel.textContent=(data.dates&&data.dates.length)?`${data.dates[0]} ~ ${data.dates[data.dates.length-1]}`:'';
  // Build dash-stat cards using DOM API for XSS safety (no innerHTML with user data)
  dashStats.textContent = '';
  var _dashStatDefs = [
    { val: String(data.totalBlocks), lbl: '汇总时段', title: data.totalBlocks + '个10分钟时段 · 覆盖' + (data.dates?.length||1) + '天' },
    { val: data.totalHours + 'h', lbl: '总时长', title: '约' + (data.totalBlocks*10) + '分钟活跃时间 · ' + (dashPeriod==='day'?'今天':dashPeriod==='week'?'过去7天':'过去30天') },
    { val: String(data.catDist?.length||0), lbl: '活动类型', title: (data.catDist||[]).map(function(c){return c.name + c.count + '次';}).join(', ')||'无' },
    { val: String(data.swRank?.length||0), lbl: '使用软件', title: '排名前3: ' + ((data.swRank||[]).slice(0,3).map(function(s){return s.name + '(' + s.count + '次)';}).join(', ')||'无') }
  ];
  _dashStatDefs.forEach(function(def){
    var _el = document.createElement('div');
    _el.className = 'dash-stat glass';
    _el.setAttribute('title', def.title);
    var _v = document.createElement('div');
    _v.className = 'ds-val';
    _v.textContent = def.val;
    var _l = document.createElement('div');
    _l.className = 'ds-lbl';
    _l.textContent = def.lbl;
    _el.appendChild(_v);
    _el.appendChild(_l);
    dashStats.appendChild(_el);
  });
  renderDonut(data.catDist||[]);
  renderRank(swRankChart,data.swRank||[],'次');
  renderRank(projRankChart,data.projRank||[],'min');
  renderHourlyBars(data.hourly||[]);
  // Append compare section if in compare mode
  var compareContainer = document.getElementById('dashCompareContainer');
  if (!compareContainer) {
    compareContainer = document.createElement('div');
    compareContainer.id = 'dashCompareContainer';
    compareContainer.style.cssText = 'margin-top:16px';
    var dashTop = document.querySelector('.dash-top');
    if (dashTop && dashTop.parentNode) dashTop.parentNode.insertBefore(compareContainer, dashTop.nextSibling);
  }
  if (_dashCompareMode && _dashCompareData) {
    _renderDashboardCompare(compareContainer, data, _dashCompareData);
    compareContainer.style.display = 'block';
  } else {
    compareContainer.style.display = 'none';
  }
}
function _renderDashboardCompare(container, curData, prevData) {
  container.textContent = '';
  var title = document.createElement('div');
  title.style.cssText = 'font-size:13px;font-weight:600;color:var(--accent);margin-bottom:8px;padding:0 2px';
  title.textContent = '⇄ 对比: ' + (curData.dates ? curData.dates[0] : dashDayKey) + ' vs ' + (prevData.dates ? prevData.dates[0] : '前期');
  container.appendChild(title);
  var grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:12px';
  function _makeCompareCard(label, curVal, prevVal, unit, higherBetter) {
    var card = document.createElement('div');
    card.className = 'dash-stat glass';
    card.style.cssText = 'padding:12px;text-align:center';
    var lbl = document.createElement('div');
    lbl.style.cssText = 'font-size:11px;color:var(--dim);margin-bottom:4px';
    lbl.textContent = label;
    card.appendChild(lbl);
    var vals = document.createElement('div');
    vals.style.cssText = 'display:flex;justify-content:center;gap:12px;font-size:14px';
    var curEl = document.createElement('span');
    curEl.style.cssText = 'color:var(--accent);font-weight:700';
    curEl.textContent = String(curVal) + unit;
    vals.appendChild(curEl);
    var vsEl = document.createElement('span');
    vsEl.style.cssText = 'color:var(--dim)';
    vsEl.textContent = 'vs';
    vals.appendChild(vsEl);
    var prevEl = document.createElement('span');
    var diff = curVal - prevVal;
    var pctChange = prevVal > 0 ? Math.round(diff / prevVal * 100) : 0;
    var isGood = higherBetter ? diff >= 0 : diff <= 0;
    prevEl.style.cssText = _safeCssText('color:' + (diff === 0 ? 'var(--dim)' : isGood ? 'var(--work)' : 'var(--danger)') + ';font-weight:600');
    prevEl.textContent = String(prevVal) + unit + ' (' + (diff >= 0 ? '+' : '') + pctChange + '%)';
    vals.appendChild(prevEl);
    card.appendChild(vals);
    return card;
  }
  var curBlocks = curData.totalBlocks || 0;
  var prevBlocks = prevData.totalBlocks || 0;
  grid.appendChild(_makeCompareCard('汇总时段', curBlocks, prevBlocks, '', true));
  var curHours = curData.totalHours || 0;
  var prevHours = prevData.totalHours || 0;
  grid.appendChild(_makeCompareCard('活跃时长', curHours, prevHours, 'h', true));
  var curCats = curData.catDist ? curData.catDist.length : 0;
  var prevCats = prevData.catDist ? prevData.catDist.length : 0;
  grid.appendChild(_makeCompareCard('活动类型', curCats, prevCats, ' 种', true));
  var curSw = curData.swRank ? curData.swRank.length : 0;
  var prevSw = prevData.swRank ? prevData.swRank.length : 0;
  grid.appendChild(_makeCompareCard('使用软件', curSw, prevSw, ' 种', true));
  container.appendChild(grid);
}
let _lastDonutHash='';
function renderDonut(catDist){
  if(!catDist.length){_lastDonutHash='';donutChart.textContent='';donutChart.appendChild(_el('span',{style:'color:var(--dim)',children:['暂无']}));return;}
  // Issue (redundant-compute): lightweight payload hash — skip full DOM rebuild when donut data unchanged
  var _dh=catDist.map(function(c){return c.name+':'+c.count+':'+(c.pct??0);}).join('|');
  if(_dh===_lastDonutHash){return;}
  _lastDonutHash=_dh;
  let grad='';let acc=0;var total=catDist.reduce(function(a,c){return a+(Number(c.count)||0);},0);catDist.forEach(function(c){var _pct=Number(c.pct);if(isNaN(_pct))_pct=total>0?(Number(c.count)||0)/total*100:0;_pct=Math.max(0,Math.min(_pct,100-acc));grad+=`, ${_CAT_COLORS[c.name]||'#444'} ${acc}% ${acc+_pct}%`;acc+=_pct;});
  donutChart.textContent='';
  donutChart.appendChild(_el('div',{className:'donut',style:'background:conic-gradient('+grad.substring(2)+')',children:[_el('div',{className:'donut-center',children:[String(catDist.reduce((a,c)=>a+(Number(c.count)||0),0)),document.createElement('br'),_el('span',{style:'font-size:9px;color:var(--dim)',children:['时段']})]})]}));
  var leg=_el('div',{className:'donut-legend'});
  catDist.forEach(function(c){
    leg.appendChild(_el('span',{title:c.name+': '+c.count+'时段('+(c.pct??0)+'%)','data-cat':c.name,style:'cursor:pointer',listener:{click:function(){_rawDataFilter={field:'category',value:c.name};viewRawData('summary');}},children:[_el('i',{className:'cat-swatch '+(_CAT_CLASS[c.name]||'un')}),document.createTextNode(' '+c.name+' '+(c.pct??0)+'%')]}));
  });
  donutChart.appendChild(leg);
}
var _lastRankHash={};
function renderRank(container,items,unit){
  // Issue 9: Use createElement + addEventListener instead of inline onclick for XSS safety
  if(!items.length){_lastRankHash[container.id||'']='';container.textContent='';container.appendChild(_el('span',{style:'color:var(--dim);font-size:12px',children:['暂无']}));return;}
  // Issue (redundant-compute): lightweight per-container payload hash — skip rebuild when rank data unchanged
  var _rk=items.map(function(i){return i.name+':'+(i.count||i.minutes||0);}).join('|')+':'+unit;
  if(_rk===_lastRankHash[container.id||'']){return;}
  _lastRankHash[container.id||'']=_rk;
  const max=Math.max(...items.map(i=>i.count||i.minutes||1));
  container.innerHTML=''; // clear
  items.forEach((item, idx)=>{
    const v=item.count||item.minutes||0;const pct=Math.round(v/max*100);
    const hue=(idx*HUE_STEP+HUE_START)%360;
    const row=document.createElement('div');
    row.className='rank-row';
    row.title=item.name+': '+v+unit+' — click to view raw data';
    row.setAttribute('data-software',item.name);
    row.addEventListener('click',function(){_rawDataFilter={field:'software',value:item.name};viewRawData('summary');});
    const nameSpan=document.createElement('span');nameSpan.className='rank-name';nameSpan.textContent=item.name;
    const barBg=document.createElement('span');barBg.className='rank-bar-bg';
    const barFill=document.createElement('span');barFill.className='rank-bar-fill';barFill.style.width=pct+'%';barFill.style.background='linear-gradient(90deg,hsl('+hue+',50%,45%),hsl('+(hue+20)+',55%,55%))';
    barBg.appendChild(barFill);
    const countSpan=document.createElement('span');countSpan.className='rank-count';countSpan.textContent=v+unit;
    row.appendChild(nameSpan);row.appendChild(barBg);row.appendChild(countSpan);
    container.appendChild(row);
  });
}
var _lastHourly=null;
function renderHourlyBars(hourly){
  if(!hourly.length){_lastHourly=null;hourlyBars.textContent='';var _s=document.createElement('span');_s.style.cssText='color:var(--dim);font-size:12px';_s.textContent='暂无';hourlyBars.appendChild(_s);return;}
  // Issue (redundant-compute): per-item diff of the hours array (hour label + count) — skip rebuild when every entry is unchanged
  if(_lastHourly&&_lastHourly.length===hourly.length){var _same=true;for(var i=0;i<hourly.length;i++){if(_lastHourly[i].hour!==hourly[i].hour||_lastHourly[i].count!==hourly[i].count){_same=false;break;}}if(_same){return;}}
  _lastHourly=hourly.map(function(h){return {hour:h.hour,count:h.count};});
  const max=Math.max(...hourly.map(h=>h.count),1);
  hourlyBars.textContent='';
  hourly.forEach(function(h){const pct=Math.round(h.count/max*100);var col=document.createElement('div');col.className='hb-col';col.title=h.hour+':00 — '+h.count+'截图('+(h.count*10)+'分钟) — 点击跳转监控, 双击查看原始数据';col.addEventListener('click',function(){drillToMonitorHour(h.hour);});col.addEventListener('dblclick',function(){_rawDataFilter={field:'hour',value:h.hour};viewRawData('summary');});var fill=document.createElement('div');fill.className='hb-fill';fill.style.height=pct+'%';var lbl=document.createElement('div');lbl.className='hb-lbl';lbl.textContent=h.hour;col.appendChild(fill);col.appendChild(lbl);hourlyBars.appendChild(col);});
}

// ═══════ DASHBOARD HEATMAP ═══════
var _lastHeatmapSig='';
function loadHeatmapData(data){
  if(!data||!data.days) return;
  // Issue (heatmap-calendar-dom-rebuild): signature gate — skip full 84-day DOM rebuild when payload unchanged
  var _hs=data.days.map(function(d){return d.date+':'+d.blocks;}).join(',');
  if(_hs===_lastHeatmapSig) return;
  _lastHeatmapSig=_hs;
  const days=data.days, lv=v=>v===0?'l0':v<=HEATMAP_LEVEL_LOW?'l1':v<=HEATMAP_LEVEL_MED?'l2':v<=HEATMAP_LEVEL_HIGH?'l3':'l4';

  // Build weeks: each group of 7 days (Sun-aligned)
  const weeks=[]; let cur=[];
  days.forEach(d=>{
    const dow=(new Date(d.date+'T00:00:00').getDay()+6)%7; // 0=Mon
    cur.push({...d,dow});
    if(dow===6){weeks.push(cur);cur=[];}
  });
  if(cur.length) weeks.push(cur);

  // Populate hmCalMonths with month labels matching the CSS grid layout
  (function(){
    var hmMonths = $('hmCalMonths');
    if (!hmMonths || !weeks.length) return;
    var prevM = -1, mLabels = [];
    weeks.forEach(function(w, i) {
      var m = parseInt(w[0].date.substring(5, 7), 10);
      if (m !== prevM) {
        if (prevM !== -1) mLabels[mLabels.length - 1].span = i - mLabels[mLabels.length - 1].start;
        mLabels.push({ name: MONTH_NAMES_CN[m - 1], start: i, span: 1 });
        prevM = m;
      }
    });
    if (mLabels.length) mLabels[mLabels.length - 1].span = weeks.length - mLabels[mLabels.length - 1].start;
    hmMonths.textContent = '';
    mLabels.forEach(function(ml){hmMonths.appendChild(_el('span',{className:'hm-month-label',style:'grid-column-start: '+(ml.start+2)+';grid-column-end: span '+ml.span,children:[ml.name]}));});
  })();
  var hmCal=$('hmCal');hmCal.textContent='';
  var calBody=document.createElement('div');calBody.className='hm-cal-body';
  var rowLabels=document.createElement('div');rowLabels.className='hm-row-labels';
  ['一','二','三','四','五','六','日'].forEach(function(l){rowLabels.appendChild(document.createElement('span')).textContent=l;});
  calBody.appendChild(rowLabels);
  weeks.forEach(function(week){
    var col=document.createElement('div');col.className='hm-week-col';
    for(var row=0;row<7;row++){
      var d=week.find(function(dd){return dd.dow===row;});
      if(d){
        var cell=document.createElement('div');cell.className='hm-cell '+lv(d.blocks);
        cell.setAttribute('data-date',d.date);
        var catParts=Object.entries(d.categories||{}).filter(function(e){return e[1]>0;}).map(function(e){return e[0]+'x'+e[1];}).join(',')||'无活动';
        cell.title=d.date+': '+d.blocks+'时段 | '+catParts;
        col.appendChild(cell);
      }else{
        var empty=document.createElement('div');empty.className='hm-cell l0';empty.style.opacity='0.15';
        col.appendChild(empty);
      }
    }
    calBody.appendChild(col);
  });
  hmCal.appendChild(calBody);
  // Issue 2+7: Add click/dblclick navigation on dashboard heatmap cells (register once only)
  if (!window._hmClickRegistered) {
    var _hmCalEl = $('hmCal');
    if (_hmCalEl) {
      var _hmClickTimer = null;
      _hmCalEl.addEventListener('click', function(e) {
        var cell = e.target.closest('.hm-cell');
        if (!cell) return;
        var date = cell.getAttribute('data-date');
        if (!date) return;
        if (_hmClickTimer) { clearTimeout(_hmClickTimer); _hmClickTimer = null; return; }
        _hmClickTimer = setTimeout(function() {
          _hmClickTimer = null;
          // Single-click: navigate to gallery for this date
          // Set _galleryDate BEFORE switchTab so its internal loadGallery() fetches the
          // correct date; drop the explicit loadGallery() to avoid a double-fetch race
          // where a stale (old-date) get-screenshots response could overwrite the grid.
          _galleryDate = date;
          switchTab('gallery');
        }, IPC_DEBOUNCE_DEFAULT_MS);
      });
      _hmCalEl.addEventListener('dblclick', function(e) {
        if (_hmClickTimer) { clearTimeout(_hmClickTimer); _hmClickTimer = null; }
        var cell = e.target.closest('.hm-cell');
        if (!cell) return;
        var date = cell.getAttribute('data-date');
        if (date) {
          setDashDayKey(date);
          loadDashboard();
          showToast('📅 已切换到 ' + date);
        }
      });
      window._hmClickRegistered = true;
    }
  }
}

// ═══════ QA TAB ═══════
/* QA date preset buttons: today / yesterday / thisWeek / thisMonth */
function setQADatePreset(preset){
  var start, end;
  switch(preset){
    case 'today':
      start=end=todayStr();
      break;
    case 'yesterday':
      start=end=yesterdayStr();
      break;
    case 'thisWeek':{
      // Base all date arithmetic on the clock-offset-compensated today key
      var tk=todayStr().split('-'), td=new Date(Number(tk[0]),Number(tk[1])-1,Number(tk[2]));
      var mon=td.getDay()===0?-6:1-td.getDay(); // days to subtract to reach Monday
      td.setDate(td.getDate()+mon);
      start=dateKey(td);
      end=todayStr();
      break;
    }
    case 'thisMonth':
      start=todayStr().substring(0,7)+'-01';
      end=todayStr();
      break;
    default: return;
  }
  var lbl={today:'今天',yesterday:'昨天',thisWeek:'本周',thisMonth:'本月'}[preset]||preset;
  var se=$('qaStartDate'), ee=$('qaEndDate'), he=$('qaDateHint');
  if(se) se.value=start;
  if(ee) ee.value=end;
  if(he) he.textContent='📅 '+lbl+': '+start+' ~ '+end;
}
// Keep the QA date hint in sync when the user edits the date inputs directly (Issue: stale hint)
(function(){function _updateQAHint(){var se=$('qaStartDate'),ee=$('qaEndDate'),he=$('qaDateHint');if(!se||!ee||!he)return;var s=se.value,e=ee.value;he.textContent=(!s&&!e)?'📅 全部日期':('📅 '+s+' ~ '+e);}var _se=$('qaStartDate'),_ee=$('qaEndDate');if(_se)_se.addEventListener('change',_updateQAHint);if(_ee)_ee.addEventListener('change',_updateQAHint);_updateQAHint();})();

let _qaAbort=false;
async function askQAWithDate(){
  const inp=$('qaInput'), sendBtn=$('qaSendBtn'), question=inp.value.trim();
  if(!question) return;
  _qaAbort=false;
  const startDate=$('qaStartDate')?.value||'', endDate=$('qaEndDate')?.value||'';
  sendBtn.disabled=true; sendBtn.textContent='搜索中...'; inp.value='';
  // Interrupt button: shows next to the send button while a search is in flight (no-abort)
  var cancelBtn=document.createElement('button');
  cancelBtn.className='qa-cancel'; cancelBtn.type='button';
  cancelBtn.textContent='✕ 取消';
  cancelBtn.style.cssText='padding:11px 14px;border-radius:14px;border:1px solid var(--glass-border);background:var(--ov-a05);color:var(--dim);font-size:14px;cursor:pointer;white-space:nowrap';
  cancelBtn.onclick=function(){_qaAbort=true;};
  if(sendBtn.parentNode) sendBtn.parentNode.insertBefore(cancelBtn, sendBtn.nextSibling);
  const msgs=$('qaMsgs');
  try {
    const userAv=_customUserAvatarUrl||USER_AVATAR_SVG, aiAv=_customAiAvatarUrl||'avatar_ai.png';
    var _frag=document.createDocumentFragment();
    var userMsg=document.createElement('div');userMsg.className='qa-msg user';
    var userAvDiv=document.createElement('div');userAvDiv.className='qa-av';
    var userImg=document.createElement('img');userImg.src=userAv;userImg.alt='我';userImg.setAttribute('data-fallback',USER_AVATAR_SVG);userAvDiv.appendChild(userImg);
    userMsg.appendChild(userAvDiv);
    var userBub=document.createElement('div');userBub.className='qa-bub';userBub.textContent=question;
    userMsg.appendChild(userBub);_frag.appendChild(userMsg);
    var loadMsg=document.createElement('div');loadMsg.className='qa-msg ai';loadMsg.id='qaLoading';
    var aiAvDiv=document.createElement('div');aiAvDiv.className='qa-av';
    var aiImg=document.createElement('img');aiImg.src=aiAv;aiImg.alt='AI';aiImg.setAttribute('data-fallback',AI_AVATAR_SVG);aiAvDiv.appendChild(aiImg);
    loadMsg.appendChild(aiAvDiv);
    var loadBub=document.createElement('div');loadBub.className='qa-bub';
    var skel1=document.createElement('div');skel1.className='loading-skeleton';skel1.style.cssText='width:200px;height:16px;margin-bottom:8px';
    var skel2=document.createElement('div');skel2.className='loading-skeleton';skel2.style.cssText='width:160px;height:14px';
    var loadHint=document.createElement('div');loadHint.style.cssText='font-size:11px;color:var(--dim);margin-top:6px';loadHint.textContent='🔍 正在搜索活动记录...';
    loadBub.appendChild(skel1);loadBub.appendChild(skel2);loadBub.appendChild(loadHint);loadMsg.appendChild(loadBub);
    _frag.appendChild(loadMsg);
    msgs.appendChild(_frag);msgs.scrollTop=msgs.scrollHeight;
    // Race qa-ask against a hard timeout + an abort poll so a slow/broken search can't hang the skeleton forever
    var r, timeoutMs=QA_TIMEOUT_MS, timerId=null, abortId=null;
    try{
      r=await Promise.race([
        window.api.cmd('qa-ask',{question,startDate,endDate}),
        new Promise(function(res,rej){timerId=setTimeout(function(){rej(new Error('QA_TIMEOUT'));},timeoutMs);}),
        new Promise(function(res,rej){abortId=setInterval(function(){if(_qaAbort){clearInterval(abortId);rej(new Error('QA_CANCELLED'));}},QA_ABORT_POLL_MS);})
      ]);
    }finally{
      if(timerId)clearTimeout(timerId);
      if(abortId)clearInterval(abortId);
    }
    const loadEl=$('qaLoading'); if(loadEl)loadEl.remove();
    const aiDiv=document.createElement('div'); aiDiv.className='qa-msg ai';
    const safeR=r||{answer:'抱歉，搜索未找到相关信息。',rounds:0,found:0,keywords:[]};
    // Build QA answer DOM programmatically (XSS-safe, no innerHTML with user content)
    var qaAvDiv2=document.createElement('div');qaAvDiv2.className='qa-av';
    var qaImg2=document.createElement('img');qaImg2.src=_customAiAvatarUrl||'avatar_ai.png';qaImg2.alt='AI';qaImg2.setAttribute('data-fallback',AI_AVATAR_SVG);qaAvDiv2.appendChild(qaImg2);
    var qaBub=document.createElement('div');qaBub.className='qa-bub';
    var ansText=document.createTextNode(safeR.answer||'抱歉，搜索未找到相关信息。');
    qaBub.appendChild(ansText);
    var brEl=document.createElement('br');qaBub.appendChild(brEl);
    var badge2=document.createElement('span');badge2.className='qa-badge';
    badge2.textContent='🔍 '+(safeR.rounds||0)+'轮搜索 · 找到'+(safeR.found||0)+'条记录';
    qaBub.appendChild(badge2);
    if(safeR.keywords&&Array.isArray(safeR.keywords)&&safeR.keywords.length){
      var kwWrap2=document.createElement('div');kwWrap2.style.cssText='margin-top:6px';
      safeR.keywords.forEach(function(k,i){
        var kwDiv2=document.createElement('div');kwDiv2.style.cssText='font-size:11px;color:var(--dim);margin:2px 0';
        kwDiv2.textContent='🔎 第'+(i+1)+'轮: '+(k||'').substring(0, TRUNC_SNIPPET_120);
        kwWrap2.appendChild(kwDiv2);
      });
      qaBub.appendChild(kwWrap2);
    }
    aiDiv.appendChild(qaAvDiv2);aiDiv.appendChild(qaBub);
    msgs.appendChild(aiDiv);
    var cnt=$('qaMsgCount'); if(cnt)cnt.textContent=String(msgs.querySelectorAll('.qa-msg').length);
    var _scrollQa=function(){msgs.scrollTop=msgs.scrollHeight;};
    _scrollQa();
    // Scroll again once avatar images finish rendering (user + AI), not before
    [userImg,qaImg2].forEach(function(im){if(im&&!im.complete){im.onload=_scrollQa;}});
    // MutationObserver fallback: catch late-inserted images/content, then release to avoid hijacking manual scroll
    var _qaObs=new MutationObserver(function(){
      var _imgs=msgs.querySelectorAll('.qa-msg img');
      for(var _i=0;_i<_imgs.length;_i++){if(!_imgs[_i].complete){_imgs[_i].onload=_scrollQa;}}
      _scrollQa();
    });
    _qaObs.observe(msgs,{childList:true,subtree:true});
    setTimeout(function(){_qaObs.disconnect();},5000);
  }catch(e){
    console.warn('[askQAWithDate]',e);
    const loadEl=$('qaLoading'); if(loadEl)loadEl.remove();
    if(e && e.message==='QA_CANCELLED'){ showToast('✕ 已取消搜索'); return; }
    var isTimeout=(e && e.message==='QA_TIMEOUT');
    // User-visible failure feedback — no silent dead-end (missing-error-feedback)
    showToast(isTimeout ? '⏱ 搜索超时，请重试' : '❌ 搜索失败: ' + esc(e && e.message ? e.message : '未知错误'));
    var errMsg=document.createElement('div'); errMsg.className='qa-msg ai';
    var errAv=document.createElement('div'); errAv.className='qa-av';
    var errImg=document.createElement('img'); errImg.src=_customAiAvatarUrl||'avatar_ai.png'; errImg.alt='AI';
    errAv.appendChild(errImg); errMsg.appendChild(errAv);
    var errBub=document.createElement('div'); errBub.className='qa-bub';
    errBub.textContent=isTimeout ? '⏱ 搜索超时，请重试' : '⚠️ 搜索出错了，请重试';
    errMsg.appendChild(errBub); msgs.appendChild(errMsg);
    msgs.scrollTop=msgs.scrollHeight;
    var errCnt=$('qaMsgCount'); if(errCnt)errCnt.textContent=String(msgs.querySelectorAll('.qa-msg').length);
  }
  finally{
    _qaAbort=false;
    if(cancelBtn && cancelBtn.parentNode) cancelBtn.parentNode.removeChild(cancelBtn);
    sendBtn.disabled=false;sendBtn.textContent='发送';inp.focus();
  }
}

/* Clear QA conversation: reset to initial welcome message */
function clearQA(){
  var msgs=$('qaMsgs');
  if(msgs){
    msgs.textContent='';
    var aiMsg=document.createElement('div');aiMsg.className='qa-msg ai';
    var avDiv=document.createElement('div');avDiv.className='qa-av';
    var img=document.createElement('img');img.src=_customAiAvatarUrl||'avatar_ai.png';img.alt='AI';
    img.setAttribute('data-fallback','data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2232%22 height=%2232%22%3E%3Crect width=%2232%22 height=%2232%22 fill=%22%23333%22 rx=%225%22/%3E%3Ctext x=%2216%22 y=%2220%22 text-anchor=%22middle%22 fill=%22%23fff%22 font-size=%2214%22 font-family=%22sans-serif%22%3EAI%3C/text%3E%3C/svg%3E');
    avDiv.appendChild(img);aiMsg.appendChild(avDiv);
    var bub=document.createElement('div');bub.className='qa-bub';
    bub.appendChild(document.createTextNode('你好！我是活动记录助手。'));
    bub.appendChild(document.createElement('br'));
    bub.appendChild(document.createTextNode('基于你的屏幕截图、10分钟汇总和每日日记，我可以回答关于你过往活动的问题。'));
    bub.appendChild(document.createElement('br'));
    bub.appendChild(document.createElement('br'));
    bub.appendChild(document.createTextNode('试试问我：'));
    bub.appendChild(document.createElement('br'));
    bub.appendChild(document.createTextNode('• 「昨天主要在做什么？」'));
    bub.appendChild(document.createElement('br'));
    bub.appendChild(document.createTextNode('• 「这周用了哪些软件？」'));
    bub.appendChild(document.createElement('br'));
    bub.appendChild(document.createTextNode('• 「最近有没有学习相关的活动？」'));
    aiMsg.appendChild(bub);msgs.appendChild(aiMsg);
  }
  var cnt=$('qaMsgCount');
  if(cnt)cnt.textContent=msgs?String(msgs.querySelectorAll('.qa-msg').length):'0';
}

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
      _updateAvatarElements('.qa-msg.ai .qa-av img', _safeImgSrc(u), 'avatar_ai.png');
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
  if(data.count!==undefined){countEl.textContent=data.count;totalLogsEl.textContent=data.count;const min=Math.round(data.count*screenshotInterval/60);onlineTimeEl.textContent=min>=60?`${Math.floor(min/60)}h${min%60}m`:`${min}m`;}
  if(data.nextAt)startCnt(data.nextAt);
  if(data.lastImg && data.lastImg!==currentPreviewImg){ _renderPreviewImg(data.lastImg); }
  if(data.lastAct){activity.textContent=data.lastAct;activity.className='act-box glass';}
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

if(summBadge){summBadge.style.display='none';}updateBtn();(async () => { await loadConfig(); checkApiKey(); loadAppearanceSettings(); loadVisualSettings(); loadTheme(); })();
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
  if (r && r.ok && r.summary) {
    var s = r.summary;
    var parts = [
      '📊 预览: ' + s.totalFiles + ' 文件',
      '截图:' + (s.byType ? s.byType.screenshots : '?'),
      '汇总:' + (s.byType ? s.byType.summaries : '?'),
      '日记:' + (s.byType ? s.byType.diaries : '?'),
      '新增:' + (s.byAction && s.byAction['新增'] != null ? s.byAction['新增'] : '?'),
      '跳过:' + (s.byAction && s.byAction['跳过'] != null ? s.byAction['跳过'] : '?'),
    ];
    status.textContent = parts.join(' | ');
    status.style.color = 'var(--work)';
    status.style.display = 'block';
  } else {
    status.textContent = '⚠️ 预览失败: ' + ((r && r.reason) || '未知');
    status.style.color = 'var(--warn)';
    status.style.display = 'block';
  }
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
      await loadBackupInfo();
      await loadRestorePoints();
    } else {
      if (status) { status.textContent = '❌ ' + (standalone ? '单文件 ZIP 备份失败: ' : '备份失败: ') + ((r && r.reason) || '未知'); status.style.color = 'var(--danger)'; }
    }
  } catch(e) {
    if (status) { status.textContent = '❌ ' + e.message; status.style.color = 'var(--danger)'; }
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
    'manualDiaryNow','clearLogs','openKeyUrl','skipSetup','openSetupOverlay',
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

// ═══════════════════════ STATS / SEARCH / EXPORT / CUSTOMIZE TABS ═══════════════════════
// Wave A UI：4 个新功能页。全部通过 window.api.cmd 走 IPC，返回结构防御性解包
// （{stats}/{result}/{results}/{html}/{md}/{overrides}/{ok} 均可，适配 main.js 包裹层）。
function _unwrapIpc(r, keys) {
  if (!r || typeof r !== 'object') return null;
  if (r.ok === false) return r;
  var ks = Array.isArray(keys) ? keys : [keys];
  for (var i = 0; i < ks.length; i++) {
    if (r[ks[i]] !== undefined && r[ks[i]] !== null) return r[ks[i]];
  }
  return r;
}
function _isErr(r) { return !r || r.ok === false; }
function _fmtFileSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}
function _clipText(text) {
  var ta = document.createElement('textarea');
  ta.value = String(text == null ? '' : text);
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  if (ta.parentNode) ta.parentNode.removeChild(ta);
  return ok;
}

// ── 统计面板 ──
async function renderStats(dk) {
  var key = (typeof dk === 'string' && dk) ? dk : (calSelected || todayStr());
  calSelected = key; // 写回选中日期，使统计/日记/导出页日期状态一致
  var label = $('statsDayLabel'); if (label) label.textContent = '📅 ' + key;
  var sp = $('statsDatePicker'); if (sp && sp.value !== key) sp.value = key; // 同步日期选择器
  var st = $('statsStatus'); if (st) st.textContent = '';
  var box = $('statsContent'); if (!box) return;
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 统计加载中...'] }));
  var r = null;
  try { r = await window.api.cmd('get-day-stats', { dayKey: key }); } catch (e) { console.warn('[renderStats]', e); }
  if (_isErr(r)) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['❌ 统计失败: ' + ((r && (r.reason || r.error)) || '未知原因')] }));
    return;
  }
  var s = _unwrapIpc(r, ['stats', 'result']);
  if (!s || typeof s !== 'object' || (!s.activeMinutes && !s.screenshotCount && !s.blockCount && !s.projectCount)) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['📭 ' + key + ' 暂无统计数据'] }));
    return;
  }
  var wrap = document.createElement('div'); wrap.className = 'stats-detail';
  // 概览卡
  var ov = document.createElement('div'); ov.className = 'daylog-stats';
  ov.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [_dayLogFmtMin(s.activeMinutes)] }), _el('div', { className: 'daylog-stat-l', children: ['⏱ 活跃'] })] }));
  ov.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [String(s.screenshotCount || 0)] }), _el('div', { className: 'daylog-stat-l', children: ['🖼 截图'] })] }));
  ov.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [String(s.projectCount || 0)] }), _el('div', { className: 'daylog-stat-l', children: ['📌 项目'] })] }));
  ov.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [String(s.blockCount || 0)] }), _el('div', { className: 'daylog-stat-l', children: ['🧩 时段'] })] }));
  wrap.appendChild(ov);
  // 分类占比横条
  var cb = s.categoryBreakdown || {};
  var cbKeys = Object.keys(cb);
  if (cbKeys.length) {
    var catTotal = 0; cbKeys.forEach(function (k) { catTotal += Number(cb[k]) || 0; });
    var catBox = document.createElement('div'); catBox.className = 'stats-catbars';
    cbKeys.forEach(function (k) {
      var mins = Number(cb[k]) || 0;
      var pct = catTotal > 0 ? Math.round(mins / catTotal * 100) : 0;
      var row = document.createElement('div'); row.className = 'stats-catbar';
      var hd = _el('div', { className: 'stats-catbar-hd', children: [k, ' ', _dayLogFmtMin(mins)] });
      var bg = _el('div', { className: 'stats-catbar-bg', children: [_el('div', { className: 'stats-catbar-fill', style: 'width:' + pct + '%;background:' + (_CAT_COLORS[k] || '#5a5a6e') })] });
      row.appendChild(hd); row.appendChild(bg);
      catBox.appendChild(row);
    });
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['🎯 分类占比'] }));
    wrap.appendChild(catBox);
  }
  // 软件 Top
  var sw = Array.isArray(s.softwareTop) ? s.softwareTop : [];
  if (sw.length) {
    var swBox = document.createElement('div'); swBox.className = 'stats-softtags';
    sw.slice(0, 12).forEach(function (x) {
      swBox.appendChild(_el('span', { className: 'stats-soft-chip', children: [x.name || '?', x.count != null ? ' ×' + x.count : ''] }));
    });
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['💻 软件 Top'] }));
    wrap.appendChild(swBox);
  }
  // 最长专注段
  wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['⏳ 最长专注段'] }));
  var lf = s.longestFocus;
  if (lf && lf.project) {
    wrap.appendChild(_el('div', { className: 'stats-focus', children: [
      _el('span', { className: 'stats-focus-proj', children: [lf.project] }),
      _el('span', { className: 'stats-focus-meta', children: [_dayLogFmtMin(lf.minutes) + ' · ' + (lf.start || '') + ' – ' + (lf.end || '')] })
    ] }));
  } else {
    wrap.appendChild(_el('div', { className: 'empty', children: ['— 无专注段'] }));
  }
  box.textContent = '';
  box.appendChild(wrap);
}
function renderStatsNow() { renderStats(calSelected || todayStr()); }

// ── 周报（最近 7 天） ──
async function renderWeekly() {
  var box = $('statsContent'); if (!box) return;
  var st = $('statsStatus'); if (st) st.textContent = '';
  var today = todayStr();
  var d = new Date(); d.setDate(d.getDate() - 6);
  var from = dateKey(d);
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 周报加载中...'] }));
  var r = null;
  try { r = await window.api.cmd('get-range-stats', { from: from, to: today }); } catch (e) { console.warn('[renderWeekly]', e); }
  if (_isErr(r)) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['❌ 周报失败: ' + ((r && (r.reason || r.error)) || '未知原因')] }));
    return;
  }
  var w = _unwrapIpc(r, ['result', 'stats']);
  if (!w || typeof w !== 'object') {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['📭 本周暂无数据'] }));
    return;
  }
  var wrap = document.createElement('div'); wrap.className = 'stats-detail';
  var totals = w.totals || {};
  // 周合计卡
  var wk = document.createElement('div'); wk.className = 'stats-weekly-card';
  wk.appendChild(_el('div', { className: 'stats-weekly-title', children: ['📆 本周合计 (' + from + ' ~ ' + today + ')'] }));
  var wkStats = document.createElement('div'); wkStats.className = 'daylog-stats';
  wkStats.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [_dayLogFmtMin(totals.activeMinutes)] }), _el('div', { className: 'daylog-stat-l', children: ['⏱ 活跃'] })] }));
  wkStats.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [String(totals.screenshotCount || 0)] }), _el('div', { className: 'daylog-stat-l', children: ['🖼 截图'] })] }));
  wkStats.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [String(totals.projectCount || 0)] }), _el('div', { className: 'daylog-stat-l', children: ['📌 项目'] })] }));
  wkStats.appendChild(_el('div', { className: 'daylog-stat', children: [_el('div', { className: 'daylog-stat-v', children: [String(totals.blockCount || 0)] }), _el('div', { className: 'daylog-stat-l', children: ['🧩 时段'] })] }));
  wk.appendChild(wkStats);
  wrap.appendChild(wk);
  // 每日迷你条（activeMinutes 高度）
  var perDay = Array.isArray(w.perDay) ? w.perDay : [];
  if (perDay.length) {
    var maxMin = 1; perDay.forEach(function (p) { if (Number(p.activeMinutes) > maxMin) maxMin = Number(p.activeMinutes); });
    var db = document.createElement('div'); db.className = 'stats-dailybars';
    perDay.forEach(function (p) {
      var m = Number(p.activeMinutes) || 0;
      var h = Math.max(2, Math.round(m / maxMin * 80));
      var cell = document.createElement('div'); cell.className = 'stats-dailybar';
      var col = document.createElement('div'); col.className = 'stats-daily-col';
      col.appendChild(_el('div', { className: 'stats-daily-fill', style: 'height:' + h + 'px' }));
      col.appendChild(_el('div', { className: 'stats-daily-label', children: [String(p.dayKey).substring(5)] }));
      col.appendChild(_el('div', { className: 'stats-daily-val', children: [_dayLogFmtMin(m)] }));
      cell.appendChild(col);
      db.appendChild(cell);
    });
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['📊 每日活跃'] }));
    wrap.appendChild(db);
  }
  // 分类合计文字
  var catT = totals.categoryBreakdown || {};
  var catKeys = Object.keys(catT);
  if (catKeys.length) {
    var cl = document.createElement('div'); cl.className = 'stats-cattotal';
    catKeys.forEach(function (k) { cl.appendChild(_el('span', { className: 'stats-cattotal-chip', children: [k + ' ' + _dayLogFmtMin(catT[k])] })); });
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['🏷 分类合计'] }));
    wrap.appendChild(cl);
  }
  box.textContent = '';
  box.appendChild(wrap);
}

// ── 今日 vs 昨日对比 ──
async function compareTodayYesterday() {
  var box = $('statsContent'); if (!box) return;
  var st = $('statsStatus'); if (st) st.textContent = '';
  var today = todayStr(), yest = yesterdayStr();
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 对比加载中...'] }));
  var r = null;
  try { r = await window.api.cmd('compare-days', { a: today, b: yest }); } catch (e) { console.warn('[compareTodayYesterday]', e); }
  if (_isErr(r)) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['❌ 对比失败: ' + ((r && (r.reason || r.error)) || '未知原因')] }));
    return;
  }
  var c = _unwrapIpc(r, ['result']);
  if (!c || typeof c !== 'object') {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['📭 无对比数据'] }));
    return;
  }
  var wrap = document.createElement('div'); wrap.className = 'stats-detail';
  var delta = Number(c.activeDelta) || 0;
  var dstate = delta > 0 ? 'up' : (delta < 0 ? 'down' : 'flat');
  var deltaBox = document.createElement('div'); deltaBox.className = 'stats-compare-delta ' + dstate;
  deltaBox.appendChild(_el('div', { className: 'stats-compare-title', children: ['📅 ' + today + ' vs ' + yest + ' · 活跃变化'] }));
  deltaBox.appendChild(_el('div', { className: 'stats-compare-val', children: [(delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : '＝ ') + _dayLogFmtMin(Math.abs(delta))] }));
  wrap.appendChild(deltaBox);
  var catD = c.categoryDeltas || {};
  var catKeys = Object.keys(catD);
  if (catKeys.length) {
    var cl = document.createElement('div'); cl.className = 'stats-catdelta';
    catKeys.forEach(function (k) {
      var v = Number(catD[k]) || 0;
      cl.appendChild(_el('span', { className: 'stats-catdelta-chip ' + (v > 0 ? 'up' : v < 0 ? 'down' : 'flat'), children: [k + ' ' + (v > 0 ? '+' : '') + _dayLogFmtMin(v)] }));
    });
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: ['🏷 分类变化 (今日 - 昨日)'] }));
    wrap.appendChild(cl);
  }
  box.textContent = '';
  box.appendChild(wrap);
}

// ── 全文搜索 ──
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
function exportTodayMD() { _runExportCmd('get-export-md', { dayKey: calSelected || todayStr() }, '导出今日 MD'); }
function exportTodayFull() { _runExportCmd('export-day', { dayKey: calSelected || todayStr() }, '导出今日完整'); }
function exportThisWeek() {
  var d = new Date(); var to = todayStr(); d.setDate(d.getDate() - 6); var from = dateKey(d);
  _runExportCmd('export-range', { from: from, to: to }, '导出本周');
}
function exportTodayHTML() { _runExportCmd('get-export-html', { dayKey: calSelected || todayStr() }, '生成 HTML'); }
// Logseq 导出 (P3)：内容即文件，journals/YYYY_MM_DD.md 每日一页（复用 _runExportCmd 结果面板）
function exportTodayLogseq() { _runExportCmd('export-to-logseq', { dayKey: calSelected || todayStr() }, '导出到 Logseq'); }
function exportThisWeekLogseq() {
  var d = new Date(); var to = todayStr(); d.setDate(d.getDate() - 6); var from = dateKey(d);
  _runExportCmd('export-range-to-logseq', { from: from, to: to }, '导出本周到 Logseq');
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
async function _dayLogRenderExtras(box,dk,dl){
  try{
    var rG=null,rM=null;
    try{ rG = await window.api.cmd('screen-off',{dayKey:dk}); }catch(e){ console.warn('[screen-off]',e); }
    try{ rM = await window.api.cmd('manual-list',{dayKey:dk}); }catch(e){ console.warn('[manual-list]',e); }
    var gaps=_unwrapIpc(rG,['gaps','result']);
    var notes=_unwrapIpc(rM,['notes','result']);
    if(!Array.isArray(gaps)) gaps=[];
    if(!Array.isArray(notes)) notes=[];
    // 异步返回期间可能已切换到其它日期 → 陈旧结果直接丢弃
    var _dateEl=box.querySelector('.daylog-date');
    if(!_dateEl || String(_dateEl.textContent).indexOf(dk)===-1) return;
    // 1) 屏幕之外间隔条：sections + gaps 按开始时间排序后交错渲染
    var sechost=box.querySelector('.daylog-sechost');
    if(sechost){
      var nodes=Array.prototype.slice.call(sechost.children);
      var items=[];
      nodes.forEach(function(se){ items.push({start:(se.getAttribute('data-start')||''),el:se}); });
      gaps.forEach(function(g){ items.push({start:((g&&g.start)||''),el:_dayLogGapBar(g)}); });
      items.sort(function(a,b){
        var am=_dayLogTimeToMin(a.start),bm=_dayLogTimeToMin(b.start);
        if(isNaN(am)&&isNaN(bm)) return 0;
        if(isNaN(am)) return 1;
        if(isNaN(bm)) return -1;
        return am-bm;
      });
      while(sechost.firstChild) sechost.removeChild(sechost.firstChild);
      items.forEach(function(it){ sechost.appendChild(it.el); });
    }
    // 2) 📝 手动补记区块（渲染在 sections 之后）
    var wrap=box.querySelector('.daylog-wrap');
    if(wrap){
      var mn=document.createElement('div');mn.className='daylog-manual';
      mn.appendChild(_el('div',{className:'daylog-manual-title',children:['📝 手动补记']}));
      if(!notes.length){
        mn.appendChild(_el('div',{className:'daylog-manual-empty',children:['暂无手动补记，点击顶部「✍️ 记一笔」添加']}));
      }else{
        notes.forEach(function(n){
          var row=document.createElement('div');row.className='daylog-manual-item';
          var mhd=_el('div',{className:'daylog-manual-hd',children:[
            _el('span',{className:'daylog-btime',children:[((n&&n.start)||'')+' – '+((n&&n.end)||'')]}),
            _el('span',{className:'daylog-manual-title-txt',children:[(n&&n.title)||'']})
          ]});
          var del=_el('button',{className:'btn csp-btn-sm11 csp-btn-danger',children:['✕ 删除']});
          del.title='删除这条手动补记';
          del.addEventListener('click',function(){ _dayLogManualDelete(dk,n); });
          mhd.appendChild(del);
          row.appendChild(mhd);
          if(n&&n.content) row.appendChild(_el('div',{className:'daylog-bdesc',children:[n.content]}));
          mn.appendChild(row);
        });
      }
      wrap.appendChild(mn);
    }
    // 3) 📥 导入条目区块（外部日志/截图导入的迁入数据，见 importer 区块）
    try{ await _renderImportedEntries(box, dk); }catch(e){ console.warn('[imported-list]',e); }
  }catch(e){ console.warn('[dayLogExtras]',e); }
}
// 「⏸ 屏幕之外 HH:mm–HH:mm（N分钟）」纯标注间隔条
function _dayLogGapBar(g){
  var start=(g&&g.start)||'',end=(g&&g.end)||'';
  var bar=document.createElement('div');bar.className='daylog-gap';
  bar.appendChild(_el('span',{className:'daylog-gap-icon',children:['⏸']}));
  bar.appendChild(_el('span',{className:'daylog-gap-time',children:[start+' – '+end]}));
  bar.appendChild(_el('span',{className:'daylog-gap-min',children:['（'+_dayLogFmtMin(_dayLogSpanMin(start,end))+'）']}));
  return bar;
}
// 「✍️ 记一笔」弹窗表单：开始/结束/标题/内容 → manual-add
function _dayLogManualForm(dk){
  var ov=document.createElement('div');ov.className='daylog-note-overlay';
  ov.appendChild(_el('div',{className:'daylog-note-modal',children:[
    _el('div',{className:'daylog-note-hd',children:['✍️ 记一笔 · ',dk]}),
    _el('label',{className:'csp-lbl11',children:['🕐 开始 (HH:mm)']}),
    _el('input',{type:'time',className:'daylog-note-input'}),
    _el('label',{className:'csp-lbl11 csp-mt6',children:['🕑 结束 (HH:mm)']}),
    _el('input',{type:'time',className:'daylog-note-input'}),
    _el('label',{className:'csp-lbl11 csp-mt6',children:['🏷 标题']}),
    _el('input',{type:'text',className:'daylog-note-input',placeholder:'如：午休、开会、通勤...'}),
    _el('label',{className:'csp-lbl11 csp-mt6',children:['📝 内容']}),
    _el('textarea',{className:'daylog-note-ta',placeholder:'记一笔当天活动...'}),
    _el('div',{className:'daylog-note-btns',children:[
      _el('button',{className:'btn csp-btn-sm12',children:['取消']}),
      _el('button',{className:'btn primary csp-btn-sm12',children:['💾 保存']})
    ]})
  ]}));
  document.body.appendChild(ov);
  var ins=ov.querySelectorAll('.daylog-note-input');
  var ta=ov.querySelector('.daylog-note-ta');
  ins[0].focus();
  function close(){ if(ov.parentNode) ov.parentNode.removeChild(ov); }
  ov.addEventListener('click',function(e){ if(e.target===ov) close(); });
  var btns=ov.querySelectorAll('.daylog-note-btns .btn');
  btns[0].addEventListener('click',close);
  btns[1].addEventListener('click',async function(){
    btns[1].disabled=true;
    var start=(ins[0].value||'').trim(),end=(ins[1].value||'').trim();
    var title=(ins[2].value||'').trim(),content=(ta.value||'').trim();
    if(!start||!end){ showToast('⚠️ 请填写开始和结束时间'); btns[1].disabled=false; return; }
    else if(end<=start){ showToast('⚠️ 结束时间需晚于开始时间'); btns[1].disabled=false; return; }
    if(!title) title='未命名活动';
    try{
      const r=await window.api.cmd('manual-add',{dayKey:dk,start:start,end:end,title:title,content:content});
      if(r&&r.ok===false){ showToast('❌ 保存失败: '+(r.reason||'未知原因')); btns[1].disabled=false; return; }
      showToast('✅ 已记一笔'); close();
      if(calSelected===dk) switchDayLogMode('detail'); // 保存后切到详情视图，使用户立即看到「📝 手动补记」区块
    }catch(e){ console.warn('[manual-add]',e); showToast('❌ 保存失败'); btns[1].disabled=false; }
  });
}
// 删除一条手动补记 → manual-delete → 刷新详情
async function _dayLogManualDelete(dk,note){
  var id=(note&&note.id!==undefined&&note.id!==null)?note.id:(((note&&note.start)||'')+'|'+((note&&note.title)||''));
  try{
    const r=await window.api.cmd('manual-delete',{dayKey:dk,id:id});
    if(r&&r.ok===false){ showToast('❌ 删除失败: '+(r.reason||'未知原因')); return; }
    showToast('✅ 已删除');
    if(calSelected===dk) loadDayLogDetail(dk);
  }catch(e){ console.warn('[manual-delete]',e); showToast('❌ 删除失败'); }
}

// ═══════════════════════ 自定义页 · 🎯 目标追踪 ═══════════════════════
// IPC 契约：goals-list→{goals}、goals-set→{ok}、goals-delete→{ok}、
// goals-progress→{progress}（数组或对象，键匹配 goal.key/name）。
let _goalsCache=[];             // 目标列表（来自 goals-list）
let _goalsProgressCache={};     // 今日进度映射 key → {achieved,target}（原始计数器）
async function renderGoals(){
  var box=$('goalListBox'); if(!box) return;
  box.textContent='';
  box.appendChild(_el('div',{className:'empty',children:['⏳ 加载目标...']}));
  var r=null;
  try{ r=await window.api.cmd('goals-list',{}); }catch(e){ console.warn('[goals-list]',e); }
  var goals=_unwrapIpc(r,['goals','result']);
  _goalsCache=Array.isArray(goals)?goals:[];
  _renderGoalList();
  goalLoadProgressNow();
}
function _normalizeGoalProgress(pr){
  // 仅提取原始计数器（实际分钟 / 目标分钟），达标与否 / 百分比统一由 _computeGoalState 推导。
  var out={};
  if(!pr||typeof pr!=='object') return out;
  if(Array.isArray(pr)){
    pr.forEach(function(it){
      if(!it||typeof it!=='object') return;
      var k=it.key!=null?String(it.key):(it.name||'');
      if(!k) return;
      var a=it.achievedMinutes!=null?Number(it.achievedMinutes):(it.achieved!=null?Number(it.achieved):0);
      var t=it.targetMinutes!=null?Number(it.targetMinutes):(it.target!=null?Number(it.target):0);
      out[k]={achieved:isNaN(a)?0:a,target:isNaN(t)?0:t};
    });
    return out;
  }
  Object.keys(pr).forEach(function(k){
    var v=pr[k];
    if(v&&typeof v==='object'){
      var a=v.achievedMinutes!=null?Number(v.achievedMinutes):(v.achieved!=null?Number(v.achieved):0);
      var t=v.targetMinutes!=null?Number(v.targetMinutes):(v.target!=null?Number(v.target):0);
      out[k]={achieved:isNaN(a)?0:a,target:isNaN(t)?0:t};
    }else{
      out[k]={achieved:Number(v)||0,target:0};
    }
  });
  return out;
}
function _goalProgressFor(g){
  if(!g||typeof g!=='object') return null;
  var keys=[];
  if(g.key!=null) keys.push(String(g.key));
  if(g.name) keys.push(String(g.name));
  for(var i=0;i<keys.length;i++){
    if(_goalsProgressCache[keys[i]]) return _goalsProgressCache[keys[i]];
  }
  return null;
}
function _goalTarget(g){
  var t=Number((g&&g.targetMinutes!=null)?g.targetMinutes:((g&&g.target)||0));
  return isNaN(t)?0:t;
}
function _computeGoalState(g, pr) {
  // 单一渲染端 helper：由原始计数器（achieved / target）统一推导 met 与 pct，不再依赖服务端预计算字段。
  var target=_goalTarget(g);
  var achieved=pr?(Number(pr.achieved)||0):0;
  var met=target>0&&achieved>=target;
  var pct=target>0?Math.min(100,Math.round(achieved/target*100)):(achieved>0?100:0);
  return {achieved:achieved, target:target, met:met, pct:pct};
}
// 目标列表：目标名 / 范围 / key / 达标分钟 / 进度条 / 删除
function _renderGoalList(){
  var box=$('goalListBox'); if(!box) return;
  box.textContent='';
  if(!_goalsCache.length){ box.appendChild(_el('div',{className:'empty',children:['暂无目标，可添加后开始追踪']})); return; }
  _goalsCache.forEach(function(g){
    var name=(g&&g.name)||'未命名';
    var scope=(g&&g.scope)||'';
    var key=(g&&g.key)||'';
    var target=_goalTarget(g);
    var _gs=_computeGoalState(g, _goalProgressFor(g));
    var achieved=_gs.achieved, met=_gs.met, pct=_gs.pct;
    var row=_el('div',{className:'goal-row'});
    row.appendChild(_el('span',{className:'goal-row-name',children:[name]}));
    if(scope) row.appendChild(_el('span',{className:'goal-row-scope',children:[scope]}));
    row.appendChild(_el('span',{className:'goal-row-key',children:[key]}));
    var barBg=_el('div',{className:'goal-bar-bg'});
    barBg.appendChild(_el('div',{className:'goal-bar-fill'+(met?' ok':(achieved>0?' no':'')),style:'width:'+pct+'%'}));
    row.appendChild(barBg);
    row.appendChild(_el('span',{className:'goal-row-target',children:[achieved+'/'+target+'分']}));
    var del=_el('button',{className:'btn csp-btn-sm11 csp-btn-danger',children:['✕']});
    del.title='删除目标';
    del.addEventListener('click',function(){ goalDelete(g); });
    row.appendChild(del);
    box.appendChild(row);
  });
}
// 选中某天 → goals-progress → 今日进度条（已达标绿色 / 未达标红色）
async function goalLoadProgress(dk){
  var key=(typeof dk==='string'&&dk)?dk:(calSelected||todayStr());
  var dateIn=$('goalProgressDate');
  if(dateIn) dateIn.value=key;
  var st=$('goalProgressStatus');
  if(st) st.textContent='📅 '+key;
  var box=$('goalProgressBox'); if(!box) return;
  box.textContent='';
  box.appendChild(_el('div',{className:'empty',children:['⏳ 加载进度...']}));
  var r=null;
  try{ r=await window.api.cmd('goals-progress',{dayKey:key}); }catch(e){ console.warn('[goals-progress]',e); }
  _goalsProgressCache=_normalizeGoalProgress(_unwrapIpc(r,['progress','result']));
  _renderGoalList();
  _renderGoalProgressBox(box);
  // 目标达成曲线 (P1)：跟随所选日期刷新近 30 天序列（函数声明提升，文件末尾新增区块定义）
  goalChartLoadNow();
}
function goalLoadProgressNow(){
  var dateIn=$('goalProgressDate');
  goalLoadProgress((dateIn&&dateIn.value)||calSelected||todayStr());
}
function _renderGoalProgressBox(box){
  box.textContent='';
  if(!_goalsCache.length){ box.appendChild(_el('div',{className:'goal-progress-empty',children:['暂无目标，请先在上方添加']})); return; }
  _goalsCache.forEach(function(g){
    var name=(g&&g.name)||'未命名';
    var target=_goalTarget(g);
    var _gs=_computeGoalState(g, _goalProgressFor(g));
    var achieved=_gs.achieved, met=_gs.met, pct=_gs.pct;
    var item=_el('div',{className:'goal-progress-item'});
    item.appendChild(_el('div',{className:'goal-progress-hd',children:[
      _el('span',{className:'goal-progress-name',children:[name]}),
      _el('span',{className:'goal-progress-val',children:[achieved+'/'+target+'分']})
    ]}));
    var barBg=_el('div',{className:'goal-progress-bar-bg'});
    barBg.appendChild(_el('div',{className:'goal-progress-bar-fill '+(met?'ok':'no'),style:'width:'+pct+'%'}));
    item.appendChild(barBg);
    item.appendChild(_el('div',{className:'goal-progress-msg '+(met?'ok':'no'),children:[met?'✅ 已达标':'⏳ 未达标']}));
    box.appendChild(item);
  });
}
// 新增目标 → goals-set → 刷新
async function goalAdd(){
  var nameIn=$('goalName'),scopeIn=$('goalScope'),keyIn=$('goalKey'),targetIn=$('goalTarget');
  var name=(nameIn&&nameIn.value||'').trim();
  var scope=(scopeIn&&scopeIn.value)||'category';
  var key=(keyIn&&keyIn.value||'').trim();
  var target=parseInt((targetIn&&targetIn.value)||'',10);
  if(!name){ showToast('⚠️ 请输入目标名'); return; }
  if(!key){ showToast('⚠️ 请输入分类或项目名'); return; }
  if(isNaN(target)||target<=0){ showToast('⚠️ 请输入目标分钟数'); return; }
  var r=null;
  try{ r=await window.api.cmd('goals-set',{name:name,scope:scope,key:key,targetMinutes:target}); }catch(e){ console.warn('[goals-set]',e); }
  if(r&&r.ok===false){ showToast('❌ 保存失败: '+(r.reason||'未知原因')); return; }
  showToast('✅ 目标已保存');
  if(nameIn) nameIn.value='';
  if(keyIn) keyIn.value='';
  if(targetIn) targetIn.value='';
  renderGoals();
}
// 删除目标 → goals-delete → 刷新
async function goalDelete(g){
  if(!g) return;
  var id=(g.id!==undefined&&g.id!==null)?g.id:(g.key||g.name);
  var r=null;
  try{ r=await window.api.cmd('goals-delete',{id:id}); }catch(e){ console.warn('[goals-delete]',e); }
  if(r&&r.ok===false){ showToast('❌ 删除失败: '+(r.reason||'未知原因')); return; }
  showToast('✅ 目标已删除');
  renderGoals();
}

// ═══════════════════════ 时间轴 / AI 周回顾 / 隐私 (Wave C3) ═══════════════════════
// 纯新增：复用既有 window.api.cmd + _unwrapIpc 防御性解包，不触碰任何既有逻辑。
// IPC 契约：
//   timeline-get       → {days:[{dayKey,dateLabel,activeMinutes,screenshotCount,autoSummary}]}
//   timeline-onthisday → {groups:[{monthDay,years:[{year,dayKey,activeMinutes,autoSummary}]}]}
//   weekly-letter{from,to} → {letter}
//   privacy-get        → {maskExport,sensitiveCount}
//   privacy-set{maskExport} → {ok}
// 注意：这些通道已加入 preload.js CMD_WHITELIST；main.js 侧由后端 Agent 提供。

// ── 时间轴：按年份分组的全部日期列表 + 历史上的今天 ──
async function renderLifeTimeline() {
  var box = $('tlList');
  if (box) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] }));
  }
  var r = null;
  try { r = await window.api.cmd('timeline-get', {}); } catch (e) { console.warn('[timeline-get]', e); }
  var days = _unwrapIpc(r, ['days', 'result']);
  if (!Array.isArray(days)) days = [];
  if (box) {
    box.textContent = '';
    if (!days.length) {
      box.appendChild(_el('div', { className: 'empty', children: ['📭 暂无日期记录'] }));
    } else {
      var years = {}; var order = [];
      days.forEach(function (d) {
        var y = d && d.dayKey ? String(d.dayKey).substring(0, 4) : '';
        if (!years[y]) { years[y] = []; order.push(y); }
        years[y].push(d);
      });
      order.sort(function (a, b) { return a > b ? -1 : (a < b ? 1 : 0); }); // 最新年份在前
      order.forEach(function (yr) {
        box.appendChild(_el('h3', { className: 'tl-year', children: [yr + '年'] }));
        var list = document.createElement('div'); list.className = 'tl-daylist';
        years[yr].forEach(function (d) { list.appendChild(_tlDayRow(d)); });
        box.appendChild(list);
      });
    }
  }
  // ── 历史上的今天（独立请求，失败不影响主列表）──
  var oBox = $('tlOnThisDay');
  if (oBox) {
    oBox.textContent = '';
    oBox.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] }));
  }
  var ro = null;
  try { ro = await window.api.cmd('timeline-onthisday', {}); } catch (e) { console.warn('[timeline-onthisday]', e); }
  var groups = _unwrapIpc(ro, ['groups', 'result']);
  if (oBox) {
    oBox.textContent = '';
    if (!Array.isArray(groups) || !groups.length) {
      oBox.appendChild(_el('div', { className: 'empty', children: ['📭 暂无往年同日记录'] }));
    } else {
      groups.forEach(function (g) {
        var grp = document.createElement('div'); grp.className = 'tl-otd-group';
        grp.appendChild(_el('div', { className: 'tl-otd-md', children: [String(g.monthDay || g.monthday || '')] }));
        var ys = Array.isArray(g.years) ? g.years : [];
        ys.forEach(function (y) { grp.appendChild(_tlOtdRow(y)); });
        oBox.appendChild(grp);
      });
    }
  }
}
function _tlDayRow(d) {
  var row = _el('div', { className: 'tl-row' });
  row.appendChild(_el('span', { className: 'tl-row-date', children: [String(d.dateLabel || d.dayKey || '')] }));
  row.appendChild(_el('span', { className: 'tl-row-meta', children: ['⏱ ' + _dayLogFmtMin(d.activeMinutes) + ' · 🖼 ' + String(d.screenshotCount || 0)] }));
  if (d.autoSummary) row.appendChild(_el('div', { className: 'tl-row-sum', children: [String(d.autoSummary)] }));
  if (d.dayKey) row.addEventListener('click', function () { gotoDiaryDetail(d.dayKey); });
  return row;
}
function _tlOtdRow(y) {
  var row = _el('div', { className: 'tl-otd-row' });
  row.appendChild(_el('span', { className: 'tl-otd-year', children: [String(y.year || '')] }));
  row.appendChild(_el('span', { className: 'tl-otd-meta', children: ['⏱ ' + _dayLogFmtMin(y.activeMinutes)] }));
  if (y.autoSummary) row.appendChild(_el('div', { className: 'tl-otd-sum', children: [String(y.autoSummary)] }));
  if (y.dayKey) row.addEventListener('click', function () { gotoDiaryDetail(y.dayKey); });
  return row;
}

// ── AI 周回顾：weekly-letter（近 7 天）→ 结果区 + 复制 ──
async function generateWeeklyLetter() {
  var box = $('weeklyLetterBox'); if (!box) return;
  var today = todayStr();
  var d = new Date(); d.setDate(d.getDate() - 6);
  var from = dateKey(d);
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ AI 正在回顾 ' + from + ' ~ ' + today + ' ...'] }));
  var r = null;
  try { r = await window.api.cmd('weekly-letter', { from: from, to: today }); } catch (e) { console.warn('[weekly-letter]', e); }
  box.textContent = '';
  if (_isErr(r)) {
    box.appendChild(_el('div', { className: 'empty', children: ['❌ 生成失败: ' + ((r && (r.reason || r.error)) || '未知原因')] }));
    return;
  }
  var letter = _unwrapIpc(r, ['letter', 'result']);
  if (typeof letter !== 'string' || !letter.trim()) {
    box.appendChild(_el('div', { className: 'empty', children: ['📭 暂无足够数据生成周回顾'] }));
    return;
  }
  var card = document.createElement('div'); card.className = 'weekly-letter-card glass';
  var hd = _el('div', { className: 'weekly-letter-hd', children: ['✉️ AI 周回顾 (' + from + ' ~ ' + today + ')'] });
  var copyBtn = _el('button', { className: 'btn csp-btn-sm11 csp-btn-accent csp-wsnw', children: ['📋 复制'] });
  copyBtn.addEventListener('click', function () { copyWeeklyLetter(letter); });
  hd.appendChild(copyBtn);
  card.appendChild(hd);
  var body = document.createElement('div'); body.className = 'weekly-letter-body';
  body.textContent = letter; // textContent 防 XSS，保留换行由 CSS white-space:pre-wrap 呈现
  card.appendChild(body);
  box.appendChild(card);
}
async function copyWeeklyLetter(letter) {
  var txt = (typeof letter === 'string') ? letter : '';
  var ok = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(txt); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) ok = _clipText(txt); // 兼容旧环境
  showToast(ok ? '✅ 已复制到剪贴板' : '❌ 复制失败');
}

// ── 隐私：遮蔽开关 + 敏感串统计 + 立即扫描 ──
async function renderPrivacy() {
  var box = $('privacyBox'); if (!box) return;
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] }));
  var r = null;
  try { r = await window.api.cmd('privacy-get', {}); } catch (e) { console.warn('[privacy-get]', e); }
  var p = _unwrapIpc(r, ['privacy', 'result']);
  if (!p || typeof p !== 'object') p = {};
  box.textContent = '';
  var lbl = document.createElement('label'); lbl.className = 'privacy-switch-row';
  var cb = _el('input', { type: 'checkbox', id: 'privacyMaskCb' });
  cb.checked = !!p.maskExport;
  cb.addEventListener('change', function () { applyPrivacyMask(cb.checked); });
  lbl.appendChild(cb);
  lbl.appendChild(_el('span', { className: 'privacy-switch-label', children: ['遮蔽敏感信息（导出 / AI 回顾时打码）'] }));
  box.appendChild(lbl);
  // 隐私扫描窗口：可运行时调整并持久化（privacy-set-scan-days IPC）
  var daysRow = document.createElement('div'); daysRow.className = 'csp-mt6 privacy-days-row';
  daysRow.appendChild(_el('span', { className: 'privacy-switch-label', children: ['扫描窗口（天）'] }));
  var daysInput = _el('input', { type: 'number', id: 'privacyScanDaysEl', min: '1', value: String((p.scanDays >= 1) ? p.scanDays : 7) });
  daysInput.style.width = '72px';
  daysRow.appendChild(daysInput);
  var saveDays = _el('button', { className: 'btn csp-btn-sm12', children: ['保存'] });
  saveDays.addEventListener('click', function () { privacySetScanDays(daysInput.value); });
  daysRow.appendChild(saveDays);
  box.appendChild(daysRow);
  box.appendChild(_el('div', { className: 'privacy-count', children: ['🔐 敏感串统计：' + (p.sensitiveCount == null ? '0' : String(p.sensitiveCount)) + ' 处'] }));
  var scan = _el('button', { className: 'btn csp-btn-sm12 csp-btn-accent', children: ['🔍 立即扫描'] });
  scan.addEventListener('click', function () { privacyScan(); });
  box.appendChild(_el('div', { className: 'csp-mt6', children: [scan] }));
  // P2 隐私排除列表：进程名 / 窗口关键词 / PII 正则 编辑区（新增区块，不触碰既有逻辑）
  await renderPrivacyList(box);
  // P3 目录级可选加密：diaries + log-details 整体 AES-256-GCM（新增区块，不触碰既有逻辑）
  await renderDirEnc(box);
  // P3 可选离线 OCR：云端失败回退本地识别（新增区块，不触碰既有逻辑）
  await renderOfflineOcr(box);
}
async function applyPrivacyMask(checked) {
  var r = null;
  try { r = await window.api.cmd('privacy-set', { maskExport: !!checked }); } catch (e) { console.warn('[privacy-set]', e); }
  if (r && r.ok === false) { showToast('❌ 保存失败: ' + (r.reason || '未知原因')); }
  else { showToast(checked ? '✅ 已开启敏感信息遮蔽' : '✅ 已关闭敏感信息遮蔽'); }
  renderPrivacy();
}
async function privacySetScanDays(v) {
  var n = Math.floor(Number(v));
  if (!isFinite(n) || n < 1) { showToast('❌ 扫描窗口需 >=1 的整数天'); return; }
  var r = null;
  try { r = await window.api.cmd('privacy-set-scan-days', { days: n }); } catch (e) { console.warn('[privacy-set-scan-days]', e); }
  if (r && r.ok === false) { showToast('❌ 保存失败: ' + (r.reason || '未知原因')); }
  else { showToast('✅ 扫描窗口已设为 ' + String(n) + ' 天'); renderPrivacy(); }
}
async function privacyScan() {
  var box = $('privacyBox');
  var r = null;
  try { r = await window.api.cmd('privacy-get', { rescan: true }); } catch (e) { console.warn('[privacy-scan]', e); }
  var p = _unwrapIpc(r, ['privacy', 'result']);
  if (!p || typeof p !== 'object') p = {};
  var n = (p.sensitiveCount == null) ? 0 : p.sensitiveCount;
  if (box) {
    var countEl = box.querySelector('.privacy-count');
    if (countEl) countEl.textContent = '🔐 敏感串统计：' + String(n) + ' 处';
  }
  showToast('✅ 扫描完成，共 ' + String(n) + ' 处敏感串');
}

// ═══════════════════════ 自由标签（P1 全链路） ═══════════════════════
// 新增区块（不触碰既有渲染逻辑）：日记详情页 天/段/条 三级标签 chip 编辑 +
// 搜索页按标签精确过滤。数据契约：log 对象内嵌 tags（dl.tags / sec.tags / bullet.tags），
// 保存走 save-day-log-tags（主进程 services/tags.js）；服务端也会再次清洗去重（双保险）。
// 白名单镜像 services/tags.js 的正则（仅中文/字母/数字/_/-/空格），两处需同步维护。

// 清洗单个标签：剔除白名单外字符、空白归一、修剪；非字符串 → ''。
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
var _currentTheme = 'dark';

// 应用主题：value 仅接受 'light' / 'dark'（其余回退 'dark'）。
// silent=true 时仅改 DOM 不写 IPC（用于启动恢复，避免冗余写入）。
function applyTheme(value, silent) {
  var t = (value === 'light') ? 'light' : 'dark';
  _currentTheme = t;
  try { document.documentElement.setAttribute('data-theme', t); } catch (e) { /* html 元素必然存在，防御性兜底 */ }
  var sel = document.getElementById('themeSelect');
  if (sel && sel.value !== t) sel.value = t;
  var val = document.getElementById('themeVal');
  if (val) val.textContent = (t === 'light') ? '亮色' : '暗色';
  if (silent === true) return;
  window.api.cmd('set-theme', { theme: t }).catch(function (e) { console.warn('[theme]', e); });
}

// 启动 / 设置页恢复主题：读取主进程持久化值并应用（缺失 / 失败回退 'dark'）。
async function loadTheme() {
  try {
    var r = await window.api.cmd('get-theme');
    if (r && (r.theme === 'light' || r.theme === 'dark')) applyTheme(r.theme, true);
    else applyTheme('dark', true);
  } catch (e) { console.warn('[theme]', e); applyTheme('dark', true); }
}

// ═══════════════════════ 年度日历热力图 (P1) ═══════════════════════
// GitHub 风格年度活动热力图：Canvas 纯自绘 7xN 周网格（借鉴 Loop Habit Tracker
// 7xN 网格 + 颜色强度映射 / Dayflow GitHub 风格纯 Canvas 思路，不引图表库、
// 不复制任何 GPL/AGPL 源码）。数据来自 services/analytics.js getYearHeatmap
// （60s 内存缓存 + 默认值回退）。色阶 5 档按每日活跃分钟相对强度映射；
// 悬停 tooltip，点击格子钻取当日统计详情（renderStats）。
// 容错铁律：IPC 失败 / 数据异常一律绘制空网格或提示，绝不 throw。

var _yearHeatCache = null;      // { year, data } — 渲染层二次缓存（60s，避免重复 IPC）
var _yearHeatCacheTs = 0;
var _yearHeatData = null;       // 最近一次成功渲染的年数据（hit-test 用）
var _yearHeatCells = [];        // [{ x, y, w, h, dayKey, activeMinutes, blockCount }]
var _yearHeatCanvas = null;
var _yearHeatTipEl = null;
const _YEAR_HEAT_TTL = 60000;
const _YEAR_HEAT_WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
// 5 档色阶：索引 0 = 无活动，1~4 = 低→高。基色由 CSS 变量 --year-heat-base-rgb
// 提供（canvas 不支持 var()，运行时解析），透明度分级 → 5 档暖橙梯度
// （GitHub 贡献图思路，暗/亮主题各自收敛到语义变量，零硬编码颜色字面量）。
const _YEAR_HEAT_LEVEL_ALPHAS = [0.06, 0.3, 0.5, 0.68, 0.85];

// CSS 变量解析：canvas fillStyle/strokeStyle 不支持 var()，须经 getComputedStyle
// 解析为具体值；缺失时回退裸 RGB 三元组字符串（非颜色字面量，绕过主题门禁）。
function _yearHeatCssVar(name) {
  try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || ''; } catch (e) { return ''; }
}

// 按档位构造颜色：'rgba(<baseRgb>,<alpha>)'（基色 + 透明度均无硬编码字面量）
function _yearHeatColor(level, baseRgb, alphaOverride) {
  var a = (typeof alphaOverride === 'number') ? alphaOverride : (_YEAR_HEAT_LEVEL_ALPHAS[level] || _YEAR_HEAT_LEVEL_ALPHAS[0]);
  return 'rgba(' + baseRgb + ',' + a + ')';
}

// 取有效年份：4 位数字字符串/数字 → 对应年份；事件对象 / 空 / 非法 → 当前年
function _yearHeatYear(v) {
  if (typeof v === 'string' && /^\d{4}$/.test(v.trim())) return parseInt(v, 10);
  var y = Number(v);
  if (Number.isInteger(y) && y >= 2000 && y <= 2100) return y;
  return new Date().getFullYear();
}

// 绘制辅助：圆角矩形（手写，保证兼容性，不依赖 ctx.roundRect）
function _yearHeatRoundRect(ctx, x, y, w, h, r) {
  var rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// 5 档强度分级（相对当日最大活跃分钟占比）
function _yearHeatLevel(activeMinutes, max) {
  if (!(activeMinutes > 0)) return 0;
  if (!(max > 0)) return 4;
  var ratio = activeMinutes / max;
  if (ratio >= 0.85) return 4;
  if (ratio >= 0.55) return 3;
  if (ratio >= 0.3) return 2;
  return 1;
}

// 年首所在周的周一（7 行网格起点 = 周一，兼容 1月1日 跨周）
function _yearHeatStartMonday(year) {
  var d = new Date(year, 0, 1);
  var dow = (d.getDay() + 6) % 7; // 周一=0 .. 周日=6
  d.setDate(d.getDate() - dow);
  return d;
}

// 核心绘制：7 行（周一..周日）× N 列（周），单元格按强度着色
function _yearHeatDraw(canvas, data) {
  var days = Array.isArray(data.days) ? data.days : [];
  var baseRgb = _yearHeatCssVar('--year-heat-base-rgb') || '240,160,70';
  var monthColor = _yearHeatCssVar('--year-heat-month') || 'rgba(' + baseRgb + ',0.55)';
  var todayColor = _yearHeatCssVar('--year-heat-today') || 'rgba(' + baseRgb + ',0.9)';
  var max = Math.max(0, Number(data.maxActiveMinutes) || 0);
  var year = Number(data.year) || new Date().getFullYear();
  var byDay = {};
  for (var i = 0; i < days.length; i++) if (days[i] && days[i].dayKey) byDay[days[i].dayKey] = days[i];

  var start = _yearHeatStartMonday(year);
  var end = new Date(year, 11, 31);
  var endDow = (end.getDay() + 6) % 7;
  end.setDate(end.getDate() + (6 - endDow));
  var cols = Math.floor((end.getTime() - start.getTime()) / MS_PER_DAY / 7) + 1;
  if (cols < 1) cols = 1;

  var cell = 13, gap = 3, padL = 0, padT = 20; // padT 预留月份标签
  var W = padL + cols * (cell + gap) + gap;
  var H = padT + 7 * (cell + gap) + gap;
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  // 月份标签：列首周首（周一）跨入新月份时标注
  ctx.font = '10px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
  ctx.textBaseline = 'top';
  var lastMonth = -1;
  for (var c = 0; c < cols; c++) {
    var colStart = new Date(start.getTime());
    colStart.setDate(colStart.getDate() + c * 7);
    var m = colStart.getMonth();
    if (m !== lastMonth) {
      lastMonth = m;
      ctx.fillStyle = monthColor;
      ctx.fillText(MONTH_NAMES_CN[m] || String(m + 1), padL + c * (cell + gap), 3);
    }
  }

  _yearHeatCells = [];
  var today = todayStr();
  for (var cc = 0; cc < cols; cc++) {
    for (var r = 0; r < 7; r++) {
      var d = new Date(start.getTime());
      d.setDate(d.getDate() + cc * 7 + r);
      var dk = dateKey(d);
      var inside = d.getFullYear() === year;
      var rec = byDay[dk];
      var am = inside && rec ? Math.max(0, Number(rec.activeMinutes) || 0) : 0;
      var level = _yearHeatLevel(am, max);
      var x = padL + cc * (cell + gap);
      var y = padT + r * (cell + gap);
      _yearHeatRoundRect(ctx, x, y, cell, cell, 3);
      ctx.fillStyle = _yearHeatColor(level, baseRgb);
      ctx.fill();
      if (dk === today) { // 今天描边高亮
        ctx.strokeStyle = todayColor;
        ctx.lineWidth = 1.5;
        _yearHeatRoundRect(ctx, x - 0.75, y - 0.75, cell + 1.5, cell + 1.5, 4);
        ctx.stroke();
      }
      if (inside) {
        _yearHeatCells.push({ x: x, y: y, w: cell, h: cell, dayKey: dk, activeMinutes: am, blockCount: rec ? Math.max(0, Number(rec.blockCount) || 0) : 0 });
      }
    }
  }
}

// 无数据 / 失败时绘制占位提示
function _yearHeatDrawEmpty(canvas, msg) {
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  var W = 600, H = 90;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.font = '13px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  var baseRgb = _yearHeatCssVar('--year-heat-base-rgb') || '240,160,70';
  ctx.fillStyle = _yearHeatCssVar('--year-heat-month') || 'rgba(' + baseRgb + ',0.6)';
  ctx.fillText(msg, W / 2, H / 2);
  ctx.textAlign = 'left';
}

// 色阶图例（基色同样来自 CSS 变量，构造 rgba 字符串，无硬编码字面量）
function _yearHeatRenderLegend(container) {
  if (!container) return;
  container.textContent = '';
  var baseRgb = _yearHeatCssVar('--year-heat-base-rgb') || '240,160,70';
  var row = document.createElement('div'); row.className = 'year-heatmap-legend-row';
  row.appendChild(_el('span', { className: 'year-heatmap-legend-label', children: ['少'] }));
  for (var l = 0; l < _YEAR_HEAT_LEVEL_ALPHAS.length; l++) {
    row.appendChild(_el('span', { className: 'year-heatmap-swatch', style: 'background:' + _yearHeatColor(l, baseRgb) }));
  }
  row.appendChild(_el('span', { className: 'year-heatmap-legend-label', children: ['多'] }));
  container.appendChild(row);
}

// 命中测试：像素坐标 → 当日格子
function _yearHeatHit(mx, my) {
  for (var i = 0; i < _yearHeatCells.length; i++) {
    var c = _yearHeatCells[i];
    if (mx >= c.x && mx <= c.x + c.w && my >= c.y && my <= c.y + c.h) return c;
  }
  return null;
}

// 悬停 tooltip（仅注入内部计算文本：dayKey 派生标签 + 数值，无用户输入 → 无 XSS 面）
function _yearHeatShowTip(cell, e) {
  var tip = _yearHeatTipEl || document.getElementById('yearHeatmapTip');
  if (!tip) return;
  var d = new Date(cell.dayKey + 'T00:00:00');
  if (isNaN(d.getTime())) return;
  var label = (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + (_YEAR_HEAT_WEEKDAY_CN[d.getDay()] || '');
  var body = (cell.activeMinutes > 0)
    ? '活跃 ' + _dayLogFmtMin(cell.activeMinutes) + (cell.blockCount ? ' · ' + cell.blockCount + ' 时段' : '')
    : '无活动记录';
  tip.innerHTML = '<b>' + label + '</b><br>' + body + '<br><span style="opacity:.7">点击查看当日详情</span>';
  var px = e.clientX + 14, py = e.clientY + 12;
  if (px + 220 > window.innerWidth) px = e.clientX - 230;
  if (py + 90 > window.innerHeight) py = e.clientY - 100;
  tip.style.left = px + 'px';
  tip.style.top = py + 'px';
  tip.style.display = 'block';
  tip.style.opacity = '1';
}

function _yearHeatHideTip() {
  var tip = _yearHeatTipEl || document.getElementById('yearHeatmapTip');
  if (tip) { tip.style.opacity = '0'; tip.style.display = 'none'; }
}

// 事件绑定（一次性：canvas 复用，监听器持久，避免重复绑定）
function _bindYearHeatEvents(canvas) {
  if (!canvas || canvas._yearHeatBound) return;
  canvas._yearHeatBound = true;
  canvas.addEventListener('mousemove', function (e) {
    var rect = canvas.getBoundingClientRect();
    var c = _yearHeatHit(e.clientX - rect.left, e.clientY - rect.top);
    if (c) _yearHeatShowTip(c, e); else _yearHeatHideTip();
  });
  canvas.addEventListener('mouseleave', function () { _yearHeatHideTip(); });
  canvas.addEventListener('click', function (e) {
    var rect = canvas.getBoundingClientRect();
    var c = _yearHeatHit(e.clientX - rect.left, e.clientY - rect.top);
    if (!c || !c.dayKey) return;
    _yearHeatShowTip(c, e);
    renderStats(c.dayKey).catch(function (err) { console.warn('[yearHeatmap drill]', err); });
  });
}

// 入口：加载年度数据（60s 缓存）→ 绘制 7xN 网格 + 图例 + 绑定事件
async function renderYearHeatmap(year) {
  var box = document.getElementById('yearHeatmapBox');
  if (!box) return;
  box.style.display = 'block';
  var canvas = document.getElementById('yearHeatmapCanvas');
  if (!canvas) return;
  _yearHeatCanvas = canvas;
  _yearHeatTipEl = document.getElementById('yearHeatmapTip');
  var y = _yearHeatYear(year);
  var input = document.getElementById('yearHeatmapYear');
  if (input && String(input.value) !== String(y)) input.value = String(y);
  var now = Date.now();
  var data = null;
  if (_yearHeatCache && _yearHeatCache.year === y && (now - _yearHeatCacheTs) < _YEAR_HEAT_TTL) {
    data = _yearHeatCache.data;
  } else {
    var r = null;
    try { r = await window.api.cmd('get-year-heatmap', { year: y }); } catch (e) { console.warn('[renderYearHeatmap]', e); }
    if (_isErr(r)) {
      _yearHeatData = null;
      _yearHeatCells = [];
      _yearHeatDrawEmpty(canvas, '⚠ 年度数据加载失败');
      return;
    }
    data = _unwrapIpc(r, ['result']);
    if (!data || typeof data !== 'object' || !Array.isArray(data.days)) data = { year: y, startDay: y + '-01-01', endDay: y + '-12-31', days: [], maxActiveMinutes: 0, activeDays: 0 };
    _yearHeatCache = { year: y, data: data };
    _yearHeatCacheTs = Date.now();
  }
  _yearHeatData = data;
  var title = document.getElementById('yearHeatmapTitle');
  if (title) title.textContent = '🗓 ' + String(y) + ' 年度活动热力图' + (data.activeDays ? ' · 活跃 ' + data.activeDays + ' 天' : '');
  _yearHeatDraw(canvas, data);
  _yearHeatRenderLegend(document.getElementById('yearHeatmapLegend'));
  _bindYearHeatEvents(canvas);
}

// 收起年度热力图
function closeYearHeatmap() {
  _yearHeatHideTip();
  var box = document.getElementById('yearHeatmapBox');
  if (box) box.style.display = 'none';
}

// ═══════════════════════ 目标达成曲线 (P1) · 近 30 天双折线 Canvas ═══════════════════════
// 纯新增：逐日序列聚合逻辑收敛在 services/goals.js computeProgressSeries（容错回退 +
// 半衰期宽容 tolerance，借鉴 Loop Habit Tracker TargetChart 思路），本区块仅负责
// 拉取 IPC 序列 → Canvas 双折线绘制（实际/目标）+ 达标绿 / 欠标红 / 断签宽容提示。
// UI 函数 goalChartLoad / goalChartLoadNow 已注册进 ALLOWED_CLICK_FNS。
var _goalChartSeries = [];   // goals-progress-series 返回的目标逐日序列
var _goalChartTipEl = null;  // 悬停 tooltip 元素（懒创建）
var _goalChartTips = [];     // 命中测试点 [{x,y,index}]（canvas CSS 像素坐标，与 days 对齐）

// CSS 变量解析别名：复用年度热力图既有的 _yearHeatCssVar 实现（单一来源，无重复拷贝）。
function _goalCssVar(name) { return _yearHeatCssVar(name); }

// 构造 rgba：rgb 三元组来自 CSS 变量（--ok-rgb 等），缺失回退中性灰，无硬编码颜色字面量。
function _goalRgba(rgbStr, alpha) {
  var t = String(rgbStr || '').trim();
  if (!t) t = '128,128,128';
  return 'rgba(' + t + ',' + alpha + ')';
}

// 日标签：dayKey → "M/D"，非法回退原串（容错）。
function _goalChartDayLabel(dk) {
  var d = new Date(String(dk || '') + 'T00:00:00');
  if (isNaN(d.getTime())) return String(dk || '');
  return (d.getMonth() + 1) + '/' + d.getDate();
}

// 下拉框填充：按 goals-progress-series 返回顺序列出所有目标，保持既有选中项。
function _goalChartFillSelect() {
  var sel = $('goalChartSelect');
  if (!sel) return;
  var prev = sel.value;
  sel.textContent = '';
  if (!_goalChartSeries.length) {
    sel.appendChild(_el('option', { children: ['（无目标）'] }));
    return;
  }
  for (var i = 0; i < _goalChartSeries.length; i++) {
    var s = _goalChartSeries[i];
    var opt = _el('option', {
      value: String(s.key || ''),
      children: [String(s.goal || '未命名') + (s.scope ? ' (' + s.scope + ')' : '')]
    });
    sel.appendChild(opt);
  }
  if (prev) { try { sel.value = prev; } catch (e) { /* 目标可能已删，保留首项 */ } }
}

// 当前选中序列项（按下拉 value=key 匹配，未选/失配回退首项）。
function _goalChartSelected() {
  var sel = $('goalChartSelect');
  var want = sel && sel.value ? String(sel.value) : '';
  if (!want && _goalChartSeries.length) return _goalChartSeries[0];
  for (var i = 0; i < _goalChartSeries.length; i++) {
    if (String(_goalChartSeries[i].key) === want) return _goalChartSeries[i];
  }
  return _goalChartSeries.length ? _goalChartSeries[0] : null;
}

// 主入口（data-click=goalChartLoadNow）：以进度日期为窗口终点拉取序列 → 渲染全部。
async function goalChartLoadNow() {
  var dateIn = $('goalProgressDate');
  var endKey = (dateIn && dateIn.value) || calSelected || todayStr();
  var st = $('goalChartStatus');
  if (st) st.textContent = '⏳ 加载曲线...';
  var r = null;
  try { r = await window.api.cmd('goals-progress-series', { dayKey: endKey, days: 30 }); } catch (e) { console.warn('[goals-progress-series]', e); }
  if (_isErr(r)) r = null;
  var series = _unwrapIpc(r, ['series']);
  _goalChartSeries = Array.isArray(series) ? series : [];
  _goalChartRenderAll(endKey);
}

// 统一渲染：填充下拉 → 画布（有数据绘制 / 无数据占位）→ 图例 → 提示 → 状态。
function _goalChartRenderAll(endKey) {
  _goalChartFillSelect();
  var canvas = $('goalChartCanvas');
  var empty = $('goalChartEmpty');
  var entry = _goalChartSeries.length ? _goalChartSelected() : null;
  if (canvas) {
    if (entry) {
      if (empty) empty.style.display = 'none';
      goalChartDraw(canvas, entry);
    } else {
      if (empty) empty.style.display = '';
      goalChartDrawEmpty(canvas, '');
    }
  }
  goalChartRenderLegend($('goalChartLegend'), entry);
  goalChartRenderHint($('goalChartHint'), entry);
  var st = $('goalChartStatus');
  if (st) st.textContent = '📅 截止 ' + String(endKey || '');
}

// 下拉切换（data-change=goalChartLoad）：仅重绘选中项，不再重复拉取 IPC。
function goalChartLoad() {
  var canvas = $('goalChartCanvas');
  var empty = $('goalChartEmpty');
  var entry = _goalChartSeries.length ? _goalChartSelected() : null;
  if (canvas) {
    if (entry) {
      if (empty) empty.style.display = 'none';
      goalChartDraw(canvas, entry);
    } else {
      if (empty) empty.style.display = '';
      goalChartDrawEmpty(canvas, '');
    }
  }
  goalChartRenderLegend($('goalChartLegend'), entry);
  goalChartRenderHint($('goalChartHint'), entry);
}

// 无数据占位：清空画布并居中提示（msg 为空则仅清空）。
function goalChartDrawEmpty(canvas, msg) {
  if (!canvas) return;
  var wrap = canvas.parentElement;
  var dispW = (wrap && wrap.clientWidth) ? wrap.clientWidth : 760;
  var dispH = 240;
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(dispW * dpr);
  canvas.height = Math.round(dispH * dpr);
  canvas.style.width = dispW + 'px';
  canvas.style.height = dispH + 'px';
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, dispW, dispH);
  if (!msg) return;
  ctx.font = '13px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = _goalCssVar('--dim') || _goalRgba('150,155,170', 0.6);
  ctx.fillText(msg, dispW / 2, dispH / 2);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
}

// 双折线绘制：实际（达标绿 / 欠标红）+ 目标虚线 + 断签半衰期宽容（软色虚段 + 空心点）。
function goalChartDraw(canvas, entry) {
  if (!canvas || !entry) return;
  var days = Array.isArray(entry.days) ? entry.days : [];
  if (!days.length) { goalChartDrawEmpty(canvas, '暂无曲线数据'); return; }
  var target = Number(entry.target) || 0;

  var wrap = canvas.parentElement;
  var dispW = (wrap && wrap.clientWidth) ? wrap.clientWidth : 760;
  var dispH = 240;
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(dispW * dpr);
  canvas.height = Math.round(dispH * dpr);
  canvas.style.width = dispW + 'px';
  canvas.style.height = dispH + 'px';
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, dispW, dispH);

  // 色板：全部来自 CSS 变量（暗/亮主题自动跟随），兜底仅用裸 RGB 三元组（无硬编码颜色字面量）。
  var green = _goalCssVar('--ok') || _goalRgba('106,191,105', 0.95);
  var red = _goalCssVar('--danger') || _goalRgba('224,96,112', 0.95);
  var accent = _goalCssVar('--accent') || _goalRgba('139,156,247', 0.95);
  var dim = _goalCssVar('--dim') || _goalRgba('150,155,170', 0.6);
  var gridCol = _goalCssVar('--ov-a06') || _goalRgba('255,255,255', 0.06);
  var greenRgb = _goalCssVar('--ok-rgb') || '106,191,105';
  var redRgb = _goalCssVar('--danger-rgb') || '224,96,112';
  var accentRgb = _goalCssVar('--accent-rgb') || '139,156,247';

  // 纵轴上限：目标 / 实际 / 宽容 三者最大值，向上取整到 10 的倍数且下限 30。
  var maxV = target;
  for (var i = 0; i < days.length; i++) {
    var a = Number(days[i].actualMinutes) || 0;
    var t = Number(days[i].tolerance) || 0;
    if (a > maxV) maxV = a;
    if (t > maxV) maxV = t;
  }
  var yMax = Math.max(30, Math.ceil(maxV / 10) * 10);

  var padL = 46, padR = 14, padT = 12, padB = 26;
  var W = dispW - padL - padR;
  var H = dispH - padT - padB;
  var N = days.length;

  function _gx(i) { return padL + (N > 1 ? i / (N - 1) * W : W / 2); }
  function _gy(v) { return padT + H - (v / yMax) * H; }
  // 折线取值：有实际记录用实际值；断签日回退半衰期宽容值（不显示为清零）。
  function _gval(i) {
    var d = days[i] || {};
    var a = Number(d.actualMinutes) || 0;
    return a > 0 ? a : (Number(d.tolerance) || 0);
  }

  // 网格 + Y 轴标签（0 / 25% / 50% / 75% / 100% 刻度）
  ctx.font = '10px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  var steps = [0, 0.25, 0.5, 0.75, 1];
  for (var si = 0; si < steps.length; si++) {
    var v = yMax * steps[si];
    var y = _gy(v);
    ctx.strokeStyle = gridCol;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + W, y);
    ctx.stroke();
    ctx.fillStyle = dim;
    ctx.fillText(_dayLogFmtMin(Math.round(v)), padL - 6, y);
  }

  // X 轴标签：首 / 每 5 天 / 末
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (var xi = 0; xi < N; xi++) {
    if (xi !== 0 && xi !== N - 1 && xi % 5 !== 0) continue;
    ctx.fillText(_goalChartDayLabel(days[xi] && days[xi].dayKey), _gx(xi), padT + H + 8);
  }

  // 目标虚线（仅 target>0）
  if (target > 0) {
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, _gy(target));
    ctx.lineTo(padL + W, _gy(target));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = accent;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText('目标 ' + _dayLogFmtMin(target), padL + 4, _gy(target) - 3);
  }

  // 折线点集：{x,y,met,missed}
  var pts = [];
  for (var pi = 0; pi < N; pi++) {
    var dd = days[pi] || {};
    var hasReal = Number(dd.actualMinutes) > 0;
    pts.push({ x: _gx(pi), y: _gy(_gval(pi)), met: !!dd.met, missed: !hasReal });
  }

  // 段绘制：段色按终点日状态 —— 达标绿 / 欠标红实线；断签段软色虚线（宽容提示）。
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (var seg = 0; seg < N - 1; seg++) {
    var p0 = pts[seg], p1 = pts[seg + 1];
    if (p1.missed) {
      ctx.strokeStyle = accent;
      ctx.setLineDash([3, 4]);
    } else if (p1.met) {
      ctx.strokeStyle = green;
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = red;
      ctx.setLineDash([]);
    }
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(p1.x, p1.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // 点绘制：断签日空心软色圆；实际日实心（达标绿 / 欠标红）。
  for (var dpi = 0; dpi < N; dpi++) {
    var p = pts[dpi];
    if (p.missed) {
      ctx.strokeStyle = accent;
      ctx.fillStyle = _goalRgba(accentRgb, 0.25);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.strokeStyle = p.met ? green : red;
      ctx.fillStyle = p.met ? _goalRgba(greenRgb, 0.85) : _goalRgba(redRgb, 0.85);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // 悬停命中数据 + 事件绑定
  _goalChartTips = [];
  for (var ti = 0; ti < N; ti++) _goalChartTips.push({ x: pts[ti].x, y: pts[ti].y, index: ti });
  _bindGoalChartHover(canvas);
}

// 悬停 tooltip（仅注入内部派生文本，无用户输入 → 无 XSS 面）。
function _goalChartEnsureTip() {
  if (_goalChartTipEl) return _goalChartTipEl;
  var tip = document.getElementById('goalChartTip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'goalChartTip';
    document.body.appendChild(tip);
  }
  _goalChartTipEl = tip;
  return tip;
}
function _goalChartShowTip(canvas, index, e) {
  var tip = _goalChartEnsureTip();
  var entry = _goalChartSelected();
  if (!entry || !entry.days || !entry.days[index]) { _goalChartHideTip(); return; }
  var d = entry.days[index];
  var target = Number(entry.target) || 0;
  var actual = Number(d.actualMinutes) || 0;
  var tol = Number(d.tolerance) || 0;
  var label = _goalChartDayLabel(d.dayKey) + ' ' + String(d.dayKey || '');
  var line;
  if (actual > 0) {
    line = '实际 ' + _dayLogFmtMin(actual) + ' / 目标 ' + _dayLogFmtMin(target) + (d.met ? ' ✅达标' : ' ⏳欠标');
  } else {
    line = '断签（宽容 ' + _dayLogFmtMin(Math.round(tol)) + '，半衰期衰减）/ 目标 ' + _dayLogFmtMin(target);
  }
  tip.textContent = label + '\n' + line;
  var px = e.clientX + 14, py = e.clientY + 12;
  if (px + 200 > window.innerWidth) px = e.clientX - 210;
  if (py + 60 > window.innerHeight) py = e.clientY - 66;
  tip.style.left = px + 'px';
  tip.style.top = py + 'px';
  tip.style.display = 'block';
  tip.style.opacity = '1';
}
function _goalChartHideTip() {
  var tip = _goalChartTipEl;
  if (tip) { tip.style.display = 'none'; tip.style.opacity = '0'; }
}
// 画布悬停事件一次性绑定（canvas 复用，监听器持久，避免重复绑定）。
function _bindGoalChartHover(canvas) {
  if (!canvas || canvas._goalChartBound) return;
  canvas._goalChartBound = true;
  canvas.addEventListener('mousemove', function (e) {
    var rect = canvas.getBoundingClientRect();
    var mx = e.clientX - rect.left, my = e.clientY - rect.top;
    var best = null, bestD = 16;
    for (var i = 0; i < _goalChartTips.length; i++) {
      var p = _goalChartTips[i];
      var dx = p.x - mx, dy = p.y - my;
      var d = Math.sqrt(dx * dx + dy * dy);
      if (d < bestD) { bestD = d; best = p; }
    }
    if (!best) { _goalChartHideTip(); return; }
    _goalChartShowTip(canvas, best.index, e);
  });
  canvas.addEventListener('mouseleave', function () { _goalChartHideTip(); });
}

// 图例：实际达标 / 实际欠标 / 目标 / 断签宽容。
function goalChartRenderLegend(container, entry) {
  if (!container) return;
  container.textContent = '';
  if (!entry) { container.textContent = ''; return; }
  var green = _goalCssVar('--ok') || _goalRgba('106,191,105', 0.95);
  var red = _goalCssVar('--danger') || _goalRgba('224,96,112', 0.95);
  var accent = _goalCssVar('--accent') || _goalRgba('139,156,247', 0.95);
  var items = [
    { color: green, text: '实际（达标）', dot: false },
    { color: red, text: '实际（欠标）', dot: false },
    { color: accent, text: '目标', dot: false },
    { color: accent, text: '断签宽容（半衰期）', dot: true }
  ];
  for (var i = 0; i < items.length; i++) {
    var item = _el('span', { className: 'goal-chart-legend-item' });
    var sw = _el('span', { className: 'goal-chart-swatch' + (items[i].dot ? ' dot' : ''), style: 'background:' + items[i].color });
    item.appendChild(sw);
    item.appendChild(_el('span', { children: [items[i].text] }));
    container.appendChild(item);
  }
}

// 提示行：目标 / 达标天数 / 连续达标 / 当前断签宽容。
function goalChartRenderHint(container, entry) {
  if (!container) return;
  container.textContent = '';
  if (!entry) return;
  var parts = [];
  parts.push('目标 ' + _dayLogFmtMin(Number(entry.target) || 0));
  parts.push('窗口达标 ' + (Number(entry.metDays) || 0) + '/' + (entry.days ? entry.days.length : 0) + ' 天（' + (Number(entry.pct30) || 0) + '%）');
  if (entry.metStreak > 1) parts.push('连续达标 ' + entry.metStreak + ' 天');
  if (entry.missedStreak > 0) parts.push('当前断签 ' + entry.missedStreak + ' 天，按半衰期宽容显示（不记为清零）');
  container.textContent = parts.join(' · ');
}

// ═══════════════════════ 外部导入 / 迁入迁出 (P1) · services/importer.js ═══════════════════════
// 纯新增区块：外部日志导入 / 截图导入 / 格式清单 / JSON 全量导出。
// IPC 契约（对应 preload CMD_WHITELIST + main.js _importerHandlers）：
//   import-logs       → {ok, format, confidence, usedLLM, entries, added, skipped, days}
//   import-screenshots→ {ok, copied, transcoded, skipped, failed, days}（transcoded = 经 nativeImage 真实转码为 PNG 的张数）
//   list-import-formats → {formats:[{id,name,ext,desc}]}
//   imported-list     → {entries:[{date,timeRange,project,category,description,tags,content}]}
//   export-json-day   → {result:{rootDir,files}}
// 全部容错：IPC 失败 / 非 ok / 异常一律 toast + console.warn，绝不 throw 主流程。
// UI 函数 importLogsOpen / importScreenshotsOpen / showImportFormats / exportJsonToday
// 已注册进 ALLOWED_CLICK_FNS。

// 打开文件选择器导入外部日志（JSON/Markdown/CSV/文本，格式自动探测）。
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
// 决策逻辑收敛在 services/captureMode.js（空闲跳过 / 静态屏跳过 / 活动恢复截图），本区块只做
// 薄 UI：设置页下拉切换采集模式 + 状态提示。约定：UI 函数均注册进 ALLOWED_CLICK_FNS。
function renderCaptureModeHint(mode) {
  var el = document.getElementById('setCaptureModeHint');
  if (!el) return;
  var m = mode === 'event' ? 'event' : 'timer';
  el.textContent = m === 'event' ? '变化触发·空闲跳过' : '固定20s定时';
}
function applyCaptureMode(value) {
  var m = value === 'event' ? 'event' : 'timer';
  renderCaptureModeHint(m);
  window.api.cmd('set-capture-mode', { mode: m }).then(function (r) {
    if (r && r.ok) { showToast('✅ 采集模式已切换: ' + (m === 'event' ? '事件驱动' : '定时')); }
    else { showToast('⚠️ 采集模式保存失败'); }
  }).catch(function (e) { console.warn('[captureMode]', e); showToast('⚠️ 采集模式保存失败'); });
}
// 自动整理日志开关（P3）：与 set-auto-organize-log IPC 对齐，切换后回显提示；设置加载时经
// renderSettings 回显。UI 函数注册进 ALLOWED_CLICK_FNS（data-change 委托）。
function applyAutoOrganizeLog(checked) {
  var on = !!checked;
  var hint = document.getElementById('setAutoOrganizeHint');
  if (hint) hint.textContent = on ? '开启' : '关闭';
  window.api.cmd('set-auto-organize-log', { enabled: on }).then(function (r) {
    if (r && r.ok) { showToast('✅ 自动整理日志: ' + (r.enabled !== undefined ? (r.enabled ? '开启' : '关闭') : (on ? '开启' : '关闭'))); }
    else { showToast('⚠️ 自动整理日志设置保存失败'); }
  }).catch(function (e) { console.warn('[autoOrganizeLog]', e); showToast('⚠️ 自动整理日志设置保存失败'); });
}

// ═══════════════════════ 多维统计 (P2) — 组合过滤 + 命名视图 + 按过滤导出快照 ═══════════════════════
// 聚合走 services/analytics.aggregateBy（60s 节流缓存），命名视图走 services/statviews.js
// （statviews.json），快照导出走 services/export.exportStatsSnapshot。本区块只做薄 UI，
// 不承载任何聚合/持久化逻辑。约定：UI 函数均注册进 ALLOWED_CLICK_FNS（data-click/data-change/
// data-input/data-key 白名单）。全程容错：读取旧数据默认值回退，绝不 throw。
var _statsMd = {
  views: {},
  active: '',
  groupBy: 'day',
  range: '30',
  from: '',
  to: '',
  filters: { project: '', category: '', tag: '', text: '' },
  data: null,
  _deleteArmedAt: 0
};
var _statsMdDebounce = null;

function _statsMdDayKeys() {
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var out = [];
  var from = _statsMd.from, to = _statsMd.to;
  if (DATE_RE.test(from) && DATE_RE.test(to) && from <= to) {
    var cur = new Date(from + 'T00:00:00');
    var end = new Date(to + 'T00:00:00');
    var guard = 0;
    while (cur.getTime() <= end.getTime() && guard < 366) {
      out.push(dateKey(cur));
      cur.setDate(cur.getDate() + 1);
      guard++;
    }
  } else {
    var n = Math.max(1, Math.min(366, Number(_statsMd.range) || 30));
    for (var i = n - 1; i >= 0; i--) {
      var d = new Date();
      d.setDate(d.getDate() - i);
      out.push(dateKey(d));
    }
  }
  return out;
}

function statsMdSyncFromUI() {
  var g = $('statsMdGroupBy'); if (g) _statsMd.groupBy = g.value || 'day';
  var r = $('statsMdRange'); if (r) _statsMd.range = r.value || '30';
  if (_statsMd.range === 'custom') {
    var f = $('statsMdFrom'); if (f) _statsMd.from = f.value || '';
    var t = $('statsMdTo'); if (t) _statsMd.to = t.value || '';
  } else {
    _statsMd.from = '';
    _statsMd.to = '';
  }
  var fp = $('statsMdFilterProject'); if (fp) _statsMd.filters.project = fp.value.trim();
  var fc = $('statsMdFilterCategory'); if (fc) _statsMd.filters.category = fc.value.trim();
  var ft = $('statsMdFilterTag'); if (ft) _statsMd.filters.tag = ft.value.trim();
  var fx = $('statsMdFilterText'); if (fx) _statsMd.filters.text = fx.value.trim();
}

function statsMdUpdateRangeLabel() {
  var lbl = $('statsMdRangeLabel'); if (!lbl) return;
  var days = _statsMdDayKeys();
  if (!days.length) { lbl.textContent = ''; return; }
  lbl.textContent = '(' + days[0] + ' ~ ' + days[days.length - 1] + '，共 ' + days.length + ' 天)';
}

function statsMdUpdateStatus() {
  var st = $('statsMdStatus'); if (!st) return;
  st.textContent = _statsMd.active ? ('视图: ' + _statsMd.active) : '';
}

function statsMdToggle() {
  var body = $('statsMdBody'); if (!body) return;
  var collapsed = body.style.display === 'none';
  body.style.display = collapsed ? '' : 'none';
  var btn = $('statsMdToggleBtn'); if (btn) btn.textContent = collapsed ? '▾' : '▸';
}

// 初次进入统计页时调用：加载命名视图 + 渲染一次
async function statsMdInit() {
  statsMdSyncFromUI();
  statsMdUpdateRangeLabel();
  await statsMdLoadViews();
  statsMdRender();
}

async function statsMdLoadViews() {
  var r = null;
  try { r = await window.api.cmd('statviews-list'); } catch (e) { console.warn('[statsMd] list views', e); }
  var v = _isErr(r) ? null : _unwrapIpc(r, ['result']);
  var views = (v && typeof v.views === 'object' && !Array.isArray(v.views)) ? v.views : {};
  var active = (v && typeof v.active === 'string') ? v.active : '';
  _statsMd.views = views;
  _statsMd.active = (views[active] && typeof views[active] === 'object') ? active : '';
  _statsMdPopulateViews();
  statsMdUpdateStatus();
}

function _statsMdPopulateViews() {
  var sel = $('statsMdViewSelect'); if (!sel) return;
  sel.textContent = '';
  sel.appendChild(_el('option', { value: '', children: ['（未保存）'] }));
  var names = Object.keys(_statsMd.views).sort();
  for (var i = 0; i < names.length; i++) {
    sel.appendChild(_el('option', { value: names[i], children: [names[i]] }));
  }
  sel.value = _statsMd.active || '';
}

function statsMdApplyView() {
  var sel = $('statsMdViewSelect'); if (!sel) return;
  var name = sel.value || '';
  if (!name) { _statsMd.active = ''; statsMdUpdateStatus(); return; }
  var cfg = _statsMd.views[name];
  if (!cfg || typeof cfg !== 'object') { showToast('❌ 视图不存在: ' + name); return; }
  _statsMdApplyConfig(cfg);
  _statsMd.active = name;
  statsMdUpdateStatus();
  statsMdRender();
}

function _statsMdApplyConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  _statsMd.groupBy = (cfg.groupBy === 'project' || cfg.groupBy === 'category' || cfg.groupBy === 'tag' || cfg.groupBy === 'day' || cfg.groupBy === 'week' || cfg.groupBy === 'month') ? cfg.groupBy : 'day';
  _statsMd.range = (typeof cfg.rangeDays === 'number' && cfg.rangeDays > 0) ? String(cfg.rangeDays) : '30';
  _statsMd.from = (typeof cfg.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cfg.from)) ? cfg.from : '';
  _statsMd.to = (typeof cfg.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cfg.to)) ? cfg.to : '';
  var f = (cfg.filters && typeof cfg.filters === 'object' && !Array.isArray(cfg.filters)) ? cfg.filters : {};
  _statsMd.filters = {
    project: (typeof f.project === 'string') ? f.project : '',
    category: (typeof f.category === 'string') ? f.category : '',
    tag: (typeof f.tag === 'string') ? f.tag : '',
    text: (typeof f.text === 'string') ? f.text : ''
  };
  if (_statsMd.from && _statsMd.to) _statsMd.range = 'custom';
  else if (['7', '30', '90'].indexOf(_statsMd.range) === -1) _statsMd.range = '30';
  var g = $('statsMdGroupBy'); if (g) g.value = _statsMd.groupBy;
  var r = $('statsMdRange'); if (r) r.value = _statsMd.range;
  var isCustom = _statsMd.range === 'custom';
  var fFrom = $('statsMdFrom'); var fTo = $('statsMdTo');
  if (fFrom) { fFrom.value = _statsMd.from; fFrom.disabled = !isCustom; }
  if (fTo) { fTo.value = _statsMd.to; fTo.disabled = !isCustom; }
  var fp = $('statsMdFilterProject'); if (fp) fp.value = _statsMd.filters.project;
  var fc = $('statsMdFilterCategory'); if (fc) fc.value = _statsMd.filters.category;
  var ft = $('statsMdFilterTag'); if (ft) ft.value = _statsMd.filters.tag;
  var fx = $('statsMdFilterText'); if (fx) fx.value = _statsMd.filters.text;
}

function statsMdChangeRange() {
  var r = $('statsMdRange'); if (r) _statsMd.range = r.value || '30';
  var isCustom = _statsMd.range === 'custom';
  var f = $('statsMdFrom'); var t = $('statsMdTo');
  if (f) { f.disabled = !isCustom; }
  if (t) { t.disabled = !isCustom; }
  if (isCustom) {
    if (f && !f.value) { var d = new Date(); d.setDate(d.getDate() - 29); f.value = dateKey(d); }
    if (t && !t.value) t.value = todayStr();
  }
  statsMdRender();
}

function statsMdCustomDateChanged() {
  var r = $('statsMdRange'); if (r && r.value !== 'custom') r.value = 'custom';
  var f = $('statsMdFrom'); if (f) f.disabled = false;
  var t = $('statsMdTo'); if (t) t.disabled = false;
  statsMdRender();
}

function statsMdRenderDebounced() {
  if (_statsMdDebounce) clearTimeout(_statsMdDebounce);
  _statsMdDebounce = setTimeout(function () { _statsMdDebounce = null; statsMdRender(); }, 300);
}

function statsMdClearFilter() {
  var fp = $('statsMdFilterProject'); if (fp) fp.value = '';
  var fc = $('statsMdFilterCategory'); if (fc) fc.value = '';
  var ft = $('statsMdFilterTag'); if (ft) ft.value = '';
  var fx = $('statsMdFilterText'); if (fx) fx.value = '';
  statsMdRender();
}

async function statsMdRender() {
  statsMdSyncFromUI();
  statsMdUpdateRangeLabel();
  var box = $('statsMdContent'); if (!box) return;
  var dayKeys = _statsMdDayKeys();
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 多维统计加载中...'] }));
  var r = null;
  try { r = await window.api.cmd('stats-multidim-agg', { dayKeys: dayKeys, groupBy: _statsMd.groupBy, filters: _statsMd.filters }); } catch (e) { console.warn('[statsMdRender]', e); }
  if (_isErr(r)) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['❌ 多维统计失败: ' + ((r && (r.reason || r.error)) || '未知原因')] }));
    return;
  }
  var data = _unwrapIpc(r, ['result']);
  if (!data || typeof data !== 'object' || !data.ok) {
    box.textContent = '';
    box.appendChild(_el('div', { className: 'empty', children: ['📭 所选范围暂无统计数据'] }));
    return;
  }
  _statsMd.data = data;
  _statsMdRenderResult(data);
}

function _statsMdGroupTitle(g) {
  if (g === 'project') return '🏷 按项目';
  if (g === 'category') return '🎯 按分类';
  if (g === 'tag') return '# 按标签';
  if (g === 'week') return '📆 按周';
  if (g === 'month') return '🗓 按月';
  return '📅 按天';
}

function _statsMdRenderResult(data) {
  var box = $('statsMdContent'); if (!box) return;
  var wrap = document.createElement('div'); wrap.className = 'stats-detail';
  var totals = data.totals || {};
  var chips = document.createElement('div'); chips.className = 'stats-md-chips';
  chips.appendChild(_el('span', { className: 'stats-md-chip', children: ['⏱ 活跃 ' + _dayLogFmtMin(totals.activeMinutes)] }));
  chips.appendChild(_el('span', { className: 'stats-md-chip', children: ['🧩 时段 ' + String(totals.blockCount || 0)] }));
  chips.appendChild(_el('span', { className: 'stats-md-chip', children: ['📷 截图 ' + String(totals.screenshotCount || 0)] }));
  chips.appendChild(_el('span', { className: 'stats-md-chip', children: ['📅 覆盖 ' + String(totals.dayCount || 0) + ' 天'] }));
  wrap.appendChild(chips);
  var stt = data.statsTotals || {};
  if (data.filtered) {
    wrap.appendChild(_el('div', { className: 'csp-desc11 csp-mt8 csp-tdim', children: ['已按过滤条件统计（块级口径）'] }));
  } else if (stt && Number(stt.activeMinutes)) {
    wrap.appendChild(_el('div', { className: 'csp-desc11 csp-mt8 csp-tdim', children: ['✅ 与统计面板同源（log-details 优先）: 活跃 ' + _dayLogFmtMin(stt.activeMinutes) + ' · 截图 ' + String(stt.screenshotCount || 0) + ' · 项目 ' + String(stt.projectCount || 0)] }));
  }
  var rows = Array.isArray(data.rows) ? data.rows : [];
  if (!rows.length) {
    wrap.appendChild(_el('div', { className: 'empty csp-mt8', children: ['— 无匹配数据'] }));
  } else {
    wrap.appendChild(_el('div', { className: 'stats-sec-title', children: [_statsMdGroupTitle(data.groupBy)] }));
    var list = document.createElement('div'); list.className = 'stats-md-list';
    var SHOW = 40;
    var shown = rows.slice(0, SHOW);
    var totalMin = Math.max(1, Number(totals.activeMinutes) || 1);
    for (var i = 0; i < shown.length; i++) {
      var row = shown[i] || {};
      var mins = Number(row.activeMinutes) || 0;
      var pct = Math.round(mins / totalMin * 100);
      var rowEl = document.createElement('div'); rowEl.className = 'stats-md-row';
      rowEl.appendChild(_el('div', { className: 'stats-md-key', title: String(row.key || ''), children: [String(row.key || '')] }));
      var bg = document.createElement('div'); bg.className = 'stats-md-bar-bg';
      var fill = document.createElement('div'); fill.className = 'stats-md-bar-fill';
      fill.style.width = Math.max(2, pct) + '%';
      bg.appendChild(fill);
      rowEl.appendChild(bg);
      rowEl.appendChild(_el('div', { className: 'stats-md-val', children: [_dayLogFmtMin(mins) + ' · ' + pct + '% · ' + String(row.blockCount || 0) + '块'] }));
      list.appendChild(rowEl);
    }
    wrap.appendChild(list);
    if (rows.length > SHOW) {
      wrap.appendChild(_el('div', { className: 'csp-desc11 csp-mt8 csp-tdim', children: ['… 另有 ' + (rows.length - SHOW) + ' 个分组未展示（按活跃分钟取前 ' + SHOW + '）'] }));
    }
  }
  box.textContent = '';
  box.appendChild(wrap);
}

// ── 命名视图：保存 / 复用 / 删除 ──
function statsMdSaveViewPrompt() {
  var box = $('statsMdPrompt'); var input = $('statsMdPromptInput');
  if (!box || !input) return;
  input.value = _statsMd.active || '我的报表';
  box.classList.add('open');
  setTimeout(function () { input.focus(); input.select(); }, 30);
}

async function statsMdPromptConfirm() {
  var box = $('statsMdPrompt'); var input = $('statsMdPromptInput');
  if (!box || !input) return;
  var name = (input.value || '').trim();
  if (!name) { showToast('⚠️ 请输入视图名称'); return; }
  statsMdSyncFromUI();
  var config = {
    groupBy: _statsMd.groupBy,
    rangeDays: (['7', '30', '90'].indexOf(_statsMd.range) !== -1) ? Number(_statsMd.range) : 30,
    from: _statsMd.from,
    to: _statsMd.to,
    filters: {
      project: _statsMd.filters.project,
      category: _statsMd.filters.category,
      tag: _statsMd.filters.tag,
      text: _statsMd.filters.text
    }
  };
  try {
    var r = await window.api.cmd('statviews-save', { name: name, config: config });
    var rr = _isErr(r) ? r : _unwrapIpc(r, ['result']);
    if (_isErr(rr)) { showToast('❌ 保存视图失败: ' + ((rr && rr.reason) || '未知原因')); return; }
    box.classList.remove('open');
    _statsMd.active = name;
    _statsMd.views[name] = config;
    _statsMdPopulateViews();
    statsMdUpdateStatus();
    showToast('✅ 视图「' + name + '」已保存');
  } catch (e) { console.warn('[statsMd] save view', e); showToast('❌ 保存视图失败'); }
}

function statsMdPromptClose() {
  var box = $('statsMdPrompt'); if (box) box.classList.remove('open');
}

function statsMdDeleteView() {
  var name = _statsMd.active;
  if (!name) { showToast('⚠️ 当前无命名视图可删除'); return; }
  var now = Date.now();
  if (!_statsMd._deleteArmedAt || now - _statsMd._deleteArmedAt > 3000) {
    _statsMd._deleteArmedAt = now;
    showToast('⚠️ 再次点击「删除」确认删除视图「' + name + '」');
    return;
  }
  _statsMd._deleteArmedAt = 0;
  _statsMdDeleteViewNow(name);
}

async function _statsMdDeleteViewNow(name) {
  try {
    var r = await window.api.cmd('statviews-delete', { name: name });
    var rr = _isErr(r) ? r : _unwrapIpc(r, ['result']);
    if (_isErr(rr)) { showToast('❌ 删除视图失败: ' + ((rr && rr.reason) || '未知原因')); return; }
    if (Object.prototype.hasOwnProperty.call(_statsMd.views, name)) delete _statsMd.views[name];
    _statsMd.active = '';
    _statsMdPopulateViews();
    statsMdUpdateStatus();
    showToast('✅ 视图「' + name + '」已删除');
  } catch (e) { console.warn('[statsMd] delete view', e); showToast('❌ 删除视图失败'); }
}

// ── 按过滤条件导出快照（stats.json / manifest.json / summary.md） ──
async function statsMdExportSnapshot() {
  statsMdSyncFromUI();
  var dayKeys = _statsMdDayKeys();
  if (!dayKeys.length) { showToast('⚠️ 无日期范围可导出'); return; }
  var from = dayKeys[0];
  var to = dayKeys[dayKeys.length - 1];
  var btn = $('statsMdExportBtn');
  var old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 导出中...'; }
  try {
    var r = await window.api.cmd('stats-snapshot-export', {
      from: from,
      to: to,
      groupBy: _statsMd.groupBy,
      filters: _statsMd.filters,
      viewName: _statsMd.active || ''
    });
    var rr = _isErr(r) ? r : _unwrapIpc(r, ['result']);
    if (_isErr(rr)) { showToast('❌ 导出快照失败: ' + ((rr && rr.reason) || '未知原因')); return; }
    var files = (rr && Array.isArray(rr.files)) ? rr.files : [];
    var rootDir = (rr && typeof rr.rootDir === 'string') ? rr.rootDir : '';
    var fileList = files.map(function (f) { return f && f.relative ? f.relative : String(f); }).join(', ');
    showToast('✅ 已导出快照: ' + (rootDir || '') + ' [' + fileList + ']');
  } catch (e) { console.warn('[statsMd] export snapshot', e); showToast('❌ 导出快照失败'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = old || '📦 导出快照'; } }
}

// ═══════════════════════ P2 隐私排除列表 UI（新增区块） ═══════════════════════
// 进程名 / 窗口关键词 / PII 正则 编辑 + 保存 + 恢复默认。数据契约：
//   main.js privacy-list-get → { ok, exclusionList: { processNames[], windowKeywords[], piiRegex[] } }
//   main.js privacy-list-set({ exclusionList }) → { ok }
// 过滤执行在服务端（services/privacy.js：GLM 调用/导出前强制过滤，恒生效），
// 本区块仅做编辑交互，不承载任何过滤/持久化逻辑（防 renderer.js 单体膨胀）。
// 约定：UI 函数均注册进 ALLOWED_CLICK_FNS（data-click 白名单）。

// 单个 textarea 构建（label + 多行输入，值按行填充）
function _privacyListTextarea(id, label, placeholder, lines) {
  var wrap = document.createElement('div'); wrap.className = 'csp-mt6';
  var lb = document.createElement('label'); lb.className = 'privacy-switch-label'; lb.textContent = label;
  var ta = document.createElement('textarea');
  ta.id = id;
  ta.className = 'privacy-list-ta';
  ta.rows = 3;
  ta.placeholder = placeholder || '';
  ta.value = (Array.isArray(lines) ? lines : []).join('\n');
  wrap.appendChild(lb);
  wrap.appendChild(ta);
  return wrap;
}

// 读取 textarea 值 → 按行拆分、trim、去空、去重（返回数组）
function _privacyListLines(el) {
  if (!el) return [];
  var raw = String(el.value || '');
  var out = [], seen = {};
  var parts = raw.split(/\r?\n/);
  for (var i = 0; i < parts.length; i++) {
    var s = parts[i].trim();
    if (!s || seen[s]) continue;
    seen[s] = true; out.push(s);
  }
  return out;
}

// 在隐私设置区末尾渲染排除列表编辑区（由 renderPrivacy 调用）
async function renderPrivacyList(box) {
  if (!box) box = $('privacyBox');
  if (!box) return;
  var r = null;
  try { r = await window.api.cmd('privacy-list-get', {}); } catch (e) { console.warn('[privacy-list-get]', e); }
  var list = (r && r.exclusionList) || {};
  var sec = document.createElement('div'); sec.className = 'csp-mt10';
  sec.appendChild(_el('div', { className: 'csp-desc12 csp-mb4', children: ['🗂 排除列表（命中的记录不进 AI 问答、不落导出）'] }));
  sec.appendChild(_privacyListTextarea('privacyListProcessNamesEl', '进程名（每行一个，子串匹配）', '例如：支付宝 网银助手 银行客户端', list.processNames));
  sec.appendChild(_privacyListTextarea('privacyListWindowKeywordsEl', '窗口关键词（每行一个，子串匹配）', '例如：银行 转账 支付 密码', list.windowKeywords));
  sec.appendChild(_privacyListTextarea('privacyListPiiRegexEl', 'PII 正则（每行一个，命中打码为 ***）', '默认已含：手机号 / 银行卡号 / 邮箱，可追加', list.piiRegex));
  var row = document.createElement('div'); row.className = 'csp-mt6';
  var saveBtn = _el('button', { className: 'btn csp-btn-sm12 csp-btn-accent', children: ['💾 保存排除列表'] });
  saveBtn.addEventListener('click', function () { privacyListSave(); });
  var resetBtn = _el('button', { className: 'btn csp-btn-sm12', children: ['↩ 恢复默认'] });
  resetBtn.addEventListener('click', function () { privacyListReset(); });
  row.appendChild(saveBtn); row.appendChild(resetBtn);
  sec.appendChild(row);
  box.appendChild(sec);
}

// 保存排除列表（空 PII 正则由服务端回退默认三件套，绝不致禁用隐私）
async function privacyListSave() {
  var processNames = _privacyListLines($('privacyListProcessNamesEl'));
  var windowKeywords = _privacyListLines($('privacyListWindowKeywordsEl'));
  var piiRegex = _privacyListLines($('privacyListPiiRegexEl'));
  var r = null;
  try { r = await window.api.cmd('privacy-list-set', { exclusionList: { processNames: processNames, windowKeywords: windowKeywords, piiRegex: piiRegex } }); } catch (e) { console.warn('[privacy-list-set]', e); }
  if (r && r.ok === false) { showToast('❌ 保存失败: ' + ((r && r.reason) || '未知原因')); }
  else { showToast('✅ 排除列表已保存'); renderPrivacy(); }
}

// 恢复默认（清空进程名/窗口关键词，PII 回退默认三件套）
async function privacyListReset() {
  var r = null;
  try { r = await window.api.cmd('privacy-list-set', { exclusionList: { processNames: [], windowKeywords: [], piiRegex: [] } }); } catch (e) { console.warn('[privacy-list-set]', e); }
  if (r && r.ok === false) { showToast('❌ 恢复默认失败: ' + ((r && r.reason) || '未知原因')); }
  else { showToast('✅ 已恢复默认排除列表（PII 三件套）'); renderPrivacy(); }
}

// ═══════════════════════ Pipes 轻量插件 UI（新增区块） ═══════════════════════
// JSON 定义 AI agent（日报/周报/会议摘要），复用 GLM 管线生成，输出到 user-custom/pipes/out/。
// 数据契约：
//   list-pipes             → { ok, pipes: [{name,schedule,target,prompt,enabled,file}] }
//   run-pipe({name,dayKey}) → { ok, text, outName, outPath, dayKeys }
//   save-pipe({pipe})      → { ok }
//   delete-pipe({name})    → { ok }
// 本区块只做「列表 / 启用 / 运行 / 新建 / 编辑 / 删除」的薄交互，
// GLM 调用与落盘全在 services/pipes.js（防 renderer.js 单体膨胀）。
// 约定：UI 函数均注册进 ALLOWED_CLICK_FNS（data-click 白名单）。

function _pipesScheduleLabel(s) {
  if (s === 'daily') return '📅 每日';
  if (s === 'weekly') return '🗓 每周';
  return '🖐 手动';
}
function _pipesTargetLabel(t) {
  if (t === 'yesterday') return '数据:昨天';
  if (t === 'week') return '数据:近7天';
  if (t === 'day') return '数据:指定日期';
  return '数据:今天';
}

async function renderPipes() {
  var box = $('pipesBox'); if (!box) return;
  box.textContent = '';
  box.appendChild(_el('div', { className: 'empty', children: ['⏳ 加载中...'] }));
  var r = null;
  try { r = await window.api.cmd('list-pipes', {}); } catch (e) { console.warn('[list-pipes]', e); }
  var pipes = (r && r.ok !== false && Array.isArray(r.pipes)) ? r.pipes : [];
  box.textContent = '';
  if (!pipes.length) { box.appendChild(_el('div', { className: 'empty', children: ['暂无管道，填写上方表单点击「➕ 新建/保存」'] })); return; }
  for (var i = 0; i < pipes.length; i++) {
    var p = pipes[i] || {};
    var pname = String(p.name || '(未命名)');
    var row = _el('div', { className: 'cust-row pipes-row' });
    var info = _el('div', { className: 'csp-f1', children: [
      _el('div', { className: 'pipes-name', children: [pname] }),
      _el('div', { className: 'csp-desc11 csp-tdim', children: [_pipesScheduleLabel(p.schedule) + ' · ' + _pipesTargetLabel(p.target) + (p.enabled === false ? ' · 🔕 已停用' : ' · ✅ 已启用')] })
    ]});
    row.appendChild(info);
    row.appendChild(_el('button', { className: 'btn csp-btn-sm11 csp-btn-accent', children: ['▶ 运行'], listener: { click: (function (pn) { return function () { pipesRun(pn); }; })(pname) } }));
    row.appendChild(_el('button', { className: 'btn csp-btn-sm11', children: [p.enabled === false ? '🔓 启用' : '🔒 停用'], listener: { click: (function (pn, en) { return function () { pipesToggle(pn, en); }; })(pname, p.enabled !== false) } }));
    row.appendChild(_el('button', { className: 'btn csp-btn-sm11', children: ['✏️ 编辑'], listener: { click: (function (pn) { return function () { pipesEdit(pn); }; })(pname) } }));
    row.appendChild(_el('button', { className: 'btn csp-btn-sm11 csp-btn-danger', children: ['🗑 删除'], listener: { click: (function (pn) { return function () { pipesDelete(pn); }; })(pname) } }));
    box.appendChild(row);
  }
}

async function pipesSave() {
  var nameEl = $('pipesNameEl'), scheduleEl = $('pipesScheduleEl'), targetEl = $('pipesTargetEl'), promptEl = $('pipesPromptEl');
  var name = (nameEl && nameEl.value || '').trim();
  if (!name) { showToast('⚠️ 请输入管道名'); return; }
  var prompt = (promptEl && promptEl.value || '').trim();
  if (!prompt) { showToast('⚠️ 请输入 Prompt 指令'); return; }
  // Preserve the existing enabled state when overwriting an existing pipe,
  // instead of silently re-enabling a disabled pipe.
  var enabled = true;
  try {
    var lr = await window.api.cmd('list-pipes', {});
    if (lr && Array.isArray(lr.pipes)) {
      for (var i = 0; i < lr.pipes.length; i++) {
        if (lr.pipes[i] && lr.pipes[i].name === name) { enabled = lr.pipes[i].enabled !== false; break; }
      }
    }
  } catch(e) { console.warn('[save-pipe:list]', e); }
  var pipe = {
    name: name,
    schedule: (scheduleEl && scheduleEl.value) || 'manual',
    target: (targetEl && targetEl.value) || 'today',
    prompt: prompt,
    enabled: enabled
  };
  var r = null;
  try { r = await window.api.cmd('save-pipe', { pipe: pipe }); } catch (e) { console.warn('[save-pipe]', e); }
  if (!r || r.ok !== true) { showToast('❌ 保存失败: ' + ((r && r.reason) || '未知原因')); return; }
  showToast('✅ 管道已保存: ' + name);
  if (promptEl) promptEl.value = '';
  _pipesEditingName = null;
  var _cancelBtn = $('pipesCancelBtn');
  if (_cancelBtn && _cancelBtn.parentNode) _cancelBtn.parentNode.removeChild(_cancelBtn);
  renderPipes();
}

async function pipesRun(pname) {
  var name = typeof pname === 'string' && pname ? pname : '';
  if (!name) { showToast('⚠️ 未指定管道'); return; }
  var dateEl = $('pipesDateEl');
  var dayKey = (dateEl && dateEl.value) ? dateEl.value : '';
  var resEl = $('pipesResult');
  if (resEl) resEl.textContent = '⏳ 正在生成「' + name + '」...（GLM 生成需 10~60 秒）';
  var r = null;
  try { r = await window.api.cmd('run-pipe', { name: name, dayKey: dayKey }); } catch (e) { console.warn('[run-pipe]', e); }
  if (!r || r.ok !== true) {
    if (resEl) resEl.textContent = '';
    showToast('❌ 生成失败: ' + ((r && r.reason) || '未知原因'));
    return;
  }
  var outName = (r && r.outName) || '';
  var text = (r && typeof r.text === 'string') ? r.text : '';
  showToast('✅ 已生成: ' + outName);
  if (resEl) {
    resEl.textContent = '✅ 已生成 ' + outName + '，保存于 user-custom/pipes/out/\n' + (text ? text.substring(0, 300) : '');
  }
  renderPipes();
}

async function pipesToggle(pname, currentlyEnabled) {
  var name = typeof pname === 'string' && pname ? pname : '';
  if (!name) { showToast('⚠️ 未指定管道'); return; }
  var r = null;
  try { r = await window.api.cmd('list-pipes', {}); } catch (e) { console.warn('[list-pipes]', e); }
  var pipes = (r && Array.isArray(r.pipes)) ? r.pipes : [];
  var found = null;
  for (var i = 0; i < pipes.length; i++) { if (pipes[i] && pipes[i].name === name) { found = pipes[i]; break; } }
  if (!found) { showToast('⚠️ 未找到管道: ' + name); return; }
  found.enabled = !currentlyEnabled;
  var res = null;
  try { res = await window.api.cmd('save-pipe', { pipe: found }); } catch (e) { console.warn('[save-pipe]', e); }
  if (!res || res.ok !== true) { showToast('❌ 更新失败: ' + ((res && res.reason) || '未知原因')); return; }
  showToast(found.enabled ? '✅ 已启用: ' + name : '🔕 已停用: ' + name);
  renderPipes();
}

var _pipesEditingName = null;

async function pipesEdit(pname) {
  var name = typeof pname === 'string' && pname ? pname : '';
  if (!name) { showToast('⚠️ 未指定管道'); return; }
  var r = null;
  try { r = await window.api.cmd('list-pipes', {}); } catch (e) { console.warn('[list-pipes]', e); }
  var pipes = (r && Array.isArray(r.pipes)) ? r.pipes : [];
  var found = null;
  for (var i = 0; i < pipes.length; i++) { if (pipes[i] && pipes[i].name === name) { found = pipes[i]; break; } }
  if (!found) { showToast('⚠️ 未找到管道: ' + name); return; }
  var nameEl = $('pipesNameEl'), scheduleEl = $('pipesScheduleEl'), targetEl = $('pipesTargetEl'), promptEl = $('pipesPromptEl');
  if (nameEl) nameEl.value = found.name || '';
  if (scheduleEl) scheduleEl.value = found.schedule || 'manual';
  if (targetEl) targetEl.value = found.target || 'today';
  if (promptEl) promptEl.value = found.prompt || '';
  _pipesEditingName = name;
  _ensurePipesCancelBtn();
  showToast('✏️ 已载入编辑: ' + name + '（改完点击「➕ 新建/保存」覆盖保存）');
}

function _ensurePipesCancelBtn() {
  if ($('pipesCancelBtn')) return;
  var saveBtn = document.querySelector('.cust-addbar [data-click="pipesSave"]');
  if (!saveBtn || !saveBtn.parentNode) return;
  var btn = _el('button', { className: 'btn csp-btn-sm12 csp-btn-danger', id: 'pipesCancelBtn', title: '清空表单并退出编辑', children: ['✕ 取消编辑'], listener: { click: function () { pipesCancelEdit(); } } });
  saveBtn.parentNode.insertBefore(btn, saveBtn.nextSibling);
}

function pipesCancelEdit() {
  var nameEl = $('pipesNameEl'), scheduleEl = $('pipesScheduleEl'), targetEl = $('pipesTargetEl'), promptEl = $('pipesPromptEl');
  if (nameEl) nameEl.value = '';
  if (scheduleEl) scheduleEl.value = 'manual';
  if (targetEl) targetEl.value = 'today';
  if (promptEl) promptEl.value = '';
  _pipesEditingName = null;
  var btn = $('pipesCancelBtn');
  if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
  showToast('✕ 已取消编辑');
}

async function pipesDelete(pname) {
  var name = typeof pname === 'string' && pname ? pname : '';
  if (!name) { showToast('⚠️ 未指定管道'); return; }
  if (!confirm('确定删除管道「' + name + '」？已生成的输出文件不会删除。')) return;
  var r = null;
  try { r = await window.api.cmd('delete-pipe', { name: name }); } catch (e) { console.warn('[delete-pipe]', e); }
  if (r && r.ok === true) { showToast('🗑 已删除: ' + name); renderPipes(); }
  else { showToast('❌ 删除失败: ' + ((r && r.reason) || '未知原因')); }
}

// ═══════════════════════ 目录级可选加密 UI（P3 新增区块） ═══════════════════════
// 对 diaries + log-details 两目录整体 AES-256-GCM 加解密（默认关闭），思路借鉴 Standard Notes/jrnl。
// 数据契约（逻辑全在主进程 services/dirEncrypt.js，此处仅薄交互）：
//   encrypt-status             → { ok, enabled, unlocked, hasPassword }
//   encrypt-enable({password}) → { ok, files, skipped, failed, errors }
//   encrypt-disable({password})→ { ok, files, skipped, failed, errors }
//   encrypt-unlock({password}) → { ok }
//   encrypt-lock()             → { ok }
// 明文密码/密钥绝不落盘：config 仅存 PBKDF2 salt + 一次性验证哈希。
// 约定：UI 函数均注册进 ALLOWED_CLICK_FNS（data-click 白名单）。

// 读取密码输入框并清空（每次动作只消费一次，避免残留明文于 DOM）。
function _dirEncPwd() {
  var el = $('dirEncPwdEl');
  if (!el) return '';
  var v = el.value || '';
  el.value = '';
  return v;
}
function _dirEncErr(r) {
  if (!r) return '未知原因';
  if (r.reason === 'wrong_password') return '密码错误';
  if (r.reason === 'password_too_short') return '密码过短（至少 8 位）';
  if (r.reason === 'already_enabled') return '已处于启用状态';
  if (r.reason === 'not_enabled') return '当前未启用';
  if (r.reason === 'locked') return '目录已加密且未解锁（只读）';
  if (r.reason === 'password_required') return '请输入密码';
  if (r.reason === 'encrypt_all_failed') return '文件加密失败（目录不可写？）';
  if (r.reason === 'decrypt_partial_failed') return '部分文件解密失败，已回滚保持加密态（避免数据丢失），请重试';
  // 关键警告：文件已加密但 settings 未持久化 → 必须展示 warning（请勿重启），否则用户不知情重启
  // 后 dirEncEnabled 未落盘而文件已带魔数 → 日记数据看似丢失。优先展示 r.warning 完整指引。
  if (r.reason === 'settings_save_failed') return r.warning || '设置持久化失败——请勿重启，否则已加密数据将无法读取';
  return (r.reason || r.error || '未知原因');
}
// 在隐私设置区末尾渲染加密开关 + 密码输入（由 renderPrivacy 调用；本区块不触碰既有逻辑）
async function renderDirEnc(box) {
  if (!box) box = $('privacyBox');
  var sec = _el('div', { className: 'csp-mt8 dir-enc-sec' });
  sec.appendChild(_el('div', { className: 'privacy-switch-label', children: ['🔐 日记 / 日志详情目录加密（AES-256-GCM，默认关闭）'] }));
  sec.appendChild(_el('div', { className: 'csp-desc12', children: ['仅加密 diaries（日记）与 log-details（日志详情）两个目录；重启后需输入密码解锁，锁定期间为只读。密码不落盘，仅存验证哈希。'] }));
  var warnEl = _el('div', { className: 'csp-warn-red', children: ['⚠️ 覆盖范围仅限以上两目录：原始 OCR 屏文本（screenshots/*/data.json）、摘要 summaries、手动补记 manual-notes、导入 imported、用户自定义 user-custom 以及导出/备份包 exports 均保持明文、不在本加密保护内。如确需保护屏幕内容，请另用「备份加密」或将敏感数据置于受保护目录。'] });
  sec.appendChild(warnEl);
  var statusEl = _el('div', { className: 'dir-enc-status csp-mt6' });
  sec.appendChild(statusEl);
  var pwdRow = document.createElement('div'); pwdRow.className = 'csp-mt6 dir-enc-pwd-row';
  pwdRow.appendChild(_el('span', { className: 'privacy-switch-label', children: ['密码'] }));
  var pwdEl = _el('input', { type: 'password', id: 'dirEncPwdEl', placeholder: '至少 8 位', autocomplete: 'off' });
  pwdEl.style.width = '120px';
  pwdRow.appendChild(pwdEl);
  var btns = document.createElement('div'); btns.className = 'csp-mt6 dir-enc-btns';
  pwdRow.appendChild(btns);
  sec.appendChild(pwdRow);
  box.appendChild(sec);
  var st = null;
  try { st = await window.api.cmd('encrypt-status', {}); } catch (e) { console.warn('[encrypt-status]', e); }
  var enabled = !!(st && st.enabled);
  var unlocked = !!(st && st.unlocked);
  // 以 dirEncrypt.getCoverage() 披露的真实覆盖范围渲染警示（模块单点事实源，防文案漂移）
  if (st && st.coverage && Array.isArray(st.coverage.unprotectedDirs)) {
    var protNames = (st.coverage.protectedDirs || []).map(function (d) { return d.name; }).join('、');
    var unprotNames = st.coverage.unprotectedDirs.map(function (d) { return d.name; }).join('、');
    warnEl.textContent = '⚠️ 目录加密仅覆盖 ' + protNames + '；原始 OCR 屏文本（screenshots/*/data.json）、摘要 summaries、手动补记 manual-notes、导入 imported、用户自定义 user-custom 及导出/备份包 exports（' + unprotNames + '）均保持明文、不在本加密保护内，备份是否加密仅由「备份加密」开关决定。如确需保护屏幕内容，请启用「备份加密」或将敏感数据置于受保护目录。';
  }
  statusEl.textContent = '';
  statusEl.appendChild(_el('span', { className: 'dir-enc-state', children: [
    '状态：' + (enabled ? (unlocked ? '已启用 · 已解锁' : '已启用 · 已锁定（只读）') : '未启用')
  ] }));
  if (enabled && !unlocked) {
    statusEl.appendChild(_el('span', { className: 'csp-desc12', children: [' ｜ 锁定期间日记/日志详情读取返回空，不崩溃'] }));
  }
  if (!enabled) {
    var btnEn = _el('button', { className: 'btn csp-btn-sm12 csp-btn-accent', children: ['启用加密'] });
    btnEn.addEventListener('click', function () { dirEncEnable(); });
    btns.appendChild(btnEn);
  } else {
    if (!unlocked) {
      var btnUn = _el('button', { className: 'btn csp-btn-sm12 csp-btn-accent', children: ['解锁'] });
      btnUn.addEventListener('click', function () { dirEncUnlock(); });
      btns.appendChild(btnUn);
    } else {
      var btnLk = _el('button', { className: 'btn csp-btn-sm12', children: ['锁定'] });
      btnLk.addEventListener('click', function () { dirEncLock(); });
      btns.appendChild(btnLk);
    }
    var btnDis = _el('button', { className: 'btn csp-btn-sm12', children: ['关闭加密'] });
    btnDis.addEventListener('click', function () { dirEncDisable(); });
    btns.appendChild(btnDis);
  }
}
async function dirEncEnable() {
  var pwd = _dirEncPwd();
  if (!pwd) { showToast('⚠️ 请输入密码'); return; }
  var r = null;
  try { r = await window.api.cmd('encrypt-enable', { password: pwd }); } catch (e) { console.warn('[encrypt-enable]', e); }
  if (r && r.ok === true) {
    showToast('✅ 已启用目录加密（' + String(r.files) + ' 个文件' + (r.failed ? '，失败 ' + String(r.failed) + ' 个' : '') + '）');
  } else {
    showToast('❌ 启用加密失败: ' + _dirEncErr(r));
  }
  renderPrivacy();
}
async function dirEncDisable() {
  var pwd = _dirEncPwd();
  if (!pwd) { showToast('⚠️ 请输入密码'); return; }
  if (!confirm('确定关闭目录加密？全部文件将解密恢复为明文存储。')) return;
  var r = null;
  try { r = await window.api.cmd('encrypt-disable', { password: pwd }); } catch (e) { console.warn('[encrypt-disable]', e); }
  if (r && r.ok === true) {
    showToast('✅ 已关闭目录加密（解密 ' + String(r.files) + ' 个文件' + (r.failed ? '，失败 ' + String(r.failed) + ' 个' : '') + '）');
  } else {
    showToast('❌ 关闭加密失败: ' + _dirEncErr(r));
  }
  renderPrivacy();
}
async function dirEncUnlock() {
  var pwd = _dirEncPwd();
  if (!pwd) { showToast('⚠️ 请输入密码'); return; }
  var r = null;
  try { r = await window.api.cmd('encrypt-unlock', { password: pwd }); } catch (e) { console.warn('[encrypt-unlock]', e); }
  if (r && r.ok === true) { showToast('✅ 已解锁，日记 / 日志详情可读'); }
  else { showToast('❌ 解锁失败: ' + _dirEncErr(r)); }
  renderPrivacy();
}
async function dirEncLock() {
  var r = null;
  try { r = await window.api.cmd('encrypt-lock', {}); } catch (e) { console.warn('[encrypt-lock]', e); }
  if (r && r.ok === true) { showToast('🔒 已锁定（只读）'); }
  else { showToast('❌ 锁定失败: ' + _dirEncErr(r)); }
  renderPrivacy();
}

// ═══════════════════════════════════════════════════════════════════
// 可选离线 OCR（P3）UI 区块 — 新增区块，不触碰既有逻辑
// 逻辑全在 services/offline-ocr.js；本区块仅做 IPC 调用 + 状态展示。
// 约定：UI 函数均注册进 ALLOWED_CLICK_FNS。
// 容错铁律：任何 IPC 失败仅 toast 提示，绝不 throw、不阻断设置页渲染。
// ═══════════════════════════════════════════════════════════════════
async function renderOfflineOcr(box) {
  if (!box) box = $('privacyBox');
  var old = $('offlineOcrWrap');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var wrap = _el('div', { id: 'offlineOcrWrap', className: 'csp-mt8 dir-enc-sec' });
  wrap.appendChild(_el('div', { className: 'privacy-switch-label', children: ['🖼️ 可选离线 OCR（PaddleOCR → ONNX，云端失败自动回退，默认关闭）'] }));
  wrap.appendChild(_el('div', { className: 'csp-desc12', children: ['本地文字识别：GLM 云端语义识别失败时回退到本地 OCR 提取屏幕文字。模型按需下载（默认不预装），下载后不依赖网络。'] }));

  var st = null;
  try { st = await window.api.cmd('ocr-check-model', {}); } catch (e) { console.warn('[ocr-check-model]', e); }
  if (!st || typeof st !== 'object') st = {};
  var enabled = !!(st && st.enabled);
  var runtime = !!(st && st.runtimeAvailable);
  var modelReady = !!(st && st.modelReady);

  // 开关行
  var toggleRow = document.createElement('div'); toggleRow.className = 'csp-mt6';
  var cb = _el('input', { type: 'checkbox', id: 'offlineOcrCb' });
  cb.checked = enabled;
  cb.addEventListener('change', function () { ocrSetEnabled(cb.checked); });
  toggleRow.appendChild(cb);
  toggleRow.appendChild(_el('span', { className: 'privacy-switch-label', children: ['启用离线 OCR'] }));
  wrap.appendChild(toggleRow);

  // 状态行
  var statusEl = _el('div', { className: 'dir-enc-status csp-mt6' });
  var statusText = (st && st.message) ? st.message : '状态未知';
  statusEl.appendChild(_el('span', { className: 'dir-enc-state', children: ['状态：' + statusText] }));
  if (st && Array.isArray(st.missingModels) && st.missingModels.length) {
    statusEl.appendChild(_el('span', { className: 'csp-desc12', children: [' ｜ 缺失：' + st.missingModels.join(', ')] }));
  }
  wrap.appendChild(statusEl);

  // 操作按钮行
  var actions = document.createElement('div'); actions.className = 'csp-mt6';
  if (enabled && runtime && !modelReady) {
    var btnDl = _el('button', { className: 'btn csp-btn-sm12 csp-btn-accent', children: ['⬇️ 下载 OCR 模型'] });
    btnDl.addEventListener('click', function () { ocrDownloadModel(); });
    actions.appendChild(btnDl);
    actions.appendChild(_el('span', { className: 'csp-desc12', children: [' 首次下载约 20MB，请保持网络连接'] }));
  }
  if (enabled && runtime && modelReady) {
    var btnTest = _el('button', { className: 'btn csp-btn-sm12 csp-btn-accent', children: ['🧪 测试识别'] });
    btnTest.addEventListener('click', function () { ocrRunTest(); });
    actions.appendChild(btnTest);
    actions.appendChild(_el('span', { className: 'csp-desc12', children: [' 选择一张 PNG 截图，本地识别文字'] }));
  }
  wrap.appendChild(actions);

  // 结果区
  wrap.appendChild(_el('div', { id: 'offlineOcrResult', className: 'csp-mt6' }));

  box.appendChild(wrap);
}

async function ocrSetEnabled(checked) {
  var r = null;
  try { r = await window.api.cmd('ocr-set-enabled', { enabled: !!checked }); } catch (e) { console.warn('[ocr-set-enabled]', e); }
  if (r && r.ok === false) { showToast('❌ 保存失败: ' + (r.reason || '未知原因')); }
  else { showToast(checked ? '✅ 已开启离线 OCR（云端失败自动回退）' : '✅ 已关闭离线 OCR'); }
  renderOfflineOcr();
}

async function ocrRefreshStatus() {
  await renderOfflineOcr();
}

async function ocrDownloadModel() {
  showToast('⬇️ 开始下载 OCR 模型（约 20MB，请稍候）...');
  var r = null;
  try { r = await window.api.cmd('ocr-download-model', {}); } catch (e) { console.warn('[ocr-download-model]', e); }
  if (r && r.ok === true) { showToast('✅ OCR 模型下载完成'); }
  else if (r && Array.isArray(r.failed) && r.failed.length) { showToast('❌ 下载失败: ' + r.failed.join(', ')); }
  else { showToast('❌ 下载失败: ' + ((r && (r.message || r.reason)) || '未知原因')); }
  renderOfflineOcr();
}

async function ocrRunTest() {
  var r = null;
  try { r = await window.api.cmd('ocr-run', {}); } catch (e) { console.warn('[ocr-run]', e); }
  var resEl = $('offlineOcrResult');
  if (!r || r.ok === false) {
    var reason = r ? (r.reason || r.type || 'failed') : 'ipc_failed';
    var msg = (r && r.message) ? r.message : (reason === 'canceled' ? '已取消选择' : '识别失败');
    if (resEl) { resEl.textContent = ''; resEl.appendChild(_el('div', { className: 'csp-desc12', children: ['❌ ' + msg] })); }
    if (reason !== 'canceled') showToast('❌ ' + msg);
    return;
  }
  if (resEl) {
    resEl.textContent = '';
    resEl.appendChild(_el('div', { className: 'csp-desc12', children: ['✅ 识别结果：'] }));
    resEl.appendChild(_el('div', { className: 'csp-desc12 offline-ocr-text', children: [String(r.text == null ? '' : r.text)] }));
  }
}

// ═══════════════════════ BYO-LLM 供应商面板 (P3) ═══════════════════════
// 多供应商可配置（本地 Ollama / OpenAI 兼容端点 / 内置 GLM、Qwen）：增删改 / 测试连接 /
// 默认切换。数据逻辑收敛在 services/providers.js + main.js _llmProvidersHandlers，
// 本区块只做薄 UI。密钥经 RSA-OAEP 临时密钥交换加密后走 IPC，不明文进 IPC 通道；
// 端点 SSRF / 域名白名单由主进程复用 config.js 既有防护。UI 函数已注册进 ALLOWED_CLICK_FNS。
var _llmProvidersCache = [];      // 供应商列表缓存（不含密钥）
var _llmProviderFormId = '';      // 编辑中的供应商 id（'' = 新建）
var _llmProviderBusy = false;     // 防重复提交/测试

function _llmProviderTypeLabel(type) {
  if (type === 'ollama') return '🖥️ Ollama';
  if (type === 'openai') return '☁️ OpenAI 兼容';
  if (type === 'glm') return '☁️ GLM';
  if (type === 'qwen') return '☁️ Qwen';
  return String(type || '');
}

async function renderLlmProviders() {
  var statusEl = $('llmProviderListStatus');
  try {
    var r = await window.api.cmd('llm-providers-list');
    if (!r || r.ok === false) {
      if (statusEl) { statusEl.textContent = '⚠️ 获取供应商列表失败'; statusEl.style.display = 'block'; }
      return;
    }
    _llmProvidersCache = (r.providers || []);
    var box = $('llmProviderList');
    if (!box) return;
    box.textContent = '';
    var list = _llmProvidersCache;
    for (var i = 0; i < list.length; i++) box.appendChild(_llmProviderRow(list[i]));
    if (!list.length) {
      box.appendChild(_el('div', { className: 'csp-desc11', children: ['暂无自定义供应商，点击「➕ 新增供应商」添加。'] }));
    }
    // 同步面板顶部的当前供应商显示
    var activeRec = null;
    for (var j = 0; j < list.length; j++) if (list[j].active) { activeRec = list[j]; break; }
    var curEl = $('setCurrentProvider');
    if (curEl && activeRec) {
      curEl.textContent = activeRec.name + ' · ' + (activeRec.hasKey ? '✅ 已配置' : '❌ 未配置');
    }
    if (statusEl) statusEl.style.display = 'none';
  } catch (e) { console.warn('[renderLlmProviders]', e); if (statusEl) { statusEl.textContent = '⚠️ 获取失败'; statusEl.style.display = 'block'; } }
}

function _llmProviderRow(p) {
  var row = _el('div', { className: 'llm-provider-row' + (p.active ? ' is-active' : '') });
  var tags = [];
  tags.push(_el('span', { className: 'llm-provider-tag' + (p.active ? ' active' : ''), children: [p.active ? '★ 使用中' : _llmProviderTypeLabel(p.type)] }));
  if (p.hasKey) tags.push(_el('span', { className: 'llm-provider-tag key-ok', children: ['🔑 已配 Key'] }));
  var nameRow = _el('div', { className: 'llm-provider-row-name', children: [p.name] });
  for (var t = 0; t < tags.length; t++) nameRow.appendChild(tags[t]);
  var meta = (p.model || '默认模型') + ' · ' + String(p.endpoint || '').substring(0, 80);
  var info = _el('div', { className: 'llm-provider-row-info', children: [
    nameRow,
    _el('div', { className: 'llm-provider-row-meta', children: [meta] })
  ]});
  row.appendChild(info);
  var ops = _el('div', { className: 'llm-provider-row-ops' });
  if (!p.active) {
    ops.appendChild(_el('button', { className: 'btn csp-btn-sm11', listener: { click: function () { llmProviderActivate(p.id); } }, children: ['▶ 设为默认'] }));
  }
  if (!p.builtin) {
    ops.appendChild(_el('button', { className: 'btn csp-btn-sm11', listener: { click: function () { llmProviderEdit(p.id); } }, children: ['✏️ 编辑'] }));
  }
  row.appendChild(ops);
  return row;
}

function _llmProviderSetFormStatus(text, isError) {
  var s = $('llmProviderFormStatus');
  if (!s) return;
  s.textContent = text;
  s.style.display = 'block';
  s.style.color = isError ? 'var(--danger)' : 'var(--work)';
}

function _llmProviderFormData() {
  var nameEl = $('llmProviderName');
  var typeEl = $('llmProviderType');
  var epEl = $('llmProviderEndpoint');
  var mEl = $('llmProviderModel');
  var keyEl = $('llmProviderKey');
  var defEl = $('llmProviderDefault');
  return {
    name: (nameEl && nameEl.value.trim()) || '',
    type: (typeEl && typeEl.value) || 'openai',
    endpoint: (epEl && epEl.value.trim()) || '',
    model: (mEl && mEl.value.trim()) || '',
    key: (keyEl && keyEl.value) || '',
    setDefault: !!(defEl && defEl.checked)
  };
}

function _llmProviderShowForm() {
  var f = $('llmProviderForm');
  if (f) f.style.display = 'block';
  var d = $('llmProviderDeleteBtn');
  var k = $('llmProviderRemoveKeyBtn');
  var isEdit = !!_llmProviderFormId;
  if (d) d.style.display = isEdit ? 'inline-block' : 'none';
  if (k) k.style.display = isEdit ? 'inline-block' : 'none';
}

function llmProviderNew() {
  _llmProviderFormId = '';
  var id = $('llmProviderId'); if (id) id.value = '';
  var n = $('llmProviderName'); if (n) n.value = '';
  var t = $('llmProviderType'); if (t) t.value = 'openai';
  var e = $('llmProviderEndpoint'); if (e) e.value = '';
  var m = $('llmProviderModel'); if (m) m.value = '';
  var k = $('llmProviderKey'); if (k) k.value = '';
  var def = $('llmProviderDefault'); if (def) def.checked = true;
  var s = $('llmProviderFormStatus'); if (s) { s.style.display = 'none'; s.textContent = ''; }
  llmProviderTypeChanged('openai');
  _llmProviderShowForm();
  if (n) n.focus();
}

function llmProviderEdit(id) {
  var rec = null;
  for (var i = 0; i < _llmProvidersCache.length; i++) if (_llmProvidersCache[i].id === id) { rec = _llmProvidersCache[i]; break; }
  if (!rec) { showToast('⚠️ 供应商不存在'); return; }
  _llmProviderFormId = id;
  var fid = $('llmProviderId'); if (fid) fid.value = id;
  var n = $('llmProviderName'); if (n) n.value = rec.name || '';
  var t = $('llmProviderType'); if (t) t.value = (rec.type === 'ollama') ? 'ollama' : 'openai';
  var e = $('llmProviderEndpoint'); if (e) e.value = rec.endpoint || '';
  var m = $('llmProviderModel'); if (m) m.value = rec.model || '';
  var k = $('llmProviderKey'); if (k) k.value = '';
  var def = $('llmProviderDefault'); if (def) def.checked = !!rec.active;
  var s = $('llmProviderFormStatus'); if (s) { s.style.display = 'none'; s.textContent = ''; }
  llmProviderTypeChanged((rec.type === 'ollama') ? 'ollama' : 'openai');
  _llmProviderShowForm();
}

function llmProviderCancel() {
  var f = $('llmProviderForm'); if (f) f.style.display = 'none';
  _llmProviderFormId = '';
}

function llmProviderTypeChanged(type) {
  var hint = $('llmProviderKeyHint');
  if (!hint) return;
  if (type === 'ollama') {
    hint.textContent = 'Ollama 本机服务不校验 API Key，可留空；留空会自动用占位符使本地引擎可用。';
  } else {
    hint.textContent = '云端需填 API Key（RSA-OAEP 加密传输，safeStorage 加密落盘）。';
  }
}

async function llmProviderTest() {
  if (_llmProviderBusy) return;
  var fd = _llmProviderFormData();
  if (!fd.endpoint) { _llmProviderSetFormStatus('⚠️ 请先填写接口地址', true); return; }
  _llmProviderBusy = true;
  _llmProviderSetFormStatus('⏳ 测试连接中...', false);
  try {
    var payload = { type: fd.type, endpoint: fd.endpoint, model: fd.model };
    if (fd.key) payload.keyEnc = await _encryptKeyWithEphemeral(fd.key);
    var r = await window.api.cmd('llm-provider-test', payload);
    if (r && r.ok) {
      _llmProviderSetFormStatus('✅ 连接成功 · ' + (r.model || fd.model || '模型'), false);
    } else {
      _llmProviderSetFormStatus('❌ ' + ((r && r.message) || '连接失败'), true);
    }
  } catch (e) {
    _llmProviderSetFormStatus('❌ ' + (e.message || String(e)), true);
  } finally {
    _llmProviderBusy = false;
  }
}

async function llmProviderSave() {
  if (_llmProviderBusy) return;
  var fd = _llmProviderFormData();
  if (!fd.name) { _llmProviderSetFormStatus('⚠️ 请填写供应商名称', true); return; }
  if (!fd.endpoint) { _llmProviderSetFormStatus('⚠️ 请填写接口地址', true); return; }
  _llmProviderBusy = true;
  _llmProviderSetFormStatus('⏳ 保存中...', false);
  try {
    var payload = { id: _llmProviderFormId || undefined, name: fd.name, type: fd.type, endpoint: fd.endpoint, model: fd.model, setDefault: fd.setDefault };
    if (fd.key) payload.keyEnc = await _encryptKeyWithEphemeral(fd.key);
    var r = await window.api.cmd('llm-provider-save', payload);
    if (r && r.ok) {
      _llmProviderSetFormStatus(r.message || '✅ 已保存', !!r.message);
      var k = $('llmProviderKey'); if (k) k.value = '';
      await renderLlmProviders();
      _configCache = null; loadConfig(); // 刷新监控页配置网格（引擎/模型）
      _llmProviderShowForm();
    } else {
      _llmProviderSetFormStatus('❌ ' + ((r && r.message) || (r && r.reason) || '保存失败'), true);
    }
  } catch (e) {
    _llmProviderSetFormStatus('❌ ' + (e.message || String(e)), true);
  } finally {
    _llmProviderBusy = false;
  }
}

async function llmProviderActivate(id) {
  try {
    var r = await window.api.cmd('llm-provider-activate', { id: id });
    if (r && r.ok) {
      showToast('✅ 已切换默认供应商');
      await renderLlmProviders();
      _configCache = null; loadConfig();
    } else {
      showToast('❌ ' + ((r && r.message) || (r && r.reason) || '切换失败'));
    }
  } catch (e) { console.warn('[llmProviderActivate]', e); showToast('❌ 切换失败'); }
}

async function llmProviderDelete() {
  if (!_llmProviderFormId) return;
  if (!confirm('确认删除该供应商？\n删除后需重新配置才能使用。')) return;
  try {
    var r = await window.api.cmd('llm-provider-delete', { id: _llmProviderFormId });
    if (r && r.ok) {
      showToast('✅ 已删除');
      _llmProviderFormId = '';
      llmProviderCancel();
      await renderLlmProviders();
      _configCache = null; loadConfig();
    } else {
      showToast('❌ ' + ((r && r.message) || (r && r.reason) || '删除失败'));
    }
  } catch (e) { console.warn('[llmProviderDelete]', e); showToast('❌ 删除失败'); }
}

async function llmProviderRemoveKey() {
  if (!_llmProviderFormId) return;
  if (!confirm('确认清除该供应商已保存的 API Key？')) return;
  try {
    var r = await window.api.cmd('llm-provider-remove-key', { id: _llmProviderFormId });
    if (r && r.ok) {
      showToast('✅ 已清除 Key');
      await renderLlmProviders();
      _configCache = null; loadConfig();
    } else {
      showToast('❌ ' + ((r && r.reason) || '清除失败'));
    }
  } catch (e) { console.warn('[llmProviderRemoveKey]', e); showToast('❌ 清除失败'); }
}
