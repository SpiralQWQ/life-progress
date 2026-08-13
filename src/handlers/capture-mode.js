// handlers/capture-mode.js — 事件驱动采集模式 (P2) IPC handlers
// 轮2重构：从 main.js _captureModeHandlers 拆出（ctx 注入 settings/saveSettings/_invalidateSettingsCache + probeState 写状态）
// 决策逻辑收敛到 services/capture-mode.js（normalizeMode 纯函数）
const C = require('../config');
const CAPMODE = require('../services').captureMode;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = function createCaptureModeHandlers(ctx) {
  const { settings, saveSettings, _invalidateSettingsCache, probeState } = ctx;
  return {
    async 'set-capture-mode'(data) {
      try {
        const mode = CAPMODE.normalizeMode(data && data.mode);
        C.setCaptureMode(mode);
        settings.captureMode = mode;
        _invalidateSettingsCache();
        // 切换模式时重置探针状态：避免 event→timer→event 复用旧哈希/计数造成误判
        probeState.lastProbeHash = '';
        probeState.consecutiveUnchanged = 0;
        await saveSettings();
        return { ok: true, captureMode: mode };
      } catch (e) { console.error('[set-capture-mode]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    }
  };
};
