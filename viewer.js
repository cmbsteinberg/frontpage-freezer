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
  // The copy runs no scripts, so its links never change: find them once.
  let linksByUrl = null;
  const links = () => {
    const doc = frame.contentDocument;
    if (!linksByUrl && doc?.body) {
      linksByUrl = new Map();
      for (const a of deepAnchors(doc)) {
        if (!/^https?:/.test(a.href)) continue;
        if (!linksByUrl.has(a.href)) linksByUrl.set(a.href, []);
        linksByUrl.get(a.href).push(a);
      }
    }
    return linksByUrl || new Map();
  };
  const visited = new Set();
  const mark = (url) => {
    for (const a of links().get(url) || []) a.classList.add('__ff-visited');
  };
  // Look up every link not yet known to be read. Visits made while this tab is open
  // arrive through history.onVisited, so this only runs when the copy is shown.
  async function markVisited() {
    await Promise.all(
      [...links().keys()].map(async (u) => {
        if (visited.has(u)) return;
        try {
          if ((await chrome.history.getVisits({ url: u })).length) visited.add(u);
        } catch (_e) {
          /* leave it unread */
        }
      }),
    );
    for (const u of visited) mark(u);
  }
  chrome.history.onVisited.addListener(({ url }) => {
    visited.add(url);
    mark(url);
  });

  // Scroll position survives going to an article and coming back.
  const scrollKey = `scroll:${key}`;
  window.addEventListener('pagehide', () => {
    try {
      sessionStorage.setItem(scrollKey, String(frame.contentWindow.scrollY));
    } catch (_e) {
      /* ignore */
    }
  });
  // Back from an article: the page may have been paused in the back/forward cache and
  // missed visits, so look again.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) markVisited();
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
            visited.add(a.href);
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
