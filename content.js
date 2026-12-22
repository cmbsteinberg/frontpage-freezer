// Runs on every http(s) page at document_idle.
// 1. Scores the page as a front/listing page or not, and tells the background.
// 2. If the page is opted in and today's copy doesn't exist yet, captures it.
(() => {
  if (window.top !== window) return;
  if (window.__ffLoaded) return;
  window.__ffLoaded = true;

  // ---------------------------------------------------------------------
  // Landing-page heuristic
  // ---------------------------------------------------------------------
  const SECTION_WORDS =
    /^(news|world|tech|technology|politics|business|science|sport|sports|culture|opinion|latest|top|home|front|frontpage|best|hot|new|rising|ask|show|r|uk|us|international|europe|asia|economy|health|environment)$/i;
  const CONTENT_URL =
    /(\/\d{4}\/\d{1,2}\/|\/\d{4}-\d{2}-\d{2}|\/comments\/|item\?id=|\/article|\/story|\/posts?\/|\/p\/|\/s\/[a-z0-9]{6}|[a-z0-9]+(-[a-z0-9]+){3,})/i;

  function classify() {
    const reasons = [];
    let score = 0;
    const { pathname } = location;
    const segs = pathname.split('/').filter(Boolean);

    // Hard vetoes: things you type into are never newspapers.
    if (document.querySelector('input[type="password"], input[autocomplete="cc-number"]')) {
      return { score: -99, isLanding: false, reasons: ['has a password or card field'] };
    }
    if (document.querySelector('[contenteditable="true"], [contenteditable=""]')) {
      return { score: -99, isLanding: false, reasons: ['has an editor'] };
    }

    if (segs.length <= 2) {
      score += 1;
      reasons.push('shallow path');
    }
    if (segs.length === 0 || segs.some((s) => SECTION_WORDS.test(s))) {
      score += 1;
      reasons.push('home or section path');
    }

    // Article markers on the page itself count against it.
    const ogType = document.querySelector('meta[property="og:type"]')?.content || '';
    let ldTypes = [];
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const j = JSON.parse(s.textContent);
        const arr = Array.isArray(j) ? j : j['@graph'] || [j];
        for (const x of arr) ldTypes = ldTypes.concat(x['@type'] || []);
      } catch (_e) {
        /* ignore */
      }
    }
    const isArticleLd = ldTypes.some((t) => /(Article|BlogPosting|NewsArticle|Report)$/.test(t));
    const hasPublished = !!document.querySelector('meta[property="article:published_time"]');
    if (ogType === 'article' || isArticleLd || hasPublished) {
      score -= 4;
      reasons.push('marked up as an article');
    }
    if (ldTypes.some((t) => /CollectionPage|ItemList|WebSite/.test(t))) {
      score += 1;
      reasons.push('marked up as a collection');
    }

    // Repeated headline links: group links by where they sit in the DOM. Lists of
    // stories show up as one big group of similar links with headline-length text.
    const anchors = [...document.querySelectorAll('a[href]')].filter((a) => {
      const t = (a.textContent || '').trim();
      return t.length >= 15 && t.length <= 220 && !a.closest('nav, footer, header[role="banner"]');
    });
    const signature = (el) => {
      const parts = [];
      let n = el;
      for (let i = 0; i < 3 && n && n !== document.body; i++, n = n.parentElement) {
        parts.push(`${n.tagName}.${[...n.classList].sort().join('.')}`);
      }
      return parts.join('<');
    };
    const groups = new Map();
    for (const a of anchors) {
      const sig = signature(a);
      if (!groups.has(sig)) groups.set(sig, new Set());
      groups.get(sig).add(a.href);
    }
    const biggest = Math.max(0, ...[...groups.values()].map((g) => g.size));
    if (biggest >= 20) {
      score += 4;
      reasons.push(`${biggest} similar headline links`);
    } else if (biggest >= 10) {
      score += 3;
      reasons.push(`${biggest} similar headline links`);
    }

    const sameSiteContent = new Set(
      anchors.filter((a) => a.host === location.host && CONTENT_URL.test(a.pathname + a.search)).map((a) => a.href),
    ).size;
    if (sameSiteContent >= 15) {
      score += 2;
      reasons.push(`${sameSiteContent} links to this site's articles`);
    }

    // Link text share of all text: listings are mostly links, articles mostly prose.
    const bodyText = (document.body?.innerText || '').length || 1;
    const linkText = [...document.querySelectorAll('a')].reduce((n, a) => n + (a.innerText || '').length, 0);
    const linkRatio = linkText / bodyText;
    if (linkRatio > 0.4) {
      score += 1;
      reasons.push(`${Math.round(linkRatio * 100)}% of text is links`);
    }
    if (linkRatio < 0.15 && bodyText > 6000) {
      score -= 2;
      reasons.push('long prose');
    }

    if (document.querySelector('link[rel="alternate"][type*="rss"], link[rel="alternate"][type*="atom"]')) {
      score += 1;
      reasons.push('has a feed');
    }

    return { score, isLanding: score >= 5, reasons };
  }

  // ---------------------------------------------------------------------
  // Snapshot
  // ---------------------------------------------------------------------
  function waitForQuiet({ quietMs = 800, maxMs = 6000 } = {}) {
    return new Promise((resolve) => {
      let timer;
      const start = Date.now();
      const done = () => {
        obs.disconnect();
        resolve();
      };
      const bump = () => {
        clearTimeout(timer);
        if (Date.now() - start > maxMs) return done();
        timer = setTimeout(done, quietMs);
      };
      const obs = new PerformanceObserver(bump);
      try {
        obs.observe({ type: 'resource', buffered: false });
      } catch (_e) {
        /* ignore */
      }
      bump();
      setTimeout(done, maxMs);
    });
  }

  const attr = (name, value) => ` ${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
  const attrString = (el) => [...el.attributes].map((a) => attr(a.name, a.value)).join('');

  // All open shadow roots in the live page, depth first.
  function collectShadowRoots(root, out = []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      if (n.shadowRoot && n.shadowRoot.mode === 'open') {
        out.push(n.shadowRoot);
        collectShadowRoots(n.shadowRoot, out);
      }
      n = walker.nextNode();
    }
    return out;
  }

  // Every element in a (parsed) document, including inside shadow roots.
  function deepElements(root) {
    const out = [];
    const walk = (r) => {
      const w = (r.ownerDocument || r).createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
      let n = w.currentNode;
      while (n) {
        if (n.nodeType === 1) out.push(n);
        if (n.shadowRoot) walk(n.shadowRoot);
        n = w.nextNode();
      }
    };
    walk(root);
    return out;
  }

  // CSS text for a stylesheet, following @import. Cross-origin sheets can't be read
  // here, so they become a placeholder the background fills in.
  function sheetText(sheet, crossOrigin) {
    if (sheet.disabled) return '';
    const base = sheet.href || document.baseURI;
    let rules;
    try {
      rules = sheet.cssRules;
    } catch (_e) {
      if (!sheet.href) return '';
      const id = crossOrigin.length;
      crossOrigin.push({ id, href: sheet.href, media: sheet.media?.mediaText || '' });
      return `\n/*__FFSHEET_${id}__*/\n`;
    }
    let out = '';
    for (const r of rules) {
      if (r instanceof CSSImportRule) {
        if (r.styleSheet) {
          const inner = sheetText(r.styleSheet, crossOrigin);
          out += r.media?.mediaText ? `@media ${r.media.mediaText}{${inner}}` : inner;
        }
      } else {
        out += `${FF.absolutizeCssUrls(r.cssText, base)}\n`;
      }
    }
    const media = sheet.media?.mediaText;
    return media && media !== 'all' ? `@media ${media}{${out}}` : out;
  }

  // Ads -------------------------------------------------------------------
  // Slots used by the big ad networks and the starter sites. An ad blocker covers far more;
  // whatever it hid is found by markUnwanted below.
  const AD_SLOTS = [
    'ins.adsbygoogle',
    '[id^="div-gpt-ad"]',
    '[id^="google_ads_"]',
    '[id^="dfp-ad"]',
    '.ad-slot',
    '[data-ad-slot]',
    'amp-ad',
    '[id^="taboola-"]',
    '.OUTBRAIN',
    'shreddit-ad-post',
    '.promotedlink',
  ].join();
  const MEDIA = 'img, svg, video, canvas, input, button, select, textarea';

  // Elements an ad blocker has hidden. It hides them with the extension's own CSS, which
  // isn't among the page's stylesheets and doesn't apply to the copy, so they would come
  // back there. That CSS is the only kind that beats an inline !important, so whatever
  // stays hidden under one was hidden by the blocker, not by the site (a closed menu, say).
  function hiddenByBlocker(roots) {
    const hidden = roots
      .flatMap((r) => [...r.querySelectorAll('*')])
      // Chrome's own stylesheet hides these three with !important.
      .filter((el) => el.style && !el.matches('noscript, input, audio') && getComputedStyle(el).display === 'none');
    const before = hidden.map((el) => [
      el.hasAttribute('style'),
      el.style.getPropertyValue('display'),
      el.style.getPropertyPriority('display'),
    ]);
    for (const el of hidden) el.style.setProperty('display', 'block', 'important');
    const blocked = hidden.filter((el) => getComputedStyle(el).display === 'none');
    hidden.forEach((el, i) => {
      const [hadStyle, value, priority] = before[i];
      if (value) el.style.setProperty('display', value, priority);
      else el.style.removeProperty('display');
      // Chrome writes the attribute out only when it's read, and can't remove it before that.
      if (!hadStyle && el.hasAttribute('style')) el.removeAttribute('style');
    });
    return blocked;
  }

  // Pop-ups open over the page (cookie notices, subscription offers). Their buttons do
  // nothing in the copy, so they could never be closed there. A pop-up is a fixed layer in
  // front of the page at the middle of the window; its backdrop counts as one too.
  function openPopups() {
    const popups = new Set();
    const x = innerWidth / 2;
    const y = innerHeight / 2;
    // Front to back, looking inside components as well.
    const stackAt = (root) =>
      root
        .elementsFromPoint(x, y)
        .filter((el) => el.getRootNode() === root)
        .flatMap((el) => (el.shadowRoot ? [...stackAt(el.shadowRoot), el] : [el]));
    // Some sites put the whole page in a fixed layer. A pop-up holds only a little of the text.
    const maxText = document.body.innerText.length / 2;
    for (const hit of stackAt(document)) {
      if (hit.hasAttribute('data-ff-ui')) continue; // our own "Printing" cover
      if (hit.shadowRoot && [...popups].some((p) => p.getRootNode() === hit.shadowRoot)) continue;
      let popup = null;
      for (let el = hit; el && el !== document.body; el = el.parentElement || el.getRootNode().host) {
        if (getComputedStyle(el).position === 'fixed' && (el.innerText || '').length < maxText) popup = el;
      }
      if (!popup) break; // reached the page itself
      popups.add(popup);
    }
    return popups;
  }

  // Has a pop-up stopped the page from scrolling? Sites do it by hiding the overflow or fixing the body.
  function scrollLocked() {
    const html = getComputedStyle(document.documentElement);
    const body = getComputedStyle(document.body);
    const cut = (s) => /^(hidden|clip)$/.test(s.overflowY);
    // The body's overflow only governs the window when <html> leaves its own as visible.
    return cut(html) || (html.overflowY === 'visible' && cut(body)) || body.position === 'fixed';
  }

  // Marks ads and pop-ups on the live page with data-ff-drop, along with any wrapper left holding nothing
  // else (sites reserve the ad's height on it, which would leave a gap).
  function markUnwanted(roots) {
    const unwanted = new Set([
      ...roots.flatMap((r) => [...r.querySelectorAll(AD_SLOTS)]),
      ...hiddenByBlocker(roots),
      ...openPopups(),
    ]);
    const blank = (node) => {
      if (node.nodeType !== Node.ELEMENT_NODE) return node.nodeType !== Node.TEXT_NODE || !node.data.trim();
      if (unwanted.has(node) || getComputedStyle(node).display === 'none') return true;
      return !node.shadowRoot && !node.matches(MEDIA) && !node.querySelector(MEDIA) && !node.innerText?.trim();
    };
    for (const el of unwanted) {
      const box = el.parentElement;
      // Adding to the set while looping over it means the wrapper's own wrapper is checked next.
      if (box && !box.matches('html, body, main, td, th') && box.offsetHeight && [...box.childNodes].every(blank))
        unwanted.add(box);
    }
    for (const el of unwanted) el.setAttribute('data-ff-drop', '');
    return unwanted;
  }

  async function capture() {
    const crossOrigin = [];
    const liveRoots = collectShadowRoots(document);

    const locked = scrollLocked();
    const unwanted = markUnwanted([document.body, ...liveRoots]);

    // Mark live elements so the parsed copy can be matched back to them.
    const liveImgs = [];
    const markImgs = (root) => liveImgs.push(...root.querySelectorAll('img'));
    markImgs(document);
    liveRoots.forEach(markImgs);
    liveImgs.forEach((img, i) => {
      img.setAttribute('data-ff-img', String(i));
    });
    liveRoots.forEach((r, i) => {
      r.host.setAttribute('data-ff-sh', String(i));
    });

    let html;
    try {
      html =
        `<!DOCTYPE html><html${attrString(document.documentElement)}>` +
        document.documentElement.getHTML({ serializableShadowRoots: true, shadowRoots: liveRoots }) +
        '</html>';
    } catch (_e) {
      html = `<!DOCTYPE html>${document.documentElement.outerHTML}`;
    }
    // The copy is parsed with scripting off, where <noscript> content becomes real elements.
    // A tracking pixel in one inside <head> (the Guardian) would end the head early and land
    // at the top of the page, so take them out of the text before parsing.
    const noscripts = [document, ...liveRoots].flatMap((r) => [...r.querySelectorAll('noscript')]);
    for (const text of new Set(noscripts.map((n) => n.outerHTML))) html = html.replaceAll(text, '');

    // Styles: document sheets in cascade order, then adopted sheets.
    let docCss = [...document.styleSheets].map((s) => sheetText(s, crossOrigin)).join('\n');
    docCss += (document.adoptedStyleSheets || []).map((s) => sheetText(s, crossOrigin)).join('\n');
    // Web components usually share the same stylesheets (new Reddit has thousands of
    // components adopting the same few big sheets). Store each distinct sheet once and
    // have every shadow root point at it, instead of copying it into each one.
    const sheets = [];
    const idBySheet = new Map();
    const idByText = new Map();
    const sheetId = (sheet) => {
      if (idBySheet.has(sheet)) return idBySheet.get(sheet);
      const text = sheetText(sheet, crossOrigin);
      let id = idByText.get(text);
      if (id === undefined) {
        id = sheets.length;
        sheets.push(text);
        idByText.set(text, id);
      }
      idBySheet.set(sheet, id);
      return id;
    };
    const rootSheets = liveRoots.map((r) =>
      [...r.styleSheets, ...(r.adoptedStyleSheets || [])].map(sheetId).filter((id) => sheets[id].trim()),
    );

    const imgInfo = liveImgs.map((img) => ({
      src: img.currentSrc || img.src || img.dataset.src || '',
      width: Math.ceil((img.getBoundingClientRect().width || img.width || 0) * (window.devicePixelRatio || 1)),
    }));

    // Clean up the live page.
    for (const el of unwanted) el.removeAttribute('data-ff-drop');
    for (const img of liveImgs) img.removeAttribute('data-ff-img');
    for (const r of liveRoots) r.host.removeAttribute('data-ff-sh');

    // Work on a parsed copy (parseHTMLUnsafe attaches declarative shadow roots).
    const doc = Document.parseHTMLUnsafe
      ? Document.parseHTMLUnsafe(html)
      : new DOMParser().parseFromString(html, 'text/html');
    const resources = [];
    const resIndex = new Map();
    const res = (url, hint = {}) => {
      if (!url || /^(data:|blob:|about:|javascript:)/i.test(url)) return url;
      let abs;
      try {
        abs = new URL(url, document.baseURI).href;
      } catch (_e) {
        return url;
      }
      if (!resIndex.has(abs)) {
        resIndex.set(abs, resources.length);
        resources.push({ url: abs, maxWidth: 0, kind: hint.kind || 'other' });
      }
      const r = resources[resIndex.get(abs)];
      if (hint.width) r.maxWidth = Math.max(r.maxWidth, hint.width);
      if (hint.kind === 'image') r.kind = 'image';
      return `__FFRES_${resIndex.get(abs)}__`;
    };
    const cssWithTokens = (css) =>
      css.replace(/url\(\s*"([^"]+)"\s*\)/g, (m, u) => (/^(data:|#|__FFRES_)/.test(u) ? m : `url("${res(u)}")`));

    const all = deepElements(doc);
    for (const el of all) {
      const tag = el.tagName;
      if (!el.isConnected) continue; // inside something already removed
      if (el.hasAttribute('data-ff-ui') || el.hasAttribute('data-ff-drop')) {
        el.remove();
        continue;
      }
      if (/^(SCRIPT|IFRAME|OBJECT|EMBED|PORTAL|FRAME|FRAMESET|TEMPLATE)$/.test(tag)) {
        el.remove();
        continue;
      }
      if (tag === 'LINK') {
        const rel = (el.getAttribute('rel') || '').toLowerCase();
        if (/icon/.test(rel) && el.getAttribute('href')) {
          el.setAttribute('href', res(el.getAttribute('href'), { kind: 'image' }));
          continue;
        }
        el.remove();
        continue; // stylesheets are re-added inline below; preload etc. dropped
      }
      if (tag === 'STYLE') {
        el.remove();
        continue;
      }
      if (tag === 'META' && /refresh/i.test(el.getAttribute('http-equiv') || '')) {
        el.remove();
        continue;
      }
      if (tag === 'BASE') {
        el.remove();
        continue;
      }
      for (const a of [...el.attributes]) {
        if (/^on/i.test(a.name)) el.removeAttribute(a.name);
        else if ((a.name === 'href' || a.name === 'src' || a.name === 'action') && /^\s*javascript:/i.test(a.value))
          el.setAttribute(a.name, '#');
      }
      if (el.hasAttribute('style'))
        el.setAttribute('style', cssWithTokens(FF.absolutizeCssUrls(el.getAttribute('style'), document.baseURI)));
      if ((tag === 'A' || tag === 'AREA') && el.hasAttribute('href')) {
        try {
          el.setAttribute('href', new URL(el.getAttribute('href'), document.baseURI).href);
        } catch (_e) {
          /* keep */
        }
        // The copy is shown in a frame, and live sites refuse to load inside one. A link
        // that targets its own frame (target="_self", as on new Reddit) would open a broken
        // page there, so send it to the tab like the <base target="_top"> below does.
        if (el.hasAttribute('target') && !/^_(blank|top)$/i.test(el.getAttribute('target')))
          el.setAttribute('target', '_top');
      }
      if (tag === 'FORM' && el.hasAttribute('action')) {
        try {
          el.setAttribute('action', new URL(el.getAttribute('action'), document.baseURI).href);
        } catch (_e) {
          /* keep */
        }
      }
      if (tag === 'IMG') {
        const info = imgInfo[el.getAttribute('data-ff-img')];
        let src = info?.src || el.getAttribute('src');
        // Script-based lazy loading keeps the real URL in data-src until the image scrolls
        // into view. Scripts won't run in the copy, so use it directly (as SingleFile does).
        const lazy =
          el.getAttribute('data-src') ||
          el.getAttribute('data-lazy-src') ||
          el.getAttribute('data-original') ||
          (el.getAttribute('data-srcset') || '').split(',').pop().trim().split(/\s+/)[0];
        if (lazy && (!src || /^data:/.test(src) || /(blank|placeholder|spacer|pixel|1x1)\.(gif|png|svg)/i.test(src)))
          src = lazy;
        el.removeAttribute('srcset');
        el.removeAttribute('sizes');
        el.removeAttribute('loading');
        el.removeAttribute('data-ff-img');
        if (src) el.setAttribute('src', res(src, { kind: 'image', width: info?.width || 0 }));
      }
      if (tag === 'SOURCE' && el.parentElement?.tagName === 'PICTURE') {
        el.remove();
        continue;
      }
      if (tag === 'VIDEO' || tag === 'AUDIO') {
        el.removeAttribute('src');
        el.removeAttribute('autoplay');
        for (const s of el.querySelectorAll('source, track')) s.remove();
        if (el.getAttribute('poster')) el.setAttribute('poster', res(el.getAttribute('poster'), { kind: 'image' }));
      }
      if ((tag === 'image' || tag === 'IMAGE') && el.namespaceURI === 'http://www.w3.org/2000/svg') {
        const h = el.getAttribute('href') || el.getAttribute('xlink:href');
        if (h) el.setAttribute('href', res(h, { kind: 'image' }));
      }
    }

    if (locked) {
      for (const el of [doc.documentElement, doc.body]) el.style.setProperty('overflow-y', 'visible', 'important');
      doc.body.style.setProperty('position', 'static', 'important');
    }

    // Shadow roots: link to their shared sheets. The viewer turns __FFCSS_n__ into a URL.
    for (const el of all) {
      const idx = el.getAttribute?.('data-ff-sh');
      if (idx === null || idx === undefined) continue;
      el.removeAttribute('data-ff-sh');
      const ids = rootSheets[Number(idx)] || [];
      if (el.shadowRoot && ids.length) {
        el.shadowRoot.prepend(
          ...ids.map((id) => {
            const link = doc.createElement('link');
            link.setAttribute('rel', 'stylesheet');
            link.setAttribute('href', `__FFCSS_${id}__`);
            return link;
          }),
        );
      }
    }
    const sheetTexts = sheets.map((t) => cssWithTokens(FF.rewriteVisited(t)));

    const head = doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.body);
    const meta = doc.createElement('meta');
    meta.setAttribute('charset', 'utf-8');
    head.prepend(meta);
    // The parsed copy is under the live page's CSP, and "base-uri 'none'" (the Guardian)
    // reports an error for a <base href>. Mark the place; the href goes in as text below.
    const base = doc.createElement('base');
    base.setAttribute('target', '_top');
    base.setAttribute('data-ff-base', '');
    meta.after(base);
    const style = doc.createElement('style');
    style.setAttribute('data-ff', 'page');
    style.textContent = cssWithTokens(FF.rewriteVisited(docCss));
    head.appendChild(style);

    const shadowRoots = [];
    for (const el of deepElements(doc)) if (el.shadowRoot) shadowRoots.push(el.shadowRoot);
    const inner = doc.documentElement
      .getHTML({ serializableShadowRoots: true, shadowRoots })
      .replace(' data-ff-base=""', () => attr('href', document.baseURI));
    // Keep the original doctype (or lack of one): quirks-mode sites like HN lay out differently.
    const dt = document.doctype;
    const doctype = dt
      ? `<!DOCTYPE ${dt.name}${dt.publicId ? ` PUBLIC "${dt.publicId}"` : ''}${dt.systemId ? ` "${dt.systemId}"` : ''}>\n`
      : '';
    const out = `${doctype}<html${attrString(doc.documentElement)}>${inner}</html>`;

    return {
      url: location.href,
      title: document.title,
      html: out,
      sheets: sheetTexts,
      resources,
      crossOriginSheets: crossOrigin,
      viewport: { width: innerWidth, height: innerHeight },
    };
  }

  // ---------------------------------------------------------------------
  // Loading more of an infinite-scroll page before the copy is taken
  // ---------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitUntil(test, maxMs) {
    const t = Date.now();
    while (Date.now() - t < maxMs) {
      if (test()) return true;
      await sleep(100);
    }
    return test();
  }

  // A cover over the page while it scrolls itself, so the reader doesn't see it jump.
  function showPrinting() {
    const host = document.createElement('div');
    host.setAttribute('data-ff-ui', '');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .c{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#f3eee2;color:#3b3426;font:16px/1.4 Georgia,"Times New Roman",serif}
      .b{text-align:center} .s{font-size:13px;color:#6b6352;margin-top:6px}
      button{margin-top:14px;font:inherit;font-size:13px;padding:4px 12px;border:1px solid #b9ad8f;border-radius:3px;background:#fffdf7;color:inherit;cursor:pointer}
      @media (prefers-color-scheme: dark){.c{background:#2b281f;color:#e8e0cc}.s{color:#b0a68e}button{background:#3a3629;border-color:#5e5640}}
    </style><div class="c"><div class="b"><div>Printing today's edition…</div><div class="s" id="s">Loading more posts</div>
    <button id="skip" type="button">Skip</button></div></div>`;
    const ui = {
      skipped: false,
      setText: (t) => {
        root.getElementById('s').textContent = t;
      },
      remove: () => host.remove(),
    };
    root.getElementById('skip').addEventListener('click', () => {
      ui.skipped = true;
    });
    document.documentElement.appendChild(host);
    return ui;
  }

  // Two frames (capped, in case frames are paused) so the page's scroll watchers see each move.
  const settle = () =>
    Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), sleep(150)]);

  async function loadMore(rounds, ui) {
    const se = document.scrollingElement || document.documentElement;
    const startY = window.scrollY;
    let loads = 0;
    for (let i = 0; i < rounds && !ui.skipped; i++) {
      const h = se.scrollHeight;
      // Infinite scroll fires when the end of the list *comes into* view, so move up a
      // little first, let the page notice, then go to the bottom.
      window.scrollTo(0, Math.max(0, h - 2 * innerHeight));
      await settle();
      window.scrollTo(0, h);
      // Stop at the first scroll that brings nothing new (end of feed, or not infinite).
      if (!(await waitUntil(() => se.scrollHeight > h + 50 || ui.skipped, 2500))) break;
      if (ui.skipped) break;
      loads++;
      ui.setText(`Loaded ${loads} more ${loads === 1 ? 'batch' : 'batches'}`);
      await sleep(400); // let the new posts render before the next scroll
    }
    window.scrollTo(0, startY);
    return loads;
  }

  let capturing = false;
  async function captureAndSend(reason, rounds = 0) {
    if (capturing) return;
    capturing = true;
    // Pages don't load more while their tab is in the background; wait until it's viewed.
    if (rounds > 0 && document.visibilityState !== 'visible') {
      await new Promise((r) =>
        document.addEventListener('visibilitychange', function f() {
          if (document.visibilityState === 'visible') {
            document.removeEventListener('visibilitychange', f);
            r();
          }
        }),
      );
    }
    const ui = rounds > 0 ? showPrinting() : null;
    try {
      await waitForQuiet(ui ? { quietMs: 600, maxMs: 4000 } : undefined);
      let loaded = 0;
      if (ui) {
        loaded = await loadMore(rounds, ui);
        if (loaded) await waitForQuiet({ quietMs: 500, maxMs: 3000 }); // let the new images arrive
      }
      const t0 = performance.now();
      const snap = await capture();
      ui?.remove();
      snap.captureMs = Math.round(performance.now() - t0);
      snap.loadedMore = loaded;
      snap.reason = reason;
      // Chrome caps messages at 64 MB. Skip a page that is still too big rather than fail noisily.
      const size = snap.html.length + snap.sheets.reduce((n, s) => n + s.length, 0);
      if (size > 50 * 1024 * 1024) {
        console.warn(
          `[frontpage-freezer] page too large to freeze (${Math.round(size / 1048576)} MB); leaving it live`,
        );
        return;
      }
      await chrome.runtime.sendMessage({ type: 'storeSnapshot', snap });
    } catch (e) {
      console.warn('[frontpage-freezer] capture failed', e);
    } finally {
      ui?.remove();
      capturing = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'captureNow') {
      captureAndSend('opt-in', msg.loadMore || 0);
      sendResponse({ ok: true });
    }
    if (msg?.type === 'classifyNow') sendResponse(classify());
    return false;
  });

  (async () => {
    const cls = classify();
    let r;
    try {
      r = await chrome.runtime.sendMessage({ type: 'pageLoaded', url: location.href, classification: cls });
    } catch (e) {
      // No answer: the tab moved on, or the extension was reloaded or updated under this
      // page. Leave it live; the next load asks again. (debug, so Chrome doesn't list it as an error.)
      console.debug('[frontpage-freezer] no answer from the background', e);
      return;
    }
    if (r?.viewer)
      location.replace(r.viewer); // replace, so Back doesn't return to the live page
    else if (r?.capture) captureAndSend('first-visit', r.loadMore || 0);
  })();
})();
