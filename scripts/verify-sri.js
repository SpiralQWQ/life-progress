// verify-sri.js — SRI integrity-hash verifier / regenerator for renderer.js.
//
// Keeps the `integrity="sha384-..."` attribute on the renderer.js <script> tag
// in renderer.html in sync with the on-disk renderer.js file. Every edit to
// renderer.js changes its byte content, so the SHA-384 base64 must be
// recomputed or Chromium/SRI will refuse to load the script (or a stale
// packaged build ships a broken hash).
//
// Usage:
//   node scripts/verify-sri.js            Verify; auto-regenerate stale hash
//   node scripts/verify-sri.js --check    Verify only; exit 1 on drift (CI-safe)
//   npm run verify:sri                    (same as bare run)
//   npm test                              (runs both verify scripts)
//
// Exit codes:
//   0 — In sync (or stale hash was regenerated on bare run)
//   1 — Drift detected (--check mode), or the script tag is missing/malformed
//
// What it checks:
//   - renderer.html contains a <script src="renderer.js" ...> tag
//   - that tag carries an `integrity="sha384-..."` attribute
//   - the hash equals sha384-<base64 SHA-384 of renderer.js>
//
// Bare mode is self-healing: when the hash is stale it rewrites only the
// integrity value in renderer.html so the hash is regenerated immediately
// after any renderer.js change. If the script tag is missing or its integrity
// value is malformed, it fails loudly instead of attempting a risky rewrite.

'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RENDERER_JS = path.join(ROOT, 'renderer.js');
const RENDERER_HTML = path.join(ROOT, 'renderer.html');

// A well-formed SRI value for a SHA-384 hash: "sha384-" + base64 (A-Za-z0-9+/).
const SRI_VALUE_RE = /^sha384-[A-Za-z0-9+/]+$/;
// Locates the renderer.js <script> tag (assumes src is the first attribute).
const SCRIPT_TAG_RE = /<script\s+src="renderer\.js"[^>]*>/;
// Locates the integrity attribute value inside a script tag.
const INTEGRITY_ATTR_RE = /\sintegrity="([^"]*)"/;

function computeHash() {
  const buf = fs.readFileSync(RENDERER_JS);
  const digest = crypto.createHash('sha384').update(buf).digest('base64');
  return 'sha384-' + digest;
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.indexOf('--check') !== -1;

  const expected = computeHash();
  const html = fs.readFileSync(RENDERER_HTML, 'utf-8');
  const tagMatch = SCRIPT_TAG_RE.exec(html);

  if (!tagMatch) {
    console.log(`\nSRI check FAIL: renderer.js <script> tag not found in ${path.basename(RENDERER_HTML)}.`);
    console.log('  Expected a tag like: <script src="renderer.js" integrity="sha384-..." crossorigin="anonymous"></script>\n');
    process.exit(1);
  }

  const tag = tagMatch[0];
  const integrityMatch = INTEGRITY_ATTR_RE.exec(tag);

  if (!integrityMatch) {
    console.log(`\nSRI check FAIL: renderer.js <script> tag has no integrity attribute.`);
    console.log('  Add integrity="sha384-..." to keep the script SRI-protected.\n');
    process.exit(1);
  }

  const current = integrityMatch[1];
  if (!SRI_VALUE_RE.test(current)) {
    console.log(`\nSRI check FAIL: integrity value is malformed (expected sha384-<base64>):`);
    console.log(`  current value: ${JSON.stringify(current)}`);
    console.log(`  Repair renderer.html before continuing.\n`);
    process.exit(1);
  }

  if (current === expected) {
    console.log(`\nSRI check PASS: renderer.js hash is in sync.`);
    console.log(`  integrity="${expected}"\n`);
    process.exit(0);
  }

  console.log(`\nSRI check: renderer.js hash is STALE.`);
  console.log(`  declared:  ${current}`);
  console.log(`  computed:  ${expected}`);

  if (checkOnly) {
    console.log('  (--check mode: no changes written)');
    console.log('  Regenerate with: node scripts/verify-sri.js\n');
    process.exit(1);
  }

  const fixedTag = tag.replace(INTEGRITY_ATTR_RE, ` integrity="${expected}"`);
  const fixedHtml = html.replace(tag, fixedTag);
  fs.writeFileSync(RENDERER_HTML, fixedHtml, 'utf-8');
  console.log(`  REGENERATED integrity attribute in ${path.basename(RENDERER_HTML)}.`);
  console.log('  Run `npm test` after every renderer.js edit to keep SRI in sync.\n');
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = { computeHash, main };
