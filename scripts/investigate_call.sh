#!/usr/bin/env bash
set -uo pipefail
cd /tmp
B="https://voice-qa.y0508352872.workers.dev"
CID=3ad38b1afdb3b62a1005b3f2b74ac86d7ec81f97

echo "===== CALL RECORD ====="
curl -s -m 40 -b /tmp/ck.txt "$B/api/calls/$CID" -o /tmp/call.json
python3 - <<'PY'
import json
d=json.load(open('/tmp/call.json'))
c=d.get('call') or {}
print("start",c.get('start_at'),"end",c.get('end_at'),"dur",c.get('duration_sec'))
print("api_calls_count",c.get('api_calls_count'))
for t in d.get('turns') or []:
    print(f"T{t['seq']}: enter {t.get('enter_at')} exit {t.get('exit_at')} dur {t.get('duration_sec')} q={t.get('question_path')} qsec={t.get('question_sec')} a={t.get('answer_path')} resp={t.get('response_sec')} q_state={t.get('q_state')} a_state={t.get('a_state')}")
print("SYSTEM:", json.dumps(d.get('system'), ensure_ascii=False))
print("API_LOGS:")
for a in d.get('api_logs') or []:
    print("  ", a.get('at'), a.get('answer_type'), a.get('audio_path'))
PY

echo "===== YEMOT TOKEN ====="
TOK=$(cat /tmp/yemot_permanent_token.txt 2>/dev/null | tr -d '\n')
if [ -z "$TOK" ]; then TOK=$(printenv YEMOT_TOKEN); fi
echo "token_len=${#TOK}"

echo "===== DIR ivr2:3/r ====="
curl -s -m 30 "https://www.call2all.co.il/ym/api/GetIVR2Dir?token=$TOK&path=ivr2:3/r" -o /tmp/dir3r.json
python3 - <<'PY'
import json
try:
    d=json.load(open('/tmp/dir3r.json'))
except Exception as e:
    print("parse err", e); raise SystemExit
fs=d.get('files') or d.get('dirDetails') or []
print("count", len(fs))
for f in fs[-12:]:
    print(" ", f.get('name'), f.get('date'), f.get('size'), f.get('duration') or '')
PY

echo "===== DOWNLOAD 410.wav ====="
curl -s -m 60 "https://www.call2all.co.il/ym/api/DownloadFile?token=$TOK&path=ivr2:3/r/410.wav" -o /tmp/q3.wav -w "http=%{http_code} size=%{size_download}\n"
head -c4 /tmp/q3.wav | od -c | head -1
ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/q3.wav 2>/dev/null || echo "ffprobe n/a"

echo "===== DOWNLOAD answer 1796563891378 ====="
curl -s -m 60 "https://www.call2all.co.il/ym/api/DownloadFile?token=$TOK&path=ivr2:9/r/1796563891378_5894.wav" -o /tmp/a2.wav -w "http=%{http_code} size=%{size_download}\n"
head -c4 /tmp/a2.wav | od -c | head -1
ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/a2.wav 2>/dev/null || echo "ffprobe n/a"

echo "===== DOWNLOAD 1796341639915_8676 ====="
curl -s -m 60 "https://www.call2all.co.il/ym/api/DownloadFile?token=$TOK&path=ivr2:9/r/1796341639915_8676.wav" -o /tmp/old.wav -w "http=%{http_code} size=%{size_download}\n"
head -c4 /tmp/old.wav | od -c | head -1
ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/old.wav 2>/dev/null || echo "ffprobe n/a"
