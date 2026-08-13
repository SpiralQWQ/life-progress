// handlers/appearance.js — 外观设置 (P1) IPC handlers
// 高风险专项拆分：从 main.js _appearanceHandlers 拆出（工厂 + ctx 注入 win/settings/saveSettings/_persistAppearanceImage）
const path = require('path');
const fs = require('fs');
const { dialog, app } = require('electron');
const { pathToFileURL } = require('url');

module.exports = function createAppearanceHandlers(ctx) {
  const { win, settings, saveSettings, _persistAppearanceImage } = ctx;
  return {

  async 'select-image'(data) {
    const w = win;
    if (!w) return { ok: false, reason: 'no_window' };
    const dResult = await dialog.showOpenDialog(w, {
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }]
    });
    if (dResult.canceled || !dResult.filePaths.length) return { ok: false, reason: 'canceled' };
    return await _persistAppearanceImage(dResult.filePaths[0], data?.type);
  },
  // Import-time programmatic setter: accepts an absolute path already stored under
  // userData/appearance (from a settings export). Validates containment + magic bytes
  // (mirroring select-image), copies, persists, and returns the canonical path/fileUrl.
  async 'set-appearance-image'(data) {
    const srcP = data?.path;
    const type = data?.type;
    if (!srcP || typeof srcP !== 'string') return { ok: false, reason: 'no_path' };
    const aDir = path.join(app.getPath('userData'), 'appearance');
    const srcResolved = path.resolve(srcP);
    // [win32] Case-insensitive containment (mirrors _isSanctionedImportPath): a settings
    // export/restore path may differ from app.getPath('userData') in drive/case casing.
    const normAppearance = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
    if (!normAppearance(srcResolved).startsWith(normAppearance(aDir) + path.sep)) return { ok: false, reason: 'outside_appearance_dir' };
    if (!fs.existsSync(srcResolved)) return { ok: false, reason: 'file_not_found' };
    return await _persistAppearanceImage(srcResolved, type);
  },
  async 'get-appearance'() {
    const appr = settings.appearance || {};
    const result = {};
    let changed = false;
    if (appr.bg && fs.existsSync(appr.bg)) { result.bg = appr.bg; result.bgFileUrl = pathToFileURL(appr.bg).href; } else if (appr.bg) { delete settings.appearance.bg; changed = true; }
    if (appr.aiAvatar && fs.existsSync(appr.aiAvatar)) { result.aiAvatar = appr.aiAvatar; result.aiAvatarFileUrl = pathToFileURL(appr.aiAvatar).href; } else if (appr.aiAvatar) { delete settings.appearance.aiAvatar; changed = true; }
    if (appr.userAvatar && fs.existsSync(appr.userAvatar)) { result.userAvatar = appr.userAvatar; result.userAvatarFileUrl = pathToFileURL(appr.userAvatar).href; } else if (appr.userAvatar) { delete settings.appearance.userAvatar; changed = true; }
    if (changed) await saveSettings();
    return result;
  },
  async 'reset-appearance'(data) {
    if (settings.appearance) {
      const type = data?.type || 'bg';
      const key = type === 'bg' ? 'bg' : type === 'ai' ? 'aiAvatar' : 'userAvatar';
      delete settings.appearance[key];
      await saveSettings();
    }
    return { ok: true };
  },

  };
};
