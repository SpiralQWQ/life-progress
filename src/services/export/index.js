// services/export/index.js — 日志导出汇总出口（轮3重构）
// 拆分自 services/export.js（已删，此目录接替）；对外 API 完全不变：
//   exportMarkdownDay / buildDayHTML / exportDay / exportRange /
//   exportJsonDay / exportJsonRange / exportStatsSnapshot / exportToLogseq / exportRangeToLogseq
// 依赖链（单向无循环）：core ← manual-notes ← renderers ← packages；core ← json-export / snapshot / logseq
const { exportDay, exportRange } = require('./packages');
const { exportMarkdownDay, buildDayHTML } = require('./renderers');
const { exportJsonDay, exportJsonRange } = require('./json-export');
const { exportStatsSnapshot } = require('./snapshot');
const { exportToLogseq, exportRangeToLogseq } = require('./logseq');
const { exportDatesToXlsx } = require('./xlsx'); // P3 下沉：export-date-data 的 XLSX 分支
const { exportDatesToPdf } = require('./pdf'); // P3 下沉：export-date-data 的 PDF 分支
const { exportDatesToZip } = require('./zip'); // P3 下沉：export-date-data 的 zip/images 分支
const { exportDatesToCsv } = require('./csv'); // P3 下沉：export-date-data 的 CSV 分支
const { exportDatesToJson } = require('./json-day'); // P3 下沉：export-date-data 的 JSON 分支
const { estimateExport } = require('./estimate'); // 轮6：导出内容估算（预览）

module.exports = { exportMarkdownDay, buildDayHTML, exportDay, exportRange, exportJsonDay, exportJsonRange, exportStatsSnapshot, exportToLogseq, exportRangeToLogseq, exportDatesToXlsx, exportDatesToPdf, exportDatesToZip, exportDatesToCsv, exportDatesToJson, estimateExport };
