// renderer/features/diary.js — 日记详情域：gotoDiaryDetail + 日志手动编辑(_dayLog*)。对应主进程 log/manual。
// P4 目录整改：源自 features.js 拆分，逻辑零改动（仅搬家）。全局函数，需在 renderer.html 中按依赖顺序加载。

async function _dayLogRenderExtras(box,dk,dl){
  try{
    var rG=null,rM=null;
    try{ rG = await window.api.cmd('screen-off',{dayKey:dk}); }catch(e){ console.warn('[screen-off]',e); }
    try{ rM = await window.api.cmd('manual-list',{dayKey:dk}); }catch(e){ console.warn('[manual-list]',e); }
    var gaps=_unwrapIpc(rG,['gaps','result']);
    var notes=_unwrapIpc(rM,['notes','result']);
    if(!Array.isArray(gaps)) gaps=[];
    if(!Array.isArray(notes)) notes=[];
    // 异步返回期间可能已切换到其它日期 → 陈旧结果直接丢弃
    var _dateEl=box.querySelector('.daylog-date');
    if(!_dateEl || String(_dateEl.textContent).indexOf(dk)===-1) return;
    // 1) 屏幕之外间隔条：sections + gaps 按开始时间排序后交错渲染
    var sechost=box.querySelector('.daylog-sechost');
    if(sechost){
      var nodes=Array.prototype.slice.call(sechost.children);
      var items=[];
      nodes.forEach(function(se){ items.push({start:(se.getAttribute('data-start')||''),el:se}); });
      gaps.forEach(function(g){ items.push({start:((g&&g.start)||''),el:_dayLogGapBar(g)}); });
      items.sort(function(a,b){
        var am=_dayLogTimeToMin(a.start),bm=_dayLogTimeToMin(b.start);
        if(isNaN(am)&&isNaN(bm)) return 0;
        if(isNaN(am)) return 1;
        if(isNaN(bm)) return -1;
        return am-bm;
      });
      while(sechost.firstChild) sechost.removeChild(sechost.firstChild);
      items.forEach(function(it){ sechost.appendChild(it.el); });
    }
    // 2) 📝 手动补记区块（渲染在 sections 之后）
    var wrap=box.querySelector('.daylog-wrap');
    if(wrap){
      var mn=document.createElement('div');mn.className='daylog-manual';
      mn.appendChild(_el('div',{className:'daylog-manual-title',children:['📝 手动补记']}));
      if(!notes.length){
        mn.appendChild(_el('div',{className:'daylog-manual-empty',children:['暂无手动补记，点击顶部「✍️ 记一笔」添加']}));
      }else{
        notes.forEach(function(n){
          var row=document.createElement('div');row.className='daylog-manual-item';
          var mhd=_el('div',{className:'daylog-manual-hd',children:[
            _el('span',{className:'daylog-btime',children:[((n&&n.start)||'')+' – '+((n&&n.end)||'')]}),
            _el('span',{className:'daylog-manual-title-txt',children:[(n&&n.title)||'']})
          ]});
          var del=_el('button',{className:'btn csp-btn-sm11 csp-btn-danger',children:['✕ 删除']});
          del.title='删除这条手动补记';
          del.addEventListener('click',function(){ _dayLogManualDelete(dk,n); });
          mhd.appendChild(del);
          row.appendChild(mhd);
          if(n&&n.content) row.appendChild(_el('div',{className:'daylog-bdesc',children:[n.content]}));
          mn.appendChild(row);
        });
      }
      wrap.appendChild(mn);
    }
    // 3) 📥 导入条目区块（外部日志/截图导入的迁入数据，见 importer 区块）
    try{ await _renderImportedEntries(box, dk); }catch(e){ console.warn('[imported-list]',e); }
  }catch(e){ console.warn('[dayLogExtras]',e); }
}
// 「⏸ 屏幕之外 HH:mm–HH:mm（N分钟）」纯标注间隔条

function _dayLogGapBar(g){
  var start=(g&&g.start)||'',end=(g&&g.end)||'';
  var bar=document.createElement('div');bar.className='daylog-gap';
  bar.appendChild(_el('span',{className:'daylog-gap-icon',children:['⏸']}));
  bar.appendChild(_el('span',{className:'daylog-gap-time',children:[start+' – '+end]}));
  bar.appendChild(_el('span',{className:'daylog-gap-min',children:['（'+_dayLogFmtMin(_dayLogSpanMin(start,end))+'）']}));
  return bar;
}
// 「✍️ 记一笔」弹窗表单：开始/结束/标题/内容 → manual-add

function _dayLogManualForm(dk){
  var ov=document.createElement('div');ov.className='daylog-note-overlay';
  ov.appendChild(_el('div',{className:'daylog-note-modal',children:[
    _el('div',{className:'daylog-note-hd',children:['✍️ 记一笔 · ',dk]}),
    _el('label',{className:'csp-lbl11',children:['🕐 开始 (HH:mm)']}),
    _el('input',{type:'time',className:'daylog-note-input'}),
    _el('label',{className:'csp-lbl11 csp-mt6',children:['🕑 结束 (HH:mm)']}),
    _el('input',{type:'time',className:'daylog-note-input'}),
    _el('label',{className:'csp-lbl11 csp-mt6',children:['🏷 标题']}),
    _el('input',{type:'text',className:'daylog-note-input',placeholder:'如：午休、开会、通勤...'}),
    _el('label',{className:'csp-lbl11 csp-mt6',children:['📝 内容']}),
    _el('textarea',{className:'daylog-note-ta',placeholder:'记一笔当天活动...'}),
    _el('div',{className:'daylog-note-btns',children:[
      _el('button',{className:'btn csp-btn-sm12',children:['取消']}),
      _el('button',{className:'btn primary csp-btn-sm12',children:['💾 保存']})
    ]})
  ]}));
  document.body.appendChild(ov);
  var ins=ov.querySelectorAll('.daylog-note-input');
  var ta=ov.querySelector('.daylog-note-ta');
  ins[0].focus();
  function close(){ if(ov.parentNode) ov.parentNode.removeChild(ov); }
  ov.addEventListener('click',function(e){ if(e.target===ov) close(); });
  var btns=ov.querySelectorAll('.daylog-note-btns .btn');
  btns[0].addEventListener('click',close);
  btns[1].addEventListener('click',async function(){
    btns[1].disabled=true;
    var start=(ins[0].value||'').trim(),end=(ins[1].value||'').trim();
    var title=(ins[2].value||'').trim(),content=(ta.value||'').trim();
    if(!start||!end){ showToast('⚠️ 请填写开始和结束时间'); btns[1].disabled=false; return; }
    else if(end<=start){ showToast('⚠️ 结束时间需晚于开始时间'); btns[1].disabled=false; return; }
    if(!title) title='未命名活动';
    try{
      const r=await window.api.cmd('manual-add',{dayKey:dk,start:start,end:end,title:title,content:content});
      if(r&&r.ok===false){ showToast('❌ 保存失败: '+(r.reason||'未知原因')); btns[1].disabled=false; return; }
      showToast('✅ 已记一笔'); close();
      if(calSelected===dk) switchDayLogMode('detail'); // 保存后切到详情视图，使用户立即看到「📝 手动补记」区块
    }catch(e){ console.warn('[manual-add]',e); showToast('❌ 保存失败'); btns[1].disabled=false; }
  });
}
// 删除一条手动补记 → manual-delete → 刷新详情

async function _dayLogManualDelete(dk,note){
  var id=(note&&note.id!==undefined&&note.id!==null)?note.id:(((note&&note.start)||'')+'|'+((note&&note.title)||''));
  try{
    const r=await window.api.cmd('manual-delete',{dayKey:dk,id:id});
    if(r&&r.ok===false){ showToast('❌ 删除失败: '+(r.reason||'未知原因')); return; }
    showToast('✅ 已删除');
    if(calSelected===dk) loadDayLogDetail(dk);
  }catch(e){ console.warn('[manual-delete]',e); showToast('❌ 删除失败'); }
}

// ═══════════════════════ 自定义页 · 🎯 目标追踪 ═══════════════════════
// IPC 契约：goals-list→{goals}、goals-set→{ok}、goals-delete→{ok}、
// goals-progress→{progress}（数组或对象，键匹配 goal.key/name）。

