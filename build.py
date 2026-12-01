import io, json
html = io.open('public/index.html', encoding='utf-8').read()
css = io.open('public/app.css', encoding='utf-8').read()
w = io.open('src/worker.js', encoding='utf-8').read()
w = w.replace('const HTML = __HTML__;', 'const HTML = ' + json.dumps(html, ensure_ascii=False) + ';')
w = w.replace('const CSS = __CSS__;', 'const CSS = ' + json.dumps(css, ensure_ascii=False) + ';')
io.open('worker.js', 'w', encoding='utf-8').write(w)
print('built worker.js bytes', len(w))
