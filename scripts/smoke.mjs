// בדיקות עשן לפריסה: בריאות, אימות, הגנת הקלטות
const BASE = process.env.QA_BASE || "https://voice-qa.y0508352872.workers.dev";
let fail = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fail++; };
try {
  const h = await fetch(BASE + "/healthz");
  const hj = await h.json().catch(() => ({}));
  ok(h.ok && hj.ok === true, "healthz מחזיר ok");
  const r = await fetch(BASE + "/");
  const t = await r.text();
  ok(r.ok && t.includes("בקרת איכות"), "עמוד הבית נטען בעברית");
  const a = await fetch(BASE + "/api/stats");
  ok(a.status === 401, "API חסום ללא התחברות (401)");
  const au = await fetch(BASE + "/audio?path=3%2Fr%2F359.wav");
  ok(au.status === 401, "הקלטות חסומות ללא התחברות (401)");
  const s = await fetch(BASE + "/sync");
  ok(s.status === 403, "סנכרון חסום בלי מפתח (403)");
  const d = await fetch(BASE + "/diag");
  ok(d.status !== 200 || !(await d.text()).includes("YEMOT"), "אין נתיב אבחון חושפני");
} catch (e) { console.log("FAIL exception " + e.message); fail++; }
process.exit(fail ? 1 : 0);
