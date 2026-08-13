// handlers/theme.js — 亮/暗双主题 IPC handlers
// 轮2重构：从 main.js _themeHandlers 拆出（ctx 注入 saveSettings/_invalidateSettingsCache/settings）
// 逻辑收敛到 services/theme.js（normalizeTheme）与 config.js（setTheme）
const C = require('../config');
const THEME = require('../services').theme;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = function createThemeHandlers(ctx) {
  const { settings, saveSettings, _invalidateSettingsCache } = ctx;
  return {
    'get-theme'() { return { theme: C.theme }; },
    async 'set-theme'(data) {
      try {
        const t = THEME.normalizeTheme(data && data.theme);
        C.setTheme(t);
        if (settings.theme !== t) {
          settings.theme = t;
          _invalidateSettingsCache();
          await saveSettings();
        }
        return { ok: true, theme: t };
      } catch (e) { console.error('[set-theme]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    }
  };
};
