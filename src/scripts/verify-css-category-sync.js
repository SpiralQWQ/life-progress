// verify-css-category-sync.js — Diff test for renderer.css category short-code mirror.
//
// Verifies that the category color mapping mirrored in renderer.css stays in
// lock-step with the canonical CATEGORIES in config.js — the single source of
// truth. renderer.css cannot require() config.js, so the category short-codes
// (wk/sd/py/sc/id/cr/sy/un), the per-class `--cat-r/g/b` variables, and the
// `--work/--study/...` CSS variables are all duplicated as literals. If a
// category is added or removed in config.js without updating renderer.css, the
// color mapping silently breaks (a category renders with the default `un`
// color or the CSS vars go stale). Run via:
//   node scripts/verify-css-category-sync.js   (exit 0 = in sync, 1 = drift)
//   npm test                                   (same)
//
// What it checks:
//   - Every config.js CATEGORIES cls short-code has a renderer.css mirror
//     (bare heatmap class `.wk{--cat-r:`, plus `.tl-cat.wk/.hd-cat.wk/.
//     cat-swatch.wk` selectors) and every cssVar (`--work`) is defined.
//   - Every category short-code class found in renderer.css maps back to a
//     config.js CATEGORIES entry (reverse drift: a removed category must not
//     leave an orphaned CSS class behind).
//
// ── Theme regression gate (亮/暗双主题收敛门禁) ──
//   - CSS brace balance (大括号必须成对).
//   - Every var(--x) reference has a matching `--x:` definition (with an
//     allowlist for runtime-injected vars set by renderer.js).
//   - No residual hardcoded color literals (hex / rgb / rgba / hsl / hsla)
//     outside the :root / [data-theme=...] theme blocks; the `body` rule is
//     audited explicitly (验收项 d: "body 无残留硬编码色").
//   - renderer.js inline styles contain no theme-directional hardcoded color
//     literals (white/black overlays, accent/cyan/blue tints, badge colors) —
//     dynamic category fallbacks `_CAT_COLORS[...]||'#xxx'` are allowed.
// These turn the one-time manual checks into a repeatable regression gate.

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.js');
const CSS_FILE = path.join(ROOT, 'renderer.css');

let exitCode = 0;
const results = [];

// config.js is a pure Node module (only requires path/net/dns/fs) — safe to
// require directly as the single source of truth for CATEGORIES.
const config = require(CONFIG_FILE);
const CATS = config.CATEGORIES || {};

const clsToCat = {};     // cls short-code  -> category name
const cssVarToCat = {};  // cssVar (--work) -> category name
for (const name of Object.keys(CATS)) {
  const def = CATS[name];
  if (def && typeof def === 'object' && typeof def.cls === 'string') clsToCat[def.cls] = name;
  if (def && typeof def === 'object' && typeof def.cssVar === 'string') cssVarToCat[def.cssVar] = name;
}

if (Object.keys(clsToCat).length === 0) {
  console.error('ERROR  config.js CATEGORIES not found / empty. Aborting.');
  process.exit(1);
}

const css = fs.readFileSync(CSS_FILE, 'utf8');
// 轮1重构：renderer.js 拆分为 renderer/ 多文件，_syncCatHeatmapCss 等在 renderer/ 下。
// 拼接全部 renderer/*.js 供检查（与拆分前单文件内容一致）。
// P4 目录整改：递归收集 renderer/ 下所有 .js（含 features/ 子目录）
function collectRendererJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectRendererJs(p));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const RENDERER_DIR = path.join(ROOT, 'renderer');
const rendererJsFiles = collectRendererJs(RENDERER_DIR);
let js = '';
for (const f of rendererJsFiles) {
  js += '\n' + fs.readFileSync(f, 'utf8');
}

function check(name, cond, extra) {
  if (cond) {
    results.push(`PASS  ${name}`);
  } else {
    results.push(`FAIL  ${name}${extra ? ': ' + extra : ''}`);
    exitCode = 1;
  }
}

// ── Forward direction: every config cls / cssVar must exist in renderer.css ──

check('renderer.js has _syncCatHeatmapCss (per-class --cat-r/g/b injection)',
  /function\s+_syncCatHeatmapCss/.test(js));

for (const name of Object.keys(CATS)) {
  const def = CATS[name];
  const cls = def.cls;
  const cssVar = def.cssVar;
  // Selector mirrors: .tl-cat.X / .hd-cat.X / .cat-swatch.X
  const sel = new RegExp('\\.(?:tl-cat|hd-cat|cat-swatch)\\.' + cls + '\\b');
  check(`cls '.${cls}' (${name}) has selector mirrors`, sel.test(css));
  // CSS variable definition, e.g. `--work:#6b9cf7` and rgb variant `--work-rgb:`
  const varRe = new RegExp(cssVar + '\\s*:');
  check(`cssVar '${cssVar}' (${name}) is defined`, varRe.test(css));
  const varRgb = new RegExp(cssVar + '-rgb\\s*:');
  check(`cssVar '${cssVar}-rgb' (${name}) is defined`, varRgb.test(css));
}

// ── Reverse direction: every short-code class in renderer.css must exist in config ──

const foundCls = new Set();
// Bare heatmap classes: `.wk{--cat-r:...` (includes the .l1-.l4 groups)
const allBare = /(?:^|[,{\s])\\.([a-z][a-z0-9]*)\\s*\\{[^}]*--cat-r:/g;
let m;
while ((m = allBare.exec(css))) foundCls.add(m[1]);
// Selector mirrors
const allSel = /\\.(?:tl-cat|hd-cat|cat-swatch)\\.([a-z][a-z0-9]*)/g;
while ((m = allSel.exec(css))) foundCls.add(m[1]);

const unknownCls = [];
for (const cls of foundCls) {
  if (!clsToCat[cls]) unknownCls.push(cls);
}
check('no orphaned category short-code classes in renderer.css',
  unknownCls.length === 0,
  unknownCls.length ? 'orphans: .' + unknownCls.join(', .') : '');

// ═══════════════════════ THEME REGRESSION GATE ═══════════════════════
// 把「大括号平衡 / 全部 var() 有定义 / 无残留硬编码色」固化为可重复回归门禁：
// 任何在 :root / [data-theme=...] 之外引入硬编码颜色、或 renderer.js 内联样式
// 塞回主题方向性颜色字面量的改动都会使本脚本 FAIL（验收项 d）。

// 去除 CSS 注释后再做结构统计，避免注释里的花括号/颜色干扰
const cssClean = css.replace(/\/\*[\s\S]*?\*\//g, '');

// 全数值颜色字面量：hex / rgb / rgba / hsl / hsla（允许 .04 这类前导小数点透明度）。
// 注意：`rgba(255,255,255,var(--flash-op,0))` 这类「基色+var() 动态透明度」在
// stripVars 后变成 rgba(255,255,255,) 不会被本正则命中（.flash-layer 白扫光例外）。
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgb|rgba|hsl|hsla)\(\s*\d+(?:\.\d+)?(?:,\s*(?:\.\d+|\d+(?:\.\d+)?)){2,3}\s*\)/g;

// ── (1) 大括号平衡 ──
{
  const openBraces = (cssClean.match(/{/g) || []).length;
  const closeBraces = (cssClean.match(/}/g) || []).length;
  check('CSS brace balance (' + openBraces + ' open / ' + closeBraces + ' close)',
    openBraces === closeBraces,
    openBraces === closeBraces ? '' : 'net ' + (openBraces - closeBraces) + ' unbalanced');
}

// ── (2) 全部 var(--x) 引用均有定义 ──
{
  // 运行时由 renderer.js 注入、不在 renderer.css 静态定义的合法例外：
  //   --cat-r/g/b     _syncCatHeatmapCss() 按 config.js CATEGORIES 注入
  //   --flash-op/dur  applyFlash();  --flow-op/dur  applyFlow()
  //   --bg-color/--bg-opacity  applyBgColor()/applyBgOpacity()
  //   --appearance-bg applyAppearanceBg()
  const RUNTIME_INJECTED_VARS = [
    '--cat-r', '--cat-g', '--cat-b',
    '--flash-op', '--flash-dur', '--flow-op', '--flow-dur',
    '--bg-color', '--bg-opacity', '--appearance-bg',
  ];
  const varRefs = new Set();
  let vm;
  const refRe = /var\((--[a-zA-Z0-9_-]+)/g;
  while ((vm = refRe.exec(cssClean))) varRefs.add(vm[1]);
  const varDefs = new Set();
  const defRe = /(--[a-zA-Z0-9_-]+)\s*:/g;
  while ((vm = defRe.exec(cssClean))) varDefs.add(vm[1]);
  const missingVars = [];
  for (const v of varRefs) {
    if (!varDefs.has(v) && RUNTIME_INJECTED_VARS.indexOf(v) === -1) missingVars.push(v);
  }
  check('all var() references are defined (' + varRefs.size + ' refs / ' + varDefs.size + ' defs)',
    missingVars.length === 0,
    missingVars.length ? 'undefined vars: ' + missingVars.join(', ') : '');
}

// ── (3) 主题块之外无残留硬编码色（含 body 显式复查） ──
{
  // 解析 CSS 顶层规则（处理 @media / @keyframes 的嵌套花括号）
  function parseRules(cssText) {
    const rules = [];
    let depth = 0, selStart = 0, bodyStart = -1, i = 0;
    while (i < cssText.length) {
      const ch = cssText[i];
      if (ch === '{') { if (depth === 0) bodyStart = i + 1; depth++; }
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          rules.push({ selector: cssText.slice(selStart, bodyStart - 1).trim(), body: cssText.slice(bodyStart, i) });
          selStart = i + 1; bodyStart = -1;
        }
      }
      i++;
    }
    return rules;
  }
  const isThemeSel = (sel) => /:root\b|\[data-theme/i.test(sel);
  const stripVars = (s) => s.replace(/var\([^)]*\)/g, ''); // 移除 var()（含 fallback）

  const rules = parseRules(cssClean);
  const hardcodedOutside = [];
  for (const r of rules) {
    if (isThemeSel(r.selector)) continue;
    const bodyNoVars = stripVars(r.body);
    let cm;
    while ((cm = COLOR_RE.exec(bodyNoVars))) hardcodedOutside.push((r.selector || '(root)') + ' → ' + cm[0]);
  }
  check('no residual hardcoded colors outside :root / [data-theme] blocks',
    hardcodedOutside.length === 0,
    hardcodedOutside.length ? hardcodedOutside.slice(0, 6).join('; ') : '');

  // 验收项 d 明确点名：body 无残留硬编码色
  const bodyRule = rules.filter((r) => /^body\s*$/.test(r.selector))[0];
  if (bodyRule) {
    const bodyNoVars = stripVars(bodyRule.body);
    const bodyBad = [];
    let bm;
    while ((bm = COLOR_RE.exec(bodyNoVars))) bodyBad.push(bm[0]);
    check('body rule has no residual hardcoded colors', bodyBad.length === 0, bodyBad.length ? bodyBad.join(', ') : '');
  } else {
    check('body rule found for color audit', false, 'body{...} rule not found in renderer.css');
  }
}

// ── (4) renderer.js 内联样式无主题方向性硬编码色字面量 ──
{
  // 允许的例外：动态分类回退 `_CAT_COLORS[...] || '#xxx'`（单一真源 config.js
  // CATEGORIES 的颜色兜底，非主题方向性）。其余任何硬编码颜色字面量必须 FAIL。
  const jsBad = [];
  let jm;
  while ((jm = COLOR_RE.exec(js))) {
    const before = js.slice(Math.max(0, jm.index - 80), jm.index);
    const isCatFallback = /_CAT_COLORS/.test(before) && /\|\|\s*'?$/.test(before);
    if (!isCatFallback) jsBad.push(jm[0]);
  }
  check('renderer.js inline styles have no hardcoded color literals',
    jsBad.length === 0,
    jsBad.length ? jsBad.slice(0, 6).join(', ') : '');
}

// ── Report ────────────────────────────────────────────────────────────

const header = 'CSS sync + theme regression gate: config.js CATEGORIES vs renderer.css / renderer.js';
console.log(`\n${header}`);
console.log('='.repeat(header.length));
results.forEach(r => console.log(r));
console.log('='.repeat(header.length));
if (exitCode === 0) {
  console.log('PASS: Category short-codes / cssVars in sync; theme vars & colors all converge to var().\n');
} else {
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  console.log(`FAIL: ${fails} mismatch(es) detected. Fix renderer.css / renderer.js (see FAIL lines).\n`);
}

process.exit(exitCode);
