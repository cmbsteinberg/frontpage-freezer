(async () => {
  const params = new URLSearchParams(location.search);
  const key = params.get('key');
  const frame = document.getElementById('page');

  const send = (msg) => chrome.runtime.sendMessage(msg);
  // A new day may have started while the browser was asleep: clear old copies first.
  await send({ type: 'ensureEdition' });
  const snap = key ? await FF.getSnapshot(key) : null;
  const liveUrl = snap?.url || key;

  const goLive = async (type) => {
    await send({ type, url: liveUrl });
    location.replace(liveUrl);
  };

  const state = liveUrl ? await send({ type: 'getState', url: liveUrl }) : null;
  const today = FF.editionFor(state?.resetHour || 0);
  if (!snap || snap.edition !== today) {
    // Yesterday's copy (or none): drop it and show the page live, which starts today's edition.
    if (liveUrl) await goLive('lateEdition');
    return;
  }

  // No bar on the page: the address bar and the toolbar badge say it's frozen, and the
  // toolbar popup has "Get the late edition" and "Stop freezing this page".
  const time = new Date(snap.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  document.title = snap.title || snap.url;
  // Mark the toolbar icon so a frozen page is obvious even with the bar scrolled away.
  chrome.tabs.getCurrent().then((tab) => {
    if (!tab) return;
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#3b3426' });
    chrome.action.setBadgeText({ tabId: tab.id, text: '❄' });
    chrome.action.setTitle({ tabId: tab.id, title: `Frozen: today's edition from ${time}` });
  });

  // Read links ----------------------------------------------------------------
  // Chrome only greys out links visited from the same site and frame, so links in a
  // frozen copy would never show as read. Mark them from history instead.
  const deepAnchors = (root) => {
    const out = [...root.querySelectorAll('a[href]')];
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) out.push(...deepAnchors(el.shadowRoot));
    });
    return out;
  };
  const visitedCache = new Map();
  async function markVisited() {
    const doc = frame.contentDocument;
    if (!doc) return;
    const anchors = deepAnchors(doc).filter((a) => /^https?:/.test(a.href));
    const urls = [...new Set(anchors.map((a) => a.href))];
    await Promise.all(
      urls.map(async (u) => {
        if (visitedCache.get(u)) return;
        try {
          const visits = await chrome.history.getVisits({ url: u });
          visitedCache.set(u, visits.length > 0);
        } catch (_e) {
          visitedCache.set(u, false);
        }
      }),
    );
    for (const a of anchors) a.classList.toggle('__ff-visited', !!visitedCache.get(a.href));
  }

  // Scroll position survives going to an article and coming back.
  const scrollKey = `scroll:${key}`;
  window.addEventListener('pagehide', () => {
    try {
      sessionStorage.setItem(scrollKey, String(frame.contentWindow.scrollY));
    } catch (_e) {
      /* ignore */
    }
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) markVisited();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') markVisited();
  });

  frame.addEventListener(
    'load',
    () => {
      const doc = frame.contentDocument;
      // Favicon from the snapshot.
      const icon = doc.querySelector('link[rel~="icon"]');
      if (icon) {
        const l = document.createElement('link');
        l.rel = 'icon';
        l.href = icon.href;
        document.head.appendChild(l);
      }
      // Mark a link as read the moment it's clicked, before the page changes.
      doc.addEventListener(
        'click',
        (e) => {
          const a = e.composedPath().find((n) => n.tagName === 'A' && n.href);
          if (a) {
            a.classList.add('__ff-visited');
            visitedCache.set(a.href, true);
          }
        },
        true,
      );
      markVisited();
      const y = Number(sessionStorage.getItem(scrollKey) || 0);
      if (y) frame.contentWindow.scrollTo(0, y);
    },
    { once: true },
  );

  // Images, fonts and shared component stylesheets are stored once each. Give each a
  // local URL and put those in place of the __FFRES_n__ / __FFCSS_n__ tokens.
  const assetUrls = (snap.assets || []).map((b, i) => (b ? URL.createObjectURL(b) : snap.assetUrls[i]));
  const fillAssets = (text) => text.replace(/__FFRES_(\d+)__/g, (_m, i) => assetUrls[i] || '');
  const sheetUrls = (snap.sheets || []).map((t) =>
    URL.createObjectURL(new Blob([fillAssets(t)], { type: 'text/css' })),
  );
  frame.srcdoc = fillAssets(snap.html).replace(/__FFCSS_(\d+)__/g, (_m, i) => sheetUrls[i] || 'data:text/css,');
})();
