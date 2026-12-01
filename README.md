# voice-qa — בקרת איכות לעוזר הקולי (ימות המשיח)

מערכת עצמאית: Cloudflare Workers + אתר + ניגון הקלטות. ללא תלות ב-Base44.

## כתובת
https://voice-qa.y0508352872.workers.dev

## מבנה
- `worker.js` — השרת (API, אימות, סנכרון ימות, פרוקסי הקלטות, ייצוא). קובץ הבנייה נוצר מ-`src/worker.js` + `public/`.
- `public/index.html` — הממשק (עברית, RTL, עיצוב זהה לאפליקציית המקור).
- `public/app.css` — גיליון העיצוב המקורי.
- `schema.sql` — סכימת D1.
- `scripts/smoke.mjs` — בדיקות עשן לפריסה.

## בנייה
```
python3 build.py   # מטמיע HTML+CSS בתוך worker.js
```

## פריסה
```
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/<ACC>/workers/scripts/voice-qa" \
  -H "Authorization: Bearer <CF_TOKEN>" \
  -F "metadata=@meta.json;type=application/json" \
  -F "worker.js=@worker.js;type=application/javascript+module"
```
או אוטומטית דרך GitHub Actions (`.github/workflows/deploy.yml`).

## סודות (Cloudflare Secrets)
`YEMOT_USERNAME`, `YEMOT_PASSWORD`, `APP_PASSWORD`, `SESSION_SECRET`, `SYNC_KEY`.

## אבטחה
- כל נתוני השיחות, ההקלטות והדירוגים דורשים התחברות (cookie חתום HMAC, 30 יום).
- אין נתיב אבחון ציבורי; אין חשיפת טוקן ימות; מספרי טלפון מוסתרים בתצוגה ובייצוא.
- הגבלת ניסיונות התחברות (8 כשלים ל-15 דקות לכל IP).
- סנכרון ידני דורש `SYNC_KEY`.

## סנכרון
Cron כל 2 דקות קורא את לוגי ימות ומעדכן שיחות, תורות, הקלטות וקריאות API. מניעת כפילויות לפי `CallId` + `seq`.
