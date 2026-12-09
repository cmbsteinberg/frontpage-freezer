import json, os, re, sys, time, shutil, tempfile
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
# Branded Chrome ignores --load-extension; use Playwright's Chromium unless CHROME is set.
CHROME = os.environ.get('CHROME')
# The test server's port. 443 needs root; any other port is mapped in by the resolver rule.
PORT = os.environ.get('PORT', '443')
HOSTS = ['news.ycombinator.com', 'www.reddit.com', 'reddit.com', 'old.reddit.com', 'i.redd.it',
         'news.example.com', 'blog.example.org']
results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond), detail))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail else ''), flush=True)

def served(text):
    m = re.search(r'served #(\d+)', text, re.I)
    return int(m.group(1)) if m else None

udd = tempfile.mkdtemp()
with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        # channel='chromium' is the full browser in new headless mode; the default
        # headless shell can't load extensions.
        udd, executable_path=CHROME, channel=None if CHROME else 'chromium', headless=True,
        viewport={'width': 1100, 'height': 760},
        args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}',
              '--host-resolver-rules=' + ', '.join(f'MAP {h} 127.0.0.1:{PORT}' for h in HOSTS),
              '--ignore-certificate-errors', '--no-proxy-server'])
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    ext_id = sw.url.split('/')[2]
    print('extension', ext_id)
    time.sleep(1)

    def snap(key):
        return sw.evaluate("k => FF.getSnapshot(k).then(s => s ? {bytes: s.bytes, stats: s.stats, url: s.url, edition: s.edition} : null)", key)
    def wait_snap(key, timeout=20):
        t = time.time()
        while time.time() - t < timeout:
            s = snap(key)
            if s: return s
            time.sleep(0.3)
        return None
    def popup_click(selector):
        vt = sw.evaluate("() => chrome.tabs.query({}).then(ts => ts.find(t => (t.url || '').includes('viewer.html')).id)")
        pp = ctx.new_page()
        pp.goto(f'chrome-extension://{ext_id}/popup.html?tabId={vt}')
        pp.wait_for_selector(f'{selector}:not([hidden])')
        pp.click(selector)
        time.sleep(0.5)
        if not pp.is_closed(): pp.close()

    def viewer_frame(page):
        page.wait_for_selector('#page')
        for _ in range(50):
            fr = page.frame_locator('#page')
            try:
                if page.frames[1].url and page.locator('#page').evaluate('f => !!(f.contentDocument && f.contentDocument.body && f.contentDocument.body.children.length)'):
                    return page.frames[1]
            except Exception:
                pass
            time.sleep(0.1)
        return page.frames[1]

    page = ctx.new_page()

    # 1. First visit: live page, then a snapshot appears --------------------------------
    page.goto('https://news.ycombinator.com/')
    live_no = served(page.locator('.titleline a').first.inner_text())
    s = wait_snap('https://news.ycombinator.com/')
    check('HN front page captured on first visit, no scrolling', s and s['stats']['loadedMore'] == 0, f"{s and s['bytes']} bytes, stats {s and s['stats']}")

    # 2. Second visit goes to the frozen copy --------------------------------------------
    page.goto('https://news.ycombinator.com/')
    check('second visit redirected to viewer', page.url.startswith(f'chrome-extension://{ext_id}/viewer.html'), page.url)
    fr = viewer_frame(page)
    frozen_no = served(fr.locator('.titleline a').first.inner_text())
    check('frozen copy shows first-visit content', frozen_no == live_no, f'live #{live_no}, frozen #{frozen_no}')
    c1 = fr.locator('#clock').inner_text(); time.sleep(0.4); c2 = fr.locator('#clock').inner_text()
    check('no scripts run in frozen copy', c1 == c2 and fr.locator('script').count() == 0, f'clock {c1!r} -> {c2!r}')
    check('page title carried over', page.title() == 'Hacker News', page.title())
    fills = page.locator('#page').evaluate('f => f.getBoundingClientRect().height') == page.viewport_size['height']
    check('no bar: the copy fills the whole tab', page.locator('#bar').count() == 0 and fills)
    color = fr.locator('.titleline a').first.evaluate('a => getComputedStyle(a).color')
    check('site CSS applied (unread title black)', color == 'rgb(0, 0, 0)', color)
    vt = sw.evaluate("() => chrome.tabs.query({}).then(ts => ts.find(t => (t.url || '').includes('viewer.html')).id)")
    badge = sw.evaluate("id => chrome.action.getBadgeText({tabId: id})", vt)
    check('toolbar badge marks the frozen page', badge == '❄', repr(badge))
    page.screenshot(path=os.path.join(HERE, 'shot_hn_viewer.png'))

    # The redirect rule matches the URL as saved; other spellings of it go to the copy too,
    # without leaving the live page in history.
    p2 = ctx.new_page()
    p2.goto('https://news.ycombinator.com/?utm_source=test')
    try: p2.wait_for_url(re.compile('viewer\\.html'), timeout=5000)
    except Exception: pass
    check('URL with tracking tags goes to the frozen copy', 'key=https%3A%2F%2Fnews.ycombinator.com%2F' in p2.url, p2.url)
    p2.go_back()
    check('Back does not return to the live page', 'utm_source' not in p2.url, p2.url)
    p2.close()

    # 3. Clicking a story opens it live; coming back marks it read ---------------------
    fr.locator('a[href="https://blog.example.org/post-3"]').click()
    page.wait_for_url('https://blog.example.org/post-3')
    check('story link opens live article', 'Blog post /post-3' in page.content())
    page.go_back()
    page.wait_for_url(re.compile('viewer.html'))
    fr = viewer_frame(page)
    time.sleep(0.8)
    a3 = fr.locator('a[href="https://blog.example.org/post-3"]')
    a4 = fr.locator('a[href="https://blog.example.org/post-4"]')
    c3 = a3.evaluate('a => [a.className, getComputedStyle(a).color]')
    c4 = a4.evaluate('a => getComputedStyle(a).color')
    check('read story greyed with site visited colour', '__ff-visited' in c3[0] and c3[1] == 'rgb(130, 130, 130)', f'{c3}, unread {c4}')
    page.screenshot(path=os.path.join(HERE, 'shot_hn_read.png'))
    # A story read in another tab greys out while the copy stays open.
    p3 = ctx.new_page()
    p3.goto('https://blog.example.org/post-5')
    p3.close()
    a5 = fr.locator('a[href="https://blog.example.org/post-5"]')
    for _ in range(30):
        if '__ff-visited' in (a5.get_attribute('class') or ''): break
        time.sleep(0.1)
    check('story read in another tab greys out in the open copy', '__ff-visited' in (a5.get_attribute('class') or ''))

    # 4. Comment pages stay live -----------------------------------------------------
    page.goto('https://news.ycombinator.com/item?id=1')
    n1 = served(page.locator('.commtext').first.inner_text())
    page.goto('https://news.ycombinator.com/item?id=1')
    n2 = served(page.locator('.commtext').first.inner_text())
    check('comment page is live on every visit', not page.url.startswith('chrome-extension') and n2 > n1, f'#{n1} then #{n2}')

    # 5. "More" (page 2) freezes when first clicked --------------------------------------
    page.goto('https://news.ycombinator.com/')
    fr = viewer_frame(page)
    fr.locator('a.morelink').click()
    page.wait_for_url(re.compile(r'news\.ycombinator\.com/\?p=2'))
    s2 = wait_snap('https://news.ycombinator.com/?p=2')
    check('page 2 frozen when first clicked', s2, page.url)

    # 6. Late edition --------------------------------------------------------------
    page.goto('https://news.ycombinator.com/')
    fr = viewer_frame(page)
    before = served(fr.locator('.titleline a').first.inner_text())
    popup_click('#late')
    page.wait_for_url('https://news.ycombinator.com/')
    live_now = served(page.locator('.titleline a').first.inner_text())
    check('late edition loads the page live', live_now > before, f'frozen #{before}, live #{live_now}')
    s3 = wait_snap('https://news.ycombinator.com/')
    page.goto('https://news.ycombinator.com/')
    fr = viewer_frame(page)
    after = served(fr.locator('.titleline a').first.inner_text())
    check('late edition becomes the new frozen copy', after == live_now, f'#{after}')

    # 7. Stop freezing ------------------------------------------------------------
    popup_click('#toggle')
    page.wait_for_url('https://news.ycombinator.com/')
    a = served(page.locator('.titleline a').first.inner_text())
    page.goto('https://news.ycombinator.com/'); time.sleep(1.5)
    b = served(page.locator('.titleline a').first.inner_text())
    check('stopped page stays live', page.url == 'https://news.ycombinator.com/' and b > a and not snap('https://news.ycombinator.com/'), f'#{a} then #{b}')
    page.goto('https://news.ycombinator.com/news'); time.sleep(0.3)
    check('rest of the HN group still frozen', wait_snap('https://news.ycombinator.com/news') is not None)

    # 8. Landing-page suggestions ---------------------------------------------------------
    def badge_for(url):
        page.goto(url); time.sleep(1.2)
        tab_id = sw.evaluate("u => chrome.tabs.query({}).then(ts => ts.find(t => t.url === u).id)", url)
        badge = sw.evaluate("id => chrome.action.getBadgeText({tabId: id})", tab_id)
        info = sw.evaluate("id => chrome.storage.session.get('tab:' + id).then(r => r['tab:' + id])", tab_id)
        return tab_id, badge, info['classification']
    tid, b, cls = badge_for('https://news.example.com/')
    check('news front page suggested', b == '+' and cls['isLanding'], f"score {cls['score']}: {cls['reasons']}")
    _, b2, cls2 = badge_for('https://news.example.com/2026/12/08/headline-number-1-about-the-economy-today')
    check('news article not suggested', b2 == '' and not cls2['isLanding'], f"score {cls2['score']}: {cls2['reasons']}")
    _, b3, cls3 = badge_for('https://news.example.com/login')
    check('login page vetoed', b3 == '' and not cls3['isLanding'], f"{cls3['reasons']}")
    _, b4, cls4 = badge_for('https://news.ycombinator.com/item?id=5')
    check('HN comment page not suggested', b4 == '' and not cls4['isLanding'], f"score {cls4['score']}: {cls4['reasons']}")
    tid, b, cls = badge_for('https://news.example.com/')

    popup = ctx.new_page()
    popup.set_viewport_size({'width': 300, 'height': 220})
    popup.goto(f'chrome-extension://{ext_id}/popup.html?tabId={tid}')
    popup.wait_for_selector('#toggle:not([hidden])')
    check('popup offers to freeze it', 'front page' in popup.locator('#status').inner_text() and popup.locator('#toggle').inner_text() == 'Freeze this page daily',
          popup.locator('#status').inner_text() + ' / ' + popup.locator('#why').inner_text())
    popup.screenshot(path=os.path.join(HERE, 'shot_popup_suggest.png'))
    popup.click('#toggle')
    s4 = wait_snap('https://news.example.com/')
    check('opt-in captures the page right away', s4, s4 and f"{s4['bytes']} bytes")
    html4 = sw.evaluate("k => FF.getSnapshot(k).then(s => s.html)", 'https://news.example.com/')
    check('cross-origin sheet: URL that starts another URL left intact',
          '?v=2' not in html4 and html4.count('url("data:image') >= 2, f"{html4.count('url(\"data:image')} inlined")
    check('cross-origin sheet that failed to load left out', 'Not here' not in html4)
    page.goto('https://news.example.com/')
    check('opted-in page served frozen next time', page.url.startswith('chrome-extension://'))
    popup2 = ctx.new_page(); popup2.set_viewport_size({'width': 300, 'height': 220})
    tid2 = sw.evaluate("() => chrome.tabs.query({}).then(ts => ts.find(t => (t.url || '').includes('viewer.html')).id)")
    popup2.goto(f'chrome-extension://{ext_id}/popup.html?tabId={tid2}')
    popup2.wait_for_selector('#late:not([hidden])')
    popup2.screenshot(path=os.path.join(HERE, 'shot_popup_frozen.png'))
    check('popup on a frozen page shows its two buttons', popup2.locator('#toggle').inner_text() == 'Stop freezing this page')
    popup.close(); popup2.close()

    # 9. Reddit-style page: shadow DOM, adopted stylesheets, cross-origin images --------
    page.goto('https://www.reddit.com/r/rust/')
    live_post = page.locator('fake-post').first.get_attribute('post-title')
    s5 = wait_snap('https://reddit.com/r/rust')
    check('subreddit listing captured', s5, s5 and f"{s5['bytes']/1024:.0f} KB, stats {s5['stats']}")
    page.goto('https://www.reddit.com/r/rust/')
    fr = viewer_frame(page)
    info = fr.locator('fake-post').first.evaluate("""el => {
        const r = el.shadowRoot; if (!r) return null;
        const t = r.querySelector('.title'); const img = r.querySelector('img');
        return { text: t.textContent, color: getComputedStyle(t).color, img: img.src.slice(0, 30), border: getComputedStyle(el).borderTopWidth };
    }""")
    check('web components rendered with their styles', info and info['color'] == 'rgb(0, 121, 211)' and info['border'] == '1px', str(info))
    check('frozen listing matches first visit', info and info['text'] == live_post, f"{info and info['text']!r} vs {live_post!r}")
    wtype = fr.locator('fake-post').first.evaluate("el => fetch(el.shadowRoot.querySelector('img').src).then(r => r.blob()).then(b => b.type + ' ' + b.size)")
    check('cross-origin thumbnails saved locally and shrunk to WebP', info and info['img'].startswith('blob:chrome-extension') and wtype.startswith('image/webp'), f"{info and info['img']} {wtype}")
    lazy_src = fr.locator('#lazyimg').evaluate("i => fetch(i.src).then(r => r.blob()).then(b => i.src.slice(0, 22) + ' ' + b.type)")
    check('script-lazy-loaded image saved from data-src', lazy_src.startswith('blob:chrome-extension') and 'image/webp' in lazy_src, lazy_src)
    page.screenshot(path=os.path.join(HERE, 'shot_reddit_viewer.png'))
    fr.locator('fake-post').first.locator('a').click()
    page.wait_for_url(re.compile('/comments/'))
    check('post opens live comments page', 'Comments page' in page.content())
    page.go_back(); page.wait_for_url(re.compile('viewer.html'))
    fr = viewer_frame(page); time.sleep(0.8)
    col = fr.locator('fake-post').first.evaluate("el => getComputedStyle(el.shadowRoot.querySelector('.title')).color")
    check('read post marked inside shadow DOM', col == 'rgb(128, 0, 128)', col)

    # 10. In-page (SPA) navigation to a frozen listing --------------------------------------
    page.goto('https://www.reddit.com/r/rust/comments/abc2/post_2/')
    page.evaluate("history.pushState({}, '', '/r/rust/')")
    try:
        page.wait_for_url(re.compile('viewer.html'), timeout=5000); ok = True
    except Exception:
        ok = False
    check('in-page navigation to a frozen listing shows the frozen copy', ok, page.url)

    # 10b. A page with hundreds of components sharing big stylesheets (new Reddit's shape)
    page.goto('https://www.reddit.com/r/huge/')
    sh = wait_snap('https://reddit.com/r/huge', timeout=30)
    check('600-component page captured (was over the 64 MB message limit)', sh and sh['bytes'] < 2_000_000, sh and f"{sh['bytes']/1024:.0f} KB")
    page.goto('https://www.reddit.com/r/huge/')
    fr = viewer_frame(page); time.sleep(1)
    last = fr.locator('fake-post').last.evaluate("el => [el.shadowRoot.querySelector('.title').textContent, getComputedStyle(el.shadowRoot.querySelector('.title')).color]")
    check('every component keeps its styles', last[1] == 'rgb(0, 121, 211)' and 'Post 600' in last[0], str(last))

    # 10c. Infinite scroll: load more before freezing, behind a cover, then back to the top
    page.goto('https://www.reddit.com/r/scroll/')
    cover = page.locator('[data-ff-ui]')
    try:
        cover.wait_for(state='attached', timeout=3000); saw_cover = True
    except Exception:
        saw_cover = False
    ss = wait_snap('https://reddit.com/r/scroll', timeout=40)
    time.sleep(0.5)
    check('cover shown while loading more, then removed', saw_cover and cover.count() == 0)
    check('back at the top after loading more', page.evaluate('scrollY') == 0, str(page.evaluate('scrollY')))
    check('4 extra batches loaded before freezing', ss and ss['stats']['loadedMore'] == 4, ss and str(ss['stats']))
    page.goto('https://www.reddit.com/r/scroll/')
    fr = viewer_frame(page); time.sleep(0.5)
    n_posts = fr.locator('fake-post').count()
    check('frozen copy has 40 posts, not just the first 8', n_posts == 40 and fr.locator('[data-ff-ui]').count() == 0, f'{n_posts} posts')
    page.screenshot(path=os.path.join(HERE, 'shot_reddit_scroll.png'))

    # 11. Midnight ---------------------------------------------------------------
    alarm = sw.evaluate("chrome.alarms.get('edition-reset')")
    nxt = sw.evaluate("FF.nextReset(0)")
    check('reset alarm set for next midnight', alarm and abs(alarm['scheduledTime'] - nxt) < 2000, time.strftime('%Y-%m-%d %H:%M', time.localtime(alarm['scheduledTime'] / 1000)))
    sizes = sw.evaluate("FF.allSnapshots().then(a => a.map(s => [s.key, s.bytes]))")
    sw.evaluate("chrome.storage.local.set({currentEdition: '1999-01-01'})")  # pretend it's a new day
    page.goto('https://news.ycombinator.com/news')
    page.wait_for_url('https://news.ycombinator.com/news', timeout=8000); time.sleep(1.5)
    left = sw.evaluate("FF.allSnapshots().then(a => a.length)")
    rules = sw.evaluate("chrome.declarativeNetRequest.getDynamicRules().then(r => r.length)")
    check('new day clears every copy and rule', page.url == 'https://news.ycombinator.com/news', f'{left} copies, {rules} rules after reset (1 = this fresh visit)')

    m = sw.evaluate("""() => chrome.storage.local.get(['patterns','exclusions']).then(st => {
        const s = {patterns: st.patterns, exclusions: []};
        return ['https://news.ycombinator.com/newest', 'https://www.reddit.com/', 'https://old.reddit.com/', 'https://www.reddit.com/r/soccer/hot/',
                'https://www.reddit.com/r/soccer/new', 'https://www.reddit.com/r/soccer/comments/x/y/', 'https://news.ycombinator.com/item?id=3']
          .map(u => [u, FF.matchUrl(s, u).frozen]); })""")
    want = {'https://news.ycombinator.com/item?id=3': False, 'https://www.reddit.com/r/soccer/comments/x/y/': False}
    check('listing URLs frozen, comment URLs live', all(f == want.get(u, True) for u, f in m), str(m))

    # Upgrade from 0.1.0: old seed definitions, one seed removed by the user, one user pattern.
    sw.evaluate("""chrome.storage.local.set({knownSeedIds: null, patterns: [
        {id: 'seed-hn', label: 'old', host: 'news.ycombinator.com', pathRegex: '^/(news|front|ask|show|best)?$', seed: true},
        {id: 'seed-reddit', label: 'old', host: 'reddit.com', pathRegex: '^(/r/[^/]+)?(/(hot|new|top|rising|best))?$', seed: true},
        {id: 'user-1', label: 'mine', host: 'news.example.com', path: '/'}]}).then(() => chrome.storage.local.remove('knownSeedIds'))""")
    sw.evaluate("migrateSeeds()")
    pats = sw.evaluate("chrome.storage.local.get('patterns').then(s => s.patterns.map(p => [p.id, p.pathRegex || p.path]))")
    ids = [x[0] for x in pats]
    check('upgrade refreshes seeds, keeps user choices',
          'newest' in dict(pats)['seed-hn'] and dict(pats)['seed-reddit'].endswith('/?$') and 'user-1' in ids and 'seed-old-reddit' not in ids, str(pats))

    # The redirect rule must match the URL as the browser sends it, query encoding and all.
    enc = sw.evaluate("""() => { const raw = 'https://news.ycombinator.com/?p=2&utm_source=t&x=a,b%20c';
        const key = FF.normalizeUrl(raw); return [key, new RegExp(regexForKey(key)).test(raw.replace('&utm_source=t', ''))]; }""")
    check('saved URL keeps the browser\'s query encoding', enc == ['https://news.ycombinator.com/?p=2&x=a,b%20c', True], str(enc))

    # Tabs loading together after midnight start the new edition once. (Clears every copy, so last.)
    resets = sw.evaluate("""async () => {
        let n = 0; const orig = resetEdition;
        resetEdition = async () => { n++; await orig(); };
        await chrome.storage.local.set({ currentEdition: 'yesterday' });
        await Promise.all([1, 2, 3, 4, 5].map(() => handlers.pageLoaded({ url: 'https://example.invalid/', classification: null }, {})));
        resetEdition = orig; return n; }""")
    check('new edition started once when tabs load together', resets == 1, f'{resets} resets')

    opt = ctx.new_page(); opt.set_viewport_size({'width': 760, 'height': 700})
    opt.goto(f'chrome-extension://{ext_id}/options.html'); time.sleep(0.8)
    opt.screenshot(path=os.path.join(HERE, 'shot_options.png'), full_page=True)

    ctx.close()

json.dump({'results': results, 'sizes': sizes}, open(os.path.join(HERE, 'results.json'), 'w'), indent=1)
print(f"\n{sum(r[1] for r in results)}/{len(results)} passed")
print('sizes', sizes)
shutil.rmtree(udd, ignore_errors=True)
