// בדיקת זיהוי ערים: הלוגיקה הקיימת בקו מול לוגיקה משופרת מוצעת
const CITIES = ["ראש העין","תל אביב","ירושלים","חיפה","באר שבע","אשדוד","נתניה","פתח תקווה","רמת גן","בני ברק","חולון","בת ים","רחובות","כפר סבא","הרצליה","מודיעין","אלעד","בית שמש","צפת","טבריה","עפולה","קריית גת","דימונה","אילת","עכו","נהריה","כרמיאל","לוד","רמלה","יבנה","אור יהודה","גבעתיים","ראשון לציון","חדרה","ערד"];
const norm = s => String(s||"").replace(/["'׳״]/g,"").replace(/\s+/g," ").trim();
const lev = (a,b)=>{const m=a.length,n=b.length;const d=Array.from({length:m+1},(_,i)=>[i,...Array(n).fill(0)]);for(let j=0;j<=n;j++)d[0][j]=j;for(let i=1;i<=m;i++)for(let j=1;j<=n;j++)d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));return d[m][n];};
// לוגיקה נוכחית: התאמה מדויקת או מרחק<=2 על המועמד ומועמד עם ב'
function current(text){
  const t = norm(text);
  for (const c of CITIES) if (t.includes(c)) return c;
  const cands = [...t.matchAll(/(?:^|\s)(?:ב|ל|מ)?([\u05d0-\u05ea"']{3,}(?:\s[\u05d0-\u05ea"']{2,})?)/g)].map(m=>m[1]);
  for (const cd of cands.reverse()) for (const c of CITIES){ const nc=norm(c); if (lev(cd,nc)<=2) return c; }
  return null;
}
// לוגיקה מוצעת: שלד עיצורים (השמטת אהו"י) + מרחק 1 על השלד + דירוג מועמדים
const skel = s => norm(s).replace(/[\sאהעוי]/g,"");
function improved(text){
  const t = norm(text);
  for (const c of CITIES) if (t.includes(c)) return c;
  const cands = [...t.matchAll(/(?:^|\s)(?:ב|ל|מ|ה)?([\u05d0-\u05ea"']{3,}(?:\s[\u05d0-\u05ea"']{2,})?)/g)].map(m=>m[1]);
  let best=null,bd=99;
  for (const cd of cands) for (const c of CITIES){
    const a=skel(cd), b=skel(c); if(!a||!b) continue;
    const d=lev(a,b); if(d<bd){bd=d;best=c;}
  }
  if (best && bd<=1) return best;
  return null;
}
const CASES = [
  ["מה תחזית מזג האוויר למחר בראש העין","ראש העין"],
  ["מה תחזית מזג האוויר למחר בראשועיים","ראש העין"],
  ["מזג אוויר בתל אביב","תל אביב"],
  ["מזג אוויר בתלאביב","תל אביב"],
  ["מה מזג האוויר בירושלים","ירושלים"],
  ["מזג אוויר בירושלים מחר","ירושלים"],
  ["מזג אוויר בחיפה","חיפה"],
  ["מזג אוויר בבאר שבע","באר שבע"],
  ["מזג אוויר בבאר שבע מחר","באר שבע"],
  ["מזג אוויר באשדוד","אשדוד"],
  ["מזג אוויר בנתניה","נתניה"],
  ["מזג אוויר בפתח תקווה","פתח תקווה"],
  ["מזג אוויר ברמת גן","רמת גן"],
  ["מזג אוויר בבני ברק","בני ברק"],
  ["מזג אוויר בחולון","חולון"],
  ["מזג אוויר בבת ים","בת ים"],
  ["מזג אוויר ברחובות","רחובות"],
  ["מזג אוויר בכפר סבא","כפר סבא"],
  ["מזג אוויר בהרצליה","הרצליה"],
  ["מזג אוויר במודיעין","מודיעין"],
  ["מזג אוויר באלעד","אלעד"],
  ["מזג אוויר בבית שמש","בית שמש"],
  ["מזג אוויר בצפת","צפת"],
  ["מזג אוויר בטבריה","טבריה"],
  ["מזג אוויר בעפולה","עפולה"],
  ["מזג אוויר בקריית גת","קריית גת"],
  ["מזג אוויר בדימונה","דימונה"],
  ["מזג אוויר באילת","אילת"],
  ["מזג אוויר בעכו","עכו"],
  ["מזג אוויר בנהריה","נהריה"],
  ["מזג אוויר בכרמיאל","כרמיאל"],
  ["מזג אוויר בלוד","לוד"],
  ["מזג אוויר ברמלה","רמלה"],
  ["מזג אוויר ביבנה","יבנה"],
  ["מזג אוויר בגבעתיים","גבעתיים"],
  ["מזג אוויר בראשון לציון","ראשון לציון"],
  ["מזג אוויר בחדרה","חדרה"],
  ["מזג אוויר בערד","ערד"],
  ["מזג אוויר בראשת העין","ראש העין"],
  ["מזג אוויר בראש העיין","ראש העין"],
];
let cOk=0,iOk=0,cWrong=0,iWrong=0;
const rows=[];
for (const [txt,exp] of CASES){
  const c=current(txt), i=improved(txt);
  if(c===exp)cOk++; else if(c&&c!==exp)cWrong++;
  if(i===exp)iOk++; else if(i&&i!==exp)iWrong++;
  rows.push({txt,exp,current:c,improved:i});
}
console.log("total cases:",CASES.length);
console.log("current : correct",cOk,"wrong",cWrong,"missed",CASES.length-cOk-cWrong);
console.log("improved: correct",iOk,"wrong",iWrong,"missed",CASES.length-iOk-iWrong);
console.log("\nfailures of current:");
for(const r of rows.filter(x=>x.current!==x.exp)) console.log(" -",r.txt,"=> current:",r.current,"| improved:",r.improved,"| expected:",r.exp);
console.log("\nwrong matches of improved:", rows.filter(x=>x.improved&&x.improved!==x.exp).length);
