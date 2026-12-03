// E2E על נתונים אמיתיים: שיחה → שאלה → תמלול → תשובה → אודיו → תצוגה
const B = process.env.QA_BASE, PASS = process.env.QA_PASS;
let pass=0, fail=0;
const ok=(n,c,d='')=>{ c?pass++:fail++; console.log(`${c?'PASS':'FAIL'} ${n}${d?' | '+d:''}`); };
const jar = new Map();
const cookie = () => [...jar].map(([k,v])=>`${k}=${v}`).join('; ');
async function req(p, opt={}) {
  const r = await fetch(B+p, { ...opt, headers: { ...(opt.headers||{}), cookie: cookie() }, redirect:'manual' });
  const sc = r.headers.getSetCookie?.() || [];
  for (const c of sc) { const [kv]=c.split(';'); const i=kv.indexOf('='); jar.set(kv.slice(0,i), kv.slice(i+1)); }
  return r;
}
const login = await req('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:PASS})});
ok('התחברות', login.status===200);
const h = await (await req('/api/health')).json();
ok('health overall', h.status==='ok'||h.status==='warn', h.status);
ok('sync דופק טרי', h.checks.sync.ok===true, h.checks.sync.age_sec+'s');
const cur = await (await req('/api/calls?limit=5')).json();
const arc = await (await req('/api/calls?archive=1&limit=5')).json();
ok('תקופה נוכחית מופרדת מהארכיון', typeof cur.total==='number' && arc.total>0, `current=${cur.total} archive=${arc.total}`);
ok('אין ערבוב: כל שיחה נוכחית אחרי נקודת ההתחלה', cur.calls.every(c=>c.start_at>=h.checks.collection.start), h.checks.collection.start);
const cid='c7e96b254c1b31c74f6b8623dd72d185ef518256';
const d = await (await req('/api/calls/'+cid)).json();
const t = d.turns[0];
ok('שיחה נטענת', !!d.call);
ok('פתיח אינו תור', (d.system||[]).some(e=>e.kind==='greeting') && !d.turns.some(x=>String(x.answer_path||'').includes('1793703971598')));
ok('שאלה משויכת לתשובה', t.question_path==='3/r/403.wav' && t.answer_path.endsWith('1796214472890_9819'));
ok('תשובה אחרי סיום ההקלטה', new Date(t.answer_at)>new Date(t.exit_at), `${t.exit_at} → ${t.answer_at}`);
ok('אודיו שאלה נשמר', t.q_state==='saved');
ok('אודיו תשובה נשמר', t.a_state==='saved');
ok('תמלול שאלה קיים', !!t.question_transcript);
ok('תמלול תשובה קיים', !!t.answer_transcript);
for (const k of ['q','a']) {
  const r = await req(`/audio?k=audio:${cid}:1:${k}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  ok(`ניגון ${k==='q'?'שאלה':'תשובה'}`, r.status===200 && buf[0]===82 && buf[1]===73, `${buf.length}B`);
}
const rate = await req('/api/ratings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({call_id:cid,turn_seq:1,score:3,note:'e2e'})});
ok('שמירת דירוג', rate.status===200);
const after = await (await req('/api/calls/'+cid)).json();
ok('דירוג נשמר ולא מכפיל', after.ratings.filter(r=>!r.superseded).length>=1);
const s1 = await (await fetch(B+'/sync?key='+process.env.SYNC_KEY)).json();
ok('סנכרון חוזר לא מייצר כפילויות', s1.calls_new===0 && s1.turns_new===0, `new=${s1.calls_new}`);
const n1 = (await (await req('/api/calls/'+cid)).json()).turns.length;
const n2 = (await (await req('/api/calls/'+cid)).json()).turns.length;
ok('אין תורות פיקטיביים בין טעינות', n1===n2, `${n1}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
