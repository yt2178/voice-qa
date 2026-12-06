import io
p='public/index.html'; s=io.open(p,encoding='utf-8').read()

fn = r'''
async function renderMonitor(){
  const el = document.getElementById('app');
  const now = new Date().toLocaleTimeString('he-IL');
  el.innerHTML = shell('monitor', `<div class="cardx" style="padding:16px"><p class="muted" style="margin:0">טוען נתוני ניטור… (${now})</p></div>`);
  let h, ev;
  try{
    h = await API('/api/health');
  }catch(e){
    el.innerHTML = shell('monitor', `<div class="cardx" style="padding:16px;border-color:#c33">
      <strong style="font-size:15px">לא ניתן לטעון את מצב המערכת</strong>
      <p class="muted" style="margin:6px 0 12px;font-size:13px">${esc(String((e&&e.message)||e))}</p>
      <button class="btn" onclick="renderMonitor()">נסה שוב</button></div>`);
    return;
  }
  try{ ev = await API('/api/events'); }catch(_){ ev = null; }
  const C = h.checks || {};
  const st = (v)=> v==='ok'?'pill-green': v==='warn'?'pill-gold': v==='fail'?'pill-red':'pill-muted';
  const lbl = { ok:'תקין', warn:'אזהרה', fail:'תקלה', unknown:'לא נבדק' };
  const card = (title, status, rows)=> `<div class="cardx" style="padding:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
        <strong style="font-size:14px">${title}</strong>
        <span class="pill ${st(status)}">${lbl[status]||status||'לא נבדק'}</span></div>
      ${rows.map(([k,v])=>`<div style="display:flex;justify-content:space-between;gap:10px;font-size:13px;padding:3px 0">
        <span class="muted">${k}</span><span>${v}</span></div>`).join('')}</div>`;
  const ago = (s)=> s==null?'—': (s<90? s+' שנ׳' : Math.round(s/60)+' דק׳');
  const col = C.collection||{}, sy = C.sync||{}, ca = C.capture||{}, kv = C.kv||{}, stg = C.storage||{}, wk = C.worker||{};
  const events = (ev && ev.events) || [];
  const hang = events.filter(e=>String(e.type||'').startsWith('hangup'));
  const rowsHtml = events.slice(0,25).map(e=>`<tr>
      <td style="white-space:nowrap">${dt(e.at)}</td>
      <td><span class="pill ${e.level==='error'?'pill-red':e.level==='warn'?'pill-gold':'pill-muted'}">${esc(e.type||'')}</span></td>
      <td style="font-family:monospace;font-size:12px" title="${esc(e.call_id||'')}">${esc((e.call_id||'').slice(0,16))}</td></tr>`).join('');
  el.innerHTML = shell('monitor', `
    <div class="cardx" style="padding:14px;margin-bottom:14px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
      <div><strong style="font-size:15px">מצב המערכת</strong>
        <p class="muted" style="margin:4px 0 0;font-size:13px">עודכן ${now} · סטטוס כולל: <b>${lbl[h.status]||h.status}</b></p></div>
      <button class="btn" onclick="renderMonitor()">רענון</button>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px">
      ${card('Worker', wk.status||'unknown', [['גרסה', wk.version||'—'],['תקינות', h.ok?'עונה':'לא עונה']])}
      ${card('אחסון KV', kv.status||'unknown', [['זמן תגובה', (kv.ms!=null?kv.ms+' ms':'—')]])}
      ${card('סנכרון', sy.status||'unknown', [['פעימה אחרונה', sy.last_at?dt(sy.last_at):'—'],['גיל', ago(sy.age_sec)],['סטטוס ריצה', sy.run_status||sy.status||'—'],['שגיאות', sy.errors?esc(String(sy.errors).slice(0,60)):'אין']])}
      ${card('תקופת איסוף', col.status||'unknown', [['התחלה', col.start?dt(col.start):'—'],['שיחות', col.current_calls!=null?col.current_calls:'—'],['תורות', col.current_turns!=null?col.current_turns:'—'],['ארכיון', col.archive_calls!=null?col.archive_calls:'—']])}
      ${card('לכידת אודיו', ca.status||'unknown', [['לכידה אחרונה', ca.last_at?dt(ca.last_at):'אין עדיין'],['גיל', ago(ca.age_sec)]])}
      ${card('אחסון נתונים', stg.status||'unknown', [['שיחות', stg.calls!=null?stg.calls:'—'],['תורות', stg.turns!=null?stg.turns:'—'],['קבצי אודיו', stg.audio_saved!=null?stg.audio_saved:'—'],['תמלולים', stg.transcriptions!=null?stg.transcriptions:'—']])}
    </div>
    <div class="cardx" style="padding:14px;margin-top:14px">
      <strong style="font-size:14px">הודעות ניתוק מימות</strong>
      <p class="muted" style="margin:4px 0 10px;font-size:13px">${hang.length?('נמצאו '+hang.length+' אירועי ניתוק בלוג'):'לא נרשמו אירועי ניתוק'}</p>
      <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:13px">
        ${['hangup_received','hangup_completed','hangup_duplicate','hangup_process_failed','hangup_abandoned'].map(t=>{
          const n = events.filter(e=>e.type===t).length;
          return `<span class="pill ${n?'pill-green':'pill-muted'}">${t}: ${n}</span>`;
        }).join('')}
      </div>
    </div>
    <div class="cardx" style="padding:14px;margin-top:14px">
      <strong style="font-size:14px">אירועים אחרונים</strong>
      ${ev? `<table class="tbl" style="width:100%;margin-top:10px;border-collapse:collapse">
        <thead><tr><th style="text-align:right;font-size:12px;padding:6px">זמן</th><th style="text-align:right;font-size:12px">סוג</th><th style="text-align:right;font-size:12px">שיחה</th></tr></thead>
        <tbody>${rowsHtml||'<tr><td colspan="3" class="muted" style="padding:10px">אין אירועים</td></tr>'}</tbody></table>`
        : '<p class="muted" style="margin:8px 0 0;font-size:13px">לוג האירועים אינו זמין כרגע.</p>'}
    </div>`);
}
'''

anchor = "function renderLogin(){"
assert anchor in s
s = s.replace(anchor, fn + "\n" + anchor, 1)
io.open(p,'w',encoding='utf-8').write(s)
print("renderMonitor added:", s.count("function renderMonitor"))
