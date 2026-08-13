// services/export/packages.js — 整包导出（E组：单日 exportDay / 区间 exportRange）
// 轮3重构：从 services/export.js 拆出（依赖 core + renderers + manual-notes）
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../../config');
const S = require('../summary');
const PRIV = require('../privacy');
const { _atomicWriteText, _atomicWriteJson, _sanitizeError } = require('../helpers');
const core = require('./core');
const { _exportsDir, _rangeInfo, _rangeKeys, _fmtDuration, _distText, _catBreakdownText,
        _loadDayLogMasked, _strBytes, _jsonBytes, _restoreRaw, _loadManualNotes,
        _loadDayLog, _fallbackLog, MAX_RANGE_DAYS, customize,
        _exportRootFor, _maskExportFields } = core;
const { exportMarkdownDay, _renderDayText } = require('./renderers');
const { _manualNotesText, _manualNotesHtml } = require('./manual-notes');

async function exportDay(dayKey, opts) {
  opts = opts || {};
  const rootDir = _exportRootFor(dayKey);
  await fsp.mkdir(rootDir, { recursive: true });
  const files = [];
  // 备份形状镜像目标：单日包 root=本日目录；区间包（exportRange 传入）为 <from>_<to> 根。
  // packageFiles = 镜像文件相对 packageRoot 的清单，供 main.js _importDataFromDir
  // （要求包根含 YYYY-MM 截图目录 / summaries/ / diaries/）识别并完整还原。
  const packageRoot = opts.packageRoot || rootDir;
  const packageFiles = [];

  // 还原源是否写原始未打码数据：rawForRestore=true 时 JSON 还原源（summaries/diary/log-details/
  // manual-notes + 备份镜像）无损，共享导出保持打码（human-readable 渲染一律走打码版 log）
  const rawRestore = _restoreRaw(opts);

  // 当日日志（打码后）只读取一次，供 .md / .txt / log-details.json 复用，避免重复读盘
  const log = await _loadDayLogMasked(dayKey);
  // rawForRestore 时另取一份「原始未打码」日志供 log-details.json 无损还原（渲染仍用打码版）
  let logRaw = null;
  if (rawRestore) {
    logRaw = await _loadDayLog(dayKey);
    if (!logRaw) logRaw = await _fallbackLog(dayKey);
  }

  // 手动补记只读取一次，供 .md / .txt / manual-notes.json 复用，避免重复读盘
  const manualNotes = await _loadManualNotes(dayKey);

  // 1. <dayKey>.md —— exportMarkdownDay 全量（复用已加载的 masked log 与 manual notes）
  const md = await exportMarkdownDay(dayKey, opts, log, manualNotes);
  await _atomicWriteText(path.join(rootDir, dayKey + '.md'), md);
  files.push({ relative: dayKey + '.md', size: _strBytes(md) });

  // 2. <dayKey>.txt —— 纯文本简化版（末尾追加手动补记，保持内容完整）
  const txt = _renderDayText(log || { date: dayKey }, dayKey) + _manualNotesText(manualNotes);
  await _atomicWriteText(path.join(rootDir, dayKey + '.txt'), txt);
  files.push({ relative: dayKey + '.txt', size: _strBytes(txt) });

  // 3. summaries.json —— 当日 10 分钟小结数组（共享导出：P2 排除 + 敏感字段打码；
  //    rawForRestore：写入原始未打码数据，保证还原无损）
  const summs = rawRestore
    ? (await S.loadSummaries(dayKey))
    : _maskExportFields(PRIV.filterBlocksExcluded(await S.loadSummaries(dayKey)));
  await _atomicWriteJson(path.join(rootDir, 'summaries.json'), summs);
  files.push({ relative: 'summaries.json', size: _jsonBytes(summs) });

  // 4. diary.json —— 当日日记（缺失不写，避免空占位文件被还原成假空日记；共享导出对
  //    summary/top3/highlights/todos/suggestions/tips 打码；rawForRestore 写入原始数据保证还原保真）
  const diary = rawRestore
    ? (await S.loadDiary(dayKey))
    : _maskExportFields(PRIV.filterExcluded(await S.loadDiary(dayKey)));
  const diaryOut = diary;
  if (diaryOut) {
    await _atomicWriteJson(path.join(rootDir, 'diary.json'), diaryOut);
    files.push({ relative: 'diary.json', size: _jsonBytes(diaryOut) });
  }

  // 4b. manual-notes.json —— 结构化手动补记快照（恢复端可据此重建 manual 存储；
  //    共享导出内容打码；rawForRestore 写入原始数据保证还原保真、防重复注入）
  const notesOut = { notes: Array.isArray(manualNotes) ? (rawRestore ? manualNotes : _maskExportFields(manualNotes)) : [] };
  await _atomicWriteJson(path.join(rootDir, 'manual-notes.json'), notesOut);
  files.push({ relative: 'manual-notes.json', size: _jsonBytes(notesOut) });

  // 4b2. user-custom/ —— 递归拷贝用户自定义层（项目别名、分类覆盖、天标签、goals.json，
  // 及 pipes/ 等子目录：pipes 插件 state.json / out/*.md），复用 backup-data 同源
  // summary.copyDirContents —— 覆盖范围与 main.js backup 的 DATA_SIBLING_DIRS ['user-custom']
  // 一致，使目录导出包不再静默丢弃 pipes 插件定义/调度状态/生成报告。
  try {
    const ucSrc = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
    const ucDstDir = path.join(rootDir, 'user-custom');
    const ucCopy = await S.copyDirContents(ucSrc, ucDstDir, false);
    if (ucCopy.copied || ucCopy.overwritten) {
      // 源目录 1:1 递归复制，按源枚举生成 manifest 文件清单（避免复用旧导出目录时的残留文件污染）
      const collect = async (dir, rel) => {
        let entries = [];
        try { entries = await fsp.readdir(dir); } catch (e) { return; }
        for (const e of entries) {
          const p = path.join(dir, e);
          const r = rel + '/' + e;
          let st = null;
          try { st = await fsp.stat(p); } catch (e2) { continue; }
          if (st.isDirectory()) { await collect(p, r); continue; }
          files.push({ relative: r, size: st.size });
        }
      };
      await collect(ucSrc, 'user-custom');
    }
  } catch (e) { console.warn('[export] user-custom copy failed', dayKey, _sanitizeError(e && e.message)); }

  // 4c. log-details.json —— 当日日志详情结构化副本（共享导出已打码；rawForRestore 写入
  //     原始未打码日志 logRaw），导出包可确定性还原完整日志
  const logOut = (log || logRaw) ? (rawRestore ? (logRaw || log) : _maskExportFields(log)) : null;
  if (logOut) {
    await _atomicWriteJson(path.join(rootDir, 'log-details.json'), logOut);
    files.push({ relative: 'log-details.json', size: _jsonBytes(logOut) });
  }

  // 4d. 备份形状镜像 —— 以 main.js _importDataFromDir 认可的 backup 布局，把当日
  //     summaries/diary/log-details/manual-notes 镜像到包根：<packageRoot>/summaries/、
  //     diaries/、log-details/、manual-notes/ 下各一份 <dayKey>.json（截图 hour 布局
  //     镜像见步骤 5）。diary/log-details 仅在当日有真实数据时镜像，避免空占位
  //     {date,note:'no diary'} 文件被还原成假空日。使单日/区间导出包通过结构预校验，
  //     可作为完整还原源导入。
  {
    const _mirrorJson = async (sub, payload) => {
      try {
        const dir = path.join(packageRoot, sub);
        await fsp.mkdir(dir, { recursive: true });
        const p = path.join(dir, dayKey + '.json');
        await _atomicWriteJson(p, payload);
        const mst = await fsp.stat(p);
        packageFiles.push({ relative: sub + '/' + dayKey + '.json', size: mst.size });
      } catch (e4) { console.warn('[export] backup-mirror write failed for', sub, dayKey, _sanitizeError(e4 && e4.message)); }
    };
    await _mirrorJson('summaries', summs);
    if (diaryOut) await _mirrorJson('diaries', diaryOut);
    if (logOut) await _mirrorJson('log-details', logOut);
    await _mirrorJson('manual-notes', notesOut);
  }

  // 4e. imported/ —— 当日导入条目（importer.js mergePreserve 落盘 dataRoot/imported/<dayKey>.json）
  //     镜像到 <packageRoot>/imported/<dayKey>.json，与 4d backup-shape 镜像一致；非空才写。
  //     隐私 gate：与 summaries/diary/log-details 等还原源同 gate —— 共享导出（rawForRestore=false）
  //     写 _maskExportFields(PRIV.filterBlocksExcluded(...)) 打码版，仅 rawForRestore 无损导出写原始
  //     未打码条目（保证还原保真度）。使目录式导出→导入往返不静默丢失导入数据
  //     （main.js backup/import 经 DATA_SIBLING_DIRS 迭代还原 imported 目录）。
  try {
    const imp = require('../importer');
    const impEntries = await imp.readImportedEntries(dayKey);
    if (Array.isArray(impEntries) && impEntries.length) {
      const impDir = path.join(packageRoot, 'imported');
      await fsp.mkdir(impDir, { recursive: true });
      const impPath = path.join(impDir, dayKey + '.json');
      const impOut = { entries: rawRestore ? impEntries : _maskExportFields(PRIV.filterBlocksExcluded(impEntries)) };
      await _atomicWriteJson(impPath, impOut);
      const impStat = await fsp.stat(impPath);
      packageFiles.push({ relative: 'imported/' + dayKey + '.json', size: impStat.size });
    }
  } catch (e) { console.warn('[export] imported backup-mirror failed', dayKey, _sanitizeError(e && e.message)); }

  // 5. screenshots/ —— 对当日每块 collectBlockRecords(bk).pngs 复制进来（单张失败跳过）
  let screenshotCount = 0;
  // 5-raw: 当日全部块 data.json 原始 OCR 记录聚合（collectBlockRecords.records）。
  // 目录式导出还原（main.js _importDataFromDir）只还原截图与结构化 store，raw 记录此前
  // 随原始 hour 目录删除而丢失 —— 这里把 data.json 镜像进包 + 聚合 records.json，使
  // 无 log-details.json 的日期也能往返还原 raw OCR 活动文本（不依赖 GLM 重 OCR）。
  const dayRecords = [];
  // 压缩专用日期：raw hour 目录已被 compress-date-data + delete-date-screenshots 移除，
  // 截图仅存于压缩归档中 —— 提前定位，供 5b 在截图数为 0 时兜底携带。
  let compressedArchivePath = null;
  try { compressedArchivePath = await S.findCompressedArchive(dayKey); } catch (e) { compressedArchivePath = null; }
  if (opts.includeScreenshots !== false) {
    const screenDir = path.join(rootDir, 'screenshots');
    try { await fsp.mkdir(screenDir, { recursive: true }); } catch (e) { console.warn('[export] mkdir screenshots failed', _sanitizeError(e && e.message)); }
    let bks = [];
    try { bks = await S.listBlockKeysForDate(dayKey); } catch (e) { console.warn('[export] listBlockKeysForDate failed', dayKey, _sanitizeError(e && e.message)); }
    // 5-raw-b 去重：data.json 按 hour（yyyy-MM-dd_HH）共享一个目录，多块同小时只镜像一次，
    // 避免同一 data.json 被 copyFile 到相同目标并在 packageFiles/manifest 中出现重复条目。
    const _mirroredDataHours = new Set();
    for (let i = 0; i < bks.length; i++) {
      let rec = null;
      try { rec = await S.collectBlockRecords(bks[i]); } catch (e) { console.warn('[export] collectBlockRecords failed', bks[i], _sanitizeError(e && e.message)); }
      if (!rec || !Array.isArray(rec.pngs)) continue;
      // 5-raw-a: 聚合本块 data.json 原始 OCR 记录（image/ocrText/...），供 records.json 还原
      if (Array.isArray(rec.records) && rec.records.length) {
        for (let ri = 0; ri < rec.records.length; ri++) dayRecords.push(rec.records[ri]);
      }
      // 5-raw-b: 备份形状镜像 data.json —— <packageRoot>/<mon>/<hour>/data.json，
      // 与截图 hour 布局镜像并列，供 main.js _importDataFromDir 还原原始记录。
      // 隐私 gate：data.json 为未打码原始 OCR 记录，共享导出（rawForRestore=false）若写入
      // 即绕过 P2 隐私打码层（与 summaries/diary/log-details 等还原源同 gate）——仅 rawForRestore
      // 无损导出携带，共享导出保留打码的 log-details.json 作还原源。
      if (rawRestore) {
        const mon = bks[i].slice(0, 7);
        const hour = bks[i].slice(0, 13);
        const hourKey = mon + '/' + hour;
        // 同小时多块共享同一 data.json 目标目录 —— 仅首个块执行镜像/入清单，避免重复 I/O 与清单重复条目
        if (!_mirroredDataHours.has(hourKey)) {
          _mirroredDataHours.add(hourKey);
          try {
            const recSrc = path.join(rec.dir, 'data.json');
            const recDstDir = path.join(packageRoot, mon, hour);
            await fsp.mkdir(recDstDir, { recursive: true });
            await fsp.copyFile(recSrc, path.join(recDstDir, 'data.json'));
            const recSt = await fsp.stat(path.join(recDstDir, 'data.json'));
            packageFiles.push({ relative: hourKey + '/data.json', size: recSt.size });
          } catch (e2r) { console.warn('[export] backup-mirror data.json copy failed', bks[i], _sanitizeError(e2r && e2r.message)); }
        }
      }
      for (let j = 0; j < rec.pngs.length; j++) {
        try {
          const fname = rec.pngs[j];
          const src = path.join(rec.dir, fname);
          const dst = path.join(screenDir, fname);
          await fsp.copyFile(src, dst);
          const st = await fsp.stat(dst);
          files.push({ relative: 'screenshots/' + fname, size: st.size });
          // 备份形状镜像：按块 key 还原 hour 布局 <packageRoot>/<yyyy-MM>/<yyyy-MM-dd_HH>/，
          // 供 main.js _importDataFromDir 的截图导入循环识别（单张失败不中断）。
          {
            const mon = bks[i].slice(0, 7);
            const hour = bks[i].slice(0, 13);
            try {
              const mirDir = path.join(packageRoot, mon, hour);
              await fsp.mkdir(mirDir, { recursive: true });
              await fsp.copyFile(src, path.join(mirDir, fname));
              const mst = await fsp.stat(path.join(mirDir, fname));
              packageFiles.push({ relative: mon + '/' + hour + '/' + fname, size: mst.size });
            } catch (e2m) { console.warn('[export] backup-mirror screenshot copy failed', bks[i], _sanitizeError(e2m && e2m.message)); }
          }
          screenshotCount++;
        } catch (e2) { console.warn('[export] copy screenshot failed', bks[i], _sanitizeError(e2 && e2.message)); }
      }
    }
    // 5-raw-c: 当日原始 OCR 记录聚合包 <rootDir>/records.json（[{image,ocrText,...}]），
    // 供还原端恢复 raw 记录；当日无记录时跳过写入（不产生空文件）。
    // 隐私 gate：records 为未打码原始 OCR，共享导出写入即绕过 P2 打码层 —— 仅 rawForRestore
    // 无损导出携带（与 5-raw-b data.json 镜像、summaries/diary/log-details 还原源同 gate）。
    if (rawRestore && dayRecords.length) {
      try {
        await _atomicWriteJson(path.join(rootDir, 'records.json'), dayRecords);
        const rSt = await fsp.stat(path.join(rootDir, 'records.json'));
        files.push({ relative: 'records.json', size: rSt.size });
      } catch (e3r) { console.warn('[export] records.json write failed', dayKey, _sanitizeError(e3r && e3r.message)); }
    }
  }

  // 5b. 压缩归档兜底 —— 当日存在压缩归档时，将归档拷入 archives/，
  // 使 compressed-only 日期（compress-date-data + delete-date-screenshots 移除 raw 目录）
  // 及部分压缩但仍有残留 raw 截图的日期的截图不被静默丢弃（残留 raw 截图一并保留，
  // 归档才是完整副本）；镜像 main.js backup 归档携带逻辑（_seenArchiveDests 按 basename 去重）。
  // archiveCarried 标记归档是否成功携带 —— 供步骤 6 在截图数为 0 时修正 manifest（见下）。
  let archiveCarried = false;
  if (opts.includeScreenshots !== false && compressedArchivePath) {
    const _seenArchiveDests = new Set();
    const archBase = path.basename(compressedArchivePath);
    const archDest = path.join(rootDir, 'archives', archBase);
    if (!_seenArchiveDests.has(archDest)) {
      _seenArchiveDests.add(archDest);
      try {
        await fsp.mkdir(path.join(rootDir, 'archives'), { recursive: true });
        await fsp.copyFile(compressedArchivePath, archDest);
        const archStat = await fsp.stat(archDest);
        files.push({ relative: 'archives/' + archBase, size: archStat.size });
        archiveCarried = true;
      } catch (e) { console.warn('[export] archive copy failed', dayKey, _sanitizeError(e && e.message)); }
    }
  }

  // 6. manifest.json —— {date, files, generatedAt}
  // 单日包时镜像文件与包文件同根，一并纳入 manifest；区间包由 exportRange 汇总（packageFiles 相对区间根）。
  // masked 标记：非 rawForRestore（共享导出）时还原源（summaries/diaries/log-details/manual-notes/
  // imported）已 _maskExportFields 打码成 *** 占位，必须显式标记，供 main.js _importDataFromDir
  // 导入时识别拒绝，防止打码占位静默覆盖真实 PII（与 exportJsonDay/exportJsonRange payload.masked 同构）。
  if (packageRoot === rootDir) { for (let i = 0; i < packageFiles.length; i++) files.push(packageFiles[i]); }
  const manifest = { date: dayKey, generatedAt: Date.now(), files: files.map(function (f) { return f.relative; }), screenshotCount: screenshotCount, masked: !rawRestore };
  // compressed-only 日（raw hour 目录已被 compress-date-data + delete-date-screenshots 移除，
  // 截图只存于 5b 携带的归档中）：screenshotCount 若仍为 0 会把本含截图的天误报为 0 张 ——
  // 用当日 summaries 的 recordCount 汇总作为归档覆盖数（与行 351 screenshotCount 同源，
  // 无需解压 zip），并显式标记 compressedArchive 供消费方识别；汇总为 0 时以占位 1 兜底
  // （归档已携带说明存在截图源）。残留 raw 截图的天（screenshotCount>0）保持真实计数。
  if (archiveCarried) {
    manifest.compressedArchive = true;
    if (manifest.screenshotCount === 0) {
      const covered = Array.isArray(summs)
        ? summs.reduce(function (a, s) { return a + (Number(s && s.recordCount) || 0); }, 0)
        : 0;
      manifest.screenshotCount = covered > 0 ? covered : 1;
    }
  }
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });

  return { rootDir: rootDir, files: files, packageFiles: packageFiles };
}

async function _aggregateRange(fromDay, toDay) {
  const dayKeys = _rangeKeys(fromDay, toDay);
  const days = [];
  const totals = { blocks: 0, screenshots: 0, minutes: 0, activeDays: 0, projects: {}, categories: {} };
  for (let i = 0; i < dayKeys.length; i++) {
    const dk = dayKeys[i];
    try {
      let summs = await S.loadSummaries(dk);
      // P2 隐私：进程名/窗口关键词命中的块整条剔除（不进入区间统计表/项目分布）
      summs = PRIV.filterBlocksExcluded(summs);
      // 与 analytics.aggregateDay 口径一致：先经 customize.applyToSummaries 归一
      // （别名/分类覆盖），再统计，保证导出 summary.md 与 App 内统计面板一致。
      if (Array.isArray(summs) && customize && typeof customize.applyToSummaries === 'function') {
        try {
          const norm = await customize.applyToSummaries(summs);
          if (Array.isArray(norm)) summs = norm;
        } catch (e2) { console.warn('[exportRange] customize.applyToSummaries failed for', dk, _sanitizeError(e2 && e2.message)); }
      }
      if (!Array.isArray(summs) || !summs.length) { days.push({ date: dk, blocks: 0, screenshots: 0 }); continue; }
      const blocks = summs.length;
      const shots = summs.reduce(function (a, s) { return a + (Number(s.recordCount) || 0); }, 0);
      days.push({ date: dk, blocks: blocks, screenshots: shots });
      totals.blocks += blocks;
      totals.screenshots += shots;
      totals.minutes += blocks * C.BLOCK_MINUTES;
      totals.activeDays++;
      for (let j = 0; j < summs.length; j++) {
        const s = summs[j];
        if (s && s.project) totals.projects[s.project] = (totals.projects[s.project] || 0) + 1;
        const c = (s && s.category) || '未知';
        totals.categories[c] = (totals.categories[c] || 0) + 1;
      }
    } catch (e) {
      console.warn('[exportRange] aggregate failed for', dk, _sanitizeError(e && e.message));
      days.push({ date: dk, blocks: 0, screenshots: 0, error: true });
    }
  }
  return { from: fromDay, to: toDay, dayCount: dayKeys.length, days: days, totals: totals };
}

function _renderRangeSummaryMd(fromDay, toDay, agg) {
  const t = (agg && agg.totals) || {};
  const lines = [];
  lines.push('# ' + fromDay + ' 至 ' + toDay + ' 导出总览');
  lines.push('');
  lines.push('**统计区间**：' + fromDay + ' ~ ' + toDay + '（' + (agg ? agg.dayCount : 0) + ' 天）');
  lines.push('**活跃天数**：' + (t.activeDays || 0) + ' 天');
  lines.push('**汇总块数**：' + (t.blocks || 0) + ' 个（约 ' + _fmtDuration(t.minutes) + '）');
  lines.push('**截图总数**：' + (t.screenshots || 0) + ' 张');
  lines.push('**分类占比**：' + _catBreakdownText(t.categories));
  lines.push('**项目分布**：' + _distText(t.projects, '块'));
  lines.push('');
  lines.push('## 每日明细');
  lines.push('');
  lines.push('| 日期 | 块数 | 截图数 |');
  lines.push('| --- | --- | --- |');
  const days = (agg && Array.isArray(agg.days)) ? agg.days : [];
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    lines.push('| ' + d.date + ' | ' + (d.blocks || 0) + ' | ' + (d.screenshots || 0) + ' |');
  }
  return lines.join('\n');
}

async function exportRange(fromDay, toDay, opts) {
  // 区间归一：from>to 时先对调本地变量，使目录名/统计表头/manifest 与 _rangeInfo 实际聚合的
  // 升序区间一致（_rangeInfo 内部对调仅作用于其局部变量，不影响本函数的命名）。
  if (String(fromDay) > String(toDay)) { const t = fromDay; fromDay = toDay; toDay = t; }
  const rangeInfo = _rangeInfo(fromDay, toDay);
  // 区间被截断（跨度 > MAX_RANGE_DAYS）时硬性拒绝，绝不静默丢最旧数据：目录/manifest 若仍按
  // 完整 <from>_<to> 命名而实际只导出最近 366 天，会被误认为全量备份 → 直接报 range_too_large。
  if (rangeInfo.truncated) return { ok: false, reason: 'range_too_large', maxDays: MAX_RANGE_DAYS };
  const rootDir = path.join(_exportsDir(), fromDay + '_' + toDay);
  await fsp.mkdir(rootDir, { recursive: true });
  const files = [];
  const dayKeys = rangeInfo.keys;
  // 区间被截断时（跨度 > MAX_RANGE_DAYS，keys 截为最近 366 天），实际导出从 keys[0] 起：
  // manifest.from / summary.md 表头须报告真实覆盖起点，不能写满请求区间（避免声称不存在的覆盖）。
  const effFrom = (rangeInfo.truncated && dayKeys.length) ? dayKeys[0] : fromDay;
  for (let i = 0; i < dayKeys.length; i++) {
    const dk = dayKeys[i];
    try {
      // 透传 opts（如 rawForRestore）使区间包还原源（summaries/diary/log-details/manual-notes）同样可无损
      const r = await exportDay(dk, Object.assign({ packageRoot: rootDir }, opts || {}));
      for (let j = 0; j < r.files.length; j++) {
        files.push({ relative: dk + '/' + r.files[j].relative, size: r.files[j].size });
      }
      // 备份形状镜像（summaries/diaries/log-details/manual-notes + hour 布局截图）已写到
      // 区间根 packageRoot，相对路径不加 dk/ 前缀，使区间包可被 _importDataFromDir 还原。
      if (r.packageFiles && r.packageFiles.length) {
        for (let j = 0; j < r.packageFiles.length; j++) files.push(r.packageFiles[j]);
      }
    } catch (e) { console.warn('[exportRange] exportDay failed for', dk, _sanitizeError(e && e.message)); }
  }
  // 根级 user-custom/ 与 archives/ 聚合 —— 单日 bundle 内的 user-custom/*.json 与
  // archives/*.zip 只对逐日包可还原；区间包从包根导入时（main.js _importDataFromDir 在包根
  // 读取 user-custom/ 与 archives/），需要根级副本才能完整还原用户自定义层与压缩归档。
  // month 级 zip 覆盖多日、user-custom 为 kind 级文件各日相同 —— 均按 basename 去重只拷一份。
  const _seenRangeRootFiles = new Set();
  for (let i = 0; i < dayKeys.length; i++) {
    const dk = dayKeys[i];
    const dayRoot = path.join(rootDir, dk);
    try {
      const ucDayDir = path.join(dayRoot, 'user-custom');
      // 递归聚合 user-custom/（含 pipes/ 等子目录）—— 与 exportDay 4b2 递归拷贝、backup-data
      // DATA_SIBLING_DIRS 覆盖一致；kind 级文件各日相同，按相对子路径去重只拷一份。
      const walk = async (dir, rel) => {
        let entries = [];
        try { entries = await fsp.readdir(dir); } catch (e) { return; }
        for (const e of entries) {
          const p = path.join(dir, e);
          const r = rel ? (rel + '/' + e) : e;
          let st = null;
          try { st = await fsp.stat(p); } catch (e2) { continue; }
          if (st.isDirectory()) { await walk(p, r); continue; }
          const dedupKey = 'uc:' + r;
          if (_seenRangeRootFiles.has(dedupKey)) continue;
          _seenRangeRootFiles.add(dedupKey);
          const ucRootDir = path.join(rootDir, 'user-custom');
          await fsp.mkdir(path.dirname(path.join(ucRootDir, r)), { recursive: true });
          await fsp.copyFile(p, path.join(ucRootDir, r));
          const ucStat = await fsp.stat(path.join(ucRootDir, r));
          files.push({ relative: 'user-custom/' + r, size: ucStat.size });
        }
      };
      await walk(ucDayDir, '');
    } catch (e) { /* 单日无 user-custom，忽略 */ }
    try {
      const archDayDir = path.join(dayRoot, 'archives');
      const archNames = await fsp.readdir(archDayDir);
      for (let ai = 0; ai < archNames.length; ai++) {
        const archName = archNames[ai];
        if (!/\.zip$/i.test(archName) || _seenRangeRootFiles.has('arc:' + archName)) continue;
        _seenRangeRootFiles.add('arc:' + archName);
        const archRootDir = path.join(rootDir, 'archives');
        await fsp.mkdir(archRootDir, { recursive: true });
        await fsp.copyFile(path.join(archDayDir, archName), path.join(archRootDir, archName));
        const archStat = await fsp.stat(path.join(archRootDir, archName));
        files.push({ relative: 'archives/' + archName, size: archStat.size });
      }
    } catch (e) { /* 单日无 archives，忽略 */ }
  }
  const agg = await _aggregateRange(fromDay, toDay);
  const sumMd = _renderRangeSummaryMd(effFrom, toDay, agg);
  await _atomicWriteText(path.join(rootDir, 'summary.md'), sumMd);
  files.push({ relative: 'summary.md', size: _strBytes(sumMd) });
  const manifest = { from: effFrom, to: toDay, generatedAt: Date.now(), dayCount: dayKeys.length, truncated: rangeInfo.truncated, masked: !_restoreRaw(opts), files: files.map(function (f) { return f.relative; }) };
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });
  return { rootDir: rootDir, files: files, truncated: rangeInfo.truncated };
}

module.exports = { exportDay, exportRange };
