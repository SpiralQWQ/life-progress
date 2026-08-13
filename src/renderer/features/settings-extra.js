// renderer/features/settings-extra.js — 高级设置域：采集模式(captureMode)/管线(pipes)/目录加密(dirEnc)/离线OCR(ocr)/LLM供应商(llmProvider)/主题(applyTheme)。对应主进程 captureMode/pipes/dirEncrypt/offlineOcr/providers/theme。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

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

// ── 以下声明源自 features2.js ──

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
// 数据契约（逻辑全在主进程 services/dir-encrypt.js，此处仅薄交互）：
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

