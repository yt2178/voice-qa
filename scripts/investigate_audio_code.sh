#!/usr/bin/env bash
set -uo pipefail
cd /tmp
set -a; . /app/.agents/.env >/dev/null 2>&1; set +a

echo "===== GROQ TRANSCRIBE (independent check) ====="
for f in a2 q3 old; do
  echo "--- $f"
  curl -s -m 90 "https://api.groq.com/openai/v1/audio/transcriptions" \
    -H "Authorization: Bearer $GROQ_API_KEY" \
    -F "file=@/tmp/$f.wav" -F "model=whisper-large-v3" -F "language=he" -F "response_format=json" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('text') or d)"
done

echo "===== CODE: chanukah logic in live worker ====="
python3 - <<'PY'
import io,re
s=io.open('/tmp/ym_clean.js',encoding='utf-8').read()
idx=[m.start() for m in re.finditer('\\u05D7\\u05E0\\u05D5\\u05DB\\u05D4', s)]
print("chanukah mentions:", len(idx))
for i in idx[:6]:
    print("-----")
    print(s[max(0,i-700):i+500].replace("\\n"," ")[:1100])
PY
