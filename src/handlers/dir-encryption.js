// handlers/dir-encryption.js — 目录级可选加密 (P3) IPC handlers
// 轮2重构：从 main.js _dirEncryptionHandlers 拆出（ctx 注入 saveSettings/_invalidateSettingsCache/_syncDirEncSettings）
// 逻辑全在 services/dir-encrypt.js（enable/disable/unlock/lock/getStatus/getCoverage），本 handler 仅持久化同步
const DIRENC = require('../services').dirEncrypt;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = function createDirEncryptionHandlers(ctx) {
  const { saveSettings, _invalidateSettingsCache, _syncDirEncSettings } = ctx;
  return {
    async 'encrypt-enable'(data) {
      try {
        const password = data && typeof data.password === 'string' ? data.password : '';
        const r = await DIRENC.enable(password);
        if (r && r.ok === true) {
          _syncDirEncSettings(); _invalidateSettingsCache();
          // saveSettings 失败必须单独上报：DIRENC.enable 已加密全部文件（内存态+落盘均加密），
          // 若 settings.json 未持久化 dirEncEnabled，重启后视为未启用而文件带魔数 → 日记数据看似丢失。
          // saveSettings 从不 throw（内部 catch 吞错返回 boolean），必须检查返回值——
          // 否则持久化失败时 handler 仍返回 {ok:true}，渲染层显示「已启用」但 dirEncEnabled 未落盘，
          // 重启后文件带魔数而 dirEncEnabled=false → 数据看似丢失。
          const _persisted = await saveSettings();
          if (!_persisted) {
            console.error('[encrypt-enable] 文件已加密但 settings 持久化失败（saveSettings=false）');
            return { ok: false, reason: 'settings_save_failed', warning: '文件已加密，但设置持久化失败——请勿重启，否则数据将无法读取', error: 'saveSettings returned false' };
          }
        }
        return r;
      } catch (e) { console.error('[encrypt-enable]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'encrypt-disable'(data) {
      try {
        const password = data && typeof data.password === 'string' ? data.password : '';
        const r = await DIRENC.disable(password);
        if (r && r.ok === true) {
          _syncDirEncSettings(); _invalidateSettingsCache();
          // disable 同理：文件已解密为明文，若 settings 未持久化 dirEncEnabled=false，重启后仍视为
          // 启用态，解密文件（无魔数）被 _decryptBuf 原样返回仍可读——此处非数据丢失风险，但仍如实上报。
          // saveSettings 从不 throw，必须检查返回值。
          const _persisted2 = await saveSettings();
          if (!_persisted2) {
            console.error('[encrypt-disable] 已解密但 settings 持久化失败（saveSettings=false）');
            return { ok: false, reason: 'settings_save_failed', warning: '文件已解密，但设置持久化失败——请重试关闭加密或手动保存设置', error: 'saveSettings returned false' };
          }
        }
        return r;
      } catch (e) { console.error('[encrypt-disable]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'encrypt-unlock'(data) {
      try {
        const password = data && typeof data.password === 'string' ? data.password : '';
        const r = await DIRENC.unlock(password);
        // 存量部署迁移完成（r.migrated === true）时立即持久化更新后的 salt+hash，避免重启回退旧参数。
        // saveSettings 从不 throw（内部 catch 吞错返回 boolean）：检查返回值，持久化失败时 warn——
        // 否则重启回退旧参数 → 每次解锁都重复全量重加密迁移（两轮全目录 I/O）。
        if (r && r.ok === true && r.migrated === true) {
          _syncDirEncSettings(); _invalidateSettingsCache();
          const _persisted3 = await saveSettings();
          if (!_persisted3) console.warn('[encrypt-unlock] 迁移后的 salt/hash 未持久化，重启将重复迁移（saveSettings=false）');
        }
        return r;
      } catch (e) { console.error('[encrypt-unlock]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'encrypt-lock'() {
      try { return DIRENC.lock(); }
      catch (e) { console.error('[encrypt-lock]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'encrypt-status'() {
      try {
        const st = DIRENC.getStatus();
        // coverage 由 dirEncrypt.getCoverage() 单点披露（受保护/未受保护目录），renderer 据此渲染
        // 如实警示，避免「数据保护」文案与真实覆盖范围漂移。
        return { ok: true, enabled: !!st.enabled, unlocked: !!st.unlocked, hasPassword: !!(st.salt && st.hash), coverage: DIRENC.getCoverage() };
      } catch (e) { console.error('[encrypt-status]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    }
  };
};
