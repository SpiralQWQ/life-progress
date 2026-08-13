// handlers/visual.js — 外观视觉设置 (P1) IPC handlers
// 高风险专项拆分：从 main.js _visualHandlers 拆出（ctx 注入 settings/saveSettings/_invalidateSettingsCache/_VISUAL_DEFAULTS）


module.exports = function createHandlers(ctx) {
  const { settings, saveSettings, _invalidateSettingsCache, _VISUAL_DEFAULTS } = ctx;
  return {

  'get-visual-settings'() { return { fontSize: settings.fontSize ?? _VISUAL_DEFAULTS.fontSize, bgOpacity: settings.bgOpacity ?? _VISUAL_DEFAULTS.bgOpacity, bgColor: settings.bgColor ?? _VISUAL_DEFAULTS.bgColor, flashIntensity: settings.flashIntensity ?? 0, flowIntensity: settings.flowIntensity ?? 0 }; },
  async 'set-visual-setting'(data) {
    if (!data?.key) return { ok: false, reason: 'key required' };
    const ALLOWED_VISUAL_KEYS = ['fontSize','bgOpacity','bgColor','flashIntensity','flowIntensity'];
    if (!ALLOWED_VISUAL_KEYS.includes(data.key)) return { ok: false, reason: 'invalid_key' };
    // Type/range validation per key so a bad value can't corrupt settings.json or
    // the renderer's visual layout (NaN/string fontSize, out-of-range opacity, etc.).
    const v = data.value;
    let validated;
    switch (data.key) {
      case 'fontSize':
        if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: 'invalid_value' };
        validated = Math.min(Math.max(v, 8), 40);
        break;
      case 'bgOpacity':
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return { ok: false, reason: 'invalid_value' };
        validated = v;
        break;
      case 'flashIntensity':
      case 'flowIntensity':
        // Renderer sends these on a 0-100 slider scale (applyFlash/applyFlow forward the raw
        // slider value), so validate [0,100] — [0,1] would silently reject every non-zero save.
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) return { ok: false, reason: 'invalid_value' };
        validated = v;
        break;
      case 'bgColor':
        if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) return { ok: false, reason: 'invalid_value' };
        validated = v;
        break;
      default:
        return { ok: false, reason: 'invalid_key' };
    }
    settings[data.key] = validated;
    _invalidateSettingsCache(); await saveSettings();
    return { ok: true };
  },

  };
};
