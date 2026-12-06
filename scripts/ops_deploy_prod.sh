#!/usr/bin/env bash
set -euo pipefail
cd /app/conversations/69b1d43dd3a65343bc55b872/voice-qa-v2
set -a; . /app/.agents/.env >/dev/null 2>&1; set +a
ACC=7281e4c483b770daca76da79d031ee7c
T="Authorization: Bearer $CLOUDFLARE_API_TOKEN"
B="https://voice-qa.y0508352872.workers.dev"

python3 - <<'PY'
import io
p='src/worker.js'; s=io.open(p,encoding='utf-8').read()
old = '''  const secret = env.HANGUP_SECRET || "";
  const raw = await req.text();
  const sig = (req.headers.get("X-Yemot-Signature") || "").trim().toLowerCase();
  if (!secret) return J({ ok: false, error: "not_configured" }, 503);
  const want = await hmac(secret, raw);
  if (!sig || sig !== want) {'''
new = '''  const secret = env.HANGUP_SECRET || "";
  const raw = await req.text();
  const sig = (req.headers.get("X-Yemot-Signature") || "").trim().toLowerCase();
  if (!secret) return J({ ok: false, error: "not_configured" }, 503);
  const qtoken = String(url.searchParams.get("token") || "").trim();
  const tokenOk = qtoken.length > 0 && qtoken === secret;
  const want = await hmac(secret, raw);
  if (!tokenOk && (!sig || sig !== want)) {'''
assert old in s, "sig block not found"
s = s.replace(old, new, 1)
io.open(p,'w',encoding='utf-8').write(s); print("handler accepts ?token=")
PY

python3 build.py
sed 's/^const HTML = .*$/const HTML = "x";/; s/^const CSS = .*$/const CSS = "x";/' worker.js > /tmp/wkchk.mjs
node --check /tmp/wkchk.mjs && echo "SYNTAX OK"
cp worker.js /tmp/vqa_prod_prev_$(date -u +%H%M).js

python3 - <<'PY'
import json
meta = {
 "main_module": "worker.js",
 "compatibility_date": "2024-11-01",
 "bindings": [
   {"type":"kv_namespace","name":"QA_DATA","namespace_id":"92b0c129f35d47b2aa33a8c9d10dc8a7"},
   {"type":"ai","name":"AI"},
   {"type":"ratelimit","name":"RL_LOGIN","namespace_id":"2001","simple":{"limit":10,"period":60}},
   {"type":"ratelimit","name":"RL_HEAVY","namespace_id":"2002","simple":{"limit":6,"period":60}},
   {"type":"ratelimit","name":"RL_READ","namespace_id":"2003","simple":{"limit":240,"period":60}},
   {"type":"ratelimit","name":"RL_AUDIO","namespace_id":"2004","simple":{"limit":300,"period":60}},
   {"type":"ratelimit","name":"RL_WRITE","namespace_id":"2005","simple":{"limit":60,"period":60}}
 ]
}
json.dump(meta, open('/tmp/prod_meta.json','w'))
print("meta bindings:", [b["name"] for b in meta["bindings"]])
PY

python3 - <<'PY'
import json,os,urllib.request,uuid
acc="7281e4c483b770daca76da79d031ee7c"; tok=os.environ["CLOUDFLARE_API_TOKEN"]
js=open('/app/conversations/69b1d43dd3a65343bc55b872/voice-qa-v2/worker.js','rb').read()
meta=open('/tmp/prod_meta.json','rb').read()
b='----CF'+uuid.uuid4().hex
def part(name, data, ctype):
    return (f'--{b}\r\nContent-Disposition: form-data; name="{name}"; filename="{name}"\r\nContent-Type: {ctype}\r\n\r\n').encode()+data+b'\r\n'
body = part("metadata", meta, "application/json") + part("worker.js", js, "application/javascript+module") + f'--{b}--\r\n'.encode()
req=urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{acc}/workers/scripts/voice-qa", data=body, method="PUT",
  headers={"Authorization":f"Bearer {tok}","Content-Type":f"multipart/form-data; boundary={b}"})
try:
    r=urllib.request.urlopen(req,timeout=180); d=json.loads(r.read()); print("DEPLOY", r.status, "success", d.get("success"))
except urllib.error.HTTPError as e:
    print("DEPLOY ERROR", e.code, e.read()[:300])
PY

SECRET=$(openssl rand -hex 24)
curl -s -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/voice-qa/secrets" \
  -H "$T" -H "Content-Type: application/json" \
  -d "{\"name\":\"HANGUP_SECRET\",\"text\":\"$SECRET\",\"type\":\"secret_text\"}" -o /dev/null -w "hangup_secret=%{http_code}\n"
echo "$SECRET" > /tmp/.hangup_secret
sleep 8

echo "=== healthz:"; curl -s -m 20 "$B/healthz"; echo
echo "=== login:"; rm -f /tmp/ck.txt; curl -s -c /tmp/ck.txt -o /dev/null -m 20 -X POST -H "Content-Type: application/json" -d '{"password":"6zjEoPMF8X"}' "$B/api/login" -w "%{http_code}\n"
echo "=== stats:"; curl -s -m 30 -b /tmp/ck.txt "$B/api/stats" | python3 -c "import sys,json;d=json.load(sys.stdin);print({k:d.get(k) for k in ['calls','turns','archive_calls','collection_start']})"
echo "=== archive:"; curl -s -m 30 -b /tmp/ck.txt "$B/api/calls?archive=1&limit=1" | python3 -c "import sys,json;print('archive',json.load(sys.stdin)['total'])"
echo "=== hangup valid:"; curl -s -m 25 "$B/api/hangup?token=$SECRET&call_id=prod_hangup_test_001&phone=0537876782&ended_at=2026-12-06T15:30:00%2B02:00"; echo
echo "=== hangup dup:"; curl -s -m 25 "$B/api/hangup?token=$SECRET&call_id=prod_hangup_test_001&phone=0537876782"; echo
echo "=== hangup bad token:"; curl -s -m 25 "$B/api/hangup?token=wrong&call_id=x1" -w " [%{http_code}]\n"
echo "=== hangup no id:"; curl -s -m 25 "$B/api/hangup?token=$SECRET&phone=0537876782"; echo
