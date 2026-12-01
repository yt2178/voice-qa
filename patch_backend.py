import io
p = 'src/worker.js'
s = io.open(p, encoding='utf-8').read()

# ---------- backend: issue detail, fixes, test runs, versions ----------
backend = r'''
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
  const sum = await loadSummary(env);
  let calls = [];
  if (autoIssue) calls = sum.filter((c) => (c.flags || []).includes(autoIssue.signature)).slice(0, 40);
  else if (manualIssue && manualIssue.call_ids.length) calls = sum.filter((c) => manualIssue.call_ids.includes(c.call_id));
  const relatedFixes = fixes.filter((f) => f.issue_id === issue.id);
  const relatedRuns = runs.filter((r) => relatedFixes.some((f) => f.id === r.fix_id));
  return { issue, calls, fixes: relatedFixes, testruns: relatedRuns, total_calls: autoIssue ? autoIssue.count : calls.length };
}
'''
s = s.replace('/* ---------- API ---------- */', backend + '\n/* ---------- API ---------- */', 1)

# routes
routes = r'''  if (p === "/api/issues" && req.method === "POST") {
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
'''
s = s.replace('  if (p === "/api/export") return await exportData(env, url.searchParams.get("format") || "json");',
              routes + '  if (p === "/api/export") return await exportData(env, url.searchParams.get("format") || "json");')

io.open(p, 'w', encoding='utf-8').write(s)
print("backend routes added", len(s))
