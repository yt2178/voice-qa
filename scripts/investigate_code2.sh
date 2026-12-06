#!/usr/bin/env bash
set -uo pipefail
cd /tmp
python3 - <<'PY'
import io,re
s=io.open('/tmp/ym_clean.js',encoding='utf-8').read()
H='\u05d7\u05e0\u05d5\u05db\u05d4'   # חנוכה
idx=[m.start() for m in re.finditer(H, s)]
print("mentions of chanukah:", len(idx))
for i in idx[:5]:
    print("-----")
    print(s[max(0,i-600):i+400].replace("\n"," ")[:1000])

print("\n===== MODEL CHAIN =====")
for kw in ['qwen/qwen3.8-27b','groq/compound','llama-3.3-70b','model:']:
    j=[m.start() for m in re.finditer(re.escape(kw), s)][:2]
    print(kw, j)

print("\n===== SYSTEM PROMPT / DATE INJECTION =====")
for kw in ['heDateParts','Asia/Jerusalem','היום הוא','התאריך היום','currentDate']:
    j=[m.start() for m in re.finditer(re.escape(kw), s)][:4]
    print(kw, j)
PY
