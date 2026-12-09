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

const HTML = "<!doctype html>\n<html lang=\"he\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>לוח בקרה · בקרת איכות</title>\n<meta name=\"description\" content=\"מערכת בקרת איכות לשיחות העוזר הקולי: ציונים, צ'קליסט וניתוח שיחות.\">\n<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">\n<link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>\n<link href=\"https://fonts.googleapis.com/css2?family=Assistant:wght@300;400;600;700&family=Frank+Ruhl+Libre:wght@500;700&display=swap\" rel=\"stylesheet\">\n<link rel=\"stylesheet\" href=\"/assets/app.css\">\n<style>\n  body{background:hsl(var(--background));color:hsl(var(--foreground));font-family:var(--font-body);-webkit-font-smoothing:antialiased}\n  .wrap{max-width:1180px;margin:0 auto;padding:24px 18px 60px}\n  .cardx{background:hsl(var(--card));border:1px solid hsl(var(--border));border-radius:var(--radius);box-shadow:0 1px 2px #0000000d}\n  .pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:600}\n  .pill-green{background:hsl(var(--success-soft));color:hsl(var(--success))}\n  .pill-gold{background:hsl(var(--gold-soft));color:hsl(var(--gold))}\n  .pill-red{background:hsl(var(--danger-soft));color:hsl(var(--danger))}\n  .pill-muted{background:hsl(var(--muted));color:hsl(var(--muted-foreground))}\n  .btn{border:1px solid hsl(var(--border));background:hsl(var(--card));border-radius:calc(var(--radius) - 6px);padding:8px 14px;font:inherit;font-size:14px;cursor:pointer;color:inherit}\n  .btn:hover{background:hsl(var(--accent))}\n  .btn-primary{background:hsl(var(--primary));color:hsl(var(--primary-foreground));border-color:hsl(var(--primary))}\n  .btn-primary:hover{opacity:.92;background:hsl(var(--primary))}\n  .inp{border:1px solid hsl(var(--input));background:hsl(var(--card));border-radius:calc(var(--radius) - 6px);padding:9px 12px;font:inherit;font-size:14px;color:inherit;width:100%}\n  table{width:100%;border-collapse:collapse}\n  th{text-align:right;font-size:12px;font-weight:600;color:hsl(var(--muted-foreground));padding:10px 12px;border-bottom:1px solid hsl(var(--border));white-space:nowrap}\n  td{padding:11px 12px;border-bottom:1px solid hsl(var(--border));font-size:14px}\n  tbody tr:hover{background:hsl(var(--accent)/.5);cursor:pointer}\n  .muted{color:hsl(var(--muted-foreground))}\n  .kpi-n{font-family:var(--font-heading);font-size:30px;line-height:1.1}\n  audio{width:100%;height:38px}\n  .turn{border:1px solid hsl(var(--border));border-radius:var(--radius);padding:14px;background:hsl(var(--card))}\n  .rate{display:flex;gap:6px;flex-wrap:wrap}\n  .rate button{border:1px solid hsl(var(--border));background:hsl(var(--card));border-radius:calc(var(--radius) - 8px);padding:6px 12px;font-size:13px;cursor:pointer;font-family:inherit}\n  .rate button.on{background:hsl(var(--primary));color:hsl(var(--primary-foreground));border-color:hsl(var(--primary))}\n  .tabs{display:flex;gap:6px;flex-wrap:wrap}\n  .tabs a{padding:7px 13px;border-radius:999px;font-size:14px;text-decoration:none;color:hsl(var(--muted-foreground));border:1px solid transparent}\n  .tabs a.on{background:hsl(var(--card));border-color:hsl(var(--border));color:hsl(var(--foreground));font-weight:600}\n  .login{max-width:380px;margin:14vh auto;padding:26px}\n  @media(max-width:640px){.hide-sm{display:none}.wrap{padding:16px 12px 50px}}\n</style>\n</head>\n<body>\n<div id=\"app\" class=\"wrap\"><div class=\"muted\">טוען…</div></div>\n<script>\nconst $ = s => document.querySelector(s);\nconst esc = s => String(s==null?'':s).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nconst L = {\n  conf:{certain:'ודאי',probable:'סביר',uncertain:'לא ודאי'},\n  rating:{1:'לא תקין',2:'חלקי',3:'תקין',4:'מצוין'},\n  issueType:{total_failure:'כשל מוחלט',wrong_answer:'תשובה שגויה',partial_answer:'תשובה חלקית',quality:'איכות',slow:'איטיות',technical:'תקלה טכנית'},\n  issueStatus:{new:'חדש',pending_investigation:'ממתין לבדיקה',investigating:'בבדיקה',pending_approval:'ממתין לאישור',approved:'מאושר',fixing:'בתיקון',testing:'בבדיקות',resolved:'נפתר',unresolved:'לא נפתר',rejected:'נדחה'},\n  fixStatus:{proposed:'מוצע',approved:'מאושר',rejected:'נדחה',applied:'הוטמע',verified:'אומת',failed:'נכשל'},\n  syncStatus:{running:'רץ',ok:'תקין',partial:'חלקי',failed:'נכשל'},\n  review:{new:'לא נבדקה',reviewed:'נבדקה'}\n};\nconst dt = s => !s ? 'חסר' : new Date(s).toLocaleString('he-IL',{timeZone:'Asia/Jerusalem',day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'});\nconst dur = s => { if(s==null) return 'חסר'; const t=Math.round(+s); if(t<60) return t+' שנ׳'; const m=Math.floor(t/60), r=t%60; return m+' דק׳'+(r?' '+r+' שנ׳':''); };\nconst sec = s => s==null||isNaN(s) ? 'חסר' : Number(s).toFixed(1)+' שנ׳';\nconst ratePill = v => v==null?'<span class=\"pill pill-muted\">לא דורג</span>':(v>=3.5?'<span class=\"pill pill-green\">'+Number(v).toFixed(1)+'</span>':v>=2.5?'<span class=\"pill pill-gold\">'+Number(v).toFixed(1)+'</span>':'<span class=\"pill pill-red\">'+Number(v).toFixed(1)+'</span>');\nconst stPill = st => st==='saved'?'<span class=\"pill pill-green\">נשמר</span>':st==='failed'?'<span class=\"pill pill-red\">נכשל</span>':'<span class=\"pill pill-muted\">ממתין</span>';\nconst mask = p => !p?'חסר':(String(p).length>5 ? String(p).slice(0,3)+'****'+String(p).slice(-2) : p);\n\nconst _cache = new Map();\nconst TTL = 45000;\nasync function API(url, opts){\n  const method = (opts && opts.method) || 'GET';\n  if (method === 'GET') {\n    const hit = _cache.get(url);\n    if (hit && Date.now() - hit.at < TTL) return hit.data;\n  }\n  const r = await fetch(url, Object.assign({credentials:'same-origin'}, opts||{}));\n  if (r.status === 401) { renderLogin(); throw new Error('unauthorized'); }\n  const data = await r.json();\n  if (method === 'GET') _cache.set(url, {at: Date.now(), data});\n  else _cache.clear();\n  return data;\n}\n\nasync function boot(){\n  const me = await API('/api/me').catch(()=>({authed:false}));\n  if(!me.authed){ renderLogin(); return; }\n  route();\n  startAuto(20000);\n}\nlet autoRefresh = null;\nfunction startAuto(ms){\n  stopAuto();\n  autoRefresh = setInterval(()=>{ const h=location.hash||'#/'; if(h==='#/'||h==='#/calls') route(true); }, ms);\n}\nfunction stopAuto(){ if(autoRefresh){ clearInterval(autoRefresh); autoRefresh=null; } }\nwindow.addEventListener('beforeunload', stopAuto);\nwindow.addEventListener('hashchange', ()=>{ if(location.hash!=='#/login'){ route(); startAuto(20000); } else stopAuto(); });\n\nfunction shell(active, body){\n  return `<div class=\"flex items-center justify-between gap-4 mb-6\" style=\"display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap\">\n    <div><h1 class=\"font-heading\" style=\"font-size:26px;margin:0\">בקרת איכות · העוזר הקולי</h1>\n    <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">ניטור, דירוג וניתוח שיחות שלוחה 3</p></div>\n    <div style=\"display:flex;align-items:center;gap:10px\">\n      <nav class=\"tabs\">\n        <a href=\"#/\" class=\"${active==='dash'?'on':''}\">לוח בקרה</a>\n        <a href=\"#/calls\" class=\"${active==='calls'?'on':''}\">שיחות</a>\n        <a href=\"#/issues\" class=\"${active==='issues'?'on':''}\">תקלות</a>\n        <a href=\"#/fixes\" class=\"${active==='fixes'?'on':''}\">תיקונים</a>\n        <a href=\"#/sync\" class=\"${active==='sync'?'on':''}\">סנכרון</a>\n        <a href=\"#/monitor\" class=\"${active==='monitor'?'on':''}\">ניטור</a>\n        <a href=\"#/improve\" class=\"${active==='improve'?'on':''}\">מרכז שיפור</a>\n        <a href=\"#/export\" class=\"${active==='export'?'on':''}\">ייצוא</a>\n      </nav>\n      <button class=\"btn\" onclick=\"logout()\">יציאה</button>\n    </div>\n  </div>${body}`;\n}\n\n\nasync function renderImprove(){\n  const el=document.getElementById('app');\n  el.innerHTML=shell('improve',`<div class=\"cardx\" style=\"padding:16px\"><p class=\"muted\">טוען את מרכז השיפור…</p></div>`);\n  let d;\n  try{ d=await API('/api/improve/state'); }\n  catch(e){\n    el.innerHTML=shell('improve',`<div class=\"cardx\" style=\"padding:16px\"><strong>לא ניתן לטעון את מרכז השיפור</strong><p class=\"muted\" style=\"margin:6px 0\">${esc(String(e.message||e))}</p><button class=\"btn\" onclick=\"renderImprove()\">נסה שוב</button></div>`);\n    return;\n  }\n  const c=d.counts||{};\n  const card=(label,val,color)=>`<div class=\"cardx\" style=\"padding:12px;min-width:120px\"><div class=\"muted\" style=\"font-size:12px\">${label}</div><div style=\"font-size:22px;font-weight:700;color:${color||'inherit'}\">${val}</div></div>`;\n  const fbRow=(f)=>`<tr><td>${dt(f.at)}</td><td>${f.call_id?`<a href=\"#/call/${encodeURIComponent(f.call_id)}\">${esc(f.call_id.slice(0,10))}</a>`:'—'}</td><td>תור ${f.turn_seq}</td><td>${'★'.repeat(Number(f.score)||0)}</td><td class=\"hide-sm\">${esc(f.note||'')}</td><td>${f.status==='analyzed'?'נותח':'ממתין'}</td></tr>`;\n  const prCard=(p)=>`<div class=\"cardx\" style=\"padding:14px;margin-bottom:10px\">\n    <div style=\"display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center\">\n      <strong>${esc(p.title)}</strong>\n      <span class=\"pill ${p.confidence==='high'?'pill-green':p.confidence==='medium'?'pill-amber':'pill-muted'}\">ביטחון: ${p.confidence==='high'?'גבוה':p.confidence==='medium'?'בינוני':'נמוך'}</span>\n    </div>\n    <div class=\"muted\" style=\"font-size:12px;margin:6px 0\">קטגוריה: ${esc(p.category)} · ${dt(p.at)} · משובים: ${(p.feedback_ids||[]).length}</div>\n    <div style=\"font-size:13px;margin:4px 0\"><strong>סיבת שורש:</strong> ${esc(p.root_cause)}</div>\n    <div style=\"font-size:13px;margin:4px 0\"><strong>השינוי המוצע:</strong> ${esc(p.proposed_change)}</div>\n    ${(p.files&&p.files.length)?`<div class=\"muted\" style=\"font-size:12px\">קבצים: ${p.files.map(esc).join(', ')}</div>`:''}\n    ${(p.verification_steps&&p.verification_steps.length)?`<div class=\"muted\" style=\"font-size:12px\">בדיקות: ${p.verification_steps.map(esc).join(' · ')}</div>`:''}\n    <div style=\"margin-top:8px;display:flex;gap:8px;align-items:center\">\n      ${p.status==='proposed'?`<button class=\"btn\" onclick=\"decideProposal('${p.id}','approve')\">אשר תיקון</button><button class=\"btn\" style=\"background:#eee;color:#333\" onclick=\"decideProposal('${p.id}','reject')\">דחה</button>`:`<span class=\"pill ${p.status==='approved'?'pill-green':'pill-muted'}\">${p.status==='approved'?'אושר':'נדחה'}</span>`}\n    </div>\n  </div>`;\n  el.innerHTML=shell('improve',`\n    <div style=\"display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px\">\n      ${card('ממתינים לניתוח',c.pending||0,'#b45309')}${card('נותחו',c.analyzed||0,'#166534')}${card('הצעות פתוחות',c.proposals||0)}${card('אושרו',c.approved||0)}${card('נדחו',c.rejected||0)}${card('כשלי ניתוח',c.failed||0,'#b91c1c')}\n    </div>\n    <div class=\"cardx\" style=\"padding:14px;margin-bottom:14px\">\n      <div style=\"display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center\">\n        <div><strong>ניתוח משובים</strong><div class=\"muted\" style=\"font-size:12px\">מנתח עד 8 משובים בכל קריאה, ומאחד משובים לאותה סיבת שורש לתקלה אחת.</div></div>\n        <div style=\"display:flex;gap:8px\">\n          <button class=\"btn\" onclick=\"runImprove()\">נתח את כל המשובים הממתינים</button>\n          <button class=\"btn\" style=\"background:#eee;color:#333\" onclick=\"renderImprove()\">רענון</button>\n        </div>\n      </div>\n      <div id=\"imp-msg\" class=\"muted\" style=\"font-size:12px;margin-top:8px\">${d.ai_ready?'מנוע הניתוח מחובר':'מנוע הניתוח לא מוגדר בשרת'}</div>\n    </div>\n    <div class=\"cardx\" style=\"padding:14px;margin-bottom:14px\">\n      <strong>משובים ממתינים</strong>\n      ${(d.pending&&d.pending.length)?`<table class=\"tbl\" style=\"margin-top:8px\"><thead><tr><th>מתי</th><th>שיחה</th><th>תור</th><th>דירוג</th><th class=\"hide-sm\">הערה</th><th>מצב</th></tr></thead><tbody>${d.pending.map(fbRow).join('')}</tbody></table>`:'<p class=\"muted\" style=\"font-size:13px\">אין משובים ממתינים.</p>'}\n    </div>\n    <div class=\"cardx\" style=\"padding:14px;margin-bottom:14px\">\n      <strong>הצעות תיקון</strong>\n      ${(d.proposals&&d.proposals.length)?d.proposals.map(prCard).join(''):'<p class=\"muted\" style=\"font-size:13px\">עדיין אין הצעות. דרג תור עם הערה ולחץ על ניתוח.</p>'}\n    </div>\n    <div class=\"cardx\" style=\"padding:14px\">\n      <strong>היסטוריית ניתוחים</strong>\n      ${(d.log&&d.log.length)?`<table class=\"tbl\" style=\"margin-top:8px\"><thead><tr><th>מתי</th><th>משובים</th><th>תקלות</th><th>מודל</th></tr></thead><tbody>${d.log.map(l=>`<tr><td>${dt(l.at)}</td><td>${l.feedback}</td><td>${l.issues}</td><td>${esc(l.model||'')}</td></tr>`).join('')}</tbody></table>`:'<p class=\"muted\" style=\"font-size:13px\">אין היסטוריה עדיין.</p>'}\n    </div>`);\n}\nasync function runImprove(){\n  const m=document.getElementById('imp-msg');\n  if(m) m.textContent='מנתח…';\n  try{\n    const r=await API('/api/improve/analyze',{method:'POST'});\n    if(m) m.textContent = r.ok? `נותחו ${r.analyzed} משובים, נוצרו ${r.issues} תקלות. נותרו ${r.remaining}.` : `הניתוח נכשל: ${r.error||'שגיאה'}`;\n    setTimeout(renderImprove,1200);\n  }catch(e){ if(m) m.textContent='הניתוח נכשל: '+String(e.message||e); }\n}\nasync function decideProposal(id,action){\n  try{ await API('/api/improve/proposal/'+encodeURIComponent(id)+'/'+action,{method:'POST'}); renderImprove(); }\n  catch(e){ alert('הפעולה נכשלה'); }\n}\n\nasync function renderMonitor(){\n  const el = document.getElementById('app');\n  const now = new Date().toLocaleTimeString('he-IL');\n  el.innerHTML = shell('monitor', `<div class=\"cardx\" style=\"padding:16px\"><p class=\"muted\" style=\"margin:0\">טוען נתוני ניטור… (${now})</p></div>`);\n  let h, ev;\n  try{\n    h = await API('/api/health');\n  }catch(e){\n    el.innerHTML = shell('monitor', `<div class=\"cardx\" style=\"padding:16px;border-color:#c33\">\n      <strong style=\"font-size:15px\">לא ניתן לטעון את מצב המערכת</strong>\n      <p class=\"muted\" style=\"margin:6px 0 12px;font-size:13px\">${esc(String((e&&e.message)||e))}</p>\n      <button class=\"btn\" onclick=\"renderMonitor()\">נסה שוב</button></div>`);\n    return;\n  }\n  try{ ev = await API('/api/events'); }catch(_){ ev = null; }\n  const C = h.checks || {};\n  const st = (v)=> v==='ok'?'pill-green': v==='warn'?'pill-gold': v==='fail'?'pill-red':'pill-muted';\n  const lbl = { ok:'תקין', warn:'אזהרה', fail:'תקלה', unknown:'לא נבדק' };\n  const card = (title, status, rows)=> `<div class=\"cardx\" style=\"padding:14px\">\n      <div style=\"display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px\">\n        <strong style=\"font-size:14px\">${title}</strong>\n        <span class=\"pill ${st(status)}\">${lbl[status]||status||'לא נבדק'}</span></div>\n      ${rows.map(([k,v])=>`<div style=\"display:flex;justify-content:space-between;gap:10px;font-size:13px;padding:3px 0\">\n        <span class=\"muted\">${k}</span><span>${v}</span></div>`).join('')}</div>`;\n  const ago = (s)=> s==null?'—': (s<90? s+' שנ׳' : Math.round(s/60)+' דק׳');\n  const col = C.collection||{}, sy = C.sync||{}, ca = C.capture||{}, kv = C.kv||{}, stg = C.storage||{}, wk = C.worker||{};\n  const events = (ev && ev.events) || [];\n  const hang = events.filter(e=>String(e.type||'').startsWith('hangup'));\n  const rowsHtml = events.slice(0,25).map(e=>`<tr>\n      <td style=\"white-space:nowrap\">${dt(e.at)}</td>\n      <td><span class=\"pill ${e.level==='error'?'pill-red':e.level==='warn'?'pill-gold':'pill-muted'}\">${esc(e.type||'')}</span></td>\n      <td style=\"font-family:monospace;font-size:12px\" title=\"${esc(e.call_id||'')}\">${esc((e.call_id||'').slice(0,16))}</td></tr>`).join('');\n  el.innerHTML = shell('monitor', `\n    <div class=\"cardx\" style=\"padding:14px;margin-bottom:14px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center\">\n      <div><strong style=\"font-size:15px\">מצב המערכת</strong>\n        <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">עודכן ${now} · סטטוס כולל: <b>${lbl[h.status]||h.status}</b></p></div>\n      <button class=\"btn\" onclick=\"renderMonitor()\">רענון</button>\n    </div>\n    <div style=\"display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px\">\n      ${card('Worker', wk.status||'unknown', [['גרסה', wk.version||'—'],['תקינות', h.ok?'עונה':'לא עונה']])}\n      ${card('אחסון KV', kv.status||'unknown', [['זמן תגובה', (kv.ms!=null?kv.ms+' ms':'—')]])}\n      ${card('סנכרון', sy.status||'unknown', [['פעימה אחרונה', sy.last_at?dt(sy.last_at):'—'],['גיל', ago(sy.age_sec)],['סטטוס ריצה', sy.run_status||sy.status||'—'],['שגיאות', sy.errors?esc(String(sy.errors).slice(0,60)):'אין']])}\n      ${card('תקופת איסוף', col.status||'unknown', [['התחלה', col.start?dt(col.start):'—'],['שיחות', col.current_calls!=null?col.current_calls:'—'],['תורות', col.current_turns!=null?col.current_turns:'—'],['ארכיון', col.archive_calls!=null?col.archive_calls:'—']])}\n      ${card('לכידת אודיו', ca.status||'unknown', [['לכידה אחרונה', ca.last_at?dt(ca.last_at):'אין עדיין'],['גיל', ago(ca.age_sec)]])}\n      ${card('אחסון נתונים', stg.status||'unknown', [['שיחות', stg.calls!=null?stg.calls:'—'],['תורות', stg.turns!=null?stg.turns:'—'],['קבצי אודיו', stg.audio_saved!=null?stg.audio_saved:'—'],['תמלולים', stg.transcriptions!=null?stg.transcriptions:'—']])}\n    </div>\n    <div class=\"cardx\" style=\"padding:14px;margin-top:14px\">\n      <strong style=\"font-size:14px\">הודעות ניתוק מימות</strong>\n      <p class=\"muted\" style=\"margin:4px 0 10px;font-size:13px\">${hang.length?('נמצאו '+hang.length+' אירועי ניתוק בלוג'):'לא נרשמו אירועי ניתוק'}</p>\n      <div style=\"display:flex;gap:14px;flex-wrap:wrap;font-size:13px\">\n        ${['hangup_received','hangup_completed','hangup_duplicate','hangup_process_failed','hangup_abandoned'].map(t=>{\n          const n = events.filter(e=>e.type===t).length;\n          return `<span class=\"pill ${n?'pill-green':'pill-muted'}\">${t}: ${n}</span>`;\n        }).join('')}\n      </div>\n    </div>\n    <div class=\"cardx\" style=\"padding:14px;margin-top:14px\">\n      <strong style=\"font-size:14px\">אירועים אחרונים</strong>\n      ${ev? `<table class=\"tbl\" style=\"width:100%;margin-top:10px;border-collapse:collapse\">\n        <thead><tr><th style=\"text-align:right;font-size:12px;padding:6px\">זמן</th><th style=\"text-align:right;font-size:12px\">סוג</th><th style=\"text-align:right;font-size:12px\">שיחה</th></tr></thead>\n        <tbody>${rowsHtml||'<tr><td colspan=\"3\" class=\"muted\" style=\"padding:10px\">אין אירועים</td></tr>'}</tbody></table>`\n        : '<p class=\"muted\" style=\"margin:8px 0 0;font-size:13px\">לוג האירועים אינו זמין כרגע.</p>'}\n    </div>`);\n}\n\nfunction renderLogin(){\n  document.getElementById('app').innerHTML = `\n  <div class=\"login cardx\">\n    <h1 class=\"font-heading\" style=\"margin:0 0 6px;font-size:24px\">כניסה למערכת</h1>\n    <p class=\"muted\" style=\"margin:0 0 16px;font-size:13px\">הגישה מוגנת בסיסמה. הנתונים וההקלטות אינם פומביים.</p>\n    <form onsubmit=\"doLogin(event)\">\n      <input class=\"inp\" id=\"pw\" type=\"password\" placeholder=\"סיסמה\" autocomplete=\"current-password\" autofocus>\n      <button class=\"btn btn-primary\" style=\"width:100%;margin-top:12px\" type=\"submit\">כניסה</button>\n      <p id=\"err\" class=\"muted\" style=\"color:hsl(var(--danger));font-size:13px;margin:10px 0 0\"></p>\n    </form>\n  </div>`;\n}\nasync function doLogin(e){\n  e.preventDefault();\n  const r = await fetch('/api/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('#pw').value})});\n  if(r.ok){ location.hash='#/'; boot(); } else { $('#err').textContent='סיסמה שגויה או יותר מדי ניסיונות'; }\n}\nasync function logout(){ await fetch('/api/logout',{method:'POST',credentials:'same-origin'}); location.hash='#/login'; renderLogin(); }\n\nasync function route(){\n  const h = location.hash.replace(/^#/,'') || '/';\n  const app = document.getElementById('app');\n  if(h.startsWith('/calls/')) return renderCall(decodeURIComponent(h.slice(7)));\n  if(h.startsWith('/calls')) return renderCalls();\n  if(h.startsWith('/issues/')) return renderIssue(decodeURIComponent(h.slice(9)));\n  if(h.startsWith('/issues')) return renderIssues();\n  if(h.startsWith('/fixes')) return renderFixes();\n  if(h.startsWith('/sync')) return renderSync();\n  if(h.startsWith('/export')) return renderExport();\n  if(h.startsWith('/monitor')) return renderMonitor();\n  if(h.startsWith('/improve')) return renderImprove();\n  return renderDash();\n}\n\nasync function renderDash(){\n  const s = await API('/api/stats');\n  const startAt = s.collection_start || '';\n  const max = Math.max(1, ...(s.by_day||[]).map(d=>d.n));\n  document.getElementById('app').innerHTML = shell('dash', `\n    <div class=\"cardx\" style=\"padding:14px;margin-bottom:14px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center\">\n      <div><strong style=\"font-size:15px\">תקופת איסוף חדשה</strong>\n        <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">החל מ־${startAt?dt(startAt):'—'} נאספות רק שיחות חדשות. ${s.archive_calls?('בארכיון ' + s.archive_calls + ' שיחות ישנות, לא נמחקו.'):''}</p></div>\n      <div style=\"display:flex;gap:8px;flex-wrap:wrap\"><a href=\"#/calls\" class=\"btn\" style=\"text-decoration:none\">שיחות חדשות</a>\n      <a href=\"#/calls\" onclick=\"callFilters.archive='1';callFilters.search='';setTimeout(()=>renderCalls(),50)\" class=\"btn\" style=\"text-decoration:none\">הצג ארכיון</a></div>\n    </div>\n    <div style=\"display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px\">\n      ${[['שיחות',s.calls],['תורות',s.turns],['הקלטות מקושרות',s.recordings],['שיחות חשודות',s.suspicious||0],['דירוגים',s.ratings],['תקלות',s.issues],['זמן תגובה ממוצע',(s.avg_response!=null?s.avg_response+' שנ׳':'חסר')],['תורות עם נתון חסר',s.missing]]\n        .map(([l,n])=>`<div class=\"cardx\" style=\"padding:16px\"><div class=\"kpi-n\">${n}</div><div class=\"muted\" style=\"font-size:13px;margin-top:4px\">${l}</div></div>`).join('')}\n    </div>\n    <div style=\"display:grid;grid-template-columns:2fr 1fr;gap:12px;margin-top:16px\" class=\"grid2\">\n      <div class=\"cardx\" style=\"padding:16px\">\n        <h2 class=\"font-heading\" style=\"font-size:17px;margin:0 0 12px\">שיחות לפי יום</h2>\n        ${(s.by_day||[]).length?(s.by_day||[]).map(d=>`<div style=\"display:flex;align-items:center;gap:10px;margin:6px 0\">\n          <span class=\"muted\" style=\"width:76px;font-size:12px\">${d.d}</span>\n          <div style=\"flex:1;height:9px;background:hsl(var(--muted));border-radius:99px;overflow:hidden\"><div style=\"height:100%;width:${Math.round(d.n/max*100)}%;background:hsl(var(--primary))\"></div></div>\n          <span class=\"muted\" style=\"width:22px;text-align:left;font-size:12px\">${d.n}</span></div>`).join(''):'<p class=\"muted\">אין נתונים עדיין.</p>'}\n      </div>\n      <div class=\"cardx\" style=\"padding:16px\">\n        <h2 class=\"font-heading\" style=\"font-size:17px;margin:0 0 12px\">ודאות שיוך הקלטות</h2>\n        ${(s.confidence||[]).map(c=>`<div style=\"display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid hsl(var(--border))\">\n          <span>${L.conf[c.confidence]||c.confidence}</span><strong>${c.n}</strong></div>`).join('')}\n        <p class=\"muted\" style=\"font-size:12px;margin:12px 0 0\">שיוך \"לא ודאי\" מסומן במפורש ולא מוצג כעובדה.</p>\n      </div>\n    </div>`);\n}\n\nlet callFilters = { archive:'',search:'',from:'',to:'',rating:'',status:'',missing:'',suspicious:''};\nlet callPage = {offset:0, limit:25};\nasync function renderCalls(append){\n  if(!append) callPage.offset = 0;\n  const qs = new URLSearchParams(Object.entries(callFilters).filter(([,v])=>v)).toString();\n  const d = await API('/api/calls'+(qs?'?'+qs+'&':'?')+'offset='+callPage.offset+'&limit='+callPage.limit);\n  const rows = d.calls||[];\n  const total = d.total!=null ? d.total : rows.length;\n  document.getElementById('app').innerHTML = shell('calls', `\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px\">\n      <div style=\"display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap\">\n        <div><h2 class=\"font-heading\" style=\"font-size:20px;margin:0\">שיחות</h2>\n          <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">חיפוש בתמלולים ובמזהים, סינון ושליחה לבדיקה מרוכזת.</p></div>\n        <div style=\"display:flex;gap:8px;align-items:center;flex-wrap:wrap\">\n          <span class=\"pill pill-muted\">${rows.length} מתוך ${total} שיחות</span>\n          <button class=\"btn\" onclick=\"callFilters.archive=callFilters.archive==='1'?'':'1';callPage.offset=0;renderCalls()\">${callFilters.archive==='1'?'← חזרה לתקופה החדשה':'הצג ארכיון (שיחות ישנות)'}</button>\n        </div>\n      </div>\n      <div style=\"display:flex;gap:8px;flex-wrap:wrap;margin-top:14px\">\n        <input class=\"inp\" style=\"flex:1;min-width:220px\" placeholder=\"חיפוש חופשי בתמלולים, מספר שיחה או טלפון\" value=\"${esc(callFilters.search)}\" oninput=\"callFilters.search=this.value\" onkeydown=\"if(event.key==='Enter')renderCalls()\">\n        <input class=\"inp\" style=\"width:150px\" type=\"date\" value=\"${esc(callFilters.from)}\" aria-label=\"מתאריך\" onchange=\"callFilters.from=this.value;renderCalls()\">\n        <input class=\"inp\" style=\"width:150px\" type=\"date\" value=\"${esc(callFilters.to)}\" aria-label=\"עד תאריך\" onchange=\"callFilters.to=this.value;renderCalls()\">\n        <select class=\"inp\" style=\"width:160px\" onchange=\"callFilters.rating=this.value;renderCalls()\">\n          <option value=\"\">כל הדירוגים</option>\n          <option value=\"high\" ${callFilters.rating==='high'?'selected':''}>מצוין (3.5 ומעלה)</option>\n          <option value=\"mid\" ${callFilters.rating==='mid'?'selected':''}>בינוני</option>\n          <option value=\"low\" ${callFilters.rating==='low'?'selected':''}>נמוך (מתחת ל־2.5)</option>\n          <option value=\"none\" ${callFilters.rating==='none'?'selected':''}>ללא דירוג</option>\n        </select>\n        <select class=\"inp\" style=\"width:180px\" onchange=\"callFilters.missing=this.value;renderCalls()\">\n          <option value=\"\">כל המצבים</option>\n          <option value=\"1\" ${callFilters.missing==='1'?'selected':''}>רק שיחות עם נתונים חסרים</option>\n        </select>\n        <select class=\"inp\" style=\"width:170px\" onchange=\"callFilters.suspicious=this.value;renderCalls()\">\n          <option value=\"\">כל השיחות</option>\n          <option value=\"1\" ${callFilters.suspicious==='1'?'selected':''}>רק שיחות חשודות</option>\n        </select>\n        <button class=\"btn\" onclick=\"callFilters={search:'',from:'',to:'',rating:'',status:'',missing:'',suspicious:'',archive:''};renderCalls()\">איפוס סינון</button>\n      </div>\n    </div>\n    ${rows.length?`<div class=\"cardx\" style=\"overflow:hidden\"><table>\n      <thead><tr><th>תאריך</th><th class=\"hide-sm\">טלפון</th><th>תורות</th><th class=\"hide-sm\">משך</th><th>זמן תגובה</th><th>דירוג</th><th class=\"hide-sm\">מצב</th></tr></thead>\n      <tbody>${rows.map(c=>`<tr onclick=\"location.hash='#/calls/${encodeURIComponent(c.call_id)}'\">\n        <td>${dt(c.start_at)}</td><td class=\"hide-sm muted\">${mask(c.phone)}</td><td>${c.turns_count}</td>\n        <td class=\"hide-sm\">${dur(c.duration_sec)}</td><td>${sec(c.avg_response)}</td><td>${ratePill(c.avg_rating)}</td>\n        <td class=\"hide-sm\">${c.data_missing?'<span class=\"pill pill-gold\">נתונים חסרים</span>':'<span class=\"pill pill-green\">מלא</span>'}</td></tr>`).join('')}\n      </tbody></table>\n      ${callPage.offset + rows.length < total ? `<div style=\"padding:12px;text-align:center\"><button class=\"btn\" onclick=\"callPage.offset+=callPage.limit;renderCalls(true)\">טען עוד (${total - callPage.offset - rows.length} נותרו)</button></div>` : ''}\n      </div>`\n    :`<div class=\"cardx\" style=\"padding:40px;text-align:center\"><h3 class=\"font-heading\" style=\"margin:0 0 6px\">לא נמצאו שיחות</h3>\n      <p class=\"muted\" style=\"margin:0\">${callFilters.archive==='1'?'אין שיחות בארכיון.':'תקופת האיסוף החדשה החלה. בצעו שיחה בקו והיא תופיע כאן אוטומטית תוך שניות. שיחות מלפני תחילת האיסוף נמצאות בארכיון.'}</p></div>`}\n  `);\n}\n\nasync function renderCall(id){\n  const d = await API('/api/calls/'+encodeURIComponent(id));\n  if(d.error){ document.getElementById('app').innerHTML = shell('calls','<div class=\"cardx\" style=\"padding:24px\">שיחה לא נמצאה.</div>'); return; }\n  const c = d.call, turns = d.turns||[], apis = d.api_logs||[], ratings = d.ratings||[];\n  const missing = turns.filter(t=>t.data_missing);\n  document.getElementById('app').innerHTML = shell('calls', `\n    <a href=\"#/calls\" class=\"muted\" style=\"text-decoration:none;font-size:13px\">→ חזרה לרשימת השיחות</a>\n    <div class=\"cardx\" style=\"padding:18px;margin:12px 0\">\n      <div style=\"display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px\">\n        <div><h2 class=\"font-heading\" style=\"font-size:20px;margin:0\">שיחה ${esc(String(c.call_id).slice(0,10))}</h2>\n        <p class=\"muted\" style=\"margin:6px 0 0;font-size:13px\">${dt(c.start_at)} · ${mask(c.phone)} · ${dur(c.duration_sec)} · ${c.turns_count} תורות · ${c.api_calls_count||0} קריאות API</p></div>\n        <div>${ratePill(c.avg_rating)}</div>\n      </div>\n    </div>\n    <div class=\"cardx\" style=\"padding:12px 14px;margin-bottom:12px;border-inline-start:3px solid hsl(var(--gold))\">\n      <strong style=\"font-size:13px\">על התמלולים</strong>\n      <p class=\"muted\" style=\"margin:4px 0 0;font-size:12px\">התמלול המוצג נוצר בדיעבד מהקובץ השמור במנוע QA, ולא נשמר מהמנוע שהקיף בזמן השיחה. תמלול מקורי של הקו יתווסף לאחר ששמירתו תופעל.</p>\n    </div>\n    ${(c.system||[]).length?`<h3 class=\"font-heading\" style=\"font-size:15px;margin:16px 0 8px\">הודעות מערכת (לא תור)</h3>\n      ${(c.system||[]).map(e=>`<div class=\"cardx\" style=\"padding:10px 12px;margin-bottom:8px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center\">\n        <span class=\"pill pill-gold\">${e.kind==='greeting'?'פתיח':'מערכת'}</span>\n        <span class=\"muted\" style=\"font-size:12px\">${dt(e.at)} · ${esc(e.audio_path||'')}</span></div>`).join('')}`:''}\n    <h3 class=\"font-heading\" style=\"font-size:17px;margin:18px 0 10px\">ציר זמן התורות</h3>\n    ${turns.map(t=>{\n      const cur = ratings.find(r=>r.turn_seq===t.seq && !r.superseded);\n      return `<div class=\"turn\" style=\"margin-bottom:10px\" data-seq=\"${t.seq}\">\n        <div style=\"display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center\">\n          <strong>תור ${t.seq}</strong>\n          <div style=\"display:flex;gap:6px;flex-wrap:wrap\">\n            <span class=\"pill ${t.confidence==='certain'?'pill-green':t.confidence==='probable'?'pill-gold':'pill-muted'}\">ודאות: ${L.conf[t.confidence]||t.confidence}</span>\n            ${t.data_missing?'<span class=\"pill pill-red\">נתון חסר</span>':''}\n          </div>\n        </div>\n        <p class=\"muted\" style=\"margin:6px 0 0;font-size:12px\">${dt(t.enter_at)} · משך ${dur(t.duration_sec)} · תגובת API: ${sec(t.response_sec)}</p>\n        <div style=\"display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:10px\" class=\"grid2\">\n          <div><div class=\"muted\" style=\"font-size:12px;font-weight:600;margin-bottom:4px\">מה העוזר שמע · תמלול בדיעבד (QA) ${stPill(t.q_state)}</div>\n            <p style=\"margin:0 0 8px;font-size:14px\">${t.question_transcript?esc(t.question_transcript):'<span class=\"muted\">'+(t.q_state==='saved'?'ממתין לתמלול':'תמלול טרם נקלט')+'</span>'}</p>\n            ${t.asr?`<div class=\"cardx\" style=\"padding:8px 10px;margin:0 0 8px;background:#f7f7f2\">\n              <div class=\"muted\" style=\"font-size:11px;font-weight:700\">תמלול מקורי מהקו (STT בזמן השיחה)</div>\n              <div style=\"font-size:13px\">${esc(t.asr.raw)||'<span class=\"muted\">ריק</span>'}</div>\n              ${t.asr.corrected?`<div class=\"muted\" style=\"font-size:11px;font-weight:700;margin-top:6px\">אחרי תיקון אוטומטי</div><div style=\"font-size:13px\">${esc(t.asr.fixed)}</div>`:''}\n            </div>`:''}\n            ${t.q_state==='saved'?`<audio controls preload=\"none\" src=\"/audio?k=${encodeURIComponent('audio:'+c.call_id+':'+t.seq+':q')}\"></audio>`:(t.q_state==='failed'?'<span class=\"pill pill-red\">הקלטה לא נשמרה</span>':'<span class=\"pill pill-muted\">ממתין לקליטה</span>')}\n          </div>\n          <div><div class=\"muted\" style=\"font-size:12px;font-weight:600;margin-bottom:4px\">מה העוזר ענה · תמלול בדיעבד (QA) ${stPill(t.a_state)}</div>\n            <p style=\"margin:0 0 8px;font-size:14px\">${t.answer_transcript?esc(t.answer_transcript):'<span class=\"muted\">'+(t.a_state==='saved'?'ממתין לתמלול':(t.answer_path?'התשובה טרם נשמרה':'אין נתיב תשובה'))+'</span>'}</p>\n            ${t.a_state==='saved'?`<audio controls preload=\"none\" src=\"/audio?k=${encodeURIComponent('audio:'+c.call_id+':'+t.seq+':a')}\"></audio>`:(t.a_state==='failed'?'<span class=\"pill pill-red\">קובץ התשובה נמחק בימות</span>':'<span class=\"pill pill-muted\">ממתין לשמירה</span>')}\n          </div>\n        </div>\n        <div style=\"margin-top:12px;border-top:1px solid hsl(var(--border));padding-top:10px\">\n          <div class=\"muted\" style=\"font-size:12px;font-weight:600;margin-bottom:6px\">דירוג התור:</div>\n          <div class=\"rate\">${[1,2,3,4].map(k=>`<button data-k=\"${k}\" class=\"${cur&&cur.score===k?'on':''}\" onclick=\"saveRating('${esc(c.call_id)}',${t.seq},${k},this)\">${L.rating[k]}</button>`).join('')}</div>\n          <div style=\"display:flex;gap:8px;margin-top:8px;flex-wrap:wrap\">\n            <input class=\"inp\" style=\"flex:1;min-width:200px\" placeholder=\"הערה לדירוג (אופציונלי)\" value=\"${cur?esc(cur.note||''):''}\" id=\"note-${t.seq}\">\n            <button class=\"btn\" onclick=\"saveRating('${esc(c.call_id)}',${t.seq},null,document.querySelector('[data-seq=\\\\'${t.seq}\\\\'] .rate .on'))\">שמור דירוג</button>\n          </div>\n          <p class=\"muted\" style=\"font-size:11px;margin:6px 0 0\">${cur?'דירוג נוכחי: '+cur.score+' · '+dt(cur.rated_at)+' · הקודם נשמר בהיסטוריה':'טרם דורג'}</p>\n        </div>\n      </div>`}).join('')}\n    <h3 class=\"font-heading\" style=\"font-size:17px;margin:20px 0 10px\">קריאות API</h3>\n    <div class=\"cardx\" style=\"overflow:hidden\"><table>\n      <thead><tr><th>זמן</th><th>שלוחה</th><th class=\"hide-sm\">סוג תשובה</th><th class=\"hide-sm\">אודיו</th></tr></thead>\n      <tbody>${apis.length?apis.map(a=>`<tr><td>${dt(a.at)}</td><td>${esc(a.extension||'3')}</td><td class=\"hide-sm\">${esc(a.answer_type||'—')}</td><td class=\"hide-sm muted\" style=\"direction:ltr;text-align:left;font-size:11px\">${esc(a.audio_path||'—')}</td></tr>`).join(''):'<tr><td colspan=\"4\" class=\"muted\">אין רשומות API לשיחה זו</td></tr>'}</tbody>\n    </table></div>\n    <h3 class=\"font-heading\" style=\"font-size:17px;margin:20px 0 10px\">תורות עם נתונים חסרים</h3>\n    <div class=\"cardx\" style=\"padding:14px\">\n      ${missing.length?`<ul style=\"margin:0;padding-inline-start:18px\">${missing.map(t=>`<li style=\"font-size:13px;margin:4px 0\">תור ${t.seq}: חסר ${[!t.question_path&&'נתיב הקלטה',!t.answer_path&&'נתיב אודיו תשובה'].filter(Boolean).join(', ')||'תמלול'}</li>`).join('')}</ul>`:'<p class=\"muted\" style=\"margin:0;font-size:13px\">לא נמצאו נתונים חסרים בשיחה זו</p>'}\n    </div>\n  `);\n}\n\nasync function saveRating(callId, seq, k, btn){\n  const box = document.querySelector(`[data-seq=\"${seq}\"]`);\n  const chosen = k || (box.querySelector('.rate .on')?.dataset.k);\n  if(!chosen){ alert('בחר דירוג'); return; }\n  box.querySelectorAll('.rate button').forEach(b=>b.classList.toggle('on', b.dataset.k===String(chosen)));\n  const note = document.getElementById('note-'+seq)?.value || '';\n  const r = await fetch('/api/ratings',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({call_id:callId,turn_seq:seq,score:+chosen,note})});\n  if(r.ok) { const p = box.querySelector('p.muted:last-of-type'); if(p) p.textContent='הדירוג נשמר כעת, הקודם נשמר בהיסטוריה'; }\n  else alert('שמירת הדירוג נכשלה');\n}\n\nasync function renderIssues(){\n  const d = await API('/api/issues');\n  const auto = d.auto||[], manual = d.manual||[];\n  const sevPill = s => s==='high'?'pill-red':(s==='mid'?'pill-gold':'pill-muted');\n  document.getElementById('app').innerHTML = shell('issues', `\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px\">\n      <div><h2 class=\"font-heading\" style=\"font-size:20px;margin:0\">תקלות וקבוצות כשל</h2>\n      <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">זיהוי אוטומטי של דפוסים חוזרים מתוך השיחות, גם בלי דירוג משתמש.</p></div>\n      <span class=\"pill pill-muted\">${auto.length} קבוצות אוטומטיות · ${manual.length} ידניות</span>\n    </div>\n    ${auto.length?auto.map(a=>`<div class=\"cardx\" style=\"padding:14px;margin-bottom:10px;cursor:pointer\" onclick=\"location.hash='#/issues/auto_${a.signature}'\">\n      <div style=\"display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center\">\n        <strong>${esc(a.title)}</strong>\n        <div style=\"display:flex;gap:6px\">\n          <span class=\"pill ${sevPill(a.severity)}\">חומרה ${a.severity==='high'?'גבוהה':(a.severity==='mid'?'בינונית':'נמוכה')}</span>\n          <span class=\"pill pill-muted\">${a.count} שיחות</span>\n        </div>\n      </div>\n      <p class=\"muted\" style=\"font-size:13px;margin:8px 0 0\">אחרונה: ${dt(a.last_at)}</p>\n      <div style=\"display:flex;gap:6px;flex-wrap:wrap;margin-top:8px\">\n        ${(a.calls||[]).map(id=>`<a class=\"pill pill-muted\" href=\"#/calls/${encodeURIComponent(id)}\" style=\"text-decoration:none\">${id.slice(0,6)}</a>`).join('')}\n      </div>\n    </div>`).join(''):`<div class=\"cardx\" style=\"padding:30px;text-align:center\"><h3 class=\"font-heading\" style=\"margin:0 0 6px\">אין קבוצות כשל</h3><p class=\"muted\" style=\"margin:0\">הזיהוי האוטומטי ירוץ אחרי הסנכרון הבא.</p></div>`}\n    ${manual.length?`<h3 class=\"font-heading\" style=\"margin:18px 0 10px;font-size:17px\">תקלות ידניות</h3>`+manual.map(i=>`<div class=\"cardx\" style=\"padding:14px;margin-bottom:10px\">\n      <div style=\"display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap\">\n        <strong>${esc(i.title)}</strong>\n        <div style=\"display:flex;gap:6px\"><span class=\"pill pill-muted\">${L.issueStatus[i.status]||i.status}</span>\n        <span class=\"pill ${i.severity>=4?'pill-red':'pill-gold'}\">חומרה ${i.severity||'—'}</span></div>\n      </div>\n      <p class=\"muted\" style=\"font-size:13px;margin:6px 0 0\">${esc(i.description||'')}</p>\n    </div>`).join(''):''}\n  `);\n}\n\n\nasync function renderIssue(id){\n  const d = await API('/api/issues/'+encodeURIComponent(id));\n  const it = d.issue, calls = d.calls||[], fixes = d.fixes||[], runs = d.testruns||[];\n  const sev = it.severity==='high'?'pill-red':(it.severity==='mid'?'pill-gold':'pill-muted');\n  const sevTxt = it.severity==='high'?'גבוהה':(it.severity==='mid'?'בינונית':'נמוכה');\n  const fixStatus = f => L.fixStatus[f.status]||f.status;\n  document.getElementById('app').innerHTML = shell('issues', `\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px\">\n      <div style=\"display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center\">\n        <div>\n          <a href=\"#/issues\" class=\"muted\" style=\"font-size:13px;text-decoration:none\">→ חזרה לתקלות</a>\n          <h2 class=\"font-heading\" style=\"font-size:21px;margin:6px 0 0\">${esc(it.title)}</h2>\n          <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">${d.total_calls||calls.length} שיחות מושפעות${it.signature?' · דפוס: '+esc(it.signature):''}</p>\n        </div>\n        <span class=\"pill ${sev}\">חומרה ${sevTxt}</span>\n      </div>\n    </div>\n\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px\">\n      <h3 class=\"font-heading\" style=\"font-size:16px;margin:0 0 10px\">סיבת שורש</h3>\n      <textarea class=\"inp\" id=\"rc\" rows=\"3\" style=\"width:100%;resize:vertical\" placeholder=\"מה גרם לתקלה בפועל, על סמך הראיות\">${esc(it.root_cause||'')}</textarea>\n      <div style=\"display:flex;gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap\">\n        <select class=\"inp\" id=\"conf\" style=\"width:170px\">\n          <option value=\"\">רמת ביטחון</option>\n          ${[1,2,3,4,5].map(n=>`<option value=\"${n}\" ${it.confidence==n?'selected':''}>ביטחון ${n}/5</option>`).join('')}\n        </select>\n        ${it.manual===false?'':`<select class=\"inp\" id=\"istat\" style=\"width:180px\">\n          ${Object.entries(L.issueStatus).map(([k,v])=>`<option value=\"${k}\" ${it.status===k?'selected':''}>${v}</option>`).join('')}\n        </select>`}\n        <button class=\"btn btn-primary\" onclick=\"saveRootCause('${it.id}')\">שמור</button>\n        <span id=\"rcmsg\" class=\"muted\" style=\"font-size:13px\"></span>\n      </div>\n    </div>\n\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px\">\n      <h3 class=\"font-heading\" style=\"font-size:16px;margin:0 0 10px\">ראיות · שיחות מושפעות</h3>\n      ${calls.length?`<table><thead><tr><th>תאריך</th><th>תורות</th><th>זמן תגובה</th><th>דירוג</th><th>חסר</th></tr></thead><tbody>\n        ${calls.slice(0,20).map(c=>`<tr onclick=\"location.hash='#/calls/${encodeURIComponent(c.call_id)}'\" style=\"cursor:pointer\">\n          <td>${dt(c.start_at)}</td><td>${c.turns_count}</td><td>${sec(c.avg_response)}</td><td>${ratePill(c.avg_rating)}</td><td>${c.missing||0}</td></tr>`).join('')}\n      </tbody></table>`:'<p class=\"muted\" style=\"margin:0\">אין שיחות מקושרות.</p>'}\n    </div>\n\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px\">\n      <h3 class=\"font-heading\" style=\"font-size:16px;margin:0 0 10px\">הצעת תיקון</h3>\n      <input class=\"inp\" id=\"fdesc\" placeholder=\"תיאור התיקון\" style=\"width:100%;margin-bottom:8px\">\n      <textarea class=\"inp\" id=\"fchange\" rows=\"3\" placeholder=\"השינוי המוצע בפועל (מה משנים ואיפה)\" style=\"width:100%;resize:vertical;margin-bottom:8px\"></textarea>\n      <input class=\"inp\" id=\"frisk\" placeholder=\"סיכונים אפשריים\" style=\"width:100%;margin-bottom:8px\">\n      <button class=\"btn btn-primary\" onclick=\"addFix('${it.id}')\">צור הצעת תיקון</button>\n    </div>\n\n    ${fixes.length?fixes.map(f=>`<div class=\"cardx\" style=\"padding:14px;margin-bottom:10px\">\n      <div style=\"display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap\">\n        <strong>${esc(f.description||'תיקון')}</strong>\n        <span class=\"pill ${f.status==='verified'?'pill-green':(f.status==='failed'||f.status==='rolled_back'?'pill-red':'pill-gold')}\">${fixStatus(f)}</span>\n      </div>\n      <p class=\"muted\" style=\"font-size:13px;margin:8px 0 0\">${esc(f.proposed_change||'')}</p>\n      ${f.risk?`<p class=\"muted\" style=\"font-size:12px;margin:6px 0 0\">סיכון: ${esc(f.risk)}</p>`:''}\n      <div style=\"display:flex;gap:6px;flex-wrap:wrap;margin-top:10px\">\n        ${['approved','applied','verified','failed','rolled_back'].map(st=>`<button class=\"btn\" onclick=\"setFixStatus('${f.id}','${st}')\">${L.fixStatus[st]}</button>`).join('')}\n      </div>\n      <div style=\"display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;align-items:center\">\n        <input class=\"inp\" id=\"tr_${f.id}\" placeholder=\"מה נבדק (תרחישים)\" style=\"flex:1;min-width:180px\">\n        <input class=\"inp\" id=\"tp_${f.id}\" type=\"number\" placeholder=\"עברו\" style=\"width:90px\">\n        <input class=\"inp\" id=\"tf_${f.id}\" type=\"number\" placeholder=\"נכשלו\" style=\"width:90px\">\n        <button class=\"btn\" onclick=\"addTestRun('${f.id}')\">רשום בדיקה</button>\n      </div>\n      <div class=\"muted\" style=\"font-size:12px;margin-top:8px\">${(f.history||[]).map(h=>`${dt(h.at)} · ${L.fixStatus[h.status]||h.status}`).join(' → ')}</div>\n    </div>`).join(''):''}\n\n    ${runs.length?`<div class=\"cardx\" style=\"padding:14px\">\n      <h3 class=\"font-heading\" style=\"font-size:15px;margin:0 0 8px\">בדיקות</h3>\n      ${runs.map(r=>`<div style=\"padding:6px 0;border-bottom:1px solid hsl(var(--border));font-size:13px\">\n        ${dt(r.at)} · ${esc(r.cases||'')} · עברו ${r.passed} · נכשלו ${r.failed}${r.regression_ok?' · רגרסיה תקינה':''}</div>`).join('')}\n    </div>`:''}\n  `);\n}\nasync function saveRootCause(id){\n  const body = { root_cause: $('#rc').value, confidence: $('#conf').value ? Number($('#conf').value) : null };\n  if($('#istat')) body.status = $('#istat').value;\n  await API('/api/issues/'+encodeURIComponent(id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)});\n  $('#rcmsg').textContent='נשמר';\n}\nasync function addFix(issueId){\n  await API('/api/fixes', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({\n    issue_id: issueId, description: $('#fdesc').value, proposed_change: $('#fchange').value,\n    risk: $('#frisk').value, root_cause: $('#rc') ? $('#rc').value : '' })});\n  renderIssue(issueId);\n}\nasync function setFixStatus(fixId, status){\n  await API('/api/fixes/'+encodeURIComponent(fixId), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({status})});\n  route();\n}\nasync function addTestRun(fixId){\n  await API('/api/testruns', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({\n    fix_id: fixId, cases: $('#tr_'+fixId).value, passed: Number($('#tp_'+fixId).value||0), failed: Number($('#tf_'+fixId).value||0) })});\n  route();\n}\n\nasync function renderFixes(){\n  const d = await API('/api/fixes');\n  const items = d.fixes||[];\n  document.getElementById('app').innerHTML = shell('fixes', `\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px\"><h2 class=\"font-heading\" style=\"font-size:20px;margin:0\">תיקונים</h2>\n    <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">כל תיקון מוצע מוצג לאישור לפני יישום. אין שינוי אוטומטי במערכת החיה.</p></div>\n    ${items.length?items.map(f=>`<div class=\"cardx\" style=\"padding:14px;margin-bottom:10px\">\n      <div style=\"display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap\"><strong>${esc(f.description||'תיקון')}</strong>\n      <span class=\"pill pill-muted\">${L.fixStatus[f.status]||f.status}</span></div>\n      <p class=\"muted\" style=\"font-size:13px;margin:6px 0 0\">${esc(f.proposed_change||'')}</p></div>`).join(''):`<div class=\"cardx\" style=\"padding:40px;text-align:center\"><p class=\"muted\" style=\"margin:0\">אין תיקונים מתועדים עדיין.</p></div>`}\n  `);\n}\n\nasync function renderSync(){\n  const d = await API('/api/sync-jobs');\n  const jobs = d.jobs||[];\n  document.getElementById('app').innerHTML = shell('sync', `\n    <div class=\"cardx\" style=\"padding:16px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px\">\n      <div><h2 class=\"font-heading\" style=\"font-size:20px;margin:0\">סנכרון</h2>\n      <p class=\"muted\" style=\"margin:4px 0 0;font-size:13px\">מצב הריצות האחרונות מול ימות המשיח.</p></div>\n      <button class=\"btn btn-primary\" onclick=\"runSync(this)\">סנכרון ידני</button>\n    </div>\n    <div class=\"cardx\" style=\"overflow:hidden\"><table>\n      <thead><tr><th>התחלה</th><th>סיום</th><th>סטטוס</th><th class=\"hide-sm\">חודשים</th><th>שיחות חדשות</th><th>תורות חדשות</th></tr></thead>\n      <tbody>${jobs.length?jobs.map(j=>`<tr><td>${dt(j.started_at)}</td><td>${dt(j.finished_at)}</td>\n        <td><span class=\"pill ${j.status==='ok'?'pill-green':j.status==='partial'?'pill-gold':'pill-red'}\">${L.syncStatus[j.status]||j.status}</span></td>\n        <td class=\"hide-sm muted\">${esc(j.months_scanned||'')}</td><td>${j.calls_new||0}</td><td>${j.turns_new||0}</td></tr>`).join(''):'<tr><td colspan=\"6\" class=\"muted\">עוד לא רצה סנכרון</td></tr>'}</tbody>\n    </table></div>`);\n}\nasync function runSync(btn){\n  btn.disabled=true; btn.textContent='מסנכרן…';\n  const r = await fetch('/api/sync-now',{method:'POST',credentials:'same-origin'});\n  const d = await r.json().catch(()=>({}));\n  btn.disabled=false; btn.textContent='סנכרון ידני';\n  alert(d.ok?`הסתיים: ${d.calls_new||0} שיחות חדשות, ${d.turns_new||0} תורות חדשות${(d.errors&&d.errors.length)?' · שגיאות: '+d.errors.join(', '):''}`:'הסנכרון נכשל: '+(d.error||'שגיאה'));\n  renderSync();\n}\n\nfunction renderExport(){\n  document.getElementById('app').innerHTML = shell('export', `\n    <div class=\"cardx\" style=\"padding:16px\">\n      <h2 class=\"font-heading\" style=\"font-size:20px;margin:0 0 6px\">ייצוא וחבילת עבודה</h2>\n      <p class=\"muted\" style=\"margin:0 0 14px;font-size:13px\">גיבוי מלא של הנתונים בפורמט JSON, ומסמך סיכום להמשך עבודה בכל כלי אחר. מספרי טלפון מוסתרים בייצוא.</p>\n      <div style=\"display:flex;gap:10px;flex-wrap:wrap\">\n        <a class=\"btn btn-primary\" href=\"/api/export?format=json\" download=\"voice-qa-backup.json\">הורדת גיבוי JSON</a>\n        <a class=\"btn\" href=\"/api/export?format=md\" download=\"voice-qa-report.md\">דוח עבודה (Markdown)</a>\n      </div>\n      <p class=\"muted\" style=\"font-size:12px;margin:14px 0 0\">הייצוא אינו כולל סיסמאות, טוקנים או מפתחות.</p>\n    </div>`);\n}\n\nboot();\n</script>\n</body></html>\n";
const CSS = "@import \"https://fonts.googleapis.com/css2?family=Assistant:wght@300;400;500;600;700&family=Frank+Ruhl+Libre:wght@400;500;700;900&display=swap\";*,:before,:after,::backdrop{--tw-border-spacing-x:0;--tw-border-spacing-y:0;--tw-translate-x:0;--tw-translate-y:0;--tw-rotate:0;--tw-skew-x:0;--tw-skew-y:0;--tw-scale-x:1;--tw-scale-y:1;--tw-pan-x: ;--tw-pan-y: ;--tw-pinch-zoom: ;--tw-scroll-snap-strictness:proximity;--tw-gradient-from-position: ;--tw-gradient-via-position: ;--tw-gradient-to-position: ;--tw-ordinal: ;--tw-slashed-zero: ;--tw-numeric-figure: ;--tw-numeric-spacing: ;--tw-numeric-fraction: ;--tw-ring-inset: ;--tw-ring-offset-width:0px;--tw-ring-offset-color:#fff;--tw-ring-color:#3b82f680;--tw-ring-offset-shadow:0 0 #0000;--tw-ring-shadow:0 0 #0000;--tw-shadow:0 0 #0000;--tw-shadow-colored:0 0 #0000;--tw-blur: ;--tw-brightness: ;--tw-contrast: ;--tw-grayscale: ;--tw-hue-rotate: ;--tw-invert: ;--tw-saturate: ;--tw-sepia: ;--tw-drop-shadow: ;--tw-backdrop-blur: ;--tw-backdrop-brightness: ;--tw-backdrop-contrast: ;--tw-backdrop-grayscale: ;--tw-backdrop-hue-rotate: ;--tw-backdrop-invert: ;--tw-backdrop-opacity: ;--tw-backdrop-saturate: ;--tw-backdrop-sepia: ;--tw-contain-size: ;--tw-contain-layout: ;--tw-contain-paint: ;--tw-contain-style: }*,:before,:after{box-sizing:border-box;border:0 solid #e5e7eb}:before,:after{--tw-content:\"\"}html,:host{-webkit-text-size-adjust:100%;tab-size:4;font-feature-settings:normal;font-variation-settings:normal;-webkit-tap-highlight-color:transparent;font-family:ui-sans-serif,system-ui,sans-serif,Apple Color Emoji,Segoe UI Emoji,Segoe UI Symbol,Noto Color Emoji;line-height:1.5}body{line-height:inherit;margin:0}hr{height:0;color:inherit;border-top-width:1px}abbr:where([title]){-webkit-text-decoration:underline dotted;text-decoration:underline dotted}h1,h2,h3,h4,h5,h6{font-size:inherit;font-weight:inherit}a{color:inherit;-webkit-text-decoration:inherit;text-decoration:inherit}b,strong{font-weight:bolder}code,kbd,samp,pre{font-family:var(--font-mono);font-feature-settings:normal;font-variation-settings:normal;font-size:1em}small{font-size:80%}sub,sup{vertical-align:baseline;font-size:75%;line-height:0;position:relative}sub{bottom:-.25em}sup{top:-.5em}table{text-indent:0;border-color:inherit;border-collapse:collapse}button,input,optgroup,select,textarea{font-feature-settings:inherit;font-variation-settings:inherit;font-family:inherit;font-size:100%;font-weight:inherit;line-height:inherit;letter-spacing:inherit;color:inherit;margin:0;padding:0}button,select{text-transform:none}button,input:where([type=button]),input:where([type=reset]),input:where([type=submit]){-webkit-appearance:button;background-color:#0000;background-image:none}:-moz-focusring{outline:auto}:-moz-ui-invalid{box-shadow:none}progress{vertical-align:baseline}::-webkit-inner-spin-button{height:auto}::-webkit-outer-spin-button{height:auto}[type=search]{-webkit-appearance:textfield;outline-offset:-2px}::-webkit-search-decoration{-webkit-appearance:none}::-webkit-file-upload-button{-webkit-appearance:button;font:inherit}summary{display:list-item}blockquote,dl,dd,h1,h2,h3,h4,h5,h6,hr,figure,p,pre{margin:0}fieldset{margin:0;padding:0}legend{padding:0}ol,ul,menu{margin:0;padding:0;list-style:none}dialog{padding:0}textarea{resize:vertical}input::-moz-placeholder{opacity:1;color:#9ca3af}textarea::-moz-placeholder{opacity:1;color:#9ca3af}input::placeholder,textarea::placeholder{opacity:1;color:#9ca3af}button,[role=button]{cursor:pointer}:disabled{cursor:default}img,svg,video,canvas,audio,iframe,embed,object{vertical-align:middle;display:block}img,video{max-width:100%;height:auto}[hidden]:where(:not([hidden=until-found])){display:none}:root{--background:40 30% 97%;--foreground:200 25% 12%;--card:0 0% 100%;--card-foreground:200 25% 12%;--popover:0 0% 100%;--popover-foreground:200 25% 12%;--primary:168 42% 17%;--primary-foreground:40 30% 97%;--secondary:40 20% 92%;--secondary-foreground:200 25% 15%;--muted:40 18% 93%;--muted-foreground:200 10% 42%;--accent:40 30% 90%;--accent-foreground:200 25% 12%;--destructive:356 65% 50%;--destructive-foreground:0 0% 100%;--border:40 14% 87%;--input:40 14% 87%;--ring:168 42% 30%;--gold:32 72% 45%;--gold-soft:38 80% 93%;--success:158 45% 32%;--success-soft:158 45% 94%;--danger:356 62% 48%;--danger-soft:356 70% 96%;--chart-1:168 42% 27%;--chart-2:32 72% 52%;--chart-3:200 25% 40%;--chart-4:158 45% 45%;--chart-5:356 62% 58%;--radius:.9rem;--font-heading:\"Frank Ruhl Libre\", \"Times New Roman\", serif;--font-body:\"Assistant\", ui-sans-serif, system-ui, sans-serif;--font-display:\"Frank Ruhl Libre\", \"Times New Roman\", serif;--font-mono:ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;--sidebar-background:40 30% 97%;--sidebar-foreground:200 25% 20%;--sidebar-primary:168 42% 17%;--sidebar-primary-foreground:40 30% 97%;--sidebar-accent:40 25% 92%;--sidebar-accent-foreground:200 25% 12%;--sidebar-border:40 14% 87%;--sidebar-ring:168 42% 30%}.dark{--background:200 24% 8%;--foreground:40 25% 95%;--card:200 22% 11%;--card-foreground:40 25% 95%;--popover:200 22% 11%;--popover-foreground:40 25% 95%;--primary:158 45% 62%;--primary-foreground:200 24% 9%;--secondary:200 18% 16%;--secondary-foreground:40 25% 95%;--muted:200 18% 16%;--muted-foreground:40 10% 65%;--accent:200 18% 18%;--accent-foreground:40 25% 95%;--destructive:356 60% 45%;--destructive-foreground:0 0% 100%;--border:200 15% 20%;--input:200 15% 20%;--ring:158 45% 55%;--gold:36 80% 62%;--gold-soft:36 40% 18%;--success:158 45% 58%;--success-soft:158 30% 16%;--danger:356 70% 65%;--danger-soft:356 30% 18%;--sidebar-background:200 24% 8%;--sidebar-foreground:40 25% 90%;--sidebar-primary:158 45% 62%;--sidebar-primary-foreground:200 24% 9%;--sidebar-accent:200 18% 16%;--sidebar-accent-foreground:40 25% 95%;--sidebar-border:200 15% 20%;--sidebar-ring:158 45% 55%}*{border-color:hsl(var(--border));outline-color:hsl(var(--ring) / .5)}body{background-color:hsl(var(--background));font-family:var(--font-body);color:hsl(var(--foreground));-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;font-feature-settings:\"kern\" 1}h1,h2,h3{font-family:var(--font-heading)}.container{width:100%}@media (width>=640px){.container{max-width:640px}}@media (width>=768px){.container{max-width:768px}}@media (width>=1024px){.container{max-width:1024px}}@media (width>=1280px){.container{max-width:1280px}}@media (width>=1536px){.container{max-width:1536px}}.sr-only{clip:rect(0, 0, 0, 0);white-space:nowrap;border-width:0;width:1px;height:1px;margin:-1px;padding:0;position:absolute;overflow:hidden}.pointer-events-none{pointer-events:none}.pointer-events-auto{pointer-events:auto}.visible{visibility:visible}.invisible{visibility:hidden}.static{position:static}.fixed{position:fixed}.absolute{position:absolute}.relative{position:relative}.sticky{position:sticky}.inset-0{inset:0}.inset-x-0{left:0;right:0}.inset-y-0{top:0;bottom:0}.-bottom-12{bottom:-3rem}.-left-12{left:-3rem}.-right-12{right:-3rem}.-top-12{top:-3rem}.bottom-0{bottom:0}.left-0{left:0}.left-1{left:.25rem}.left-1\\/2{left:50%}.left-2{left:.5rem}.left-3{left:.75rem}.left-\\[50\\%\\]{left:50%}.right-0{right:0}.right-1{right:.25rem}.right-2{right:.5rem}.right-3{right:.75rem}.right-4{right:1rem}.top-0{top:0}.top-1\\.5{top:.375rem}.top-1\\/2{top:50%}.top-2{top:.5rem}.top-3\\.5{top:.875rem}.top-4{top:1rem}.top-5{top:1.25rem}.top-\\[1px\\]{top:1px}.top-\\[50\\%\\]{top:50%}.top-\\[60\\%\\]{top:60%}.top-full{top:100%}.z-10{z-index:10}.z-20{z-index:20}.z-30{z-index:30}.z-50{z-index:50}.z-\\[100\\]{z-index:100}.z-\\[1\\]{z-index:1}.-mx-1{margin-left:-.25rem;margin-right:-.25rem}.mx-2{margin-left:.5rem;margin-right:.5rem}.mx-3\\.5{margin-left:.875rem;margin-right:.875rem}.mx-auto{margin-left:auto;margin-right:auto}.my-0\\.5{margin-top:.125rem;margin-bottom:.125rem}.my-1{margin-top:.25rem;margin-bottom:.25rem}.-ml-4{margin-left:-1rem}.-mt-4{margin-top:-1rem}.mb-1{margin-bottom:.25rem}.mb-2{margin-bottom:.5rem}.mb-3{margin-bottom:.75rem}.mb-4{margin-bottom:1rem}.mb-6{margin-bottom:1.5rem}.mb-8{margin-bottom:2rem}.ml-1{margin-left:.25rem}.ml-auto{margin-left:auto}.mr-1{margin-right:.25rem}.mr-2{margin-right:.5rem}.ms-auto{margin-inline-start:auto}.mt-0\\.5{margin-top:.125rem}.mt-1{margin-top:.25rem}.mt-1\\.5{margin-top:.375rem}.mt-2{margin-top:.5rem}.mt-24{margin-top:6rem}.mt-3{margin-top:.75rem}.mt-4{margin-top:1rem}.mt-5{margin-top:1.25rem}.mt-6{margin-top:1.5rem}.mt-auto{margin-top:auto}.block{display:block}.inline-block{display:inline-block}.inline{display:inline}.flex{display:flex}.inline-flex{display:inline-flex}.table{display:table}.grid{display:grid}.hidden{display:none}.aspect-square{aspect-ratio:1}.aspect-video{aspect-ratio:16/9}.size-4{width:1rem;height:1rem}.h-1\\.5{height:.375rem}.h-10{height:2.5rem}.h-11{height:2.75rem}.h-12{height:3rem}.h-14{height:3.5rem}.h-16{height:4rem}.h-2{height:.5rem}.h-2\\.5{height:.625rem}.h-3{height:.75rem}.h-3\\.5{height:.875rem}.h-36{height:9rem}.h-4{height:1rem}.h-5{height:1.25rem}.h-6{height:1.5rem}.h-7{height:1.75rem}.h-8{height:2rem}.h-9{height:2.25rem}.h-\\[1px\\]{height:1px}.h-\\[var\\(--radix-navigation-menu-viewport-height\\)\\]{height:var(--radix-navigation-menu-viewport-height)}.h-\\[var\\(--radix-select-trigger-height\\)\\]{height:var(--radix-select-trigger-height)}.h-auto{height:auto}.h-full{height:100%}.h-px{height:1px}.h-svh{height:100svh}.max-h-96{max-height:24rem}.max-h-\\[300px\\]{max-height:300px}.max-h-screen{max-height:100vh}.min-h-0{min-height:0}.min-h-\\[2rem\\]{min-height:2rem}.min-h-\\[60px\\]{min-height:60px}.min-h-screen{min-height:100vh}.min-h-svh{min-height:100svh}.w-0{width:0}.w-1{width:.25rem}.w-10{width:2.5rem}.w-11{width:2.75rem}.w-14{width:3.5rem}.w-2{width:.5rem}.w-2\\.5{width:.625rem}.w-3{width:.75rem}.w-3\\.5{width:.875rem}.w-3\\/4{width:75%}.w-36{width:9rem}.w-4{width:1rem}.w-5{width:1.25rem}.w-6{width:1.5rem}.w-64{width:16rem}.w-7{width:1.75rem}.w-72{width:18rem}.w-8{width:2rem}.w-9{width:2.25rem}.w-\\[--sidebar-width\\]{width:var(--sidebar-width)}.w-\\[100px\\]{width:100px}.w-\\[140px\\]{width:140px}.w-\\[1px\\]{width:1px}.w-auto{width:auto}.w-full{width:100%}.w-max{width:max-content}.w-px{width:1px}.min-w-0{min-width:0}.min-w-10{min-width:2.5rem}.min-w-5{min-width:1.25rem}.min-w-8{min-width:2rem}.min-w-9{min-width:2.25rem}.min-w-\\[10rem\\]{min-width:10rem}.min-w-\\[12rem\\]{min-width:12rem}.min-w-\\[620px\\]{min-width:620px}.min-w-\\[860px\\]{min-width:860px}.min-w-\\[880px\\]{min-width:880px}.min-w-\\[8rem\\]{min-width:8rem}.min-w-\\[var\\(--radix-select-trigger-width\\)\\]{min-width:var(--radix-select-trigger-width)}.max-w-2xl{max-width:42rem}.max-w-6xl{max-width:72rem}.max-w-\\[--skeleton-width\\]{max-width:var(--skeleton-width)}.max-w-\\[280px\\]{max-width:280px}.max-w-lg{max-width:32rem}.max-w-max{max-width:max-content}.max-w-md{max-width:28rem}.flex-1{flex:1}.shrink-0{flex-shrink:0}.grow{flex-grow:1}.grow-0{flex-grow:0}.basis-full{flex-basis:100%}.caption-bottom{caption-side:bottom}.border-collapse{border-collapse:collapse}.-translate-x-1\\/2{--tw-translate-x:-50%;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.-translate-x-px{--tw-translate-x:-1px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.-translate-y-1\\/2{--tw-translate-y:-50%;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.translate-x-\\[-50\\%\\]{--tw-translate-x:-50%;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.translate-x-px{--tw-translate-x:1px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.translate-y-\\[-50\\%\\]{--tw-translate-y:-50%;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.rotate-45{--tw-rotate:45deg;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.rotate-90{--tw-rotate:90deg;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.transform{transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}@keyframes pulse{50%{opacity:.5}}.animate-pulse{animation:2s cubic-bezier(.4,0,.6,1) infinite pulse}@keyframes spin{to{transform:rotate(360deg)}}.animate-spin{animation:1s linear infinite spin}.cursor-default{cursor:default}.cursor-pointer{cursor:pointer}.touch-none{touch-action:none}.select-none{-webkit-user-select:none;user-select:none}.list-inside{list-style-position:inside}.list-decimal{list-style-type:decimal}.list-disc{list-style-type:disc}.list-none{list-style-type:none}.grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.flex-row{flex-direction:row}.flex-col{flex-direction:column}.flex-col-reverse{flex-direction:column-reverse}.flex-wrap{flex-wrap:wrap}.items-start{align-items:flex-start}.items-end{align-items:flex-end}.items-center{align-items:center}.items-baseline{align-items:baseline}.items-stretch{align-items:stretch}.justify-center{justify-content:center}.justify-between{justify-content:space-between}.gap-0\\.5{gap:.125rem}.gap-1{gap:.25rem}.gap-1\\.5{gap:.375rem}.gap-2{gap:.5rem}.gap-2\\.5{gap:.625rem}.gap-3{gap:.75rem}.gap-4{gap:1rem}.gap-6{gap:1.5rem}.space-x-1>:not([hidden])~:not([hidden]){--tw-space-x-reverse:0;margin-right:calc(.25rem * var(--tw-space-x-reverse));margin-left:calc(.25rem * calc(1 - var(--tw-space-x-reverse)))}.space-x-4>:not([hidden])~:not([hidden]){--tw-space-x-reverse:0;margin-right:calc(1rem * var(--tw-space-x-reverse));margin-left:calc(1rem * calc(1 - var(--tw-space-x-reverse)))}.space-y-0\\.5>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(.125rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(.125rem * var(--tw-space-y-reverse))}.space-y-1>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(.25rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(.25rem * var(--tw-space-y-reverse))}.space-y-1\\.5>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(.375rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(.375rem * var(--tw-space-y-reverse))}.space-y-2>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(.5rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(.5rem * var(--tw-space-y-reverse))}.space-y-2\\.5>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(.625rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(.625rem * var(--tw-space-y-reverse))}.space-y-3>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(.75rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(.75rem * var(--tw-space-y-reverse))}.space-y-4>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(1rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(1rem * var(--tw-space-y-reverse))}.space-y-5>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(1.25rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(1.25rem * var(--tw-space-y-reverse))}.space-y-6>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(1.5rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(1.5rem * var(--tw-space-y-reverse))}.space-y-7>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(1.75rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(1.75rem * var(--tw-space-y-reverse))}.space-y-8>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(2rem * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(2rem * var(--tw-space-y-reverse))}.divide-y>:not([hidden])~:not([hidden]){--tw-divide-y-reverse:0;border-top-width:calc(1px * calc(1 - var(--tw-divide-y-reverse)));border-bottom-width:calc(1px * var(--tw-divide-y-reverse))}.divide-border>:not([hidden])~:not([hidden]){border-color:hsl(var(--border))}.self-center{align-self:center}.overflow-auto{overflow:auto}.overflow-hidden{overflow:hidden}.overflow-x-auto{overflow-x:auto}.overflow-y-auto{overflow-y:auto}.overflow-x-hidden{overflow-x:hidden}.whitespace-nowrap{white-space:nowrap}.break-words{overflow-wrap:break-word}.break-all{word-break:break-all}.rounded-2xl{border-radius:1rem}.rounded-\\[2px\\]{border-radius:2px}.rounded-\\[inherit\\]{border-radius:inherit}.rounded-full{border-radius:9999px}.rounded-lg{border-radius:var(--radius)}.rounded-md{border-radius:calc(var(--radius) - 2px)}.rounded-sm{border-radius:calc(var(--radius) - 4px)}.rounded-xl{border-radius:.75rem}.rounded-t-\\[10px\\]{border-top-left-radius:10px;border-top-right-radius:10px}.rounded-tl-sm{border-top-left-radius:calc(var(--radius) - 4px)}.border{border-width:1px}.border-2{border-width:2px}.border-\\[1\\.5px\\]{border-width:1.5px}.border-y{border-top-width:1px;border-bottom-width:1px}.border-b{border-bottom-width:1px}.border-l{border-left-width:1px}.border-r{border-right-width:1px}.border-t{border-top-width:1px}.border-dashed{border-style:dashed}.border-\\[--color-border\\]{border-color:var(--color-border)}.border-background{border-color:hsl(var(--background))}.border-border{border-color:hsl(var(--border))}.border-border\\/50{border-color:hsl(var(--border) / .5)}.border-border\\/60{border-color:hsl(var(--border) / .6)}.border-border\\/70{border-color:hsl(var(--border) / .7)}.border-border\\/80{border-color:hsl(var(--border) / .8)}.border-danger{border-color:hsl(var(--danger))}.border-destructive{border-color:hsl(var(--destructive))}.border-destructive\\/50{border-color:hsl(var(--destructive) / .5)}.border-gold{border-color:hsl(var(--gold))}.border-input{border-color:hsl(var(--input))}.border-primary{border-color:hsl(var(--primary))}.border-primary\\/50{border-color:hsl(var(--primary) / .5)}.border-sidebar-border{border-color:hsl(var(--sidebar-border))}.border-success{border-color:hsl(var(--success))}.border-transparent{border-color:#0000}.border-l-transparent{border-left-color:#0000}.border-t-transparent{border-top-color:#0000}.bg-\\[--color-bg\\]{background-color:var(--color-bg)}.bg-accent{background-color:hsl(var(--accent))}.bg-background{background-color:hsl(var(--background))}.bg-background\\/85{background-color:hsl(var(--background) / .85)}.bg-black\\/80{background-color:#000c}.bg-border{background-color:hsl(var(--border))}.bg-card{background-color:hsl(var(--card))}.bg-card\\/60{background-color:hsl(var(--card) / .6)}.bg-danger{background-color:hsl(var(--danger))}.bg-danger-soft{background-color:hsl(var(--danger-soft))}.bg-destructive{background-color:hsl(var(--destructive))}.bg-destructive\\/10{background-color:hsl(var(--destructive) / .1)}.bg-foreground{background-color:hsl(var(--foreground))}.bg-gold{background-color:hsl(var(--gold))}.bg-gold-soft{background-color:hsl(var(--gold-soft))}.bg-muted{background-color:hsl(var(--muted))}.bg-muted\\/50{background-color:hsl(var(--muted) / .5)}.bg-popover{background-color:hsl(var(--popover))}.bg-primary{background-color:hsl(var(--primary))}.bg-primary\\/10{background-color:hsl(var(--primary) / .1)}.bg-primary\\/20{background-color:hsl(var(--primary) / .2)}.bg-secondary{background-color:hsl(var(--secondary))}.bg-secondary\\/40{background-color:hsl(var(--secondary) / .4)}.bg-sidebar{background-color:hsl(var(--sidebar-background))}.bg-sidebar-border{background-color:hsl(var(--sidebar-border))}.bg-success{background-color:hsl(var(--success))}.bg-success-soft{background-color:hsl(var(--success-soft))}.bg-transparent{background-color:#0000}.bg-white{--tw-bg-opacity:1;background-color:rgb(255 255 255/var(--tw-bg-opacity,1))}.fill-current{fill:currentColor}.fill-primary{fill:hsl(var(--primary))}.object-contain{-o-object-fit:contain;object-fit:contain}.object-cover{-o-object-fit:cover;object-fit:cover}.p-0{padding:0}.p-1{padding:.25rem}.p-2{padding:.5rem}.p-3{padding:.75rem}.p-4{padding:1rem}.p-5{padding:1.25rem}.p-6{padding:1.5rem}.p-8{padding:2rem}.p-\\[1px\\]{padding:1px}.px-1{padding-left:.25rem;padding-right:.25rem}.px-1\\.5{padding-left:.375rem;padding-right:.375rem}.px-2{padding-left:.5rem;padding-right:.5rem}.px-2\\.5{padding-left:.625rem;padding-right:.625rem}.px-3{padding-left:.75rem;padding-right:.75rem}.px-3\\.5{padding-left:.875rem;padding-right:.875rem}.px-4{padding-left:1rem;padding-right:1rem}.px-5{padding-left:1.25rem;padding-right:1.25rem}.px-6{padding-left:1.5rem;padding-right:1.5rem}.px-8{padding-left:2rem;padding-right:2rem}.py-0\\.5{padding-top:.125rem;padding-bottom:.125rem}.py-1{padding-top:.25rem;padding-bottom:.25rem}.py-1\\.5{padding-top:.375rem;padding-bottom:.375rem}.py-10{padding-top:2.5rem;padding-bottom:2.5rem}.py-14{padding-top:3.5rem;padding-bottom:3.5rem}.py-16{padding-top:4rem;padding-bottom:4rem}.py-2{padding-top:.5rem;padding-bottom:.5rem}.py-2\\.5{padding-top:.625rem;padding-bottom:.625rem}.py-24{padding-top:6rem;padding-bottom:6rem}.py-3{padding-top:.75rem;padding-bottom:.75rem}.py-4{padding-top:1rem;padding-bottom:1rem}.py-6{padding-top:1.5rem;padding-bottom:1.5rem}.py-8{padding-top:2rem;padding-bottom:2rem}.pb-24{padding-bottom:6rem}.pb-3{padding-bottom:.75rem}.pb-4{padding-bottom:1rem}.pl-10{padding-left:2.5rem}.pl-2{padding-left:.5rem}.pl-2\\.5{padding-left:.625rem}.pl-3{padding-left:.75rem}.pl-4{padding-left:1rem}.pl-5{padding-left:1.25rem}.pl-8{padding-left:2rem}.pr-2{padding-right:.5rem}.pr-2\\.5{padding-right:.625rem}.pr-3{padding-right:.75rem}.pr-8{padding-right:2rem}.pr-9{padding-right:2.25rem}.pt-0{padding-top:0}.pt-1{padding-top:.25rem}.pt-10{padding-top:2.5rem}.pt-2{padding-top:.5rem}.pt-3{padding-top:.75rem}.pt-4{padding-top:1rem}.text-left{text-align:left}.text-center{text-align:center}.text-right{text-align:right}.align-middle{vertical-align:middle}.font-body{font-family:var(--font-body)}.font-heading{font-family:var(--font-heading)}.font-mono{font-family:var(--font-mono)}.text-2xl{font-size:1.5rem;line-height:2rem}.text-3xl{font-size:1.875rem;line-height:2.25rem}.text-6xl{font-size:3.75rem;line-height:1}.text-\\[0\\.8rem\\]{font-size:.8rem}.text-\\[11px\\]{font-size:11px}.text-\\[9px\\]{font-size:9px}.text-base{font-size:1rem;line-height:1.5rem}.text-lg{font-size:1.125rem;line-height:1.75rem}.text-sm{font-size:.875rem;line-height:1.25rem}.text-xl{font-size:1.25rem;line-height:1.75rem}.text-xs{font-size:.75rem;line-height:1rem}.font-bold{font-weight:700}.font-medium{font-weight:500}.font-normal{font-weight:400}.font-semibold{font-weight:600}.uppercase{text-transform:uppercase}.tabular-nums{--tw-numeric-spacing:tabular-nums;font-variant-numeric:var(--tw-ordinal) var(--tw-slashed-zero) var(--tw-numeric-figure) var(--tw-numeric-spacing) var(--tw-numeric-fraction)}.leading-none{line-height:1}.leading-relaxed{line-height:1.625}.leading-tight{line-height:1.25}.tracking-tight{letter-spacing:-.025em}.tracking-wide{letter-spacing:.025em}.tracking-wider{letter-spacing:.05em}.tracking-widest{letter-spacing:.1em}.text-accent-foreground{color:hsl(var(--accent-foreground))}.text-card-foreground{color:hsl(var(--card-foreground))}.text-current{color:currentColor}.text-danger{color:hsl(var(--danger))}.text-destructive{color:hsl(var(--destructive))}.text-destructive-foreground{color:hsl(var(--destructive-foreground))}.text-foreground{color:hsl(var(--foreground))}.text-foreground\\/50{color:hsl(var(--foreground) / .5)}.text-gold{color:hsl(var(--gold))}.text-muted-foreground{color:hsl(var(--muted-foreground))}.text-popover-foreground{color:hsl(var(--popover-foreground))}.text-primary{color:hsl(var(--primary))}.text-primary-foreground{color:hsl(var(--primary-foreground))}.text-secondary-foreground{color:hsl(var(--secondary-foreground))}.text-sidebar-foreground{color:hsl(var(--sidebar-foreground))}.text-sidebar-foreground\\/70{color:hsl(var(--sidebar-foreground) / .7)}.text-success{color:hsl(var(--success))}.text-white{--tw-text-opacity:1;color:rgb(255 255 255/var(--tw-text-opacity,1))}.underline{text-decoration-line:underline}.underline-offset-4{text-underline-offset:4px}.accent-\\[hsl\\(var\\(--primary\\)\\)\\],.accent-primary{accent-color:hsl(var(--primary))}.opacity-0{opacity:0}.opacity-100{opacity:1}.opacity-40{opacity:.4}.opacity-50{opacity:.5}.opacity-60{opacity:.6}.opacity-70{opacity:.7}.opacity-90{opacity:.9}.shadow{--tw-shadow:0 1px 3px 0 #0000001a, 0 1px 2px -1px #0000001a;--tw-shadow-colored:0 1px 3px 0 var(--tw-shadow-color), 0 1px 2px -1px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-\\[0_0_0_1px_hsl\\(var\\(--sidebar-border\\)\\)\\]{--tw-shadow:0 0 0 1px hsl(var(--sidebar-border));--tw-shadow-colored:0 0 0 1px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-\\[0_1px_0_0_hsl\\(var\\(--border\\)\\)\\]{--tw-shadow:0 1px 0 0 hsl(var(--border));--tw-shadow-colored:0 1px 0 0 var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-lg{--tw-shadow:0 10px 15px -3px #0000001a, 0 4px 6px -4px #0000001a;--tw-shadow-colored:0 10px 15px -3px var(--tw-shadow-color), 0 4px 6px -4px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-md{--tw-shadow:0 4px 6px -1px #0000001a, 0 2px 4px -2px #0000001a;--tw-shadow-colored:0 4px 6px -1px var(--tw-shadow-color), 0 2px 4px -2px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-none{--tw-shadow:0 0 #0000;--tw-shadow-colored:0 0 #0000;box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-sm{--tw-shadow:0 1px 2px 0 #0000000d;--tw-shadow-colored:0 1px 2px 0 var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.shadow-xl{--tw-shadow:0 20px 25px -5px #0000001a, 0 8px 10px -6px #0000001a;--tw-shadow-colored:0 20px 25px -5px var(--tw-shadow-color), 0 8px 10px -6px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.outline-none{outline-offset:2px;outline:2px solid #0000}.outline{outline-style:solid}.ring-0{--tw-ring-offset-shadow:var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);--tw-ring-shadow:var(--tw-ring-inset) 0 0 0 calc(0px + var(--tw-ring-offset-width)) var(--tw-ring-color);box-shadow:var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow,0 0 #0000)}.ring-1{--tw-ring-offset-shadow:var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);--tw-ring-shadow:var(--tw-ring-inset) 0 0 0 calc(1px + var(--tw-ring-offset-width)) var(--tw-ring-color);box-shadow:var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow,0 0 #0000)}.ring-ring{--tw-ring-color:hsl(var(--ring))}.ring-sidebar-ring{--tw-ring-color:hsl(var(--sidebar-ring))}.ring-offset-background{--tw-ring-offset-color:hsl(var(--background))}.blur{--tw-blur:blur(8px);filter:var(--tw-blur) var(--tw-brightness) var(--tw-contrast) var(--tw-grayscale) var(--tw-hue-rotate) var(--tw-invert) var(--tw-saturate) var(--tw-sepia) var(--tw-drop-shadow)}.filter{filter:var(--tw-blur) var(--tw-brightness) var(--tw-contrast) var(--tw-grayscale) var(--tw-hue-rotate) var(--tw-invert) var(--tw-saturate) var(--tw-sepia) var(--tw-drop-shadow)}.backdrop-blur-md{--tw-backdrop-blur:blur(12px);-webkit-backdrop-filter:var(--tw-backdrop-blur) var(--tw-backdrop-brightness) var(--tw-backdrop-contrast) var(--tw-backdrop-grayscale) var(--tw-backdrop-hue-rotate) var(--tw-backdrop-invert) var(--tw-backdrop-opacity) var(--tw-backdrop-saturate) var(--tw-backdrop-sepia);backdrop-filter:var(--tw-backdrop-blur) var(--tw-backdrop-brightness) var(--tw-backdrop-contrast) var(--tw-backdrop-grayscale) var(--tw-backdrop-hue-rotate) var(--tw-backdrop-invert) var(--tw-backdrop-opacity) var(--tw-backdrop-saturate) var(--tw-backdrop-sepia)}.transition{transition-property:color,background-color,border-color,text-decoration-color,fill,stroke,opacity,box-shadow,transform,filter,-webkit-backdrop-filter,backdrop-filter;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-\\[left\\,right\\,width\\]{transition-property:left,right,width;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-\\[margin\\,opacity\\]{transition-property:margin,opacity;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-\\[width\\,height\\,padding\\]{transition-property:width,height,padding;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-\\[width\\]{transition-property:width;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-all{transition-property:all;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-colors{transition-property:color,background-color,border-color,text-decoration-color,fill,stroke;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-opacity{transition-property:opacity;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.transition-transform{transition-property:transform;transition-duration:.15s;transition-timing-function:cubic-bezier(.4,0,.2,1)}.duration-1000{transition-duration:1s}.duration-200{transition-duration:.2s}.duration-300{transition-duration:.3s}.ease-in-out{transition-timing-function:cubic-bezier(.4,0,.2,1)}.ease-linear{transition-timing-function:linear}@keyframes enter{0%{opacity:var(--tw-enter-opacity,1);transform:translate3d(var(--tw-enter-translate-x,0), var(--tw-enter-translate-y,0), 0) scale3d(var(--tw-enter-scale,1), var(--tw-enter-scale,1), var(--tw-enter-scale,1)) rotate(var(--tw-enter-rotate,0))}}@keyframes exit{to{opacity:var(--tw-exit-opacity,1);transform:translate3d(var(--tw-exit-translate-x,0), var(--tw-exit-translate-y,0), 0) scale3d(var(--tw-exit-scale,1), var(--tw-exit-scale,1), var(--tw-exit-scale,1)) rotate(var(--tw-exit-rotate,0))}}.animate-in{--tw-enter-opacity:initial;--tw-enter-scale:initial;--tw-enter-rotate:initial;--tw-enter-translate-x:initial;--tw-enter-translate-y:initial;animation-name:enter;animation-duration:.15s}.fade-in-0{--tw-enter-opacity:0}.zoom-in-95{--tw-enter-scale:.95}.duration-1000{animation-duration:1s}.duration-200{animation-duration:.2s}.duration-300{animation-duration:.3s}.ease-in-out{animation-timing-function:cubic-bezier(.4,0,.2,1)}.ease-linear{animation-timing-function:linear}.running{animation-play-state:running}.file\\:border-0::file-selector-button{border-width:0}.file\\:bg-transparent::file-selector-button{background-color:#0000}.file\\:text-sm::file-selector-button{font-size:.875rem;line-height:1.25rem}.file\\:font-medium::file-selector-button{font-weight:500}.file\\:text-foreground::file-selector-button{color:hsl(var(--foreground))}.placeholder\\:text-muted-foreground::placeholder{color:hsl(var(--muted-foreground))}.before\\:absolute:before{content:var(--tw-content);position:absolute}.before\\:bottom-3:before{content:var(--tw-content);bottom:.75rem}.before\\:right-2:before{content:var(--tw-content);right:.5rem}.before\\:top-3:before{content:var(--tw-content);top:.75rem}.before\\:w-px:before{content:var(--tw-content);width:1px}.before\\:bg-border:before{content:var(--tw-content);background-color:hsl(var(--border))}.after\\:absolute:after{content:var(--tw-content);position:absolute}.after\\:-inset-2:after{content:var(--tw-content);inset:-.5rem}.after\\:inset-y-0:after{content:var(--tw-content);top:0;bottom:0}.after\\:left-1\\/2:after{content:var(--tw-content);left:50%}.after\\:w-1:after{content:var(--tw-content);width:.25rem}.after\\:w-\\[2px\\]:after{content:var(--tw-content);width:2px}.after\\:-translate-x-1\\/2:after{content:var(--tw-content);--tw-translate-x:-50%;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.first\\:rounded-l-md:first-child{border-top-left-radius:calc(var(--radius) - 2px);border-bottom-left-radius:calc(var(--radius) - 2px)}.first\\:border-l:first-child{border-left-width:1px}.last\\:rounded-r-md:last-child{border-top-right-radius:calc(var(--radius) - 2px);border-bottom-right-radius:calc(var(--radius) - 2px)}.last\\:border-0:last-child{border-width:0}.focus-within\\:relative:focus-within{position:relative}.focus-within\\:z-20:focus-within{z-index:20}.hover\\:border-primary\\/40:hover{border-color:hsl(var(--primary) / .4)}.hover\\:bg-accent:hover{background-color:hsl(var(--accent))}.hover\\:bg-destructive\\/80:hover{background-color:hsl(var(--destructive) / .8)}.hover\\:bg-destructive\\/90:hover{background-color:hsl(var(--destructive) / .9)}.hover\\:bg-muted:hover{background-color:hsl(var(--muted))}.hover\\:bg-muted\\/50:hover{background-color:hsl(var(--muted) / .5)}.hover\\:bg-primary:hover{background-color:hsl(var(--primary))}.hover\\:bg-primary\\/80:hover{background-color:hsl(var(--primary) / .8)}.hover\\:bg-primary\\/90:hover{background-color:hsl(var(--primary) / .9)}.hover\\:bg-secondary:hover{background-color:hsl(var(--secondary))}.hover\\:bg-secondary\\/40:hover{background-color:hsl(var(--secondary) / .4)}.hover\\:bg-secondary\\/50:hover{background-color:hsl(var(--secondary) / .5)}.hover\\:bg-secondary\\/80:hover{background-color:hsl(var(--secondary) / .8)}.hover\\:bg-sidebar-accent:hover{background-color:hsl(var(--sidebar-accent))}.hover\\:text-accent-foreground:hover{color:hsl(var(--accent-foreground))}.hover\\:text-foreground:hover{color:hsl(var(--foreground))}.hover\\:text-muted-foreground:hover{color:hsl(var(--muted-foreground))}.hover\\:text-primary-foreground:hover{color:hsl(var(--primary-foreground))}.hover\\:text-sidebar-accent-foreground:hover{color:hsl(var(--sidebar-accent-foreground))}.hover\\:underline:hover{text-decoration-line:underline}.hover\\:opacity-100:hover{opacity:1}.hover\\:shadow-\\[0_0_0_1px_hsl\\(var\\(--sidebar-accent\\)\\)\\]:hover{--tw-shadow:0 0 0 1px hsl(var(--sidebar-accent));--tw-shadow-colored:0 0 0 1px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.hover\\:after\\:bg-sidebar-border:hover:after{content:var(--tw-content);background-color:hsl(var(--sidebar-border))}.focus\\:bg-accent:focus{background-color:hsl(var(--accent))}.focus\\:bg-primary:focus{background-color:hsl(var(--primary))}.focus\\:text-accent-foreground:focus{color:hsl(var(--accent-foreground))}.focus\\:text-primary-foreground:focus{color:hsl(var(--primary-foreground))}.focus\\:opacity-100:focus{opacity:1}.focus\\:outline-none:focus{outline-offset:2px;outline:2px solid #0000}.focus\\:ring-1:focus{--tw-ring-offset-shadow:var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);--tw-ring-shadow:var(--tw-ring-inset) 0 0 0 calc(1px + var(--tw-ring-offset-width)) var(--tw-ring-color);box-shadow:var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow,0 0 #0000)}.focus\\:ring-2:focus{--tw-ring-offset-shadow:var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);--tw-ring-shadow:var(--tw-ring-inset) 0 0 0 calc(2px + var(--tw-ring-offset-width)) var(--tw-ring-color);box-shadow:var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow,0 0 #0000)}.focus\\:ring-ring:focus{--tw-ring-color:hsl(var(--ring))}.focus\\:ring-ring\\/40:focus{--tw-ring-color:hsl(var(--ring) / .4)}.focus\\:ring-offset-2:focus{--tw-ring-offset-width:2px}.focus-visible\\:outline-none:focus-visible{outline-offset:2px;outline:2px solid #0000}.focus-visible\\:ring-1:focus-visible{--tw-ring-offset-shadow:var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);--tw-ring-shadow:var(--tw-ring-inset) 0 0 0 calc(1px + var(--tw-ring-offset-width)) var(--tw-ring-color);box-shadow:var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow,0 0 #0000)}.focus-visible\\:ring-2:focus-visible{--tw-ring-offset-shadow:var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);--tw-ring-shadow:var(--tw-ring-inset) 0 0 0 calc(2px + var(--tw-ring-offset-width)) var(--tw-ring-color);box-shadow:var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow,0 0 #0000)}.focus-visible\\:ring-destructive:focus-visible{--tw-ring-color:hsl(var(--destructive))}.focus-visible\\:ring-ring:focus-visible{--tw-ring-color:hsl(var(--ring))}.focus-visible\\:ring-sidebar-ring:focus-visible{--tw-ring-color:hsl(var(--sidebar-ring))}.focus-visible\\:ring-offset-1:focus-visible{--tw-ring-offset-width:1px}.focus-visible\\:ring-offset-2:focus-visible{--tw-ring-offset-width:2px}.focus-visible\\:ring-offset-background:focus-visible{--tw-ring-offset-color:hsl(var(--background))}.active\\:bg-sidebar-accent:active{background-color:hsl(var(--sidebar-accent))}.active\\:text-sidebar-accent-foreground:active{color:hsl(var(--sidebar-accent-foreground))}.disabled\\:pointer-events-none:disabled{pointer-events:none}.disabled\\:cursor-not-allowed:disabled{cursor:not-allowed}.disabled\\:opacity-40:disabled{opacity:.4}.disabled\\:opacity-50:disabled{opacity:.5}.group\\/menu-item:focus-within .group-focus-within\\/menu-item\\:opacity-100{opacity:1}.group:hover .group-hover\\:bg-primary{background-color:hsl(var(--primary))}.group:hover .group-hover\\:text-primary-foreground{color:hsl(var(--primary-foreground))}.group\\/menu-item:hover .group-hover\\/menu-item\\:opacity-100,.group:hover .group-hover\\:opacity-100{opacity:1}.group.destructive .group-\\[\\.destructive\\]\\:border-muted\\/40{border-color:hsl(var(--muted) / .4)}.group.toaster .group-\\[\\.toaster\\]\\:border-border{border-color:hsl(var(--border))}.group.toast .group-\\[\\.toast\\]\\:bg-muted{background-color:hsl(var(--muted))}.group.toast .group-\\[\\.toast\\]\\:bg-primary{background-color:hsl(var(--primary))}.group.toaster .group-\\[\\.toaster\\]\\:bg-background{background-color:hsl(var(--background))}.group.destructive .group-\\[\\.destructive\\]\\:text-red-300{--tw-text-opacity:1;color:rgb(252 165 165/var(--tw-text-opacity,1))}.group.toast .group-\\[\\.toast\\]\\:text-muted-foreground{color:hsl(var(--muted-foreground))}.group.toast .group-\\[\\.toast\\]\\:text-primary-foreground{color:hsl(var(--primary-foreground))}.group.toaster .group-\\[\\.toaster\\]\\:text-foreground{color:hsl(var(--foreground))}.group.toaster .group-\\[\\.toaster\\]\\:shadow-lg{--tw-shadow:0 10px 15px -3px #0000001a, 0 4px 6px -4px #0000001a;--tw-shadow-colored:0 10px 15px -3px var(--tw-shadow-color), 0 4px 6px -4px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.group.destructive .group-\\[\\.destructive\\]\\:hover\\:border-destructive\\/30:hover{border-color:hsl(var(--destructive) / .3)}.group.destructive .group-\\[\\.destructive\\]\\:hover\\:bg-destructive:hover{background-color:hsl(var(--destructive))}.group.destructive .group-\\[\\.destructive\\]\\:hover\\:text-destructive-foreground:hover{color:hsl(var(--destructive-foreground))}.group.destructive .group-\\[\\.destructive\\]\\:hover\\:text-red-50:hover{--tw-text-opacity:1;color:rgb(254 242 242/var(--tw-text-opacity,1))}.group.destructive .group-\\[\\.destructive\\]\\:focus\\:ring-destructive:focus{--tw-ring-color:hsl(var(--destructive))}.group.destructive .group-\\[\\.destructive\\]\\:focus\\:ring-red-400:focus{--tw-ring-opacity:1;--tw-ring-color:rgb(248 113 113/var(--tw-ring-opacity,1))}.group.destructive .group-\\[\\.destructive\\]\\:focus\\:ring-offset-red-600:focus{--tw-ring-offset-color:#dc2626}.peer\\/menu-button:hover~.peer-hover\\/menu-button\\:text-sidebar-accent-foreground{color:hsl(var(--sidebar-accent-foreground))}.peer:disabled~.peer-disabled\\:cursor-not-allowed{cursor:not-allowed}.peer:disabled~.peer-disabled\\:opacity-70{opacity:.7}.has-\\[\\[data-variant\\=inset\\]\\]\\:bg-sidebar:has([data-variant=inset]){background-color:hsl(var(--sidebar-background))}.has-\\[\\:disabled\\]\\:opacity-50:has(:disabled){opacity:.5}.group\\/menu-item:has([data-sidebar=menu-action]) .group-has-\\[\\[data-sidebar\\=menu-action\\]\\]\\/menu-item\\:pr-8{padding-right:2rem}.aria-disabled\\:pointer-events-none[aria-disabled=true]{pointer-events:none}.aria-disabled\\:opacity-50[aria-disabled=true]{opacity:.5}.aria-selected\\:bg-accent[aria-selected=true]{background-color:hsl(var(--accent))}.aria-selected\\:bg-accent\\/50[aria-selected=true]{background-color:hsl(var(--accent) / .5)}.aria-selected\\:text-accent-foreground[aria-selected=true]{color:hsl(var(--accent-foreground))}.aria-selected\\:text-muted-foreground[aria-selected=true]{color:hsl(var(--muted-foreground))}.aria-selected\\:opacity-100[aria-selected=true]{opacity:1}.data-\\[disabled\\=true\\]\\:pointer-events-none[data-disabled=true],.data-\\[disabled\\]\\:pointer-events-none[data-disabled]{pointer-events:none}.data-\\[panel-group-direction\\=vertical\\]\\:h-px[data-panel-group-direction=vertical]{height:1px}.data-\\[panel-group-direction\\=vertical\\]\\:w-full[data-panel-group-direction=vertical]{width:100%}.data-\\[side\\=bottom\\]\\:translate-y-1[data-side=bottom]{--tw-translate-y:.25rem;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[side\\=left\\]\\:-translate-x-1[data-side=left]{--tw-translate-x:-.25rem;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[side\\=right\\]\\:translate-x-1[data-side=right]{--tw-translate-x:.25rem;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[side\\=top\\]\\:-translate-y-1[data-side=top]{--tw-translate-y:-.25rem;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[state\\=checked\\]\\:translate-x-4[data-state=checked]{--tw-translate-x:1rem;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[state\\=unchecked\\]\\:translate-x-0[data-state=unchecked],.data-\\[swipe\\=cancel\\]\\:translate-x-0[data-swipe=cancel]{--tw-translate-x:0px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[swipe\\=end\\]\\:translate-x-\\[var\\(--radix-toast-swipe-end-x\\)\\][data-swipe=end]{--tw-translate-x:var(--radix-toast-swipe-end-x);transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[swipe\\=move\\]\\:translate-x-\\[var\\(--radix-toast-swipe-move-x\\)\\][data-swipe=move]{--tw-translate-x:var(--radix-toast-swipe-move-x);transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}@keyframes accordion-up{0%{height:var(--radix-accordion-content-height)}to{height:0}}.data-\\[state\\=closed\\]\\:animate-accordion-up[data-state=closed]{animation:.2s ease-out accordion-up}@keyframes accordion-down{0%{height:0}to{height:var(--radix-accordion-content-height)}}.data-\\[state\\=open\\]\\:animate-accordion-down[data-state=open]{animation:.2s ease-out accordion-down}.data-\\[panel-group-direction\\=vertical\\]\\:flex-col[data-panel-group-direction=vertical]{flex-direction:column}.data-\\[active\\=true\\]\\:bg-sidebar-accent[data-active=true]{background-color:hsl(var(--sidebar-accent))}.data-\\[active\\]\\:bg-accent\\/50[data-active]{background-color:hsl(var(--accent) / .5)}.data-\\[selected\\=true\\]\\:bg-accent[data-selected=true]{background-color:hsl(var(--accent))}.data-\\[state\\=active\\]\\:bg-background[data-state=active]{background-color:hsl(var(--background))}.data-\\[state\\=checked\\]\\:bg-primary[data-state=checked]{background-color:hsl(var(--primary))}.data-\\[state\\=on\\]\\:bg-accent[data-state=on],.data-\\[state\\=open\\]\\:bg-accent[data-state=open]{background-color:hsl(var(--accent))}.data-\\[state\\=open\\]\\:bg-accent\\/50[data-state=open]{background-color:hsl(var(--accent) / .5)}.data-\\[state\\=open\\]\\:bg-secondary[data-state=open]{background-color:hsl(var(--secondary))}.data-\\[state\\=selected\\]\\:bg-muted[data-state=selected]{background-color:hsl(var(--muted))}.data-\\[state\\=unchecked\\]\\:bg-input[data-state=unchecked]{background-color:hsl(var(--input))}.data-\\[active\\=true\\]\\:font-medium[data-active=true]{font-weight:500}.data-\\[active\\=true\\]\\:text-sidebar-accent-foreground[data-active=true]{color:hsl(var(--sidebar-accent-foreground))}.data-\\[placeholder\\]\\:text-muted-foreground[data-placeholder]{color:hsl(var(--muted-foreground))}.data-\\[selected\\=true\\]\\:text-accent-foreground[data-selected=true]{color:hsl(var(--accent-foreground))}.data-\\[state\\=active\\]\\:text-foreground[data-state=active]{color:hsl(var(--foreground))}.data-\\[state\\=checked\\]\\:text-primary-foreground[data-state=checked]{color:hsl(var(--primary-foreground))}.data-\\[state\\=on\\]\\:text-accent-foreground[data-state=on],.data-\\[state\\=open\\]\\:text-accent-foreground[data-state=open]{color:hsl(var(--accent-foreground))}.data-\\[state\\=open\\]\\:text-muted-foreground[data-state=open]{color:hsl(var(--muted-foreground))}.data-\\[disabled\\=true\\]\\:opacity-50[data-disabled=true],.data-\\[disabled\\]\\:opacity-50[data-disabled]{opacity:.5}.data-\\[state\\=open\\]\\:opacity-100[data-state=open]{opacity:1}.data-\\[state\\=active\\]\\:shadow[data-state=active]{--tw-shadow:0 1px 3px 0 #0000001a, 0 1px 2px -1px #0000001a;--tw-shadow-colored:0 1px 3px 0 var(--tw-shadow-color), 0 1px 2px -1px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.data-\\[swipe\\=move\\]\\:transition-none[data-swipe=move]{transition-property:none}.data-\\[state\\=closed\\]\\:duration-300[data-state=closed]{transition-duration:.3s}.data-\\[state\\=open\\]\\:duration-500[data-state=open]{transition-duration:.5s}.data-\\[motion\\^\\=from-\\]\\:animate-in[data-motion^=from-],.data-\\[state\\=open\\]\\:animate-in[data-state=open],.data-\\[state\\=visible\\]\\:animate-in[data-state=visible]{--tw-enter-opacity:initial;--tw-enter-scale:initial;--tw-enter-rotate:initial;--tw-enter-translate-x:initial;--tw-enter-translate-y:initial;animation-name:enter;animation-duration:.15s}.data-\\[motion\\^\\=to-\\]\\:animate-out[data-motion^=to-],.data-\\[state\\=closed\\]\\:animate-out[data-state=closed],.data-\\[state\\=hidden\\]\\:animate-out[data-state=hidden],.data-\\[swipe\\=end\\]\\:animate-out[data-swipe=end]{--tw-exit-opacity:initial;--tw-exit-scale:initial;--tw-exit-rotate:initial;--tw-exit-translate-x:initial;--tw-exit-translate-y:initial;animation-name:exit;animation-duration:.15s}.data-\\[motion\\^\\=from-\\]\\:fade-in[data-motion^=from-]{--tw-enter-opacity:0}.data-\\[motion\\^\\=to-\\]\\:fade-out[data-motion^=to-],.data-\\[state\\=closed\\]\\:fade-out-0[data-state=closed]{--tw-exit-opacity:0}.data-\\[state\\=closed\\]\\:fade-out-80[data-state=closed]{--tw-exit-opacity:.8}.data-\\[state\\=hidden\\]\\:fade-out[data-state=hidden]{--tw-exit-opacity:0}.data-\\[state\\=open\\]\\:fade-in-0[data-state=open],.data-\\[state\\=visible\\]\\:fade-in[data-state=visible]{--tw-enter-opacity:0}.data-\\[state\\=closed\\]\\:zoom-out-95[data-state=closed]{--tw-exit-scale:.95}.data-\\[state\\=open\\]\\:zoom-in-90[data-state=open]{--tw-enter-scale:.9}.data-\\[state\\=open\\]\\:zoom-in-95[data-state=open]{--tw-enter-scale:.95}.data-\\[motion\\=from-end\\]\\:slide-in-from-right-52[data-motion=from-end]{--tw-enter-translate-x:13rem}.data-\\[motion\\=from-start\\]\\:slide-in-from-left-52[data-motion=from-start]{--tw-enter-translate-x:-13rem}.data-\\[motion\\=to-end\\]\\:slide-out-to-right-52[data-motion=to-end]{--tw-exit-translate-x:13rem}.data-\\[motion\\=to-start\\]\\:slide-out-to-left-52[data-motion=to-start]{--tw-exit-translate-x:-13rem}.data-\\[side\\=bottom\\]\\:slide-in-from-top-2[data-side=bottom]{--tw-enter-translate-y:-.5rem}.data-\\[side\\=left\\]\\:slide-in-from-right-2[data-side=left]{--tw-enter-translate-x:.5rem}.data-\\[side\\=right\\]\\:slide-in-from-left-2[data-side=right]{--tw-enter-translate-x:-.5rem}.data-\\[side\\=top\\]\\:slide-in-from-bottom-2[data-side=top]{--tw-enter-translate-y:.5rem}.data-\\[state\\=closed\\]\\:slide-out-to-bottom[data-state=closed]{--tw-exit-translate-y:100%}.data-\\[state\\=closed\\]\\:slide-out-to-left[data-state=closed]{--tw-exit-translate-x:-100%}.data-\\[state\\=closed\\]\\:slide-out-to-left-1\\/2[data-state=closed]{--tw-exit-translate-x:-50%}.data-\\[state\\=closed\\]\\:slide-out-to-right[data-state=closed],.data-\\[state\\=closed\\]\\:slide-out-to-right-full[data-state=closed]{--tw-exit-translate-x:100%}.data-\\[state\\=closed\\]\\:slide-out-to-top[data-state=closed]{--tw-exit-translate-y:-100%}.data-\\[state\\=closed\\]\\:slide-out-to-top-\\[48\\%\\][data-state=closed]{--tw-exit-translate-y:-48%}.data-\\[state\\=open\\]\\:slide-in-from-bottom[data-state=open]{--tw-enter-translate-y:100%}.data-\\[state\\=open\\]\\:slide-in-from-left[data-state=open]{--tw-enter-translate-x:-100%}.data-\\[state\\=open\\]\\:slide-in-from-left-1\\/2[data-state=open]{--tw-enter-translate-x:-50%}.data-\\[state\\=open\\]\\:slide-in-from-right[data-state=open]{--tw-enter-translate-x:100%}.data-\\[state\\=open\\]\\:slide-in-from-top[data-state=open]{--tw-enter-translate-y:-100%}.data-\\[state\\=open\\]\\:slide-in-from-top-\\[48\\%\\][data-state=open]{--tw-enter-translate-y:-48%}.data-\\[state\\=open\\]\\:slide-in-from-top-full[data-state=open]{--tw-enter-translate-y:-100%}.data-\\[state\\=closed\\]\\:duration-300[data-state=closed]{animation-duration:.3s}.data-\\[state\\=open\\]\\:duration-500[data-state=open]{animation-duration:.5s}.data-\\[panel-group-direction\\=vertical\\]\\:after\\:left-0[data-panel-group-direction=vertical]:after{content:var(--tw-content);left:0}.data-\\[panel-group-direction\\=vertical\\]\\:after\\:h-1[data-panel-group-direction=vertical]:after{content:var(--tw-content);height:.25rem}.data-\\[panel-group-direction\\=vertical\\]\\:after\\:w-full[data-panel-group-direction=vertical]:after{content:var(--tw-content);width:100%}.data-\\[panel-group-direction\\=vertical\\]\\:after\\:-translate-y-1\\/2[data-panel-group-direction=vertical]:after{content:var(--tw-content);--tw-translate-y:-50%;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[panel-group-direction\\=vertical\\]\\:after\\:translate-x-0[data-panel-group-direction=vertical]:after{content:var(--tw-content);--tw-translate-x:0px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.data-\\[state\\=open\\]\\:hover\\:bg-sidebar-accent:hover[data-state=open]{background-color:hsl(var(--sidebar-accent))}.data-\\[state\\=open\\]\\:hover\\:text-sidebar-accent-foreground:hover[data-state=open]{color:hsl(var(--sidebar-accent-foreground))}.group[data-collapsible=offcanvas] .group-data-\\[collapsible\\=offcanvas\\]\\:left-\\[calc\\(var\\(--sidebar-width\\)\\*-1\\)\\]{left:calc(var(--sidebar-width) * -1)}.group[data-collapsible=offcanvas] .group-data-\\[collapsible\\=offcanvas\\]\\:right-\\[calc\\(var\\(--sidebar-width\\)\\*-1\\)\\]{right:calc(var(--sidebar-width) * -1)}.group[data-side=left] .group-data-\\[side\\=left\\]\\:-right-4{right:-1rem}.group[data-side=right] .group-data-\\[side\\=right\\]\\:left-0{left:0}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:-mt-8{margin-top:-2rem}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:hidden{display:none}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:\\!size-8{width:2rem!important;height:2rem!important}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:w-\\[--sidebar-width-icon\\]{width:var(--sidebar-width-icon)}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:w-\\[calc\\(var\\(--sidebar-width-icon\\)_\\+_theme\\(spacing\\.4\\)\\)\\]{width:calc(var(--sidebar-width-icon) + 1rem)}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:w-\\[calc\\(var\\(--sidebar-width-icon\\)_\\+_theme\\(spacing\\.4\\)_\\+2px\\)\\]{width:calc(var(--sidebar-width-icon) + 1rem + 2px)}.group[data-collapsible=offcanvas] .group-data-\\[collapsible\\=offcanvas\\]\\:w-0{width:0}.group[data-collapsible=offcanvas] .group-data-\\[collapsible\\=offcanvas\\]\\:translate-x-0{--tw-translate-x:0px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.group[data-side=right] .group-data-\\[side\\=right\\]\\:rotate-180,.group[data-state=open] .group-data-\\[state\\=open\\]\\:rotate-180{--tw-rotate:180deg;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:overflow-hidden{overflow:hidden}.group[data-variant=floating] .group-data-\\[variant\\=floating\\]\\:rounded-lg{border-radius:var(--radius)}.group[data-variant=floating] .group-data-\\[variant\\=floating\\]\\:border{border-width:1px}.group[data-side=left] .group-data-\\[side\\=left\\]\\:border-r{border-right-width:1px}.group[data-side=right] .group-data-\\[side\\=right\\]\\:border-l{border-left-width:1px}.group[data-variant=floating] .group-data-\\[variant\\=floating\\]\\:border-sidebar-border{border-color:hsl(var(--sidebar-border))}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:\\!p-0{padding:0!important}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:\\!p-2{padding:.5rem!important}.group[data-collapsible=icon] .group-data-\\[collapsible\\=icon\\]\\:opacity-0{opacity:0}.group[data-variant=floating] .group-data-\\[variant\\=floating\\]\\:shadow{--tw-shadow:0 1px 3px 0 #0000001a, 0 1px 2px -1px #0000001a;--tw-shadow-colored:0 1px 3px 0 var(--tw-shadow-color), 0 1px 2px -1px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}.group[data-collapsible=offcanvas] .group-data-\\[collapsible\\=offcanvas\\]\\:after\\:left-full:after{content:var(--tw-content);left:100%}.group[data-collapsible=offcanvas] .group-data-\\[collapsible\\=offcanvas\\]\\:hover\\:bg-sidebar:hover{background-color:hsl(var(--sidebar-background))}.peer\\/menu-button[data-size=default]~.peer-data-\\[size\\=default\\]\\/menu-button\\:top-1\\.5{top:.375rem}.peer\\/menu-button[data-size=lg]~.peer-data-\\[size\\=lg\\]\\/menu-button\\:top-2\\.5{top:.625rem}.peer\\/menu-button[data-size=sm]~.peer-data-\\[size\\=sm\\]\\/menu-button\\:top-1{top:.25rem}.peer[data-variant=inset]~.peer-data-\\[variant\\=inset\\]\\:min-h-\\[calc\\(100svh-theme\\(spacing\\.4\\)\\)\\]{min-height:calc(100svh - 1rem)}.peer\\/menu-button[data-active=true]~.peer-data-\\[active\\=true\\]\\/menu-button\\:text-sidebar-accent-foreground{color:hsl(var(--sidebar-accent-foreground))}.dark\\:border-destructive:is(.dark *){border-color:hsl(var(--destructive))}@media (width>=640px){.sm\\:bottom-0{bottom:0}.sm\\:right-0{right:0}.sm\\:top-auto{top:auto}.sm\\:mt-0{margin-top:0}.sm\\:flex{display:flex}.sm\\:max-w-sm{max-width:24rem}.sm\\:grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.sm\\:grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}.sm\\:flex-row{flex-direction:row}.sm\\:flex-col{flex-direction:column}.sm\\:justify-end{justify-content:flex-end}.sm\\:gap-2\\.5{gap:.625rem}.sm\\:space-x-2>:not([hidden])~:not([hidden]){--tw-space-x-reverse:0;margin-right:calc(.5rem * var(--tw-space-x-reverse));margin-left:calc(.5rem * calc(1 - var(--tw-space-x-reverse)))}.sm\\:space-x-4>:not([hidden])~:not([hidden]){--tw-space-x-reverse:0;margin-right:calc(1rem * var(--tw-space-x-reverse));margin-left:calc(1rem * calc(1 - var(--tw-space-x-reverse)))}.sm\\:space-y-0>:not([hidden])~:not([hidden]){--tw-space-y-reverse:0;margin-top:calc(0px * calc(1 - var(--tw-space-y-reverse)));margin-bottom:calc(0px * var(--tw-space-y-reverse))}.sm\\:rounded-lg{border-radius:var(--radius)}.sm\\:text-left{text-align:left}.data-\\[state\\=open\\]\\:sm\\:slide-in-from-bottom-full[data-state=open]{--tw-enter-translate-y:100%}}@media (width>=768px){.md\\:absolute{position:absolute}.md\\:col-span-2{grid-column:span 2/span 2}.md\\:col-span-4{grid-column:span 4/span 4}.md\\:block{display:block}.md\\:flex{display:flex}.md\\:w-\\[var\\(--radix-navigation-menu-viewport-width\\)\\]{width:var(--radix-navigation-menu-viewport-width)}.md\\:w-auto{width:auto}.md\\:max-w-\\[420px\\]{max-width:420px}.md\\:grid-cols-12{grid-template-columns:repeat(12,minmax(0,1fr))}.md\\:grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.md\\:grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}.md\\:text-4xl{font-size:2.25rem;line-height:2.5rem}.md\\:text-sm{font-size:.875rem;line-height:1.25rem}.md\\:opacity-0{opacity:0}.after\\:md\\:hidden:after{content:var(--tw-content);display:none}.peer[data-variant=inset]~.md\\:peer-data-\\[variant\\=inset\\]\\:m-2{margin:.5rem}.peer[data-state=collapsed][data-variant=inset]~.md\\:peer-data-\\[state\\=collapsed\\]\\:peer-data-\\[variant\\=inset\\]\\:ml-2{margin-left:.5rem}.peer[data-variant=inset]~.md\\:peer-data-\\[variant\\=inset\\]\\:ml-0{margin-left:0}.peer[data-variant=inset]~.md\\:peer-data-\\[variant\\=inset\\]\\:rounded-xl{border-radius:.75rem}.peer[data-variant=inset]~.md\\:peer-data-\\[variant\\=inset\\]\\:shadow{--tw-shadow:0 1px 3px 0 #0000001a, 0 1px 2px -1px #0000001a;--tw-shadow-colored:0 1px 3px 0 var(--tw-shadow-color), 0 1px 2px -1px var(--tw-shadow-color);box-shadow:var(--tw-ring-offset-shadow,0 0 #0000), var(--tw-ring-shadow,0 0 #0000), var(--tw-shadow)}}@media (width>=1024px){.lg\\:col-span-2{grid-column:span 2/span 2}.lg\\:grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.lg\\:grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}}.\\[\\&\\:has\\(\\>\\.day-range-end\\)\\]\\:rounded-r-md:has(>.day-range-end){border-top-right-radius:calc(var(--radius) - 2px);border-bottom-right-radius:calc(var(--radius) - 2px)}.\\[\\&\\:has\\(\\>\\.day-range-start\\)\\]\\:rounded-l-md:has(>.day-range-start){border-top-left-radius:calc(var(--radius) - 2px);border-bottom-left-radius:calc(var(--radius) - 2px)}.\\[\\&\\:has\\(\\[aria-selected\\]\\)\\]\\:rounded-md:has([aria-selected]){border-radius:calc(var(--radius) - 2px)}.\\[\\&\\:has\\(\\[aria-selected\\]\\)\\]\\:bg-accent:has([aria-selected]){background-color:hsl(var(--accent))}.first\\:\\[\\&\\:has\\(\\[aria-selected\\]\\)\\]\\:rounded-l-md:has([aria-selected]):first-child{border-top-left-radius:calc(var(--radius) - 2px);border-bottom-left-radius:calc(var(--radius) - 2px)}.last\\:\\[\\&\\:has\\(\\[aria-selected\\]\\)\\]\\:rounded-r-md:has([aria-selected]):last-child{border-top-right-radius:calc(var(--radius) - 2px);border-bottom-right-radius:calc(var(--radius) - 2px)}.\\[\\&\\:has\\(\\[aria-selected\\]\\.day-outside\\)\\]\\:bg-accent\\/50:has([aria-selected].day-outside){background-color:hsl(var(--accent) / .5)}.\\[\\&\\:has\\(\\[aria-selected\\]\\.day-range-end\\)\\]\\:rounded-r-md:has([aria-selected].day-range-end){border-top-right-radius:calc(var(--radius) - 2px);border-bottom-right-radius:calc(var(--radius) - 2px)}.\\[\\&\\:has\\(\\[role\\=checkbox\\]\\)\\]\\:pr-0:has([role=checkbox]){padding-right:0}.\\[\\&\\>\\[role\\=checkbox\\]\\]\\:translate-y-\\[2px\\]>[role=checkbox]{--tw-translate-y:2px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.\\[\\&\\>button\\]\\:hidden>button{display:none}.\\[\\&\\>span\\:last-child\\]\\:truncate>span:last-child{text-overflow:ellipsis;white-space:nowrap;overflow:hidden}.\\[\\&\\>span\\]\\:line-clamp-1>span{-webkit-line-clamp:1;-webkit-box-orient:vertical;display:-webkit-box;overflow:hidden}.\\[\\&\\>svg\\+div\\]\\:translate-y-\\[-3px\\]>svg+div{--tw-translate-y:-3px;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.\\[\\&\\>svg\\]\\:absolute>svg{position:absolute}.\\[\\&\\>svg\\]\\:left-4>svg{left:1rem}.\\[\\&\\>svg\\]\\:top-4>svg{top:1rem}.\\[\\&\\>svg\\]\\:size-4>svg{width:1rem;height:1rem}.\\[\\&\\>svg\\]\\:h-2\\.5>svg{height:.625rem}.\\[\\&\\>svg\\]\\:h-3>svg{height:.75rem}.\\[\\&\\>svg\\]\\:h-3\\.5>svg{height:.875rem}.\\[\\&\\>svg\\]\\:w-2\\.5>svg{width:.625rem}.\\[\\&\\>svg\\]\\:w-3>svg{width:.75rem}.\\[\\&\\>svg\\]\\:w-3\\.5>svg{width:.875rem}.\\[\\&\\>svg\\]\\:shrink-0>svg{flex-shrink:0}.\\[\\&\\>svg\\]\\:text-destructive>svg{color:hsl(var(--destructive))}.\\[\\&\\>svg\\]\\:text-foreground>svg{color:hsl(var(--foreground))}.\\[\\&\\>svg\\]\\:text-muted-foreground>svg{color:hsl(var(--muted-foreground))}.\\[\\&\\>svg\\]\\:text-sidebar-accent-foreground>svg{color:hsl(var(--sidebar-accent-foreground))}.\\[\\&\\>svg\\~\\*\\]\\:pl-7>svg~*{padding-left:1.75rem}.\\[\\&\\>tr\\]\\:last\\:border-b-0:last-child>tr{border-bottom-width:0}.\\[\\&\\[data-panel-group-direction\\=vertical\\]\\>div\\]\\:rotate-90[data-panel-group-direction=vertical]>div{--tw-rotate:90deg;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.\\[\\&\\[data-state\\=open\\]\\>svg\\]\\:rotate-180[data-state=open]>svg{--tw-rotate:180deg;transform:translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))}.\\[\\&_\\.recharts-cartesian-axis-tick_text\\]\\:fill-muted-foreground .recharts-cartesian-axis-tick text{fill:hsl(var(--muted-foreground))}.\\[\\&_\\.recharts-cartesian-grid_line\\[stroke\\=\\'\\#ccc\\'\\]\\]\\:stroke-border\\/50 .recharts-cartesian-grid line[stroke=\\#ccc]{stroke:hsl(var(--border) / .5)}.\\[\\&_\\.recharts-curve\\.recharts-tooltip-cursor\\]\\:stroke-border .recharts-curve.recharts-tooltip-cursor{stroke:hsl(var(--border))}.\\[\\&_\\.recharts-dot\\[stroke\\=\\'\\#fff\\'\\]\\]\\:stroke-transparent .recharts-dot[stroke=\\#fff]{stroke:#0000}.\\[\\&_\\.recharts-layer\\]\\:outline-none .recharts-layer{outline-offset:2px;outline:2px solid #0000}.\\[\\&_\\.recharts-polar-grid_\\[stroke\\=\\'\\#ccc\\'\\]\\]\\:stroke-border .recharts-polar-grid [stroke=\\#ccc]{stroke:hsl(var(--border))}.\\[\\&_\\.recharts-radial-bar-background-sector\\]\\:fill-muted .recharts-radial-bar-background-sector,.\\[\\&_\\.recharts-rectangle\\.recharts-tooltip-cursor\\]\\:fill-muted .recharts-rectangle.recharts-tooltip-cursor{fill:hsl(var(--muted))}.\\[\\&_\\.recharts-reference-line_\\[stroke\\=\\'\\#ccc\\'\\]\\]\\:stroke-border .recharts-reference-line [stroke=\\#ccc]{stroke:hsl(var(--border))}.\\[\\&_\\.recharts-sector\\[stroke\\=\\'\\#fff\\'\\]\\]\\:stroke-transparent .recharts-sector[stroke=\\#fff]{stroke:#0000}.\\[\\&_\\.recharts-sector\\]\\:outline-none .recharts-sector,.\\[\\&_\\.recharts-surface\\]\\:outline-none .recharts-surface{outline-offset:2px;outline:2px solid #0000}.\\[\\&_\\[cmdk-group-heading\\]\\]\\:px-2 [cmdk-group-heading]{padding-left:.5rem;padding-right:.5rem}.\\[\\&_\\[cmdk-group-heading\\]\\]\\:py-1\\.5 [cmdk-group-heading]{padding-top:.375rem;padding-bottom:.375rem}.\\[\\&_\\[cmdk-group-heading\\]\\]\\:text-xs [cmdk-group-heading]{font-size:.75rem;line-height:1rem}.\\[\\&_\\[cmdk-group-heading\\]\\]\\:font-medium [cmdk-group-heading]{font-weight:500}.\\[\\&_\\[cmdk-group-heading\\]\\]\\:text-muted-foreground [cmdk-group-heading]{color:hsl(var(--muted-foreground))}.\\[\\&_\\[cmdk-group\\]\\:not\\(\\[hidden\\]\\)_\\~\\[cmdk-group\\]\\]\\:pt-0 [cmdk-group]:not([hidden])~[cmdk-group]{padding-top:0}.\\[\\&_\\[cmdk-group\\]\\]\\:px-2 [cmdk-group]{padding-left:.5rem;padding-right:.5rem}.\\[\\&_\\[cmdk-input-wrapper\\]_svg\\]\\:h-5 [cmdk-input-wrapper] svg{height:1.25rem}.\\[\\&_\\[cmdk-input-wrapper\\]_svg\\]\\:w-5 [cmdk-input-wrapper] svg{width:1.25rem}.\\[\\&_\\[cmdk-input\\]\\]\\:h-12 [cmdk-input]{height:3rem}.\\[\\&_\\[cmdk-item\\]\\]\\:px-2 [cmdk-item]{padding-left:.5rem;padding-right:.5rem}.\\[\\&_\\[cmdk-item\\]\\]\\:py-3 [cmdk-item]{padding-top:.75rem;padding-bottom:.75rem}.\\[\\&_\\[cmdk-item\\]_svg\\]\\:h-5 [cmdk-item] svg{height:1.25rem}.\\[\\&_\\[cmdk-item\\]_svg\\]\\:w-5 [cmdk-item] svg{width:1.25rem}.\\[\\&_p\\]\\:leading-relaxed p{line-height:1.625}.\\[\\&_svg\\]\\:pointer-events-none svg{pointer-events:none}.\\[\\&_svg\\]\\:size-4 svg{width:1rem;height:1rem}.\\[\\&_svg\\]\\:shrink-0 svg{flex-shrink:0}.\\[\\&_tr\\:last-child\\]\\:border-0 tr:last-child{border-width:0}.\\[\\&_tr\\]\\:border-b tr{border-bottom-width:1px}[data-side=left][data-collapsible=offcanvas] .\\[\\[data-side\\=left\\]\\[data-collapsible\\=offcanvas\\]_\\&\\]\\:-right-2{right:-.5rem}[data-side=left][data-state=collapsed] .\\[\\[data-side\\=left\\]\\[data-state\\=collapsed\\]_\\&\\]\\:cursor-e-resize{cursor:e-resize}[data-side=left] .\\[\\[data-side\\=left\\]_\\&\\]\\:cursor-w-resize{cursor:w-resize}[data-side=right][data-collapsible=offcanvas] .\\[\\[data-side\\=right\\]\\[data-collapsible\\=offcanvas\\]_\\&\\]\\:-left-2{left:-.5rem}[data-side=right][data-state=collapsed] .\\[\\[data-side\\=right\\]\\[data-state\\=collapsed\\]_\\&\\]\\:cursor-w-resize{cursor:w-resize}[data-side=right] .\\[\\[data-side\\=right\\]_\\&\\]\\:cursor-e-resize{cursor:e-resize}\n";
