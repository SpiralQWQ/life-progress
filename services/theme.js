// theme.js — 亮/暗双主题：主题值归一化（单一真源）
//
// 借鉴 Joplin / SiYuan 主题体系思路：轻量变量化，仅亮/暗两套 CSS 变量，
// 不做主题市场。值由 main.js _themeHandlers 持久化到 settings.json（theme 字段），
// 渲染层负责切换 html[data-theme]（dark 为默认，light 为覆盖层）。
//
// 容错铁律（与 customize.js / manual.js / helpers.js 一致）：
//   normalizeTheme 对任何非法 / 缺失 / 非字符串输入一律回退 DEFAULT_THEME（'dark'），
//   绝不 throw、绝不影响主流程；本模块不 require('../main') 与 './summary'，
//   只依赖内置常量（无外部依赖），避免循环引用。

// 合法主题值集合（复制返回，避免外部篡改）
var VALID_THEMES = ['dark', 'light'];
// 默认主题：无配置 / 非法值时的回退（任务约定默认 dark）
var DEFAULT_THEME = 'dark';

// 归一化主题值：非字符串 → DEFAULT_THEME；命中合法值 → 原值（小写）；其余 → DEFAULT_THEME。
function normalizeTheme(value) {
  if (typeof value === 'string') {
    var v = value.toLowerCase();
    for (var i = 0; i < VALID_THEMES.length; i++) {
      if (v === VALID_THEMES[i]) return v;
    }
  }
  return DEFAULT_THEME;
}

module.exports = {
  VALID_THEMES: VALID_THEMES.slice(),
  DEFAULT_THEME: DEFAULT_THEME,
  normalizeTheme: normalizeTheme,
};
