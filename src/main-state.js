// main-state.js — main.js 共享状态唯一真源（轮7 状态管理解耦）
// 集中管理可变状态，通过 getter/setter 读写；main.js 统一 require 访问。
// 迁移原则：逻辑零改动，只改变量的"存放处 + 访问方式"（声明从 main.js 移入，引用改为 S.xxx）。
// 批1：低引用缓存/探测状态（自 main.js 迁入，引用密度低、独立，迁移安全）。

// ── 年/日热力图缓存 ──
let _heatmapCache = null;
let _heatmapCacheTs = 0;

// ── 日期目录缓存（快速失效门控）──
let _dateCacheRootMtime = 0;      // 跟踪根目录 mtime 用于快速失效
let _dateCacheInFlight = null;    // 共享 promise 去重并发扫描

// ── 设置缓存 ──
let _settingsCache = null;
let _settingsCacheTime = 0;

// ── 存储统计缓存 ──
let _storageStatsCache = null;
let _storageStatsCacheTs = 0;

// ── 自动整理节流/去重 ──
let _autoOrganizeLastAt = 0;      // 自动整理全局节流时间戳
let _autoOrganizeInflight = {};   // dayKey -> Promise，去重并发自动整理

// ── 杂项状态 ──
let _fingerprintStoreLoaded = false;
let _lastTrayTooltipAt = 0;
let _pendingLocalDevReconfirm = false;
let _lastSummKey = '';
let _forceTickCapture = false;    // capture-now 强制截图：旁路事件驱动跳过判定
let _lastSummBlock = '';          // 上次已汇总的 block key，用于定时器防重复
let _lastCapDateKey = '';         // dateKey of most recent capture, for dir-cache invalidation

// ── 监控页真实在线计时（P4 改版）──
let _onlineStartTs = 0;        // 本次在线段开始时间戳（0=未计时）
let _onlineSecondsToday = 0;   // 今日已累计在线秒（跨天重置）
let _onlineDayKey = '';        // 累计的日期 key（YYYY-MM-DD）
let _analyzing = false;        // 当前正在 AI 分析画面（P4 顶部状态栏 🟡）

// ── 批2：中引用状态（自 main.js 迁入）──
let _diaryIntervalMs = 60 * 60000;  // 日记定时器间隔（默认 60 分钟）
let _pbkdf2SeedMemory = null;       // in-memory PBKDF2 passphrase（重启恢复用）
let _isBackingUp = false;           // 备份进行中标志，防止重复触发
let _debouncedSaveTimer = null;     // saveSettings 防抖 timer
let _debouncedSaveResolve = null;   // saveSettings 防抖 promise resolve
let _debouncedSavePromise = null;   // saveSettings 防抖 promise
let _origSaveSettings = null;       // 原始 saveSettings 引用（退出时 flush）
let _lastProbeHash = '';            // 上一轮事件模式探测哈希
let _consecutiveUnchanged = 0;      // 连续 N 次探测屏幕无变化
let _lastStaticForceAt = 0;         // 上次静态屏强制分析时间戳（P4 兜底分析，防漏记）
let _failAnalysisToday = 0;       // 今日 AI 分析失败计数（P4 失败细分）
let _failCaptureToday = 0;        // 今日截图失败计数
let _failSaveToday = 0;           // 今日保存失败计数
let _failDayKey = '';             // 失败计数归属的日期 key
let _lastCapDay = '';               // 上次跨天检查的 day 前缀
let _lastTimeSyncAt = 0;            // time-sync throttle: last push wall-clock
let _lastTimeSyncPerf = 0;          // time-sync throttle: monotonic reference
let _lastLogsLen = 0;               // ring-buffer length guard
let _summContentToken = 0;          // 汇总内容变更 token
let _lastSentContentToken = -1;     // 上次已推送的汇总 token
let _logsContentToken = 0;          // 日志内容变更 token
let _lastSentLogsToken = -1;        // 上次已推送的日志 token
let _logFallbackNotified = false;   // 防止重复警告
let _logFallbackRetryTimer = null;  // 队列 flush 重试 timer
let _logFallbackFlushInFlight = false; // 重试 timer flush 互斥

module.exports = {
  get _heatmapCache() { return _heatmapCache; },
  set _heatmapCache(v) { _heatmapCache = v; },
  get _heatmapCacheTs() { return _heatmapCacheTs; },
  set _heatmapCacheTs(v) { _heatmapCacheTs = v; },
  get _dateCacheRootMtime() { return _dateCacheRootMtime; },
  set _dateCacheRootMtime(v) { _dateCacheRootMtime = v; },
  get _dateCacheInFlight() { return _dateCacheInFlight; },
  set _dateCacheInFlight(v) { _dateCacheInFlight = v; },
  get _settingsCache() { return _settingsCache; },
  set _settingsCache(v) { _settingsCache = v; },
  get _settingsCacheTime() { return _settingsCacheTime; },
  set _settingsCacheTime(v) { _settingsCacheTime = v; },
  get _storageStatsCache() { return _storageStatsCache; },
  set _storageStatsCache(v) { _storageStatsCache = v; },
  get _storageStatsCacheTs() { return _storageStatsCacheTs; },
  set _storageStatsCacheTs(v) { _storageStatsCacheTs = v; },
  get _autoOrganizeLastAt() { return _autoOrganizeLastAt; },
  set _autoOrganizeLastAt(v) { _autoOrganizeLastAt = v; },
  get _autoOrganizeInflight() { return _autoOrganizeInflight; },
  set _autoOrganizeInflight(v) { _autoOrganizeInflight = v; },
  get _fingerprintStoreLoaded() { return _fingerprintStoreLoaded; },
  set _fingerprintStoreLoaded(v) { _fingerprintStoreLoaded = v; },
  get _lastTrayTooltipAt() { return _lastTrayTooltipAt; },
  set _lastTrayTooltipAt(v) { _lastTrayTooltipAt = v; },
  get _pendingLocalDevReconfirm() { return _pendingLocalDevReconfirm; },
  set _pendingLocalDevReconfirm(v) { _pendingLocalDevReconfirm = v; },
  get _lastSummKey() { return _lastSummKey; },
  set _lastSummKey(v) { _lastSummKey = v; },
  get _forceTickCapture() { return _forceTickCapture; },
  set _forceTickCapture(v) { _forceTickCapture = v; },
  get _lastSummBlock() { return _lastSummBlock; },
  set _lastSummBlock(v) { _lastSummBlock = v; },
  get _lastCapDateKey() { return _lastCapDateKey; },
  set _lastCapDateKey(v) { _lastCapDateKey = v; },
  get _diaryIntervalMs() { return _diaryIntervalMs; },
  set _diaryIntervalMs(v) { _diaryIntervalMs = v; },
  get _pbkdf2SeedMemory() { return _pbkdf2SeedMemory; },
  set _pbkdf2SeedMemory(v) { _pbkdf2SeedMemory = v; },
  get _isBackingUp() { return _isBackingUp; },
  set _isBackingUp(v) { _isBackingUp = v; },
  get _debouncedSaveTimer() { return _debouncedSaveTimer; },
  set _debouncedSaveTimer(v) { _debouncedSaveTimer = v; },
  get _debouncedSaveResolve() { return _debouncedSaveResolve; },
  set _debouncedSaveResolve(v) { _debouncedSaveResolve = v; },
  get _debouncedSavePromise() { return _debouncedSavePromise; },
  set _debouncedSavePromise(v) { _debouncedSavePromise = v; },
  get _origSaveSettings() { return _origSaveSettings; },
  set _origSaveSettings(v) { _origSaveSettings = v; },
  get _lastProbeHash() { return _lastProbeHash; },
  set _lastProbeHash(v) { _lastProbeHash = v; },
  get _consecutiveUnchanged() { return _consecutiveUnchanged; },
  set _consecutiveUnchanged(v) { _consecutiveUnchanged = v; },
  get _lastStaticForceAt() { return _lastStaticForceAt; },
  set _lastStaticForceAt(v) { _lastStaticForceAt = v; },
  get _failAnalysisToday() { return _failAnalysisToday; },
  set _failAnalysisToday(v) { _failAnalysisToday = v; },
  get _failCaptureToday() { return _failCaptureToday; },
  set _failCaptureToday(v) { _failCaptureToday = v; },
  get _failSaveToday() { return _failSaveToday; },
  set _failSaveToday(v) { _failSaveToday = v; },
  get _failDayKey() { return _failDayKey; },
  set _failDayKey(v) { _failDayKey = v; },
  get _lastCapDay() { return _lastCapDay; },
  set _lastCapDay(v) { _lastCapDay = v; },
  get _lastTimeSyncAt() { return _lastTimeSyncAt; },
  set _lastTimeSyncAt(v) { _lastTimeSyncAt = v; },
  get _lastTimeSyncPerf() { return _lastTimeSyncPerf; },
  set _lastTimeSyncPerf(v) { _lastTimeSyncPerf = v; },
  get _lastLogsLen() { return _lastLogsLen; },
  set _lastLogsLen(v) { _lastLogsLen = v; },
  get _summContentToken() { return _summContentToken; },
  set _summContentToken(v) { _summContentToken = v; },
  get _lastSentContentToken() { return _lastSentContentToken; },
  set _lastSentContentToken(v) { _lastSentContentToken = v; },
  get _logsContentToken() { return _logsContentToken; },
  set _logsContentToken(v) { _logsContentToken = v; },
  get _lastSentLogsToken() { return _lastSentLogsToken; },
  set _lastSentLogsToken(v) { _lastSentLogsToken = v; },
  get _logFallbackNotified() { return _logFallbackNotified; },
  set _logFallbackNotified(v) { _logFallbackNotified = v; },
  get _logFallbackRetryTimer() { return _logFallbackRetryTimer; },
  set _logFallbackRetryTimer(v) { _logFallbackRetryTimer = v; },
  get _logFallbackFlushInFlight() { return _logFallbackFlushInFlight; },
  set _logFallbackFlushInFlight(v) { _logFallbackFlushInFlight = v; },
  get _onlineStartTs() { return _onlineStartTs; },
  set _onlineStartTs(v) { _onlineStartTs = v; },
  get _onlineSecondsToday() { return _onlineSecondsToday; },
  set _onlineSecondsToday(v) { _onlineSecondsToday = v; },
  get _onlineDayKey() { return _onlineDayKey; },
  set _onlineDayKey(v) { _onlineDayKey = v; },
  get _analyzing() { return _analyzing; },
  set _analyzing(v) { _analyzing = v; }
};
