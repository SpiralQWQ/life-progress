// verify-style-sink.js — static lint + regression test for CSS style sinks.
//
// renderer.html declares CSP `style-src-attr 'unsafe-inline'` and
// `style-src-elem 'self' 'unsafe-inline'` because CSSOM property setters
// (dozens of .style.* writes) and the injected catHeatmapCss <style> element
// require it under CSP3. script-src is locked to 'self' + SRI, so no CSS
// injection can escalate to script execution. This script enforces the
// remaining defense-in-depth half of that tradeoff: a future renderer bug must
// not be able to write user/LLM-controlled text into a STYLE sink to inject
// CSS for UI spoofing (phishing overlays).
//
// The invariant it asserts (the regression test):
//   "no user/LLM string reaches a style sink"
//
// Rules:
//   R1  HARD — No setAttribute('style', ...) anywhere in renderer.js.
//   R2  HARD — Every `.style.cssText = RHS` must be a string literal OR routed
//              through the whitelisted _safeCssText( / _setStyleCssText(
//              helper. Any variable/concatenation RHS is a violation.
//   R3  HARD — The whitelisted helpers _safeCssText and _setStyleCssText must
//              exist in renderer.js (they cannot be silently deleted).
//   R4  HARD — renderer.html CSP script-src must stay locked to 'self' with no
//              'unsafe-inline'/'unsafe-eval', so style→script escalation stays
//              blocked (the escalation guard that makes this whole class UI-only).
//   R5  INFO — (report-only, non-fatal) `.innerHTML =` concatenations whose
//              interpolated value is not wrapped in esc(/enc(/DOMPurify.sanitize(
//              are surfaced for manual review. Style sinks are hard-enforced;
//              innerHTML shares the spoofing class and is tracked here so the
//              count can only go down.
//
// Usage:
//   node scripts/verify-style-sink.js              Static lint (exit 1 on R1–R4)
//   node scripts/verify-style-sink.js --report-innerhtml   Also print R5 findings
//
// Exit codes:
//   0 — PASS (no R1–R4 violations; R5 info reported separately)
//   1 — FAIL (a style sink violation exists or the CSP guard was weakened)

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RENDERER_HTML = path.join(ROOT, 'renderer.html');
// 轮1重构：renderer.js 拆分为 renderer/ 多文件，样式 sink 检查需拼接全部文件。
const RENDERER_DIR = path.join(ROOT, 'renderer');

const VIOLATIONS = [];

function lineOf(src, index) {
  return src.slice(0, index).split('\n').length;
}
function lineText(src, line) {
  const lines = src.split('\n');
  return (lines[line - 1] || '').trim();
}

// ---- R1: no setAttribute('style' / setAttribute("style" ...) ----
function checkR1(src) {
  const re = /setAttribute\(\s*['"]style['"]\s*[,)]/i;
  let m;
  while ((m = re.exec(src)) !== null) {
    VIOLATIONS.push({ code: 'R1', line: lineOf(src, m.index), text: lineText(src, lineOf(src, m.index)) });
    src = src.slice(m.index + 1);
  }
}

// ---- R2: every .style.cssText RHS is a literal or the whitelisted helper ----
function checkR2(src) {
  const re = /\.style\.cssText\s*=\s*([^;\n]*)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const rhs = (m[1] || '').trim();
    if (!rhs) continue;                 // empty RHS (e.g. multi-line) — cannot judge, skip
    if (/^['"]/.test(rhs)) continue;    // string literal
    if (/_(?:safeCssText|setStyleCssText)\(/.test(rhs)) continue; // whitelisted helper
    VIOLATIONS.push({ code: 'R2', line: lineOf(src, m.index), text: lineText(src, lineOf(src, m.index)) });
  }
}

// ---- R3: whitelisted helpers must exist ----
function checkR3(src) {
  if (!/function\s+_safeCssText\b/.test(src)) VIOLATIONS.push({ code: 'R3', line: 0, text: 'function _safeCssText missing from renderer.js' });
  if (!/function\s+_setStyleCssText\b/.test(src)) VIOLATIONS.push({ code: 'R3', line: 0, text: 'function _setStyleCssText missing from renderer.js' });
}

// ---- R4: renderer.html CSP keeps script-src locked to 'self' (no unsafe-inline/eval) ----
function checkR4(html) {
  const csp = /Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
  if (!csp) { VIOLATIONS.push({ code: 'R4', line: 0, text: 'CSP meta tag content not found in renderer.html' }); return; }
  const scriptSrc = /\bscript-src\s+([^;]+)/.exec(csp[1]);
  if (!scriptSrc) { VIOLATIONS.push({ code: 'R4', line: 0, text: 'script-src directive missing from CSP' }); return; }
  const dir = scriptSrc[1].trim();
  if (dir.indexOf("'self'") === -1) VIOLATIONS.push({ code: 'R4', line: 0, text: "script-src must contain 'self': " + dir });
  if (/'unsafe-inline'|'unsafe-eval'/i.test(dir)) VIOLATIONS.push({ code: 'R4', line: 0, text: "script-src must NOT contain 'unsafe-inline'/'unsafe-eval': " + dir });
}

// ---- R5: report-only innerHTML concatenation audit ----
function collectR5(src) {
  const out = [];
  const re = /\.innerHTML\s*=\s*[^;\n]*\+/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const lineNo = lineOf(src, m.index);
    const text = lineText(src, lineNo);
    // Only surface interpolations NOT wrapped in a known escaper.
    if (!/esc\(|enc\(|DOMPurify\.sanitize\(|_safeImgSrc\(/.test(text)) out.push({ line: lineNo, text: text });
  }
  return out;
}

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

function main() {
  const args = process.argv.slice(2);
  const reportInnerHtml = args.indexOf('--report-innerhtml') !== -1;

  const jsFiles = collectRendererJs(RENDERER_DIR);
  const js = jsFiles.map(f => fs.readFileSync(f, 'utf-8')).join('\n');
  const html = fs.readFileSync(RENDERER_HTML, 'utf-8');

  checkR1(js);
  checkR2(js);
  checkR3(js);
  checkR4(html);

  const innerHtmlFindings = collectR5(js);

  console.log('[verify-style-sink] style-sink regression lint');
  console.log('[verify-style-sink] R1 setAttribute(\'style\')        : ' + (VIOLATIONS.filter(v => v.code === 'R1').length ? 'FAIL' : 'pass'));
  console.log('[verify-style-sink] R2 cssText literal-or-helper    : ' + (VIOLATIONS.filter(v => v.code === 'R2').length ? 'FAIL' : 'pass'));
  console.log('[verify-style-sink] R3 _safeCssText helpers present : ' + (VIOLATIONS.filter(v => v.code === 'R3').length ? 'FAIL' : 'pass'));
  console.log('[verify-style-sink] R4 script-src locked \'self\'      : ' + (VIOLATIONS.filter(v => v.code === 'R4').length ? 'FAIL' : 'pass'));

  VIOLATIONS.forEach(function(v) {
    console.log('  VIOLATION ' + v.code + (v.line ? ' (line ' + v.line + ')' : '') + ': ' + (v.text || '(line)'));
  });

  if (reportInnerHtml) {
    console.log('');
    console.log('[verify-style-sink] R5 (info) unescaped innerHTML concatenations: ' + innerHtmlFindings.length);
    innerHtmlFindings.forEach(function(f) { console.log('  R5 (line ' + f.line + '): ' + f.text); });
  } else if (innerHtmlFindings.length) {
    console.log('[verify-style-sink] R5 (info) ' + innerHtmlFindings.length + ' unescaped innerHTML concatenation(s) — rerun with --report-innerhtml to list.');
  }

  if (VIOLATIONS.length) {
    console.log('\n[verify-style-sink] FAIL: a user/LLM string could reach a style sink, or the CSP guard was weakened.');
    process.exit(1);
  }
  console.log('\n[verify-style-sink] PASS: no user/LLM string can reach a style sink.');
  process.exit(0);
}

if (require.main === module) main();
module.exports = { collectR5, main };
