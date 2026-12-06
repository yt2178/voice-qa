#!/usr/bin/env bash
set -euo pipefail
cd /tmp
set -a; . /app/.agents/.env >/dev/null 2>&1; set +a
ACC=7281e4c483b770daca76da79d031ee7c
NS=92b0c129f35d47b2aa33a8c9d10dc8a7
T="Authorization: Bearer $CLOUDFLARE_API_TOKEN"

python3 - <<'PY'
import json,subprocess,os,urllib.parse,time
acc="7281e4c483b770daca76da79d031ee7c"; ns="92b0c129f35d47b2aa33a8c9d10dc8a7"; tok=os.environ["CLOUDFLARE_API_TOKEN"]
def api(u): return subprocess.run(["curl","-s","-H",f"Authorization: Bearer {tok}",u],capture_output=True).stdout
keys=[];cur=None
while True:
    u=f"https://api.cloudflare.com/client/v4/accounts/{acc}/storage/kv/namespaces/{ns}/keys?limit=1000"+(f"&cursor={cur}" if cur else "")
    d=json.loads(api(u)); keys+=[k['name'] for k in d.get('result',[])]
    cur=d.get('result_info',{}).get('cursor')
    if not cur: break
out={}
for k in keys:
    v=api(f"https://api.cloudflare.com/client/v4/accounts/{acc}/storage/kv/namespaces/{ns}/values/{urllib.parse.quote(k,safe='')}")
    out[k]=v.decode('utf-8','replace')[:200000]
fn=f"/tmp/voice-qa-backup-{time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())}.json"
json.dump(out,open(fn,"w")); print("BACKUP",len(out),"keys ->",fn)
PY

cd /app/conversations/69b1d43dd3a65343bc55b872/voice-qa-v2
sed -i 's|crons = \["\* \* \* \* \*"\]|crons = ["*/5 * * * *"]|' wrangler.toml
grep -A2 crons wrangler.toml

curl -s -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/voice-qa/schedules" \
  -H "$T" -H "Content-Type: application/json" -d '[{"cron":"*/5 * * * *"}]' | head -c 150
echo
curl -s "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/voice-qa/schedules" -H "$T" \
  | python3 -c "import sys,json;print('SCHEDULES:',[x['cron'] for x in json.load(sys.stdin)['result']['schedules']])"
