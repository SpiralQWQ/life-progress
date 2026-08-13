// handlers/diary.js — 日记 (Diary) IPC handlers
// 轮2重构：从 main.js _diaryHandlers 拆出（0 共享状态依赖，纯模块引用）
// 逻辑在 services/engine.js（loadDiary/generateDiary/getDiaryDates）+ dirEncrypt 锁定态判断
const E = require('../engine');
const DIRENC = require('../services').dirEncrypt;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量，随 handler 搬入）

module.exports = {
  async 'get-diary'(data) { const dk = data?.dayKey || E.yesterdayKey(); if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' }; // [dir-encrypt] enabled+locked → 只读：不读取不生成，返回 locked 标志供渲染层提示
    const _encLocked = DIRENC.isEnabled() && !DIRENC.isUnlocked();
    if (_encLocked) return { diary: null, dayKey: dk, todayBlocks: [], locked: true };
    const loaded = await E.loadDiary(dk); const diary = loaded || (await E.generateDiary(dk)); const todayBlocks = !loaded && dk === E.todayKey() ? await E.loadSummaries(E.todayKey()) : []; return { diary, dayKey: dk, todayBlocks, locked: false }; },
  async 'generate-diary'(data) { const dk2 = data?.dayKey || E.todayKey(); if (data?.dayKey && !DATE_RE.test(dk2)) return { ok: false, reason: 'invalid_dayKey' }; // [dir-encrypt] enabled+locked → 只读：生成会写盘被拒，返回 locked 标志供渲染层提示（与 get-diary 一致）
    const _encLocked2 = DIRENC.isEnabled() && !DIRENC.isUnlocked();
    if (_encLocked2) return { diary: null, dayKey: dk2, locked: true };
    const diary2 = await E.generateDiary(dk2, true); return { diary: diary2, dayKey: dk2, locked: false }; },
  async 'get-diary-dates'() { return { dates: await E.getDiaryDates() }; },
};
