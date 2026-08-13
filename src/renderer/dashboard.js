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
    const userAv=_customUserAvatarUrl||USER_AVATAR_SVG, aiAv=_customAiAvatarUrl||'../assets/avatar_ai.png';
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
    var qaImg2=document.createElement('img');qaImg2.src=_customAiAvatarUrl||'../assets/avatar_ai.png';qaImg2.alt='AI';qaImg2.setAttribute('data-fallback',AI_AVATAR_SVG);qaAvDiv2.appendChild(qaImg2);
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
    var errImg=document.createElement('img'); errImg.src=_customAiAvatarUrl||'../assets/avatar_ai.png'; errImg.alt='AI';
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
    var img=document.createElement('img');img.src=_customAiAvatarUrl||'../assets/avatar_ai.png';img.alt='AI';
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
