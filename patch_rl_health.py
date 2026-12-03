import io
p='src/worker.js'
s=io.open(p,encoding='utf-8').read()

# ---------- 1. Rate limiting בזיכרון (בלי כתיבות KV) ----------
rl = '''
/* ---------- Rate limiting (in-memory per isolate, zero KV writes) ---------- */
const RL = new Map();
function rlHit(req, bucket, limit, windowMs) {
  const ip = req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "unknown";
  const key = bucket + "|" + ip;
  const now = Date.now();
  let rec = RL.get(key);
  if (!rec || now >= rec.reset) { rec = { n: 0, reset: now + windowMs }; RL.set(key, rec); }
  rec.n++;
  if (RL.size > 4000) { for (const [k, v] of RL) if (now >= v.reset) RL.delete(k); }
  if (rec.n > limit) return { ok: false, retry: Math.max(1, Math.ceil((rec.reset - now) / 1000)) };
  return { ok: true, remaining: limit - rec.n };
}
function rlBucket(p, method) {
  if (p === "/api/login") return ["login", 10, 600000];
  if (p === "/audio") return ["audio", 300, 60000];
  if (p === "/api/rebuild" || p === "/api/capture" || p === "/api/backup" || p === "/api/export" || p === "/api/migrate-d1") return ["heavy", 6, 60000];
  if (method !== "GET") return ["write", 60, 60000];
  return ["read", 240, 60000];
}
'''
s = s.replace('/* ---------- API ---------- */', rl + '\n/* ---------- API ---------- */', 1)

# החלה בתוך handleApi מיד אחרי חישוב p
old = '''async function handleApi(req, env, url) {
  const p = url.pathname;'''
new = '''async function handleApi(req, env, url) {
  const p = url.pathname;
  const [bName, bLimit, bWin] = rlBucket(p, req.method);
  const rl = rlHit(req, bName, bLimit, bWin);
  if (!rl.ok) return new Response(JSON.stringify({ error: "rate_limited", retry_after: rl.retry }), { status: 429, headers: { "Content-Type": "application/json; charset=utf-8", "Retry-After": String(rl.retry), "Cache-Control": "no-store" } });'''
assert old in s
s = s.replace(old, new, 1)

# ---------- 2. Health: סטטוס לכל רכיב + בדיקת הצלחת סנכרון אמיתית ----------
old2 = '''  return { ok, degraded, checks, at: new Date().toISOString() };'''
new2 = '''  const st = (c) => (c.ok === true ? "ok" : c.ok === false ? "fail" : "unknown");
  for (const k in checks) checks[k].status = st(checks[k]);
  const core = ["worker", "kv", "sync"];
  const overall = core.some((k) => checks[k] && checks[k].ok === false) ? "fail" : degraded.length ? "warn" : "ok";
  return { ok: overall !== "fail", status: overall, degraded, checks, at: new Date().toISOString() };'''
assert old2 in s
s = s.replace(old2, new2, 1)
io.open(p,'w',encoding='utf-8').write(s)
print("rl+health patched")
