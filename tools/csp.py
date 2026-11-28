# Recompute the page's Content-Security-Policy after editing index.html: only our own inline scripts (by SHA-256)
# and the pinned CDN may run, so injected HTML can't execute code. Run: python3 tools/csp.py
import re, hashlib, base64, pathlib
p = pathlib.Path(__file__).resolve().parent.parent / 'index.html'
html = p.read_text(encoding='utf-8')
html = re.sub(r'<meta http-equiv="Content-Security-Policy"[^>]*>\n?', '', html)
hashes = ["'sha256-%s'" % base64.b64encode(hashlib.sha256(m.encode()).digest()).decode() for m in re.findall(r'<script>(.*?)</script>', html, re.S)]
csp = ("default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com " + ' '.join(hashes) +
       "; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:"
       "; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self'; worker-src 'self' blob:"
       "; object-src 'none'; base-uri 'self'; form-action 'self'")
html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="%s">' % csp, 1)
p.write_text(html, encoding='utf-8')
print(len(hashes), 'inline scripts hashed')
