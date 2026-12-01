/* voice-qa — מערכת בקרת איכות לעוזר הקולי. Worker + D1 (או KV כגיבוי). */
const YM = "https://www.call2all.co.il/ym/api";
const K = { idx: "calls:index", call: (id) => "call:" + id, ratings: (id) => "ratings:" + id, issues: "issues:list", fixes: "fixes:list", jobs: "sync:jobs" };
let TOKEN = "", TOKEN_AT = 0;

/* ---------- עזרי ימות ---------- */
async function ymToken(env) {
  const now = Date.now();
  if (TOKEN && now - TOKEN_AT < 20 * 60e3) return TOKEN;
  try {
    const cached = await env.QA_DATA.get("ym:token");
    if (cached) { const o = JSON.parse(cached); if (o.t && now - o.at < 20 * 60e3) { TOKEN = o.t; TOKEN_AT = o.at; return TOKEN; } }
    const lock = await env.QA_DATA.get("ym:lock");
    if (lock && now < Number(lock)) throw new Error("yemot_locked");
  } catch (e) { if (String(e.message).includes("yemot_locked")) throw e; }
  const r = await fetch(`${YM}/Login?username=${encodeURIComponent(env.YEMOT_USERNAME)}&password=${encodeURIComponent(env.YEMOT_PASSWORD)}`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; voice-qa/1.1)" } });
  const txt = await r.text();
  let j = {}; try { j = JSON.parse(txt); } catch (_) {}
  if (!j.token) {
    if (/bruteforce|locked/i.test(txt)) await env.QA_DATA.put("ym:lock", String(now + 20 * 60e3));
    throw new Error("login_failed");
  }
  TOKEN = j.token; TOKEN_AT = now;
  try { await env.QA_DATA.put("ym:token", JSON.stringify({ t: j.token, at: now })); } catch (_) {}
  return TOKEN;
}
async function ymText(env, path) {
  const t = await ymToken(env);
  const r = await fetch(`${YM}/DownloadFile?token=${encodeURIComponent(t)}&path=${encodeURIComponent(path)}`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; voice-qa/1.1)" } });
  const ct = r.headers.get("content-type") || "";
  if (ct.includes("json")) { const j = await r.json().catch(() => ({})); throw new Error(j.message || "download_failed"); }
  return await r.text();
}
function parseLine(line) {
  const out = {};
  for (const part of line.split("%")) { const i = part.indexOf("#"); if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  return out;
}
function d2iso(d, t) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d || ""), h = /^(\d{2}):(\d{2}):(\d{2})$/.exec(t || "");
  if (!m || !h) return null;
  return `${m[3]}-${m[2]}-${m[1]}T${h[1]}:${h[2]}:${h[3]}`;
}
const secs = (a, b) => (!a || !b) ? null : Math.round((new Date(b) - new Date(a)) / 1000);

/* ---------- בניית שיחות מלוגי ימות ---------- */
async function buildMonth(env, ym, errors) {
  let fe = [], api = [], recs = [];
  try { fe = (await ymText(env, `ivr2:Log/LogFolderEnterExit-${ym}.ymgr`)).split("\n").filter(Boolean).map(parseLine); } catch (e) { errors.push("fe:" + ym); }
  try { api = (await ymText(env, "ivr2:Log/LogApi.ymgr")).split("\n").filter(Boolean).map(parseLine); } catch (e) { errors.push("api"); }
  try { recs = (await ymText(env, "ivr2:3/r/record_log.ymgr")).split("\n").filter(Boolean).map(parseLine); } catch (e) { errors.push("reclog"); }
  const recByPhone = {};
  for (const r of recs) {
    const at = d2iso(r.Date, r.Time); if (!at) continue;
    (recByPhone[r.Phone] = recByPhone[r.Phone] || []).push({ at, num: parseInt(r.FileNumber || "0", 10), sec: parseInt(r.TotalSeconds || "0", 10) });
  }
  for (const k in recByPhone) recByPhone[k].sort((a, b) => a.at < b.at ? -1 : 1);
  const calls = {};
  for (const r of fe) {
    if (!r.CallId) continue;
    const c = calls[r.CallId] = calls[r.CallId] || { call_id: r.CallId, phone: r.Phone, entries: [], start: null };
    if (r.Folder === "3") {
      const enter = d2iso(r.EnterDate, r.EnterTime), exit = d2iso(r.EnterDate, r.ExitTime);
      if (enter) c.entries.push({ enter, exit, sec: parseInt(r.TotalSeconds || r.TimeTotal || "0", 10) });
      if (enter && (!c.start || enter < c.start)) c.start = enter;
    }
  }
  const apiByCall = {};
  for (const a of api) {
    const m = /ApiCallId\^([0-9a-f]+)/.exec(a.ApiSend || ""); if (!m) continue;
    const at = d2iso(a.Date, a.Time); if (!at) continue;
    (apiByCall[m[1]] = apiByCall[m[1]] || []).push({ at, ext: a.ApiExtension || "3", ans: a.ApiAnswer || "" });
  }
  const out = [];
  for (const cid in calls) {
    const c = calls[cid];
    if (!c.entries.length) continue;
    c.entries.sort((a, b) => a.enter < b.enter ? -1 : 1);
    const last = c.entries[c.entries.length - 1];
    const apis = (apiByCall[cid] || []).sort((a, b) => a.at < b.at ? -1 : 1);
    const pool = (recByPhone[c.phone] || []).slice();
    const used = new Set();
    const turns = c.entries.map((e, i) => {
      let q = null, best = null;
      const lo = new Date(e.enter).getTime() - 5000, hi = new Date(e.exit || e.enter).getTime() + 120000;
      for (const r of pool) {
        if (used.has(r.num)) continue;
        const t = new Date(r.at).getTime();
        if (t >= lo && t <= hi && (!best || e.enter > best)) { best = e.enter; q = r; }
      }
      if (q) used.add(q.num);
      const hiA = new Date(new Date(e.exit || e.enter).getTime() + 10000).toISOString();
      const inTurn = apis.filter((a) => a.at >= e.enter && a.at <= hiA);
      const ans = inTurn[0] || null;
      const am = ans && /id_list_message\^f-([^&*]+)/.exec(ans.ans);
      const tail = q ? Math.round((new Date(q.at) - new Date(e.exit || e.enter)) / 1000) : null;
      return {
        seq: i + 1, enter_at: e.enter, exit_at: e.exit || null, duration_sec: e.sec,
        question_path: q ? `3/r/${String(q.num).padStart(3, "0")}.wav` : null,
        question_sec: q ? q.sec : null, answer_path: am ? am[1] : null,
        response_sec: ans ? secs(e.enter, ans.at) : null, api_calls: inTurn.length,
        confidence: !q ? "uncertain" : (tail !== null && tail <= 10 ? "certain" : tail <= 120 ? "probable" : "uncertain"),
        data_missing: (q && am) ? 0 : 1,
      };
    });
    out.push({
      call: { call_id: cid, phone: c.phone, start_at: c.start, end_at: last.exit || null, duration_sec: last.exit ? secs(c.start, last.exit) : 0, turns_count: turns.length, api_calls_count: apis.length, status: "new", source: "yemot" },
      turns,
      api_logs: apis.map((a) => { const am = /id_list_message\^f-([^&*]+)/.exec(a.ans); return { at: a.at, extension: a.ext, answer_type: a.ans.includes("id_list_message") ? "audio" : a.ans.includes("hangup") ? "hangup" : "other", audio_path: am ? am[1] : null }; }),
    });
  }
  return out;
}
function monthsToScan(full) {
  const now = new Date(), out = [], n = full ? 14 : 2;
  for (let i = 0; i < n; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`); }
  return out;
}

/* ---------- שכבת אחסון: D1 או KV ---------- */
const hasDB = (env) => !!env.DB;

async function upsertCalls(env, items) {
  let added = 0, turnsAdded = 0;
  if (hasDB(env)) {
    for (const it of items) {
      const c = it.call;
      await env.DB.prepare(`INSERT INTO calls (call_id,phone,start_at,end_at,duration_sec,turns_count,api_calls_count,status,source,synced_at)
        VALUES (?,?,?,?,?,?,?,COALESCE((SELECT status FROM calls WHERE call_id=?),'new'),'yemot',datetime('now'))
        ON CONFLICT(call_id) DO UPDATE SET end_at=excluded.end_at, duration_sec=excluded.duration_sec, turns_count=excluded.turns_count, api_calls_count=excluded.api_calls_count, synced_at=datetime('now')`)
        .bind(c.call_id, c.phone, c.start_at, c.end_at, c.duration_sec, c.turns_count, c.api_calls_count, c.call_id).run();
      for (const t of it.turns) {
        await env.DB.prepare(`INSERT INTO turns (call_id,seq,enter_at,exit_at,duration_sec,question_path,question_sec,answer_path,response_sec,api_calls,confidence,data_missing)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id,seq) DO UPDATE SET answer_path=COALESCE(excluded.answer_path,turns.answer_path), response_sec=excluded.response_sec, api_calls=excluded.api_calls`)
          .bind(c.call_id, t.seq, t.enter_at, t.exit_at, t.duration_sec, t.question_path, t.question_sec, t.answer_path, t.response_sec, t.api_calls, t.confidence, t.data_missing).run();
        if (t.question_path) await env.DB.prepare(`INSERT OR IGNORE INTO recordings (checksum,call_id,turn_seq,path,seconds,recorded_at,owner,available) VALUES (?,?,?,?,?,?, 'user',1)`)
          .bind(`${c.call_id}_${t.seq}`, c.call_id, t.seq, t.question_path, t.question_sec, t.enter_at).run();
      }
      for (const a of it.api_logs) await env.DB.prepare(`INSERT OR IGNORE INTO api_logs (call_id,at,extension,answer_type,audio_path) VALUES (?,?,?,?,?)`)
        .bind(c.call_id, a.at, a.extension, a.answer_type, a.audio_path).run();
      added++; turnsAdded += it.turns.length;
    }
    return { added, turnsAdded };
  }
  let idx = [];
  try { idx = JSON.parse(await env.QA_DATA.get(K.idx) || "[]"); } catch (_) {}
  const known = new Set(idx);
  for (const it of items) {
    const id = it.call.call_id;
    if (known.has(id)) continue;
    await env.QA_DATA.put(K.call(id), JSON.stringify(it));
    known.add(id); idx.push(id); added++; turnsAdded += it.turns.length;
  }
  idx.sort((a, b) => a < b ? 1 : -1);
  await env.QA_DATA.put(K.idx, JSON.stringify(idx));
  return { added, turnsAdded };
}

async function runSync(env, months) {
  const started = new Date().toISOString(), errors = [];
  let added = 0, turnsAdded = 0;
  for (const ym of months) {
    try {
      const built = await buildMonth(env, ym, errors);
      const r = await upsertCalls(env, built);
      added += r.added; turnsAdded += r.turnsAdded;
    } catch (e) { errors.push("month:" + ym + ":" + String(e.message || e).slice(0, 40)); }
  }
  const job = { started_at: started, finished_at: new Date().toISOString(), status: errors.length ? "partial" : "ok", months_scanned: months.join(","), calls_new: added, turns_new: turnsAdded, errors: errors.slice(0, 4).join(" | ") };
  if (added > 0 || turnsAdded > 0 || errors.length) await saveJob(env, job);
  return { ok: true, ...job };
}
async function saveJob(env, job) {
  if (hasDB(env)) { await env.DB.prepare(`INSERT INTO sync_jobs (started_at,finished_at,status,months_scanned,calls_new,turns_new,errors) VALUES (?,?,?,?,?,?,?)`)
    .bind(job.started_at, job.finished_at, job.status, job.months_scanned, job.calls_new, job.turns_new, job.errors || "").run(); return; }
  let jobs = [];
  try { jobs = JSON.parse(await env.QA_DATA.get(K.jobs) || "[]"); } catch (_) {}
  jobs.unshift(job);
  await env.QA_DATA.put(K.jobs, JSON.stringify(jobs.slice(0, 20)));
}

/* ---------- שאילתות ---------- */
async function listCalls(env, f) {
  if (hasDB(env)) {
    const w = [], a = [];
    if (f.search) { w.push("(call_id LIKE ? OR phone LIKE ?)"); a.push(`%${f.search}%`, `%${f.search}%`); }
    if (f.from) { w.push("start_at >= ?"); a.push(f.from); }
    if (f.to) { w.push("start_at <= ?"); a.push(f.to + "T23:59:59"); }
    if (f.missing === "1") w.push("EXISTS (SELECT 1 FROM turns t WHERE t.call_id=calls.call_id AND t.data_missing=1)");
    const rows = await env.DB.prepare(`SELECT c.*, (SELECT AVG(score) FROM ratings r WHERE r.call_id=c.call_id AND r.superseded=0) avg_rating,
      (SELECT AVG(response_sec) FROM turns t WHERE t.call_id=c.call_id AND t.response_sec IS NOT NULL) avg_response,
      (SELECT MAX(data_missing) FROM turns t WHERE t.call_id=c.call_id) data_missing
      FROM calls c ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY start_at DESC LIMIT 400`).bind(...a).all();
    let out = rows.results || [];
    if (f.rating) out = out.filter((c) => f.rating === "none" ? c.avg_rating == null : f.rating === "high" ? c.avg_rating >= 3.5 : f.rating === "mid" ? (c.avg_rating >= 2.5 && c.avg_rating < 3.5) : (c.avg_rating != null && c.avg_rating < 2.5));
    return out;
  }
  let idx = []; try { idx = JSON.parse(await env.QA_DATA.get(K.idx) || "[]"); } catch (_) {}
  const out = [];
  for (const id of idx) {
    if (f.search && !id.includes(f.search)) continue;
    const raw = await env.QA_DATA.get(K.call(id)); if (!raw) continue;
    const c = JSON.parse(raw);
    if (f.from && (c.call.start_at || "") < f.from) continue;
    if (f.to && (c.call.start_at || "") > f.to + "T23:59:59") continue;
    if (f.missing === "1" && !c.turns.some((t) => t.data_missing)) continue;
    const rt = JSON.parse(await env.QA_DATA.get(K.ratings(id)) || "[]").filter((r) => !r.superseded);
    c.call.avg_rating = rt.length ? rt.reduce((s, r) => s + r.score, 0) / rt.length : null;
    const resp = c.turns.map((t) => t.response_sec).filter((v) => v != null);
    c.call.avg_response = resp.length ? resp.reduce((a, b) => a + b, 0) / resp.length : null;
    c.call.data_missing = c.turns.some((t) => t.data_missing) ? 1 : 0;
    if (f.rating) { const v = c.call.avg_rating; if (f.rating === "none" ? v != null : f.rating === "high" ? !(v >= 3.5) : f.rating === "mid" ? !(v >= 2.5 && v < 3.5) : !(v != null && v < 2.5)) continue; }
    out.push(c.call);
  }
  return out;
}

async function getCall(env, id) {
  if (hasDB(env)) {
    const call = await env.DB.prepare("SELECT * FROM calls WHERE call_id=?").bind(id).first();
    if (!call) return null;
    const turns = await env.DB.prepare("SELECT * FROM turns WHERE call_id=? ORDER BY seq").bind(id).all();
    const apis = await env.DB.prepare("SELECT * FROM api_logs WHERE call_id=? ORDER BY at").bind(id).all();
    const ratings = await env.DB.prepare("SELECT * FROM ratings WHERE call_id=? ORDER BY id DESC").bind(id).all();
    const avg = await env.DB.prepare("SELECT AVG(score) a, AVG(response_sec) r, MAX(data_missing) m FROM turns WHERE call_id=?").bind(id).first();
    call.avg_rating = avg?.a ?? null; call.avg_response = avg?.r ?? null; call.data_missing = avg?.m ?? 0;
    return { call, turns: turns.results || [], api_logs: apis.results || [], ratings: ratings.results || [] };
  }
  const raw = await env.QA_DATA.get(K.call(id));
  if (!raw) return null;
  const d = JSON.parse(raw);
  d.ratings = JSON.parse(await env.QA_DATA.get(K.ratings(id)) || "[]");
  return d;
}

async function saveRating(env, b) {
  const at = new Date().toISOString();
  if (hasDB(env)) {
    await env.DB.prepare("UPDATE ratings SET superseded=1 WHERE call_id=? AND turn_seq=? AND superseded=0").bind(b.call_id, b.turn_seq).run();
    await env.DB.prepare("INSERT INTO ratings (call_id,turn_seq,score,note,rated_at,superseded) VALUES (?,?,?,?,?,0)").bind(b.call_id, b.turn_seq, b.score, b.note || "", at).run();
    const avg = await env.DB.prepare("SELECT AVG(score) a FROM ratings WHERE call_id=? AND superseded=0").bind(b.call_id).first();
    await env.DB.prepare("UPDATE calls SET overall_rating=? WHERE call_id=?").bind(avg?.a ?? null, b.call_id).run();
    return true;
  }
  let rt = [];
  try { rt = JSON.parse(await env.QA_DATA.get(K.ratings(b.call_id)) || "[]"); } catch (_) {}
  rt.forEach((r) => { if (r.turn_seq === b.turn_seq && !r.superseded) r.superseded = 1; });
  rt.push({ turn_seq: b.turn_seq, score: b.score, note: b.note || "", rated_at: at, superseded: 0 });
  await env.QA_DATA.put(K.ratings(b.call_id), JSON.stringify(rt));
  return true;
}

async function getStats(env) {
  if (hasDB(env)) {
    const q = async (sql) => (await env.DB.prepare(sql).first()) || {};
    const calls = await q("SELECT COUNT(*) n FROM calls");
    const turns = await q("SELECT COUNT(*) n FROM turns");
    const recs = await q("SELECT COUNT(*) n FROM turns WHERE question_path IS NOT NULL");
    const missing = await q("SELECT COUNT(*) n FROM turns WHERE data_missing=1");
    const ratings = await q("SELECT COUNT(*) n FROM ratings WHERE superseded=0");
    const issues = await q("SELECT COUNT(*) n FROM issues WHERE status NOT IN ('resolved','rejected')");
    const byDay = await env.DB.prepare("SELECT substr(start_at,1,10) d, COUNT(*) n FROM calls GROUP BY d ORDER BY d DESC LIMIT 21").all();
    const conf = await env.DB.prepare("SELECT confidence, COUNT(*) n FROM turns GROUP BY confidence").all();
    return { calls: calls.n || 0, turns: turns.n || 0, recordings: recs.n || 0, missing: missing.n || 0, ratings: ratings.n || 0, issues: issues.n || 0, by_day: byDay.results || [], confidence: conf.results || [] };
  }
  let idx = []; try { idx = JSON.parse(await env.QA_DATA.get(K.idx) || "[]"); } catch (_) {}
  let turns = 0, recs = 0, missing = 0, rated = 0, conf = { certain: 0, probable: 0, uncertain: 0 }; const byDay = {};
  for (const id of idx) {
    const raw = await env.QA_DATA.get(K.call(id)); if (!raw) continue;
    const c = JSON.parse(raw);
    turns += c.turns.length; recs += c.turns.filter((t) => t.question_path).length; missing += c.turns.filter((t) => t.data_missing).length;
    c.turns.forEach((t) => { conf[t.confidence] = (conf[t.confidence] || 0) + 1; });
    const day = (c.call.start_at || "").slice(0, 10); if (day) byDay[day] = (byDay[day] || 0) + 1;
    rated += JSON.parse(await env.QA_DATA.get(K.ratings(id)) || "[]").filter((r) => !r.superseded).length;
  }
  return { calls: idx.length, turns, recordings: recs, missing, ratings: rated, issues: 0,
    by_day: Object.entries(byDay).sort((a, b) => a[0] < b[0] ? 1 : -1).slice(0, 21).map(([d, n]) => ({ d, n })),
    confidence: Object.entries(conf).map(([k, v]) => ({ confidence: k, n: v })) };
}

async function listIssues(env) {
  if (hasDB(env)) { const r = await env.DB.prepare("SELECT * FROM issues ORDER BY id DESC LIMIT 200").all(); return (r.results || []).map((i) => ({ ...i, call_ids: i.call_ids ? String(i.call_ids).split(",") : [] })); }
  return JSON.parse(await env.QA_DATA.get(K.issues) || "[]");
}
async function listFixes(env) {
  if (hasDB(env)) { const r = await env.DB.prepare("SELECT * FROM fixes ORDER BY id DESC LIMIT 200").all(); return r.results || []; }
  return JSON.parse(await env.QA_DATA.get(K.fixes) || "[]");
}
async function listJobs(env) {
  if (hasDB(env)) { const r = await env.DB.prepare("SELECT * FROM sync_jobs ORDER BY id DESC LIMIT 20").all(); return r.results || []; }
  return JSON.parse(await env.QA_DATA.get(K.jobs) || "[]");
}

/* ---------- אימות ---------- */
const enc = new TextEncoder();
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const cookieName = "qa_session";
function getCookie(req, name) {
  const c = req.headers.get("Cookie") || "";
  const m = new RegExp("(?:^|; )" + name + "=([^;]+)").exec(c);
  return m ? m[1] : null;
}
async function authed(req, env) {
  const v = getCookie(req, cookieName);
  if (!v || !v.includes(".")) return false;
  const [exp, sig] = v.split(".");
  if (Number(exp) < Date.now()) return false;
  const want = await hmac(env.SESSION_SECRET || "dev", exp);
  return sig === want;
}
async function rateLimited(env, ip) {
  const key = "login_fail:" + ip;
  const n = Number(await env.QA_DATA.get(key) || "0");
  return n >= 8;
}
async function noteFail(env, ip) {
  const key = "login_fail:" + ip;
  const n = Number(await env.QA_DATA.get(key) || "0") + 1;
  await env.QA_DATA.put(key, String(n), { expirationTtl: 900 });
}

/* ---------- API ---------- */
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

async function handleApi(req, env, url) {
  const p = url.pathname;

  if (p === "/api/me") return J({ authed: await authed(req, env) });

  if (p === "/api/login" && req.method === "POST") {
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    if (await rateLimited(env, ip)) return J({ error: "rate_limited" }, 429);
    const b = await req.json().catch(() => ({}));
    const pass = String(b.password || "");
    const ok = env.APP_PASSWORD && pass.length > 0 && (await hmac(env.SESSION_SECRET || "dev", pass)) === (await hmac(env.SESSION_SECRET || "dev", env.APP_PASSWORD));
    if (!ok) { await noteFail(env, ip); return J({ error: "bad_password" }, 401); }
    const exp = String(Date.now() + 30 * 24 * 3600e3);
    const sig = await hmac(env.SESSION_SECRET || "dev", exp);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json", "Set-Cookie": `${cookieName}=${exp}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 3600}` } });
  }

  if (p === "/api/logout") return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json", "Set-Cookie": `${cookieName}=; Path=/; HttpOnly; Secure; Max-Age=0` } });

  if (p === "/sync") {
    if (!env.SYNC_KEY || (url.searchParams.get("key") || "") !== env.SYNC_KEY) return J({ error: "forbidden" }, 403);
    return J(await runSync(env, monthsToScan(url.searchParams.get("full") === "1")));
  }

  // כל שאר נקודות הקצה דורשות התחברות
  if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401);

  if (p === "/api/stats") return J(await getStats(env));
  if (p === "/api/calls") {
    const f = { search: url.searchParams.get("search") || "", from: url.searchParams.get("from") || "", to: url.searchParams.get("to") || "", rating: url.searchParams.get("rating") || "", missing: url.searchParams.get("missing") || "" };
    const calls = await listCalls(env, f);
    return J({ calls: calls.map((c) => ({ ...c, phone: maskPhone(c.phone) })) });
  }
  if (p.startsWith("/api/calls/")) {
    const id = decodeURIComponent(p.slice("/api/calls/".length));
    const d = await getCall(env, id);
    if (!d) return J({ error: "not_found" }, 404);
    return J({ ...d, call: { ...d.call, phone: maskPhone(d.call.phone) } });
  }
  if (p === "/api/ratings" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (!b.call_id || !b.turn_seq || !b.score) return J({ error: "missing" }, 400);
    await saveRating(env, b);
    return J({ ok: true });
  }

  if (p === "/api/migrate-d1" && req.method === "POST") {
    if (!hasDB(env)) return J({ error: "no_d1_binding" }, 400);
    // סכימה
    const ddl = ["CREATE TABLE IF NOT EXISTS calls (call_id TEXT PRIMARY KEY, phone TEXT, start_at TEXT, end_at TEXT, duration_sec INTEGER, turns_count INTEGER, api_calls_count INTEGER, status TEXT DEFAULT 'new', source TEXT DEFAULT 'yemot', overall_rating REAL, synced_at TEXT)",
      "CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, seq INTEGER NOT NULL, enter_at TEXT, exit_at TEXT, duration_sec INTEGER, question_path TEXT, question_sec INTEGER, question_transcript TEXT, answer_path TEXT, answer_transcript TEXT, response_sec REAL, api_calls INTEGER, confidence TEXT, data_missing INTEGER DEFAULT 0, UNIQUE(call_id, seq))",
      "CREATE TABLE IF NOT EXISTS recordings (checksum TEXT PRIMARY KEY, call_id TEXT, turn_seq INTEGER, path TEXT, seconds INTEGER, recorded_at TEXT, owner TEXT DEFAULT 'user', available INTEGER DEFAULT 1)",
      "CREATE TABLE IF NOT EXISTS api_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT, at TEXT, extension TEXT, answer_type TEXT, audio_path TEXT, UNIQUE(call_id, at, extension))",
      "CREATE TABLE IF NOT EXISTS ratings (id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT, turn_seq INTEGER, score INTEGER, note TEXT, rated_by TEXT, rated_at TEXT, superseded INTEGER DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS issues (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, type TEXT, severity INTEGER, status TEXT DEFAULT 'new', description TEXT, evidence TEXT, call_ids TEXT, root_cause TEXT, confidence INTEGER, group_key TEXT, created_at TEXT, resolved_at TEXT)",
      "CREATE TABLE IF NOT EXISTS fixes (id INTEGER PRIMARY KEY AUTOINCREMENT, issue_id INTEGER, description TEXT, root_cause TEXT, components TEXT, proposed_change TEXT, affected_calls TEXT, tests_planned TEXT, risk TEXT, status TEXT DEFAULT 'proposed', approved_by TEXT, approved_at TEXT, previous_version TEXT, new_version TEXT, test_results TEXT, rolled_back INTEGER DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS test_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, fix_id INTEGER, started_at TEXT, finished_at TEXT, cases TEXT, passed INTEGER, failed INTEGER, regression_ok INTEGER, notes TEXT)",
      "CREATE TABLE IF NOT EXISTS prompt_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, version TEXT, hash TEXT, content TEXT, changed_at TEXT, changed_by TEXT, active INTEGER DEFAULT 0, calls_count INTEGER, notes TEXT)",
      "CREATE TABLE IF NOT EXISTS sync_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, finished_at TEXT, status TEXT, months_scanned TEXT, calls_new INTEGER, turns_new INTEGER, errors TEXT)",
      "CREATE INDEX IF NOT EXISTS idx_turns_call ON turns(call_id, seq)",
      "CREATE INDEX IF NOT EXISTS idx_apilogs_call ON api_logs(call_id, at)",
      "CREATE INDEX IF NOT EXISTS idx_calls_start ON calls(start_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_ratings_call ON ratings(call_id, turn_seq)"];
    for (const q of ddl) { try { await env.DB.prepare(q).run(); } catch (_) {} }
    // העתקת נתונים מ-KV
    let idx = []; try { idx = JSON.parse(await env.QA_DATA.get(K.idx) || "[]"); } catch (_) {}
    let calls = 0, turns = 0, ratings = 0;
    for (const id of idx) {
      const raw = await env.QA_DATA.get(K.call(id)); if (!raw) continue;
      const it = JSON.parse(raw);
      await upsertCalls(env, [it]);
      calls++; turns += (it.turns || []).length;
      const rt = JSON.parse(await env.QA_DATA.get(K.ratings(id)) || "[]");
      for (const r of rt) {
        try {
          await env.DB.prepare("INSERT INTO ratings (call_id,turn_seq,score,note,rated_at,superseded) VALUES (?,?,?,?,?,?)")
            .bind(id, r.turn_seq, r.score, r.note || "", r.rated_at || new Date().toISOString(), r.superseded ? 1 : 0).run();
          ratings++;
        } catch (_) {}
      }
    }
    const verify = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM calls) c, (SELECT COUNT(*) FROM turns) t, (SELECT COUNT(*) FROM ratings) r").first();
    return J({ ok: true, migrated: { calls, turns, ratings }, in_d1: verify });
  }
  if (p === "/api/sync-jobs") return J({ jobs: await listJobs(env) });
  if (p === "/api/sync-now" && req.method === "POST") return J(await runSync(env, monthsToScan(false)));
  if (p === "/api/issues") return J({ issues: await listIssues(env) });
  if (p === "/api/fixes") return J({ fixes: await listFixes(env) });
  if (p === "/api/export") return await exportData(env, url.searchParams.get("format") || "json");
  return J({ error: "not_found" }, 404);
}

const maskPhone = (p) => { const s = String(p || ""); return s.length >= 7 ? s.slice(0, 3) + "****" + s.slice(-2) : s; };

async function exportData(env, format) {
  let idx = [];
  if (hasDB(env)) { const r = await env.DB.prepare("SELECT call_id FROM calls ORDER BY start_at DESC").all(); idx = (r.results || []).map((x) => x.call_id); }
  else { try { idx = JSON.parse(await env.QA_DATA.get(K.idx) || "[]"); } catch (_) {} }
  const all = [];
  for (const id of idx) { const d = await getCall(env, id); if (d) all.push(d); }
  const stats = await getStats(env);
  const issues = await listIssues(env);
  if (format === "md") {
    const md = [`# דוח מערכת בקרת איכות — העוזר הקולי`, ``, `נוצר: ${new Date().toISOString()}`, ``,
      `## מצב`, `- שיחות: ${stats.calls}`, `- תורות: ${stats.turns}`, `- הקלטות שאלה מקושרות: ${stats.recordings}`,
      `- תורות עם נתון חסר: ${stats.missing}`, `- דירוגים: ${stats.ratings}`, `- תקלות פתוחות: ${stats.issues}`, ``,
      `## תקלות`, ...(issues.length ? issues.map((i) => `- [${i.status}] ${i.title} (חומרה ${i.severity || "-"})`) : ["- אין"]), ``,
      `## הערות`, `- הקלטות התשובה של העוזר נמחקות בימות ואינן זמינות בדיעבד.`, `- שיוך הקלטות מסומן ברמת ודאות.`].join("\n");
    return new Response(md, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": 'attachment; filename="voice-qa-report.md"' } });
  }
  const dump = { generated_at: new Date().toISOString(), stats, calls: all.map((d) => ({ call: { ...d.call, phone: maskPhone(d.call.phone) }, turns: d.turns, api_logs: d.api_logs, ratings: d.ratings })), issues };
  return new Response(JSON.stringify(dump, null, 1), { headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": 'attachment; filename="voice-qa-backup.json"' } });
}

/* ---------- הקלטות ---------- */
async function audio(env, url) {
  const raw = (url.searchParams.get("path") || "").replace(/^ivr2:/, "").replace(/^\/+/, "");
  if (!/^(3|9)\/r\/[A-Za-z0-9_.-]+\.wav$/.test(raw)) return J({ available: false, reason: "invalid_path" }, 400);
  const t = await ymToken(env);
  const r = await fetch(`${YM}/DownloadFile?token=${encodeURIComponent(t)}&path=${encodeURIComponent("ivr2:" + raw)}`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; voice-qa/1.1)" } });
  const ct = r.headers.get("content-type") || "";
  if (ct.includes("json") || ct.includes("text/")) return J({ available: false, reason: "file_not_found" }, 404);
  const buf = await r.arrayBuffer();
  if (buf.byteLength < 2048) return J({ available: false, reason: "empty" }, 404);
  return new Response(buf, { headers: { "Content-Type": "audio/wav", "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/audio") { if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401); return await audio(env, url); }
      if (url.pathname.startsWith("/api/") || url.pathname === "/sync") return await handleApi(req, env, url);
      if (url.pathname === "/assets/app.css") return new Response(CSS, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
      if (url.pathname === "/healthz") return J({ ok: true, db: hasDB(env) });
      return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } });
    } catch (e) { return J({ error: "server_error" }, 500); }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(runSync(env, monthsToScan(false))); },
};

const HTML = __HTML__;
const CSS = __CSS__;
