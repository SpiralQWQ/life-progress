// renderer/features/privacy.js — 隐私域：renderPrivacy/applyPrivacyMask/privacyScan + 排除列表(privacyList*)。对应主进程 privacy。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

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

// ── 以下声明源自 features2.js ──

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


