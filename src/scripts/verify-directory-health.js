// verify-directory-health.js — 目录健康检查（防架构腐化，目录整改结项后长期守卫）
// 约束（目录契约 §五 硬规则 + 治理总则）：
//   ① services/ 新服务文件 >1200 行 → FAIL（防堆山，业务应按职责拆 <domain>.js）
//   ② handlers/ 新 handler >800 行 → FAIL（handler 应薄路由，业务下沉 services）
//   ③ main.js/config.js >2500 行 → WARN（历史遗留提示，建议继续下沉）
//   ④ services/ 顶层业务服务缺 index.js 出口 → FAIL（统一出口强制）
//   ⑤ src/ 下禁止后缀命名目录（js/ ts/ vue/ go/ css/…）→ FAIL（目录必须反映职责）
//   ⑥ src/services 下业务文件嵌套 >3 层 → FAIL
// 历史遗留超阈值文件进「豁免清单」→ 只提示不阻塞；新增文件不在豁免 → 超阈值即 FAIL。
// 豁免清单本身即「待拆分提示」，未来拆分后应移出清单。
'use strict';
const fs = require('fs');
const path = require('path');

const SRV_MAX = 1200, HDR_MAX = 800, MAIN_MAX = 2500;
// 历史遗留超阈值（已验收通过，拆分后移出清单）
const SRV_EXEMPT = new Set(['importer.js']);    // 1819 行（导入域，建议后续继续拆）
const HDR_EXEMPT = new Set(['data-mgmt.js']);   // 1188 行（P3 已减半，仍超阈值）

let failures = [], warnings = [];

function lineCount(f) { try { return fs.readFileSync(f, 'utf8').split('\n').length; } catch (e) { return 0; } }

// ① ② 大文件检查
const srvDir = path.resolve('src/services');
for (const f of fs.readdirSync(srvDir)) {
  if (!f.endsWith('.js') || f === 'index.js' || f.endsWith('.worker.js')) continue;
  const n = lineCount(path.join(srvDir, f));
  if (n > SRV_MAX) {
    if (SRV_EXEMPT.has(f)) warnings.push(`services/${f} ${n} 行（历史遗留豁免，建议后续按职责拆分）`);
    else failures.push(`services/${f} ${n} 行超过阈值 ${SRV_MAX}（新服务不应堆山，按职责拆 services/<domain>.js）`);
  }
}
const hdrDir = path.resolve('src/handlers');
for (const f of fs.readdirSync(hdrDir)) {
  if (!f.endsWith('.js')) continue;
  const n = lineCount(path.join(hdrDir, f));
  if (n > HDR_MAX) {
    if (HDR_EXEMPT.has(f)) warnings.push(`handlers/${f} ${n} 行（历史遗留豁免，业务应下沉 services）`);
    else failures.push(`handlers/${f} ${n} 行超过阈值 ${HDR_MAX}（handler 应薄路由，业务下沉 services）`);
  }
}
// ③ 主文件 WARN
for (const f of ['src/main.js', 'src/config.js']) {
  const n = lineCount(path.resolve(f));
  if (n > MAIN_MAX) warnings.push(`${f} ${n} 行（建议继续按职责下沉，避免堆山）`);
}

// ④ services/index.js 完整性
const idx = fs.readFileSync(path.resolve('src/services/index.js'), 'utf8');
const missing = [];
for (const f of fs.readdirSync(srvDir)) {
  if (!f.endsWith('.js') || f === 'index.js' || f.endsWith('.worker.js')) continue;
  const base = f.replace(/\.js$/, '');
  if (!idx.includes(`require('./${base}')`) && !idx.includes(`require("./${base}")`)) missing.push(f);
}
if (missing.length) failures.push(`services/index.js 缺少出口: ${missing.join(', ')}（新增服务必须进统一出口）`);

// ⑤ 后缀目录（src/ 递归，禁 js/ ts/ vue/ go/ css/ jsx/ tsx/）
const BAD_DIRS = new Set(['js', 'ts', 'vue', 'go', 'css', 'jsx', 'tsx']);
const badDirs = [];
(function walkDir(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    if (BAD_DIRS.has(e.name)) badDirs.push(path.relative(path.resolve('src'), path.join(dir, e.name)));
    walkDir(path.join(dir, e.name));
  }
})(path.resolve('src'));
if (badDirs.length) failures.push(`禁止后缀命名目录: ${badDirs.join(', ')}（目录必须反映职责，非文件类型）`);

// ⑥ 嵌套深度（src/services 下业务文件相对目录段数 ≤2 层）
const deep = [];
(function walkServices(dir, depth) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkServices(p, depth + 1);
    else if (e.isFile() && e.name.endsWith('.js') && depth > 2) deep.push(path.relative(path.resolve('src/services'), p));
  }
})(srvDir, 0);
if (deep.length) failures.push(`目录嵌套超过 3 层: ${deep.join(', ')}（src/services 下最多 2 层子目录）`);

console.log('═══ 目录健康检查 ═══');
console.log('🔴 违规:', failures.length);
for (const f of failures) console.log('   ❌ ' + f);
console.log('⚠️ 提示:', warnings.length);
for (const w of warnings) console.log('   ⚠️ ' + w);
console.log('\n═══ 结论: ' + (failures.length ? '存在违规 ❌ 打回' : '目录健康 ✅') + ' ═══');
process.exit(failures.length ? 1 : 0);
