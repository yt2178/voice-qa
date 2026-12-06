import io
p='src/worker.js'; s=io.open(p,encoding='utf-8').read()

# 1) buildAutoIssues מסונן לפי תקופת האיסוף
s = s.replace("""function buildAutoIssues(sum) {
  const groups = {};
  for (const c of sum) {""",
"""function buildAutoIssues(sum, startAt) {
  const groups = {};
  const scoped = startAt ? sum.filter((c) => String(c.start_at || "") >= startAt) : sum;
  for (const c of scoped) {""",1)

# 2) קריאות עם startAt
s = s.replace("""  await saveSummary(env, sum);
  await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(sum)));
  return sum;""",
"""  await saveSummary(env, sum);
  await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(sum, await getStart(env))));
  return sum;""",1)

s = s.replace("""    await saveSummary(env, out);
    await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(out)));""",
"""    await saveSummary(env, out);
    await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(out, await getStart(env))));""",1)

s = s.replace("""    await saveSummary(env, sum);
    await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(sum)));
  }
  return true;""",
"""    await saveSummary(env, sum);
    await env.QA_DATA.put("issues:auto", JSON.stringify(buildAutoIssues(sum, await getStart(env))));
  }
  return true;""",1)

# 3) issueDetail מסונן
s = s.replace("""  const sum = await loadSummary(env);
  let calls = [];
  if (autoIssue) calls = sum.filter((c) => (c.flags || []).includes(autoIssue.signature)).slice(0, 40);""",
"""  const startAt = await getStart(env);
  const allSum = await loadSummary(env);
  const sum = startAt ? allSum.filter((c) => String(c.start_at || "") >= startAt) : allSum;
  let calls = [];
  if (autoIssue) calls = sum.filter((c) => (c.flags || []).includes(autoIssue.signature)).slice(0, 40);""",1)

# 4) turnState מבוסס מצב שמור לכל שיחה (במקום סימוני :ok שהוסרו)
s = s.replace("""async function turnState(env, cid, seq) {
  const q = await env.QA_DATA.get(AUDOK(cid, seq, "q"));
  const a = await env.QA_DATA.get(AUDOK(cid, seq, "a"));
  return { q: q === "1" ? "saved" : q === "0" ? "failed" : "pending", a: a === "1" ? "saved" : a === "0" ? "failed" : "pending" };
}""",
"""async function turnState(env, cid, seq) {
  let st = null;
  try { st = JSON.parse((await env.QA_DATA.get("tstate:" + cid)) || "null"); } catch (_) {}
  if (st && st[seq]) return { q: st[seq].q || "pending", a: st[seq].a || "pending" };
  const q = await env.QA_DATA.get(AUDOK(cid, seq, "q"));
  const a = await env.QA_DATA.get(AUDOK(cid, seq, "a"));
  return { q: q === "1" ? "saved" : q === "0" ? "failed" : "pending", a: a === "1" ? "saved" : a === "0" ? "failed" : "pending" };
}""",1)

io.open(p,'w',encoding='utf-8').write(s)
print("worker patched:", s.count("buildAutoIssues(sum, await getStart(env))"), "call sites; tstate:", "tstate:" in s)
