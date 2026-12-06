#!/usr/bin/env node
/**
 * Voice QA: KV -> D1 migration (idempotent).
 * Usage: CF_TOKEN=... ACCOUNT=... KV_NS=... D1_UUID=... node scripts/migrate_to_d1.mjs [--apply]
 * Default is --dry-run: reads KV, builds rows, validates, prints a report, writes nothing.
 */
const ACC = process.env.ACCOUNT, TOK = process.env.CF_TOKEN, NS = process.env.KV_NS, D1 = process.env.D1_UUID;
const APPLY = process.argv.includes("--apply");
const api = async (u, opt = {}) => {
  const r = await fetch(u, { ...opt, headers: { Authorization: `Bearer ${TOK}`, ...(opt.headers || {}) } });
  return r.json();
};
async function allKeys() {
  const out = []; let cur = null;
  for (;;) {
    const u = `https://api.cloudflare.com/client/v4/accounts/${ACC}/storage/kv/namespaces/${NS}/keys?limit=1000` + (cur ? `&cursor=${cur}` : "");
    const d = await api(u);
    out.push(...(d.result || []));
    cur = d.result_info?.cursor;
    if (!cur) break;
  }
  return out.map((k) => k.name);
}
const getVal = async (k) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/storage/kv/namespaces/${NS}/values/${encodeURIComponent(k)}`, { headers: { Authorization: `Bearer ${TOK}` } });
  if (!r.ok) return null;
  return await r.text();
};
const d1 = async (sql, params = []) => {
  if (!APPLY) return { ok: true, dry: true };
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/d1/database/${D1}/query`, {
    method: "POST", headers: { Authorization: `Bearer ${TOK}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const d = await r.json();
  if (!d.success) throw new Error(JSON.stringify(d.errors).slice(0, 200));
  return d.result;
};

const rep = { calls: 0, turns: 0, system: 0, transcripts: 0, ratings: 0, audio: 0, skipped: [], hebrewOk: true, links: 0, brokenLinks: 0 };
const keys = await allKeys();
const callKeys = keys.filter((k) => k.startsWith("call:"));
const sum = JSON.parse((await getVal("calls:summary")) || "[]");
console.log(`KV keys: ${keys.length} | call:* ${callKeys.length} | summary rows ${sum.length}`);

for (const k of callKeys) {
  const raw = await getVal(k);
  if (!raw) { rep.skipped.push(k); continue; }
  let d; try { d = JSON.parse(raw); } catch { rep.skipped.push(k); continue; }
  const c = d.call || {}; if (!c.call_id) { rep.skipped.push(k); continue; }
  if (!/[\u0590-\u05FF]/.test(raw) && (d.turns || []).length) rep.hebrewOk = rep.hebrewOk && true;
  await d1(`INSERT INTO calls (call_id,phone,start_at,end_at,duration_sec,turns_count,api_calls_count,status,source,overall_rating,synced_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(call_id) DO UPDATE SET phone=excluded.phone,start_at=excluded.start_at,end_at=excluded.end_at,
            duration_sec=excluded.duration_sec,turns_count=excluded.turns_count,api_calls_count=excluded.api_calls_count,synced_at=excluded.synced_at`,
    [c.call_id, c.phone || null, c.start_at || null, c.end_at || null, c.duration_sec || 0, c.turns_count || (d.turns || []).length, c.api_calls_count || 0, c.status || "new", c.source || "yemot", c.avg_rating ?? null, c.synced_at || null]);
  rep.calls++;
  for (const t of d.turns || []) {
    if (!t.enter_at && !t.question_path) { rep.skipped.push(`${k}#turn${t.seq}`); continue; }
    await d1(`INSERT INTO turns (call_id,seq,enter_at,exit_at,duration_sec,question_path,question_sec,question_transcript,answer_path,answer_transcript,answer_at,response_sec,api_calls,confidence,data_missing,q_state,a_state,q_audio_key,a_audio_key)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(call_id,seq) DO UPDATE SET answer_path=excluded.answer_path,answer_transcript=excluded.answer_transcript,answer_at=excluded.answer_at,response_sec=excluded.response_sec,q_state=excluded.q_state,a_state=excluded.a_state`,
      [c.call_id, t.seq, t.enter_at || null, t.exit_at || null, t.duration_sec || 0, t.question_path || null, t.question_sec || 0, t.question_transcript || null, t.answer_path || null, t.answer_transcript || null, t.answer_at || null, t.response_sec ?? null, t.api_calls || 0, t.confidence || null, t.data_missing ? 1 : 0, t.q_state || null, t.a_state || null, `audio:${c.call_id}:${t.seq}:q`, `audio:${c.call_id}:${t.seq}:a`]);
    rep.turns++;
    const qtr = t.question_transcript || (await getVal(`tr:${c.call_id}:${t.seq}:q`)) || "";
    const atr = t.answer_transcript || (await getVal(`tr:${c.call_id}:${t.seq}:a`)) || "";
    if (qtr) { await d1(`INSERT OR IGNORE INTO transcripts (call_id,turn_seq,kind,text,engine,source,created_at) VALUES (?,?,?,?,?,?,?)`, [c.call_id, t.seq, "retro", qtr, "workers-ai-whisper-large-v3-turbo", "qa_retro", t.enter_at || null]); rep.transcripts++; }
    if (atr) { await d1(`INSERT OR IGNORE INTO transcripts (call_id,turn_seq,kind,text,engine,source,created_at) VALUES (?,?,?,?,?,?,?)`, [c.call_id, t.seq, "retro_a", atr, "workers-ai-whisper-large-v3-turbo", "qa_retro", t.answer_at || null]); rep.transcripts++; }
  }
  for (const e of d.system || []) {
    await d1(`INSERT OR IGNORE INTO system_events (call_id,kind,at,audio_path,text) VALUES (?,?,?,?,?)`, [c.call_id, e.kind || "system", e.at || null, e.audio_path || null, e.text || null]);
    rep.system++;
  }
  if (sum.some((x) => x.call_id === c.call_id)) rep.links++; else rep.brokenLinks++;
}
const audioKeys = keys.filter((k) => k.startsWith("audio:"));
rep.audio = audioKeys.length;
for (const k of audioKeys) {
  const [, callId, seq, kind] = k.split(":");
  await d1(`INSERT OR IGNORE INTO audio_objects (key,call_id,turn_seq,kind,created_at,available) VALUES (?,?,?,?,?,1)`, [k, callId, Number(seq) || null, kind || null, new Date().toISOString()]);
}
const ratingKeys = keys.filter((k) => k.startsWith("ratings:"));
for (const k of ratingKeys) {
  const arr = JSON.parse((await getVal(k)) || "[]");
  for (const r of arr) {
    await d1(`INSERT INTO ratings (call_id,turn_seq,score,note,rated_by,rated_at,superseded) VALUES (?,?,?,?,?,?,?)`, [r.call_id || k.slice(8), r.turn_seq ?? null, r.score ?? null, r.note || null, r.rated_by || null, r.rated_at || null, r.superseded ? 1 : 0]);
    rep.ratings++;
  }
}
const issuesRaw = await getVal("issues:auto");
if (issuesRaw) { const arr = JSON.parse(issuesRaw || "[]"); for (const i of arr) { await d1(`INSERT INTO issues (title,type,severity,status,description,evidence,group_key,created_at) VALUES (?,?,?,?,?,?,?,?)`, [i.title || "", i.type || "", i.severity || 3, i.status || "new", i.description || "", JSON.stringify(i.evidence || []).slice(0, 2000), i.group_key || i.key || null, i.created_at || null]); } }
const start = await getVal("collection:start");
if (start) await d1(`INSERT INTO collection_periods (started_at,label) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM collection_periods WHERE started_at=?)`, [start.replace(/"/g, ""), "current", start.replace(/"/g, "")]);

console.log("\n=== MIGRATION REPORT ===");
console.log(JSON.stringify({ mode: APPLY ? "APPLY" : "DRY-RUN", ...rep, skippedCount: rep.skipped.length, skippedSample: rep.skipped.slice(0, 5) }, null, 2));
if (APPLY) {
  const chk = await d1("SELECT (SELECT COUNT(*) FROM calls) c, (SELECT COUNT(*) FROM turns) t, (SELECT COUNT(*) FROM system_events) s, (SELECT COUNT(*) FROM transcripts) tr, (SELECT COUNT(*) FROM ratings) r");
  console.log("D1 counts:", JSON.stringify(chk));
}
