// Engine barrel — re-exports all services
const C = require('./config');
const H = require('./services/helpers');
const S = require('./services/summary');
const A = require('./services/analytics');
const Q = require('./services/qa');

module.exports = {
  // helpers
  MS_PER_DAY: H.MS_PER_DAY,
  zeroPad2: H.zeroPad2,
  todayKey: H.todayKey,
  yesterdayKey: H.yesterdayKey,
  blockKey: H.blockKey,
  toFileUrl: H.toFileUrl,
  appendRec: H.appendRec,
  readRecords: H.readRecords,
  withFileLock: H.withFileLock,
  isDataArtifactName: H.isDataArtifactName,
  sweepDataArtifacts: H.sweepDataArtifacts,
  listRecoverableCopies: H.listRecoverableCopies,
  // summary
  loadSummaries: S.loadSummaries,
  summariesState: S.summariesState,
  saveSummaries: S.saveSummaries,
  lockedLoad: S.lockedLoad,
  withDayKeyLock: S.withDayKeyLock,
  scanPendingBlocks: S.scanPendingBlocks,
  summarizeBlock: S.summarizeBlock,
  collectBlockRecords: S.collectBlockRecords,
  loadDiary: S.loadDiary,
  generateDiary: S.generateDiary,
  getDiaryDates: S.getDiaryDates,
  invalidatePendingCache: S.invalidatePendingCache,
  noteLocalCapture: S.noteLocalCapture,
  rebindWatcher: S.rebindWatcher,
  cleanup: S.cleanup,
  listDateKeys: S.listDateKeys,
  listBlockKeysForDate: S.listBlockKeysForDate,
  listSummaryDates: S.listSummaryDates,
  listDataDates: S.listDataDates,
  listCompressedArchives: S.listCompressedArchives,
  findCompressedArchive: S.findCompressedArchive,
  importCompressedArchives: S.importCompressedArchives,
  setArchiveDirs: S.setArchiveDirs,
  DATA_SIBLING_DIRS: S.DATA_SIBLING_DIRS,
  listLogDetailDates: S.listLogDetailDates,
  listManualNotesDates: S.listManualNotesDates,
  listCustomDates: S.listCustomDates,
  backupDataRootSibling: S.backupDataRootSibling,
  restoreDataRootSibling: S.restoreDataRootSibling,
  // analytics
  getDashboardData: A.getDashboardData,
  getHeatmapData: A.getHeatmapData,
  getHourlyToday: A.getHourlyToday,
  computeStorageStats: A.computeStorageStats,
  // qa
  agenticQA: Q.agenticQA,
  // config snapshot export/import for backup/restore pipeline
  exportConfig: C.exportConfig,
  importConfig: C.importConfig,
};
