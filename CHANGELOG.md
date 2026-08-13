# Changelog

All notable changes to LifeProgress are documented here.

---

## [4.5.1] — 2026-08-13

### Import Conflict Handling

- Import diagnosis panel now guides conflict-day handling: days that already exist locally can be treated via the import strategy dropdown — Skip (keep local) / Overwrite (replace with imported) / Merge — before confirming the import.
- Dropdown options clarified with conflict-day semantics.
- Default stays safe (skip = keep local data).

---

## [4.5.0] — 2026-08-13

### Export Preview

- Before exporting, preview what will be exported: file count, total size, and type breakdown (screenshots / summaries / diaries / log-details / manual notes), with an expandable file list — confirm before the actual export runs.
- Covers 4 date-based export entries: today MD / today full / this week / today HTML.
- New `estimate-export` IPC (read-only scan, does not trigger the export).

---

## [4.4.9] — 2026-08-13

### Monitor Page UX Fixes + Crash Fix (Internal Fixes, No New Features)

- **Crash fix**: `invalidatePendingCache` referenced undefined `_summaryContentCache` (module-private Map accessed cross-module) — ReferenceError on FS-watch debounce / set-data-dir / import / restore; now cleared via summary-data exported method
- **Gear popover**: previously rendered inline below config info instead of popping → now a floating popover (fixed positioning + click-outside dismiss)
- **Config info layout**: 5 items squeezed into 4 columns wrapped the model name → now 5 adaptive columns + single-line ellipsis
- **Truncated values hover tooltip**: data dir / API status / model name show full text on hover with soft fade-in
- **Gear custom input**: white-on-black → dark-theme styled

---

## [4.4.8] — 2026-08-12

### Directory Refactor (Internal Restructure, No Functional Change)

- **P1**: unified `services/index.js` export (30+ namespaces, incl. new audit/endpoint/fingerprint)
- **P2**: helpers categorized exports (`services/utils.js` + `services/data-access.js`)
- **P3**: data-mgmt business logic sunk into services — export (xlsx/pdf/zip/csv/json), import (importer.js), backup (backup.js `runBackup`), gallery/data (data-access.js)
- **P4**: renderer semantic reorganization — features.js/features2.js split into 12 domain files, 3 root files renamed
- **P5**: config.js split — audit (`services/audit.js` + `importAuditRestore`), endpoint SSRF (`services/endpoint.js`), fingerprint (`services/fingerprint.js`, 24h auto-revoke timer moved)
- **Fix**: monitor gear interval param `{value:sec}` (was `{num:sec}`)
- Code slim-down: `data-mgmt.js` 2398→1188 lines, `config.js` 2196→1071 lines; all external interfaces unchanged

---

## [4.4.7] — 2026-08-12

### Monitor Page Revamp (P4)

- **Status bar**: three-color dot (running/analyzing/error) + contextual status text + gear for quick interval change (5s/20s/60s/custom)
- **Stat cards**: removed redundant "total logs", added "active hours today", real online timing (start/stop based, cross-day reset)
- **Today status bar**: friendly message ("today normal · 0 failures") + failure breakdown (AI analysis / capture / save), click to expand
- **Button row**: open today's screenshot folder + "generate diary now" renamed with tooltip
- **Screenshot lightbox**: click preview to enlarge, prev/next arrows, Esc/✕ close, category badge + timestamp
- **Analysis detail**: structured fields (category/time/AI interpretation, no confidence %) + fixed 🔍 detail button
- **Activity + detail merged** into "Today's Activity", click to expand
- **Run log**: success/error color distinction (error rows tinted red)
- **Hourly chart**: hover tooltip (hour range + capture count + category share)
- **Config panel**: 5 rows (model/resolution/engine/data dir/API status)
- **Settings**: capture architecture copy (timed capture, change-detection, 5-min fallback analysis, OCR fallback)
- **Capture**: event-mode static-screen 5-min forced analysis fallback (prevents missed records while reading a long document)

---

## [4.4.6] — 2026-08-10

### Refactor: Directory Restructure (data/ separation + src/ source tree)

- **Data separated from source**: all runtime data (screenshots/summaries/diaries/audit/manual-notes/user-custom) moved under a dedicated `data/` directory; `config.js` default `dataRoot` now resolves to `data/`
- **Source tree consolidated**: all source files moved into `src/` — `main.js`, `preload.js`, `config.js`, `glm.js`, `engine.js`, `renderer.*`, `services/`, `scripts/`; icons (logo/avatar) moved to `assets/`
- **Path adaptation**: `package.json` main → `src/main.js`; build.files → `src/**` + `assets/**` (data/ excluded); `config.js` BASE recomputed to project root; renderer HTML/JS asset refs + vendor/updater requires adjusted; SRI regenerated; README logo refs updated
- **Cleanup**: removed stale debug scripts (`_check_*`, `_html_ids.txt`, `_js_ids.txt`) and old `out_v200/` build output (~350MB freed); screenshots 4.3GB removed per backup
- Verified: full `npm test` PASS, launch test OK, all require chains resolve, no hardcoded absolute paths

## [4.4.5] — 2026-08-10

### Docs: Architecture Design Document

- Added an architecture design document covering IPC classification (200 commands / 13 domains), encryption architecture (dirEncrypt AES-GCM / backupEncrypt / safeStorage), directory conventions, capture architecture (timer / event / OCR fallback), 5-layer data pipeline, module responsibilities (24 services), and security design
- No source code changed — documentation only

## [4.4.4] — 2026-08-07

### Export Schedule Final Polish

- Export-schedule import sync validates time format before DOM write (no un-persisted display)
- `set-export-schedule` format whitelist (`['xlsx','csv','json','pdf','zip','images']`) — malformed format no longer silently produces ZIP
- `enabled`-with-missing-schedule import normalizes to `'daily'` (no inert never-firing timer)
- Export-schedule edge cases hardened (import normalization, locked-rejected restore guidance)

**Detailed Fix Log**

- **renderer.js — export-schedule import time validation (low)**: exportTime format was not validated before syncing the DOM; the main-side set-export-schedule rejects malformed time via regex but returns ok:true → import reports success yet the displayed time is not persisted (input[type=time] clears invalid values to blank). Fix: validate `/^\d{1,2}:\d{2}$/` before syncing the DOM, skip sync if invalid.
- **main.js — set-export-schedule format has no whitelist (low)**: persisted data.format had no whitelist (exportTime had a regex), so a malformed format got stored → the scheduled export's expFmt falls through all named branches into the legacy ZIP block (silently producing a ZIP instead of the configured format), and the DOM dropdown has no matching option and goes blank. Fix: format whitelist `['xlsx','csv','json','pdf','zip','images']` enforced at a single choke point.
- **renderer.js — enabled+missing-schedule inert timer (low, Round 17 mirror edge)**: R17 only normalized the disabled direction; importing {enabled:true} with a missing schedule sends undefined+true, main keeps 'none' → an enabled:true+schedule:'none' inert timer never fires and the UI shows off. Fix: `_effSched` supplies 'daily' when enabled===true and the schedule is missing.

## [4.4.3] — 2026-08-07

### Export Schedule Normalization on Import Path

- Import-settings path now normalizes `enabled=false → schedule:'none'` (fixed the chained regression)
- `set-export-schedule` storage-state fallback (`enabled=false` forces `schedule:'none'`)

**Detailed Fix Log**

- **renderer.js/main.js — export-schedule import path bypasses normalization (medium, Round 16 chained regression)**: importSettings' export-schedule DOM sync bypassed R16's enabled=false→'none' normalization — when importing old/manually-edited settings containing enabled:false+schedule:'daily', the dropdown reverts to "Daily", and a user changing the format re-sends 'daily', silently enabling the daily 02:00 auto-export (the exact defect R16 was meant to eliminate, reproduced via the import path). Fix: renderer sends + syncs the DOM + toggles the time field using normalized `_effSched` ('none' when enabled===false); the main.js set-export-schedule handler appends `if(!settings.exportSchedule.enabled) schedule='none'` as a storage-state fallback.

## [4.4.2] — 2026-08-07

### Locked-Rejected Guidance & Export Schedule Defaults

- Default `exportSchedule.schedule` → `'none'` (prevents accidental daily 02:00 auto-export)
- `_restoreSiblingDateRange` counts `lockedRejected` — "unlock first" hint now appears in date-range restore
- `restoreFromPoint` displays `lockedRejected` guidance (parity with standalone restore button)

**Detailed Fix Log**

- **main.js/renderer.js — default exportSchedule accidentally enables scheduled export (medium/functional)**: default settings.exportSchedule={enabled:false,schedule:'daily'}; renderer loadExportSchedule reads only r.schedule, not r.enabled → the UI shows "Daily" with the time field visible, and changing the format makes _saveExportSchedule re-send 'daily' → set-export-schedule sets enabled=true because schedule!=='none' → the daily 02:00 auto-export is unintentionally enabled. Fix: ① default schedule:'none'; ② get-export-schedule normalizes to force schedule:'none' when enabled===false; ③ loadExportSchedule forces 'none' and hides the time field when enabled===false (three-layer fallback for inconsistent manually-edited settings.json).
- **main.js — _restoreSiblingDateRange doesn't count lockedRejected (medium, Round 15 review)**: date-range restore counted locked plaintext sources as failed rather than lockedRejected → the main.js:2813 accumulation stays false forever (undefined>0), so the "unlock first" hint never appears in date-range flows. Fix: add lockedRejected:0 to out, and change the locked-plaintext-source branch to out.lockedRejected++ (same semantics as full-restore reject_locked).
- **renderer.js — restoreFromPoint doesn't display lockedRejected (medium, Round 15 review)**: the restore-point flow doesn't show r.summary.lockedRejected (only the standalone restoreEncryptedBackup button does) → locked rejections during restore-point recovery are silently skipped without guidance. Fix: after L2339 append the same "N log detail files skipped because directory encryption is locked and not unlocked — unlock first and retry" hint.

## [4.4.1] — 2026-08-07

### Export Scheduling & Model Naming

- `_scheduleExport` now honors `schedule` field (weekly only on Sunday, not daily)
- Export-schedule/prefix DOM sync moved into `ok:true` branch (no false "applied")
- `saveExportSchedule` checks `r.ok` before showing success
- `config.js` MODEL fallback no longer hardcodes `glm-4.6v-flashx` — empty → provider default

**Detailed Fix Log**

- **main.js — _scheduleExport ignores the schedule field (medium/functional)**: scheduled export completely ignored schedule; the UI picking "Weekly" actually exported daily (inconsistent with _scheduleBackup's correct dayOfWeek===0 gating). Fix: read expSched.schedule and export only for daily or weekly+Sunday, otherwise just re-arm.
- **renderer.js — export-schedule/prefix DOM misreporting (low, Round 13 review ×2)**: the export-schedule block's _ess/_est/_esf and export-prefix's _epi.value were still assigned unconditionally outside the ok check → the UI displayed un-persisted values when ok:false. Fix: move the three DOM assignments into the ok:true branch.
- **renderer.js — _saveExportSchedule doesn't check ok (low/UX)**: doesn't check the set-export-schedule returned ok and unconditionally shows ✅; the outer try/catch is ineffective for IPC failures (preload resolves {ok:false} without throwing). Fix: check r.ok — ✅ on success, ❌ on failure.
- **config.js/renderer.js — hardcoded model name (low)**: config.js MODEL getter's fallback hardcoded 'glm-4.6v-flashx' (a stale name left after the provider's default model updated, breaking vision — violating the "never hardcode model names" rule). Fix: the fallback becomes an empty string → provider default; VISION_MODELS marked as UI-display candidates (availability validated by the connection test), and the API call chain no longer hardcodes.
- **summary.js/main.js/renderer.js — locked plaintext-source reject lacks guidance (low/UX)**: restoreDataRootSibling's locked branch counted plaintext-source rejects as failed, so users only saw "N failed" with no "unlock first" hint → interactive dead end. Fix: copyDirContentsWithGuard adds a lockedRejected count (classifyFn returns 'reject_locked'), _importDataFromDir accumulates and passes it through the return, the restore-encrypted-backup summary passes it through, and renderer displays "N log detail files skipped because directory encryption is locked and not unlocked — unlock first and retry".

## [4.4.0] — 2026-08-07

### Encrypted Zip Header Layout Fix (Critical Regression)

- **`_encryptZipInPlace` streaming rewrite header-layout bug (HIGH, data-loss)**: ciphertext offset overwritten by authTag backfill → every `.enc.zip` failed GCM auth. Fixed with 33-byte header reservation. ROUND-TRIP byte-verified.
- `restoreDataRootSibling` locked-state plaintext rejection (no plaintext-into-encrypted-dir)
- `_encryptZipInPlace` rename-failure `.tmp` cleanup
- Export-schedule double-counting fixed; remaining importSettings IPC-return checks

**Detailed Fix Log**

- **main.js — _encryptZipInPlace header-layout misalignment (high, regression introduced by Round 12, data loss)**: after the streaming rewrite, ciphertext was streamed starting at offset 17, then the 16-byte authTag was written to offset 17 on completion → overwriting the first 16 ciphertext bytes; the decrypt side _aesCbcDecrypt reads authTag=[17:33], ciphertext=[33:] → every .enc.zip produced by this function (local backup / standalone transfer package / cloud backup) gets GCM AUTH FAILED and is permanently unrestorable (the scan standalone script reproduces DECRYPT FAILED). Fix: write a 16-byte tag placeholder before the header via ws.write, so ciphertext starts at offset 33 (4+1+12+16=33-byte header). **Independently round-trip verified with a standalone script: old layout GCM FAILED (root cause confirmed), new layout ROUND-TRIP OK (620→653 bytes, byte-for-byte).**
- **main.js — _encryptZipInPlace rename-failure .tmp cleanup (low)**: rename was outside try/catch, so on rename failure (permissions/locked target) the .tmp file remained. Fix: move rename into try, unlink .tmp on failure then rethrow.
- **renderer.js — importSettings export-schedule double counting (low)**: L5992 already counts applied++ based on ok, and L5999 unconditionally applied++ again → successes count 2, failures count 1. Fix: remove the trailing unconditional applied++.
- **summary.js — restoreDataRootSibling locked plaintext-source raw copy (medium)**: the enabled+locked branch directly copyDirContents as-is without magic-number probing → plaintext logs copied into the encrypted directory, plaintext-at-rest (inconsistent with _restoreSiblingDateRange rejecting plaintext sources). Fix: the locked branch routes through copyDirContentsWithGuard — plaintext sources rejected (cannot encrypt without a key), ciphertext sources allowed.
- **renderer.js — importSettings still has 8 IPC returns unchecked (low)**: set-interval/maxw/maxlogs/compress-level/active-hours/diary-interval/cleanup-policy/cleanup-poll-interval still unconditionally applied++ and sync DOM. Fix: uniformly capture returns — applied++ + DOM sync only when ok:true (cleanup strategy/schedule are pure-DOM settings persisted via saveCleanupPolicy, original semantics preserved).

## [4.3.4] — 2026-08-07

### Encryption Restore Parity & IPC Checking

- `restoreDataRootSibling` plaintext-source encryption (no plaintext-at-rest, R12 incomplete)
- `importSettings` ~15 more IPC handlers check return — UI no longer shows un-persisted state
- `_encryptZipInPlace` failure `.tmp` cleanup + zero-byte zip edge case

**Detailed Fix Log**

- **summary.js — restoreDataRootSibling plaintext-source raw copy (medium, Round 12 incomplete)**: R12 only fixed main.js _restoreSiblingDateRange; summary.js restoreDataRootSibling (full restore/rollback path) still raw-copies plaintext sources into the encrypted directory → plaintext-at-rest, inconsistent with the diary-import path encrypting plaintext sources. Fix: copyDirContentsWithGuard changed to a tri-state classifyFn ('copy'/'encrypt'/'reject') — unlocked: plaintext sources encrypted on disk via DIRENC.atomicWriteJson; locked: plaintext rejected; ciphertext source decryptable with the same key: copied; wrong key: rejected.
- **renderer.js — importSettings remaining ~15 applied counts unchecked (medium, Round 12 incomplete)**: R12 only moved backupEncrypt's applied++ into ok:true; the rest — set-data-dir/set-custom-endpoint/set-custom-model-id/set-backup-schedule/set-backup-retention/set-cloud-backup-endpoint/set-export-prefix/set-export-schedule/set-backup-exclude-patterns/set-backup-poll-interval/set-summ-interval/set-glm-api-abort/set-summ-abort/set-initial-delay — still unconditionally applied++ and sync DOM. Fix: uniformly capture returns — applied++ + DOM sync only when ok:true, keep the original state + console.warn when ok:false (key: set-data-dir when the user cancels the native dialog, set-cloud-backup-endpoint when rejected — no longer misreporting UI state).
- **main.js — _encryptZipInPlace .tmp cleanup + zero-byte edge (low, introduced by Round 12 + edge)**: on streaming-encrypt failure rs/cipher/ws weren't destroyed and .tmp wasn't cleaned (leaked handles + half-ciphertext .tmp accumulating in the output dir); a zero-byte zip writes a 33-byte header+tag that can't be restored. Fix: unified _fail handling (destroy streams + unlink .tmp then reject) + outer catch cleanup fallback + zero-byte zip throws directly.

## [4.3.3] — 2026-08-07

### Streaming Encryption & Dead-Logic Cleanup

- `_encryptZipInPlace` streaming (constant memory, no OOM)
- Locked preview undercount fixed (files no longer vanish from preview)
- 3 magic-number probes read only 7 bytes (I/O)
- `_diaryTick` dead clause removed — `DIARY_REGEN_THRESHOLD` now gates regeneration
- `generateDiary` errorMessage normalization; `importSettings` applied-count accuracy

**Detailed Fix Log**

- **main.js — plaintext source raw-copied into encrypted dir (medium/privacy)**: _restoreSiblingDateRange raw-copies non-magic (plaintext) sources via fsp.copyFile into the encrypted directory → plaintext-at-rest (plaintext diary on disk while encryption is enabled violates the privacy contract, inconsistent with the diary-import path encrypting/skipping plaintext sources). Fix: when unlocked, plaintext sources are encrypted on disk via DIRENC.atomicWriteJson; when locked, skip/fail; only ciphertext sources are raw-copied. (restoreDataRootSibling's similar plaintext raw copy is a rare cross-key-evolution scenario, marked as a known boundary, not extended.)
- **main.js — _encryptZipInPlace whole-zip read OOM (medium/efficiency)**: fsp.readFile reads the entire zip then builds a second encrypted Buffer → peak ~2x the zip size, large backups OOM. Fix: streaming encryption (read stream → cipher transform → header+tag backfill → .tmp → rename), constant memory.
- **main.js — locked preview undercount (medium, Round 11 review)**: in locked probing, when a magic source's dest already exists and is merge/skip, conflictSkip-- runs without re-adding → files vanish from the preview (actual import skips). Fix: only decrement when the real category changes — skip--+overwrite++ on overwrite, merge/skip keeps blind skip counting, skip--+new when dest doesn't exist.
- **main.js — magic-number probe full-file reads in 3 places (low, Round 11 partially applied)**: L1797 fs.readFileSync (probe), L1867 fs.readFileSync (diff source read), L2251 fsp.readFile (srcIsEncrypted) still read whole files just to test 7 bytes. Fix: unify to fd.open+read of the first 7 bytes.
- **main.js — _diaryTick dead logic (low/efficiency)**: the third regen clause `dayActive.length > bc*THRESHOLD` is dominated by `> bc` (THRESHOLD=1.5≥1) → dead code, DIARY_REGEN_THRESHOLD never took effect, and every new block triggered a wasteful generateDiary. Fix: the ratio trigger becomes the sole growth condition `dayActive.length > Math.floor(bc*THRESHOLD)`.
- **summary.js — generateDiary errorMessage not normalized (low/robustness)**: the catch branch's errorMessage: error.message is undefined when a non-Error (string) is thrown, so JSON.stringify drops the failure reason. Fix: normalize to `(error && error.message) ? String(...) : String(error || 'unknown')`.
- **renderer.js — importSettings applied count inflated (low/functional-accuracy)**: applied++ still ran when set-backup-encrypt was rejected → inflated import summary. Fix: move applied++ into the ok:true branch.

## [4.3.2] — 2026-08-07

### Diary Data-Loss Fix & Counting Corrections

- **`generateDiary` catch no longer overwrites existing valid diary (HIGH)** — transient AI failure keeps last good content
- Locked ciphertext-source double-count bug fixed (conflict list no longer suppressed)
- `setBackupEncrypt` checkbox rollback no-op fixed (`_prevChecked = !checked`)
- `key_generation_failed` no longer deletes reused payload
- `_restoreSiblingDateRange` date-path parity with full restore

**Detailed Fix Log**

- **summary.js — generateDiary catch overwrites existing diary (high)**: the catch branch unconditionally atomically writes an error diary (error:true) over an existing valid diary — when glmText throws (network/timeout/quota), the old diary's summary/top3/highlights are permanently replaced by a "diary generation failed" placeholder (data loss). Fix: hoist ex to function scope; if an existing diary is present, return ex directly to keep the old content; only write the error diary when no existing diary to surface the failure.
- **main.js — locked ciphertext-source counting double bug (medium, Round 10 fix4 review ×2)**: ①conflictSkip double-decremented (L1751+L1757 each -1) nets negative → conflict list suppressed, UI shows a negative count; ②unconditional overwrite counting inconsistent with the merge/skip strategy's actual localSkipped. Fix: remove the second conflictSkip--, only count overwrite when dest exists under the overwrite strategy, merge/skip stays skip.
- **renderer.js — setBackupEncrypt checkbox rollback no-op (medium, Round 10 fix6 review)**: when the change event fires, the DOM has already flipped to the new value, so `_prevChecked = _cb.checked` captures the new value → the rollback writes back the same value and never takes effect. Fix: `_prevChecked = !checked` (the checked parameter is already the new value; the pre-call state is its inverse).
- **main.js — key_generation_failed wrongly deletes reused payload (medium, Round 10 fix2 uncovered)**: the key_generation_failed catch unconditionally deletes payload; when the reuse branch's encryptString throws, the payload still holds the old valid key → being deleted causes the next rotation to orphan historical backups. Fix: the catch restores prevPayload instead of deleting.
- **main.js — _restoreSiblingDateRange date-path omission (medium, Round 10 fix5 only fixed the non-date path)**: date-range restore goes through _restoreSiblingDateRange, which rejects ciphertext whenever enabled+unlocked (even if the current key can decrypt); no-date full restore via restoreDataRootSibling validates and allows — the two paths are inconsistent. Fix: mirror fix5 — reject when dirEnc is off, verify and allow via decryptAnyPath when unlocked, allow when locked.
- **renderer.js — importSettings doesn't check the set-backup-encrypt return (low)**: importing backupEncrypt unconditionally sets _be.checked = !!settings.backupEncrypt; when safeStorage is unavailable / the save fails, the checkbox still shows enabled. Fix: capture the return, set checked only when ok:true, keep the plaintext state + a hint on ok:false.
- **main.js/renderer.js — localEncryptionFailed state sync (low, introduced by Round 10 ×2)**: ①history writes encryption_failed before the standalone branch, so the standalone-success reset has no effect on the already-written history → the two UI surfaces draw opposite conclusions; ②the backup-data return didn't include localEncryptionFailed → backupNow's status line showed success and warning together. Fix: uniformly move the history write after the standalone branch; add the field to the return; backupNow detects localEncryptionFailed and uses the warning style.
- **main.js/summary.js — magic-number probe full-file read I/O (low)**: probing the SSADIR1 magic number read whole files, combined with copyFile for 2 full I/O passes per file. Fix: fd.open+read of the first 7 bytes only.

## [4.3.1] — 2026-08-07

### Backup-Encrypt Key Management Completion

- `disable` keeps payload dormant — re-enable reuses same AES key (no rotation)
- Save-settings rollback restores prior payload (no orphaned historical backups)
- `localEncryptionFailed` reset after standaloneZip success (no false alarm)
- `restoreDataRootSibling` same-key ciphertext restore allowed (decrypt-verified)

**Detailed Fix Log**

- **main.js — disable deletes payload causing key rotation (medium, Round 9 review ×2)**: R9's key-reuse fix was incomplete — the disable branch deletes settings._backupEncPayload, so "off then on" never reaches the reuse branch → a new key every rotation → historical .enc.zip backups permanently undecryptable. Fix: keep the payload dormant on disable (only clear backupEncrypt), and make the reuse branch genuinely cover toggle-off→on.
- **main.js — saveSettings-failure rollback wrongly deletes the reused payload (low, Round 9 review)**: the rollback unconditionally deletes payload even when this turn reused an existing key → the next enable rotates the key and orphans historical backups. Fix: capture prevPayload/prevEncrypt and restore on rollback instead of deleting (only delete when newly generated this turn with no old payload).
- **main.js — localEncryptionFailed not-reset false alarm (low, introduced by Round 9)**: after the standaloneZip branch's _encryptZipInPlace succeeds and deletes the plaintext session dir, localEncryptionFailed isn't reset → history records encryption_failed + renderer warns "plaintext storage" falsely (the final artifact is actually encrypted). Fix: reset the flag after standalone online encryption succeeds.
- **main.js — locked merge ciphertext-source preview/actual mismatch (low, Round 8 review ×2)**: with a locked ciphertext source and an existing dest, the actual _importJSONSubdir takes the copyFile-overwrite path (existingRd.value is null, can't truly merge), while the preview counted conflictMerge per conflictAction. Fix: dest exists → count overwrite (copy overwrite); dest absent → count new.
- **summary.js — restoreDataRootSibling rejects same-key ciphertext (medium, Round 9 review)**: R9 changed to reject all ciphertext when enabled+unlocked → same-machine same-key restore (user unlocks then restores) wrongly rejected, log-detail annotation restore fails. Fix: validateFn distinguishes — enabled+unlocked: decryptAnyPath verifies (same key decrypts → allow, wrong key → reject); dirEnc off: magic sources rejected; enabled+locked: allow raw copy.
- **renderer.js — setBackupEncrypt checkbox not rolled back (low/UX)**: when main returns ok:false, the checkbox stays in the clicked state, the UI shows enabled while main has already rolled back. Fix: capture checked before the call, roll back on failure.

## [4.3.0] — 2026-08-06

### Backup Encryption Chain (AES Key Reuse)

- AES-256 key no longer rotated on every toggle — reused when decryptable payload exists
- Backup-encrypt failure surfaced to UI (`localEncryptionFailed`, `settings_save_failed`) — no silent plaintext
- `restoreDataRootSibling` guard completed (wrong-key ciphertext never overwrites good data)
- Save-settings failure rolls back in-memory state

**Detailed Fix Log**

- **main.js — set-backup-encrypt key rotation (high)**: every encrypt=true regenerated an AES key via crypto.randomBytes(32), overwriting _backupEncPayload (no "reuse if decryptable payload exists" check) → toggling off-then-on or importSettings import silently rotated the key, making every historical .enc.zip backup on the machine undecryptable; the new payload also dropped iv, breaking the legacy CBC fallback. Fix: only generate new when the payload is missing/undecryptable, otherwise reuse the existing key + keep the iv field.
- **main.js/renderer.js — backup-encrypt failure silent plaintext (medium)**: _zipAndEncryptDir throwing only console.warn'd and kept the plaintext session dir, while backup-notification still returned {ok:true} → a user who enabled encryption got a plaintext backup without knowing. Fix: the localEncryptionFailed flag is threaded through — history records encryption_failed, backup-notification carries the flag, renderer onBackupNotification shows a prominent warning "backup encryption failed, stored as plaintext".
- **main.js — restoreDataRootSibling guard incomplete (medium)**: the guard only applied when dirEnc was off; enabled+unlocked raw-copied ciphertext → ciphertext keyed with an old password or another machine is permanently unreadable and overwrites good plaintext. Fix: condition changed to `!_(_encOn && !_unlocked)` (dirEnc off or unlocked both route through the magic-aware guard rejecting ciphertext as failed), mirroring main.js _restoreSiblingDateRange; only enabled+locked keeps the raw copy.
- **main.js — scanImportDir locked preview vs actual mismatch (low)**: the preview counted all conflictSkip, but the actual copy-back (locked + source with magic number) succeeds → statistics diverge. Fix: when diariesLocked, probe each source file's SSADIR1 magic number — ciphertext sources counted per conflictAction (will be copied), plaintext sources counted as skip.
- **main.js — set-backup-encrypt save failure doesn't roll back in-memory state (medium)**: saveSettings=false only returned {ok:false} without rolling back settings.backupEncrypt/_backupEncPayload → the next backup within the session encrypts per the in-memory state, producing .enc.zip while the key is never persisted — permanently undecryptable after restart (worse than plaintext). Fix: roll back the in-memory state in the _persisted=false branch (aligned with the key_generation_failed branch).

## [4.2.5] — 2026-08-06

### Encryption Restore Edge Cases

- Ciphertext copy-back gated on `dirEnc enabled+locked` (no ciphertext into plaintext dir)
- Settings restore strips `dirEnc` fields (no lock-out of plaintext data)
- `set-backup-encrypt` checks `saveSettings` return (no silent PII downgrade)
- CMD_WHITELIST "dead commands" verified as indirect calls — not removed

**Detailed Fix Log**

- **main.js — ciphertext copy-back copyFile doesn't check the dirEnc toggle (medium, Round 7 review)**: `srcIsEncrypted()` only checks the magic number, so with dirEnc off, ciphertext gets copied into a plaintext dir → permanently unreadable; the merge strategy also overwrites good plaintext. Fix: copy-back only runs when `DIRENC.isEnabled() && !isUnlocked()` (same-key decodable after unlock), otherwise localFailed. The same root cause is covered in `_restoreSiblingDateRange` (log-details restore gains magic-number protection) and `restoreDataRootSibling` (new `copyDirContentsWithGuard` magic-aware copy).
- **main.js — settings restore doesn't strip dirEnc fields (medium)**: `_importDataFromDir` restoring settings.json didn't strip dirEncEnabled/Salt/Hash (backupEncrypt was stripped, dirEnc wasn't); without a config-snapshot.json, runtime state diverges from settings → after restart the app enters enabled+locked, locking out plaintext data. Fix: add delete for the three fields in the sanitization block; dirEnc state is restored solely via snapshot→importConfig→setDirEncState.
- **main.js — scanImportDir ciphertext-source diff garbled (low)**: with dirEnc off, decryptAnyPath returns null → fs.readFileSync reads ciphertext bytes producing a garbled diff. Fix: when the source has a magic number and decryption fails, push `{action:'skip'}` without diffing.
- **main.js/renderer.js — set-backup-encrypt doesn't check saveSettings (medium, Round 7 same-kind)**: `saveSettings()` return ignored, renderer shows "enabled" when the settings write failed while nothing persisted → after restart it falls back to plaintext backups (PII leak). Fix: check `_persisted`, return settings_save_failed + a do-not-restart warning; renderer setBackupEncrypt displays r.warning.
- **preload.js — CMD_WHITELIST dead commands (low, judged a false positive, not fixed)**: of the ~20 "dead commands" the scan listed, one-by-one verification showed most are active (export-day/range/html/md/logseq/json-range called indirectly via `_runExportCmd`; compress-date-data/delete-date-screenshots/repair-data-integrity via `_withDataMgmtStatus`). The scan didn't recognize the indirect-call wrappers → false positives. Trimming the whitelist is high-risk low-reward, so it's retained (an extra harmless channel beats deleting the wrong one and breaking features).

## [4.2.4] — 2026-08-06

### Settings Persistence & Encryption Read Parity

- `settings_save_failed` was dead code (`saveSettings` never throws) — now checks return value
- `decryptAnyPath` added (magic-probe decrypt for ciphertext backup sources)
- XLSX/PDF exports read encrypted diary via `DIRENC.readJson`
- `manualDiaryNow` / `batchRegenerateDiary` handle `locked` state

**Detailed Fix Log**

- **main.js — settings_save_failed reporting is dead code (high, Round 5 review)**: `saveSettings()` swallows errors in its internal try/catch and returns a boolean, never throwing → R5's `try{await saveSettings()}catch` never triggers; when settings persistence fails, the handler still returns ok:true, renderer shows "enabled" but dirEncEnabled isn't persisted → data appears lost after restart. Fix: check the `_persisted` return value, return settings_save_failed + a do-not-restart warning when false (both enable/disable).
- **main.js — useDirenc reading ciphertext backup source fails (medium, Round 6 chained regression)**: R6's readIncoming uses `DIRENC.readJson(srcFile)`, but readText only decrypts protected paths, so backup paths (backup-data raw-copies ciphertext via copyFile) read ciphertext back as plaintext → JSON.parse fails → the whole diary restore fails. Fix: ① dirEncrypt adds `decryptAnyPath` (SSADIR1 magic probe + decrypt, not subject to the protected-path gate); ② readIncoming three-way (decryptAnyPath → readJson → null); ③ ciphertext sources (locked, undecryptable) fall back to raw-copying ciphertext back to the target (same-key decryptable); ④ preview diff source reads also switch to decryptAnyPath.
- **main.js — encrypt-unlock saveSettings return unchecked (low)**: after a successful migration the saveSettings return isn't checked → new salt/hash not persisted with no hint, and restart repeats the full re-encryption migration. Fix: check `_persisted3`, warn when false.
- **renderer.js — manualDiaryNow doesn't handle locked (low)**: the dashboard "Summarize today" button's generate-diary r.locked falls into the failure branch showing "summarize failed". Fix: the r.locked branch shows 🔒 locked + a toast prompting unlock.
- **main.js — XLSX/PDF exports read diary as plaintext (medium, Round 6 omission)**: XLSX(L4964)/PDF(L5109) exports read diary via fsp.readFile+JSON.parse → with dirEnc enabled the diary sheet/section is silently omitted (CSV/JSON/ZIP already changed; these two missed). Fix: switch to DIRENC.readJson.
- **renderer.js — batchRegenerateDiary doesn't handle locked (low/UX)**: batch generation only checks r.diary else fail++ → locked days misreported as ordinary failures. Fix: count r.locked separately + prompt to unlock first.

## [4.2.3] — 2026-08-06

### Encryption Locked-State & Search

- `readText` locked-gate scoped to protected dirs only (search works on unencrypted dirs)
- `useDirenc` reads ciphertext backup sources via magic-probe decrypt
- Locked-diaries preview count corrected (no double-count)
- `disable/unlock` password errors no longer masked as "too short"

**Detailed Fix Log**

- **renderer.js — settings_save_failed critical warning dropped (medium, Round 5 review)**: the `settings_save_failed`+warning (do not restart) R5 added was swallowed by the `_dirEncErr` fallback; users only saw the reason text and restarted unwittingly → encrypted files appear lost. Fix: `_dirEncErr` adds a branch returning `r.warning` with the full guidance.
- **dirEncrypt.js — readText global locked gate affects search (medium)**: `readText`'s enabled+locked gate applied globally, so search.js searching unencrypted dirs (summaries/manual-notes/imported/user-custom) returned all empty in the locked state, contradicting the dashboard showing those summaries. Fix: add `_isProtectedPath` (path.resolve prefix match against DIARY_DIR/LOG_DETAIL_DIR); apply the encryption/lock gate only to target dirs, fall back to plaintext read/write for non-target dirs.
- **main.js — _scanImportDir locked new diary still counted as added (low, Round 5 review)**: R5's locked classification only covered diaries whose target file exists; new diaries with no target were still counted "added", though the actual import was all skipped. Fix: pass a locked-aware callback to `_scanJSONSubdir` for diaries (all counted as conflictSkip).
- **dirEncrypt.js — disable/unlock too-short-password misreport (low)**: `_checkPassword` failure with password.length<8 returned password_too_short, masking the real wrong-password error. Fix: in disable/unlock, return wrong_password for all failures (length check only at the enable stage, since valid passwords are always ≥8 chars).
- **main.js — useDirenc reading ciphertext backup source (medium, chained regression introduced by Round 5)**: backup-data backups contain dirEnc-ciphertext diaries (raw-copied via copyFile), but `_importJSONSubdir`'s useDirenc branch still `JSON.parse(fsp.readFile(srcFile))` reads them as plaintext → all backup restores fail while dirEnc is enabled. Fix: switch reads to `DIRENC.readJson(srcFile)` for transparent reading (compatible with plaintext export packages + ciphertext backup packages), localFailed on null.
- **main.js — _scanImportDir locked double counting (medium, Round 5 review)**: `_scanJSONSubdir` already counts conflicts, and the diff block does conflictSkip++ again for locked → the same file double-counted + mismatched labels. Fix: counting unified in `_scanJSONSubdir`'s locked callback; the diff block only annotates, doesn't count.
- **main.js/renderer.js — generate-diary doesn't return locked (low)**: the generate-diary handler has no locked branch → renderer shows a misleading "summarize failed" instead of a lock hint. Fix: the handler returns `locked:true` (consistent with get-diary); renderer regenerateDiary shows a 🔒 read-only hint for r.locked.

## [4.2.2] — 2026-08-06

### Export Encryption Completeness

- JSON export reads encrypted `diary` via `DIRENC.readJson`
- ZIP export decrypts diary/log-details before packaging (no ciphertext-in-package)
- CSV export reads encrypted diary via `DIRENC.readJson`
- `_organizeDayCore` returns null on any write failure (no phantom log)
- Password-length messaging unified to "at least 8 characters"

**Detailed Fix Log**

- **main.js — JSON export reads diary as plaintext (high)**: R4 changed logDetails but missed diary — L5248 still `JSON.parse(fsp.readFile)` reads DIARY_DIR as plaintext; with dirEnc enabled the diary is silently dropped. Fix: switch to `DIRENC.readJson`.
- **main.js — ZIP export copies encrypted ciphertext (high)**: export-date-data's legacy zip uses `fsp.copyFile` to copy encrypted diary/log-details → ciphertext inside the package, JSON.parse fails on re-import. Fix: `DIRENC.readJson` decrypt to plaintext before writing into the package (diary + log-details, two places).
- **main.js — CSV export reads diary as plaintext (medium)**: L5188-5192 CSV reads DIARY_DIR as plaintext → with dirEnc enabled the diary rows are silently dropped (same kind as logDetails JSON, previously missed). Fix: switch to `DIRENC.readJson`, skip the row when locked/missing.
- **main.js — _organizeDayCore non-locked write failure still returns a phantom log (medium, Round 4 review)**: R4's ghost-log fix only covered the locked branch; `{ok:false,error}` from disk-full/permission still returns log → renders a phantom log never persisted. Fix: return null on all write failures.
- **renderer.js — dirEnc min-password-length copy inconsistent (low/UX)**: the copy said "at least 4 characters" but `_MIN_PASSWORD_LEN=8`, so entering 4-7 chars gave a self-contradicting error. Fix: unify to "at least 8 characters" (copy + placeholder, two places).
- **main.js — _scanImportDir locked conflict preview vs actual mismatch (low/UX)**: with dirEnc locked, the preview counts diaries as conflicts and the diff shows all differences, but the actual import is all skipped. Fix: when locked, classify diary conflicts as skip + annotate "target directory is encrypted and not unlocked".
- **importer.js — _restoreStoreWithGuard doesn't distinguish locked from write errors (low)**: atomicWriteJson returning {ok:false} was always counted skipped++, misreporting write failures as skips. Fix: `wr.ok`→overwritten, `wr.locked`→skipped, otherwise failed; call sites only count success when `=== 'written'` + add an `added.failed` field.
- **main.js — encrypt-enable/disable persistence-order risk (low)**: encrypt/decrypt all files first, then saveSettings whose thrown error is swallowed → files encrypted but settings not written, diary appears lost after restart. Fix: give saveSettings its own catch returning `settings_save_failed` + an explicit do-not-restart warning.

## [4.2.1] — 2026-08-06

### Encryption Chain Hardening

- `save-diary` non-locked write failures no longer silently dropped
- JSON export reads encrypted log-details via `DIRENC.readJson`
- Import no longer writes plaintext into encrypted dir; merge reads encrypted JSON
- Encryption locked-state surfaced in UI (no ghost logs)
- `disable`/`enable` migration guards (`_migrating`); unlock read-window fallback

**Detailed Fix Log**

- **main.js — save-diary non-locked write failure silently drops data (medium, Round 3 review)**: save-diary only intercepted `wr.ok===false && wr.locked`; `{ok:false,error}` from disk-full/permission/IO errors passed through returning `{ok:true}` → renderer shows saved while the diary was never persisted. Fix: consistent with `_saveDayLogNote` — honestly report all non-ok returns (`locked` or `save_failed`+error).
- **main.js — JSON export reads encrypted log details as plaintext (medium)**: `JSON.parse(fsp.readFile(log-details))` plaintext read → with dirEnc enabled, reading ciphertext bytes makes JSON.parse throw and get caught → exported JSON permanently missing the logDetails field. Fix: switch to `DIRENC.readJson` (value null when locked, honestly omitted).
- **main.js — _importJSONSubdir writes directly into encrypted dir (medium)**: `fsp.copyFile/writeFile` wrote directly into the encrypted target (C.DIARY_DIR); overwrite put plaintext on disk violating the privacy contract, and merge reading encrypted JSON threw and lost data. Fix: add a `useDirenc` parameter (true for diaries), read via `DIRENC.readJson`, write via `DIRENC.atomicWriteJson`, skip counting localSkipped when locked.
- **main.js — _scanImportDir conflict preview reads ciphertext (low)**: `fs.readFileSync(destPath)` reads the encrypted DIARY_DIR → the diff shows garbled ciphertext / misjudges. Fix: for DIARY_DIR targets use `DIRENC.readJson` to get the plaintext value then serialize the diff.
- **renderer.js/main.js — encrypted locked-state not surfaced, ghost logs (medium)**: loadDayLogDetail ignores `r.locked` and falls into organize-day, generating a phantom log that can't be persisted; loadDiary ignores locked, showing "no diary" + dead buttons. Fix: ① loadDayLogDetail/loadDiary check `r.locked`, show a read-only hint, return; ② `_organizeDayCore` returns null when locked.
- **dirEncrypt.js — disable/enable lack the _migrating guard (low)**: during disable()/enable() full traversal, concurrent writeText encrypts with the current _key; after completion enabled=false+_key=null, files keep the magic number and fail to parse as plaintext. Fix: wrap with `_migrating=true` (restored in finally), consistent with unlock().
- **dirEncrypt.js — unlock migration read-window old-ciphertext fallback (low)**: in the encrypt phase _key has already switched to newKey; concurrent readText/readJson on old-key-ciphertext files fail decryption and return null (_migrating only blocks writes, not reads) → the UI briefly shows "no diary" during the migration window. Fix: add `_migratePrevKey`; readText retries once with the old key when decryption fails.
- **dirEncrypt.js — unlock migration crash window (low)**: after full re-encryption, encrypt persists the new salt+hash; a crash in between leaves config holding the old salt → newKey files permanently undecryptable. Fix (in-memory dual-key fallback): `_migratePrevKey` keeps old files readable during the migration process; persisting prev dual keys is a deeper protection left for later.

## [4.2.0] — 2026-08-06

### Encryption Chain Entry (save-diary)

- `save-diary` routes through `DIRENC.atomicWriteJson` (no plaintext bypass); locked → `{ok:false, reason:'locked'}`
- Unlock migration rollback + decrypt-phase concurrency races fixed
- `_sourcesNewerThan` single-probe false-delete fixed
- `aggregateBy` knownSourceDays filter-correlation fixed
- SRI hash sync on renderer.js change

**Detailed Fix Log**

- **main.js — save-diary bypasses the DIRENC encryption layer (medium)**: the `save-diary` IPC wrote diaries with plaintext `_atomicWriteJson`, bypassing the encryption layer (other diary-write paths use DIRENC). With encryption enabled+unlocked the diary lands as plaintext; writing plaintext while enabled+locked (read-only state) violates the privacy contract. Fix: switch to `DIRENC.atomicWriteJson`, return `{ok:false, reason:'locked'}` when locked.
- **analytics.js — _sourcesNewerThan single-probe false-delete (low, Round 2 review)**: probe-deletion implementation bug: any single probe ENOENT returned true → days where summaries are missing but log-details exist force recompute on every cache hit within the 60s TTL, permanently disabling the heatmap/aggregation cache. Fix: only judge deletion when that day's summaries+log-details are all ENOENT and knownSourceDays contains the day.
- **analytics.js — aggregateBy knownSourceDays filter correlation (low, Round 2 review)**: knownSourceDays is built from filtered days, but statsTotals accumulates globally → deleted un-filtered days aren't probed and statsTotals stays stale until TTL. Fix: when there's no filter (the only scenario accumulating statsTotals) build it from `aggSourceDays` (all keys' non-zero aggregateDay results).
- **dirEncrypt.js — rollback-window concurrent write with the old key (low, Round 2 review)**: in unlock migration's failed-rollback path, when `_key` is still newKey, `_transformAll(newKey,'decrypt')` restores plaintext, while concurrent writes during the rollback window encrypt with newKey → permanently unreadable after switching back to r.key. Fix: set `_key = r.key` **before** the rollback decrypt (_transformAll takes an explicit key parameter and doesn't rely on _key).
- **dirEncrypt.js — decrypt-phase concurrent-write race (medium, Round 2 review)**: during unlock migration's decrypt phase _key is still r.key; concurrent writeText writes old-key ciphertext → after switching `_key=newKey`, the encrypt pass skips it → permanently unreadable. Fix: add a module-level `_migrating` flag, at the top of writeText `if(_migrating) return {ok:false, locked:true}`, restored via try/finally in unlock migration.
- **importer.js — normDate dead condition (low, Round 2 review)**: `v < 1e12` is always true in the seconds branch (entry already v<1e11), a dead condition; real second timestamps [4.1e9,1e11) still get re-parsed as ms into 1970 and accepted. Fix: change to `v < 1e11`, clarifying "only consider re-parsing in the seconds branch" + correct the comment on the inherent ambiguity trade-off.
- **renderer.html — SRI hash not synced (low)**: after changing renderer.js, renderer.html's SRI integrity wasn't regenerated in sync, so strict-SRI production builds fail to load the whole page. Fix: run `node scripts/verify-sri.js` to regenerate and persist (PASS this round).

## [4.1.1] — 2026-08-06

### Data Integrity & Encryption Edge Cases

- `_timelineDateLabel` timezone offset fixed (UTC-negative offset showed wrong weekday)
- Pipes `_buildContext` no longer skips diary summary for summary-less days
- `dirEncrypt` unlock migration concurrent-write fixed (old-key ciphertext no longer orphaned)
- Derived block-key cross-day/hour validation
- Double-trailing-dot IP SSRF bypass closed

**Detailed Fix Log**

- **analytics.js — _timelineDateLabel timezone offset (medium)**: `new Date(dayKey)` (ISO date-only parsed as UTC) then taking local getDate/getMonth/getDay → in UTC-negative-offset timezones (UTC-1..-12, roughly 1/3 of the world) the date label and weekday shift to the previous day; inconsistent with weekRange/monthRange's `'T00:00:00'` local-parsing convention. Fix: unify to `new Date(dayKey + 'T00:00:00')`.
- **pipes.js — summary-less days miss the diary summary (low)**: `_buildContext`'s `if(!summs||!summs.length) continue;` sits before the diary-summary append, so shadow days with no summaries but with a diary (save-diary manual saves / diary-only / imported) skip the diary summary. Fix: restructure the loop, move the diary-summary block before the continue, and still emit the `## dk` heading for diary-without-summaries days.
- **dirEncrypt.js — unlock migration concurrent old-key write (low)**: the migration path first sets `_key` to the old derived key; during `_transformAll(newKey,'encrypt')` re-encryption, concurrent transparent writes encrypt with the old key carrying a magic number → skipped by the re-encryption pass → after `_key=newKey` finally applies, that file fails decryption with the new key and is unreadable. Fix: set `_key=newKey` before re-encryption, and the failure-rollback branch switches back to the old key.
- **summary.js — record-derived block key cross-day/hour pollution (low)**: `_listBlockCandidatesForDate` deriving block keys from data.json image records doesn't validate im[1]==dayKey, im[2]==current hour → cross-day/hour references (restore/manual edit/corruption) generate wrong block keys for other dates, polluting the export/backup/verify/repair enumeration. Fix: extract dayKey+hour from the hrPath basename, add `if(im[1]!==hrDate||im[2]!==hrHour) continue;`.
- **config.js — double-trailing-dot IP normalization (low, Round 1 review enhancement)**: last round's `s.replace(/\.$/,'')` stripped only one trailing dot, so `127.0.0.1..` was still judged non-IP → SSRF degraded to DNS-only blocking (verified the save/runtime dual checks can be bypassed). Fix: change to `s.replace(/\.+$/,'')` stripping all trailing dots + normalize the same way before `_isPrivateIP`'s `.local` check (covers a trailing-dot FQDN like `foo.local.`). Verified: single/double/triple trailing-dot IPs all judged private, `8.8.8.8` still public, `foo.local.` judged private.
- **importer.js — normDate second/ms re-parse ambiguity (low, Round 1 review)**: Round 1's windowed heuristic triggers `new Date(v)` re-parse for real second timestamps in [~4.1e9,1e11) (year>2100) → the second timestamp wrongly converts to 1970 (~130-year error). Fix: tighten the re-parse condition — only re-parse when `new Date(v)`'s year falls in [1970,2100] and the seconds interpretation gives year>2100.
- **analytics.js — _sourcesNewerThan can't detect file deletion (low, Round 1 review enhancement)**: three-point-sample stat ENOENT treated as "not updated" → deleted days' stale data lags up to the 60s TTL. Fix: add a `knownSourceDays` parameter (the set of days with blockCount>0 at cache build), and when a sampled day's stat is ENOENT and the day is in the set → force recompute; both getYearHeatmap + aggregateBy caches wired in.
- **renderer.js — onUpdate content signature misses mid-block changes (low, legacy)**: `_sig` only takes `len:lastSummarizedAt:lastBlock`, so content changes in middle blocks (same length/end) keep the signature unchanged → heatmap/timeline don't refresh and show stale data. Fix: enhance the signature with the first block's block/desc length + the last block's desc length (O(1) comparison).

## [4.1.0] — 2026-08-06

### Data Integrity & Path Security

- Same-second burst screenshots (`-SS_N.png`) no longer dropped — 6 PNG regexes accept optional `(?:_\d+)?` suffix
- Day-key path-escape guarded in `getDashboardData` / `_listBlockCandidatesForDate` / `collectBlockRecords`
- Import date parsing (epoch s/ms) disambiguated — no more ~33000-year or 1970 collapse
- IPC contract fixed: `set-auto-organize-log` added to preload whitelist + settings toggle
- Trailing-dot IPv4 SSRF bypass closed (`_normalizeIP` strips trailing dots)
- Cache TTL mid-date invalidation, time-sync retry, showToast type-safety, timeline stale-render fixes

**Detailed Fix Log**

- **importer.js / summary.js / main.js — same-second burst screenshots invisible (data loss, medium)**: `-SS_N.png` collision naming didn't match the block-key regex → completely missed by the scan/summary/export pipeline. All 6 PNG filename regexes relaxed (summary.js ×4, main.js ×2) to accept the optional `(?:_\d+)?` numeric suffix.
- **analytics.js / summary.js — dayKey path escape (medium)**: `getDashboardData`/`_listBlockCandidatesForDate`/`collectBlockRecords` join `path.join` with an unvalidated dayKey → `..\` could traverse directories to read arbitrary JSON. Strict `YYYY-MM-DD` validation added (invalid → empty result/null).
- **main.js / preload.js / renderer — IPC contract broken (medium)**: the `set-auto-organize-log` handler exists but is missing from the preload `CMD_WHITELIST` with no renderer UI. Whitelist + settings-page toggle added (`applyAutoOrganizeLog` + ALLOWED_CLICK_FNS registration + load-time echo).
- **config.js — trailing-dot IPv4 SSRF bypass (low)**: `10.0.0.1.` judged invalid by `net.isIPv4` → `_isPrivateIP` returns false. `_normalizeIP` now strips a single trailing dot first. Verified: `10.0.0.1.`/`127.0.0.1.` → private, `8.8.8.8` → public.
- **importer.js — normDate epoch second/ms misjudgment (low)**: pre-2001-09-09 ms timestamps (~9.78e11) treated as seconds ×1000 → absurd ~33000-year dates. Changed to a windowed heuristic `v>=1e11→ms, otherwise seconds` + `year>2100` re-parse as ms fallback.
- **analytics.js — cache TTL doesn't invalidate mid-dates (low)**: `_sourcesNewerThan` only stat'd the newest day → manually edited mid-range dates don't invalidate within the 60s TTL. Now samples first/middle/last three days (≤6 fs.stat calls).
- **preload.js — permanent offset 0 after time-sync retries exhausted (low)**: after all 500ms/1s/2s retries fail, the renderer process uses offset 0 forever → clock divergence from the main process misaligns date keys. Added a 30s periodic retry until `_timeSyncReceived` is set.
- **pipes.js — cross-day MAX_CTX_BLOCKS overflow (low)**: the outer day loop plus diary-summary concatenation can exceed the 120-block cap. Both places gain a `lines.length < MAX_CTX_BLOCKS` boundary check.
- **renderer.js — showToast lacks type protection (low)**: a non-string msg (e.g. an Error object) throws TypeError in `.startsWith`. Now `String(msg ?? '')` first, covering all 332 call sites.
- **renderer.js — renderTimeline cache length-check stale render (low)**: `_allSummariesRev.length===allSummaries.length` renders a stale timeline when lengths coincidentally match. Introduced `_summariesRevGen` content version number, incremented at all 3 assignment points.

## [4.0.0] — 2026-08-03

### Feature Batch: 15 Features — Final Acceptance

**15 features implemented & accepted** (P1 ×5 / P2 ×5 / P3 ×5):

**P1 — Core**
- 🏷️ **Free-form Tags (Full Chain)** — tags on day/segment/entry levels, chip editing + sanitization, search & exact tag filter, #tag in md/text/html export, QA context injection
- 🌗 **Theme / Dark Mode** — full CSS-variable theming, light/dark toggle, persisted & restart-safe, no hardcoded colors
- 📅 **Yearly Calendar Heatmap** — GitHub-style 7×N grid, 5-level intensity, tooltip + day drill-down (60s throttled cache)
- 📈 **Goal Achievement Curve** — daily actual vs target dual-line Canvas chart, half-life tolerance for missed streaks
- 📥 **External Import + Migration** — format detector (JSON/Markdown/CSV/plain text), fuzzy field mapping, LLM semantic fallback, merge-preserve (never overwrite), screenshot import, symmetric JSON full export

**P2 — Productivity**
- 🔄 **Auto-Update** — electron-updater integration (check/download/apply), progress + restart, manual download fallback
- 📋 **Kanban View** — column-by-project/category/tag, drag&drop regrouping, 3 preset boards, named views in user-custom/views.json
- ⚡ **Event-Driven Capture Source** — optional activity-triggered capture (idle skip), default 20s timer mode untouched
- 📊 **Multi-Dimensional Stats** — group-by (project/category/tag/day/week/month), combined filters, named views, filtered export snapshot
- 🔒 **Privacy Exclusion List** — configurable process/window-keyword/PII regex list, masked before cloud GLM calls & exports

**P3 — Advanced**
- 🔌 **Lightweight Pipes** — JSON-defined AI agents (manual/daily/weekly) reusing GLM pipeline, outputs to user-custom/pipes/out/
- 📚 **Logseq Export** — journals/YYYY_MM_DD.md with #tag, overview + per-block entries
- 🔐 **Optional Encryption** — AES-GCM directory-level encryption for log-details/diaries, password unlock (hash only, no plaintext), default off
- 🧠 **Offline OCR** — PaddleOCR→ONNX WASM in isolated worker, on-demand model download (no default bloat), GLM cloud-first with OCR fallback
- 🤖 **BYO-LLM Provider Panel** — multi-provider abstraction (Ollama / GLM / OpenAI-compatible), baseURL/model/key, test-connection, SSRF protection & domain whitelist retained

**Test**: edge-bug + hardcoding/feature-completeness test agents → **FAIL, FAIL** (findings tracked for review)
**Tri-party grading**: r1 avg = **95.0**; r2 avg = **97.3** → **PASS** (threshold ≥ 95)
**Files touched**: services/importer.js, pipes.js, offline-ocr.js + offline-ocr.worker.js, captureMode.js, dirEncrypt.js, kanban.js, privacy.js, providers.js, statviews.js, tags.js, theme.js, updater.js (new) + analytics.js, goals.js, search.js, export.js, qa.js, helpers.js (modified); config.js, main.js, preload.js, renderer.js, renderer.html, renderer.css, package.json (electron-updater, bumped to v2.0.0); user-custom/views.json + pipes/ data.

**Post-test fixes** (test-gap repair): privacy exclusion list now applied in `summarizeBlock`/`generateDiary` **before** cloud GLM (PII masked, excluded blocks dropped, no request when all excluded — privacy red line); range JSON export UI added (`exportJsonRangeNow` button, `export-json-range` channel now reachable). Both verified: node --check + behavior test.

## [3.0.0] — 2026-08-03

### Hardening & Quality Release

A comprehensive hardening release addressing **~180 issues** across security, crypto, data integrity, performance, and export privacy.

**Security (SSRF / XSS / IPC / paths)**
- SSRF: full-address DNS resolution blocks multi-A-record / DNS-rebinding hosts; AWS/GCP/Azure/Alibaba cloud-metadata IP blocklist; config.js `_normalizeIP` now also normalizes octal-integer and shorthand-dotted forms (`017700000001`, `127.1`, `192.168.1`)
- IPC sensitive-command source verification (`_isTrustedIPCSender`), `open-file` whitelist tightened, `_isSanctionedSourcePath` / `_isSanctionedZipPath` gates on migrate/restore paths
- XSS: `esc()` URL-scheme whitelist (preserving Windows drive letters), avatar `data:` URI limited to whitelist SVG
- Zip Slip cross-drive bypass closed; `glm.js` redirects restricted to https (no http downgrade that could resend Bearer tokens)

**Crypto & key security (safeStorage / backup-encrypt / fingerprints)**
- `set-backup-encrypt` and API keys fail-closed when safeStorage is unavailable; key-generation failure rolls back
- Cloud-backup endpoint stored encrypted via safeStorage + plaintext migration + redacted display (`_redactCloudEndpoint`)
- Certificate-fingerprint trust persisted as array + first-trust timestamp — 24h auto-revoke no longer resurrected by settings, re-trust dead-loop fixed

**Data integrity & loss prevention**
- Log fallback-queue duplicate-push fix (no duplicated/lost lines); backup failure no longer deletes completed restore points
- Imported `data.json` merged atomically by image key (withFileLock); recoverable copies (.bak/.overflow) retention tied to cleanup policy/backup cadence
- `generateDiary` dayActive block-count aligned; diary write failures surfaced honestly

**Performance & cache**
- Directory cache invalidated per-dateKey (`_invalidateDirCacheFor`) instead of full clear each tick; `_LogRingBuffer` replaces O(n) unshift; `_sha256Stream` streams with LRU+TTL
- `updateLogs` keyed DOM reconciliation (no full rebuild per tick); `_fetchAllByDate` shares paged/concurrent IPC, ~180 lines of duplicate fetching removed
- `_sha256Cache`/`_dirCache`/`_dashCache` became true LRU (`_lruPromote`)

**Config snapshot & backup/restore fidelity**
- `exportConfig`/`importConfig` round-trip timing/compressLevel/allowLocalDev/audit fields with readback validation
- Audit files deduped/idempotent on import & restore (A→B→A switch doesn't duplicate); restore applies fully sanitized settings
- `restoreDataRootSibling` sibling-directory backup/restore; log-details/manual-notes/user-custom enter date enumeration, backup, storage stats

**Export/import & privacy masking**
- XLSX/PDF/CSV diary export uses real fields (summary/top3/highlights/todos) — auto-generated diaries no longer skipped
- `maskSensitive` routed to markdown/txt/html; `_maskExportFields` deep-copies masked summaries/diary; `_noteTitle` and software-field leaks closed
- Imported compressed archives support range filter + monthly-zip dedup; backup carries archives end-to-end

**Dependencies & tooling**
- electron ^31→^43, xlsx→0.20.3 CE (vendor checksum script + SRI regeneration)
- HEATMAP_BLOCKS/BLOCK_MINUTES injected to preload via additionalArguments (no hardcoded mirror); blockKey parsing consolidated into date-utils-shared
- SRI regenerated + verify-* scripts + npm test wired each round

## [2.0.0] — 2026-07-31

### Hardening & Quality Checks

**54 LifeProgress issues resolved** across 9 quality dimensions (code quality, modularity, security, maintainability, functionality, tests, updates, docs).

**Security**
- XSS eliminated from all innerHTML paths — `escUrl()`, `isValidUrl()`, DOMPurify
- IPC channel security: `CMD_WHITELIST`, rate limiting, key validation, URL whitelist
- Bare `catch` blocks hardened with error logging

**Code quality**
- `analytics.js` / `summary.js` single-line functions refactored to multi-line readable format
- Hardcoded constants (`START_DELAY`, `ACTIVE_HOUR_RANGE`, `HEATMAP_DAYS`) extracted to `config.js`
- JSDoc added for all public functions

**Robustness**
- Defensive programming: null checks, retry logic, file-existence guards
- 50MB size limit in `helpers.js` `readRecords`
- `updatePreview()` helper extracted in `renderer.js`

**Verification**: all 54 fixes confirmed applied; all security guards active; syntax checked; zero hardcoded absolute paths; zero bare catch in critical paths.

## [1.2.5] — 2026-07-29 / 07-30

### Hardening & Quality Checks

- **Code quality**: all 5 JS files pass Node.js syntax check; innerHTML patterns use `esc()` throughout
- **Modularity**: clean 4-module service split; config.js single source of truth; IPC handlers domain-grouped; `CMD_WHITELIST` enforced
- **Security**: all 14 findings from `security_findings.json` addressed — sandbox:true, safeStorage encryption, SSRF protection, input validation, DOM XSS eliminated
- **Maintainability**: clear section headers, consistent naming, documented architecture
- **Robustness**: backward compatibility confirmed with pre-existing data JSON format

## [1.2.4] — 2026-07-29

### Fixed
- **fix(main.js)**: `notifySumm()` now checks window alive BEFORE updating hash — prevents state loss when window is destroyed mid-send
- **fix(main.js)**: Added missing backup IPC handlers — `verify-backup-integrity`, `select-backup-dir`, `get-backup-config`, `get-backup-size`, `set-backup-schedule`, `set-backup-retention`, `set-backup-poll-interval` — renderer was calling these but no handler existed, returning `"unknown: cmd"` errors
- **fix(renderer.js)**: `updateBtn()` hardcoded `'20s'` → dynamic `screenshotInterval` template
- **fix(renderer.js)**: `setPeriod()` removed `window.event` fallback — uses `e.target` or falls back to first `.period-btn`
- **fix(renderer.js)**: `applyBgOpacity()` added `isNaN()` guard — prevents `NaN` CSS custom property
- **fix(renderer.js)**: `_callParen()` regex now allows whitespace around function name and args — `fn ( arg )` no longer fails silently
- **fix(helpers.js)**: `withFileLock()` return swallows unhandled rejection — `return next.catch(() => {})` prevents Node.js `unhandledRejection` crash
- **fix(main.js)**: `loadSettings()` initializes backup config defaults — `backupDir`, `backupSchedule`, `backupRetentionDays`, `backupPollInterval`

---

## [1.2.3] — 2026-07-28

### v1.2.3 Feature Batch — Full Feature Summary

- **📄 Log Detail Page**: 30-min blocks with time-period headers, full OCR raw text, manual notes, auto + manual organization, plain-text permanent archive
- **📊 Statistics Panel**: category distribution, software Top, focus streaks, today vs yesterday
- **📅 Weekly Report**: auto-generated weekly activity review
- **🔍 Full-Text Search**: logs / OCR text / manual notes / diary
- **📦 Complete Export**: log overview + details + screenshots, weekly export, printable HTML→PDF, sensitive-data masking
- **🧩 Universal Customization Layer**: project aliases, category overrides, time overrides, daily tags
- **✍️ Manual Backfill**: record off-screen activities + out-of-screen time labeling
- **🎯 Goal & Habit Tracking**: progress bars, achievement rate
- **🧭 Life Timeline**: life-event timeline + On This Day
- **✉️ AI Weekly Review Letter**
- **🔐 Privacy Vault**: export masking toggle, sensitive-string scanning
- **🖥️ Desktop Tray**: today's activity, current project, export today

**Files touched**: main.js, renderer.js, renderer.html, renderer.css, config.js, preload.js, services/ (summary, analytics, qa, helpers, search, customize, export, goals, manual, date-utils-shared), package.json + bilingual README/CHANGELOG

### Added
- **📄 Log Detail Page** (Dynamic tab) — per-date activity breakdown with durable plain-text records
  - **30-minute detail blocks** with large time-period headers
  - **Full OCR raw text** preserved for every screenshot (original AI vision text)
  - **Manual notes** per block — editable and persisted
  - **Auto + manual organization**: auto-generated entries plus user annotations
  - **Plain-text export** — permanent save independent of the app data store

### Added
- **🎨 Visual customization** (Settings → Appearance section)
  - Font size slider (10–28px, CSS variable `--content-font-size`)
  - Background opacity slider (5–90%, CSS variable `--bg-opacity`)
  - Background color picker (CSS variable `--accent-color`)
  - Flash sweep effect (intensity + duration sliders, CSS vars `--flash-op` / `--flash-dur`)
  - Flow drift effect (intensity + duration sliders, CSS vars `--flow-op` / `--flow-dur`)
- **🔗 Custom (third-party) provider** — universal OpenAI-compatible endpoint
  - Endpoint URL + Model ID fields in Setup/Config
  - Dynamic `GLM_API` / `MODEL` getters with `_customEndpoint` / `_customModel` fallback
  - Key persistence for custom endpoint + model in settings.json
- **📂 Data directory selector** (Settings tab)
  - Browse button → native folder picker → immediate data redirect
  - Reset button → back to app default root
  - Dynamic getters (`ROOT`, `SUMM_DIR`, `DIARY_DIR`) respect `_dataRoot`
- **📋 Data management panel** (Settings tab)
  - Date grid: clickable date chips with screenshot count badges
  - **Compress**: ZIP each date's screenshots into a downloadable archive
  - **Delete**: remove all screenshots for a selected date
  - **Export**: bundle selected date's data (screenshots + summaries) into a portable ZIP
- **🖥️ System tray + close confirmation**
  - Tray icon with context menu (Show / Quit)
  - Close dialog: 3 options (Run in background / Quit / Cancel)
  - `isQuitting` flag prevents tray-destroy on window close only
- **🔓 `open-file` IPC** — safely open local exported ZIP files via `shell.openPath` (replaces insecure `open-url` for file paths)

### Changed
- **Timer architecture**: circuit breaker guards (`_summBusy`, `_diaryBusy`) prevent callback re-entrance
- **tick() scheduling**: `finally` block now uses remaining time instead of fixed C.INTERVAL
- **startSummCycle()**: `isSummarizing` reset in `finally` for deadlock recovery
- **processQueue()**: full `await` in setTimeout callback ensures sequential execution
- **CSS variable names**: `--flash-duration` / `--flow-duration` → `--flash-dur` / `--flow-dur` (matched to `@keyframes`)
- **IPC commands**: 26 → 36
- **Hardcoded constant extraction**: all inline magic numbers replaced with named constants — DIARY_INTERVAL, INITIAL_DELAY, ACTIVE_HOUR_START, ACTIVE_HOUR_END (main.js); HEATMAP_BLOCKS, DETAIL_TIMEOUT, MS_PER_DAY (renderer.js); HEATMAP_DAYS, WEEK_DAYS, MONTH_DAYS, TOP_N, BLOCK_MINUTES (analytics.js)

### Fixed
- `config.js` `GLM_API` / `MODEL` getters now check `_customEndpoint` / `_customModel` when provider is `'custom'`
- `renderer.js` `loadDataManagement()` never called — added call in `loadSettingsTab()`
- `renderer.js` CSS variable name mismatch: all 4 occurrences corrected
- `renderer.html` missing #flashLayer / #flowLayer DOM elements added
- `renderer.js` `initDashboard()` timer leak: `clearInterval(dashRefreshTimer)` before reassignment
- `renderer.js` `setPeriod()` removed `window.event` dependency (non-standard IE API)
- `renderer.js` `showTestSuccess()` / `showTestFail()` added old overlay cleanup
- `renderer.js` data management panel: `loadDataManagement()` now auto-refreshes after compress / delete / export
- `renderer.js` `initDashboard()`: added `_dashBusy` guard to prevent callback re-entrance in 10s refresh interval
- **Visual slider persistence**: `applyFontSize`, `applyBgOpacity`, `applyBgColor`, `applyFlash`, `applyFlow` now call `set-visual-setting` on every input (P0 fix)
- **CSS variable name mismatch (P0)**: `applyFlash` now sets `--flash-op` / `--flash-dur`, `applyFlow` now sets `--flow-op` / `--flow-dur` (was setting unused `--flash-intensity` / `--flow-intensity`)
- **Visual settings restoration**: `loadSettingsTab()` now calls `get-visual-settings` to restore all slider positions on settings tab load (P0 fix)
- **showHmTip XSS (P0)**: `b.summary.timeRange` and `b.summary.category` now escaped via `esc()`
- **showHmTip XSS (P0)**: `b.summary.timeRange` and `b.summary.category` now escaped via `esc()`
- **Silent catch resilience**: `catch {}` blocks in optional data-loading paths (`loadTodayState`, `collectDateDirs`, `checkApiKey`, `loadSettingsTab`, `loadAppearanceSettings`, `loadDataManagement`) hardened with proper fallback initializers — prevents unhandled rejection propagation on missing/empty data files

### Security
- **Command injection fix**: replaced `execSync` with `execFileSync` in `compress-date-data` and `export-date-data` — paths serialized via `JSON.stringify()` (safe escaping), no shell interpolation
- **API key leak fix**: `export-date-data` now strips `glmApiKey` from exported `settings.json` before archiving
- **DOM XSS fix**: `renderTimeline()`, `loadDiary()`, and `showHmTip()` — `s.timeRange`, `s.category`, `b.timeRange`, `b.project`, `b.summary.timeRange`, `b.summary.category` now properly escaped via `esc()`
- **Local file path fix**: new `open-file` IPC uses `shell.openPath()` instead of `open-url` + `shell.openExternal()` for local ZIP files (prevents protocol validation bypass)
- `ALLOWED_VISUAL_KEYS` whitelist in main.js IPC handler (only known visual keys accepted)
- Date format validation (`/^\d{4}-\d{2}-\d{2}$/`) for compress/delete/export date filters
- `open-url` protocol validation via `new URL(url).protocol`

---

## [1.2.2] — 2026-07-28

### Added
- **🎨 Appearance settings** (new section at bottom of Settings tab)
  - Custom background image (file picker → auto-copy to AppData directory)
  - Custom AI avatar and user avatar (takes effect immediately in Q&A tab)
  - Magic Number file-header validation (prevents fake extension uploads)
  - Auto-cleanup of stale image references on startup
- **logo_source.html** — CSS robot-eye Logo artwork
- **logo.png** — Rendered from CSS art via Electron offscreen BrowserWindow

### Fixed
- `saveSettings` empty catch block → now logs error details
- `before-quit` / `window-all-closed` now clears all 3 timers (summTimer, _diaryTimer, _startTimeout)

### Security
- Magic Number validation blocks fake extension attacks (reads first 8 bytes: JPG/PNG/GIF/BMP/WebP)
- File existence check on `get-appearance` auto-cleans stale references, silent fallback to default

---

## [1.2.1] — 2026-07-28

### Fixed
- `saveSettings` catch: empty `catch {}` → `catch (e) { console.error(e.message) }` for traceable write failures
- `before-quit` & `window-all-closed`: added cleanup for `global._diaryTimer` and `global._startTimeout`

---

## [1.2.0] — 2026-07-27

### Added
- **Dual-provider architecture**: GLM (Zhipu) + Qwen (Alibaba Bailian) dynamic switching, unified by config.js
- **Vision model selector**: Settings tab clickable model list (GLM: 5v-turbo/4.6v/flashx/flash/4.5v, Qwen: VL-MAX/plus/72b/32b/7b) + custom model ID input
- **Custom model input**: Type any model ID directly
- **Stateless test-before-save**: Test API with pending config before persisting, no race conditions
- **Agentic Q&A engine**: 3-round keyword search (keywords → summaries → diary → fallback)
- **84-day GitHub-style heatmap** on Dashboard
- **Donut chart** activity type distribution
- **Gemini routing**: Optional Gemini API support
- **Glassmorphism theme**: Dark Morandi palette, shimmer animation, physics click feedback
- **CSP header**: Restricts script/style sources to self + API domain

### Changed
- Monitor off by default (user clicks ▶ to start)
- First-launch setup overlay guides provider selection + API key input
- Screenshot interval: 30s → 20s
- IPC commands: 14 → 23

### Fixed
- Timer leak on provider switch (all 3 refs cleared)
- Q&A 3-round search falls back correctly when no keyword match
- NDJSON parser compatible with legacy JSON array format

### Security
- Save flow: test-before-save eliminates API key rollback race condition
- DOM: createElement + textContent (no innerHTML) + esc() + enc() double-layer defense
- Preload: only exposes cmd() + onUpdate()
- contextIsolation: true + nodeIntegration: false

---

## [1.0.0] — 2026-07-15

### Added
- Initial release
- 20s screenshot + GLM 4.6V-FlashX cloud vision analysis
- 10-minute activity summaries (7-category system)
- Daily AI diary generation
- Dashboard (stats, heatmap, software rankings)
- Agentic natural language Q&A engine
- NDJSON streaming storage format
- 6-tab UI: Monitor, Dynamic, Diary, Dashboard, QA, Settings

---

### 1.x-Era Hardening (pre-2.0)

Early unversioned hardening work (mid-July 2026, after 1.0.0, before 2.0.0) hardening the newly-built feature surface (dirEncrypt, offline-ocr, export/import, search, kanban, manual, pipes, privacy). **~130 root issues fixed**. These are preserved here as the original audit trail — condensed for readability.

**Directory encryption & key security (dirEncrypt / safeStorage)**
- All readers (search/analytics/kanban/export) transparently decrypt via `DIRENC.readJson`
- PBKDF2 iterations 100k→600k, min password 4→8 chars, unlock auto-migrates with partial-failure rollback; `_migrating`/`_migratePrevKey` guard concurrent old-key writes
- safeStorage fail-closed across all persisted secrets; `$pbkdf2$` → safeStorage migration; `_backupEncPayload` stripped from backup/export settings snapshots

**SSRF / network-layer protection**
- `createPinnedAgent` pins connections to verified public IPs (blocks DNS-rebinding TOCTOU)
- IP normalization strips trailing dots / double-trailing-dot bypass; `_SENSITIVE_CMDS` source gating
- https-only redirects; `_validateEndpointRuntime` fast-path for built-in domains (no DNS round-trip per tick)

**Export/import round-trip & privacy**
- export produces restorable backup-shaped mirror directory accepted by `_importDataFromDir`
- Masked exports carry `masked` flag; restore rejects masked packages (no '***' overwriting real data)
- userCustom/imported entries enter JSON and directory round-trip; `screenshotsExcluded` honest

**Data integrity / loss prevention**
- `_readRecordsRaw` merges .overflow history with mtime/dedup fixes
- apply-cleanup compress merges existing archives before atomic write (no overwrite of the only copy of deleted screenshots)
- recoverable copies locked + path-guarded; `_mergeDataJson` atomic merge

**Performance & cache**
- analytics mapLimit concurrent aggregation, date-sample invalidation
- loadSummaries frozen cache + shallow-copy read path; `_aggCache` LRU
- OCR worker reuse/ready-cache/queue cap; `_validateEndpointRuntime` removes up-to-2s stall per tick

**Prompt-injection defense & privacy masking**
- `sanitizePromptContext` wraps untrusted OCR text in <data>…</data> and neutralizes injection delimiters
- timeline/search summaries masked via PRIV.maskText; PII regexes safe-regex validated with length caps (anti-ReDoS)

**Code dedup / maintainability / verification infra**
- `updateJsonFile` unifies 10 read/write skeletons; sections.js consolidates bullet clustering (~130 lines removed)
- verify-direnc-readers / verify-vendor-checksum / verify-style-sink scripts; SRI regenerated each round
