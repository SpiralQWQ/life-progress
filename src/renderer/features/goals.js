// renderer/features/goals.js — 目标域：renderGoals/goal* + 目标曲线 goalChart*。对应主进程 goals。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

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

// ── 以下声明源自 features2.js ──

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

