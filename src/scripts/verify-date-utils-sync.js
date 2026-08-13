// verify-date-utils-sync.js — Schema-level diff test for date utility drift.
//
// Verifies that the date utility functions in preload.js match the canonical
// source in services/date-utils-shared.js, and that renderer.js's mirrored
// MS_PER_DAY stays in lock-step with the canonical value. Run via:
//   node scripts/verify-date-utils-sync.js       (exit 0 = in sync, 1 = drift)
//   npm test                                     (same)
//
// What it checks:
//   - zeroPad2(n)  → exact match (must be byte-identical)
//   - MS_PER_DAY   → exact match
//   - todayKey()   → structural match (normalizes the intentional _timeOffsetMs
//                     difference that preload needs for cross-process time sync)
//   - yesterdayKey()  → same structural match
//   - renderer MS_PER_DAY → exact match (renderer mirrors the constant but
//                     cannot require() services from the sandbox)
//
// Intentional difference tolerated: preload's todayKey/yesterdayKey add
// _timeOffsetMs for Electron cross-process clock sync. The normalization
// pipeline removes this term before comparison so the core logic is verified.

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CANONICAL_FILE = path.join(ROOT, 'services', 'date-utils-shared.js');
const PRELOAD_FILE = path.join(ROOT, 'preload.js');
// 轮1重构：renderer.js 拆分为 renderer/ 多文件，MS_PER_DAY 镜像在 renderer/ 下。
// 拼接全部 renderer/*.js 行供检查。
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
const rendererFiles = collectRendererJs(RENDERER_DIR);
const RENDERER_FILE = rendererFiles[0]; // 兼容下方 path.basename 引用（真实行数在 readLines 拼接）

// ── Extraction helpers ────────────────────────────────────────────────

function readLines(filePath) {
  return fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
}

/**
 * Given an array of lines, find the first line matching `matchPattern`.
 * Then collect lines until the outermost braces are balanced, handling
 * both single-line (`function foo() { ... }`) and multi-line forms.
 * Returns the joined declaration as a single string, or null if not found.
 */
function extractBlock(lines, matchPattern) {
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (matchPattern.test(lines[i].trim())) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) return null;

  // Check if the entire block is on one line (has both `{` and `}`)
  const firstLine = lines[startIdx];
  if (firstLine.includes('{') && firstLine.includes('}')) {
    return firstLine.trim();
  }

  // Multi-line: collect from `{` to matching `}`
  const parts = [firstLine.trim()];
  let depth = 0;
  let started = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (i === startIdx) {
      // Count braces on the first line to establish initial depth
      for (const ch of line) {
        if (ch === '{') { depth++; started = true; }
        else if (ch === '}') depth--;
      }
      if (depth === 0 && started) break; // single-line already handled above
      continue; // first line already pushed
    }
    parts.push(line.trim());
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    if (depth === 0) break;
  }
  return parts.join(' ');
}

/** Collapse all whitespace runs to a single space and trim. */
function normalizeWS(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** Extract a single-line scalar declaration (`const X = value;`) whole, with trailing semicolon stripped. */
function extractScalar(lines, matchPattern) {
  for (const line of lines) {
    if (matchPattern.test(line.trim())) {
      return line.trim().replace(/;\s*$/, '').trim();
    }
  }
  return null;
}

/**
 * Normalize a function body for structural comparison by removing the
 * preload-only _timeOffsetMs term and folding `new Date(Date.now())`
 * back to `new Date()` (semantically identical).
 */
function normalizeForComparison(s) {
  let r = normalizeWS(s);
  // Remove the intentional preload-only _timeOffsetMs term.
  r = r.replace(/\+\s*_timeOffsetMs/g, '');
  r = r.replace(/_timeOffsetMs\s*\+/g, '');
  // Re-collapse whitespace after removal (may create double spaces)
  r = normalizeWS(r);
  // Fold new Date(Date.now()) → new Date() (identical behavior)
  r = r.replace(/new Date\(\s*Date\.now\(\)\s*\)/g, 'new Date()');
  // Normalize semicolons before closing brace
  r = r.replace(/;\s*\}/g, '}');
  return r;
}

// ── Comparison logic ──────────────────────────────────────────────────

const canonicalLines = readLines(CANONICAL_FILE);
const preloadLines = readLines(PRELOAD_FILE);
// renderer/ 多文件拼接行（拆分后 MS_PER_DAY 镜像可能在任一文件，含注释分隔拼接）
const rendererLines = rendererFiles.flatMap(f => readLines(f));

let exitCode = 0;
const results = [];

function check(name, matchPattern, allowOffset) {
  const canonical = extractBlock(canonicalLines, matchPattern);
  const preload = extractBlock(preloadLines, matchPattern);

  if (canonical === null) {
    results.push(`FAIL  ${name}: not found in ${path.basename(CANONICAL_FILE)}`);
    exitCode = 1;
    return;
  }
  if (preload === null) {
    results.push(`FAIL  ${name}: not found in ${path.basename(PRELOAD_FILE)}`);
    exitCode = 1;
    return;
  }

  const a = allowOffset ? normalizeForComparison(canonical) : normalizeWS(canonical);
  const b = allowOffset ? normalizeForComparison(preload) : normalizeWS(preload);

  if (a === b) {
    results.push(`PASS  ${name}`);
  } else {
    results.push(`FAIL  ${name}: implementation drift detected`);
    results.push(`       canonical: ${a}`);
    results.push(`       preload:   ${b}`);
    exitCode = 1;
  }
}

// ── Run checks ────────────────────────────────────────────────────────

check('zeroPad2',      /^function zeroPad2\(/,            false);
check('MS_PER_DAY',    /^const MS_PER_DAY\s*=/,           false);
check('todayKey',      /^function todayKey\(/,            true);
check('yesterdayKey',  /^function yesterdayKey\(/,        true);

// renderer.js also duplicates MS_PER_DAY (the renderer sandbox cannot
// require() services). Verify the mirror stays in lock-step with canonical.
// Scalar declarations are single-line, so extractScalar is used instead of
// extractBlock (whose brace-balancing would swallow the following line).
const canonicalMS = extractScalar(canonicalLines, /^const MS_PER_DAY\s*=/);
const rendererMS = extractScalar(rendererLines, /^const MS_PER_DAY\s*=/);
if (canonicalMS === null) {
  results.push(`FAIL  renderer MS_PER_DAY: not found in ${path.basename(CANONICAL_FILE)}`);
  exitCode = 1;
} else if (rendererMS === null) {
  results.push(`FAIL  renderer MS_PER_DAY: not found in ${path.basename(RENDERER_FILE)}`);
  exitCode = 1;
} else if (canonicalMS === rendererMS) {
  results.push('PASS  renderer MS_PER_DAY');
} else {
  results.push('FAIL  renderer MS_PER_DAY: implementation drift detected');
  results.push(`       canonical: ${canonicalMS}`);
  results.push(`       renderer:  ${rendererMS}`);
  exitCode = 1;
}

// ── Report ────────────────────────────────────────────────────────────

const header = `Date-utils sync check: ${path.basename(CANONICAL_FILE)} vs ${path.basename(PRELOAD_FILE)}`;
console.log(`\n${header}`);
console.log('='.repeat(header.length));
results.forEach(r => console.log(r));
console.log('='.repeat(header.length));
if (exitCode === 0) {
  console.log('PASS: All date utilities in sync.\n');
} else {
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  console.log(`FAIL: ${fails} mismatch(es) detected. Run \`npm test\` after every change.\n`);
}

process.exit(exitCode);
