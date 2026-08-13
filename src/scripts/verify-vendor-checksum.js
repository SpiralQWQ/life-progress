// verify-vendor-checksum.js — integrity pinner for vendored third-party files.
//
// Vendored copies are NOT covered by `npm audit` and have no SRI pinning, so we
// pin a SHA-256 checksum here and verify it at build/start time. Any silent
// tampering or accidental drift of a vendored file fails the build/start loudly
// instead of shipping an unreviewed binary.
//
// Why this file exists / what the residual is:
//   - vendor/xlsx is SheetJS 'xlsx' 0.20.3, the final unmaintained Community
//     Edition release. Upstream no longer patches it (last advisory
//     CVE-2023-30533, prototype pollution, was fixed only up to 0.19.3).
//   - It is used ONLY to WRITE XLSX in the main process (main.js) — workbooks
//     are built from the app's own local JSON, never parsed from untrusted
//     files — which bounds the exposure to a known, accepted residual.
//   - If the XLSX writer is ever extended to parse user-supplied workbooks,
//     migrate to a maintained library (e.g. 'exceljs') instead of pinning more.
//
// Usage:
//   node scripts/verify-vendor-checksum.js            Verify only; exit 1 on drift
//   node scripts/verify-vendor-checksum.js --check    Same as bare run
//   npm run verify:vendor
//   npm test / npm start                              Runs it via package.json
//
// Exit codes:
//   0 — All pinned files match their recorded SHA-256
//   1 — A pinned file is missing, or its checksum drifted
//
// Adding a new vendored file: compute its sha256 (`sha256sum <file>` on
// Linux/Git-Bash, `Get-FileHash <file> -Algorithm SHA256` on PowerShell) and
// add an entry to PINNED_SHA256 below.

'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 脚本位于 src/scripts/，项目根 = __dirname/../..（目录重构 X：源码进 src/，vendor 仍在项目根）
const ROOT = path.resolve(__dirname, '..', '..');

// Pinned SHA-256 (hex) of vendored files, keyed by repo-relative path.
// Regenerated only on a deliberate, reviewed version bump of the vendored copy.
const PINNED_SHA256 = {
  // SheetJS 'xlsx' 0.20.3 (Community Edition, unmaintained upstream).
  // Loaded at runtime via require('./vendor/xlsx') in main.js. Write-only use.
  'vendor/xlsx/xlsx.js': 'fd159f1e2d694e12cd0709c1ec1b63c6e1f045d2c4ce857a346f9b965798cbfa',
  // Codepage tables (charset handling) — required unconditionally by xlsx.js at load time.
  'vendor/xlsx/dist/cpexcel.js': '5f0cc8cc3c764e924a2877f32dcd93709756d0b6c26d2471bfd911ce6f8e81c2',
};

function verifyAll() {
  let ok = true;
  const results = [];
  for (const [rel, pinned] of Object.entries(PINNED_SHA256)) {
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) {
      results.push(`FAIL  ${rel}  MISSING`);
      console.log(`\nVENDOR CHECK FAIL: ${rel} is missing.`);
      ok = false;
      continue;
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual === pinned) {
      results.push(`PASS  ${rel}  sha256:${actual}`);
      console.log(`  PASS  ${rel}  sha256:${actual}`);
    } else {
      console.log(`\nVENDOR CHECK FAIL: ${rel} checksum drift.`);
      console.log(`  pinned:  sha256:${pinned}`);
      console.log(`  actual:  sha256:${actual}`);
      console.log('  Vendored files must not be modified outside a deliberate, reviewed');
      console.log('  version bump. If the copy was updated intentionally, re-pin this script.');
      ok = false;
    }
  }
  const label = ok ? 'PASS' : 'FAIL';
  console.log(`\nVendor checksum check ${label} (${Object.keys(PINNED_SHA256).length} file(s)).\n`);
  return { ok, results };
}

function main() {
  const { ok } = verifyAll();
  process.exit(ok ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = { PINNED_SHA256, verifyAll, main };
