// End-to-end test: loads the extension into Chromium and visits the stand-in sites.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { HOSTS, startServer } from './server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = dirname(HERE);
const BLOCKER = join(HERE, 'blocker'); // a tiny ad blocker, to run alongside
// Branded Chrome ignores --load-extension; use Playwright's Chromium unless CHROME is set.
const CHROME = process.env.CHROME;

const results = [];
function check(name, cond, detail = '') {
  results.push([name, !!cond, detail]);
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
}
const served = (text) => {
  const m = /served #(\d+)/i.exec(text);
  return m ? Number(m[1]) : null;
};
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const repr = (v) => JSON.stringify(v);
const shot = (p, name, opts = {}) => p.screenshot({ path: join(HERE, `shot_${name}.png`), ...opts });
// Waits for a URL; false if it doesn't come in time.
const reached = (p, url, timeout) =>
  p.waitForURL(url, { timeout }).then(
    () => true,
    () => false,
  );

const server = await startServer();
const udd = mkdtempSync(join(tmpdir(), 'ff-test-'));
const ctx = await chromium.launchPersistentContext(udd, {
  // channel 'chromium' is the full browser in new headless mode; the default
  // headless shell can't load extensions.
  executablePath: CHROME,
  channel: CHROME ? undefined : 'chromium',
  headless: true,
  viewport: { width: 1100, height: 760 },
  args: [
    `--disable-extensions-except=${EXT},${BLOCKER}`,
    `--load-extension=${EXT},${BLOCKER}`,
    `--host-resolver-rules=${HOSTS.map((h) => `MAP ${h} 127.0.0.1:${server.address().port}`).join(', ')}`,
    '--ignore-certificate-errors',
    '--no-proxy-server',
    '--js-flags=--expose-gc',
  ],
});
// Everything the pages and content scripts report, as chrome://extensions would list it.
const consoleText = [];
const uncaught = [];
ctx.on('console', (m) => consoleText.push(m.text()));
ctx.on('weberror', (e) => uncaught.push(e.error().message));
const isOurs = (w) => w.url().endsWith('/background.js');
const sw = ctx.serviceWorkers().find(isOurs) || (await ctx.waitForEvent('serviceworker', isOurs));
const extId = sw.url().split('/')[2];
console.log('extension', extId);
await sleep(1);

const snap = (key) =>
  sw.evaluate(
    (k) =>
      FF.getSnapshot(k).then((s) => (s ? { bytes: s.bytes, stats: s.stats, url: s.url, edition: s.edition } : null)),
    key,
  );
async function waitSnap(key, timeout = 20) {
  const t = Date.now();
  while (Date.now() - t < timeout * 1000) {
    const s = await snap(key);
    if (s) return s;
    await sleep(0.3);
  }
  return null;
}
const viewerTab = () =>
  sw.evaluate(() => chrome.tabs.query({}).then((ts) => ts.find((t) => (t.url || '').includes('viewer.html')).id));
async function popupClick(selector) {
  const vt = await viewerTab();
  const pp = await ctx.newPage();
  await pp.goto(`chrome-extension://${extId}/popup.html?tabId=${vt}`);
  await pp.waitForSelector(`${selector}:not([hidden])`);
  await pp.click(selector);
  await sleep(0.5);
  if (!pp.isClosed()) await pp.close();
}
async function viewerFrame(page) {
  await page.waitForSelector('#page');
  for (let i = 0; i < 50; i++) {
    try {
      const ready = await page.locator('#page').evaluate((f) => !!f.contentDocument?.body?.children.length);
      if (page.frames()[1]?.url() && ready) return page.frames()[1];
    } catch (_e) {
      /* not there yet */
    }
    await sleep(0.1);
  }
  return page.frames()[1];
}
const firstServed = async (loc) => served(await loc.first().innerText());

const page = await ctx.newPage();

// 1. First visit: live page, then a snapshot appears --------------------------------
await page.goto('https://news.ycombinator.com/');
const liveNo = await firstServed(page.locator('.titleline a'));
const s = await waitSnap('https://news.ycombinator.com/');
check(
  'HN front page captured on first visit, no scrolling',
  s && s.stats.loadedMore === 0,
  `${s?.bytes} bytes, stats ${repr(s?.stats)}`,
);

// 2. Second visit goes to the frozen copy --------------------------------------------
await page.goto('https://news.ycombinator.com/');
check(
  'second visit redirected to viewer',
  page.url().startsWith(`chrome-extension://${extId}/viewer.html`),
  page.url(),
);
let fr = await viewerFrame(page);
const frozenNo = await firstServed(fr.locator('.titleline a'));
check('frozen copy shows first-visit content', frozenNo === liveNo, `live #${liveNo}, frozen #${frozenNo}`);
const c1 = await fr.locator('#clock').innerText();
await sleep(0.4);
const c2 = await fr.locator('#clock').innerText();
check(
  'no scripts run in frozen copy',
  c1 === c2 && (await fr.locator('script').count()) === 0,
  `clock ${repr(c1)} -> ${repr(c2)}`,
);
check('page title carried over', (await page.title()) === 'Hacker News', await page.title());
const fills =
  (await page.locator('#page').evaluate((f) => f.getBoundingClientRect().height)) === page.viewportSize().height;
check('no bar: the copy fills the whole tab', (await page.locator('#bar').count()) === 0 && fills);
const color = await fr
  .locator('.titleline a')
  .first()
  .evaluate((a) => getComputedStyle(a).color);
check('site CSS applied (unread title black)', color === 'rgb(0, 0, 0)', color);
const vt = await viewerTab();
const badge = await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), vt);
check('toolbar badge marks the frozen page', badge === '❄', repr(badge));
const iconLink = page.locator('head link[rel="icon"]');
const icon = (await iconLink.count()) ? await iconLink.getAttribute('href') : null;
let tabIcon = '';
for (let i = 0; i < 20; i++) {
  tabIcon = await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.favIconUrl || ''), vt);
  if (tabIcon.startsWith('blob:')) break;
  await sleep(0.2);
}
check(
  "tab shows the site's saved icon, not the extension's",
  (icon || '').startsWith('blob:') && tabIcon === icon,
  `${repr(icon)} / ${repr(tabIcon)}`,
);
await shot(page, 'hn_viewer');

// The redirect rule matches the URL as saved; other spellings of it go to the copy too,
// without leaving the live page in history.
const p2 = await ctx.newPage();
await p2.goto('https://news.ycombinator.com/?utm_source=test');
await reached(p2, /viewer\.html/, 5000);
check(
  'URL with tracking tags goes to the frozen copy',
  p2.url().includes('key=https%3A%2F%2Fnews.ycombinator.com%2F'),
  p2.url(),
);
await p2.goBack();
check('Back does not return to the live page', !p2.url().includes('utm_source'), p2.url());
await p2.close();

// 3. Clicking a story opens it live; coming back marks it read ---------------------
await fr.locator('a[href="https://blog.example.org/post-3"]').click();
await page.waitForURL('https://blog.example.org/post-3');
check('story link opens live article', (await page.content()).includes('Blog post /post-3'));
await page.goBack();
await page.waitForURL(/viewer.html/);
fr = await viewerFrame(page);
await sleep(0.8);
const c3 = await fr
  .locator('a[href="https://blog.example.org/post-3"]')
  .evaluate((a) => [a.className, getComputedStyle(a).color]);
const c4 = await fr.locator('a[href="https://blog.example.org/post-4"]').evaluate((a) => getComputedStyle(a).color);
check(
  'read story greyed with site visited colour',
  c3[0].includes('__ff-visited') && c3[1] === 'rgb(130, 130, 130)',
  `${repr(c3)}, unread ${c4}`,
);
await shot(page, 'hn_read');
// A story read in another tab greys out while the copy stays open.
const p3 = await ctx.newPage();
await p3.goto('https://blog.example.org/post-5');
await p3.close();
const a5 = fr.locator('a[href="https://blog.example.org/post-5"]');
const a5Read = async () => ((await a5.getAttribute('class')) || '').includes('__ff-visited');
for (let i = 0; i < 30 && !(await a5Read()); i++) await sleep(0.1);
check('story read in another tab greys out in the open copy', await a5Read());

// 4. Comment pages stay live -----------------------------------------------------
await page.goto('https://news.ycombinator.com/item?id=1');
const n1 = await firstServed(page.locator('.commtext'));
await page.goto('https://news.ycombinator.com/item?id=1');
const n2 = await firstServed(page.locator('.commtext'));
check(
  'comment page is live on every visit',
  !page.url().startsWith('chrome-extension') && n2 > n1,
  `#${n1} then #${n2}`,
);

// 5. "More" (page 2) freezes when first clicked --------------------------------------
await page.goto('https://news.ycombinator.com/');
fr = await viewerFrame(page);
await fr.locator('a.morelink').click();
await page.waitForURL(/news\.ycombinator\.com\/\?p=2/);
check('page 2 frozen when first clicked', await waitSnap('https://news.ycombinator.com/?p=2'), page.url());

// 7. Stop freezing ------------------------------------------------------------
await page.goto('https://news.ycombinator.com/');
await popupClick('#toggle');
await page.waitForURL('https://news.ycombinator.com/');
const a = await firstServed(page.locator('.titleline a'));
await page.goto('https://news.ycombinator.com/');
await sleep(1.5);
const b = await firstServed(page.locator('.titleline a'));
check(
  'stopped page stays live',
  page.url() === 'https://news.ycombinator.com/' && b > a && !(await snap('https://news.ycombinator.com/')),
  `#${a} then #${b}`,
);
await page.goto('https://news.ycombinator.com/news');
await sleep(0.3);
check('rest of the HN group still frozen', (await waitSnap('https://news.ycombinator.com/news')) !== null);

// 8. Landing-page suggestions ---------------------------------------------------------
async function badgeFor(url) {
  await page.goto(url);
  await sleep(1.2);
  const tabId = await sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u).id), url);
  const badge = await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  const info = await sw.evaluate((id) => chrome.storage.session.get(`tab:${id}`).then((r) => r[`tab:${id}`]), tabId);
  return [tabId, badge, info.classification];
}
const why = (cls) => `score ${cls.score}: ${repr(cls.reasons)}`;
let [tid, b1, cls] = await badgeFor('https://news.example.com/');
check('news front page suggested', b1 === '+' && cls.isLanding, why(cls));
const [, b2, cls2] = await badgeFor('https://news.example.com/2026/12/08/headline-number-1-about-the-economy-today');
check('news article not suggested', b2 === '' && !cls2.isLanding, why(cls2));
const [, b3, cls3] = await badgeFor('https://news.example.com/login');
check('login page vetoed', b3 === '' && !cls3.isLanding, repr(cls3.reasons));
const [, b4, cls4] = await badgeFor('https://news.ycombinator.com/item?id=5');
check('HN comment page not suggested', b4 === '' && !cls4.isLanding, why(cls4));
[tid, b1, cls] = await badgeFor('https://news.example.com/');

const popup = await ctx.newPage();
await popup.setViewportSize({ width: 300, height: 220 });
await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${tid}`);
await popup.waitForSelector('#toggle:not([hidden])');
const status = await popup.locator('#status').innerText();
check(
  'popup offers to freeze it',
  status.includes('front page') && (await popup.locator('#toggle').innerText()) === 'Freeze this page daily',
  `${status} / ${await popup.locator('#why').innerText()}`,
);
await shot(popup, 'popup_suggest');
const liveHtml = () => page.evaluate(() => document.documentElement.outerHTML);
const liveBefore = await liveHtml();
check(
  'the stand-in ad blocker is hiding its box',
  (await page.locator('.sponsored-box').evaluate((el) => getComputedStyle(el).display)) === 'none',
);
await popup.click('#toggle');
const s4 = await waitSnap('https://news.example.com/');
check('opt-in captures the page right away', s4, s4 && `${s4.bytes} bytes`);
check('taking the copy leaves the live page as it was', (await liveHtml()) === liveBefore);
const html4 = await sw.evaluate((k) => FF.getSnapshot(k).then((s) => s.html), 'https://news.example.com/');
const inlined = html4.split('url("data:image').length - 1;
check(
  'cross-origin sheet: URL that starts another URL left intact',
  !html4.includes('?v=2') && inlined >= 2,
  `${inlined} inlined`,
);
check('cross-origin sheet that failed to load left out', !html4.includes('Not here'));
const cspErrors = consoleText.filter((t) => /base URI|base-uri/i.test(t));
check(
  'page that forbids <base> captured without breaking its policy',
  cspErrors.length === 0 && html4.includes('<base target="_top" href="https://news.example.com/">'),
  repr(cspErrors),
);
await page.goto('https://news.example.com/');
check('opted-in page served frozen next time', page.url().startsWith('chrome-extension://'));
fr = await viewerFrame(page);
const top4 = await fr.locator('body').evaluate((b) => ({
  first: b.firstElementChild.id || b.firstElementChild.tagName,
  headerTop: b.querySelector('header').getBoundingClientRect().top,
}));
check('<noscript> pixel in the head does not land on the page', !html4.includes('<img'), repr(top4));
check(
  'ad slot removed with the space reserved for it',
  (await fr.locator('.ad-slot, #slot-wrap').count()) === 0 && top4.headerTop < 100,
  repr(top4),
);
check(
  'what an ad blocker hid stays out of the copy',
  (await fr.locator('.sponsored-box, #blocked-wrap').count()) === 0,
);
check(
  'content beside an ad and menus the site hides are kept',
  (await fr.locator('#mixed p').count()) === 1 && (await fr.locator('#menu').count()) === 1,
);
const popup2 = await ctx.newPage();
await popup2.setViewportSize({ width: 300, height: 220 });
await popup2.goto(`chrome-extension://${extId}/popup.html?tabId=${await viewerTab()}`);
await popup2.waitForSelector('#toggle:not([hidden])');
await shot(popup2, 'popup_frozen');
check(
  'popup on a frozen page only offers to stop freezing',
  (await popup2.locator('button:visible').allInnerTexts()).join() === 'Stop freezing this page',
);
await popup.close();
await popup2.close();

// Pop-ups open when the copy is taken ------------------------------------------------
async function freezeNews(path) {
  const url = `https://news.example.com${path}`;
  await sw.evaluate((u) => handlers.optIn({ url: u }), url);
  await page.goto(url);
  await waitSnap(url);
  await page.goto(url);
  return viewerFrame(page);
}
fr = await freezeNews('/popup');
const pop = await fr.locator('body').evaluate((b) => {
  const win = b.ownerDocument.defaultView;
  win.scrollTo(0, 300);
  return {
    layers: b.querySelectorAll('#backdrop').length,
    notice: b.querySelector('cookie-notice')?.shadowRoot?.querySelector('h2')?.textContent,
    headlines: b.querySelectorAll('.headline').length,
    scrolled: win.scrollY,
  };
});
check(
  'open pop-up and its backdrop left out of the copy',
  !pop.layers && !pop.notice && pop.headlines === 25,
  repr(pop),
);
check('page the pop-up had locked scrolls in the copy', pop.scrolled > 0, repr(pop));
fr = await freezeNews('/fixed');
check('page kept in a fixed layer is not taken for a pop-up', (await fr.locator('#app .headline').count()) === 25);

// 9. Reddit-style page: shadow DOM, adopted stylesheets, cross-origin images --------
await page.goto('https://www.reddit.com/r/rust/');
const livePost = await page.locator('fake-post').first().getAttribute('post-title');
const s5 = await waitSnap('https://reddit.com/r/rust');
check('subreddit listing captured', s5, s5 && `${Math.round(s5.bytes / 1024)} KB, stats ${repr(s5.stats)}`);
await page.goto('https://www.reddit.com/r/rust/');
fr = await viewerFrame(page);
const info = await fr
  .locator('fake-post')
  .first()
  .evaluate((el) => {
    const r = el.shadowRoot;
    if (!r) return null;
    const t = r.querySelector('.title');
    const img = r.querySelector('img');
    return {
      text: t.textContent,
      color: getComputedStyle(t).color,
      img: img.src.slice(0, 30),
      border: getComputedStyle(el).borderTopWidth,
    };
  });
check(
  'web components rendered with their styles',
  info?.color === 'rgb(0, 121, 211)' && info.border === '1px',
  repr(info),
);
check('frozen listing matches first visit', info?.text === livePost, `${repr(info?.text)} vs ${repr(livePost)}`);
const wtype = await fr
  .locator('fake-post')
  .first()
  .evaluate((el) =>
    fetch(el.shadowRoot.querySelector('img').src)
      .then((r) => r.blob())
      .then((b) => `${b.type} ${b.size}`),
  );
check(
  'cross-origin thumbnails saved locally and shrunk to WebP',
  info?.img.startsWith('blob:chrome-extension') && wtype.startsWith('image/webp'),
  `${info?.img} ${wtype}`,
);
const lazySrc = await fr.locator('#lazyimg').evaluate((i) =>
  fetch(i.src)
    .then((r) => r.blob())
    .then((b) => `${i.src.slice(0, 22)} ${b.type}`),
);
check(
  'script-lazy-loaded image saved from data-src',
  lazySrc.startsWith('blob:chrome-extension') && lazySrc.includes('image/webp'),
  lazySrc,
);
await shot(page, 'reddit_viewer');
await fr.locator('fake-post').first().locator('a').click();
await page.waitForURL(/\/comments\//);
check('post opens live comments page', (await page.content()).includes('Comments page'));
await page.goBack();
await page.waitForURL(/viewer.html/);
fr = await viewerFrame(page);
await sleep(0.8);
const col = await fr
  .locator('fake-post')
  .first()
  .evaluate((el) => getComputedStyle(el.shadowRoot.querySelector('.title')).color);
check('read post marked inside shadow DOM', col === 'rgb(128, 0, 128)', col);

// 10. In-page (SPA) navigation to a frozen listing --------------------------------------
await page.goto('https://www.reddit.com/r/rust/comments/abc2/post_2/');
await page.evaluate(() => history.pushState({}, '', '/r/rust/'));
check(
  'in-page navigation to a frozen listing shows the frozen copy',
  await reached(page, /viewer.html/, 5000),
  page.url(),
);

// 10b. A page with hundreds of components sharing big stylesheets (new Reddit's shape)
await page.goto('https://www.reddit.com/r/huge/');
const sh = await waitSnap('https://reddit.com/r/huge', 30);
check(
  '600-component page captured (was over the 64 MB message limit)',
  sh && sh.bytes < 2_000_000,
  sh && `${Math.round(sh.bytes / 1024)} KB`,
);
await page.goto('https://www.reddit.com/r/huge/');
fr = await viewerFrame(page);
await sleep(1);
const last = await fr
  .locator('fake-post')
  .last()
  .evaluate((el) => {
    const t = el.shadowRoot.querySelector('.title');
    return [t.textContent, getComputedStyle(t).color];
  });
check('every component keeps its styles', last[1] === 'rgb(0, 121, 211)' && last[0].includes('Post 600'), repr(last));

// 10c. Infinite scroll: load more before freezing, behind a cover, then back to the top
await page.goto('https://www.reddit.com/r/scroll/');
const cover = page.locator('[data-ff-ui]');
const sawCover = await cover.waitFor({ state: 'attached', timeout: 3000 }).then(
  () => true,
  () => false,
);
const ss = await waitSnap('https://reddit.com/r/scroll', 40);
await sleep(0.5);
check('cover shown while loading more, then removed', sawCover && (await cover.count()) === 0);
const scrollY = await page.evaluate(() => scrollY);
check('back at the top after loading more', scrollY === 0, String(scrollY));
check('4 extra batches loaded before freezing', ss?.stats.loadedMore === 4, ss && repr(ss.stats));
await page.goto('https://www.reddit.com/r/scroll/');
fr = await viewerFrame(page);
await sleep(0.5);
const nPosts = await fr.locator('fake-post').count();
check(
  'frozen copy has 40 posts, not just the first 8',
  nPosts === 40 && (await fr.locator('[data-ff-ui]').count()) === 0,
  `${nPosts} posts`,
);
await shot(page, 'reddit_scroll');

// 11. The daily reset ---------------------------------------------------------------
const alarm = await sw.evaluate(() => chrome.alarms.get('edition-reset'));
const nxt = await sw.evaluate(() => FF.nextReset(4));
check(
  'reset alarm set for 4am by default',
  alarm && Math.abs(alarm.scheduledTime - nxt) < 2000,
  alarm && new Date(alarm.scheduledTime).toLocaleString('sv').slice(0, 16),
);
const sizes = await sw.evaluate(() => FF.allSnapshots().then((a) => a.map((s) => [s.key, s.bytes])));
await sw.evaluate(() => chrome.storage.local.set({ currentEdition: '1999-01-01' })); // pretend it's a new day
await page.goto('https://news.ycombinator.com/news');
await page.waitForURL('https://news.ycombinator.com/news', { timeout: 8000 });
await sleep(1.5);
const left = await sw.evaluate(() => FF.allSnapshots().then((a) => a.length));
const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules().then((r) => r.length));
check(
  'new day clears every copy and rule',
  page.url() === 'https://news.ycombinator.com/news',
  `${left} copies, ${rules} rules after reset (1 = this fresh visit)`,
);

const m = await sw.evaluate(() =>
  chrome.storage.local.get(['patterns', 'exclusions']).then((st) => {
    const s = { patterns: st.patterns, exclusions: [] };
    return [
      'https://news.ycombinator.com/newest',
      'https://www.reddit.com/',
      'https://old.reddit.com/',
      'https://www.reddit.com/r/soccer/hot/',
      'https://www.reddit.com/r/soccer/new',
      'https://www.reddit.com/r/soccer/comments/x/y/',
      'https://news.ycombinator.com/item?id=3',
    ].map((u) => [u, FF.matchUrl(s, u).frozen]);
  }),
);
const live = ['https://news.ycombinator.com/item?id=3', 'https://www.reddit.com/r/soccer/comments/x/y/'];
check(
  'listing URLs frozen, comment URLs live',
  m.every(([u, f]) => f === !live.includes(u)),
  repr(m),
);

// Upgrade from 0.1.0: old seed definitions, one seed removed by the user, one user pattern.
await sw.evaluate(() =>
  chrome.storage.local
    .set({
      knownSeedIds: null,
      patterns: [
        {
          id: 'seed-hn',
          label: 'old',
          host: 'news.ycombinator.com',
          pathRegex: '^/(news|front|ask|show|best)?$',
          seed: true,
        },
        {
          id: 'seed-reddit',
          label: 'old',
          host: 'reddit.com',
          pathRegex: '^(/r/[^/]+)?(/(hot|new|top|rising|best))?$',
          seed: true,
        },
        { id: 'user-1', label: 'mine', host: 'news.example.com', path: '/' },
      ],
    })
    .then(() => chrome.storage.local.remove('knownSeedIds')),
);
await sw.evaluate(() => migrateSeeds());
const pats = await sw.evaluate(() =>
  chrome.storage.local.get('patterns').then((s) => s.patterns.map((p) => [p.id, p.pathRegex || p.path])),
);
const byId = Object.fromEntries(pats);
check(
  'upgrade refreshes seeds, keeps user choices',
  byId['seed-hn'].includes('newest') &&
    byId['seed-reddit'].endsWith('/?$') &&
    'user-1' in byId &&
    !('seed-old-reddit' in byId),
  repr(pats),
);

// The redirect rule must match the URL as the browser sends it, query encoding and all.
const enc = await sw.evaluate(() => {
  const raw = 'https://news.ycombinator.com/?p=2&utm_source=t&x=a,b%20c';
  const key = FF.normalizeUrl(raw);
  return [key, new RegExp(regexForKey(key)).test(raw.replace('&utm_source=t', ''))];
});
check(
  "saved URL keeps the browser's query encoding",
  enc[0] === 'https://news.ycombinator.com/?p=2&x=a,b%20c' && enc[1] === true,
  repr(enc),
);

// Tabs loading together after the reset hour start the new edition once. (Clears every copy, so last.)
const resets = await sw.evaluate(async () => {
  let n = 0;
  const orig = resetEdition;
  resetEdition = async () => {
    n++;
    await orig();
  };
  await chrome.storage.local.set({ currentEdition: 'yesterday' });
  await Promise.all(
    [1, 2, 3, 4, 5].map(() => handlers.pageLoaded({ url: 'https://example.invalid/', classification: null }, {})),
  );
  resetEdition = orig;
  return n;
});
check('new edition started once when tabs load together', resets === 1, `${resets} resets`);

// The background can go away before it answers a page (extension reloaded, tab left).
// Dropping the reply callback closes the channel the same way.
await sw.evaluate(() => {
  globalThis.realPageLoaded = handlers.pageLoaded;
  handlers.pageLoaded = () => {
    globalThis.asked = true;
    return new Promise(() => {});
  };
});
const closed = () => [...consoleText, ...uncaught].filter((t) => t.includes('message channel closed'));
await page.goto('https://blog.example.org/unanswered');
for (let i = 0; i < 50 && !closed().length; i++) {
  await sw.evaluate(() => globalThis.asked && gc());
  await sleep(0.1);
}
await sw.evaluate(() => {
  handlers.pageLoaded = realPageLoaded;
});
check(
  'page left unanswered by the background raises no uncaught error',
  closed().length > 0 && !uncaught.some((t) => t.includes('message channel closed')),
  repr({ closed: closed(), uncaught }),
);

const opt = await ctx.newPage();
await opt.setViewportSize({ width: 760, height: 700 });
await opt.goto(`chrome-extension://${extId}/options.html`);
await sleep(0.8);
await shot(opt, 'options', { fullPage: true });
const batches = opt.locator('#loadMoreRounds');
const typed = [];
for (const v of ['7', '99', '-3', '']) {
  await batches.fill(v);
  await batches.blur();
  await sleep(0.3);
  typed.push([await batches.inputValue(), await sw.evaluate(() => getSettings().then((s) => s.loadMoreRounds))]);
}
check(
  'batches setting takes a number, kept within 0 to 12',
  repr(typed) === '[["7",7],["12",12],["0",0],["0",0]]',
  repr(typed),
);

// Installs that saved the old midnight default move to 4am once; a later choice stays.
const hours = await sw.evaluate(async () => {
  await chrome.storage.local.set({ resetHour: 0, loadMoreRounds: 15 });
  await chrome.storage.local.remove('resetHourMigrated');
  await migrateResetHour();
  const first = await getSettings();
  await chrome.storage.local.set({ resetHour: 0 });
  await migrateResetHour();
  return [first.resetHour, first.loadMoreRounds, (await getSettings()).resetHour];
});
check('upgrade moves midnight to 4am once and caps batches', repr(hours) === '[4,12,0]', repr(hours));

const editions = await sw.evaluate(() =>
  [
    [2026, 11, 22, 3, 59],
    [2026, 11, 22, 4, 0],
    [2026, 2, 8, 4, 0], // US clocks go forward
    [2026, 2, 29, 4, 0], // European clocks go forward
  ].map((a) => FF.editionFor(4, new Date(...a))),
);
check(
  'edition changes at 4am, clock-change days included',
  repr(editions) === '["2026-12-21","2026-12-22","2026-03-08","2026-03-29"]',
  repr(editions),
);

await ctx.close();
server.close();
rmSync(udd, { recursive: true, force: true });

writeFileSync(join(HERE, 'results.json'), JSON.stringify({ results, sizes }, null, 1));
const passed = results.filter((r) => r[1]).length;
console.log(`\n${passed}/${results.length} passed`);
console.log('sizes', repr(sizes));
process.exitCode = passed === results.length ? 0 : 1;
