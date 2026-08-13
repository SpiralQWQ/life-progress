// renderer/features/timeline.js — 时间轴/周信域：renderLifeTimeline/_tl*/generateWeeklyLetter。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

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

