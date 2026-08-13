// ═══════════════════════ DOM refs ═══════════════════════
// NOTE: DOM refs are const-declared (block-scoped) to shadow any id-based globals,
// preventing DOM Clobbering attacks even without contextIsolation fallback.
// Never reference these via window[d] — always use the local const binding or $().
const $=id=>document.getElementById(id);
const dot=$('dot'),statusText=$('statusText'),countEl=$('count'),timerEl=$('timer'),previewBox=$('previewBox');
const activity=$('activity'),btnToggle=$('btnToggle'),logBox=$('logBox'),cfgGrid=$('cfgGrid');
const activeHoursEl=$('activeHours'),onlineTimeEl=$('onlineTime'),barChart=$('barChart'),summStatus=$('summStatus'),summDetail=$('summDetail'),summaryBar=$('summaryBar');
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
  if(tab==='qa'){$('tab-qa').classList.add('active');$('qaInput').focus();if(_customAiAvatarUrl)_updateAvatarElements('.qa-msg.ai .qa-av img',_customAiAvatarUrl,'../assets/avatar_ai.png');if(_customUserAvatarUrl)_updateAvatarElements('.qa-msg.user .qa-av img',_customUserAvatarUrl,USER_AVATAR_SVG);}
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

// ── 公共 IPC/文本工具 ──
// P4 目录整改：从原 features.js 顶部迁移至此（common.js 首个加载），供全部 renderer 域复用。逻辑零改动。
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
