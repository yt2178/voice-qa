/**
 * הצעת תיקון לזיהוי ערים בקו החי (לא נפרסה).
 * שרשרת: התאמה מדויקת → התאמה פונטית מבוקרת (שלד עיצורים, מרחק 1) → geocoding →
 * אם עדיין לא ודאי: בקשת הבהרה מהמתקשר. אין ברירת מחדל שקטה ואין ניחוש עיר.
 */
const HEB_LETTERS = /[^\u05D0-\u05EA]/g;
const SKELETON_DROP = /[\u05D0\u05D4\u05D5\u05D9]/g; // א ה ו י

function norm(s) {
  return String(s || "").replace(/[\u0591-\u05C7]/g, "").replace(/["'׳״]/g, "").replace(/[-–—]/g, " ").replace(/\s+/g, " ").trim();
}
function skeleton(s) {
  return norm(s).replace(HEB_LETTERS, "").replace(SKELETON_DROP, "");
}
function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/** מחזיר {city, lat, lon, method, confidence} או null. אין החזרת ברירת מחדל. */
export function matchCity(text, cities) {
  const t = norm(text);
  if (!t) return null;
  // 1. מדויק (כולל בתוך משפט) — עם זיהוי עמימות
  const exact = [];
  for (const [name, co] of Object.entries(cities)) {
    if (t.includes(name)) exact.push({ city: name, lat: co[0], lon: co[1], method: "exact", confidence: "high", at: t.indexOf(name) });
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return { ambiguous: exact.sort((a,b)=>a.at-b.at).map((x)=>x.city), method: "exact" };
  // 2. פונטית מבוקרת: שלד זהה/מרחק 1, ואורך שלד >= 3, ואין שני שמות מתאימים
  const cands = String(t).match(/(?:^|\s)(?:ב|שב|לב)?([\u05D0-\u05EA"']+(?:\s[\u05D0-\u05EA"']+)?)/g) || [];
  const tried = new Set();
  const hits = [];
  for (const raw of cands) {
    const c = raw.replace(/^[^\u05D0-\u05EA]*/, "").replace(/^(?:שב|לב|ב)/, "").trim();
    if (c.length < 3 || tried.has(c)) continue;
    tried.add(c);
    const cs = skeleton(c);
    if (cs.length < 3) continue;
    for (const [name, co] of Object.entries(cities)) {
      const ns = skeleton(name);
      if (!ns.length) continue;
      const d = lev(cs, ns);
      const tol = cs.length >= 5 ? 2 : cs.length >= 4 ? 1 : 0; // שלד ארוך סובל שגיאת תמלול; קצר — שמרני
      if (d <= tol) hits.push({ city: name, lat: co[0], lon: co[1], method: "phonetic", dist: d, conf: d === 0 ? "medium" : "low" });
    }
  }
  const uniq = new Map();
  for (const h of hits) if (!uniq.has(h.city)) uniq.set(h.city, h);
  if (!uniq.size) return null;
  const cp = (x, y) => { let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++; return i; };
  const cand = tried.size ? [...tried][0] : "";
  const sk = skeleton(cand);
  const ranked = [...uniq.values()]
    .map((h) => ({ ...h, pre: cp(sk, skeleton(h.city)) }))
    .sort((a, b) => a.dist - b.dist || b.pre - a.pre || a.city.length - b.city.length);
  const best = ranked[0];
  const tie = ranked.filter((h) => h.dist === best.dist && h.pre === best.pre);
  if (tie.length > 1) return { ambiguous: tie.map((h) => h.city), method: "phonetic" };
  return best;
}

/** geocoding כ-fallback (Open-Meteo) — מחזיר עיר רק אם country=IL וביטחון סביר. */
export async function geocodeCity(candidate, fetchImpl = fetch) {
  const q = norm(candidate).replace(/^(?:שב|לב|ב)/, "");
  if (q.length < 3) return null;
  const r = await fetchImpl("https://geocoding-api.open-meteo.com/v1/search?count=3&language=he&name=" + encodeURIComponent(q), { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) return null;
  const d = await r.json();
  const hit = (d.results || []).find((x) => String(x.country_code || "").toUpperCase() === "IL");
  if (!hit) return null;
  return { city: hit.name, lat: hit.latitude, lon: hit.longitude, method: "geocode", confidence: "medium" };
}
