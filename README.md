# Frontpage Freezer

A Chrome extension that keeps chosen front pages the same all day, like a newspaper. The first time you open a frozen page each day, the extension saves a copy. Every later visit that day shows the copy. Articles and comment pages are never frozen, so discussions stay live.

## Install (unpacked)

1. Unzip `frontpage-freezer.zip` somewhere permanent. (Working in the repo? Use `dist/frontpage-freezer` instead, below.)
2. Open `chrome://extensions` and turn on Developer mode (top right).
3. Click "Load unpacked" and pick the `frontpage-freezer` folder.
4. Pin the extension's icon so you can see its suggestion badge.

## What you get

Frozen from the start (remove any of these in Settings):

- Hacker News listings: `/`, `/news`, `/newest`, `/front`, `/ask`, `/asknew`, `/show`, `/shownew`, `/best`, `/active`, `/classic`, `/pool`, `/launches`, `/jobs`. `item?id=` (comment) pages stay live.
- Reddit and old.reddit: the home page and subreddit listings (`/r/name`, plus `/hot`, `/new`, `/top`, `/rising`, `/best`, `/controversial`). Comment pages stay live.

A frozen page looks exactly like the site, with nothing added. You can tell it's frozen because the address bar starts with `chrome-extension://` and the toolbar icon shows a snowflake badge. Click the icon and choose "Stop freezing this page" to keep that one page live from now on. The rest of its group stays frozen. To undo it, click the icon on the live page and choose "Freeze this page daily".

On any other page, the toolbar icon shows a `+` when the page looks like a front page, and the popup offers "Freeze this page daily".

Pages that load more as you scroll (Reddit) get a few extra batches loaded before the copy is taken, so it isn't just the first ten posts. This happens once per page per day, behind a "Printing today's edition" cover with a Skip button. Settings has the number of batches (default 4, at most 12).

Every copy and redirect rule is deleted at 4am (or the hour you choose in Settings). If the computer was asleep then, the clear-out happens on the next frozen-page visit.

## Updating

Replace the folder's contents with the new version, then click the reload arrow on the extension's card in `chrome://extensions`. Your own frozen and kept-live pages are kept; the starter patterns are updated.

## How it works

- `content.js` scores each page as a front page or not, and captures opted-in pages once the page has finished loading. The capture keeps the page as it was on screen, including open shadow DOM (new Reddit) and constructed stylesheets. It removes scripts, iframes, event handlers and ads. Ads are the slots of the common ad networks plus anything your ad blocker had hidden on the live page, and the empty space reserved for them goes too. Pop-ups open over the page, such as cookie notices, are left out, and a page they had stopped from scrolling scrolls again.
- `background.js` fetches every image, font and cross-origin stylesheet (an extension's background isn't limited by CORS). Large photos are resized to the width they were shown at and saved as WebP. Each image, font and shared component stylesheet is stored once in IndexedDB, however many times the page uses it, so a new Reddit page with thousands of components stays small. It then adds a `declarativeNetRequest` rule that redirects that URL to the viewer.
- `viewer.html` shows the copy in an iframe sandboxed without scripts. Links open the live site in the same tab.
- Chrome now only greys out visited links when they were clicked from the same site and frame, so links in a frozen copy would never look read. The viewer checks each link against your history (the `history` permission) and applies the site's own `:visited` colours.
- In-page navigation on new Reddit doesn't make a page request, so `webNavigation.onHistoryStateUpdated` catches it.

## Front-page heuristic

Points for: a path of two segments or fewer; a home or section word in the path; 10 or more similar headline links grouped in the same place in the page; 15 or more links to the site's own article-like URLs; over 40% of the text being links; a feed link; collection markup. Points against: article markup (`og:type=article`, `NewsArticle` JSON-LD, a published time) or long prose. A password field, card field or text editor rules a page out. A score of 5 or more shows the suggestion. It only suggests: nothing is frozen without your click.

## Known limits

- Votes, "load more" buttons, menus and video on the frozen page don't work. Comment pages are live, so voting and replying still work there.
- Each extra page you open (page 2, `?after=` on Reddit) is frozen the first time you open it, not at the same moment as page 1.
- Infinite-scroll listings freeze with the first screen plus the extra batches loaded before the copy (4 by default). If a site removes posts from the top as you scroll down, the copy may miss some.
- Pages behind a sign-in are saved as you saw them, on your own machine. Nothing is uploaded anywhere.
- The address bar shows the extension's viewer URL while you read a frozen copy.

## Development

```
npm install
```

That installs Biome and the Husky hooks. Before each commit, the hook checks the staged files with Biome (`npm run fix` formats and fixes them) and rebuilds two copies of the extension from what is being committed: `frontpage-freezer.zip` (committed) and the folder `dist/frontpage-freezer` (not committed). `.gitattributes` lists what both leave out.

To work on the extension, load `dist/frontpage-freezer` unpacked once. After each commit, click the reload arrow on its card in `chrome://extensions`. To try changes before committing, stage them and run `npm run unpacked`. The folder holds only the extension's own files, as committed, not `node_modules` or the tests.

## Tests

`tests/server.mjs` serves stand-in pages under the real hostnames, and `tests/test-ext.mjs` loads the extension into Chromium with Playwright and runs 62 checks against them. Once, after `npm install`, download Playwright's Chromium:

```
npx playwright install chromium
```

Then:

```
npm test
```

The test starts the server on a free port and points the hostnames at it. The first run makes a self-signed certificate with `openssl`. Screenshots and `results.json` are written to `tests/`.
