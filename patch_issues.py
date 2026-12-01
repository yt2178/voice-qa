import io
p = 'public/index.html'
s = io.open(p, encoding='utf-8').read()

start = s.index('async function renderIssues(){')
end = s.index('async function renderFixes(){')
new = """async function renderIssues(){
  const d = await API('/api/issues');
  const auto = d.auto||[], manual = d.manual||[];
  const sevPill = s => s==='high'?'pill-red':(s==='mid'?'pill-gold':'pill-muted');
  document.getElementById('app').innerHTML = shell('issues', `
    <div class="cardx" style="padding:16px;margin-bottom:14px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px">
      <div><h2 class="font-heading" style="font-size:20px;margin:0">תקלות וקבוצות כשל</h2>
      <p class="muted" style="margin:4px 0 0;font-size:13px">זיהוי אוטומטי של דפוסים חוזרים מתוך השיחות, גם בלי דירוג משתמש.</p></div>
      <span class="pill pill-muted">${auto.length} קבוצות אוטומטיות · ${manual.length} ידניות</span>
    </div>
    ${auto.length?auto.map(a=>`<div class="cardx" style="padding:14px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
        <strong>${esc(a.title)}</strong>
        <div style="display:flex;gap:6px">
          <span class="pill ${sevPill(a.severity)}">חומרה ${a.severity==='high'?'גבוהה':(a.severity==='mid'?'בינונית':'נמוכה')}</span>
          <span class="pill pill-muted">${a.count} שיחות</span>
        </div>
      </div>
      <p class="muted" style="font-size:13px;margin:8px 0 0">אחרונה: ${dt(a.last_at)}</p>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
        ${(a.calls||[]).map(id=>`<a class="pill pill-muted" href="#/calls/${encodeURIComponent(id)}" style="text-decoration:none">${id.slice(0,6)}</a>`).join('')}
      </div>
    </div>`).join(''):`<div class="cardx" style="padding:30px;text-align:center"><h3 class="font-heading" style="margin:0 0 6px">אין קבוצות כשל</h3><p class="muted" style="margin:0">הזיהוי האוטומטי ירוץ אחרי הסנכרון הבא.</p></div>`}
    ${manual.length?`<h3 class="font-heading" style="margin:18px 0 10px;font-size:17px">תקלות ידניות</h3>`+manual.map(i=>`<div class="cardx" style="padding:14px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <strong>${esc(i.title)}</strong>
        <div style="display:flex;gap:6px"><span class="pill pill-muted">${L.issueStatus[i.status]||i.status}</span>
        <span class="pill ${i.severity>=4?'pill-red':'pill-gold'}">חומרה ${i.severity||'—'}</span></div>
      </div>
      <p class="muted" style="font-size:13px;margin:6px 0 0">${esc(i.description||'')}</p>
    </div>`).join(''):''}
  `);
}

"""
s = s[:start] + new + s[end:]
io.open(p, 'w', encoding='utf-8').write(s)
print("issues patched", len(s))
