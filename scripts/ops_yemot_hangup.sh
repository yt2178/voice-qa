#!/usr/bin/env bash
set -uo pipefail
cd /tmp
set -a; . /app/.agents/.env >/dev/null 2>&1; set +a
YM="https://www.call2all.co.il/ym/api"
TOK=$(cat /tmp/yemot_permanent_token.txt 2>/dev/null | tr -d '\n')
if [ -z "$TOK" ]; then
  TOK=$(curl -s --get "$YM/Login" --data-urlencode "username=$YEMOT_USERNAME" --data-urlencode "password=$YEMOT_PASSWORD" | python3 -c "import sys,json;print(json.load(sys.stdin).get('token',''))")
fi
echo "token_len=${#TOK}"
curl -s --get "$YM/DownloadFile" --data-urlencode "token=$TOK" --data-urlencode "path=ivr2:3/ext.ini" -o /tmp/ext3.ini -w "ext_http=%{http_code} size=%{size_download}\n"
echo "--- current ext.ini:"; cat /tmp/ext3.ini; echo "---"

SECRET=$(cat /tmp/.hangup_secret)
URL="https://voice-qa.y0508352872.workers.dev/api/hangup?token=$SECRET"

python3 - "$URL" <<'PY'
import sys,io
url=sys.argv[1]
s=io.open('/tmp/ext3.ini',encoding='utf-8',errors='replace').read()
lines=[l for l in s.splitlines() if l.strip() and not l.strip().startswith(('api_hangup_send','api_hangup_link'))]
if not any(l.startswith('type=') for l in lines):
    lines.insert(0,'type=api')
lines.append('api_hangup_send=yes')
lines.append('api_hangup_link='+url)
io.open('/tmp/ext3.new.ini','w',encoding='utf-8').write("\n".join(lines)+"\n")
print("new ext.ini lines:",len(lines))
PY

curl -s --get "$YM/UploadTextFile" --data-urlencode "token=$TOK" --data-urlencode "what=ivr2:3/ext.ini" --data-urlencode "contents@/tmp/ext3.new.ini" -o /tmp/up.json -w "upload_http=%{http_code}\n" 2>/dev/null || true
python3 - <<'PY'
import subprocess,os,json
tok=open('/tmp/yemot_permanent_token.txt').read().strip() if os.path.exists('/tmp/yemot_permanent_token.txt') else ''
content=open('/tmp/ext3.new.ini',encoding='utf-8').read()
r=subprocess.run(["curl","-s","--get","https://www.call2all.co.il/ym/api/UploadTextFile",
  "--data-urlencode",f"token={tok}","--data-urlencode","what=ivr2:3/ext.ini","--data-urlencode",f"contents={content}"],capture_output=True)
print("UPLOAD:", r.stdout.decode()[:200])
PY
sleep 3
curl -s --get "$YM/DownloadFile" --data-urlencode "token=$TOK" --data-urlencode "path=ivr2:3/ext.ini" -o /tmp/ext3.verify.ini -w "verify_http=%{http_code}\n"
echo "--- verified ext.ini:"; cat /tmp/ext3.verify.ini; echo "---"
