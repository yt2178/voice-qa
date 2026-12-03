const B = process.env.QA_BASE || 'https://voice-qa.y0508352872.workers.dev';
const PW = process.env.QA_PASS || '';
let pass = 0, fail = 0;
const t = (n, ok, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${extra ? ' | ' + extra : ''}`); };
const r = (p, o) => fetch(B + p, o);
const routes = ['/api/stats','/api/calls','/api/issues','/api/fixes','/api/collection','/api/sync-jobs','/api/backup','/api/health','/api/events','/api/capture?call_id=x','/audio?k=audio:x:1:q'];
for (const p of routes) { const x = await r(p); t('unauth ' + p, x.status === 401, 'got ' + x.status); }
const h = await r('/');
t('CSP header', (h.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));
t('HSTS header', (h.headers.get('strict-transport-security') || '').includes('max-age'));
t('nosniff', h.headers.get('x-content-type-options') === 'nosniff');
t('frame deny', h.headers.get('x-frame-options') === 'DENY');
const trav = await r('/audio?k=' + encodeURIComponent('../../etc/passwd'));
t('path traversal blocked', trav.status === 401 || trav.status === 404);
const forged = await r('/api/stats', { headers: { Cookie: 'qa_session=1.deadbeef' } });
t('forged session rejected', forged.status === 401);
if (PW) {
  const login = await r('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  const ck = (login.headers.get('set-cookie') || '');
  t('login ok', login.status === 200, 'status ' + login.status);
  t('cookie HttpOnly', /HttpOnly/i.test(ck));
  t('cookie Secure', /Secure/i.test(ck));
  t('cookie SameSite', /SameSite=(Strict|Lax)/i.test(ck));
  const hh = await r('/api/health', { headers: { Cookie: ck.split(';')[0] } });
  const hj = await hh.json();
  t('health endpoint', hh.status === 200 && !!hj.checks);
  t('health has components', Object.keys(hj.checks || {}).length >= 5);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
