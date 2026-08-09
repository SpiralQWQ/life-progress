// verify-direnc-readers.js — 数据读取一致性守卫（search.js 修复的回归防护）
// 背景：dirEncrypt（P3 目录级 AES-GCM 加密）覆盖 diaries + log-details。
// search.js 曾对 log-details/diaries 走 DIRENC.readJson，却对 summaries/manual-notes/imported/
// user-custom 用原生 fsp.readFile —— 一旦 dirEncrypt 范围扩展或数据根含加密文件，全文搜索会对
// 这些源静默返回空/乱码。修复后本脚本断言：数据视图读取器（文件名含 search/timeline/index）
// 对六个数据源（summaries/diaries/log-details/manual-notes/imported/user-custom）的文件内容读取
// 必须全部走 DIRENC 透明原语，不得混用原生 readFile；否则 FAIL。
// 其他模块若对加密源（diaries/log-details）裸读则给出 WARN（导出/备份/导入等明文读写属刻意，
// 但加密启用时会读到密文字节，须人工确认语义），不阻断退出码。
// 用法：node scripts/verify-direnc-readers.js
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// 六个数据源目录名（config 常量 SUMM_DIR/DIARY_DIR/LOG_DETAIL_DIR 及同根 sibling 目录）
const STORE_RE = /(summaries|diaries|log-details|manual-notes|imported|user-custom)/;
// 原生文件内容读取调用：readFileSync / fsp.readFile / .readFile(，捕获首个括号参数（路径表达式）
const RAW_READ_RE = /(?:readFileSync|\bfsp\.readFile|\.readFile)\s*\(([^)]*)\)/g;
// DIRENC 透明读取原语接线标记
const DIRENC_RE = /DIRENC\.(readText|readJson)/;
// 当前实际被 dirEncrypt 加密的目录（encrypted store）
const ENCRYPTED_STORE_RE = /(diaries|log-details)/;
// 数据视图读取器：供搜索/索引/时间线等「把文件内容读进来做检索展示」的模块
const IS_VIEW_READER_RE = /(search|timeline|index)/;

function scanFile(file) {
  const src = fs.readFileSync(file, 'utf8');
  const isViewReader = IS_VIEW_READER_RE.test(path.basename(file));
  const usesDirenc = DIRENC_RE.test(src);
  const rawReads = [];
  let m;
  RAW_READ_RE.lastIndex = 0;
  while ((m = RAW_READ_RE.exec(src)) !== null) {
    const arg = m[1] || '';
    if (STORE_RE.test(arg)) {
      rawReads.push({
        line: src.slice(0, m.index).split('\n').length,
        call: m[0].replace(/\s+/g, ' ').trim(),
        store: arg
      });
    }
  }
  return { file, isViewReader, usesDirenc, rawReads };
}

const targets = [];
function collect(dir) {
  let items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of items) {
    if (ent.name === 'node_modules' || ent.name === 'vendor' || ent.name === 'scripts') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collect(full);
    else if (ent.name.endsWith('.js')) targets.push(full);
  }
}
collect(ROOT);

let failCount = 0;
const out = [];
for (const f of targets) {
  const r = scanFile(f);
  if (!r.rawReads.length) continue;
  const rel = path.relative(ROOT, f);
  if (r.isViewReader) {
    failCount += r.rawReads.length;
    out.push('FAIL  ' + rel + ' 数据视图读取器对数据源裸读，须改走 DIRENC.readText/readJson:');
    for (const rr of r.rawReads) out.push('        L' + rr.line + '  ' + rr.call);
  } else if (r.rawReads.some((rr) => ENCRYPTED_STORE_RE.test(rr.store))) {
    const encStores = r.rawReads.filter((x) => ENCRYPTED_STORE_RE.test(x.store))
      .map((x) => x.store.match(/(diaries|log-details)/)[0]);
    out.push('WARN  ' + rel + ' 对加密源(' + Array.from(new Set(encStores)).join(',') + ')裸读——启用加密时会读到密文字节（导出/备份/导入类刻意明文可忽略；视图类须改接 DIRENC）:');
    for (const rr of r.rawReads) out.push('        L' + rr.line + '  ' + rr.call);
  }
}

console.log(out.join('\n') || '(clean: 无数据源裸读告警)');
console.log('[verify-direnc-readers] scanned ' + targets.length + ' JS files; ' +
  (failCount ? 'FAIL — 视图读取器存在 ' + failCount + ' 处数据源裸读' : 'PASS — 所有数据视图读取器均经 DIRENC 读取'));
process.exit(failCount === 0 ? 0 : 1);
