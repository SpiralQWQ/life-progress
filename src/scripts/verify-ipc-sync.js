// verify-ipc-sync.js — 轮8：校验 preload CMD_WHITELIST 覆盖 renderer 实际调用的所有命令
// 目标：杜绝"renderer 调用但白名单缺"（= 被 preload 拦截 = 断链）
// 真源 = renderer 的 window.api.cmd('xxx') 调用点（preload 注释亦如此审计）
//   renderer 调用但白名单缺 → FAIL（断链，必须补白名单）
//   白名单有但 renderer 未调用 → WARN（冗余，可接受，不阻塞）
const fs = require('fs');
const path = require('path');

function extractWhitelist() {
  const preload = fs.readFileSync(path.resolve('src/preload.js'), 'utf8');
  const wl = new Set();
  const start = preload.indexOf('CMD_WHITELIST');
  if (start === -1) return wl;
  const re = /'([a-z][a-z0-9-]*)'/g;
  let m;
  while ((m = re.exec(preload))) if (m.index > start) wl.add(m[1]);
  return wl;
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

// renderer 实际调用的命令（window.api.cmd('xxx') / .cmd('xxx')
function extractRendererCalls() {
  const calls = new Set();
  const rdir = path.resolve('src/renderer');
  const files = collectRendererJs(rdir);
  const re = /\.cmd\(\s*'([^']+)'/g;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    let m;
    while ((m = re.exec(src))) calls.add(m[1]);
  }
  return calls;
}

const wl = extractWhitelist();
const calls = extractRendererCalls();
let broken = [], redundant = [];
for (const c of calls) if (!wl.has(c)) broken.push(c);
for (const c of wl) if (!calls.has(c)) redundant.push(c);

console.log('preload 白名单命令:', wl.size);
console.log('renderer 实际调用命令:', calls.size);
console.log('\n🔴 断链（renderer 调用但白名单缺）:', broken.length);
for (const c of broken.slice(0, 30)) console.log('   ' + c);
console.log('⚠️ 冗余（白名单有 renderer 未调）:', redundant.length);
for (const c of redundant.slice(0, 15)) console.log('   ' + c);

console.log('\n═══ 结论: ' + (broken.length ? '存在断链 ❌' : '无断链 ✅') + ' ═══');
process.exit(broken.length ? 1 : 0);
