import io, re
p = 'public/index.html'
s = io.open(p, encoding='utf-8').read()

# 1) client-side cache + fast API helper
cache_block = """const _cache = new Map();
const TTL = 45000;
async function API(url, opts){
  const method = (opts && opts.method) || 'GET';
  if (method === 'GET') {
    const hit = _cache.get(url);
    if (hit && Date.now() - hit.at < TTL) return hit.data;
  }
  const r = await fetch(url, Object.assign({credentials:'same-origin'}, opts||{}));
  if (r.status === 401) { renderLogin(); throw new Error('unauthorized'); }
  const data = await r.json();
  if (method === 'GET') _cache.set(url, {at: Date.now(), data});
  else _cache.clear();
  return data;
}

async function boot(){"""
if '_cache = new Map()' not in s:
    s = s.replace('async function boot(){', cache_block, 1)

# 2) dashboard: suspicious + avg response KPIs
old_kpi = """      ${[['שיחות',s.calls],['תורות',s.turns],['הקלטות מקושרות',s.recordings],['תורות עם נתון חסר',s.missing],['דירוגים',s.ratings],['תקלות פתוחות',s.issues]]"""
new_kpi = """      ${[['שיחות',s.calls],['תורות',s.turns],['הקלטות מקושרות',s.recordings],['שיחות חשודות',s.suspicious||0],['דירוגים',s.ratings],['תקלות',s.issues],['זמן תגובה ממוצע',(s.avg_response!=null?s.avg_response+' שנ׳':'חסר')],['תורות עם נתון חסר',s.missing]]"""
if old_kpi in s:
    s = s.replace(old_kpi, new_kpi)

# 3) calls list: pagination + suspicious filter
old_calls_head = """let callFilters = {search:'',from:'',to:'',rating:'',status:'',missing:''};
async function renderCalls(){
  const qs = new URLSearchParams(Object.entries(callFilters).filter(([,v])=>v)).toString();
  const d = await API('/api/calls'+(qs?'?'+qs:''));
  const rows = d.calls||[];"""
new_calls_head = """let callFilters = {search:'',from:'',to:'',rating:'',status:'',missing:'',suspicious:''};
let callPage = {offset:0, limit:25};
async function renderCalls(append){
  if(!append) callPage.offset = 0;
  const qs = new URLSearchParams(Object.entries(callFilters).filter(([,v])=>v)).toString();
  const d = await API('/api/calls'+(qs?'?'+qs+'&':'?')+'offset='+callPage.offset+'&limit='+callPage.limit);
  const rows = d.calls||[];
  const total = d.total!=null ? d.total : rows.length;"""
if old_calls_head in s:
    s = s.replace(old_calls_head, new_calls_head)

s = s.replace("""        <span class="pill pill-muted">${rows.length} שיחות בתצוגה</span>""",
              """        <span class="pill pill-muted">${rows.length} מתוך ${total} שיחות</span>""")

s = s.replace("""        <select class="inp" style="width:180px" onchange="callFilters.missing=this.value;renderCalls()">
          <option value="">כל המצבים</option>
          <option value="1" ${callFilters.missing==='1'?'selected':''}>רק שיחות עם נתונים חסרים</option>
        </select>""",
"""        <select class="inp" style="width:180px" onchange="callFilters.missing=this.value;renderCalls()">
          <option value="">כל המצבים</option>
          <option value="1" ${callFilters.missing==='1'?'selected':''}>רק שיחות עם נתונים חסרים</option>
        </select>
        <select class="inp" style="width:170px" onchange="callFilters.suspicious=this.value;renderCalls()">
          <option value="">כל השיחות</option>
          <option value="1" ${callFilters.suspicious==='1'?'selected':''}>רק שיחות חשודות</option>
        </select>""")

s = s.replace("""onclick="callFilters={search:'',from:'',to:'',rating:'',status:'',missing:''};renderCalls()\"""",
              """onclick="callFilters={search:'',from:'',to:'',rating:'',status:'',missing:'',suspicious:''};renderCalls()\"""")

# load-more button after table
s = s.replace("""      </tbody></table></div>`
    :`<div class="cardx" style="padding:40px;text-align:center">""",
"""      </tbody></table>
      ${callPage.offset + rows.length < total ? `<div style="padding:12px;text-align:center"><button class="btn" onclick="callPage.offset+=callPage.limit;renderCalls(true)">טען עוד (${total - callPage.offset - rows.length} נותרו)</button></div>` : ''}
      </div>`
    :`<div class="cardx" style="padding:40px;text-align:center">""")

io.open(p, 'w', encoding='utf-8').write(s)
print("ui patched", len(s))
