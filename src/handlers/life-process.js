// handlers/life-process.js — 生命进程 (P1) IPC handlers
// 高风险专项拆分：从 main.js _lifeProcessHandlers 拆出（工厂 + ctx 注入）
// 聚合/搜索/导出/自定义/手动备注/目标/周回顾等逻辑收敛在 services/ 模块（模块内 require）；
// 仅 saveSettings 可变绑定 → ctx.saveSettings() getter 实时取；辅助函数（loadDayLog/_lastNDayKeys/
// _countSensitiveInFields/_isSanctionedImportPath/_invalidateSettingsCache）经 ctx 注入。
const path = require('path');
const { shell } = require('electron');
const C = require('../config');
const E = require('../engine');
const ANALYTICS = require('../services').analytics;
const SEARCH = require('../services').search;
const EXPORT = require('../services').export;
const CUSTOM = require('../services').customize;
const MANUAL = require('../services').manual;
const GOALS = require('../services').goals;
const { glmText } = require('../glm');
const { _sanitizeError: _safeErrMsg, sanitizePromptContext } = require('../services').helpers;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量）


module.exports = function createHandlers(ctx) {
  const { settings, _isSanctionedImportPath, loadDayLog, _lastNDayKeys, _countSensitiveInFields, _invalidateSettingsCache } = ctx;
  return {

  async 'get-day-stats'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { stats: await ANALYTICS.aggregateDay(dk) };
    } catch (e) { console.error('[get-day-stats]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-range-stats'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await ANALYTICS.aggregateRange(from, to) };
    } catch (e) { console.error('[get-range-stats]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'compare-days'(data) {
    try {
      const a = data && data.a ? String(data.a) : '';
      const b = data && data.b ? String(data.b) : '';
      if (!DATE_RE.test(a) || !DATE_RE.test(b)) return { ok: false, reason: 'invalid_days' };
      return { result: await ANALYTICS.compareDay(a, b) };
    } catch (e) { console.error('[compare-days]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-focus-streak'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { streak: await ANALYTICS.longestFocusStreak(dk) };
    } catch (e) { console.error('[get-focus-streak]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'search-all'(data) {
    try {
      // 支持两种查询形态：字符串全文子串检索，或 {tag:'xxx'} 精确标签过滤
      const q = data && data.query;
      const query = (typeof q === 'string') ? q
        : (q && typeof q === 'object' && !Array.isArray(q) && typeof q.tag === 'string' && q.tag.trim()) ? { tag: q.tag.trim() }
        : '';
      return { results: await SEARCH.searchAll(query) };
    } catch (e) { console.error('[search-all]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'search-build'(data) {
    try {
      // 强制重建：search-build 是显式重建命令，且渲染层 buildSearchIndex 始终传 { force:true }；
      // 若不带 force，模块级缓存会在首次构建后吞掉后续重建，使新写入的摘要/日记/日志详情不可搜索。
      const force = !data || data.force !== false;
      return { index: await SEARCH.buildIndex(force) };
    } catch (e) { console.error('[search-build]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'estimate-export'(data) {
    try {
      const dayKey = data && data.dayKey ? String(data.dayKey) : '';
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (dayKey && !DATE_RE.test(dayKey)) return { ok: false, reason: 'invalid_dayKey' };
      if (from && (!DATE_RE.test(from) || !DATE_RE.test(to))) return { ok: false, reason: 'invalid_range' };
      if (!dayKey && !(from && to)) return { ok: false, reason: 'missing_date' };
      return await EXPORT.estimateExport({ dayKey: dayKey || null, from: from || null, to: to || null });
    } catch (e) { console.error('[estimate-export]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-day'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { result: await EXPORT.exportDay(dk) };
    } catch (e) { console.error('[export-day]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-range'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await EXPORT.exportRange(from, to) };
    } catch (e) { console.error('[export-range]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-export-html'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { html: await EXPORT.buildDayHTML(dk) };
    } catch (e) { console.error('[get-export-html]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'get-export-md'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { md: await EXPORT.exportMarkdownDay(dk) };
    } catch (e) { console.error('[get-export-md]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'customize-load'() {
    try {
      return { overrides: await CUSTOM.loadOverrides() };
    } catch (e) { console.error('[customize-load]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'customize-set'(data) {
    try {
      const kind = data && data.kind ? String(data.kind) : '';
      const key = data && data.key !== undefined && data.key !== null ? String(data.key) : '';
      const value = data && data.value;
      const res = await CUSTOM.setOverride(kind, key, value);
      return { ok: !!(res && res.ok) };
    } catch (e) { console.error('[customize-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'customize-tags'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { tags: await CUSTOM.getDayTags(dk) };
    } catch (e) { console.error('[customize-tags]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  'export-reveal'(data) {
    try {
      const rootDir = data && (data.rootDir || data.path) ? String(data.rootDir || data.path) : '';
      if (!rootDir) return { ok: false, reason: 'invalid_rootDir' };
      // [security] Only reveal app-owned export/sanctioned paths: a compromised renderer must
      // not be able to point Explorer at arbitrary local filesystem locations (path-existence
      // oracle / social-engineering open-Explorer primitive). The app's exports live under
      // <dataRoot>/exports (path.join(C.LOG_DETAIL_DIR, '..', 'exports')), matching export.js.
      const resolved = path.resolve(rootDir);
      const exportsBase = path.resolve(path.join(C.LOG_DETAIL_DIR, '..', 'exports'));
      const norm = (x) => process.platform === 'win32' ? x.toLowerCase() : x;
      const r = norm(resolved), e = norm(exportsBase);
      const inExports = r === e || r.startsWith(e + path.sep);
      if (!inExports && !_isSanctionedImportPath(resolved)) {
        return { ok: false, reason: 'untrusted_path' };
      }
      shell.showItemInFolder(rootDir);
      return { ok: true };
    } catch (e) { console.error('[export-reveal]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'manual-list'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { notes: await MANUAL.listManualNotes(dk) };
    } catch (e) { console.error('[manual-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'manual-add'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      // renderer 契约：{dayKey,start,end,title,content} → manual.addManualNote 契约：note={start,end,title,content}
      const note = {
        start: data && typeof data.start === 'string' ? data.start : '',
        end: data && typeof data.end === 'string' ? data.end : '',
        title: data && typeof data.title === 'string' ? data.title : '',
        content: data && typeof data.content === 'string' ? data.content : ''
      };
      return await MANUAL.addManualNote(dk, note);
    } catch (e) { console.error('[manual-add]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'manual-delete'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      const res = await MANUAL.deleteManualNote(dk, id);
      return { ok: !res || res.ok !== false };
    } catch (e) { console.error('[manual-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'screen-off'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { gaps: await ANALYTICS.screenOffGaps(dk) };
    } catch (e) { console.error('[screen-off]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-list'() {
    try {
      return { goals: await GOALS.listGoals() };
    } catch (e) { console.error('[goals-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-set'(data) {
    try {
      // renderer 契约：{name,scope,key,targetMinutes} → goals.setGoal 契约：{target,targetMinutes,scope,key}
      const goal = {
        target: data && typeof data.name === 'string' ? data.name : (data && typeof data.target === 'string' ? data.target : ''),
        targetMinutes: data && data.targetMinutes !== undefined && data.targetMinutes !== null ? Number(data.targetMinutes) : NaN,
        scope: data && data.scope,
        key: data && data.key !== undefined && data.key !== null ? String(data.key) : ''
      };
      const res = await GOALS.setGoal(goal);
      return { ok: !!(res && res.ok) };
    } catch (e) { console.error('[goals-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-delete'(data) {
    try {
      const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
      const res = await GOALS.deleteGoal(id);
      return { ok: !res || res.ok !== false };
    } catch (e) { console.error('[goals-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'goals-progress'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { progress: await GOALS.computeProgress(dk) };
    } catch (e) { console.error('[goals-progress]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'timeline-get'() {
    try {
      return { days: await ANALYTICS.timeline() };
    } catch (e) { console.error('[timeline-get]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'timeline-onthisday'() {
    try {
      return { groups: await ANALYTICS.onThisDay() };
    } catch (e) { console.error('[timeline-onthisday]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'weekly-letter'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      const agg = await ANALYTICS.aggregateRange(from, to);
      if (!agg || typeof agg !== 'object' || !Array.isArray(agg.days) || !agg.days.length) return { ok: false, reason: 'no_data' };
      const totals = agg.totals && typeof agg.totals === 'object' ? agg.totals : {};
      // 逐日 autoSummary（log-details overview.autoSummary，缺失回退 '暂无小结'）
      const dayLines = [];
      for (const row of agg.days) {
        let autoSummary = '';
        if (row && row.dayKey) {
          const log = await loadDayLog(row.dayKey);
          if (log && log.overview && typeof log.overview.autoSummary === 'string') autoSummary = log.overview.autoSummary;
        }
        dayLines.push({
          dayKey: row.dayKey,
          activeMinutes: Number(row.activeMinutes) || 0,
          screenshotCount: Number(row.screenshotCount) || 0,
          autoSummary
        });
      }
      // 高光方向：分类 Top3（按活跃分钟）
      const cat = totals.categoryBreakdown && typeof totals.categoryBreakdown === 'object' ? totals.categoryBreakdown : {};
      const catEntries = Object.keys(cat).map(k => ({ name: k, minutes: Number(cat[k]) || 0 })).sort((a, b) => b.minutes - a.minutes);
      const topCats = catEntries.slice(0, 3).map(c => c.name + '(' + Math.round(c.minutes / 60 * 10) / 10 + 'h)');
      const activeHours = Math.round((Number(totals.activeMinutes) || 0) / 60 * 10) / 10;
      const promptStats = {
        range: from + ' ~ ' + to,
        activeHours,
        screenshotCount: Number(totals.screenshotCount) || 0,
        projectCount: Number(totals.projectCount) || 0,
        blockCount: Number(totals.blockCount) || 0,
        topCategories: topCats,
        days: dayLines.map(d => d.dayKey + ' 活跃' + (Math.round(d.activeMinutes / 60 * 10) / 10) + 'h 截图' + d.screenshotCount + ' 小结:' + (d.autoSummary || '暂无'))
      };
      // 复用既有 LLM 文本调用路径（summary/diary 同一 glmText，同一密钥机制，无新脚本/新进程）
      const prompt = '你是一位生活记录分析师。基于以下一周的统计与每日小结，为用户写一封「AI 周回顾信」：手账风格、亲切温暖、纯文本（不要 JSON 或 Markdown 代码块）。结构建议：1) 本周概览（总活跃时长/截图数/项目数）；2) 高光时刻（从每日小结里挑最亮眼的 2-3 条）；3) 温柔的建议（1-2 条，结合本周薄弱环节）。用第二人称「你」，总字数 250-400 字。\n\n本周数据:\n' + sanitizePromptContext(JSON.stringify(promptStats, null, 2));
      let letter = '';
      try { letter = await glmText(prompt); } catch (e) { console.error('[weekly-letter] LLM failed:', _safeErrMsg(e)); letter = ''; }
      if (!letter || !letter.trim()) {
        // 降级：确定性模板 —— 周统计数字 + 逐日 autoSummary 拼接
        const head = '【本周回顾 ' + from + ' ~ ' + to + '】\n本周累计专注 ' + activeHours + ' 小时，' + (Number(totals.screenshotCount) || 0) + ' 次截图，涉及 ' + (Number(totals.projectCount) || 0) + ' 个项目。';
        const cats = catEntries.length ? '专注最多的方向：' + topCats.join('、') + '。' : '';
        const perDay = dayLines.map(d => d.dayKey + '：' + (d.autoSummary || '暂无小结')).join('\n');
        letter = head + cats + '\n\n逐日小结：\n' + perDay;
      }
      return { letter: letter.trim() };
    } catch (e) { console.error('[weekly-letter]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'privacy-get'() {
    try {
      const maskExport = !!(C.privacyMaskExport);
      const scanDays = (C.privacyScanDays && Number(C.privacyScanDays) > 0) ? Number(C.privacyScanDays) : 7;
      let sensitiveCount = 0;
      const dayKeys = _lastNDayKeys(scanDays);
      for (const dk of dayKeys) {
        try {
          const log = await loadDayLog(dk);
          if (log && typeof log === 'object') sensitiveCount += _countSensitiveInFields(log);
        } catch (e) { console.error('[privacy-get] log-detail scan failed for', dk, _safeErrMsg(e)); }
        let summs = [];
        try { summs = await E.loadSummaries(dk); } catch (e) { summs = []; }
        if (Array.isArray(summs)) sensitiveCount += _countSensitiveInFields(summs);
      }
      return { maskExport, scanDays, sensitiveCount };
    } catch (e) { console.error('[privacy-get]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'privacy-set'(data) {
    try {
      const maskExport = !!(data && data.maskExport);
      const res = await C.setPrivacyMaskExport(maskExport);
      if (res) {
        settings.privacyMaskExport = maskExport;
        // [config-save] Only persist scan days when an explicit override exists: the getter returns
        // the default 7 when never configured, so unconditionally writing it would flip the runtime
        // state from "default" to "explicit" on restart and emit a spurious set-privacy-scan-days
        // audit entry. importConfig deliberately skips the default 7 for the same reason; the
        // dedicated privacy-set-scan-days handler owns scan-days persistence.
        if (Number(C.privacyScanDays) !== 7) settings.privacyScanDays = C.privacyScanDays;
        _invalidateSettingsCache();
        await ctx.saveSettings();
      }
      return { ok: res === true };
    } catch (e) { console.error('[privacy-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // privacyScanDays 独立运行时 setter + 持久化路径（区别于 privacy-set 只写 maskExport）。
  // 使该配置项可在运行时经 IPC 独立调整并持久化，消除"缺失配置项"误报。
  async 'privacy-set-scan-days'(data) {
    try {
      const n = Math.floor(Number(data && data.days));
      if (!isFinite(n) || n < 1) return { ok: false, reason: 'invalid-days', error: 'days 需要 >=1 的整数' };
      const res = await C.setPrivacyScanDays(n);
      if (res) {
        settings.privacyScanDays = n;
        _invalidateSettingsCache();
        await ctx.saveSettings();
      }
      return { ok: res === true };
    } catch (e) { console.error('[privacy-set-scan-days]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  // rawRestoreExport 运行时 setter + 持久化路径（与 set-auto-organize-log 同模式）：
  // 归一化 boolean → config.js setRawRestoreExport（内部二次校验 + 审计日志）→ settings 持久化，
  // 使"导出还原源是否写入原始未打码数据"开关可在运行时经 IPC 独立调整，不再依赖 config-snapshot 导入。
  async 'set-raw-restore-export'(data) {
    try {
      const enabled = !!(data && data.enabled);
      const res = await C.setRawRestoreExport(enabled);
      if (res) {
        settings.rawRestoreExport = enabled;
        _invalidateSettingsCache();
        await ctx.saveSettings();
      }
      return { ok: res === true, enabled: C.rawRestoreExport };
    } catch (e) { console.error('[set-raw-restore-export]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }

  };
};
