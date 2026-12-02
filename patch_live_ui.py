import io

p = 'public/index.html'
s = io.open(p, encoding='utf-8').read()

# ---------- 1) כרטיס תור: נגנים לתשובה, תמלולים וסטטוסים ----------
old_q = '''          <div><div class="muted" style="font-size:12px;font-weight:600;margin-bottom:4px">שאלת המשתמש</div>
            <p style="margin:0;font-size:14px">${t.question_transcript?esc(t.question_transcript):'<span class="muted">תמלול חסר</span>'}</p>
            ${t.question_path?`<audio controls preload="none" src="/audio?path=${encodeURIComponent(t.question_path)}" onerror="this.outerHTML='<span class=muted>ההקלטה אינה זמינה</span>'"></audio>`:'<p class="muted" style="font-size:12px;margin:6px 0 0">אין נתיב הקלטה</p>'}
          </div>
          <div><div class="muted" style="font-size:12px;font-weight:600;margin-bottom:4px">תשובת העוזר</div>
            <p style="margin:0;font-size:14px">${t.answer_transcript?esc(t.answer_transcript):'<span class="muted">תמלול תשובה אינו זמין (הקובץ נמחק בימות)</span>'}</p>
            ${t.answer_path?`<p class="muted" style="font-size:11px;margin:6px 0 0;direction:ltr;text-align:left">${esc(t.answer_path)}</p>`:''}
          </div>'''

new_q = '''          <div><div class="muted" style="font-size:12px;font-weight:600;margin-bottom:4px">שאלת המשתמש ${stPill(t.q_state)}</div>
            <p style="margin:0 0 8px;font-size:14px">${t.question_transcript?esc(t.question_transcript):'<span class="muted">'+(t.q_state==='saved'?'ממתין לתמלול':'תמלול טרם נקלט')+'</span>'}</p>
            ${t.q_state==='saved'?`<audio controls preload="none" src="/audio?k=${encodeURIComponent('audio:'+c.call_id+':'+t.seq+':q')}"></audio>`:(t.q_state==='failed'?'<span class="pill pill-red">הקלטה לא נשמרה</span>':'<span class="pill pill-muted">ממתין לקליטה</span>')}
          </div>
          <div><div class="muted" style="font-size:12px;font-weight:600;margin-bottom:4px">תשובת העוזר ${stPill(t.a_state)}</div>
            <p style="margin:0 0 8px;font-size:14px">${t.answer_transcript?esc(t.answer_transcript):'<span class="muted">'+(t.a_state==='saved'?'ממתין לתמלול':(t.answer_path?'התשובה טרם נשמרה':'אין נתיב תשובה'))+'</span>'}</p>
            ${t.a_state==='saved'?`<audio controls preload="none" src="/audio?k=${encodeURIComponent('audio:'+c.call_id+':'+t.seq+':a')}"></audio>`:(t.a_state==='failed'?'<span class="pill pill-red">קובץ התשובה נמחק בימות</span>':'<span class="pill pill-muted">ממתין לשמירה</span>')}
          </div>'''

assert old_q in s, "turn block not found"
s = s.replace(old_q, new_q, 1)

# ---------- 2) עזר לסטטוס ----------
if 'function stPill' not in s:
    s = s.replace("const mask = p =>",
'''const stPill = st => st==='saved'?'<span class="pill pill-green">נשמר</span>':st==='failed'?'<span class="pill pill-red">נכשל</span>':'<span class="pill pill-muted">ממתין</span>';
const mask = p =>''', 1)

# ---------- 3) רשימת שיחות: מתג ארכיון ----------
old_hdr = '''        <span class="pill pill-muted">${rows.length} מתוך ${total} שיחות</span>'''
new_hdr = '''        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="pill pill-muted">${rows.length} מתוך ${total} שיחות</span>
          <button class="btn" onclick="callFilters.archive=callFilters.archive==='1'?'':'1';callPage.offset=0;renderCalls()">${callFilters.archive==='1'?'← חזרה לתקופה החדשה':'הצג ארכיון (שיחות ישנות)'}</button>
        </div>'''
assert old_hdr in s
s = s.replace(old_hdr, new_hdr, 1)

old_reset = "callFilters={search:'',from:'',to:'',rating:'',status:'',missing:'',suspicious:''};renderCalls()"
new_reset = "callFilters={search:'',from:'',to:'',rating:'',status:'',missing:'',suspicious:'',archive:''};renderCalls()"
s = s.replace(old_reset, new_reset, 1)

old_empty = '''      <p class="muted" style="margin:0">כשהנתונים ייובאו הן יופיעו כאן. אפשר גם לנקות את הסינון כדי לראות את כל השיחות.</p></div>`}'''
new_empty = '''      <p class="muted" style="margin:0">${callFilters.archive==='1'?'אין שיחות בארכיון.':'תקופת האיסוף החדשה החלה. בצעו שיחה בקו והיא תופיע כאן אוטומטית תוך שניות. שיחות מלפני תחילת האיסוף נמצאות בארכיון.'}</p></div>`}'''
assert old_empty in s
s = s.replace(old_empty, new_empty, 1)

# ---------- 4) לוח בקרה: כרזת תקופת איסוף ----------
old_dash = "  const s = await API('/api/stats');"
new_dash = "  const s = await API('/api/stats');\n  const startAt = s.collection_start || '';"
if old_dash in s and 'collection_start' not in s.split(old_dash)[0][-200:]:
    s = s.replace(old_dash, new_dash, 1)

if 'תקופת איסוף חדשה' not in s:
    s = s.replace('''  document.getElementById('app').innerHTML = shell('dash', `''',
'''  document.getElementById('app').innerHTML = shell('dash', `
    <div class="cardx" style="padding:14px;margin-bottom:14px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
      <div><strong style="font-size:15px">תקופת איסוף חדשה</strong>
        <p class="muted" style="margin:4px 0 0;font-size:13px">החל מ־${startAt?dt(startAt):'—'} נאספות רק שיחות חדשות. השיחות הישנות נשמרות בארכיון ולא נמחקו.</p></div>
      <a href="#/calls" class="btn" style="text-decoration:none">לרשימת השיחות החדשות</a>
    </div>''', 1)

# ---------- 5) רענון אוטומטי ----------
if 'autoRefresh' not in s:
    s = s.replace("window.addEventListener('hashchange'",
'''let autoRefresh = null;
function startAuto(ms){
  stopAuto();
  autoRefresh = setInterval(()=>{ const h=location.hash||'#/'; if(h==='#/'||h==='#/calls') route(true); }, ms);
}
function stopAuto(){ if(autoRefresh){ clearInterval(autoRefresh); autoRefresh=null; } }
window.addEventListener('beforeunload', stopAuto);
window.addEventListener('hashchange''', 1)

io.open(p, 'w', encoding='utf-8').write(s)
print("ui patched", len(s))
