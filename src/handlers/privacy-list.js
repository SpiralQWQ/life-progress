// handlers/privacy-list.js — 隐私排除列表 (P2) IPC handlers
// 轮2重构：从 main.js _privacyListHandlers 拆出（ctx 注入 saveSettings/_invalidateSettingsCache/settings）
// 逻辑收敛到 config.js（getExclusionList / setExclusionList，单一真源 + 审计）
const C = require('../config');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = function createPrivacyListHandlers(ctx) {
  const { settings, saveSettings, _invalidateSettingsCache } = ctx;
  return {
    'privacy-list-get'() {
      try {
        return { ok: true, exclusionList: C.getExclusionList() };
      } catch (e) { console.error('[privacy-list-get]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'privacy-list-set'(data) {
      try {
        const list = (data && data.exclusionList) || {};
        const res = await C.setExclusionList(list);
        if (res) {
          settings.exclusionList = C.getExclusionList();
          _invalidateSettingsCache();
          await saveSettings();
        }
        return { ok: res === true };
      } catch (e) { console.error('[privacy-list-set]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    }
  };
};
