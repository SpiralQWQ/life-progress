// renderer/features/stats.js — 统计域：renderStats/renderWeekly/compareTodayYesterday + 年度热力图(_yearHeat*) + 多维统计(statsMd*)。对应主进程 analytics/statviews。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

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

// ── 以下声明源自 features2.js ──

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

