"""Stand-in sites served under real hostnames for testing the extension.
Every HTML response carries a serve counter so tests can tell a frozen copy from a live one."""
import html, itertools, os, ssl, sys, threading
HERE = os.path.dirname(os.path.abspath(__file__))
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

counter = itertools.count(1)
lock = threading.Lock()
def serve_no():
    with lock:
        return next(counter)

HN_CSS = """
body { font-family: Verdana, Geneva, sans-serif; font-size: 10pt; color: #828282; }
td { font-family: Verdana, Geneva, sans-serif; font-size: 10pt; color: #828282; }
a:link { color: #000000; text-decoration: none; }
a:visited { color: #828282; text-decoration: none; }
.hnname { font-weight: bold; }
.pagetop a:visited { color: #000000; }
.titleline { font-size: 10pt; }
.subline { font-size: 7pt; }
.rank { color: #828282; }
#hnmain { background-color: #f6f6ef; width: 85%; }
.topbar { background-color: #ff6600; }
"""

def hn_front(p=1):
    n = serve_no()
    rows = []
    for i in range(30):
        k = (p - 1) * 30 + i + 1
        rows.append(f"""<tr class="athing submission" id="{k}"><td class="title"><span class="rank">{k}.</span></td>
<td class="title"><span class="titleline"><a href="https://blog.example.org/post-{k}">Story number {k} about something interesting (served #{n})</a>
<span class="sitebit comhead"> (<a href="from?site=blog.example.org"><span class="sitestr">blog.example.org</span></a>)</span></span></td></tr>
<tr><td colspan="1"></td><td class="subtext"><span class="subline"><span class="score">{100 + k} points</span> by user{k}
<a href="item?id={k}">{k * 3}&nbsp;comments</a></span></td></tr><tr class="spacer" style="height:5px"></tr>""")
    return f"""<html lang="en" op="news"><head><meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" type="text/css" href="news.css"><link rel="icon" href="favicon.ico">
<link rel="alternate" type="application/rss+xml" title="RSS" href="rss"><title>Hacker News</title></head>
<body><center><table id="hnmain" border="0" cellpadding="0" cellspacing="0">
<tr><td class="topbar"><table border="0" cellpadding="0" cellspacing="0" width="100%" style="padding:2px"><tr>
<td style="width:18px;padding-right:4px"><a href="https://news.ycombinator.com"><img src="y18.svg" width="18" height="18" style="border:1px white solid; display:block"></a></td>
<td style="line-height:12pt; height:10px;"><span class="pagetop"><b class="hnname"><a href="news">Hacker News</a></b>
<a href="newest">new</a> | <a href="front">past</a> | <a href="ask">ask</a> | <a href="show">show</a></span>
<span id="clock" style="float:right">clock</span></td></tr></table></td></tr>
<tr style="height:10px"></tr><tr id="bigbox"><td><table border="0" cellpadding="0" cellspacing="0">{''.join(rows)}
<tr><td colspan="2"></td><td class="title"><a href="?p={p + 1}" class="morelink" rel="next">More</a></td></tr></table></td></tr></table></center>
<script>setInterval(() => {{ document.getElementById('clock').textContent = 'live ' + Date.now(); }}, 50);</script>
</body></html>"""

def hn_item(i):
    n = serve_no()
    comments = ''.join(f'<tr class="comtr"><td class="default"><span class="commtext">Comment {c} on story {i} (served #{n})</span></td></tr>' for c in range(5))
    return f"""<html lang="en" op="item"><head><link rel="stylesheet" href="news.css"><title>Story {i} | Hacker News</title></head>
<body><center><table id="hnmain"><tr><td><a href="news">Hacker News</a></td></tr>
<tr><td><span class="titleline"><a href="https://blog.example.org/post-{i}">Story number {i}</a></span>
<form method="post" action="comment"><textarea name="text" rows="4" cols="60"></textarea><br><input type="submit" value="add comment"></form>
<table class="comment-tree">{comments}</table></td></tr></table></center></body></html>"""

Y18 = b'<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"><rect width="18" height="18" fill="#f60"/><text x="5" y="14" font-size="13" fill="#fff" font-family="Verdana">Y</text></svg>'

def reddit_listing(sub):
    n = serve_no()
    count = 600 if sub == 'huge' else 8
    filler = ''.join(f'.rule-{i} {{ margin: {i % 7}px; padding: {i % 5}px; color: rgb({i % 255}, 10, 20); }}' for i in range(2500)) if sub == 'huge' else ''
    posts = ''.join(
        f'<fake-post permalink="/r/{sub}/comments/abc{k}/post_{k}/" post-title="Post {k} in r/{sub} (served #{n})" '
        f'thumb="https://i.redd.it/thumb{k % 4}.png"></fake-post>' for k in range(1, count + 1))
    return f"""<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>r/{sub}</title>
<link rel="alternate" type="application/atom+xml" href="/r/{sub}/.rss">
<style>body {{ font-family: system-ui, sans-serif; background: #dae0e6; margin: 0; }} header {{ background: #fff; padding: 10px 16px; font-weight: 700; }}
main {{ max-width: 640px; margin: 16px auto; }}</style></head>
<body><header>reddit <span id="clock">clock</span></header><main><h1>r/{sub}</h1>{posts}
<img id="lazyimg" class="lazy" width="140" height="105" alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="https://i.redd.it/thumb3.png"></main>
<script>
const sheet = new CSSStyleSheet();
sheet.replaceSync(`:host {{ display: block; background: #fff; border: 1px solid #ccc; border-radius: 8px; padding: 10px; margin: 10px 0; }}
.title {{ color: rgb(0, 121, 211); font-weight: 700; font-size: 16px; }} a {{ text-decoration: none; }}
a:visited .title {{ color: rgb(128, 0, 128); }} img {{ display: block; margin-top: 8px; border-radius: 4px; }} {filler}`);
customElements.define('fake-post', class extends HTMLElement {{
  connectedCallback() {{
    if (this.shadowRoot) return;
    const r = this.attachShadow({{ mode: 'open' }});
    r.adoptedStyleSheets = [sheet];
    r.innerHTML = `<a href="${{this.getAttribute('permalink')}}" target="_self"><span class="title">${{this.getAttribute('post-title')}}</span></a>
      <img src="${{this.getAttribute('thumb')}}" width="140" height="105" alt="">`;
  }}
}});
setInterval(() => {{ document.getElementById('clock').textContent = 'live ' + Date.now(); }}, 50);
{INFINITE if sub == 'scroll' else ''}
</script></body></html>"""

# Infinite scroll: when the end of the list comes into view, 8 more posts arrive (6 times at most).
INFINITE = """
let batch = 0;
const main = document.querySelector('main');
const sentinel = document.createElement('div'); sentinel.id = 'sentinel'; sentinel.style.height = '1px';
main.appendChild(sentinel);
new IntersectionObserver((es) => {
  if (!es.some((e) => e.isIntersecting) || batch >= 6) return;
  batch++;
  setTimeout(() => {
    for (let k = 1; k <= 8; k++) {
      const p = document.createElement('fake-post');
      const n = 8 + (batch - 1) * 8 + k;
      p.setAttribute('permalink', '/r/scroll/comments/x' + n + '/p/');
      p.setAttribute('post-title', 'Post ' + n + ' in r/scroll (batch ' + batch + ')');
      p.setAttribute('thumb', 'https://i.redd.it/thumb' + (n % 4) + '.png');
      main.insertBefore(p, sentinel);
    }
  }, 300);
}).observe(sentinel);
"""

def reddit_comments(path):
    n = serve_no()
    return f"""<!DOCTYPE html><html><head><title>comments</title></head><body><h1>Comments page {html.escape(path)}</h1>
<p>Comment A (served #{n})</p><p>Comment B</p></body></html>"""

SITE_CSS = ('header { background: url(https://i.redd.it/thumb0.png) no-repeat -9999px 0; }\n'
            'footer { background: url(https://i.redd.it/thumb0.png?v=2) no-repeat -9999px 0; }\n')

def news_front():
    n = serve_no()
    items = ''.join(f'<li class="card"><a class="headline" href="/2026/12/08/headline-number-{k}-about-the-economy-today">Headline number {k} about the economy and the world today</a></li>' for k in range(1, 26))
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>Example News</title>
<meta property="og:type" content="website"><link rel="alternate" type="application/rss+xml" href="/rss">
<style>body{{font-family:Georgia,serif;max-width:900px;margin:auto}} .card{{padding:6px 0;border-bottom:1px solid #eee}}</style>
<link rel="stylesheet" href="https://blog.example.org/site.css"><link rel="stylesheet" href="https://blog.example.org/missing.css"></head>
<body><header><h1>Example News</h1><p>Served #{n}</p></header><nav><a href="/world">World</a> <a href="/business">Business</a></nav>
<main><ul>{items}</ul></main><footer><a href="/about">About us and our editorial standards</a></footer></body></html>"""

def news_article(path):
    n = serve_no()
    paras = ''.join(f'<p>Paragraph {k} of a long article. ' + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. ' * 6 + '</p>' for k in range(25))
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>An article</title>
<meta property="og:type" content="article"><meta property="article:published_time" content="2026-12-08T07:00:00Z">
<script type="application/ld+json">{{"@context":"https://schema.org","@type":"NewsArticle","headline":"x"}}</script>
<link rel="alternate" type="application/rss+xml" href="/rss"></head>
<body><h1>An article {html.escape(path)}</h1><p>Served #{n}</p><article>{paras}</article>
<aside><a href="/2026/12/08/another-related-story-on-the-same-topic">Another related story on the same topic</a></aside></body></html>"""

def login():
    return """<!DOCTYPE html><html><head><title>Sign in</title></head><body><h1>Sign in</h1>
<form><input name="u"><input type="password" name="p"></form></body></html>"""

def blog_post(path):
    n = serve_no()
    return f"""<!DOCTYPE html><html><head><title>Blog {html.escape(path)}</title><meta property="og:type" content="article"></head>
<body><h1>Blog post {html.escape(path)}</h1><p>Served #{n}</p></body></html>"""


class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        sys.stderr.write('%s %s\n' % (self.headers.get('Host'), fmt % a))

    def send(self, body, ctype='text/html; charset=utf-8', status=200):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        # Like the real sites: refuse to be shown inside another page's frame.
        self.send_header('X-Frame-Options', 'SAMEORIGIN')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        host = (self.headers.get('Host') or '').split(':')[0]
        u = urlparse(self.path)
        q = parse_qs(u.query)
        path = u.path
        if host == 'news.ycombinator.com':
            if path in ('/', '/news', '/front', '/ask', '/show'):
                return self.send(hn_front(int(q.get('p', ['1'])[0])))
            if path == '/item':
                return self.send(hn_item(q.get('id', ['0'])[0]))
            if path == '/news.css':
                return self.send(HN_CSS, 'text/css')
            if path == '/y18.svg':
                return self.send(Y18, 'image/svg+xml')
            if path == '/newest':
                return self.send(hn_front())
        if host in ('www.reddit.com', 'reddit.com', 'old.reddit.com'):
            parts = [p for p in path.split('/') if p]
            if len(parts) >= 3 and parts[2] == 'comments':
                return self.send(reddit_comments(path))
            if len(parts) >= 2 and parts[0] == 'r':
                return self.send(reddit_listing(parts[1]))
            if not parts:
                return self.send(reddit_listing('popular'))
        if host == 'i.redd.it' and path.startswith('/thumb'):
            with open(os.path.join(HERE, path.lstrip('/')), 'rb') as f:
                return self.send(f.read(), 'image/png')
        if host == 'news.example.com':
            if path == '/':
                return self.send(news_front())
            if path == '/login':
                return self.send(login())
            if path.startswith('/2026/'):
                return self.send(news_article(path))
        if host == 'blog.example.org':
            # Cross-origin sheets: one URL is the start of another, and one sheet is missing.
            if path == '/site.css':
                return self.send(SITE_CSS, 'text/css')
            if path == '/missing.css':
                return self.send('/* Not here */', 'text/css', 404)
            return self.send(blog_post(path))
        self.send('not found', 'text/plain', 404)


if __name__ == '__main__':
    srv = ThreadingHTTPServer(('127.0.0.1', int(os.environ.get('PORT', 443))), H)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(os.path.join(HERE, 'cert.pem'), os.path.join(HERE, 'key.pem'))
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    print('serving', flush=True)
    srv.serve_forever()
