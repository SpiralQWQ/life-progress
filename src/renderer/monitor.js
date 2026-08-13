// ═══════════════════════ MONITOR ═══════════════════════
async function toggle(){try{const res=await window.api.cmd(running?'stop':'start');if(res&&res.ok){running=!running;updateBtn();}else if(res&&res.reason==='no_api_key'){showToast('⚠️ 请先在设置页配置 API Key');checkApiKey();}}catch(e){console.warn('[toggle]',e);showToast('❌ 操作失败');}}
let analyzing=false; // P4 顶部状态栏：AI 分析画面中（由 status-update 推送）
let _lastActStatus=''; // 最近一次 lastAct（供状态栏判断"出错了"）
function updateBtn(){
  if(running){
    btnToggle.textContent='⏸ 暂停';btnToggle.className='btn primary';
    if(analyzing){dot.className='dot analyzing';statusText.textContent='AI 正在分析刚才的画面…';}
    else if(/^(截图失败|识别失败)/.test(_lastActStatus||'')){dot.className='dot error';statusText.textContent='出错了，正在自动重试…';}
    else{dot.className='dot';statusText.textContent='监控中 · 每 ' + screenshotInterval + 's 分析一次';}
    if($('btnCaptureNow')){$('btnCaptureNow').disabled=false;$('btnCaptureNow').title='📷 立即截图';}
  }
  else{btnToggle.textContent='▶ 开始';btnToggle.className='btn';dot.className='dot stopped';statusText.textContent='已暂停';timerEl.textContent='--';if($('btnCaptureNow')){$('btnCaptureNow').disabled=true;$('btnCaptureNow').title='需先启动监控才能截图';}if(countdownId){clearInterval(countdownId);countdownId=null;}}
}
// ── P4 齿轮：快捷调整截图间隔（弹层在 renderer.html，函数注册 ALLOWED_CLICK_FNS）──
function toggleGearPop(){const gp=$('gearPop');if(!gp)return;if(gp.hidden){gp.hidden=false;_placeGearPop();}else gp.hidden=true;}
function _placeGearPop(){const gp=$('gearPop'),btn=$('btnGear');if(!gp||!btn)return;const r=btn.getBoundingClientRect();gp.style.top=(r.bottom+6)+'px';gp.style.left=Math.max(8,r.right-180)+'px';}
document.addEventListener('click',function(e){const gp=$('gearPop');if(!gp||gp.hidden)return;if(gp.contains(e.target))return;const btn=$('btnGear');if(btn&&btn.contains(e.target))return;gp.hidden=true;});
// 配置信息截断值悬浮全文：mouseenter 委托（仅当内容确实被截断才显示，避免短值也弹）
// 柔和版：延迟 200ms 出现（快速扫过不闪屏）+ 淡入上浮 + 移开淡出
var _cfgTip=null,_cfgTipTimer=null,_cfgTipHideTimer=null;
function _hideCfgTip(){if(_cfgTipTimer){clearTimeout(_cfgTipTimer);_cfgTipTimer=null;}if(_cfgTip){var t=_cfgTip;t.classList.remove('show');_cfgTip=null;if(_cfgTipHideTimer)clearTimeout(_cfgTipHideTimer);_cfgTipHideTimer=setTimeout(function(){t.remove();},200);}}
document.addEventListener('mouseover',function(e){const t=e.target.closest?e.target.closest('.cfg-val[data-tip]'):null;if(!t)return;if(t.scrollWidth<=t.clientWidth+1){_hideCfgTip();return;}_hideCfgTip();if(_cfgTipTimer)clearTimeout(_cfgTipTimer);_cfgTipTimer=setTimeout(function(){_cfgTip=document.createElement('div');_cfgTip.className='cfg-tip';_cfgTip.textContent=t.getAttribute('data-tip');document.body.appendChild(_cfgTip);const r=t.getBoundingClientRect();const tw=_cfgTip.offsetWidth;_cfgTip.style.top=(r.top-8-_cfgTip.offsetHeight)+'px';_cfgTip.style.left=Math.max(8,Math.min(r.left,window.innerWidth-tw-8))+'px';requestAnimationFrame(function(){if(_cfgTip)_cfgTip.classList.add('show');});},200);});
document.addEventListener('mouseout',function(e){const t=e.target.closest?e.target.closest('.cfg-val[data-tip]'):null;if(t)_hideCfgTip();});
async function _applyGearInterval(sec){
  try{const r=await window.api.cmd('set-interval',{value:sec});if(r&&r.ok){screenshotInterval=sec;showToast('✅ 截图间隔已改为 '+sec+' 秒');toggleGearPop();if(running)updateBtn();}else{showToast('❌ 设置失败');}}catch(e){console.warn('[gear]',e);showToast('❌ 设置失败');}
}
async function setIntervalFromGear(sec){await _applyGearInterval(sec);}
async function setIntervalFromGearCustom(){const el=$('gearCustomSec');if(!el)return;const sec=Math.round(Number(el.value));if(!sec||sec<5||sec>3600){showToast('⚠️ 请输入 5-3600 之间的秒数');return;}await _applyGearInterval(sec);}
// ── P4 统计卡片：今日在线真实计时 + 今日活跃时段 ──
let _onlineBaseSec=0,_onlineBaseAt=0;
function _renderOnline(){const sec=_onlineBaseSec+Math.round((Date.now()-_onlineBaseAt)/1000);const h=Math.floor(sec/3600),m=Math.floor((sec%3600)/60);if(onlineTimeEl)onlineTimeEl.textContent=h>0?h+'h'+m+'m':m+'m';}
async function _refreshOnline(){try{const r=await window.api.cmd('get-online-stats');if(r&&r.ok){_onlineBaseSec=r.onlineSeconds||0;_onlineBaseAt=Date.now();_renderOnline();}}catch(e){console.warn('[online]',e);}}
async function _refreshActiveHours(){try{const r=await window.api.cmd('get-hourly');const hm=(r&&r.hourly)||{};let n=0;for(const k in hm){if(hm[k]>0)n++;}if(activeHoursEl)activeHoursEl.textContent=n>0?n+' 个时段':'0';}catch(e){console.warn('[activeHours]',e);}}
function _initTodayStats(){_refreshOnline();_refreshActiveHours();_refreshStatusBar();setInterval(function(){_renderOnline();},1000);setInterval(function(){_refreshActiveHours();_refreshOnline();_refreshStatusBar();},60000);}
// ── P4 今日状态条：友好提示 + 失败细分（get-fail-stats）──
async function _refreshStatusBar(){
  try{
    const r=await window.api.cmd('get-fail-stats');
    const f=(r&&r.fails)||{analysis:0,capture:0,save:0,total:0};
    const total=f.total||0;
    if(summStatus){
      summStatus.className='summ-item '+(total>0?'summ-err':'summ-ok');
      summStatus.textContent=total>0?('⚠️ 今日 '+total+' 条记录出问题，点此查看'):('✅ 今日记录正常 · 0 次失败');
      if(total>0){summDetail.textContent='AI分析失败 '+f.analysis+' · 截图失败 '+f.capture+' · 保存失败 '+f.save;summDetail.style.display='none';}
      else{summDetail.textContent='';summDetail.style.display='none';}
    }
  }catch(e){console.warn('[statusbar]',e);}
}
function toggleFailDetail(){const sd=summDetail;if(!sd)return;sd.style.display=sd.style.display==='none'?'inline':'none';}
// ── P4 最近截图灯箱：点击预览图弹出大图，左右切换，Esc/✕ 关闭 ──
let _lightboxIdx=-1;
function _lightboxCategory(timeStr){
  if(!timeStr||!allSummaries||!allSummaries.length)return'';
  const hm=timeStr.substring(0,5);
  for(let i=allSummaries.length-1;i>=0;i--){
    const s=allSummaries[i],tr=s.timeRange||'';const dash=tr.indexOf('-');
    if(dash<0)continue;
    const s0=tr.substring(0,dash),s1=tr.substring(dash+1);
    if(s0&&s1&&hm>=s0&&hm<s1)return s.category||'';
  }
  return'';
}
function _openLightbox(idx){
  if(!_imgCache||!_imgCache.length)return;
  if(idx<0||idx>=_imgCache.length)return;
  _lightboxIdx=idx;
  const u=_imgCache[idx];if(!u)return;
  lightboxImg.src=_isSafeImagePath(u)?u:'';
  const l=(_lastLogs&&_lastLogs[idx])||{};
  const cat=_lightboxCategory(l.time);
  lightboxInfo.textContent=(l.fullAct||l.text||'');
  lightboxTs.textContent=(l.time?todayStr()+' '+l.time:'');
  lightboxBadge.textContent=cat||'';
  lightboxBadge.style.display=cat?'block':'none';
  lightboxBadge.className='lightbox-badge '+(_CAT_CLASS[cat]||'un');
  lightbox.hidden=false;
}
function closeLightbox(){lightbox.hidden=true;_lightboxIdx=-1;}
function lightboxPrev(){_openLightbox(_lightboxIdx-1);}
function lightboxNext(){_openLightbox(_lightboxIdx+1);}
function _openLightboxFromPreview(){const idx=_imgCache.indexOf(currentPreviewImg);_openLightbox(idx>=0?idx:0);}
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&lightbox&&!lightbox.hidden)closeLightbox();});
function openDir(){window.api.cmd('open-dir').catch(function(e){console.warn('[openDir]',e);});}
async function openTodayDir(){try{const r=await window.api.cmd('open-today-dir');if(r&&!r.ok&&r.reason==='today_dir_missing'){showToast('今天的截图文件夹还没创建，等第一次截图后就有了');}}catch(e){console.warn('[openTodayDir]',e);}}
async function captureNow(){try{const r=await window.api.cmd('capture-now');if(r&&r.ok){showToast('✅ 已截图');}else if(r&&r.busy){showToast('⏳ 分析进行中，请稍候');}else{showToast('⚠️ 监控未启动，无法截图');}}catch(e){console.warn('[captureNow]',e);showToast('❌ 截图失败');}}
function startCnt(nextAt){if(countdownId)clearInterval(countdownId);countdownId=setInterval(()=>{const s=Math.max(0,Math.round((nextAt-Date.now())/1000));timerEl.textContent=s+'s';if(s<=0&&countdownId){clearInterval(countdownId);countdownId=null;}},500);}
let _imgCache=[]; // module-level mutable cache read by showLogByIdx, written by updateLogs/clearLogs
let _actCache=[]; // parallel array storing full analysis text for each log entry (Issue 2)
// Shared preview-image builder: binds click-to-gallery and load-error fallback,
// then assigns a safe src (used by showLogImage and _renderPreviewImg).
function _buildPreviewImg(u,dateKey){
  const img=document.createElement('img');img.alt='截图';
  img.style.cursor='pointer';
  img.addEventListener('click',function(){_openLightboxFromPreview();});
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
  // Issue 2: Show structured detail in floating panel（P4：分类/时间/AI解读，去置信度）
  _renderLogDetail((_lastLogs&&_lastLogs[i])||null);
}
// ── P4 分析详情面板：字段化展示（分类/时间/AI解读）──
function _renderLogDetail(l){
  var panel=$('logAnalysisPanel'), actEl=$('logAnalysisContent');
  if(!panel||!actEl)return;
  if(!l){panel.style.display='none';return;}
  actEl.textContent='';
  const cat=_lightboxCategory(l.time);
  actEl.appendChild(_el('div',{className:'csp-desc12 csp-mb4',children:['📝 分类：'+(cat||'未知')]}));
  actEl.appendChild(_el('div',{className:'csp-desc12 csp-mb4',children:['⏱ 时间：'+(l.time||'')]}));
  actEl.appendChild(_el('div',{className:'csp-desc12',children:['💬 AI 解读：'+(l.fullAct||l.text||'')]}));
  panel.style.display='block';
}
function toggleLogDetail(){var p=$('logAnalysisPanel');if(p)p.style.display=p.style.display==='none'?'block':'none';}
// ── P4 今日动态：activity（最近一句）点击展开详情面板 ──
function toggleDynamicDetail(){
  var p=$('logAnalysisPanel');if(!p)return;
  if(p.style.display==='none'||!p.style.display){
    var idx=_imgCache.indexOf(currentPreviewImg);
    var l=(idx>=0&&_lastLogs&&_lastLogs[idx])||(_lastLogs&&_lastLogs[0])||null;
    _renderLogDetail(l);
    p.style.display='block';
  }else{p.style.display='none';}
}
async function manualDiaryNow(){const btn=$('btnDiaryNow');btn.textContent='⏳ AI分析中...';btn.disabled=true;try{const r=await window.api.cmd('generate-diary',{dayKey:todayStr()});if(r&&r.locked){btn.textContent='🔒 已锁定';showToast('数据目录已加密且未解锁，解锁后才能生成日记');}else if(r&&r.diary){btn.textContent='✅ 已生成';}else{btn.textContent='❌ 失败';showToast('❌ 汇总失败: '+(r&&r.reason||'未知原因'));}}catch(e){btn.textContent='❌ 错误';showToast('❌ 汇总失败: '+e.message);console.warn('[diary]',e);}setTimeout(()=>{btn.textContent='📝 立即生成日记';btn.disabled=false;},3000);}
function _hashText(t){ t=t||''; var h=2166136261; for(var i=0;i<t.length;i++){ h^=t.charCodeAt(i); h=Math.imul(h,16777619); } return (h>>>0).toString(36); }
function _logEntryHash(l) { return (l.ok?1:0)+'|'+(l.time||'')+'|'+_hashText(l.text)+'|len:'+(l.text||'').length+'|'+(l.dur||0); }
let _lastLogsHash = '';
let _lastLogs = []; // last pushed log array, kept so a maxLogs change can re-render without waiting for the next status-update
let _lastSummariesSig = ''; // content signature of the last-rendered summaries (len:lastSummarizedAt:lastBlock) — skip heatmap/timeline rebuild when unchanged
function updateLogs(logs){
  _lastLogs = logs || [];
  if(!logs||!logs.length){_imgCache=[];_actCache=[];_lastLogsHash='';logBox.textContent='';logBox.appendChild(_el('div',{className:'empty',children:['等待首次采集...']}));summaryBar.style.display='none';return;}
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
  summaryBar.style.display='flex';_refreshStatusBar();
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
async function clearLogs(){if(!confirm('⚠️ 确认清除全部监控日志？此操作不可恢复')) return;_lastLogs=[];_lastLogsHash='';_lastBarsHash=null;if(logBox){logBox.textContent='';logBox.appendChild(_el('div',{className:'empty',children:['日志已清除']}));}hourlyMap={};renderBars();_imgCache=[];_actCache=[];summaryBar.style.display='none';var ap=$('logAnalysisPanel');if(ap)ap.style.display='none';try{await window.api.cmd('clear-logs');}catch(e){console.warn('[clearLogs]',e);}}
let _lastBarsHash = '';
function renderBars(){
  // Skip full DOM rebuild if hourly data hasn't changed (cheap length + first-entry check avoids JSON.stringify of full map)
  var _bk = ACTIVE_HOUR_START + ':' + ACTIVE_HOUR_END + '|' + Object.keys(hourlyMap).sort().map(h => h + ':' + hourlyMap[h]).join('|');
  if (_bk === _lastBarsHash) return;
  _lastBarsHash = _bk;
  var _s=ACTIVE_HOUR_START,_e=ACTIVE_HOUR_END;if(_s===_e){_s=0;_e=23;}var hrs=[];for(var h=_s;;h=(h+1)%24){hrs.push(String(h).padStart(2,'0'));if(h===_e)break;}const mx=Math.max(1,...hrs.map(h=>hourlyMap[h]||0));barChart.textContent='';hrs.forEach(function(h){const v=hourlyMap[h]||0;var col=document.createElement('div');col.className='bar-col';col.title='点击滚动到'+h+'时';col.addEventListener('click',function(){scrollToHour(h);});col.addEventListener('mouseenter',function(e){showHourTip(e,h);});col.addEventListener('mouseleave',function(){hideHourTip();});var fill=document.createElement('div');fill.className='bar-fill';fill.style.height=Math.max(4,Math.round(v/mx*100))+'%';var lbl=document.createElement('div');lbl.className='bar-label';lbl.textContent=h+'时';var cnt=document.createElement('div');cnt.className='bar-count';cnt.textContent=(v||0)+'次';col.appendChild(fill);col.appendChild(lbl);col.appendChild(cnt);barChart.appendChild(col);});}
function scrollToHour(h){
  const entries=logBox.querySelectorAll('.log-entry');
  let found=false;
  entries.forEach(e=>{const t=e.querySelector('.lt');if(t&&t.textContent.startsWith(h+':')){if(!found){e.scrollIntoView({behavior:'smooth',block:'center'});found=true;}e.style.background='var(--glow-cyan-15)';setTimeout(()=>e.style.background='',2000);}});
  // Interaction-dead-end fix: target hour not in the currently loaded log window (truncated by maxLogs)
  if(!found)showToast('该时段无日志或已超出当前日志列表（maxLogs='+_maxLogsCfg+'），可在设置中调大 maxLogs 后重试');
}
// ── P4 时段分布悬停浮窗：时段 + 截图数 + 分类占比（来自 summary 时段匹配）──
function _hourCategoryDist(hour){
  const dist={};
  if(!allSummaries||!allSummaries.length)return dist;
  for(const s of allSummaries){
    const tr=s.timeRange||'';const dash=tr.indexOf('-');
    if(dash<0)continue;
    if(tr.substring(0,2)===hour){const c=s.category||'未知';dist[c]=(dist[c]||0)+1;}
  }
  return dist;
}
function showHourTip(e,hour){
  const tip=$('hourTip');if(!tip)return;
  const cnt=hourlyMap[hour]||0;
  const dist=_hourCategoryDist(hour);
  tip.textContent='';
  const endH=(Number(hour)+1)%24;
  const header=String(hour).padStart(2,'0')+':00 - '+String(endH).padStart(2,'0')+':00 · '+cnt+' 次截图';
  tip.appendChild(_el('b',{children:[header]}));
  const total=Object.keys(dist).reduce((a,k)=>a+dist[k],0);
  if(total>0){
    tip.appendChild(document.createElement('br'));
    const parts=Object.keys(dist).sort((a,b)=>dist[b]-dist[a]).slice(0,3).map(k=>k+' '+Math.round(dist[k]/total*100)+'%');
    tip.appendChild(document.createTextNode('主要活动：'+parts.join(' · ')));
  }
  tip.hidden=false;
  tip.style.left=Math.min(e.clientX+12,window.innerWidth-tip.offsetWidth-8)+'px';
  tip.style.top=Math.max(8,e.clientY-46)+'px';
}
function hideHourTip(){const tip=$('hourTip');if(tip)tip.hidden=true;}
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
async function loadConfig(){try{const d = _eagerConfigConsumed ? await window.api.cmd('config',{full:true}) : await _configFetch; _eagerConfigConsumed = true; if(!d)return;_configCache=d;var c=d.config;if(c&&c.maxLogs)_maxLogsCfg=Number(c.maxLogs)||40;if(c&&cfgGrid){cfgGrid.textContent='';cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['模型']}),_el('span',{className:'cfg-val','data-tip':c.model,children:[c.model]})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['尺寸']}),_el('span',{className:'cfg-val',children:[(c.screen?.width||'-')+'×'+(c.screen?.height||'-')]})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['引擎']}),_el('span',{className:'cfg-val',children:[c.provider||'GLM']})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['数据目录']}),_el('span',{className:'cfg-val csp-desc12','data-tip':_screenshotRootPath,children:[_screenshotRootPath||'-' ]})]}));cfgGrid.appendChild(_el('div',{className:'cfg-item',children:[_el('span',{className:'cfg-label',children:['API 状态']}),(function(){var apiTxt=d.hasKey?('✅ 已连接 '+(c.provider||'GLM')):'⚠️ 未配置 API Key，去设置';return _el('span',{className:'cfg-val',style:d.hasKey?'':'color:var(--danger)','data-tip':apiTxt,children:[apiTxt]});})()]}));screenshotInterval=c.interval;}_screenshotRootPath = c && c.path ? c.path.replace(/\\/g,'/') : '';// Sync categories from config single source of truth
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
