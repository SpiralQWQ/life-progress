// handlers/encryption.js — 备份加密/恢复 (P1) IPC handlers
// 高风险专项拆分：从 main.js _encryptionHandlers 拆出（工厂 + ctx 注入）
// 函数引用与稳定对象直接注入；saveSettings 可变绑定 → ctx.saveSettings() getter 实时取；
// win 经 ctx.run accessor 惰性取值（恢复/导出/导入密钥弹窗用）。
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { app, dialog, safeStorage } = require('electron');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const DATA = require('../services').dataAccess; // P3 下沉：sha256Stream 等数据访问


module.exports = function createHandlers(ctx) {
  const { settings, _invalidateSettingsCache, _requireNativeConfirm, _extractZip, _loadBackupEncryptionKey, _aesCbcDecrypt, _makeContainmentCheck, _importDataFromDir, _isSanctionedSourcePath, run } = ctx;
  return {

  async 'set-backup-encrypt'(data) {
    const encrypt = data?.encrypt === true;
    // R10：捕获调用前的 payload/encrypt 状态，供 saveSettings 失败回滚时恢复（而非误删复用中的 key）
    const _prevPayload = settings._backupEncPayload;
    const _prevEncrypt = settings.backupEncrypt;
    // [SECURITY] Refuse to enable encryption when safeStorage is unavailable: do NOT persist
    // backupEncrypt=true (saveSettings is skipped via the early return) — otherwise every later
    // 'encrypted' backup would silently fall back to plaintext (local path keeps the plaintext dir,
    // cloud path aborts) and the UI would advertise encryption that cannot actually be applied.
    if (encrypt && !safeStorage.isEncryptionAvailable()) {
      return { ok: false, reason: 'safeStorage_unavailable' };
    }
    settings.backupEncrypt = encrypt;
    if (encrypt) {
      // Using settings-based storage instead of file-based backup-encryption-key.bin
      try {
        // 复用既有密钥（R9）：关闭再开启 / importSettings 导入 backupEncrypt:true 时不得轮换密钥——
        // 否则本机所有历史 .enc.zip 备份（旧 key 密文）全部无法解密。仅当 payload 缺失或解密/解析
        // 失败（首次启用 / 密钥损坏）才 crypto.randomBytes(32) 新生成。保留 payload 的 {key, iv}
        // 结构以兼容 legacy AES-256-CBC 备份（原实现丢弃 iv 也破坏了 CBC 回退）。
        let _reusedKey = null;
        if (settings._backupEncPayload) {
          try {
            const _dec = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
            const _parsed = JSON.parse(_dec);
            if (_parsed && typeof _parsed.key === 'string' && _parsed.key) _reusedKey = _parsed;
          } catch (e) { /* 既有 payload 无法解密/解析 → 需要新生成 */ }
        }
        if (_reusedKey) {
          // 保留既有密钥与 iv（iv 兼容 legacy CBC 备份），仅确保字段存在
          if (typeof _reusedKey.iv === 'undefined') _reusedKey.iv = '';
          const payload2 = JSON.stringify(_reusedKey);
          settings._backupEncPayload = safeStorage.encryptString(payload2).toString('base64');
          console.log('[encrypt] AES key reused (no rotation)');
        } else {
          // Generate key material and store in settings (safeStorage-wrapped) — no separate key file.
          // [SECURITY] Only the 256-bit key is persisted; the GCM IV is generated fresh per backup
          // and stored in that backup's SSAE v2 header, so the same IV is never reused across artifacts.
          const aesKey = crypto.randomBytes(32);
          const payload = JSON.stringify({ key: aesKey.toString('hex') });
          settings._backupEncPayload = safeStorage.encryptString(payload).toString('base64');
          console.log('[encrypt] AES-256-GCM key generated and stored in settings via safeStorage');
        }
      } catch (e) {
        console.error('[encrypt] key generation failed:', _safeErrMsg(e));
        // Key material could not be stored — revert the in-memory flag so we never advertise
        // encryption that cannot be applied (saveSettings is skipped via the early return).
        // R11：恢复调用前的 payload 而非无条件 delete——复用分支 encryptString 抛错时（赋值未完成，
        // _backupEncPayload 仍持旧有效 key），delete 会把该有效密钥删掉 → 下次启用轮换新 key →
        // 历史 .enc.zip 备份永久不可解密。与 saveSettings 失败分支（R10 fix2）保持一致。
        settings.backupEncrypt = _prevEncrypt;
        if (typeof _prevPayload !== 'undefined') settings._backupEncPayload = _prevPayload;
        else delete settings._backupEncPayload;
        return { ok: false, reason: 'key_generation_failed' };
      }
      // Clean up legacy key files
      try { fs.unlinkSync(path.join(app.getPath('userData'), 'backup-encryption-key.bin')); }  catch (e) { console.warn("[backup] failed to remove legacy backup-encryption-key.bin", _safeErrMsg(e)); }
      try { fs.unlinkSync(path.join(app.getPath('userData'), 'backup-recovery-key.json')); }  catch (e) { console.warn("[cleanup] failed to remove legacy backup-recovery-key.json", _safeErrMsg(e)); }
    } else {
      // Encryption disabled: 保留密钥 payload（仅清 backupEncrypt 标志）。R10 修复 R9 不完整——
      // 若 disable 时删 payload，关闭再开启永远走不到复用分支 → 每次轮换新 key → 历史 .enc.zip
      // 备份永久不可解。密钥休眠后，下次 enable 经 _reusedKey 分支复用同一把 key。若用户明确
      // 要废弃密钥（放弃所有历史加密备份），由显式清理流程处理，而非静默轮换。
      // （注意：payload 仅占几十字节，保留休眠无实质隐私风险；真正密钥在 safeStorage 包裹内。）
    }
    _invalidateSettingsCache();
    // saveSettings 从不 throw（内部 catch 吞错返回 boolean），必须检查返回值——否则 settings 写失败
    // 时渲染层显示「备份加密已开启」而实际未持久化，重启回退明文备份（PII 泄露），与 dirEnc 同类缺陷。
    const _persisted = await ctx.saveSettings();
    if (!_persisted) {
      console.error('[set-backup-encrypt] backupEncrypt 未持久化（saveSettings=false）');
      // R9/R10：回滚内存态——否则当前会话内下次备份仍按内存态 encrypt=true 生成 .enc.zip，而密钥未
      // 持久化，重启后密钥丢失该备份永久不可解密（比明文更糟）。R10 修正：恢复调用前的 payload/
      // encrypt（而非无条件 delete）——若本次是复用既有 key，delete 会令下次开启轮换新 key 孤儿
      // 历史备份；仅当本次确实新生成且无旧 payload 时才删。使内存态与磁盘一致，后续备份走明文兜底。
      settings.backupEncrypt = _prevEncrypt;
      if (typeof _prevPayload !== 'undefined') settings._backupEncPayload = _prevPayload;
      else delete settings._backupEncPayload;
      _invalidateSettingsCache();
      return { ok: false, reason: 'settings_save_failed', warning: '备份加密未持久化——已回退为明文，请勿重启，否则备份将回退为明文', error: 'saveSettings returned false' };
    }
    return { ok: true };
  },

  async 'restore-encrypted-backup'(data) {
    const { filePath, dirPath } = data || {};
    let restorePath = filePath || dirPath;
    if (!restorePath) return { ok: false, reason: '备份路径缺失' };
    // [security] Defense-in-depth: a renderer-supplied restore path is honored only when it derives
    // from the app's own state (data base dir / userData / backupDir / main-process temp dir). An
    // arbitrary path — which a compromised renderer could point at any local file — falls back to the
    // native main-process picker so the user re-confirms the actual file/dir (mirrors
    // import-date-data-from-zip).
    if (!_isSanctionedSourcePath(restorePath)) {
      const w = run.win;
      if (!w) return { ok: false, reason: 'no_window' };
      const rrResult = await dialog.showOpenDialog(w, {
        properties: ['openFile', 'openDirectory'],
        filters: [{ name: '加密备份', extensions: ['enc', 'zip'] }],
        title: '选择加密备份文件或目录以恢复'
      });
      if (rrResult.canceled || !rrResult.filePaths.length) return { ok: false, reason: 'canceled' };
      restorePath = rrResult.filePaths[0];
    }
    if (!fs.existsSync(restorePath)) return { ok: false, reason: '备份目录不存在: ' + restorePath };
    // [auth] Native main-process confirmation: restore-encrypted-backup decrypts+imports from an
    // arbitrary renderer-supplied path and, via _importDataFromDir, can overwrite current data and
    // apply the source settings.json (dataRoot redirection bypassing the set-data-dir gate).
    // Requires explicit main-process approval; deny-by-default when no window.
    if (!(await _requireNativeConfirm('安全确认',
      '将从备份恢复加密数据并覆盖当前截图、总结与日记',
      '恢复会从指定备份路径导入数据覆盖当前数据目录，且备份中的设置可能切换数据根目录。\n\n此确认由主进程记录，不可绕过。'))) {
      return { ok: false, reason: 'user_cancelled' };
    }

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-restore-'));
    fs.mkdirSync(tmpBase, { recursive: true });
    try { fs.chmodSync(tmpBase, 0o700); } catch (ce) { /* best-effort */ }

    try {
      let sourceDir = restorePath;
      // Locate .enc.zip: 1) restorePath is itself an .enc.zip file (primary UI flows pass the file directly),
      // 2) restorePath + '.enc.zip' sibling, 3) .enc.zip inside restorePath directory
      let encZipPath = null;
      if (/[.]enc[.]zip$/i.test(restorePath)) {
        encZipPath = restorePath;
      } else if (fs.existsSync(restorePath + '.enc.zip')) {
        encZipPath = restorePath + '.enc.zip';
      } else {
        try {
          const dirFiles = fs.readdirSync(restorePath);
          const found = dirFiles.filter(f => f.endsWith('.enc.zip'));
          if (found.length > 0) encZipPath = path.join(restorePath, found[0]);
        } catch (e) { console.warn("[restore-encrypted-backup] scan loop:", _safeErrMsg(e)); }
      }

      if (encZipPath) {
        // [fix] A .enc.zip may be a plain (non-encrypted) zip — e.g. a cloud backup created while
        // encryption was disabled. Detect via the 'SSAE' magic header and extract it directly, so
        // restore does not get stuck at the recovery-key dialog for a file that never needed a key.
        let isEncZipSSAE = false;
        let isPlainZipHeader = false;
        try {
          const _mbuf = Buffer.alloc(4);
          const _mfd = fs.openSync(encZipPath, 'r');
          fs.readSync(_mfd, _mbuf, 0, 4, 0);
          fs.closeSync(_mfd);
          isEncZipSSAE = _mbuf.toString('latin1', 0, 4) === 'SSAE';
          // PK magic = a real (unencrypted) zip → plain-extract below. Anything that is
          // neither 'SSAE' nor a PK header is a legacy-encrypted backup (pre-SSAE full
          // ciphertext) and must go through the AES decrypt path, which handles both the
          // SSAE header and the legacy no-header format.
          isPlainZipHeader = (_mbuf[0] === 0x50 && _mbuf[1] === 0x4b);
        } catch (e) { console.warn('[restore-encrypted] magic read failed:', _safeErrMsg(e)); }
        if (!isEncZipSSAE && isPlainZipHeader) {
          try {
            const extractDir = path.join(tmpBase, 'extracted');
            fs.mkdirSync(extractDir, { recursive: true });
            await _extractZip(encZipPath, extractDir);
            sourceDir = extractDir;
          } catch (e) { console.warn('[restore-encrypted] plain-zip direct extract failed:', _safeErrMsg(e)); }
        } if (isEncZipSSAE || !isPlainZipHeader) {
        try {
          const { key: aesKeyHex, iv: aesIvHex } = await _loadBackupEncryptionKey();
          if (aesKeyHex) {
            try {
              // Shared decrypt core: auto-detects SSAE v2 AES-256-GCM (IV+authTag in header) vs legacy AES-256-CBC
              const decrypted = _aesCbcDecrypt(fs.readFileSync(encZipPath), aesKeyHex, aesIvHex);

              const decZipPath = path.join(tmpBase, 'restore.zip');
              try {
                fs.writeFileSync(decZipPath, decrypted);
              } catch (we) {
                // Best-effort unlink: never leave a partially-written plaintext restore.zip on disk
                // if the finally-cleanup is skipped (crash / multi-user OS).
                try { if (fs.existsSync(decZipPath)) fs.unlinkSync(decZipPath); } catch (ue) { /* best-effort */ }
                throw we;
              }

              const extractDir = path.join(tmpBase, 'extracted');
              fs.mkdirSync(extractDir, { recursive: true });
              await _extractZip(decZipPath, extractDir);
              sourceDir = extractDir;
            } catch (e) {
              console.warn('[restore-encrypted] AES decrypt with recovered key failed, fallback to direct import:', _safeErrMsg(e));
              // Fallback: the .enc.zip may actually be a plain (non-encrypted) zip (e.g. cloud backup
              // created with encryption disabled). Extract it directly instead of leaving sourceDir as a
              // file path, which _importDataFromDir cannot read.
              try {
                if (/[.]enc[.]zip$/i.test(restorePath)) {
                  const extractDir = path.join(tmpBase, 'extracted');
                  fs.mkdirSync(extractDir, { recursive: true });
                  await _extractZip(restorePath, extractDir);
                  sourceDir = extractDir;
                }
              } catch (e2) { console.warn('[restore-encrypted] plain zip fallback failed:', _safeErrMsg(e2)); }
              // Else: sourceDir stays as restorePath (raw files or regular zip)
            }
          }
        } catch (e) {
          return { ok: false, reason: _safeErrMsg(e) };
        }
        } /* end isEncZipSSAE decrypt path */
      } else {
        // No .enc.zip found — try a regular .zip in the backup session
        // [fix] A directly-selected plain ZIP (standalone-ZIP backup mode) is a file, not a
        // directory — extract it before import so sourceDir is never left pointing at a file,
        // which would make _importDataFromDir fail with '备份目录读取失败'.
        if (/[.]zip$/i.test(restorePath) && fs.statSync(restorePath).isFile()) {
          const extractDir = path.join(tmpBase, 'extracted');
          fs.mkdirSync(extractDir, { recursive: true });
          await _extractZip(restorePath, extractDir);
          sourceDir = extractDir;
        } else {
          try {
            const dirFiles = fs.readdirSync(restorePath);
            const zipFiles = dirFiles.filter(f => f.endsWith('.zip') && !f.endsWith('.enc.zip'));
            if (zipFiles.length > 0) {
              const zipPath = path.join(restorePath, zipFiles[0]);
              const extractDir = path.join(tmpBase, 'extracted');
              fs.mkdirSync(extractDir, { recursive: true });
              await _extractZip(zipPath, extractDir);
              sourceDir = extractDir;
            }
          } catch (e) { console.warn("[restore-encrypted-backup] scan loop:", _safeErrMsg(e)); }
        }
      }

            // ── Import data via shared helper ──
      // Fix #3: Verify manifest.json SHA-256 checksums before import
      try {
        const manifestPath = path.join(sourceDir, 'manifest.json');
        if (fs.existsSync(manifestPath)) {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
          if (manifest.files && Array.isArray(manifest.files)) {
            const sampleSize = Math.min(10, manifest.files.length);
            const indices = [];
            for (let i = 0; i < sampleSize; i++) {
              let idx;
              do { idx = Math.floor(Math.random() * manifest.files.length); } while (indices.includes(idx));
              indices.push(idx);
            }
            let mismatchCount = 0;
            const manifestContained = _makeContainmentCheck(sourceDir);
            for (const idx of indices) {
              const mf = manifest.files[idx];
              let targetPath;
              try { targetPath = manifestContained(path.join(sourceDir, mf.path)); } catch { continue; }
              if (!fs.existsSync(targetPath)) { mismatchCount++; continue; }
              const actualHash = await DATA.sha256Stream(targetPath);
              if (actualHash !== mf.sha256) mismatchCount++;
            }
            if (mismatchCount > 0) {
              return { ok: false, reason: 'Manifest integrity verification failed: ' + mismatchCount + '/' + sampleSize + ' checksum mismatches. Data may be corrupted or tampered.' };
            }
          }
        }
      } catch (e) { console.warn('[restore-encrypted] manifest verification error:', _safeErrMsg(e)); }

      // Fix #2: Return full import result instead of destructuring only succeeded/failed
      const importResult = await _importDataFromDir(sourceDir, {
        dateStart: data?.dateStart || null,
        dateEnd: data?.dateEnd || null,
        filterScreenshots: data?.filterScreenshots !== false,
        filterSummaries: data?.filterSummaries !== false,
        filterDiaries: data?.filterDiaries !== false,
        strategy: data?.strategy || 'skip'
      });
      if (importResult._validationError) return { ok: false, reason: importResult._validationError };
      // [fix] Clean up the internal pre-restore snapshot on success (keep on failure for recovery),
      // matching import-date-data-from-dir — otherwise every restore leaks an
      // ssa-pre-restore-snapshot-* dir in os.tmpdir() that also pollutes list-import-snapshots.
      if (importResult.snapshotPath) {
        fsp.rm(importResult.snapshotPath, { recursive: true, force: true }).catch(e => { console.warn('[cleanup] rm failed:', _safeErrMsg(e)); });
      }
      return { ok: true, summary: importResult };
    } catch (e) {
      return { ok: false, reason: '加密备份恢复失败: ' + _safeErrMsg(e) };
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); }  catch (e) { console.warn("[restore] failed to remove temp dir", _safeErrMsg(e)); }
    }
  },
  async 'export-encryption-recovery-key'(data) {
    if (!settings._backupEncPayload || !safeStorage.isEncryptionAvailable()) {
      return { ok: false, reason: 'No encryption key available to export' };
    }
    // Decrypt the safeStorage-wrapped payload
    let keyPayload;
    try {
      keyPayload = safeStorage.decryptString(Buffer.from(settings._backupEncPayload, 'base64'));
    } catch (e) {
      return { ok: false, reason: 'Failed to decrypt stored key: ' + _safeErrMsg(e) };
    }
    // Let user choose save path
    if (!run.win || run.win.isDestroyed()) return { ok: false, reason: 'no_window' };
    const saveResult = await dialog.showSaveDialog(run.win, {
      defaultPath: 'backup-encryption-recovery-key.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (saveResult.canceled || !saveResult.filePath) return { ok: false, reason: 'canceled' };
    try {
      await fsp.writeFile(saveResult.filePath, JSON.stringify({ type: 'encryption-recovery-key', keyPayload: Buffer.from(keyPayload, 'utf-8').toString('base64') }, null, 2));
      return { ok: true, path: saveResult.filePath };
    } catch (e) {
      return { ok: false, reason: 'Write failed: ' + _safeErrMsg(e) };
    }
  },
  async 'import-encryption-recovery-key'(data) {
    let filePath = data?.filePath;
    if (!filePath) {
      if (!run.win || run.win.isDestroyed()) return { ok: false, reason: 'no_window' };
      const openResult = await dialog.showOpenDialog(run.win, {
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (openResult.canceled || !openResult.filePaths.length) return { ok: false, reason: 'canceled' };
      filePath = openResult.filePaths[0];
    }
    try {
      const raw = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
      if (raw.type !== 'encryption-recovery-key' || !raw.keyPayload) {
        return { ok: false, reason: 'Invalid recovery key file format' };
      }
      // Validate that the payload can be re-encrypted via safeStorage
      if (!safeStorage.isEncryptionAvailable()) {
        return { ok: false, reason: 'safeStorage not available on this device' };
      }
      // Re-wrapping: decrypt the imported payload (it was exported as decrypted safeStorage payload),
      // then re-encrypt with this device's safeStorage.
      let keyMaterial;
      try {
        keyMaterial = safeStorage.decryptString(Buffer.from(raw.keyPayload, 'base64'));
      } catch (e) {
        console.warn('[import-recovery-key] fallback to plaintext:', _safeErrMsg(e));
        // The payload was exported from another device; it contains the raw key material in plaintext
        keyMaterial = Buffer.from(raw.keyPayload, 'base64').toString('utf-8');
      }
      settings._backupEncPayload = safeStorage.encryptString(keyMaterial).toString('base64');
      await ctx.saveSettings();
      return { ok: true, message: 'Encryption recovery key imported successfully' };
    } catch (e) {
      return { ok: false, reason: 'Import failed: ' + _safeErrMsg(e) };
    }
  },

  };
};
