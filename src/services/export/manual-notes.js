// services/export/manual-notes.js — 手动补记渲染（C组）
// 轮3重构：从 services/export.js 拆出（依赖 core.maskSensitive / core._htmlEscape）
const { maskSensitive, _htmlEscape } = require('./core');

function _noteField(note, names) {
  if (note && typeof note === 'object') {
    for (let i = 0; i < names.length; i++) {
      const v = note[names[i]];
      if (typeof v === 'string' && v) return v;
    }
  }
  return '';
}

function _noteTitle(note) {
  const t = maskSensitive(_noteField(note, ['title', 'subject', 'project', 'activity', 'name']));
  return t || '（未命名补记）';
}

function _noteStart(note) { return _noteField(note, ['start', 'begin', 'startTime', 'from']); }

function _noteEnd(note) { return _noteField(note, ['end', 'endTime', 'to']); }

function _noteContent(note) { return maskSensitive(_noteField(note, ['content', 'text', 'description', 'body'])); }

function _noteRemark(note) { return maskSensitive(_noteField(note, ['note', 'remark', 'notes', 'userNotes'])); }

function _manualNotesMd(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const lines = [];
  lines.push('## 📝 手动补记');
  lines.push('');
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || typeof n !== 'object') continue;
    lines.push('### **' + (_noteStart(n) || '??:??') + '–' + (_noteEnd(n) || '??:??') + '** ' + _noteTitle(n));
    lines.push('');
    const content = _noteContent(n);
    if (content) lines.push(content.replace(/\r?\n/g, '\n\n'));
    else lines.push('（无内容）');
    lines.push('');
    const remark = _noteRemark(n);
    if (remark) { lines.push('**备注**：'); lines.push(remark.replace(/\r?\n/g, '\n')); lines.push(''); }
  }
  return lines.join('\n');
}

function _manualNotesText(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const out = [];
  out.push('');
  out.push('【手动补记】');
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || typeof n !== 'object') continue;
    out.push('  ' + (_noteStart(n) || '??:??') + '-' + (_noteEnd(n) || '??:??') + ' ' + _noteTitle(n));
    const content = _noteContent(n);
    if (content) out.push('    内容：' + content.replace(/\r?\n/g, '\n    '));
    const remark = _noteRemark(n);
    if (remark) out.push('    备注：' + remark.replace(/\r?\n/g, '\n    '));
  }
  return out.join('\n');
}

function _manualNotesHtml(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const h = [];
  h.push('<section class="manual">');
  h.push('<h2>📝 手动补记</h2>');
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || typeof n !== 'object') continue;
    const content = _htmlEscape(_noteContent(n));
    const remark = _htmlEscape(_noteRemark(n));
    h.push('<div class="section manual-item">');
    h.push('<h3><b>' + _htmlEscape((_noteStart(n) || '??:??') + '–' + (_noteEnd(n) || '??:??')) + '</b> ' + _htmlEscape(_noteTitle(n)) + '</h3>');
    h.push('<p class="desc">' + (content ? content.replace(/\n/g, '<br>') : '（无内容）') + '</p>');
    if (remark) h.push('<p class="note"><b>备注：</b>' + remark.replace(/\n/g, '<br>') + '</p>');
    h.push('</div>');
  }
  h.push('</section>');
  return h.join('\n');
}

module.exports = { _noteField, _noteTitle, _noteStart, _noteEnd, _noteContent, _noteRemark, _manualNotesMd, _manualNotesText, _manualNotesHtml };
