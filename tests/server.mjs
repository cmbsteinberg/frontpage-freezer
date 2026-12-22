// Stand-in sites served under real hostnames for testing the extension.
// Every HTML response carries a serve counter so tests can tell a frozen copy from a live one.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HOSTS = [
  'news.ycombinator.com',
  'www.reddit.com',
  'reddit.com',
  'old.reddit.com',
  'i.redd.it',
  'news.example.com',
  'blog.example.org',
];

let counter = 0;
const serveNo = () => ++counter;
const range = (n, from = 0) => Array.from({ length: n }, (_, i) => i + from);
const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' })[c]);

// A self-signed certificate for every host, made once with openssl (tests/*.pem are ignored by git).
function certificate() {
  const key = join(HERE, 'key.pem');
  const cert = join(HERE, 'cert.pem');
  if (!existsSync(key) || !existsSync(cert)) {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '30',
        '-subj',
        '/CN=test',
        '-addext',
        `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(',')}`,
      ],
      { stdio: 'ignore' },
    );
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

// Large noisy photos (about 2.5 MB of PNG each), so the extension has something to shrink to WebP.
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0, o = 0; y < height; y++) {
    raw[o++] = 0; // no filter
    for (let x = 0; x < width; x++, o += 3) raw.fill(pixel(x, y), o, o + 3);
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function noisyPhoto(seed) {
  let s = seed + 1;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s + 1) / 4294967297;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  return png(1200, 900, (_x, y) => {
    const noise = Math.min(255, Math.max(0, 128 + 60 * gauss()));
    return Math.round(noise * 0.6 + (y / 900) * 255 * 0.4);
  });
}
const THUMBS = range(4).map(noisyPhoto);

const HN_CSS = `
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
`;

function hnFront(p = 1) {
  const n = serveNo();
  const rows = range(30, 1).map((i) => {
    const k = (p - 1) * 30 + i;
    return `<tr class="athing submission" id="${k}"><td class="title"><span class="rank">${k}.</span></td>
<td class="title"><span class="titleline"><a href="https://blog.example.org/post-${k}">Story number ${k} about something interesting (served #${n})</a>
<span class="sitebit comhead"> (<a href="from?site=blog.example.org"><span class="sitestr">blog.example.org</span></a>)</span></span></td></tr>
<tr><td colspan="1"></td><td class="subtext"><span class="subline"><span class="score">${100 + k} points</span> by user${k}
<a href="item?id=${k}">${k * 3}&nbsp;comments</a></span></td></tr><tr class="spacer" style="height:5px"></tr>`;
  });
  return `<html lang="en" op="news"><head><meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" type="text/css" href="news.css"><link rel="icon" href="favicon.ico">
<link rel="alternate" type="application/rss+xml" title="RSS" href="rss"><title>Hacker News</title></head>
<body><center><table id="hnmain" border="0" cellpadding="0" cellspacing="0">
<tr><td class="topbar"><table border="0" cellpadding="0" cellspacing="0" width="100%" style="padding:2px"><tr>
<td style="width:18px;padding-right:4px"><a href="https://news.ycombinator.com"><img src="y18.svg" width="18" height="18" style="border:1px white solid; display:block"></a></td>
<td style="line-height:12pt; height:10px;"><span class="pagetop"><b class="hnname"><a href="news">Hacker News</a></b>
<a href="newest">new</a> | <a href="front">past</a> | <a href="ask">ask</a> | <a href="show">show</a></span>
<span id="clock" style="float:right">clock</span></td></tr></table></td></tr>
<tr style="height:10px"></tr><tr id="bigbox"><td><table border="0" cellpadding="0" cellspacing="0">${rows.join('')}
<tr><td colspan="2"></td><td class="title"><a href="?p=${p + 1}" class="morelink" rel="next">More</a></td></tr></table></td></tr></table></center>
<script>setInterval(() => { document.getElementById('clock').textContent = 'live ' + Date.now(); }, 50);</script>
</body></html>`;
}

function hnItem(i) {
  const n = serveNo();
  const comments = range(5)
    .map(
      (c) =>
        `<tr class="comtr"><td class="default"><span class="commtext">Comment ${c} on story ${i} (served #${n})</span></td></tr>`,
    )
    .join('');
  return `<html lang="en" op="item"><head><link rel="stylesheet" href="news.css"><title>Story ${i} | Hacker News</title></head>
<body><center><table id="hnmain"><tr><td><a href="news">Hacker News</a></td></tr>
<tr><td><span class="titleline"><a href="https://blog.example.org/post-${i}">Story number ${i}</a></span>
<form method="post" action="comment"><textarea name="text" rows="4" cols="60"></textarea><br><input type="submit" value="add comment"></form>
<table class="comment-tree">${comments}</table></td></tr></table></center></body></html>`;
}

const Y18 =
  '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"><rect width="18" height="18" fill="#f60"/><text x="5" y="14" font-size="13" fill="#fff" font-family="Verdana">Y</text></svg>';

// Infinite scroll: when the end of the list comes into view, 8 more posts arrive (6 times at most).
const INFINITE = `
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
`;

function redditListing(sub) {
  const n = serveNo();
  const count = sub === 'huge' ? 600 : 8;
  const filler =
    sub === 'huge'
      ? range(2500)
          .map((i) => `.rule-${i} { margin: ${i % 7}px; padding: ${i % 5}px; color: rgb(${i % 255}, 10, 20); }`)
          .join('')
      : '';
  const posts = range(count, 1)
    .map(
      (k) =>
        `<fake-post permalink="/r/${sub}/comments/abc${k}/post_${k}/" post-title="Post ${k} in r/${sub} (served #${n})" ` +
        `thumb="https://i.redd.it/thumb${k % 4}.png"></fake-post>`,
    )
    .join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>r/${sub}</title>
<link rel="alternate" type="application/atom+xml" href="/r/${sub}/.rss">
<style>body { font-family: system-ui, sans-serif; background: #dae0e6; margin: 0; } header { background: #fff; padding: 10px 16px; font-weight: 700; }
main { max-width: 640px; margin: 16px auto; }</style></head>
<body><header>reddit <span id="clock">clock</span></header><main><h1>r/${sub}</h1>${posts}
<img id="lazyimg" class="lazy" width="140" height="105" alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="https://i.redd.it/thumb3.png"></main>
<script>
const sheet = new CSSStyleSheet();
sheet.replaceSync(\`:host { display: block; background: #fff; border: 1px solid #ccc; border-radius: 8px; padding: 10px; margin: 10px 0; }
.title { color: rgb(0, 121, 211); font-weight: 700; font-size: 16px; } a { text-decoration: none; }
a:visited .title { color: rgb(128, 0, 128); } img { display: block; margin-top: 8px; border-radius: 4px; } ${filler}\`);
customElements.define('fake-post', class extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const r = this.attachShadow({ mode: 'open' });
    r.adoptedStyleSheets = [sheet];
    r.innerHTML = \`<a href="\${this.getAttribute('permalink')}" target="_self"><span class="title">\${this.getAttribute('post-title')}</span></a>
      <img src="\${this.getAttribute('thumb')}" width="140" height="105" alt="">\`;
  }
});
setInterval(() => { document.getElementById('clock').textContent = 'live ' + Date.now(); }, 50);
${sub === 'scroll' ? INFINITE : ''}
</script></body></html>`;
}

function redditComments(path) {
  const n = serveNo();
  return `<!DOCTYPE html><html><head><title>comments</title></head><body><h1>Comments page ${escapeHtml(path)}</h1>
<p>Comment A (served #${n})</p><p>Comment B</p></body></html>`;
}

const SITE_CSS =
  'header { background: url(https://i.redd.it/thumb0.png) no-repeat -9999px 0; }\n' +
  'footer { background: url(https://i.redd.it/thumb0.png?v=2) no-repeat -9999px 0; }\n';

function newsFront() {
  const n = serveNo();
  const items = range(25, 1)
    .map(
      (k) =>
        `<li class="card"><a class="headline" href="/2026/12/08/headline-number-${k}-about-the-economy-today">Headline number ${k} about the economy and the world today</a></li>`,
    )
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Example News</title>
<noscript><img src="https://i.redd.it/thumb1.png?pixel" alt=""></noscript>
<meta property="og:type" content="website"><link rel="alternate" type="application/rss+xml" href="/rss">
<style>body{font-family:Georgia,serif;max-width:900px;margin:auto} .card{padding:6px 0;border-bottom:1px solid #eee}
.reserved{min-height:250px} #menu{display:none !important}</style>
<link rel="stylesheet" href="https://blog.example.org/site.css"><link rel="stylesheet" href="https://blog.example.org/missing.css"></head>
<body><div class="reserved" id="slot-wrap"><aside><div class="ad-slot">Advertisement</div></aside></div>
<div class="reserved" id="blocked-wrap"><div class="sponsored-box">Buy now</div></div>
<div id="menu">Closed menu</div><section id="mixed"><div class="ad-slot">Advertisement</div><p>Real text beside an ad</p></section>
<header><h1>Example News</h1><p>Served #${n}</p></header><nav><a href="/world">World</a> <a href="/business">Business</a></nav>
<main><ul>${items}</ul></main><footer><a href="/about">About us and our editorial standards</a></footer></body></html>`;
}

// A front page with a cookie notice open: scrolling locked, a backdrop, and the notice in a component.
function newsWithPopup() {
  return newsFront().replace(
    '<body>',
    `<style>html{overflow-y:scroll} body{position:fixed;overflow:hidden;width:100%}
.layer{position:fixed;inset:0;background:#0008;z-index:9}</style><body>
<div class="layer" id="backdrop"></div><cookie-notice></cookie-notice><script>
document.querySelector('cookie-notice').attachShadow({ mode: 'open' }).innerHTML =
  '<div style="position:fixed;inset:20%;background:#fff;z-index:10"><h2>We value your privacy</h2><button>Accept</button></div>';
</script>`,
  );
}

// A site that keeps its whole page in a fixed layer that scrolls by itself.
const newsInFixedLayer = () =>
  newsFront()
    .replace('<body>', '<body style="overflow:hidden"><div id="app" style="position:fixed;inset:0;overflow:auto">')
    .replace('</body>', '</div></body>');

function newsArticle(path) {
  const n = serveNo();
  const lorem = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. '.repeat(6);
  const paras = range(25)
    .map((k) => `<p>Paragraph ${k} of a long article. ${lorem}</p>`)
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>An article</title>
<meta property="og:type" content="article"><meta property="article:published_time" content="2026-12-08T07:00:00Z">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"NewsArticle","headline":"x"}</script>
<link rel="alternate" type="application/rss+xml" href="/rss"></head>
<body><h1>An article ${escapeHtml(path)}</h1><p>Served #${n}</p><article>${paras}</article>
<aside><a href="/2026/12/08/another-related-story-on-the-same-topic">Another related story on the same topic</a></aside></body></html>`;
}

const LOGIN = `<!DOCTYPE html><html><head><title>Sign in</title></head><body><h1>Sign in</h1>
<form><input name="u"><input type="password" name="p"></form></body></html>`;

function blogPost(path) {
  const n = serveNo();
  return `<!DOCTYPE html><html><head><title>Blog ${escapeHtml(path)}</title><meta property="og:type" content="article"></head>
<body><h1>Blog post ${escapeHtml(path)}</h1><p>Served #${n}</p></body></html>`;
}

const HTML = 'text/html; charset=utf-8';

// [body, content type, status] for a request, or undefined for a 404.
function route(host, url) {
  const { pathname: path, searchParams: q } = url;
  if (host === 'news.ycombinator.com') {
    if (['/', '/news', '/front', '/ask', '/show'].includes(path)) return [hnFront(Number(q.get('p') || 1))];
    if (path === '/item') return [hnItem(q.get('id') || '0')];
    if (path === '/news.css') return [HN_CSS, 'text/css'];
    if (path === '/y18.svg' || path === '/favicon.ico') return [Y18, 'image/svg+xml'];
    if (path === '/newest') return [hnFront()];
  }
  if (['www.reddit.com', 'reddit.com', 'old.reddit.com'].includes(host)) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length >= 3 && parts[2] === 'comments') return [redditComments(path)];
    if (parts.length >= 2 && parts[0] === 'r') return [redditListing(parts[1])];
    if (!parts.length) return [redditListing('popular')];
  }
  if (host === 'i.redd.it') {
    const m = path.match(/^\/thumb(\d)\.png$/);
    if (m && THUMBS[m[1]]) return [THUMBS[m[1]], 'image/png'];
  }
  if (host === 'news.example.com') {
    if (path === '/') return [newsFront()];
    if (path === '/login') return [LOGIN];
    if (path === '/popup') return [newsWithPopup()];
    if (path === '/fixed') return [newsInFixedLayer()];
    if (path.startsWith('/2026/')) return [newsArticle(path)];
  }
  if (host === 'blog.example.org') {
    // Cross-origin sheets: one URL is the start of another, and one sheet is missing.
    if (path === '/site.css') return [SITE_CSS, 'text/css'];
    if (path === '/missing.css') return ['/* Not here */', 'text/css', 404];
    return [blogPost(path)];
  }
}

// Starts the server on a free port; the browser maps every host above to it.
export function startServer() {
  const server = createServer(certificate(), (req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    const [body, type = HTML, status = 200] = route(host, new URL(req.url, `https://${host}`)) || [
      'not found',
      'text/plain',
      404,
    ];
    const bytes = Buffer.from(body);
    res.writeHead(status, {
      'Content-Type': type,
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      // Like the real sites: refuse to be shown inside another page's frame.
      'X-Frame-Options': 'SAMEORIGIN',
      // Like the Guardian: refuse any <base>.
      ...(host === 'news.example.com' && { 'Content-Security-Policy': "base-uri 'none'" }),
    });
    res.end(bytes);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
