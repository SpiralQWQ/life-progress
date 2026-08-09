// verify-config-constants-sync.js — Consistency check for analytics constants.
//
// Verifies that the analytics constants consumed by the sandboxed renderer
// (HEATMAP_BLOCKS, BLOCK_MINUTES) flow from config.js — the single source of
// truth — into the preload bridge without any hardcoded numeric mirror. Run via:
//   node scripts/verify-config-constants-sync.js   (exit 0 = consistent, 1 = drift)
//   npm test                                       (same)
//
// Background: preload.js cannot require() config.js (it runs in a sandboxed
// context that lacks fs/path). Instead of mirroring the constants as literals
// (the old design, which allowed silent dual-source drift), main.js now injects
// them into the preload via webPreferences.additionalArguments at BrowserWindow
// creation:
//   '--heatmap-blocks=' + C.HEATMAP_BLOCKS
//   '--block-minutes='  + C.BLOCK_MINUTES
// Because the injected values are direct references to `C.*`, changing config.js
// propagates automatically — there is no second literal to keep in sync.
//
// What this check verifies:
//   - config.js still exports HEATMAP_BLOCKS and BLOCK_MINUTES (numeric).
//   - main.js forwards the corresponding config reference (C.HEATMAP_BLOCKS /
//     C.BLOCK_MINUTES) for each flag passed via additionalArguments.
//   - preload.js still consumes both flags via _injectedConstant('--<flag>').
//
// Scope (by design): only HEATMAP_BLOCKS and BLOCK_MINUTES reach the sandboxed
// renderer (renderer.js reads window.api.HEATMAP_BLOCKS / BLOCK_MINUTES at
// module top-level to lay out the heatmap grid). The other analytics constants
// (HEATMAP_DAYS, WEEK_DAYS, MONTH_DAYS, TOP_N, ACTIVITY_TRUNCATION) are consumed
// exclusively by main-process modules that require() config.js directly, so no
// preload handoff and no guard is needed. If a future renderer/preload consumer
// needs one, add it to CONFIG_TO_FLAG below (plus the corresponding
// additionalArguments entry in main.js createWin).

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.js');
const MAIN_FILE = path.join(ROOT, 'main.js');
const PRELOAD_FILE = path.join(ROOT, 'preload.js');

// ── Extraction helpers ────────────────────────────────────────────────

function readLines(filePath) {
  return fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
}

/**
 * Extract the numeric value of `name` from config.js, e.g. `HEATMAP_BLOCKS: 7 * 24,`
 * or `BLOCK_MINUTES: 10,`. Returns the evaluated number, or null if absent.
 * The RHS is restricted to a pure arithmetic expression (digits, `*`, parens)
 * before evaluation to keep the diff check deterministic and side-effect free.
 */
function extractConstant(lines, name) {
  const re = new RegExp(name + '\\s*:\\s*([^,\\n]+)');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (m) {
      let expr = m[1].split('//')[0].trim().replace(/,\s*$/, '').trim();
      if (!/^[\d\s*()\.]+$/.test(expr)) {
        console.error(`ERROR  ${name}: expression is not a pure numeric constant: "${expr}"`);
        process.exit(1);
      }
      // eslint-disable-next-line no-new-func
      return Function(`'use strict'; return (${expr});`)();
    }
  }
  return null;
}

/**
 * Find the config reference forwarded for a CLI flag in main.js, e.g.
 * `'--heatmap-blocks=' + C.HEATMAP_BLOCKS` → 'C.HEATMAP_BLOCKS'. Returns null if absent.
 */
function extractForwardedRef(lines, flag) {
  const re = new RegExp('--' + flag + "=\\'\\s*\\+\\s*(C\\.[A-Z_]+)");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (m) return m[1];
  }
  return null;
}

/** True if a file references the given injected flag at least once. */
function referencesFlag(lines, flag) {
  return lines.some((l) => l.indexOf('--' + flag) !== -1);
}

// ── Consistency logic ─────────────────────────────────────────────────

// Only constants handed to the sandboxed renderer via preload belong here (see
// header "Scope"). Add a key here only when it gains a main.js
// additionalArguments entry + a preload _injectedConstant() consumer.
const CONFIG_TO_FLAG = {
  HEATMAP_BLOCKS: 'heatmap-blocks',
  BLOCK_MINUTES: 'block-minutes',
};

const configLines = readLines(CONFIG_FILE);
const mainLines = readLines(MAIN_FILE);
const preloadLines = readLines(PRELOAD_FILE);

let exitCode = 0;
const results = [];

for (const [key, flag] of Object.entries(CONFIG_TO_FLAG)) {
  const canonical = extractConstant(configLines, key);

  if (canonical === null) {
    results.push(`FAIL  ${key}: not found in ${path.basename(CONFIG_FILE)}`);
    exitCode = 1;
    continue;
  }

  const expectedRef = 'C.' + key;
  const forwardedRef = extractForwardedRef(mainLines, flag);
  if (forwardedRef === null) {
    results.push(`FAIL  --${flag}: flag not forwarded in ${path.basename(MAIN_FILE)} (expected ${expectedRef})`);
    exitCode = 1;
    continue;
  }
  if (forwardedRef !== expectedRef) {
    results.push(`FAIL  --${flag}: forwarded ${forwardedRef} in ${path.basename(MAIN_FILE)}, expected ${expectedRef}`);
    exitCode = 1;
    continue;
  }

  if (!referencesFlag(preloadLines, flag)) {
    results.push(`FAIL  --${flag}: flag not consumed in ${path.basename(PRELOAD_FILE)}`);
    exitCode = 1;
    continue;
  }

  results.push(`PASS  ${key} (${canonical}) → --${flag} ${expectedRef} → preload`);
}

// ── Report ────────────────────────────────────────────────────────────

const header = 'Config-constants sync check: config.js → main.js → preload.js';
console.log(`\n${header}`);
console.log('='.repeat(header.length));
results.forEach((r) => console.log(r));
console.log('='.repeat(header.length));
if (exitCode === 0) {
  console.log('PASS: Analytics constants flow from a single source of truth.\n');
} else {
  const fails = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`FAIL: ${fails} mismatch(es) detected. Run \`npm test\` after every change.\n`);
}

process.exit(exitCode);
