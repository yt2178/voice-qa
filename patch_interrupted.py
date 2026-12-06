import io, re
p = 'src/worker.js'
s = io.open(p, encoding='utf-8').read()

# 1) סיווג קלט שנקטע: תור אחרון בלי תשובה, בלי קריאת API אחריו, שהשיחה הסתיימה בסמוך
old_assign = """    const turns = c.entries.map((e, i) => {"""
assert old_assign in s
anchor = """    // תשובות שלא שויכו לאף שאלה — הודעות מערכת (פתיח/ביקשו שוב וכו')"""
assert anchor in s, "anchor missing"
insert = """    // קלט שנקטע: התור האחרון בלי תשובה, לא נשלח לקריאת API, והשיחה הסתיימה מיד אחריו
    const lastExitMs = Math.max(...c.entries.map((e) => new Date(e.exit || e.enter).getTime()));
    const interrupted = [];
    const kept = [];
    for (const t of turns) {
      const exitMs = new Date(t.exit_at || t.enter_at).getTime();
      const apiAfter = apis.some((a) => new Date(a.at).getTime() > exitMs + 1000);
      const isLast = Math.abs(lastExitMs - exitMs) < 3000;
      if (!t.answer_path && !apiAfter && isLast) {
        interrupted.push({ kind: "interrupted_input", at: t.exit_at || t.enter_at, audio_path: t.question_path || null, reason: "hangup_during_recording" });
        continue;
      }
      kept.push(t);
    }
    kept.forEach((t, i) => { t.seq = i + 1; });
    turns.length = 0;
    turns.push(...kept);
    for (const ev of interrupted) sysEvents.push(ev);

"""
s = s.replace(anchor, insert + anchor, 1)

# 2) getCall: צירוף תמלול מקורי (STT) ומתוקן לכל תור, אם נשמרו
old_tc = """async function getCall(env, id) {"""
assert old_tc in s
new_tc = """async function asrOf(env, cid, seq) {
  try {
    const [raw, fixed] = await Promise.all([
      env.QA_DATA.get("asr:" + cid + ":" + seq + ":raw"),
      env.QA_DATA.get("asr:" + cid + ":" + seq + ":fixed"),
    ]);
    if (!raw && !fixed) return null;
    return { raw: raw || "", fixed: fixed || raw || "", corrected: !!(raw && fixed && raw !== fixed) };
  } catch (_) { return null; }
}

async function getCall(env, id) {"""
s = s.replace(old_tc, new_tc, 1)

# הוספת asr לאובייקטי התורות בתוצאת getCall
m = re.search(r'async function getCall\(env, id\) \{(.{0,1200}?)\n\}', s, re.S)
seg = m.group(1)
if 'asrOf' not in seg:
    seg2 = seg.replace("return { call: d.call || d, turns: d.turns || []",
                       "return { call: d.call || d, turns: await Promise.all((d.turns || []).map(async (t) => ({ ...t, asr: await asrOf(env, id, t.seq) })))")
    if seg2 == seg:
        seg2 = seg.replace("return { call:", "return { asr: null, call:")
    s = s[:m.start(1)] + seg2 + s[m.end(1):]

io.open(p, 'w', encoding='utf-8').write(s)
print("interrupted rule:", "interrupted_input" in s, "| asrOf:", "async function asrOf" in s)
