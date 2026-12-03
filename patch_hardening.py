import io

# ---------- worker ----------
p = 'src/worker.js'
s = io.open(p, encoding='utf-8').read()

# 1) כותרות אבטחה
old_h = '"X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"'
new_h = ('"X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", '
         '"Strict-Transport-Security": "max-age=31536000; includeSubDomains", '
         '"Permissions-Policy": "camera=(), microphone=(), geolocation=()", '
         '"Content-Security-Policy": "default-src \'self\'; script-src \'self\' \'unsafe-inline\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data:; media-src \'self\' blob:; connect-src \'self\'; frame-ancestors \'none\'; base-uri \'none\'; form-action \'self\'"')
assert old_h in s, 'headers not found'
s = s.replace(old_h, new_h, 1)

# 2) לוג אירועים + health + backup
anchor = 'const START_KEY = "collection:start";'
assert anchor in s
extra = '''const START_KEY = "collection:start";
const EVENTS_KEY = "events:log";

async function logEvent(env, level, type, data) {
  try {
    const arr = JSON.parse((await env.QA_DATA.get(EVENTS_KEY)) || "[]");
    arr.unshift(Object.assign({ at: new Date().toISOString(), level, type }, data || {}));
    await env.QA_DATA.put(EVENTS_KEY, JSON.stringify(arr.slice(0, 200)));
  } catch (_) {}
}

async function getHealth(env) {
  const checks = {};
  let kvOk = true;
  const t0 = Date.now();
  try { await env.QA_DATA.get("health:ping"); } catch (_) { kvOk = false; }
  checks.kv = { ok: kvOk, ms: Date.now() - t0 };
  checks.worker = { ok: true, version: VERSION };
  let jobs = [];
  try { jobs = JSON.parse((await env.QA_DATA.get(K.jobs)) || "[]"); } catch (_) {}
  const last = jobs[0] || null;
  const lastMs = last ? Date.parse(last.finished_at || last.started_at || "") : NaN;
  const ageSec = isNaN(lastMs) ? null : Math.round((Date.now() - lastMs) / 1000);
  checks.sync = { ok: ageSec != null && ageSec < 900, last_at: last ? (last.finished_at || last.started_at) : null, age_sec: ageSec, status: last ? last.status : null, errors: last ? last.errors : "" };
  const capAt = await env.QA_DATA.get("meta:lastcapture");
  const capMs = capAt ? Date.parse(capAt) : NaN;
  checks.capture = { ok: !isNaN(capMs) && (Date.now() - capMs) < 86400000, last_at: capAt || null, age_sec: isNaN(capMs) ? null : Math.round((Date.now() - capMs) / 1000) };
  let sum = [];
  try { sum = await loadSummary(env); } catch (_) {}
  const startAt = await getStart(env);
  const cur = startAt ? sum.filter((c) => (c.start_at || "") >= startAt) : sum;
  checks.collection = { start: startAt, current_calls: cur.length, current_turns: cur.reduce((a, c) => a + (c.turns_count || 0), 0), archive_calls: sum.length - cur.length };
  checks.storage = { calls: sum.length, turns: sum.reduce((a, c) => a + (c.turns_count || 0), 0), audio_saved: sum.reduce((a, c) => a + (c.q_count || 0), 0), transcriptions: sum.reduce((a, c) => a + (c.t_count || 0), 0) };
  const degraded = Object.keys(checks).filter((k) => checks[k] && checks[k].ok === false);
  return { ok: degraded.length === 0, degraded, checks, at: new Date().toISOString() };
}

async function makeBackup(env) {
  let sum = [];
  try { sum = await loadSummary(env); } catch (_) {}
  const idx = JSON.parse((await env.QA_DATA.get(K.idx)) || "[]");
  const ratings = {};
  for (const id of idx.slice(0, 400)) {
    const r = await env.QA_DATA.get(K.ratings(id));
    if (r && r !== "[]") ratings[id] = JSON.parse(r);
  }
  const snap = { at: new Date().toISOString(), collection_start: await getStart(env), summary: sum, ratings, issues: JSON.parse((await env.QA_DATA.get(K.issues)) || "[]"), fixes: JSON.parse((await env.QA_DATA.get(K.fixes)) || "[]") };
  const body = JSON.stringify(snap);
  await env.QA_DATA.put("backup:latest", body);
  await env.QA_DATA.put("backup:meta", JSON.stringify({ at: snap.at, bytes: body.length, calls: sum.length }));
  return { at: snap.at, bytes: body.length, calls: sum.length, ratings: Object.keys(ratings).length };
}
'''
s = s.replace(anchor, extra, 1)

# 3) נתיבים חדשים
route_anchor = '  if (p === "/api/stats") {'
assert route_anchor in s
new_routes = '''  if (p === "/api/health") return J(await getHealth(env));
  if (p === "/api/events") return J({ events: JSON.parse((await env.QA_DATA.get(EVENTS_KEY)) || "[]") });
  if (p === "/api/backup" && req.method === "POST") { const r = await makeBackup(env); await logEvent(env, "info", "backup_created", { calls: r.calls }); return J({ ok: true, ...r }); }
  if (p === "/api/backup" ) { const raw = await env.QA_DATA.get("backup:latest"); if (!raw) return J({ error: "no_backup" }, 404); return new Response(raw, { headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": 'attachment; filename="voice-qa-backup.json"', "Cache-Control": "no-store" } }); }
  if (p === "/api/stats") {'''
s = s.replace(route_anchor, new_routes, 1)

# 4) VERSION + סימון זמן לכידה
s = s.replace('const YM = "https://www.call2all.co.il/ym/api";',
              'const YM = "https://www.call2all.co.il/ym/api";\nconst VERSION = "1.3.0";', 1)

io.open(p, 'w', encoding='utf-8').write(s)
print('worker hardened')

# ---------- UI ----------
q = 'public/index.html'
u = io.open(q, encoding='utf-8').read()

u = u.replace('''        <a href="#/export" class="${active==='export'?'on':''}">ייצוא</a>''',
'''        <a href="#/monitor" class="${active==='monitor'?'on':''}">ניטור</a>
        <a href="#/export" class="${active==='export'?'on':''}">ייצוא</a>''', 1)

u = u.replace("""  if(h.startsWith('/export')) return renderExport();""",
"""  if(h.startsWith('/export')) return renderExport();
  if(h.startsWith('/monitor')) return renderMonitor();""", 1)

monitor = '''
async function renderMonitor(){
  const h = await API('/api/health');
  const e = await API('/api/events');
  const c = h.checks||{};
  const card = (label, ok, detail) => `<div class="cardx" style="padding:14px">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <strong style="font-size:14px">${label}</strong>
      <span class="pill ${ok?'pill-green':'pill-red'}">${ok?'תקין':'בעיה'}</span></div>
    <p class="muted" style="margin:6px 0 0;font-size:12px">${detail}</p></div>`;
  document.getElementById('app').innerHTML = shell('monitor', `
    <div class="cardx" style="padding:16px;margin-bottom:14px">
      <h2 class="font-heading" style="font-size:20px;margin:0">ניטור המערכת</h2>
      <p class="muted" style="margin:4px 0 0;font-size:13px">בדיקות נפרדות לכל רכיב. שרת פעיל אינו מעיד שהסנכרון או האחסון עובדים.</p>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
      ${card('Worker', c.worker&&c.worker.ok, 'גרסה '+(c.worker?c.worker.version:'—'))}
      ${card('אחסון KV', c.kv&&c.kv.ok, c.kv?('זמן תגובה '+c.kv.ms+' מ״ש'):'')}
      ${card('סנכרון', c.sync&&c.sync.ok, c.sync?('אחרון: '+(c.sync.last_at?dt(c.sync.last_at):'—')+(c.sync.age_sec!=null?' · לפני '+Math.round(c.sync.age_sec/60)+' דק׳':'')+(c.sync.errors?' · '+esc(c.sync.errors):'')):'')}
      ${card('לכידת אודיו', c.capture&&c.capture.ok, c.capture&&c.capture.last_at?('אחרון: '+dt(c.capture.last_at)):'טרם נרשמה לכידה')}
      ${card('תקופת איסוף', true, c.collection?('החל מ־'+dt(c.collection.start)+' · '+c.collection.current_calls+' שיחות חדשות · '+c.collection.archive_calls+' בארכיון'):'')}
      ${card('אחסון נתונים', true, c.storage?('שיחות '+c.storage.calls+' · תורות '+c.storage.turns+' · הקלטות שאלה '+c.storage.audio_saved+' · תמלולים '+c.storage.transcriptions):'')}
    </div>
    <div class="cardx" style="padding:16px;margin-top:16px">
      <h3 class="font-heading" style="font-size:16px;margin:0 0 10px">אירועים אחרונים</h3>
      ${(e.events||[]).length?(e.events||[]).slice(0,40).map(x=>`<div style="display:flex;gap:10px;padding:6px 0;border-bottom:1px solid hsl(var(--border))">
        <span class="pill ${x.level==='error'?'pill-red':x.level==='warn'?'pill-gold':'pill-muted'}" style="min-width:56px;text-align:center">${esc(x.level||'info')}</span>
        <span style="font-size:13px;flex:1">${esc(x.type||'')}</span>
        <span class="muted" style="font-size:12px">${dt(x.at)}</span></div>`).join(''):'<p class="muted" style="margin:0">אין אירועים רשומים.</p>'}
    </div>
    <div class="cardx" style="padding:16px;margin-top:16px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
      <div><strong style="font-size:14px">גיבוי נתונים</strong>
      <p class="muted" style="margin:4px 0 0;font-size:12px">יוצר צילום מצב של השיחות, הדירוגים והתקלות. לא מוחק דבר.</p></div>
      <div style="display:flex;gap:8px"><button class="btn" onclick="makeBackup()">צור גיבוי</button>
      <a class="btn" href="/api/backup" style="text-decoration:none">הורד גיבוי אחרון</a></div>
    </div>
  `);
}
async function makeBackup(){
  const r = await fetch('/api/backup',{method:'POST',credentials:'same-origin'}).then(x=>x.json());
  alert(r.ok?('גיבוי נוצר: '+r.calls+' שיחות, '+r.bytes+' בייט'):'הגיבוי נכשל');
  renderMonitor();
}
'''
u = u.replace('async function renderExport(', monitor + '\nasync function renderExport(', 1)
io.open(q, 'w', encoding='utf-8').write(u)
print('ui monitor added')
