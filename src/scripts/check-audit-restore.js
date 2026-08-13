// Check+Fix Agent #4 — empirical verification of importConfig audit-restore fix
const path = require('path');
const fs = require('fs');
const os = require('os');
// The in-memory audit ring (_configAuditLog, AUDIT_LOG_MAX=100) is module-level state shared
// across the whole process. Scenarios that expect a clean session (S4 preImport = only the 3
// live entries, S7 preImport = empty, S5/S6 fresh) would otherwise be polluted by leftover
// entries from earlier scenarios and break their expected line counts. Each scenario that
// assumes a fresh session re-requires config.js to isolate the ring it expects.
function freshCfg() {
  // 审计环形状态已随 P5 拆分迁至 services/audit.js（config 经 require 复用模块级环形）。
  // freshCfg 需同时清除 audit 的 require cache，否则环形跨场景残留（S7 ring-only 行数虚高）。
  // P5 端点域拆分后：services/endpoint.js 内部 require audit 绑定旧实例，须一并清 cache，
  // 否则 validate-endpoint 审计写到旧 audit（旧 dataRoot），rootF 计数为 0（S8）。
  // P5 指纹域拆分后：services/fingerprint.js 同样 require audit（loadTrustedFingerprints 等），
  // 清 cache 保持 fingerprint 状态按场景隔离（一致性）。
  const m = path.join(__dirname, '..', 'config.js');
  const a = path.join(__dirname, '..', 'services', 'audit.js');
  const e = path.join(__dirname, '..', 'services', 'endpoint.js');
  const f = path.join(__dirname, '..', 'services', 'fingerprint.js');
  delete require.cache[require.resolve(m)];
  delete require.cache[require.resolve(a)];
  delete require.cache[require.resolve(e)];
  delete require.cache[require.resolve(f)];
  return require(m);
}
let cfg = freshCfg();

function mkSource(n, prefix) {
  const arr = [];
  for (let i = 0; i < n; i++) {
    arr.push({ ts: new Date(1700000000000 + i * 1000).toISOString(), action: 'test-act', detail: { [prefix]: i }, result: 'ok' });
  }
  return arr;
}
function readLines(f) {
  try { return fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim() !== ''); }
  catch (e) { return []; }
}
function uniqueCount(arr) { return new Set(arr.map(x => x.trim())).size; }
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
  if (!cond) process.exitCode = 1;
}

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-a4-'));
  const rootA = path.join(base, 'A');
  const rootB = path.join(base, 'B');
  fs.mkdirSync(rootA, { recursive: true });

  // ── Scenario 1: fresh-root restore, 250 source entries, no dataRoot switch ──
  const src250 = mkSource(250, 's');
  let snap = { dataRoot: rootA, audit: [], auditFile: src250 };
  let ret = await cfg.importConfig(snap);
  let fa = path.join(rootA, 'audit-config.jsonl');
  let la = readLines(fa);
  console.log('S1 lines:', la.length, 'unique:', uniqueCount(la), 'ret:', ret);
  check('S1 fresh-root 250 restore -> 252 lines (250 src + 1 import-config + 1 set-data-root)', la.length === 252, 'got ' + la.length);
  check('S1 no duplicates', uniqueCount(la) === la.length);

  // ── Scenario 2: second import idempotent (no duplicate lines) ──
  ret = await cfg.importConfig(snap);
  la = readLines(fa);
  console.log('S2 after re-import lines:', la.length, 'unique:', uniqueCount(la));
  check('S2 re-import idempotent (still 252)', la.length === 252, 'got ' + la.length);

  // ── Scenario 3: persistConfigAudit no re-append on same root ──
  cfg.persistConfigAudit(rootA);
  la = readLines(fa);
  console.log('S3 after persistConfigAudit lines:', la.length);
  check('S3 persistConfigAudit no re-append', la.length === 252, 'got ' + la.length);

  // ── Scenario 4: dataRoot switch + large source (live ring entries + 250 source) ──
  cfg = freshCfg(); // isolate: fresh ring so preImport = only the 3 live entries below
  // Put 3 live entries into the current session ring (persisted to rootA).
  // Set dataRoot first — otherwise auditLog persists them to BASE/audit-config.jsonl
  // (polluting the repo's own audit file, not rootA as the comment claims).
  cfg.setDataRoot(rootA);
  cfg.auditLog('live-a', { k: 1 }, 'ok');
  cfg.auditLog('live-b', { k: 2 }, 'ok');
  cfg.auditLog('live-c', { k: 3 }, 'ok');
  snap = { dataRoot: rootB, audit: [], auditFile: src250 };
  ret = await cfg.importConfig(snap);
  let fb = path.join(rootB, 'audit-config.jsonl');
  let lb = readLines(fb);
  console.log('S4 lines:', lb.length, 'unique:', uniqueCount(lb), 'ret:', ret);
  check('S4 dataRoot-switch large source -> 256 lines (4 pre = set-data-root + 3 live, + 250 src + 1 set-data-root + 1 import)', lb.length === 256, 'got ' + lb.length);
  check('S4 no duplicates', uniqueCount(lb) === lb.length, 'dup=' + (lb.length - uniqueCount(lb)));

  // ── Scenario 4b: chronological ORDER check (potential NEW bug) ──
  // preImport live entries (ts ~now) should come AFTER the older source entries chronologically.
  const parsedB = lb.map(l => JSON.parse(l));
  const liveIdx = parsedB.map(e => e.action).indexOf('live-a');
  const lastSrcIdx = parsedB.map(e => e.action).lastIndexOf('test-act');
  console.log('S4b live-a at index', liveIdx, 'last source at index', lastSrcIdx, 'total', parsedB.length);
  const firstLive = parsedB.findIndex(e => e.action === 'live-a');
  const sourceRange = parsedB.filter(e => e.action === 'test-act');
  check('S4b chronological: live entries should be AFTER restored source entries', firstLive > lastSrcIdx, 'firstLive=' + firstLive + ' lastSrc=' + lastSrcIdx);

  // persistConfigAudit on new root should not re-append either
  cfg.persistConfigAudit(rootB);
  lb = readLines(fb);
  console.log('S4c after persistConfigAudit(rootB):', lb.length);
  check('S4c no re-append on switched root', lb.length === 256, 'got ' + lb.length);

  // ── Scenario 5: normal restore where file already contains entries (copy-back semantics) ──
  const rootC = path.join(base, 'C');
  fs.mkdirSync(rootC, { recursive: true });
  cfg = freshCfg(); // isolate: fresh ring so preImport is empty (file is the source of truth)
  // Simulate: current session on rootC produced 5 entries, file has them
  cfg.setDataRoot(rootC);
  for (let i = 0; i < 5; i++) cfg.auditLog('local-' + i, { i }, 'ok');
  const fc = path.join(rootC, 'audit-config.jsonl');
  const beforeLines = readLines(fc);
  // Restore a backup whose auditFile is exactly the same entries already in file (copy-back)
  const snapC = { dataRoot: rootC, audit: [], auditFile: beforeLines.map(l => JSON.parse(l)) };
  await cfg.importConfig(snapC);
  const afterLines = readLines(fc);
  console.log('S5 before:', beforeLines.length, 'after:', afterLines.length, 'unique:', uniqueCount(afterLines));
  check('S5 normal restore no duplicate append', afterLines.length === beforeLines.length, 'got ' + afterLines.length);
  check('S5 unique', uniqueCount(afterLines) === afterLines.length);

  // ── Scenario 6: >10000 source (AUDIT_LOG_PERSIST_MAX cap) → trimmed to 10000 ──
  const rootD = path.join(base, 'D');
  fs.mkdirSync(rootD, { recursive: true });
  cfg = freshCfg(); // isolate: fresh ring so preImport does not add leftover entries
  const srcBig = mkSource(10500, 'b');
  await cfg.importConfig({ dataRoot: rootD, audit: [], auditFile: srcBig });
  const fd = path.join(rootD, 'audit-config.jsonl');
  const ld = readLines(fd);
  console.log('S6 lines:', ld.length, 'unique:', uniqueCount(ld));
  check('S6 >10000 source trimmed to 10000', ld.length === 10000, 'got ' + ld.length);
  check('S6 unique after trim', uniqueCount(ld) === ld.length);

  // ── Scenario 7: snapshot with ONLY ring audit (no auditFile), 250 entries, ring capping preserved ──
  const rootE = path.join(base, 'E');
  fs.mkdirSync(rootE, { recursive: true });
  cfg = freshCfg(); // isolate: fresh ring so preImport is empty → exactly 250 src + 1 import-config + 1 set-data-root
  await cfg.importConfig({ dataRoot: rootE, audit: src250, auditFile: [] });
  const fe = path.join(rootE, 'audit-config.jsonl');
  const le = readLines(fe);
  console.log('S7 ring-only source lines:', le.length, 'unique:', uniqueCount(le));
  check('S7 ring-only 250 -> 252 lines (250 src + 1 import-config + 1 set-data-root)', le.length === 252, 'got ' + le.length);

  // ── Scenario 8: re-importing an IDENTICAL exportConfig snapshot with customEndpoint is idempotent ──
  // (non-idempotent-save regression: _validateEndpoint's skipSSRF bypass branch previously audited
  // 'validate-endpoint accepted' unconditionally on every reload/import, so even a true no-op restore
  // grew audit-config.jsonl. Import a realistic exportConfig() snapshot 3x and assert zero growth.)
  const rootF = path.join(base, 'F');
  fs.mkdirSync(rootF, { recursive: true });
  cfg = freshCfg(); // isolate: fresh ring
  const ep8 = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  await cfg.importConfig({ dataRoot: rootF, customEndpoint: ep8, customModel: 'qwen-max', audit: [], auditFile: [] });
  const ff = path.join(rootF, 'audit-config.jsonl');
  const countAction = (f, act) => readLines(f).filter(l => { try { return JSON.parse(l).action === act; } catch (e) { return false; } }).length;
  const snap8 = cfg.exportConfig(); // realistic snapshot carrying ring + persisted tail
  await cfg.importConfig(snap8);
  const lf1 = readLines(ff).length, vf1 = countAction(ff, 'validate-endpoint'), if1 = countAction(ff, 'import-config');
  await cfg.importConfig(snap8);
  const lf2 = readLines(ff).length, vf2 = countAction(ff, 'validate-endpoint'), if2 = countAction(ff, 'import-config');
  await cfg.importConfig(snap8);
  const lf3 = readLines(ff).length, vf3 = countAction(ff, 'validate-endpoint'), if3 = countAction(ff, 'import-config');
  console.log('S8 lines:', lf1 + '/' + lf2 + '/' + lf3, 'validate-endpoint:', vf1 + '/' + vf2 + '/' + vf3, 'import-config:', if1 + '/' + if2 + '/' + if3);
  check('S8 identical exportConfig re-import idempotent (no growth)', lf2 === lf1 && lf3 === lf2, 'got ' + lf1 + '->' + lf2 + '->' + lf3);
  check('S8 validate-endpoint not re-audited on no-op', vf1 === 1 && vf2 === 1 && vf3 === 1, 'got ' + vf1 + '/' + vf2 + '/' + vf3);
  check('S8 import-config marker not persisted on no-op', if2 === if1 && if3 === if2, 'got ' + if1 + '/' + if2 + '/' + if3);

  console.log('DONE exitCode=' + (process.exitCode || 0));
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) {}
})();
