/* voice-qa — מערכת בקרת איכות לעוזר הקולי. Worker + D1 (או KV כגיבוי). */
const YM = "https://www.call2all.co.il/ym/api";
const VERSION = "1.3.0";

/* לכידת אודיו ותמלולים — מודול נפרד שמצורף ל-worker בזמן build */
const AUD = (cid, seq, kind) => `audio:${cid}:${seq}:${kind}`;
const AUDOK = (cid, seq, kind) => `audio:${cid}:${seq}:${kind}:ok`;
const TRK = (cid, seq, kind) => `tr:${cid}:${seq}:${kind}`;
function localIso() {
  const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date());
  return parts.replace(" ", "T");
}
const START_KEY = "collection:start";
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
  const hbRaw = Number((await env.QA_DATA.get("meta:hb_sync")) || "0");
  const lastMs = hbRaw || (last ? Date.parse(last.finished_at || last.started_at || "") : NaN);
  const ageSec = isNaN(lastMs) ? null : Math.round((Date.now() - lastMs) / 1000);
  checks.sync = { ok: ageSec != null && ageSec < 1500, last_at: (hbRaw ? new Date(hbRaw).toISOString() : (last ? (last.finished_at || last.started_at) : null)), age_sec: ageSec, status: last ? last.status : null, errors: last ? last.errors : "" };
  let _sumPre = []; try { _sumPre = await loadSummary(env); } catch (_) {}
  const _startPre = await getStart(env);
  const cur_turns = (_startPre ? _sumPre.filter((c) => (c.start_at || "") >= _startPre) : _sumPre).reduce((a, c) => a + (c.turns_count || 0), 0);
  const capAt = await env.QA_DATA.get("meta:lastcapture");
  const capMs = capAt ? Date.parse(capAt) : NaN;
  checks.capture = { ok: (!isNaN(capMs) && (Date.now() - capMs) < 86400000) || (cur_turns === 0), last_at: capAt || null, age_sec: isNaN(capMs) ? null : Math.round((Date.now() - capMs) / 1000) };
  let sum = [];
  try { sum = await loadSummary(env); } catch (_) {}
  const startAt = await getStart(env);
  const cur = startAt ? sum.filter((c) => (c.start_at || "") >= startAt) : sum;
  checks.collection = { start: startAt, current_calls: cur.length, current_turns: cur.reduce((a, c) => a + (c.turns_count || 0), 0), archive_calls: sum.length - cur.length };
  checks.storage = { calls: sum.length, turns: sum.reduce((a, c) => a + (c.turns_count || 0), 0), audio_saved: sum.reduce((a, c) => a + (c.q_count || 0), 0), transcriptions: sum.reduce((a, c) => a + (c.t_count || 0), 0) };
  const degraded = Object.keys(checks).filter((k) => checks[k] && checks[k].ok === false);
  for (const k in checks) checks[k].status = checks[k].ok === true ? "ok" : checks[k].ok === false ? "fail" : "unknown";
  const core = ["worker", "kv", "sync"];
  const hardFail = core.some((k) => checks[k] && checks[k].ok === false);
  const overall = hardFail ? "fail" : degraded.length ? "warn" : "ok";
  return { ok: overall !== "fail", status: overall, degraded, checks, at: new Date().toISOString() };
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


async function getStart(env) {
  return (await env.QA_DATA.get(START_KEY)) || "";
}

async function ymBin(env, path) {
  const t = await ymToken(env);
  const r = await fetch(`${YM}/DownloadFile?token=${encodeURIComponent(t)}&path=${encodeURIComponent(path)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; voice-qa/1.0)" },
  });
  if (!r.ok) return null;
  const ct = r.headers.get("content-type") || "";
  if (ct.includes("json")) return null;
  const b = await r.arrayBuffer();
  if (!b || b.byteLength < 1000) return null;
  const s = new Uint8Array(b.slice(0, 4));
  if (!(s[0] === 82 && s[1] === 73 && s[2] === 70 && s[3] === 70)) return null;
  return b;
}

function b64(buf) {
  const u = new Uint8Array(buf);
  let out = "";
  const CH = 8192;
  for (let i = 0; i < u.length; i += CH) out += String.fromCharCode.apply(null, u.subarray(i, i + CH));
  return btoa(out);
}

async function transcribeBuf(env, buf) {
  if (!env.AI) return null;
  try {
    const res = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64(buf) });
    const t = (res && (res.text || res.transcription)) || "";
    return t ? String(t).trim() : null;
  } catch (e) {
    try {
      const res2 = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: [...new Uint8Array(buf)] });
      const t2 = (res2 && (res2.text || res2.transcription)) || "";
      return t2 ? String(t2).trim() : null;
    } catch (e2) {
      return null;
    }
  }
}

/* מאתר קובץ תשובה ב-9/r לפי חותמת הזמן המוטבעת בשם (epoch ms) */
function answerCandidates(files, fromMs, toMs) {
  const out = [];
  for (const f of files) {
    const n = String(f.name || "");
    if (!n.endsWith(".wav")) continue;
    const m = /^(\d{13})_/.exec(n);
    if (!m) continue;
    const ts = Number(m[1]);
    if (ts >= fromMs && ts <= toMs) out.push({ name: n, ts, size: f.size });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

async function dirCache(env, path, ttlSec) {
  const k = "dircache:" + path;
  try {
    const c = JSON.parse((await env.QA_DATA.get(k)) || "null");
    if (c && Date.now() - c.at < ttlSec * 1000) return c.files;
  } catch (e) {}
  const t = await ymToken(env);
  const r = await fetch(`${YM}/GetIVR2Dir?token=${encodeURIComponent(t)}&path=${encodeURIComponent(path)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; voice-qa/1.0)" },
  });
  const d = await r.json().catch(() => ({}));
  const files = Array.isArray(d.files) ? d.files : [];
  await env.QA_DATA.put(k, JSON.stringify({ at: Date.now(), files }), { expirationTtl: 600 });
  return files;
}

/* לכידת אודיו לכל תור חדש + תמלול. מחזיר סיכום */
async function captureTurns(env, items, budget, force) {
  let saved = 0, failed = 0, transcribed = 0, left = budget || 12;
  if (!items.length) return { saved, failed, transcribed };
  await beat(env, "capture");
  const ansFiles = await dirCache(env, "ivr2:9/r", 300).catch(() => []);
  for (const it of items) {
    const cid = it.call.call_id;
    for (const t of it.turns) {
      if (left <= 0) return { saved, failed, transcribed };
      const norm = (p) => { let x = String(p).replace(/^\/+/, ""); if (!/\.[a-z0-9]{2,4}$/i.test(x)) x += ".wav"; return "ivr2:" + x; };
      const qPath = t.question_path ? norm(t.question_path) : null;
      const aPath = t.answer_path ? norm(t.answer_path) : null;

      if (qPath && (force || (!(await env.QA_DATA.get(AUD(cid, t.seq, "q"))) && !(await env.QA_DATA.get(AUDOK(cid, t.seq, "q")))))) {
        const b = await ymBin(env, qPath);
        if (b) {
          await env.QA_DATA.put(AUD(cid, t.seq, "q"), b);
          await env.QA_DATA.put(AUDOK(cid, t.seq, "q"), "1", { expirationTtl: 2592000 });
          saved++; left--;
          const tx = await transcribeBuf(env, b);
          if (tx) { await env.QA_DATA.put(TRK(cid, t.seq, "q"), tx); transcribed++; }
        } else { await env.QA_DATA.put(AUDOK(cid, t.seq, "q"), "0", { expirationTtl: 3600 }); failed++; left--; }
      }

      if (aPath && (force || (!(await env.QA_DATA.get(AUD(cid, t.seq, "a"))) && !(await env.QA_DATA.get(AUDOK(cid, t.seq, "a")))))) {
        const b = await ymBin(env, aPath);
        if (b) {
          await env.QA_DATA.put(AUD(cid, t.seq, "a"), b);
          await env.QA_DATA.put(AUDOK(cid, t.seq, "a"), "1", { expirationTtl: 2592000 });
          saved++; left--;
          const tx = await transcribeBuf(env, b);
          if (tx) { await env.QA_DATA.put(TRK(cid, t.seq, "a"), tx); transcribed++; }
        } else { await env.QA_DATA.put(AUDOK(cid, t.seq, "a"), "0", { expirationTtl: 3600 }); failed++; left--; }
      }
    }
  }
  if (saved > 0) { try { await env.QA_DATA.put("meta:lastcapture", new Date().toISOString()); } catch (_) {} }
  return { saved, failed, transcribed };
}

/* משלים נתיב תשובה חסר לפי חותמות זמן (fallback כשה-LogApi לא מכיל את הקריאה) */
async function fillAnswerPaths(env, items) {
  const missing = items.filter((it) => it.turns.some((t) => !t.answer_path));
  if (!missing.length) return 0;
  const files = await dirCache(env, "ivr2:9/r", 300).catch(() => []);
  let filled = 0;
  for (const it of missing) {
    for (const t of it.turns) {
      if (t.answer_path) continue;
      const from = new Date(t.enter_at).getTime() - 3000;
      const to = new Date(t.exit_at || t.enter_at).getTime() + 90000;
      const cand = answerCandidates(files, from, to);
      if (cand.length) { t.answer_path = "9/r/" + cand[0].name; filled++; }
    }
  }
  return filled;
}

async function turnState(env, cid, seq) {
  let st = null;
  try { st = JSON.parse((await env.QA_DATA.get("tstate:" + cid)) || "null"); } catch (_) {}
  if (st && st[seq]) return { q: st[seq].q || "pending", a: st[seq].a || "pending" };
  const q = await env.QA_DATA.get(AUDOK(cid, seq, "q"));
  const a = await env.QA_DATA.get(AUDOK(cid, seq, "a"));
  return { q: q === "1" ? "saved" : q === "0" ? "failed" : "pending", a: a === "1" ? "saved" : a === "0" ? "failed" : "pending" };
}

const IMP = { pending: "imp:pending", items: "imp:items", issues: "imp:issues", props: "imp:props", log: "imp:log" };
const IMP_MAX_ITEMS = 120;
async function impGet(env, key, dflt) {
  try { const v = await env.QA_DATA.get(key); return v ? JSON.parse(v) : dflt; } catch (_) { return dflt; }
}
async function impPut(env, key, val) { try { await env.QA_DATA.put(key, JSON.stringify(val)); } catch (_) {} }
async function queueFeedback(env, callId, turnSeq, score, note) {
  try {
    const items = await impGet(env, IMP.items, []);
    const id = callId + ":" + turnSeq;
    const prev = items.find((x) => x.id === id);
    const version = prev ? (prev.version || 1) + 1 : 1;
    const rec = { id, call_id: callId, turn_seq: turnSeq, score, note: String(note || "").slice(0, 800), at: new Date().toISOString(), version, status: "pending", analysis_id: null };
    const rest = items.filter((x) => x.id !== id);
    rest.unshift(rec);
    await impPut(env, IMP.items, rest.slice(0, IMP_MAX_ITEMS));
    return rec;
  } catch (_) { return null; }
}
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
    // שיוך תשובות לפי זמן סיום ההקלטה: תשובה עונה לשאלה רק אם נוצרה אחרי שההקלטה הסתיימה
    const usedApi = new Set();
    const greetFile = (await env.QA_DATA.get("greet:file").catch(() => null)) || "";
    const sysEvents = [];
    const turns = c.entries.map((e, i) => {
      let q = null, best = null;
      const lo = new Date(e.enter).getTime() - 5000, hi = new Date(e.exit || e.enter).getTime() + 120000;
      for (const r of pool) {
        if (used.has(r.num)) continue;
        const t = new Date(r.at).getTime();
        if (t >= lo && t <= hi && (!best || e.enter > best)) { best = e.enter; q = r; }
      }
      if (q) used.add(q.num);
      const exitMs = new Date(e.exit || e.enter).getTime();
      const cand = apis.filter((a) => !usedApi.has(a) && new Date(a.at).getTime() >= exitMs - 1000 && new Date(a.at).getTime() <= exitMs + 180000);
      const ans = cand[0] || null;
      if (ans) usedApi.add(ans);
      const am = ans && /id_list_message\^f-([^&*]+)/.exec(ans.ans);
      const tail = q ? Math.round((new Date(q.at) - new Date(e.exit || e.enter)) / 1000) : null;
      return {
        seq: i + 1, enter_at: e.enter, exit_at: e.exit || null, duration_sec: e.sec,
        question_path: q ? `3/r/${String(q.num).padStart(3, "0")}.wav` : null,
        question_sec: q ? q.sec : null, answer_path: am ? am[1] : null,
        answer_at: ans ? ans.at : null,
        response_sec: ans ? Math.round((new Date(ans.at).getTime() - exitMs) / 1000) : null,
        api_calls: cand.length,
        confidence: !q ? "uncertain" : (tail !== null && tail <= 10 ? "certain" : tail <= 120 ? "probable" : "uncertain"),
        data_missing: (q && am) ? 0 : 1,
      };
    });
    // תורות בלי הקלטה ובלי תשובה אינן תור — נרשמות כאירוע מערכת
    const realTurns = [];
    for (const t of turns) {
      if (!t.question_path && !t.answer_path) {
        sysEvents.push({ kind: "no_audio", at: t.enter_at, audio_path: null, text: "כניסה ללא הקלטה וללא תשובה" });
        continue;
      }
      t.seq = realTurns.length + 1;
      realTurns.push(t);
    }
    turns.length = 0;
    turns.push(...realTurns);

    // קלט שנקטע: התור האחרון בלי תשובה, לא נשלח לקריאת API, והשיחה הסתיימה מיד אחריו
    const lastExitMs = Math.max(...c.entries.map((e) => new Date(e.exit || e.enter).getTime()));
    const interrupted = [];
    const keptTurns = [];
    for (const t of turns) {
      const exitMs = new Date(t.exit_at || t.enter_at).getTime();
      const apiAfter = apis.some((a) => new Date(a.at).getTime() > exitMs + 1000);
      const isLast = Math.abs(lastExitMs - exitMs) < 3000;
      if (!t.answer_path && !apiAfter && isLast) {
        interrupted.push({ kind: "interrupted_input", at: t.exit_at || t.enter_at, audio_path: t.question_path || null, reason: "hangup_during_recording" });
        continue;
      }
      keptTurns.push(t);
    }
    keptTurns.forEach((t, i) => { t.seq = i + 1; });
    turns.length = 0; turns.push(...keptTurns);
    for (const ev of interrupted) sysEvents.push(ev);

    // תשובות שלא שויכו לאף שאלה — הודעות מערכת (פתיח/ביקשו שוב וכו')
    const firstExit = c.entries.length ? new Date(c.entries[0].exit || c.entries[0].enter).getTime() : 0;
    for (const a of apis) {
      if (usedApi.has(a)) continue;
      const am = /id_list_message\^f-([^&*]+)/.exec(a.ans);
      const file = am ? am[1] : null;
      const kind = (!firstExit || new Date(a.at).getTime() < firstExit) ? "greeting" : (file && file === greetFile ? "greeting" : "system");
      sysEvents.push({ kind, at: a.at, audio_path: file, text: a.ans.slice(0, 120) });
    }
    out.push({
      call: { call_id: cid, phone: c.phone, start_at: c.start, end_at: last.exit || null, duration_sec: last.exit ? secs(c.start, last.exit) : 0, turns_count: turns.length, api_calls_count: apis.length, status: "new", source: "yemot" },
      turns,
      system: sysEvents,
      api_logs: apis.map((a) => { const am = /id_list_message\^f-([^&*]+)/.exec(a.ans); return { at: a.at, extension: a.ext, answer_type: a.ans.includes("id_list_message") ? "audio" : a.ans.includes("hangup") ? "hangup" : "other", audio_path: am ? am[1] : null }; }),
    });
  }
  return out;
}
function monthsToScan(full) {
  const now = new Date(), out = [], n = full ? 14 : 1;
  for (let i = 0; i < n; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`); }
  return out;
}

/* ---------- שכבת אחסון: D1 או KV ---------- */
const hasDB = (env) => !!env.DB;

/* ===== שכבת נתונים מהירה: אינדקס סיכום אחד + מטמון ===== */
const SUM_KEY = "calls:summary";
let MEM = { at: 0, data: null };

async function loadSummary(env, force) {
  const now = Date.now();
  if (!force && MEM.data && now - MEM.at < 20000) return MEM.data;
  let s = [];
  try { s = JSON.parse((await env.QA_DATA.get(SUM_KEY)) || "[]"); } catch (_) { s = []; }
  if (!Array.isArray(s)) s = [];
  MEM = { at: now, data: s };
  return s;
}
async function saveSummary(env, s) {
  MEM = { at: Date.now(), data: s };
  await env.QA_DATA.put(SUM_KEY, JSON.stringify(s));
}

const FLAGS = {
  no_answer_audio: { label: "אין אודיו לתשובת העוזר", severity: "high", w: 3 },
  no_question_audio: { label: "אין הקלטת שאלה", severity: "mid", w: 2 },
  no_api_call: { label: "לא בוצעה קריאת API בתור", severity: "high", w: 3 },
  slow_response: { label: "זמן תגובה חריג", severity: "mid", w: 2 },
  api_error: { label: "שגיאת API בשיחה", severity: "high", w: 3 },
  no_rating: { label: "טרם דורגה", severity: "low", w: 1 },
  low_rating: { label: "דירוג נמוך", severity: "high", w: 3 },
  empty_answer: { label: "תשובה קצרה באופן חריג", severity: "mid", w: 2 }
};

function summarize(it, prev) {
  const c = it.call || {};
  const turns = it.turns || [];
  const apis = it.api_logs || [];
  const hasQ = turns.some((t) => t.question_path);
  const hasA = turns.some((t) => t.answer_path);
  const resp = turns.map((t) => t.response_sec).filter((v) => v != null && v > 0);
  const avgResp = resp.length ? Math.round(resp.reduce((a, b) => a + b, 0) / resp.length) : null;
  const apiErr = turns.filter((t) => (t.api_calls || 0) === 0).length;
  const flags = [];
  if (!hasA) flags.push("no_answer_audio");
  if (!hasQ) flags.push("no_question_audio");
  if (turns.length > 0 && apiErr === turns.length) flags.push("no_api_call");
  if (avgResp != null && avgResp > 12) flags.push("slow_response");
  if ((prev && prev.api_error) || apis.some((a) => a.answer_type === "error")) flags.push("api_error");
  const rating = prev && prev.avg_rating != null ? prev.avg_rating : null;
  const rcount = prev && prev.rating_count ? prev.rating_count : 0;
  if (rating == null) flags.push("no_rating");
  else if (rating < 2.5) flags.push("low_rating");
  const score = flags.reduce((s, f) => s + ((FLAGS[f] || {}).w || 1), 0);
  return {
    call_id: c.call_id, phone: c.phone, start_at: c.start_at, end_at: c.end_at,
    duration_sec: c.duration_sec, turns_count: turns.length, api_calls_count: apis.length,
    status: (prev && prev.status) || c.status || "new",
    avg_rating: rating, rating_count: rcount, avg_response: avgResp,
    has_q_audio: hasQ, has_a_audio: hasA,
    q_count: turns.filter((t) => t.question_path).length,
    a_count: turns.filter((t) => t.answer_path).length,
    missing: turns.filter((t) => t.data_missing).length,
    flags, suspicion: score
  };
}

function buildAutoIssues(sum, startAt) {
  const groups = {};
  const scoped = startAt ? sum.filter((c) => String(c.start_at || "") >= startAt) : sum;
  for (const c of scoped) {
    for (const f of c.flags || []) {
      if (f === "no_rating") continue;
      (groups[f] = groups[f] || []).push(c);
    }
  }
  return Object.entries(groups).map(([sig, arr]) => ({
    signature: sig,
    title: (FLAGS[sig] || {}).label || sig,
    severity: (FLAGS[sig] || {}).severity || "low",
    count: arr.length,
    calls: arr.slice(0, 5).map((c) => c.call_id),
    last_at: arr.map((c) => c.start_at).sort().pop() || null,
    updated_at: new Date().toISOString()
  })).sort((a, b) => b.count - a.count);
}

async function rebuildSummary(env) {
  let idx = [];
  try { idx = JSON.parse((await env.QA_DATA.get(K.idx)) || "[]"); } catch (_) { idx = []; }
  const prevList = await loadSummary(env, true);
  const prevMap = new Map(prevList.map((p) => [p.call_id, p]));
  const sum = [];
  for (const id of idx) {
    const raw = await env.QA_DATA.get(K.call(id));
    if (!raw) continue;
    let it; try { it = JSON.parse(raw); } catch (_) { continue; }
    let live = [];
    try { live = JSON.parse((await env.QA_DATA.get(K.ratings(id))) || "[]").filter((r) => !r.superseded); } catch (_) { live = []; }
    const prev = prevMap.get(id) || {};
    const merged = { ...prev };
    if (live.length) { merged.avg_rating = live.reduce((a, r) => a + r.score, 0) / live.length; merged.rating_count = live.length; }
    else { merged.avg_rating = null; merged.rating_count = 0; }
    sum.push(summarize(it, merged));
  }
  sum.sort((a, b) => (a.start_at < b.start_at ? 1 : -1));
  await saveSummary(env, sum);
  await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(sum, await getStart(env))));
  return sum;
}

async function upsertCalls(env, items) {
  let added = 0, turnsAdded = 0, capStat = null;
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
  try { idx = JSON.parse((await env.QA_DATA.get(K.idx)) || "[]"); } catch (_) { idx = []; }
  const known = new Set(idx);
  const sum0 = await loadSummary(env);
  const byId = new Map(sum0.map((x) => [x.call_id, x]));
  const changed = [];
  for (const it of items) {
    const id = it.call.call_id;
    const prev = byId.get(id);
    if (known.has(id) && prev && Number(prev.turns_count) === (it.turns || []).length) continue;
    await env.QA_DATA.put(K.call(id), JSON.stringify(it));
    if (!known.has(id)) { known.add(id); idx.push(id); added++; }
    turnsAdded += it.turns.length;
    changed.push(it);
  }
  if (changed.length) {
    idx.sort((a, b) => (a < b ? 1 : -1));
    await env.QA_DATA.put(K.idx, JSON.stringify(idx));
    const sum = await loadSummary(env, true);
    const map = new Map(sum.map((s) => [s.call_id, s]));
    for (const it of changed) map.set(it.call.call_id, summarize(it, map.get(it.call.call_id)));
    const out = [...map.values()].sort((a, b) => (a.start_at < b.start_at ? 1 : -1));
    await saveSummary(env, out);
    await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(out, await getStart(env))));
  }
  return { added, turnsAdded };
}

async function beat(env, kind) {
  try {
    const key = "meta:hb_" + kind;
    const prev = Number((await env.QA_DATA.get(key)) || "0");
    const now = Date.now();
    if (now - prev > 540000) await env.QA_DATA.put(key, String(now));
  } catch (_) {}
}

async function runSync(env, months) {
  const started = new Date().toISOString(), errors = [];
  await beat(env, "sync");
  let added = 0, turnsAdded = 0, capStat = null;
  for (const ym of months) {
    try {
      const built = await buildMonth(env, ym, errors);
      const r = await upsertCalls(env, built);
      added += r.added; turnsAdded += r.turnsAdded;
      const cstart = await getStart(env);
      const fresh = built.filter((it) => !cstart || (it.call.start_at || '') >= cstart);
      if (fresh.length) {
        try {
          const filled = await fillAnswerPaths(env, fresh);
          const capRes = await captureTurns(env, fresh, 14);
          capStat = { filled, ...capRes };
        } catch (e) { errors.push("capture:" + String(e.message || e).slice(0, 40)); }
      }
    } catch (e) { errors.push("month:" + ym + ":" + String(e.message || e).slice(0, 40)); }
  }
  let hq = null;
  try { hq = await processHangupQueue(env, 5); } catch (_) {}
  const job = { started_at: started, finished_at: new Date().toISOString(), status: errors.length ? "partial" : "ok", months_scanned: months.join(","), calls_new: added, turns_new: turnsAdded, errors: errors.slice(0, 4).join(" | ") };
  if (added > 0 || turnsAdded > 0 || errors.length) await saveJob(env, job);
  return { ok: true, ...job, capture: capStat, hangup_queue: hq };
}
async function saveJob(env, job) {
  if (hasDB(env)) {
    await env.DB.prepare(`INSERT INTO sync_jobs (started_at,finished_at,status,months_scanned,calls_new,turns_new,errors) VALUES (?,?,?,?,?,?,?)`)
      .bind(job.started_at, job.finished_at, job.status, job.months_scanned, job.calls_new, job.turns_new, job.errors || "").run(); return;
  }
  let jobs = [];
  try { jobs = JSON.parse((await env.QA_DATA.get(K.jobs)) || "[]"); } catch (_) { jobs = []; }
  jobs.unshift(job);
  await env.QA_DATA.put(K.jobs, JSON.stringify(jobs.slice(0, 20)));
}

/* ---------- שאילתות מהירות ---------- */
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
    return { calls: out, total: out.length };
  }
  let sum = await loadSummary(env);
  if (!sum.length) sum = await rebuildSummary(env);
  let out = sum;
  const startAt = await getStart(env);
  if (startAt && f.archive !== "1") out = out.filter((c) => (c.start_at || "") >= startAt);
  if (startAt && f.archive === "1") out = out.filter((c) => (c.start_at || "") < startAt);
  if (f.search) { const q = f.search.toLowerCase(); out = out.filter((c) => (c.call_id || "").toLowerCase().includes(q) || (c.phone || "").includes(q)); }
  if (f.from) out = out.filter((c) => (c.start_at || "") >= f.from);
  if (f.to) out = out.filter((c) => (c.start_at || "") <= f.to + "T23:59:59");
  if (f.missing === "1") out = out.filter((c) => c.missing > 0);
  if (f.suspicious === "1") out = out.filter((c) => c.suspicion >= 3);
  if (f.rating) out = out.filter((c) => { const v = c.avg_rating; return f.rating === "none" ? v == null : f.rating === "high" ? v >= 3.5 : f.rating === "mid" ? (v >= 2.5 && v < 3.5) : (v != null && v < 2.5); });
  const total = out.length;
  const off = Math.max(0, parseInt(f.offset || "0", 10) || 0);
  const lim = Math.min(200, Math.max(1, parseInt(f.limit || "25", 10) || 25));
  return { calls: out.slice(off, off + lim), total, offset: off, limit: lim };
}

async function asrOf(env, cid, seq) {
  try {
    const [raw, fixed] = await Promise.all([
      env.QA_DATA.get("asr:" + cid + ":" + seq + ":raw"),
      env.QA_DATA.get("asr:" + cid + ":" + seq + ":fixed"),
    ]);
    if (!raw && !fixed) return null;
    return { raw: raw || "", fixed: fixed || raw || "", corrected: !!(raw && fixed && raw !== fixed) };
  } catch (_) { return null; }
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
  d.ratings = JSON.parse((await env.QA_DATA.get(K.ratings(id))) || "[]");
  for (const t of (d.turns || [])) {
    const st = await turnState(env, id, t.seq);
    t.q_state = st.q; t.a_state = st.a;
    t.question_transcript = await env.QA_DATA.get(TRK(id, t.seq, "q"));
    t.answer_transcript = await env.QA_DATA.get(TRK(id, t.seq, "a"));
  }
  const sum = await loadSummary(env);
  const s = sum.find((x) => x.call_id === id);
  if (s) { d.call.avg_rating = s.avg_rating; d.call.avg_response = s.avg_response; d.call.suspicion = s.suspicion; d.call.flags = s.flags; }
  return d;
}

async function saveRating(env, b) {
  const at = new Date().toISOString();
  const score = Number(b.score);
  if (hasDB(env)) {
    await env.DB.prepare("UPDATE ratings SET superseded=1 WHERE call_id=? AND turn_seq=? AND superseded=0").bind(b.call_id, b.turn_seq).run();
    await env.DB.prepare("INSERT INTO ratings (call_id,turn_seq,score,note,rated_at,superseded) VALUES (?,?,?,?,?,0)").bind(b.call_id, b.turn_seq, score, b.note || "", at).run();
    const avg = await env.DB.prepare("SELECT AVG(score) a FROM ratings WHERE call_id=? AND superseded=0").bind(b.call_id).first();
    await env.DB.prepare("UPDATE calls SET overall_rating=? WHERE call_id=?").bind(avg?.a ?? null, b.call_id).run();
    return true;
  }
  let rt = [];
  try { rt = JSON.parse((await env.QA_DATA.get(K.ratings(b.call_id))) || "[]"); } catch (_) { rt = []; }
  rt.forEach((r) => { if (r.turn_seq === b.turn_seq && !r.superseded) r.superseded = 1; });
  rt.push({ turn_seq: Number(b.turn_seq), score, note: b.note || "", rated_at: at, superseded: 0 });
  await env.QA_DATA.put(K.ratings(b.call_id), JSON.stringify(rt));
  try { await queueFeedback(env, b.call_id, b.turn_seq, score, b.note); } catch (_) {}
  const live = rt.filter((r) => !r.superseded);
  const sum = await loadSummary(env, true);
  const i = sum.findIndex((x) => x.call_id === b.call_id);
  if (i >= 0) {
    sum[i].avg_rating = live.length ? live.reduce((s, r) => s + r.score, 0) / live.length : null;
    sum[i].rating_count = live.length;
    sum[i].flags = (sum[i].flags || []).filter((f) => f !== "no_rating" && f !== "low_rating");
    if (sum[i].avg_rating == null) sum[i].flags.push("no_rating");
    else if (sum[i].avg_rating < 2.5) sum[i].flags.push("low_rating");
    sum[i].suspicion = sum[i].flags.reduce((s, f) => s + ((FLAGS[f] || {}).w || 1), 0);
    await saveSummary(env, sum);
    await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(sum, await getStart(env))));
  }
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
  let sum = await loadSummary(env);
  if (!sum.length) sum = await rebuildSummary(env);
  const startAt = await getStart(env);
  const allSum = sum;
  sum = startAt ? sum.filter((c) => (c.start_at || "") >= startAt) : sum;
  const archiveCalls = startAt ? allSum.filter((c) => (c.start_at || "") < startAt).length : 0;
  const turns = sum.reduce((s, c) => s + (c.turns_count || 0), 0);
  const recs = sum.reduce((a, c) => a + (c.q_count || 0), 0);
  const missing = sum.reduce((s, c) => s + (c.missing || 0), 0);
  const rated = sum.filter((c) => c.avg_rating != null).length;
  const suspicious = sum.filter((c) => (c.suspicion || 0) >= 3).length;
  const lowRated = sum.filter((c) => c.avg_rating != null && c.avg_rating < 2.5).length;
  const byDay = {};
  for (const c of sum) { const d = (c.start_at || "").slice(0, 10); if (d) byDay[d] = (byDay[d] || 0) + 1; }
  const by_day = Object.entries(byDay).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 21).map(([d, n]) => ({ d, n }));
  const avgResp = (() => { const v = sum.map((c) => c.avg_response).filter((x) => x != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; })();
  let issues = 0;
  try { issues = JSON.parse((await env.QA_DATA.get("issues:auto")) || "[]").length; } catch (_) { issues = 0; }
  return { calls: sum.length, turns, recordings: recs, missing, ratings: rated, issues, suspicious, low_rated: lowRated, avg_response: avgResp, by_day, confidence: [], archive_calls: archiveCalls, collection_start: startAt };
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


/* ---------- תקלות, תיקונים, בדיקות, גרסאות ---------- */
async function kvList(env, key) {
  try { const v = JSON.parse((await env.QA_DATA.get(key)) || "[]"); return Array.isArray(v) ? v : []; } catch (_) { return []; }
}
async function kvSave(env, key, arr) { await env.QA_DATA.put(key, JSON.stringify(arr.slice(0, 500))); }

async function createIssue(env, b) {
  const list = await kvList(env, K.issues);
  const issue = {
    id: "iss_" + Date.now().toString(36),
    title: String(b.title || "").slice(0, 120),
    type: b.type || "quality", severity: Number(b.severity || 2),
    status: "new", description: String(b.description || "").slice(0, 1000),
    root_cause: "", confidence: null,
    signature: b.signature || "",
    call_ids: Array.isArray(b.call_ids) ? b.call_ids.slice(0, 50) : [],
    created_at: new Date().toISOString(), updated_at: new Date().toISOString()
  };
  list.unshift(issue); await kvSave(env, K.issues, list); return issue;
}
async function updateIssue(env, id, b) {
  const list = await kvList(env, K.issues);
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return null;
  const allowed = ["status", "root_cause", "confidence", "severity", "title", "description", "type"];
  for (const k of allowed) if (b[k] !== undefined) list[i][k] = b[k];
  list[i].updated_at = new Date().toISOString();
  await kvSave(env, K.issues, list);
  return list[i];
}
async function createFix(env, b) {
  const list = await kvList(env, K.fixes);
  const fix = {
    id: "fix_" + Date.now().toString(36),
    issue_id: b.issue_id || null,
    description: String(b.description || "").slice(0, 500),
    root_cause: String(b.root_cause || "").slice(0, 1000),
    components: String(b.components || "").slice(0, 300),
    proposed_change: String(b.proposed_change || "").slice(0, 2000),
    risk: String(b.risk || "").slice(0, 500),
    status: "proposed",
    previous_version: b.previous_version || "", new_version: "",
    test_results: "", rolled_back: 0,
    history: [{ at: new Date().toISOString(), status: "proposed", note: "הוצע תיקון" }],
    created_at: new Date().toISOString(), updated_at: new Date().toISOString()
  };
  list.unshift(fix); await kvSave(env, K.fixes, list); return fix;
}
async function updateFix(env, id, b) {
  const list = await kvList(env, K.fixes);
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return null;
  const f = list[i];
  if (b.status && b.status !== f.status) {
    f.history = f.history || [];
    f.history.push({ at: new Date().toISOString(), status: b.status, note: b.note || "" });
    f.status = b.status;
    if (b.status === "rolled_back") f.rolled_back = 1;
  }
  for (const k of ["description", "root_cause", "components", "proposed_change", "risk", "test_results", "new_version", "previous_version"]) {
    if (b[k] !== undefined) f[k] = b[k];
  }
  f.updated_at = new Date().toISOString();
  await kvSave(env, K.fixes, list);
  return f;
}
async function createTestRun(env, b) {
  const list = await kvList(env, "testruns:list");
  const run = {
    id: "tr_" + Date.now().toString(36),
    fix_id: b.fix_id || null, cases: String(b.cases || "").slice(0, 1000),
    passed: Number(b.passed || 0), failed: Number(b.failed || 0),
    regression_ok: b.regression_ok ? 1 : 0, notes: String(b.notes || "").slice(0, 1000),
    at: new Date().toISOString()
  };
  list.unshift(run); await kvSave(env, "testruns:list", list); return run;
}
async function issueDetail(env, id) {
  const auto = JSON.parse((await env.QA_DATA.get("issues:auto")) || "[]");
  const manual = await kvList(env, K.issues);
  const fixes = await kvList(env, K.fixes);
  const runs = await kvList(env, "testruns:list");
  const autoIssue = auto.find((a) => a.signature === id || ("auto_" + a.signature) === id);
  const manualIssue = manual.find((m) => m.id === id);
  const issue = autoIssue ? { ...autoIssue, id: "auto_" + autoIssue.signature, manual: false } : manualIssue;
  if (!issue) return null;
  const startAt = await getStart(env);
  const allSum = await loadSummary(env);
  const sum = startAt ? allSum.filter((c) => String(c.start_at || "") >= startAt) : allSum;
  let calls = [];
  if (autoIssue) calls = sum.filter((c) => (c.flags || []).includes(autoIssue.signature)).slice(0, 40);
  else if (manualIssue && manualIssue.call_ids.length) calls = sum.filter((c) => manualIssue.call_ids.includes(c.call_id));
  const relatedFixes = fixes.filter((f) => f.issue_id === issue.id);
  const relatedRuns = runs.filter((r) => relatedFixes.some((f) => f.id === r.fix_id));
  return { issue, calls, fixes: relatedFixes, testruns: relatedRuns, total_calls: autoIssue ? autoIssue.count : calls.length };
}




/* ---------- מרכז שיפור: בניית הקשר וניתוח ---------- */
function impTrim(x, n) { const t = String(x == null ? "" : x).replace(/[\u0000-\u001f]/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; }
async function impContext(env, fb) {
  const raw = await env.QA_DATA.get(K.call(fb.call_id));
  const d = raw ? JSON.parse(raw) : null;
  if (!d) return { missing: true, call_id: fb.call_id };
  const t = (d.turns || []).find((x) => Number(x.seq) === Number(fb.turn_seq)) || null;
  const q = t ? (await env.QA_DATA.get(TRK(fb.call_id, t.seq, "q")).catch(() => null)) : null;
  const a = t ? (await env.QA_DATA.get(TRK(fb.call_id, t.seq, "a")).catch(() => null)) : null;
  const asr = await impGet(env, "asr:" + fb.call_id + ":" + fb.turn_seq, null).catch(() => null);
  return {
    call_id: fb.call_id,
    turn_seq: fb.turn_seq,
    score: fb.score,
    note: fb.note,
    call_start: d.start_at,
    turn: t ? { seq: t.seq, enter_at: t.enter_at, exit_at: t.exit_at, question_sec: t.question_sec, response_sec: t.response_sec, question_path: t.question_path, answer_path: t.answer_path } : null,
    question_text: impTrim(q || (asr && asr.raw) || "", 400),
    answer_text: impTrim(a || "", 400),
    asr_raw: asr ? impTrim(asr.raw, 300) : null,
    asr_corrected: asr ? impTrim(asr.fixed, 300) : null,
    system_events: (d.system || []).map((e) => e.kind).slice(0, 6),
  };
}
const IMP_CATS = ["asr_transcription","entity_extraction","language_understanding","tool_logic","api_failure","date_calculation","prompt_instruction","technical","data_quality"];

function impOneSys() {
  return [
    "אתה מנתח תקלות של עוזר קולי בעברית. קיבלת משוב אחד בלבד על תור אחד בשיחה. נתח רק אותו, בלי להשוות למשובים אחרים.",
    "החזר JSON בלבד, בלי טקסט נוסף, במבנה:",
    '{"category":"asr_transcription|entity_extraction|language_understanding|tool_logic|api_failure|date_calculation|prompt_instruction|technical|data_quality",',
    '"merge_key":"מזהה קצר באנגלית של המנגנון המדויק, למשל city_not_recognized או chanukah_candle_count",',
    '"what_went_wrong":"מה היה שגוי בתשובה, במשפט אחד",',
    '"evidence":["עובדות שמופיעות בהקשר בלבד"],',
    '"hypothesis":["מה שעדיין השערה ולא הוכח"],',
    '"confidence":"high|medium|low",',
    '"component_to_inspect":"הרכיב שצריך לבדוק, או null",',
    '"files":[],"proposed_change":"...","verification_steps":["..."]}',
    "כללי סיווג מחייבים:",
    "1. אל תסיק שהבעיה בתמלול רק מפני שהתשובה שגויה. אם התמלול נראה תקין והתשובה שגויה, הקטגוריה אינה asr_transcription.",
    "2. אם התמלול משובש והתשובה נגזרה מהתמלול המשובש, זו asr_transcription.",
    "3. אם השאלה הובנה אבל ישות כמו עיר, שם או מספר לא זוהתה או זוהתה שגוי, זו entity_extraction.",
    "4. תשובה ריקה, חריגת זמן או כשל בקריאה חיצונית הם api_failure או technical, לא asr_transcription.",
    "5. חישוב תאריך, נר חנוכה, שעה או תוצאה מספרית שגוי הוא date_calculation.",
    "6. התנהגות שנגרמה מהוראת פרומפט היא prompt_instruction.",
    "7. evidence חייב להיות עובדה מתוך ההקשר. כל מסקנה שלא הוכחה שייכת ל-hypothesis.",
    "8. files רק אם זוהה בוודאות קובץ; אחרת מערך ריק ואת הרכיב לבדיקה שים ב-component_to_inspect.",
    "9. אם אין ראיה מספקת: confidence=low ו-proposed_change=\"נדרשת בדיקה\".",
  ].join("\n");
}

async function impAnalyzeOne(env, groq, ctx) {
  let r = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + groq, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen/qwen3.8-27b", temperature: 0, max_tokens: 700,
        messages: [{ role: "system", content: impOneSys() }, { role: "user", content: "משוב בודד לניתוח:\n" + JSON.stringify(ctx) }],
      }),
    });
    if (r.ok) break;
    if (r.status !== 429 && r.status < 500) break;
    const ra = Number(r.headers.get("retry-after") || 0);
    const waitMs = ra > 0 ? Math.min(ra * 1000, 12000) : 3000 * (attempt + 1);
    await new Promise((res) => setTimeout(res, waitMs));
  }
  if (!r || !r.ok) throw new Error("groq_" + (r ? r.status : "net"));
  const j = await r.json();
  const out = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
  const m = out.match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(m ? m[0] : out);
  if (!parsed || !parsed.category) throw new Error("bad_ai_json");
  return parsed;
}

async function impAnalyze(env, opts) {
  const groq = env.GROQ_KEY || "";
  if (!groq) return { ok: false, error: "ai_not_configured" };
  const items = await impGet(env, IMP.items, []);
  const pending = items.filter((x) => x.status === "pending" || x.status === "failed").slice(0, 5);
  if (!pending.length) return { ok: true, analyzed: 0, remaining: 0, message: "אין משובים ממתינים" };
  const analysisId = "an_" + Date.now().toString(36);
  const done = [], failed = [];
  for (const fb of pending) {
    let ctx;
    try { ctx = await impContext(env, fb); } catch (e) { ctx = { missing: true, call_id: fb.call_id }; }
    try {
      const a = await impAnalyzeOne(env, groq, ctx);
      fb.status = "analyzed";
      fb.error = null;
      fb.analysis_id = analysisId;
      fb.analysis = {
        category: IMP_CATS.includes(a.category) ? a.category : "language_understanding",
        merge_key: impTrim(a.merge_key || "general", 40).replace(/[^a-zA-Z0-9_]/g, "") || "general",
        what_went_wrong: impTrim(a.what_went_wrong, 300),
        evidence: Array.isArray(a.evidence) ? a.evidence.slice(0, 6).map((x) => impTrim(x, 240)) : [],
        hypothesis: Array.isArray(a.hypothesis) ? a.hypothesis.slice(0, 6).map((x) => impTrim(x, 240)) : [],
        confidence: a.confidence || "low",
        component_to_inspect: a.component_to_inspect ? impTrim(a.component_to_inspect, 160) : null,
        files: Array.isArray(a.files) ? a.files.slice(0, 5).map((x) => impTrim(x, 120)) : [],
        proposed_change: impTrim(a.proposed_change, 700),
        verification_steps: Array.isArray(a.verification_steps) ? a.verification_steps.slice(0, 6).map((x) => impTrim(x, 240)) : [],
      };
      fb.version_analyzed = fb.version || 1;
      done.push(fb);
    } catch (e) {
      fb.status = "failed";
      fb.error = String(e.message || e).slice(0, 80);
      failed.push(fb.id);
    }
    await impPut(env, IMP.items, items);
    await new Promise((res) => setTimeout(res, 1500));
  }
  if (!done.length) return { ok: false, error: "ai_call_failed", analyzed: 0, failed: failed.length, remaining: items.filter((x) => x.status === "pending").length };

  const groups = new Map();
  for (const fb of done) {
    const a = fb.analysis;
    const key = a.category + "|" + a.merge_key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(fb);
  }
  const props = await impGet(env, IMP.props, []);
  const issues = await impGet(env, IMP.issues, []);
  const created = [];
  const mergedInto = new Set();
  let gi = 0;
  for (const [key, fbs] of groups) {
    const lead = fbs[0].analysis;
    const pid = "pr_" + analysisId + "_" + (gi++);
    const merged = fbs.length > 1;
    const prop = {
      id: pid, analysis_id: analysisId, category: lead.category, merge_key: lead.merge_key,
      title: impTrim((merged ? "תקלה חוזרת: " : "") + (lead.what_went_wrong || lead.category), 160),
      what_went_wrong: lead.what_went_wrong,
      root_cause: impTrim(lead.evidence[0] || lead.what_went_wrong, 400),
      evidence: lead.evidence, hypothesis: lead.hypothesis,
      component_to_inspect: lead.component_to_inspect, files: lead.files,
      proposed_change: lead.proposed_change, verification_steps: lead.verification_steps,
      confidence: fbs.every((f) => f.analysis.confidence === "high") ? "high" : (fbs.some((f) => f.analysis.confidence === "low") ? "low" : "medium"),
      feedback_ids: fbs.map((f) => f.id),
      merged_count: fbs.length,
      merge_basis: merged ? "אותה קטגוריה ואותו מנגנון: " + lead.category + "/" + lead.merge_key : null,
      status: "proposed", at: new Date().toISOString(),
    };
    const existing = props.find((p) => p.status === "proposed" && p.category === lead.category && p.merge_key === lead.merge_key);
    if (existing) {
      existing.feedback_ids = [...new Set([...(existing.feedback_ids || []), ...fbs.map((f) => f.id)])];
      existing.merged_count = existing.feedback_ids.length;
      existing.evidence = [...new Set([...(existing.evidence || []), ...lead.evidence])].slice(0, 8);
      existing.updated_at = new Date().toISOString();
      existing.last_analysis_id = analysisId;
      mergedInto.add(existing.id);
      created.push(existing);
      continue;
    }
    props.unshift(prop); created.push(prop);
    issues.unshift({ id: pid, title: prop.title, category: prop.category, count: fbs.length, confidence: prop.confidence, status: "proposed", at: prop.at });
  }
  const touched = new Set(done.map((f) => f.id));
  for (const p of props) {
    if (p.status === "proposed" && !mergedInto.has(p.id) && p.analysis_id !== analysisId && (p.feedback_ids || []).some((id) => touched.has(id))) p.status = "superseded";
  }
  await impPut(env, IMP.props, props.slice(0, 80));
  await impPut(env, IMP.issues, issues.slice(0, 80));
  const log = await impGet(env, IMP.log, []);
  log.unshift({ at: new Date().toISOString(), analysis_id: analysisId, feedback: done.length, failed: failed.length, issues: created.length, model: "qwen/qwen3.8-27b" });
  await impPut(env, IMP.log, log.slice(0, 50));
  return {
    ok: true, analyzed: done.length, failed: failed.length, issues: created.length, analysis_id: analysisId,
    remaining: items.filter((x) => x.status === "pending").length,
    proposals: created.map((c) => ({ id: c.id, title: c.title, category: c.category, merged: c.merged_count, confidence: c.confidence })),
  };
}

/* ---------- Yemot hangup webhook (api_hangup_link) ---------- */
async function handleHangup(req, env, url) {
  const secret = env.HANGUP_SECRET || "";
  const raw = await req.text();
  const sig = (req.headers.get("X-Yemot-Signature") || "").trim().toLowerCase();
  if (!secret) return J({ ok: false, error: "not_configured" }, 503);
  const qtoken = String(url.searchParams.get("token") || "").trim();
  const tokenOk = qtoken.length > 0 && qtoken === secret;
  const want = await hmac(secret, raw);
  if (!tokenOk && (!sig || sig !== want)) {
    await logEvent(env, "warn", "hangup_bad_signature", { ip: req.headers.get("CF-Connecting-IP") || "" });
    return J({ ok: false, error: "bad_signature" }, 401);
  }
  let body = {};
  try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
  const q = (k) => String((body && body[k]) || url.searchParams.get(k) || "").trim();
  const callId = q("call_id") || q("CallId") || q("ApiCallId") || q("callId");
  const phone = q("phone") || q("ApiPhone") || q("Phone");
  const endedAt = q("ended_at") || q("end_time") || new Date().toISOString();
  const receivedAt = new Date().toISOString();
  const ip = req.headers.get("CF-Connecting-IP") || "";
  if (!callId) {
    await env.QA_DATA.put("hangup:orphan:" + receivedAt, JSON.stringify({ raw: raw.slice(0, 800), ip, receivedAt }), { expirationTtl: 604800 });
    await logEvent(env, "warn", "hangup_missing_call_id", { ip });
    return J({ ok: true, stored: "orphan" });
  }
  const dupKey = "hangup:dup:" + callId;
  if (await env.QA_DATA.get(dupKey)) {
    await logEvent(env, "info", "hangup_duplicate", { call_id: callId });
    return J({ ok: true, duplicate: true });
  }
  await env.QA_DATA.put(dupKey, receivedAt, { expirationTtl: 604800 });
  const evt = { call_id: callId, phone: phone ? String(phone).slice(0, 20) : "", ended_at: endedAt, received_at: receivedAt, source_ip: ip, payload: body };
  await env.QA_DATA.put("hangup:evt:" + callId, JSON.stringify(evt), { expirationTtl: 2592000 });
  await env.QA_DATA.put("hangup:queue:" + callId, receivedAt, { expirationTtl: 604800 });
  if (hasDB(env)) {
    try { await env.DB.prepare("INSERT OR IGNORE INTO hangup_events (call_id, received_at, source_ip, payload, signature_ok, processed) VALUES (?,?,?,?,1,0)").bind(callId, receivedAt, ip, raw.slice(0, 2000)).run(); } catch (_) {}
  }
  await logEvent(env, "info", "hangup_received", { call_id: callId });
  return J({ ok: true, queued: true, call_id: callId });
}

async function processHangupQueue(env, budget) {
  let done = 0;
  const list = await env.QA_DATA.list({ prefix: "hangup:queue:", limit: budget || 5 });
  if (!list.keys || !list.keys.length) return { done };
  const ym = new Date().toISOString().slice(0, 7);
  let built = null;
  for (const k of list.keys) {
    const callId = k.name.slice("hangup:queue:".length);
    try {
      if (!built) built = await buildMonth(env, ym, []);
      const item = built.find((x) => x.call.call_id === callId);
      if (item) {
        await upsertCalls(env, [item]);
        const cap = await captureTurns(env, [item], 6);
        await env.QA_DATA.delete(k.name);
        done++;
        await logEvent(env, "info", "hangup_completed", { call_id: callId, saved: cap.saved });
      } else {
        const tries = Number((await env.QA_DATA.get("hangup:tries:" + callId)) || "0") + 1;
        await env.QA_DATA.put("hangup:tries:" + callId, String(tries), { expirationTtl: 604800 });
        if (tries >= 6) { await env.QA_DATA.delete(k.name); await logEvent(env, "warn", "hangup_abandoned", { call_id: callId }); }
        else await env.QA_DATA.put(k.name, new Date(Date.now() + tries * 120000).toISOString(), { expirationTtl: 604800 });
      }
    } catch (e) { await logEvent(env, "error", "hangup_process_failed", { call_id: callId, err: String(e.message || e).slice(0, 60) }); }
  }
  return { done };
}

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
  return { ok: true };
}
function rlBucket(p, method) {
  if (p === "/api/login") return ["login", 10, 600000];
  if (p === "/audio") return ["audio", 300, 60000];
  if (p === "/api/rebuild" || p === "/api/capture" || p === "/api/backup" || p === "/api/export" || p === "/api/migrate-d1") return ["heavy", 6, 60000];
  if (method !== "GET") return ["write", 60, 60000];
  return ["read", 240, 60000];
}

/* ---------- API ---------- */
async function audioKey(env, key) {
  if (!/^audio:[0-9a-f]+:\d+:[qa]$/.test(key)) return new Response("bad key", { status: 400 });
  const v = await env.QA_DATA.get(key, { type: "arrayBuffer" });
  if (!v) return new Response("not found", { status: 404 });
  return new Response(v, { headers: { "Content-Type": "audio/wav", "Cache-Control": "private, max-age=86400" } });
}

const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

async function handleApi(req, env, url) {
  const p = url.pathname;
  const [bName, bLimit, bWin] = rlBucket(p, req.method);
  let rl = rlHit(req, bName, bLimit, bWin);
  if (rl.ok) {
    const bind = { login: env.RL_LOGIN, heavy: env.RL_HEAVY, audio: env.RL_AUDIO, write: env.RL_WRITE, read: env.RL_READ }[bName];
    if (bind && bind.limit) {
      const ip2 = req.headers.get("CF-Connecting-IP") || "unknown";
      try { const r2 = await bind.limit({ key: ip2 }); if (r2 && r2.success === false) rl = { ok: false, retry: 60 }; } catch (_) {}
    }
  }
  if (rl.ok && bName === "heavy") {
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const wkey = "rlh:" + ip + ":" + Math.floor(Date.now() / 60000);
    const n = Number((await env.QA_DATA.get(wkey)) || "0") + 1;
    if (n > 6) rl = { ok: false, retry: 60 };
    else await env.QA_DATA.put(wkey, String(n), { expirationTtl: 120 });
  }
  if (!rl.ok) return new Response(JSON.stringify({ error: "rate_limited", retry_after: rl.retry }), { status: 429, headers: { "Content-Type": "application/json; charset=utf-8", "Retry-After": String(rl.retry), "Cache-Control": "no-store" } });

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

  if (p === "/api/hangup") {
    if (req.method !== "POST" && req.method !== "GET") return J({ ok: false, error: "method" }, 405);
    return handleHangup(req, env, url);
  }

  // כל שאר נקודות הקצה דורשות התחברות
  if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401);

  if (p === "/api/improve/state") {
    const items = await impGet(env, IMP.items, []);
    const props = await impGet(env, IMP.props, []);
    const log = await impGet(env, IMP.log, []);
    return J({ ok: true, counts: { pending: items.filter((x) => x.status === "pending").length, failed: items.filter((x) => x.status === "failed").length, analyzed: items.filter((x) => x.status === "analyzed").length, proposals: props.filter((x) => x.status === "proposed").length, approved: props.filter((x) => x.status === "approved").length, rejected: props.filter((x) => x.status === "rejected").length }, pending: items.filter((x) => x.status !== "analyzed").slice(0, 30), analyzed: items.filter((x) => x.status === "analyzed").slice(0, 30), proposals: props, log, ai_ready: !!env.GROQ_KEY });
  }
  if (p === "/api/improve/analyze" && req.method === "POST") {
    const r = await impAnalyze(env, {});
    return J(r, r.ok ? 200 : 502);
  }
  if (p.startsWith("/api/improve/proposal/")) {
    const parts = p.split("/");
    const pid = decodeURIComponent(parts[4] || "");
    const action = parts[5] || "";
    if (!["approve", "reject"].includes(action)) return J({ error: "bad_action" }, 400);
    const props = await impGet(env, IMP.props, []);
    const pr = props.find((x) => x.id === pid);
    if (!pr) return J({ error: "not_found" }, 404);
    pr.status = action === "approve" ? "approved" : "rejected";
    pr.decided_at = new Date().toISOString();
    await impPut(env, IMP.props, props);
    return J({ ok: true, id: pid, status: pr.status });
  }

  if (p === "/api/capture") {
    const cid = url.searchParams.get("call_id");
    const raw = cid ? await env.QA_DATA.get(K.call(cid)) : null;
    if (!raw) return J({ error: "call_not_found" }, 404);
    const d = JSON.parse(raw);
    const filled = await fillAnswerPaths(env, [d]);
    const res = await captureTurns(env, [d], Number(url.searchParams.get("budget") || 8), url.searchParams.get("force") === "1");
    const states = [];
    for (const t of (d.turns || [])) states.push({ seq: t.seq, ...(await turnState(env, cid, t.seq)) });
    return J({ ok: true, filled, ...res, states });
  }
  if (p === "/api/collection") return J({ start: await getStart(env) });
  if (p === "/api/collection/start" && req.method === "POST") {
    const at = localIso();
    await env.QA_DATA.put(START_KEY, at);
    MEM = { at: 0, data: null };
    return J({ ok: true, start: at });
  }
  if (p === "/api/health") return J(await getHealth(env));
  if (p === "/api/events") return J({ events: JSON.parse((await env.QA_DATA.get(EVENTS_KEY)) || "[]") });
  if (p === "/api/backup" && req.method === "POST") { const r = await makeBackup(env); await logEvent(env, "info", "backup_created", { calls: r.calls }); return J({ ok: true, ...r }); }
  if (p === "/api/backup" ) { const raw = await env.QA_DATA.get("backup:latest"); if (!raw) return J({ error: "no_backup" }, 404); return new Response(raw, { headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": 'attachment; filename="voice-qa-backup.json"', "Cache-Control": "no-store" } }); }
  if (p === "/api/stats") {
    const st = await getStats(env);
    st.collection_start = await getStart(env);
    return J(st);
  }
  if (p === "/api/rebuild") { const r = await rebuildSummary(env); return J({ ok: true, calls: r.length }); }
  if (p === "/api/calls") {
    const f = {
      search: url.searchParams.get("search") || "", from: url.searchParams.get("from") || "",
      to: url.searchParams.get("to") || "", rating: url.searchParams.get("rating") || "",
      missing: url.searchParams.get("missing") || "", suspicious: url.searchParams.get("suspicious") || "",
      offset: url.searchParams.get("offset") || "0", limit: url.searchParams.get("limit") || "25",
      archive: url.searchParams.get("archive") || ""
    };
    const r = await listCalls(env, f);
    const arr = Array.isArray(r) ? r : r.calls;
    return J({ calls: arr.map((c) => ({ ...c, phone: maskPhone(c.phone) })), total: (r.total != null ? r.total : arr.length), offset: Number(f.offset), limit: Number(f.limit) });
  }
  if (p.startsWith("/api/calls/")) {
    const id = decodeURIComponent(p.slice("/api/calls/".length));
    const d = await getCall(env, id);
    if (d && d.turns) for (const t of d.turns) t.asr = await asrOf(env, id, t.seq);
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
  if (p === "/api/issues" && req.method === "GET") {
    let auto = []; try { auto = JSON.parse((await env.QA_DATA.get("issues:auto")) || "[]"); } catch (_) {}
    return J({ auto, manual: await listIssues(env) });
  }
  if (p === "/api/fixes" && req.method === "GET") return J({ fixes: await listFixes(env) });
  if (p === "/api/issues" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (!b.title) return J({ error: "missing_title" }, 400);
    return J({ ok: true, issue: await createIssue(env, b) });
  }
  if (p.startsWith("/api/issues/") && req.method === "PATCH") {
    const id = decodeURIComponent(p.slice("/api/issues/".length));
    const b = await req.json().catch(() => ({}));
    const r = await updateIssue(env, id, b);
    return r ? J({ ok: true, issue: r }) : J({ error: "not_found" }, 404);
  }
  if (p.startsWith("/api/issues/") && req.method === "GET") {
    const id = decodeURIComponent(p.slice("/api/issues/".length));
    const d = await issueDetail(env, id);
    if (!d) return J({ error: "not_found" }, 404);
    return J({ ...d, calls: d.calls.map((c) => ({ ...c, phone: maskPhone(c.phone) })) });
  }
  if (p === "/api/fixes" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    return J({ ok: true, fix: await createFix(env, b) });
  }
  if (p.startsWith("/api/fixes/") && req.method === "PATCH") {
    const id = decodeURIComponent(p.slice("/api/fixes/".length));
    const b = await req.json().catch(() => ({}));
    const r = await updateFix(env, id, b);
    return r ? J({ ok: true, fix: r }) : J({ error: "not_found" }, 404);
  }
  if (p === "/api/testruns" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    return J({ ok: true, run: await createTestRun(env, b) });
  }
  if (p === "/api/testruns") return J({ runs: await kvList(env, "testruns:list") });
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
      if (url.pathname === "/audio") {
      if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401);
      const k = url.searchParams.get("k");
      if (k) return await audioKey(env, k);
      return await audio(env, url);
    }
      if (url.pathname.startsWith("/api/") || url.pathname === "/sync") return await handleApi(req, env, url);
      if (url.pathname === "/assets/app.css") return new Response(CSS, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
      if (url.pathname === "/healthz") return J({ ok: true, db: hasDB(env) });
      return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Strict-Transport-Security": "max-age=31536000; includeSubDomains", "Permissions-Policy": "camera=(), microphone=(), geolocation=()", "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
    } catch (e) { return J({ error: "server_error" }, 500); }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(runSync(env, monthsToScan(false))); },
};

const HTML = __HTML__;
const CSS = __CSS__;
