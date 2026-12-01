import io
p = 'public/index.html'
s = io.open(p, encoding='utf-8').read()

# route
s = s.replace("""  if(h.startsWith('/issues')) return renderIssues();""",
"""  if(h.startsWith('/issues/')) return renderIssue(decodeURIComponent(h.slice(9)));
  if(h.startsWith('/issues')) return renderIssues();""")

# link auto cards to detail
s = s.replace("""<div class="cardx" style="padding:14px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
        <strong>${esc(a.title)}</strong>""",
"""<div class="cardx" style="padding:14px;margin-bottom:10px;cursor:pointer" onclick="location.hash='#/issues/auto_${a.signature}'">
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
        <strong>${esc(a.title)}</strong>""")

detail = """
async function renderIssue(id){
  const d = await API('/api/issues/'+encodeURIComponent(id));
  const it = d.issue, calls = d.calls||[], fixes = d.fixes||[], runs = d.testruns||[];
  const sev = it.severity==='high'?'pill-red':(it.severity==='mid'?'pill-gold':'pill-muted');
  const sevTxt = it.severity==='high'?'גבוהה':(it.severity==='mid'?'בינונית':'נמוכה');
  const fixStatus = f => L.fixStatus[f.status]||f.status;
  document.getElementById('app').innerHTML = shell('issues', `
    <div class="cardx" style="padding:16px;margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
        <div>
          <a href="#/issues" class="muted" style="font-size:13px;text-decoration:none">→ חזרה לתקלות</a>
          <h2 class="font-heading" style="font-size:21px;margin:6px 0 0">${esc(it.title)}</h2>
          <p class="muted" style="margin:4px 0 0;font-size:13px">${d.total_calls||calls.length} שיחות מושפעות${it.signature?' · דפוס: '+esc(it.signature):''}</p>
        </div>
        <span class="pill ${sev}">חומרה ${sevTxt}</span>
      </div>
    </div>

    <div class="cardx" style="padding:16px;margin-bottom:14px">
      <h3 class="font-heading" style="font-size:16px;margin:0 0 10px">סיבת שורש</h3>
      <textarea class="inp" id="rc" rows="3" style="width:100%;resize:vertical" placeholder="מה גרם לתקלה בפועל, על סמך הראיות">${esc(it.root_cause||'')}</textarea>
      <div style="display:flex;gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap">
        <select class="inp" id="conf" style="width:170px">
          <option value="">רמת ביטחון</option>
          ${[1,2,3,4,5].map(n=>`<option value="${n}" ${it.confidence==n?'selected':''}>ביטחון ${n}/5</option>`).join('')}
        </select>
        ${it.manual===false?'':`<select class="inp" id="istat" style="width:180px">
          ${Object.entries(L.issueStatus).map(([k,v])=>`<option value="${k}" ${it.status===k?'selected':''}>${v}</option>`).join('')}
        </select>`}
        <button class="btn btn-primary" onclick="saveRootCause('${it.id}')">שמור</button>
        <span id="rcmsg" class="muted" style="font-size:13px"></span>
      </div>
    </div>

    <div class="cardx" style="padding:16px;margin-bottom:14px">
      <h3 class="font-heading" style="font-size:16px;margin:0 0 10px">ראיות · שיחות מושפעות</h3>
      ${calls.length?`<table><thead><tr><th>תאריך</th><th>תורות</th><th>זמן תגובה</th><th>דירוג</th><th>חסר</th></tr></thead><tbody>
        ${calls.slice(0,20).map(c=>`<tr onclick="location.hash='#/calls/${encodeURIComponent(c.call_id)}'" style="cursor:pointer">
          <td>${dt(c.start_at)}</td><td>${c.turns_count}</td><td>${sec(c.avg_response)}</td><td>${ratePill(c.avg_rating)}</td><td>${c.missing||0}</td></tr>`).join('')}
      </tbody></table>`:'<p class="muted" style="margin:0">אין שיחות מקושרות.</p>'}
    </div>

    <div class="cardx" style="padding:16px;margin-bottom:14px">
      <h3 class="font-heading" style="font-size:16px;margin:0 0 10px">הצעת תיקון</h3>
      <input class="inp" id="fdesc" placeholder="תיאור התיקון" style="width:100%;margin-bottom:8px">
      <textarea class="inp" id="fchange" rows="3" placeholder="השינוי המוצע בפועל (מה משנים ואיפה)" style="width:100%;resize:vertical;margin-bottom:8px"></textarea>
      <input class="inp" id="frisk" placeholder="סיכונים אפשריים" style="width:100%;margin-bottom:8px">
      <button class="btn btn-primary" onclick="addFix('${it.id}')">צור הצעת תיקון</button>
    </div>

    ${fixes.length?fixes.map(f=>`<div class="cardx" style="padding:14px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <strong>${esc(f.description||'תיקון')}</strong>
        <span class="pill ${f.status==='verified'?'pill-green':(f.status==='failed'||f.status==='rolled_back'?'pill-red':'pill-gold')}">${fixStatus(f)}</span>
      </div>
      <p class="muted" style="font-size:13px;margin:8px 0 0">${esc(f.proposed_change||'')}</p>
      ${f.risk?`<p class="muted" style="font-size:12px;margin:6px 0 0">סיכון: ${esc(f.risk)}</p>`:''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">
        ${['approved','applied','verified','failed','rolled_back'].map(st=>`<button class="btn" onclick="setFixStatus('${f.id}','${st}')">${L.fixStatus[st]}</button>`).join('')}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;align-items:center">
        <input class="inp" id="tr_${f.id}" placeholder="מה נבדק (תרחישים)" style="flex:1;min-width:180px">
        <input class="inp" id="tp_${f.id}" type="number" placeholder="עברו" style="width:90px">
        <input class="inp" id="tf_${f.id}" type="number" placeholder="נכשלו" style="width:90px">
        <button class="btn" onclick="addTestRun('${f.id}')">רשום בדיקה</button>
      </div>
      <div class="muted" style="font-size:12px;margin-top:8px">${(f.history||[]).map(h=>`${dt(h.at)} · ${L.fixStatus[h.status]||h.status}`).join(' → ')}</div>
    </div>`).join(''):''}

    ${runs.length?`<div class="cardx" style="padding:14px">
      <h3 class="font-heading" style="font-size:15px;margin:0 0 8px">בדיקות</h3>
      ${runs.map(r=>`<div style="padding:6px 0;border-bottom:1px solid hsl(var(--border));font-size:13px">
        ${dt(r.at)} · ${esc(r.cases||'')} · עברו ${r.passed} · נכשלו ${r.failed}${r.regression_ok?' · רגרסיה תקינה':''}</div>`).join('')}
    </div>`:''}
  `);
}
async function saveRootCause(id){
  const body = { root_cause: $('#rc').value, confidence: $('#conf').value ? Number($('#conf').value) : null };
  if($('#istat')) body.status = $('#istat').value;
  await API('/api/issues/'+encodeURIComponent(id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)});
  $('#rcmsg').textContent='נשמר';
}
async function addFix(issueId){
  await API('/api/fixes', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
    issue_id: issueId, description: $('#fdesc').value, proposed_change: $('#fchange').value,
    risk: $('#frisk').value, root_cause: $('#rc') ? $('#rc').value : '' })});
  renderIssue(issueId);
}
async function setFixStatus(fixId, status){
  await API('/api/fixes/'+encodeURIComponent(fixId), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({status})});
  route();
}
async function addTestRun(fixId){
  await API('/api/testruns', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
    fix_id: fixId, cases: $('#tr_'+fixId).value, passed: Number($('#tp_'+fixId).value||0), failed: Number($('#tf_'+fixId).value||0) })});
  route();
}
"""
s = s.replace("async function renderFixes(){", detail + "\nasync function renderFixes(){", 1)
io.open(p, 'w', encoding='utf-8').write(s)
print("issue detail added", len(s))
