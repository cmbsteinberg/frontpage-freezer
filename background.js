importScripts('lib/common.js');

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const DEFAULTS = { patterns: FF.SEED_PATTERNS, exclusions: [], resetHour: 4, loadMoreRounds: 4 };

async function getSettings() {
  const s = await chrome.storage.local.get(['patterns', 'exclusions', 'resetHour', 'loadMoreRounds']);
  return {
    patterns: s.patterns || DEFAULTS.patterns,
    exclusions: s.exclusions || [],
    resetHour: Number.isInteger(s.resetHour) ? s.resetHour : DEFAULTS.resetHour,
    loadMoreRounds: Number.isInteger(s.loadMoreRounds) ? FF.clampLoadMore(s.loadMoreRounds) : DEFAULTS.loadMoreRounds,
  };
}

// How many extra batches to load before freezing. Patterns can say they never scroll
// (Hacker News pages paginate instead); anything else gets the user's setting.
function loadMoreFor(settings, pattern) {
  return pattern && pattern.infinite === false ? 0 : settings.loadMoreRounds;
}

// Serialise everything that touches rules/settings so concurrent messages don't race.
let lock = Promise.resolve();
const serial = (fn) => (lock = lock.then(fn, fn));

// ---------------------------------------------------------------------------
// Editions and the daily reset
// ---------------------------------------------------------------------------
async function scheduleReset() {
  const { resetHour } = await getSettings();
  await chrome.alarms.create('edition-reset', { when: FF.nextReset(resetHour) });
}

async function resetEdition() {
  const { resetHour } = await getSettings();
  await FF.clearSnapshots();
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: rules.map((r) => r.id) });
  await chrome.storage.local.set({ ruleMap: {}, currentEdition: FF.editionFor(resetHour) });
  await scheduleReset();
}

// Covers a computer that was asleep or closed at the reset hour. Call it inside serial(), so
// tabs loading at the same moment don't each start the new edition, and a page saved
// in between isn't wiped by a second clear-out.
async function ensureCurrentEdition() {
  const { resetHour } = await getSettings();
  const { currentEdition } = await chrome.storage.local.get('currentEdition');
  if (currentEdition !== FF.editionFor(resetHour)) await resetEdition();
}

// On update, bring the starter patterns up to date without undoing the user's changes:
// seeds they removed stay removed, their own patterns stay, new seeds get added.
async function migrateSeeds() {
  const s = await chrome.storage.local.get(['patterns', 'knownSeedIds']);
  // 0.1.0 didn't record this; it shipped with these three, so a missing one was removed on purpose.
  const known = new Set(s.knownSeedIds || ['seed-hn', 'seed-reddit', 'seed-old-reddit']);
  const current = new Map(FF.SEED_PATTERNS.map((p) => [p.id, p]));
  const patterns = (s.patterns || []).map((p) =>
    p.seed && current.has(p.id) ? { ...current.get(p.id), enabled: p.enabled } : p,
  );
  for (const seed of FF.SEED_PATTERNS) if (!known.has(seed.id)) patterns.push(seed);
  await chrome.storage.local.set({ patterns, knownSeedIds: FF.SEED_PATTERNS.map((p) => p.id) });
}

// Installs up to 0.1.7 saved the old default, midnight, as if it had been chosen. Move
// those to the current default once; midnight picked after that is left alone.
async function migrateResetHour() {
  const s = await chrome.storage.local.get(['resetHour', 'resetHourMigrated']);
  if (s.resetHourMigrated) return;
  if (s.resetHour === 0) await chrome.storage.local.set({ resetHour: DEFAULTS.resetHour });
  await chrome.storage.local.set({ resetHourMigrated: true });
}

chrome.runtime.onInstalled.addListener(() =>
  serial(async () => {
    const s = await chrome.storage.local.get(['patterns']);
    if (!s.patterns) await chrome.storage.local.set({ ...DEFAULTS, knownSeedIds: FF.SEED_PATTERNS.map((p) => p.id) });
    else await migrateSeeds();
    await migrateResetHour();
    await ensureCurrentEdition();
    await scheduleReset();
  }),
);
chrome.runtime.onStartup.addListener(() =>
  serial(async () => {
    await ensureCurrentEdition();
    await scheduleReset();
  }),
);
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'edition-reset') serial(resetEdition);
});

// ---------------------------------------------------------------------------
// Redirect rules: one per frozen URL, sending it to the viewer
// ---------------------------------------------------------------------------
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function regexForKey(key) {
  const u = new URL(key);
  const path = u.pathname === '/' ? '/?' : `${reEsc(u.pathname)}/?`;
  const query = u.search ? `\\?${reEsc(u.search.slice(1))}` : '';
  return `^${u.protocol}//(www\\.)?${reEsc(u.host)}${path}${query}(#.*)?$`;
}

async function addRule(key) {
  const st = await chrome.storage.local.get(['ruleMap', 'nextRuleId']);
  const ruleMap = st.ruleMap || {};
  const id = ruleMap[key] || st.nextRuleId || 1;
  if (!ruleMap[key]) await chrome.storage.local.set({ nextRuleId: id + 1 });
  ruleMap[key] = id;
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: { type: 'redirect', redirect: { extensionPath: `/viewer.html?key=${encodeURIComponent(key)}` } },
        condition: { regexFilter: regexForKey(key), resourceTypes: ['main_frame'] },
      },
    ],
  });
  await chrome.storage.local.set({ ruleMap });
}

async function dropSnapshot(key) {
  const { ruleMap = {} } = await chrome.storage.local.get('ruleMap');
  if (ruleMap[key]) {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [ruleMap[key]] });
    delete ruleMap[key];
    await chrome.storage.local.set({ ruleMap });
  }
  await FF.deleteSnapshot(key);
}

// ---------------------------------------------------------------------------
// Assembling a snapshot: fetch every image, font and cross-origin stylesheet
// (the background isn't bound by CORS) and inline them as data: URLs.
// ---------------------------------------------------------------------------
const MAX_RESOURCE = 3 * 1024 * 1024;

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function fetchWithTimeout(url, ms = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal, credentials: 'include' });
  } finally {
    clearTimeout(t);
  }
}

// Shrink big raster images to the size they were shown at, as WebP.
async function maybeShrink(blob, maxWidth) {
  if (!/^image\/(jpeg|png|webp)$/.test(blob.type) || blob.size < 40 * 1024) return blob;
  try {
    const bmp = await createImageBitmap(blob);
    const target = Math.min(bmp.width, maxWidth > 0 ? maxWidth : bmp.width, 1600);
    const scale = target / bmp.width;
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bmp.width * scale)),
      Math.max(1, Math.round(bmp.height * scale)),
    );
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const out = await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 });
    return out.size < blob.size ? out : blob;
  } catch (_e) {
    return blob;
  }
}

async function inlineResource(r, stats) {
  try {
    const resp = await fetchWithTimeout(r.url);
    if (!resp.ok) throw new Error(resp.status);
    let blob = await resp.blob();
    if (blob.size > MAX_RESOURCE) throw new Error('too big');
    stats.fetchedBytes += blob.size;
    if (r.kind === 'image') blob = await maybeShrink(blob, r.maxWidth);
    stats.inlinedBytes += blob.size;
    stats.ok++;
    return blob;
  } catch (_e) {
    stats.failed++;
    return null; // fall back to the live URL
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

async function crossOriginSheetCss(sheet, stats) {
  try {
    const resp = await fetchWithTimeout(sheet.href);
    if (!resp.ok) throw new Error(resp.status);
    const CSS_URL = /url\(\s*"([^"]+)"\s*\)/g; // absolutizeCssUrls writes every url() this way
    const css = FF.rewriteVisited(FF.absolutizeCssUrls(await resp.text(), sheet.href));
    const urls = [...new Set([...css.matchAll(CSS_URL)].map((m) => m[1]).filter((u) => !u.startsWith('data:')))];
    const blobs = await pool(urls, 6, (u) =>
      inlineResource({ url: u, kind: /\.(woff2?|ttf|otf)(\?|$)/.test(u) ? 'font' : 'image' }, stats),
    );
    const data = await Promise.all(blobs.map((b) => (b ? blobToDataUrl(b) : null)));
    // Swap whole url("...") values, so a URL that starts another (a.png, a.png?v=2) is left alone.
    const dataFor = new Map(urls.map((u, k) => [u, data[k]]));
    const inlined = css.replace(CSS_URL, (m, u) => (dataFor.get(u) ? `url("${dataFor.get(u)}")` : m));
    return sheet.media && sheet.media !== 'all' ? `@media ${sheet.media}{${inlined}}` : inlined;
  } catch (_e) {
    return '';
  }
}

async function assemble(snap) {
  const stats = { ok: 0, failed: 0, fetchedBytes: 0, inlinedBytes: 0, resources: snap.resources.length };
  // Images and fonts are stored once each as Blobs; the page keeps __FFRES_n__ tokens
  // that the viewer swaps for URLs. An icon used 500 times is stored once.
  const assets = await pool(snap.resources, 6, (r) => inlineResource(r, stats));
  let html = snap.html;
  let sheets = snap.sheets || [];
  for (const sheet of snap.crossOriginSheets || []) {
    const css = await crossOriginSheetCss(sheet, stats);
    const marker = `/*__FFSHEET_${sheet.id}__*/`;
    html = html.split(marker).join(css);
    sheets = sheets.map((t) => t.split(marker).join(css));
  }
  return { html, sheets, assets, assetUrls: snap.resources.map((r) => r.url), stats };
}

// ---------------------------------------------------------------------------
// Per-tab state for the popup (landing-page suggestions)
// ---------------------------------------------------------------------------
async function setTabInfo(tabId, info) {
  await chrome.storage.session.set({ [`tab:${tabId}`]: info });
}
async function getTabInfo(tabId) {
  return (await chrome.storage.session.get(`tab:${tabId}`))[`tab:${tabId}`] || null;
}
chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(`tab:${tabId}`));

async function updateBadge(tabId, url, classification) {
  const settings = await getSettings();
  const m = FF.matchUrl(settings, url);
  const suggest = !m.frozen && !m.excluded && classification?.isLanding;
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#8a6d3b' });
  await chrome.action.setBadgeText({ tabId, text: suggest ? '+' : '' });
  await chrome.action.setTitle({
    tabId,
    title: suggest ? 'This looks like a front page. Freeze it daily?' : 'Frontpage Freezer',
  });
}

// SPA navigations (new Reddit) don't make a page request, so the redirect rule can't
// catch them. Handle them here.
chrome.webNavigation.onHistoryStateUpdated.addListener(
  async (d) => {
    if (d.frameId !== 0) return;
    await serial(ensureCurrentEdition);
    const settings = await getSettings();
    if (!FF.matchUrl(settings, d.url).frozen) return;
    const key = FF.normalizeUrl(d.url);
    if (await FF.getSnapshot(key)) {
      chrome.tabs.update(d.tabId, { url: chrome.runtime.getURL(`/viewer.html?key=${encodeURIComponent(key)}`) });
    } else {
      chrome.tabs
        .sendMessage(d.tabId, {
          type: 'captureNow',
          loadMore: loadMoreFor(settings, FF.matchUrl(settings, d.url).pattern),
        })
        .catch(() => {});
    }
  },
  { url: [{ schemes: ['http', 'https'] }] },
);

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
const handlers = {
  async pageLoaded(msg, sender) {
    await serial(ensureCurrentEdition);
    const tabId = sender.tab?.id;
    const settings = await getSettings();
    const m = FF.matchUrl(settings, msg.url);
    if (tabId !== undefined) {
      await setTabInfo(tabId, { url: msg.url, classification: msg.classification });
      await updateBadge(tabId, msg.url, msg.classification);
    }
    if (!m.frozen) return { capture: false };
    const key = FF.normalizeUrl(msg.url);
    const existing = await FF.getSnapshot(key);
    if (existing) {
      await serial(() => addRule(key));
      // The redirect rule only matches the URL as saved. Another spelling of it (tracking
      // tags, a different query order) reaches the live page, so send it to the copy too.
      return { capture: false, viewer: chrome.runtime.getURL(`/viewer.html?key=${encodeURIComponent(key)}`) };
    }
    return { capture: true, loadMore: loadMoreFor(settings, m.pattern) };
  },

  async storeSnapshot({ snap }, sender) {
    const settings = await getSettings();
    if (!FF.matchUrl(settings, snap.url).frozen) return { stored: false };
    const t0 = Date.now();
    // Keep the icon Chrome showed for the live page (it falls back to /favicon.ico when
    // the page names none), so the frozen tab doesn't show the extension's own icon.
    const iconUrl = sender.tab?.favIconUrl || new URL('/favicon.ico', snap.url).href;
    const [{ html, sheets, assets, assetUrls, stats }, icon] = await Promise.all([
      assemble(snap),
      inlineResource({ url: iconUrl, kind: 'icon' }, { ok: 0, failed: 0, fetchedBytes: 0, inlinedBytes: 0 }),
    ]);
    const key = FF.normalizeUrl(snap.url);
    const rec = {
      key,
      url: snap.url,
      title: snap.title,
      html,
      sheets,
      assets,
      assetUrls,
      icon,
      iconUrl,
      edition: FF.editionFor(settings.resetHour),
      createdAt: Date.now(),
      bytes: html.length + sheets.reduce((n, t) => n + t.length, 0) + assets.reduce((n, b) => n + (b ? b.size : 0), 0),
      stats: {
        ...stats,
        loadedMore: snap.loadedMore || 0,
        captureMs: snap.captureMs,
        assembleMs: Date.now() - t0,
        rawHtmlBytes: snap.html.length,
      },
    };
    await FF.putSnapshot(rec);
    await serial(() => addRule(key));
    return { stored: true, key, bytes: rec.bytes, stats: rec.stats };
  },

  async getState({ url, tabId }) {
    const settings = await getSettings();
    const m = FF.matchUrl(settings, url);
    const key = FF.normalizeUrl(url);
    const snap = await FF.getSnapshot(key);
    const info = tabId !== undefined ? await getTabInfo(tabId) : null;
    return {
      frozen: m.frozen,
      excluded: m.excluded,
      pattern: m.pattern,
      snapshotAt: snap?.createdAt || null,
      classification: info && FF.normalizeUrl(info.url) === key ? info.classification : null,
      resetHour: settings.resetHour,
    };
  },

  optIn: ({ url, tabId }) =>
    serial(async () => {
      const settings = await getSettings();
      const { host, path } = FF.hostPath(url);
      const exclusions = settings.exclusions.filter((e) => !(e.host === host && e.path === path));
      const patterns = settings.patterns.slice();
      if (!FF.matchUrl({ patterns, exclusions: [] }, url).frozen) {
        patterns.push({ id: `user-${Date.now()}`, label: host + path, host, path });
      }
      await chrome.storage.local.set({ patterns, exclusions });
      if (tabId !== undefined) {
        await chrome.action.setBadgeText({ tabId, text: '' });
        const m = FF.matchUrl({ patterns, exclusions }, url);
        chrome.tabs
          .sendMessage(tabId, { type: 'captureNow', loadMore: loadMoreFor(settings, m.pattern) })
          .catch(() => {});
      }
      return { ok: true };
    }),

  optOut: ({ url }) =>
    serial(async () => {
      const settings = await getSettings();
      const { host, path } = FF.hostPath(url);
      const m = FF.matchUrl(settings, url);
      let { patterns, exclusions } = settings;
      if (
        m.pattern &&
        !m.pattern.seed &&
        !m.pattern.pathRegex &&
        FF.normPath(m.pattern.path) === path &&
        m.pattern.host === host
      ) {
        patterns = patterns.filter((p) => p !== m.pattern && p.id !== m.pattern.id);
      } else if (!exclusions.some((e) => e.host === host && e.path === path)) {
        exclusions = exclusions.concat([{ host, path }]);
      }
      await chrome.storage.local.set({ patterns, exclusions });
      await dropSnapshot(FF.normalizeUrl(url));
      return { ok: true };
    }),

  dropCopy: ({ url }) =>
    serial(async () => {
      await dropSnapshot(FF.normalizeUrl(url));
      return { ok: true };
    }),

  ensureEdition: () =>
    serial(async () => {
      await ensureCurrentEdition();
      return { ok: true };
    }),

  async getSettings() {
    return getSettings();
  },

  setSettings: ({ settings }) =>
    serial(async () => {
      await chrome.storage.local.set(settings);
      await scheduleReset();
      return { ok: true };
    }),

  async listSnapshots() {
    return (await FF.allSnapshots()).map(({ html, sheets, assets, ...rest }) => rest);
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = handlers[msg?.type];
  if (!h) return false;
  Promise.resolve(h(msg, sender)).then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true;
});
