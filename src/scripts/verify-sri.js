// verify-sri.js — 多文件 SRI integrity-hash verifier / regenerator
// 轮1重构：renderer.js 拆分为 renderer/ 多文件，本脚本扫描 renderer.html 中所有
// <script src="renderer/*.js" integrity="..."> 标签，逐个校验/重生成 SRI 哈希。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RENDERER_HTML = path.join(ROOT, 'renderer.html');

// 匹配 renderer/ 下的 .js script 标签（完整标签，含 integrity 属性，允许空值）
const SCRIPT_TAG_RE = /<script\s+src="(renderer\/[^"]+\.js)"([^>]*)>/g;
// 定位 integrity 属性（在标签内）
const INTEGRITY_ATTR_RE = /\sintegrity="[^"]*"/;

function computeHashFor(filePath) {
  const buf = fs.readFileSync(filePath);
  return 'sha384-' + crypto.createHash('sha384').update(buf).digest('base64');
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.indexOf('--check') !== -1;

  const html = fs.readFileSync(RENDERER_HTML, 'utf-8');
  const tags = [...html.matchAll(SCRIPT_TAG_RE)];

  if (!tags.length) {
    console.log(`\nSRI check FAIL: no <script src="renderer/*.js"> tags found in ${path.basename(RENDERER_HTML)}.`);
    console.log('  Expected tags like: <script src="renderer/common.js" integrity="sha384-..." crossorigin="anonymous"></script>\n');
    process.exit(1);
  }

  // 构建替换列表：{start, end, newTag}，从后往前替换避免索引偏移
  const replacements = [];
  let allPass = true;

  for (const m of tags) {
    const src = m[1];
    const tagStart = m.index;
    const tagEnd = tagStart + m[0].length;
    const tag = m[0];
    const filePath = path.join(ROOT, src);

    if (!fs.existsSync(filePath)) {
      console.log(`  FAIL  ${src}: file missing`);
      allPass = false;
      continue;
    }
    const expected = computeHashFor(filePath);
    const intMatch = INTEGRITY_ATTR_RE.exec(tag);
    const current = intMatch ? intMatch[0].replace(/^\s*integrity="/, '').replace(/"$/, '') : '';
    const normalized = current.replace(/^sha384-/, '');

    if (current === expected) {
      console.log(`  PASS  ${src}`);
      continue;
    }
    allPass = false;
    if (current) console.log(`  STALE ${src}`);
    else console.log(`  MISSING integrity for ${src}`);

    if (checkOnly) continue;

    // 重生成：有 integrity 则替换值，无则插入
    let newTag;
    if (intMatch) {
      newTag = tag.slice(0, intMatch.index) + ` integrity="${expected}"` + tag.slice(intMatch.index + intMatch[0].length);
    } else {
      // 插入到 src="..." 属性之后（保持 `<script src=` 前缀，SCRIPT_TAG_RE 可继续匹配）
      newTag = tag.replace(/^<script\s+(src="[^"]*")/, `<script $1 integrity="${expected}"`);
    }
    replacements.push({ start: tagStart, end: tagEnd, newTag });
  }

  if (allPass) {
    console.log(`\nSRI check PASS: all ${tags.length} renderer scripts in sync.`);
    process.exit(0);
  }

  if (checkOnly) {
    console.log('\n  (--check mode: no changes written)');
    console.log('  Regenerate with: node scripts/verify-sri.js\n');
    process.exit(1);
  }

  // 从后往前应用替换
  let out = html;
  for (const r of replacements.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, r.start) + r.newTag + out.slice(r.end);
  }
  fs.writeFileSync(RENDERER_HTML, out, 'utf-8');
  console.log(`  REGENERATED ${replacements.length} integrity attribute(s) in ${path.basename(RENDERER_HTML)}.`);
  console.log('  Run `npm test` after any renderer edit to keep SRI in sync.\n');
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = { computeHashFor, main };
