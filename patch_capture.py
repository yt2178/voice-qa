import io, re

p = 'src/worker.js'
s = io.open(p, encoding='utf-8').read()
cap = io.open('src/capture.js', encoding='utf-8').read()

# 1) הזרקת מודול הלכידה אחרי קבוע YM (פעם אחת)
if 'const AUD = (cid, seq, kind)' not in s:
    marker = 'const YM = "https://www.call2all.co.il/ym/api";'
    s = s.replace(marker, marker + "\n\n" + cap, 1)

# 2) runSync — לכידה אחרי כל חודש
old_sync = '''      const built = await buildMonth(env, ym, errors);
      const r = await upsertCalls(env, built);
      added += r.added; turnsAdded += r.turnsAdded;'''
new_sync = '''      const built = await buildMonth(env, ym, errors);
      const r = await upsertCalls(env, built);
      added += r.added; turnsAdded += r.turnsAdded;
      const fresh = built.filter((it) => !it.__old);
      if (fresh.length) {
        try {
          const filled = await fillAnswerPaths(env, fresh);
          const capRes = await captureTurns(env, fresh, 14);
          capStat = { filled, ...capRes };
        } catch (e) { errors.push("capture:" + String(e.message || e).slice(0, 40)); }
      }'''
if old_sync in s and 'captureTurns(env, fresh' not in s:
    s = s.replace(old_sync, new_sync, 1)
    s = s.replace('  let added = 0, turnsAdded = 0;', '  let added = 0, turnsAdded = 0, capStat = null;', 1)
    s = s.replace('return { ok: true, ...job };', 'return { ok: true, ...job, capture: capStat };', 1)

# 3) getCall — הוספת סטטוס אודיו ותמלולים לכל תור
old_gc = '''  const sum = await loadSummary(env);
  const s = sum.find((x) => x.call_id === id);'''
new_gc = '''  for (const t of (d.turns || [])) {
    const st = await turnState(env, id, t.seq);
    t.q_state = st.q; t.a_state = st.a;
    t.question_transcript = await env.QA_DATA.get(TRK(id, t.seq, "q"));
    t.answer_transcript = await env.QA_DATA.get(TRK(id, t.seq, "a"));
  }
  const sum = await loadSummary(env);
  const s = sum.find((x) => x.call_id === id);'''
if old_gc in s and 'turnState(env, id, t.seq)' not in s:
    s = s.replace(old_gc, new_gc, 1)

# 4) נתיב /audio — תמיכה במפתח אודיו פנימי
old_aud = 'if (url.pathname === "/audio") { if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401); return await audio(env, url); }'
new_aud = '''if (url.pathname === "/audio") {
      if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401);
      const k = url.searchParams.get("k");
      if (k) return await audioKey(env, k);
      return await audio(env, url);
    }'''
if old_aud in s:
    s = s.replace(old_aud, new_aud, 1)

# 5) פונקציית audioKey + נתיבי collection
if 'async function audioKey' not in s:
    s = s.replace('const J = (o, s = 200) =>', '''async function audioKey(env, key) {
  if (!/^audio:[0-9a-f]+:\\d+:[qa]$/.test(key)) return new Response("bad key", { status: 400 });
  const v = await env.QA_DATA.get(key, { type: "arrayBuffer" });
  if (!v) return new Response("not found", { status: 404 });
  return new Response(v, { headers: { "Content-Type": "audio/wav", "Cache-Control": "private, max-age=86400" } });
}

const J = (o, s = 200) =>''', 1)

# 6) API — נקודות קצה לאיסוף
if '"/api/collection"' not in s:
    s = s.replace('  if (p === "/api/stats") return J(await getStats(env));',
'''  if (p === "/api/collection") return J({ start: await getStart(env) });
  if (p === "/api/collection/start" && req.method === "POST") {
    const at = new Date().toISOString();
    await env.QA_DATA.put(START_KEY, at);
    MEM = { at: 0, data: null };
    return J({ ok: true, start: at });
  }
  if (p === "/api/stats") return J(await getStats(env));''', 1)

io.open(p, 'w', encoding='utf-8').write(s)
print("integrated", len(s))
