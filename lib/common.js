// Shared helpers. Loaded as a classic script in the service worker (importScripts),
// the content script, and the extension pages. Everything hangs off globalThis.FF.
(() => {
  const FF = {};

  // Seed patterns: front/listing pages only. Item, comment and article pages never match.
  FF.SEED_PATTERNS = [
    {
      id: 'seed-hn',
      label: 'Hacker News front pages',
      host: 'news.ycombinator.com',
      pathRegex: '^/(news|front|newest|ask|asknew|show|shownew|best|active|classic|pool|launches|jobs)?$',
      infinite: false, // paginates with "More" links instead of scrolling
      seed: true,
    },
    {
      id: 'seed-reddit',
      label: 'Reddit home and subreddit listings',
      host: 'reddit.com', // www. is stripped before matching
      pathRegex: '^(/r/[^/]+)?(/(hot|new|top|rising|best|controversial))?/?$',
      seed: true,
    },
    {
      id: 'seed-old-reddit',
      label: 'old.reddit home and subreddit listings',
      host: 'old.reddit.com',
      pathRegex: '^(/r/[^/]+)?(/(hot|new|top|rising|best|controversial))?/?$',
      seed: true,
    },
  ];

  const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|dclid|mc_cid|mc_eid|ref_src|ref|share_id|_ga|igshid|si)$/i;

  FF.stripWww = (host) => host.replace(/^www\./i, '').toLowerCase();

  FF.normPath = (path) => {
    let p = path || '/';
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p || '/';
  };

  // Key used for storage and for matching later visits to the same page.
  // The query keeps the browser's own encoding (re-encoding would turn , into %2C and
  // %20 into +), so the redirect rule built from the key matches the real request.
  FF.normalizeUrl = (raw) => {
    const u = new URL(raw);
    const name = (param) => param.split('=')[0];
    const q = u.search
      .slice(1)
      .split('&')
      .filter((param) => param && !TRACKING_PARAMS.test(name(param)))
      .sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0))
      .join('&');
    return `${u.protocol}//${FF.stripWww(u.host)}${FF.normPath(u.pathname)}${q ? `?${q}` : ''}`;
  };

  FF.hostPath = (raw) => {
    const u = new URL(raw);
    return { host: FF.stripWww(u.host), path: FF.normPath(u.pathname) };
  };

  FF.patternMatches = (pattern, raw) => {
    const { host, path } = FF.hostPath(raw);
    if (FF.stripWww(pattern.host) !== host) return false;
    if (pattern.pathRegex) return new RegExp(pattern.pathRegex, 'i').test(path);
    return FF.normPath(pattern.path) === path;
  };

  // Is this URL one we freeze? Exclusions (from "Stop freezing") win over patterns.
  FF.matchUrl = (settings, raw) => {
    let u;
    try {
      u = new URL(raw);
    } catch (_e) {
      return { frozen: false };
    }
    if (!/^https?:$/.test(u.protocol)) return { frozen: false };
    const { host, path } = FF.hostPath(raw);
    const excluded = (settings.exclusions || []).some((e) => e.host === host && e.path === path);
    const pattern = (settings.patterns || []).find((p) => p.enabled !== false && FF.patternMatches(p, raw));
    return { frozen: !!pattern && !excluded, pattern: pattern || null, excluded };
  };

  // Most extra batches to load before freezing an infinite-scroll page.
  FF.MAX_LOAD_MORE = 12;
  FF.clampLoadMore = (n) => Math.min(FF.MAX_LOAD_MORE, Math.max(0, Math.round(n)));

  // The edition a timestamp belongs to: the local date, or the day before until resetHour.
  // Goes by the clock, not elapsed hours, so it agrees with nextReset when clocks change.
  FF.editionFor = (resetHour = 0, now = new Date()) => {
    const d = new Date(now);
    if (d.getHours() < resetHour) d.setDate(d.getDate() - 1);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  FF.nextReset = (resetHour = 0, now = new Date()) => {
    const t = new Date(now);
    t.setHours(resetHour, 0, 0, 0);
    if (t <= now) t.setDate(t.getDate() + 1);
    return t.getTime();
  };

  // CSS helpers -----------------------------------------------------------
  FF.absolutizeCssUrls = (css, base) =>
    css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, _q, u) => {
      if (/^(data:|#|__FFRES_)/.test(u)) return m;
      try {
        return `url("${new URL(u, base).href}")`;
      } catch (_e) {
        return m;
      }
    });

  // Chrome partitions :visited history, so a snapshot shown from the extension can't rely
  // on it. The viewer adds a class to links found in chrome.history instead, and the
  // site's own :visited / :link rules are rewritten to use that class.
  FF.rewriteVisited = (css) =>
    css.replace(/:visited\b/g, '.__ff-visited').replace(/(^|[^\w-]):link\b/g, '$1:not(.__ff-visited)');

  FF.DB_NAME = 'frontpage-freezer';
  FF.STORE = 'snapshots';

  FF.openDb = () =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(FF.DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(FF.STORE, { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  FF.dbOp = async (mode, fn) => {
    const db = await FF.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(FF.STORE, mode);
      const store = tx.objectStore(FF.STORE);
      let result;
      const req = fn(store);
      if (req)
        req.onsuccess = () => {
          result = req.result;
        };
      tx.oncomplete = () => {
        db.close();
        resolve(result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  };

  FF.getSnapshot = (key) => FF.dbOp('readonly', (s) => s.get(key));
  FF.putSnapshot = (rec) => FF.dbOp('readwrite', (s) => s.put(rec));
  FF.deleteSnapshot = (key) => FF.dbOp('readwrite', (s) => s.delete(key));
  FF.clearSnapshots = () => FF.dbOp('readwrite', (s) => s.clear());
  FF.allSnapshots = () => FF.dbOp('readonly', (s) => s.getAll());

  globalThis.FF = FF;
})();
