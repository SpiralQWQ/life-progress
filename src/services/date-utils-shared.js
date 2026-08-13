// date-utils-shared.js — Canonical date utility functions for LifeProgress.
//
// SOURCE OF TRUTH: All date key formatting logic originates here.
//   - services/helpers.js  → imports these functions via require()
//   - preload.js           → maintains a synced copy (cannot require() in sandbox)
//
// SYNC ENFORCEMENT: After any change to this file or preload.js, run
//   node scripts/verify-date-utils-sync.js   or   npm test
// to verify they stay in sync. See scripts/verify-date-utils-sync.js for details.

'use strict';

function zeroPad2(n) { return String(n).padStart(2, '0'); }
const MS_PER_DAY = 86400000;

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${zeroPad2(d.getMonth() + 1)}-${zeroPad2(d.getDate())}`;
}

function yesterdayKey() {
  const d = new Date(Date.now() - MS_PER_DAY);
  return `${d.getFullYear()}-${zeroPad2(d.getMonth() + 1)}-${zeroPad2(d.getDate())}`;
}

function dateKey(d) {
  return `${d.getFullYear()}-${zeroPad2(d.getMonth() + 1)}-${zeroPad2(d.getDate())}`;
}

// Diary "day-active" block window (8:00-22:00): the canonical hours used to
// decide which blocks count toward diary generation. Kept separate from the
// configurable monitoring ACTIVE_HOUR_START/END (default 6-23) so diary
// classification semantics stay stable regardless of user monitoring overrides.
// CONFIG-COMPLETENESS: this window is intentionally NOT exposed via config.js /
// IPC (there is no setDiaryActiveHourStart/End setter, and it is absent from
// exportConfig/importConfig). Diary classification always uses the fixed
// 08:00-22:00 window; this is documented in the settings UI (renderer.html
// "时段设置"). To make it configurable later, add config.js setters + export/
// importConfig wiring and an IPC command, and mirror the constants in preload.js.
const ACTIVE_BLOCK_HOUR_START = 8;
const ACTIVE_BLOCK_HOUR_END = 22;

// Returns true when the block key (yyyy-MM-dd_HH-mm) falls within the
// day-active window. Shared by main.js _diaryTick and services/summary.js
// generateDiary so both stay in lock-step (single source of truth instead of
// duplicated inline split/parseInt filters with bare magic numbers).
function isDayActiveBlock(block) {
  if (!block) return false;
  const p = String(block).split('_');
  if (p.length !== 2) return false;
  const hour = parseInt(p[1].split('-')[0], 10);
  return !isNaN(hour) && hour >= ACTIVE_BLOCK_HOUR_START && hour < ACTIVE_BLOCK_HOUR_END;
}

// Returns the zero-padded hour ("HH") parsed from a block key (yyyy-MM-dd_HH-mm),
// or null when the key is not in the expected shape. Shared by analytics.js
// hourlyDistribution so block-key parsing stays in one canonical place instead
// of bare substring indices that silently break if the key format changes.
function blockHour(block) {
  if (!block) return null;
  const p = String(block).split('_');
  if (p.length !== 2) return null;
  const hm = p[1].split('-');
  if (hm.length < 2) return null;
  const hour = parseInt(hm[0], 10);
  return isNaN(hour) ? null : String(hour).padStart(2, '0');
}

// Canonical block-key (yyyy-MM-dd_HH-mm) parsing. Single source of truth so the
// regex + HH:mm→ms math live in exactly one place instead of being duplicated
// across main.js (_blockMs/_blockToBucket), services/analytics.js
// (_blockStartMs), services/export/ (_blockStartHm/_blockEndHm),
// services/summary.js (_blockToMs), and the renderer (via preload window.api).
const BLOCK_KEY_RE = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})$/;

// Parses a block key (yyyy-MM-dd_HH-mm) into { date, hh, mm }. Returns null for
// malformed / non-string keys.
function parseBlockKey(bk) {
  if (typeof bk !== 'string') return null;
  const m = BLOCK_KEY_RE.exec(bk);
  if (!m) return null;
  return { date: m[1], hh: m[2], mm: m[3] };
}

// Parses a block key (yyyy-MM-dd_HH-mm) into an epoch-ms timestamp. Returns NaN
// for malformed keys (callers sort/compare and expect NaN, never an exception).
function blockToMs(bk) {
  const p = parseBlockKey(bk);
  if (!p) return NaN;
  return new Date(p.date + 'T' + p.hh + ':' + p.mm + ':00').getTime();
}

// P3 下沉：从 main.js _isDateInRange 迁入（日期分区是否落在 [start,end]，纯函数）。逻辑零改动。
function isDateInRange(datePart, dateStart, dateEnd) {
  if (dateStart && datePart < dateStart) return false;
  if (dateEnd && datePart > dateEnd) return false;
  return true;
}

module.exports = {
  zeroPad2,
  MS_PER_DAY,
  dateKey,
  todayKey,
  yesterdayKey,
  ACTIVE_BLOCK_HOUR_START,
  ACTIVE_BLOCK_HOUR_END,
  isDayActiveBlock,
  blockHour,
  BLOCK_KEY_RE,
  parseBlockKey,
  blockToMs,
  isDateInRange,
};
