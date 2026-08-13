// handlers/qa.js — Agentic 问答 (Q&A) IPC handlers
// 轮2重构：从 main.js _qaHandlers 拆出（0 共享状态依赖，纯模块引用）
// 逻辑全在 services/qa.js（agenticQA 3轮关键词搜索）
const E = require('../engine');

module.exports = {
  async 'qa-ask'(data) { return await E.agenticQA(data?.question || '', data?.startDate, data?.endDate); },
};
