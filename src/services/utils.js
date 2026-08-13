// services/utils.js — 纯函数工具出口（目录契约：业务逻辑不散落 utils）
// 分类契约：纯函数（无 fs/无 config 依赖的通用工具）经本文件对外暴露。
// 当前从 helpers 转发（helpers 保留真实实现，零风险渐进）；未来新增纯函数直接写本文件。
const H = require('./helpers');

// P3 下沉：从 main.js _restoreLabel 迁入（备份目录/文件名 → 显示标签）。纯函数，逻辑零改动。
function restoreLabel(name) {
  const isoMatch = String(name || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
  let label = String(name || '');
  if (isoMatch) {
    label = isoMatch[1] + '-' + isoMatch[2] + '-' + isoMatch[3] + ' ' + isoMatch[4] + ':' + isoMatch[5] + ':' + isoMatch[6];
  }
  return label;
}

module.exports = {
  _sanitizeError: H._sanitizeError,
  rangeDayKeys: H.rangeDayKeys,
  sanitizePromptContext: H.sanitizePromptContext,
  mapLimit: H.mapLimit,
  DEFAULT_BATCH_CONCURRENCY: H.DEFAULT_BATCH_CONCURRENCY,
  restoreLabel,
};
