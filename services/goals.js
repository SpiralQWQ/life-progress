// goals.js — 目标与习惯追踪
//
// 目标 = 用户为「分类」(scope=category) 或「项目」(scope=project) 设定的每日投入时长目标。
// 数据落盘于 <dataRoot>/user-custom/goals.json（目录 = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom')，
// 即与 customize.js 的覆盖文件同目录、不同文件；dataRoot 运行时切换后自动跟随，因此路径实时求值、不缓存）。
//
// 容错铁律：读取缺失 / JSON 损坏 / 结构不符一律回退全空结构，绝不 throw、绝不影响主流程；
// computeProgress 单日聚合失败 / 单目标数据缺失一律跳过或归零，绝不 throw。
// 本模块不 require('../main')，与 customize.js 同款路径反推，避免循环依赖。
//
// 契约（对应 preload.js 的 goals-list / goals-set / goals-delete / goals-progress /
// goals-progress-series IPC）：
//   listGoals()           → Promise<[{id,target,targetMinutes,scope,key,enabled}]>（默认 []）
//   setGoal(goal)         → Promise<{ok}>：goal={id?,target,targetMinutes,scope,key}
//                           id 缺失自动生成；同 id 覆盖；原子写盘 {goals:[...]}
//   deleteGoal(id)        → Promise<{ok}>
//   computeProgress(dayKey) → Promise<[{key,goal,achievedMinutes,target}]>（仅原始计数器，达标/百分比由 renderer 端推导）
//   computeProgressSeries(dayKey, days) → Promise<[seriesEntry]>（近 N 天逐日序列，目标达成曲线 P1）
//                           computeProgress(dayKey, {series:true}) 委托此函数

var path = require('path');
var fsp = require('fs').promises;
var C = require('../config');
var helpers = require('./helpers');        // _atomicWriteJson / _sanitizeError（与 customize.js 同款）
var analytics = require('./analytics');    // aggregateDay → categoryBreakdown / projectBreakdown
var du = require('./date-utils-shared');   // dateKey（平移窗口终点算起点）

// ── 路径与容错读取 ──

// goals.json 文件路径：dataRoot/user-custom/goals.json（由 C.LOG_DETAIL_DIR 反推的兄弟目录）。
// 每次调用实时求值，dataRoot 运行时切换后自动跟随，绝不硬编码绝对路径。
function goalsFile() {
  return path.join(C.LOG_DETAIL_DIR, '..', 'user-custom', 'goals.json');
}

// 容错读取 goals.json：缺失 / JSON 损坏 / 非 {goals:[...]} 结构一律回退 {goals: []}，绝不 throw。
// 文件尚未创建（ENOENT）属预期状态，静默回退；仅 JSON 损坏等真实异常才记日志，避免每次读取刷屏。
function readGoals() {
  var p = goalsFile();
  try {
    return fsp.readFile(p, 'utf-8').then(function (raw) {
      var obj = JSON.parse(raw);
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
        return { goals: Array.isArray(obj.goals) ? obj.goals : [] };
      }
      console.error('[goals.readGoals] 内容非对象，回退空结构', p);
      return { goals: [] };
    }).catch(function (e) {
      if (!(e && e.code === 'ENOENT')) {
        console.error('[goals.readGoals] 读取失败，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      }
      return { goals: [] };
    });
  } catch (e) {
    console.error('[goals.readGoals] 读取异常，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return Promise.resolve({ goals: [] });
  }
}

// 非目标项（null / 非对象）一律跳过；非法字段回退默认值，绝不污染返回结构。
function normalizeGoal(g, idx) {
  // name = target 别名：renderer 端展示用 g.name，goals-set 由 main.js 把 name 映射进 target
  return {
    id: (typeof g.id === 'string' && g.id) ? g.id : ('goal_' + idx),
    target: String(g.target || '').trim(),
    name: String(g.target || '').trim(),
    targetMinutes: (typeof g.targetMinutes === 'number' && isFinite(g.targetMinutes) && g.targetMinutes > 0) ? g.targetMinutes : 0,
    scope: (g.scope === 'category' || g.scope === 'project') ? g.scope : 'category',
    key: String(g.key || '').trim(),
    enabled: g.enabled === false ? false : true
  };
}

// 生成新目标 id：时间戳(base36) + 随机后缀，跨会话 / 并发写入碰撞概率可忽略。
function generateId() {
  return 'goal_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

// ── 读取目标列表 ──

// listGoals() → Promise<目标数组>：逐条规范化后返回；无目标 / 文件缺失返回 []。
function listGoals() {
  return readGoals().then(function (store) {
    var list = Array.isArray(store.goals) ? store.goals : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var g = list[i];
      if (!g || typeof g !== 'object') continue;
      out.push(normalizeGoal(g, i));
    }
    return out;
  });
}

// ── 新增 / 更新目标 ──

// setGoal(goal) → Promise<{ok:true}>：goal={id?,target,targetMinutes,scope,key}。
// id 缺失自动生成；id 已存在则覆盖同 id 条目；原子写盘 {goals:[...]}。
// 参数校验失败返回 {ok:false, reason}；写盘失败返回 {ok:false, reason:'write_failed', error}。
function setGoal(goal) {
  if (!goal || typeof goal !== 'object') return Promise.resolve({ ok: false, reason: 'invalid_goal' });
  var target = String(goal.target || '').trim();
  if (!target) return Promise.resolve({ ok: false, reason: 'missing_target' });
  var targetMinutes = Number(goal.targetMinutes);
  if (!(targetMinutes > 0 && isFinite(targetMinutes))) return Promise.resolve({ ok: false, reason: 'invalid_targetMinutes' });
  var scope = (goal.scope === 'category' || goal.scope === 'project') ? goal.scope : 'category';
  var key = String(goal.key || '').trim();
  if (!key) return Promise.resolve({ ok: false, reason: 'missing_key' });
  var id = (typeof goal.id === 'string' && goal.id) ? goal.id : generateId();
  var p = goalsFile();
  // 共享 helpers.updateJsonFile：mkdir → withFileLock(read-modify-write) → 原子写盘 → {ok}，
  // 锁键 = goals.json 路径，goals-set/goals-delete 并发 IPC 排队执行，防止丢失更新。
  return helpers.updateJsonFile(p, readGoals, function (store) {
    var list = Array.isArray(store.goals) ? store.goals.slice() : [];
    var entry = {
      id: id,
      target: target,
      targetMinutes: targetMinutes,
      scope: scope,
      key: key,
      enabled: goal.enabled === false ? false : true
    };
    var found = -1;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { found = i; break; }
    }
    if (found >= 0) list[found] = entry;
    else list.push(entry);
    return { data: { goals: list }, result: { ok: true } };
  }, 'goals.setGoal');
}

// ── 删除目标 ──

// deleteGoal(id) → Promise<{ok:true}>：按 id 移除目标；目标不存在视为删除成功（幂等）。
function deleteGoal(id) {
  if (typeof id !== 'string' || !id) return Promise.resolve({ ok: false, reason: 'invalid_id' });
  var p = goalsFile();
  // 与 setGoal 共用同一锁键（goals.json 路径），串行化 read-modify-write，
  // 防止并发 goals-set/goals-delete 丢失更新。
  return helpers.updateJsonFile(p, readGoals, function (store) {
    var list = Array.isArray(store.goals) ? store.goals : [];
    var filtered = [];
    var removed = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { removed = true; continue; }
      filtered.push(list[i]);
    }
    if (!removed) return { skip: { ok: true } };
    return { data: { goals: filtered }, result: { ok: true } };
  }, 'goals.deleteGoal');
}

// ── 目标达成进度 ──

// computeProgress(dayKey, opts?) → Promise<[{key,goal,achievedMinutes,target}]>：
//   对每个 enabled 目标，achievedMinutes = analytics.aggregateDay(dayKey) 的
//   categoryBreakdown[key]（scope=category）或 projectBreakdown[key]（scope=project）；
//   仅返回原始计数器（实际分钟 / 目标分钟），达标与否 / 百分比由 renderer 端 _computeGoalState 统一推导。
// 单日聚合失败 / 单目标数据缺失一律跳过或归零，绝不 throw。
// 扩展（目标达成曲线 P1）：opts.series 为真时委托 computeProgressSeries 返回近 N 天逐日序列，
// 保持默认行为不变（旧 IPC goals-progress 零破坏）。
function computeProgress(dayKey, opts) {
  if (opts && opts.series) return computeProgressSeries(dayKey, opts.days || 30);
  if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return Promise.resolve([]);
  return listGoals().then(function (goals) {
    return analytics.aggregateDay(dayKey).then(function (agg) {
      var catBreak = (agg && agg.categoryBreakdown && typeof agg.categoryBreakdown === 'object') ? agg.categoryBreakdown : {};
      var projBreak = (agg && agg.projectBreakdown && typeof agg.projectBreakdown === 'object') ? agg.projectBreakdown : {};
      var out = [];
      for (var i = 0; i < goals.length; i++) {
        var g = goals[i];
        if (!g || !g.enabled) continue;
        var achievedMinutes = g.scope === 'project' ? (Number(projBreak[g.key]) || 0) : (Number(catBreak[g.key]) || 0);
        var target = Number(g.targetMinutes) || 0;
        out.push({
          key: g.key,
          goal: g.target,
          achievedMinutes: achievedMinutes,
          target: target
        });
      }
      return out;
    }).catch(function (e) {
      console.error('[goals.computeProgress] aggregateDay 失败', dayKey, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      return [];
    });
  }).catch(function (e) {
    console.error('[goals.computeProgress] 读取目标失败', helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return [];
  });
}

// ── 目标达成曲线（近 N 天逐日序列）──

// 将 dayKey 平移 delta 天（正=后移，负=前移）；非法入参原样返回（容错铁律，绝不 throw）。
function _shiftDay(dayKey, delta) {
  var d = new Date(dayKey + 'T00:00:00');
  if (isNaN(d.getTime())) return dayKey;
  d.setDate(d.getDate() + delta);
  return du.dateKey(d);
}

// computeProgressSeries(dayKey, days) → Promise<[seriesEntry]>：
//   对每个 enabled 目标返回近 N 天（缺省 30，1..90 封顶）逐日序列，供 renderer 绘制双折线图。
//   seriesEntry = {
//     key, goal, scope, target,            // 目标标识 / 名称 / 范围 / 目标分钟
//     metDays, pct30, metStreak, missedStreak,
//     days: [{ dayKey, actualMinutes, met, tolerance }]
//   }
//   - dayKey 为窗口终点（缺省今天），窗口 = [dayKey-(days-1), dayKey]；
//   - actualMinutes = 单日 analytics.aggregateDay 的 categoryBreakdown[key]（category）/
//     projectBreakdown[key]（project）；
//   - met = target>0 且 actualMinutes >= target（达标绿）；
//   - tolerance（半衰期宽容，Loop Habit Tracker TargetChart 思路）：断签日不显示为清零——
//     距最近一次实际记录天数 d 时，宽容值 = 上次实际值 * 0.5^d，供 renderer 以软色/虚点绘制提示。
// 容错铁律：单日聚合失败由 aggregateDay 内部兜底回退 0；无目标 / 非法入参返回 []，绝不 throw。
function computeProgressSeries(dayKey, days) {
  var count = 30;
  if (typeof days === 'number' && isFinite(days) && days > 0) {
    count = Math.min(90, Math.floor(days));
  }
  var endKey = (typeof dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dayKey)) ? dayKey : helpers.todayKey();
  var dkList = helpers.rangeDayKeys(_shiftDay(endKey, -(count - 1)), endKey);
  if (!dkList || !dkList.length) return Promise.resolve([]);
  return listGoals().then(function (goals) {
    var enabled = [];
    for (var i = 0; i < goals.length; i++) {
      if (goals[i] && goals[i].enabled) enabled.push(goals[i]);
    }
    if (!enabled.length) return [];
    // 逐日有界并行聚合（helpers.mapLimit 并发上限 8；aggregateDay 内部已 try/catch 兜底，
    // 绝不 reject），单日失败回退 0。相比一次性 Promise.all 扇出 90 路 aggregateDay，
    // 极端数据量下资源占用从 O(90) 降到 O(8)，文件描述符/内存不会随窗口天数线性耗尽。
    return helpers.mapLimit(dkList, helpers.DEFAULT_BATCH_CONCURRENCY, function (dk) {
      return analytics.aggregateDay(dk);
    }).then(function (aggs) {
      // 预计算每日 catB/projB 拆分对象，避免在 goals × days 双层循环内重复提取（O(goals×days)→O(days)）。
      var dayBreakdowns = [];
      for (var bi = 0; bi < aggs.length; bi++) {
        var bAgg = aggs[bi] || {};
        dayBreakdowns.push({
          catB: (bAgg && bAgg.categoryBreakdown && typeof bAgg.categoryBreakdown === 'object') ? bAgg.categoryBreakdown : {},
          projB: (bAgg && bAgg.projectBreakdown && typeof bAgg.projectBreakdown === 'object') ? bAgg.projectBreakdown : {}
        });
      }
      var out = [];
      for (var gi = 0; gi < enabled.length; gi++) {
        var g = enabled[gi];
        var target = Number(g.targetMinutes) || 0;
        var dayRecs = [];
        var lastReal = 0, missed = 0, metDays = 0, metStreak = 0, missedStreak = 0;
        for (var di = 0; di < aggs.length; di++) {
          var catB = dayBreakdowns[di].catB;
          var projB = dayBreakdowns[di].projB;
          var actual = g.scope === 'project' ? (Number(projB[g.key]) || 0) : (Number(catB[g.key]) || 0);
          var met = target > 0 && actual >= target;
          var tolerance;
          if (actual > 0) {
            tolerance = actual; // 有实际记录：宽容值 = 实际值
            lastReal = actual;
            missed = 0;
          } else {
            missed++;           // 断签日：半衰期衰减，不显示为清零
            tolerance = lastReal > 0 ? lastReal * Math.pow(0.5, missed) : 0;
          }
          if (met) { metDays++; metStreak++; missedStreak = 0; }
          else {
            metStreak = 0;
            // 断签（纯缺席日 actual<=0）才计入连续断签；部分达标日（actual>0）视为未断签，
            // 与 tolerance 的复位条件（actual>0）保持一致。
            if (target > 0 && actual <= 0) missedStreak++;
            else missedStreak = 0;
          }
          dayRecs.push({ dayKey: dkList[di], actualMinutes: actual, met: met, tolerance: tolerance });
        }
        out.push({
          key: g.key,
          goal: g.target,
          scope: g.scope,
          target: target,
          metDays: metDays,
          pct30: dayRecs.length ? Math.round(metDays / dayRecs.length * 100) : 0,
          metStreak: metStreak,
          missedStreak: missedStreak,
          days: dayRecs
        });
      }
      return out;
    }).catch(function (e) {
      console.error('[goals.computeProgressSeries] 逐日聚合失败', helpers._sanitizeError(String(e && e.message ? e.message : e)));
      return [];
    });
  }).catch(function (e) {
    console.error('[goals.computeProgressSeries] 读取目标失败', helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return [];
  });
}

module.exports = { listGoals, setGoal, deleteGoal, computeProgress, computeProgressSeries };
