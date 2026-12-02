/* לכידת אודיו ותמלולים — מודול נפרד שמצורף ל-worker בזמן build */
const AUD = (cid, seq, kind) => `audio:${cid}:${seq}:${kind}`;
const AUDOK = (cid, seq, kind) => `audio:${cid}:${seq}:${kind}:ok`;
const TRK = (cid, seq, kind) => `tr:${cid}:${seq}:${kind}`;
const START_KEY = "collection:start";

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
async function captureTurns(env, items, budget) {
  let saved = 0, failed = 0, transcribed = 0, left = budget || 12;
  if (!items.length) return { saved, failed, transcribed };
  const ansFiles = await dirCache(env, "ivr2:9/r", 90).catch(() => []);
  for (const it of items) {
    const cid = it.call.call_id;
    for (const t of it.turns) {
      if (left <= 0) return { saved, failed, transcribed };
      const qPath = t.question_path ? "ivr2:" + t.question_path : null;
      const aPath = t.answer_path ? "ivr2:" + t.answer_path : null;

      if (qPath && !(await env.QA_DATA.get(AUDOK(cid, t.seq, "q")))) {
        const b = await ymBin(env, qPath);
        if (b) {
          await env.QA_DATA.put(AUD(cid, t.seq, "q"), b);
          await env.QA_DATA.put(AUDOK(cid, t.seq, "q"), "1");
          saved++; left--;
          const tx = await transcribeBuf(env, b);
          if (tx) { await env.QA_DATA.put(TRK(cid, t.seq, "q"), tx); transcribed++; }
        } else { await env.QA_DATA.put(AUDOK(cid, t.seq, "q"), "0"); failed++; left--; }
      }

      if (aPath && !(await env.QA_DATA.get(AUDOK(cid, t.seq, "a")))) {
        const b = await ymBin(env, aPath);
        if (b) {
          await env.QA_DATA.put(AUD(cid, t.seq, "a"), b);
          await env.QA_DATA.put(AUDOK(cid, t.seq, "a"), "1");
          saved++; left--;
          const tx = await transcribeBuf(env, b);
          if (tx) { await env.QA_DATA.put(TRK(cid, t.seq, "a"), tx); transcribed++; }
        } else { await env.QA_DATA.put(AUDOK(cid, t.seq, "a"), "0"); failed++; left--; }
      }
    }
  }
  return { saved, failed, transcribed };
}

/* משלים נתיב תשובה חסר לפי חותמות זמן (fallback כשה-LogApi לא מכיל את הקריאה) */
async function fillAnswerPaths(env, items) {
  const missing = items.filter((it) => it.turns.some((t) => !t.answer_path));
  if (!missing.length) return 0;
  const files = await dirCache(env, "ivr2:9/r", 90).catch(() => []);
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
  const q = await env.QA_DATA.get(AUDOK(cid, seq, "q"));
  const a = await env.QA_DATA.get(AUDOK(cid, seq, "a"));
  return { q: q === "1" ? "saved" : q === "0" ? "failed" : "pending", a: a === "1" ? "saved" : a === "0" ? "failed" : "pending" };
}
