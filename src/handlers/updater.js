// handlers/updater.js — 自动更新 (P2) IPC handlers
// 轮2重构：从 main.js _updaterHandlers 拆出（ctx 注入 quittingState 写状态代理）
// 逻辑在 services/updater.js（getStatus/checkForUpdates/downloadUpdate/applyUpdate/openManualDownload）
const UPDATER = require('../services').updater;

module.exports = function createUpdaterHandlers(ctx) {
  const { quittingState } = ctx;
  return {
    'get-update-info'() { return UPDATER.getStatus(); },
    'check-for-update'() { return UPDATER.checkForUpdates(); },
    'download-update'() { return UPDATER.downloadUpdate(); },
    'apply-update'() {
      // quitAndInstall 会触发 app.quit → 窗口关闭确认对话框；先置位 isQuitting 跳过确认。
      // 但必须在失败时回滚：若并未真正进入安装（如未处于 downloaded 态 / 模块不可用），
      // 保持 isQuitting 会让后续关窗永久跳过「后台运行/彻底关闭」确认并销毁托盘（孤儿进程）。
      quittingState.isQuitting = true;
      const r = UPDATER.applyUpdate();
      if (!(r && r.ok === true)) quittingState.isQuitting = false;
      return r;
    },
    'open-manual-update'() { return UPDATER.openManualDownload(); }
  };
};
