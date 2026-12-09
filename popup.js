(async () => {
  const $ = (id) => document.getElementById(id);
  const send = (msg) => chrome.runtime.sendMessage(msg);

  // ?tabId= lets the popup be opened as a normal page for testing.
  const forced = new URLSearchParams(location.search).get('tabId');
  const tab = forced
    ? await chrome.tabs.get(Number(forced))
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  let url = tab?.url || '';
  const viewerPrefix = chrome.runtime.getURL('viewer.html');
  const inViewer = url.startsWith(viewerPrefix);
  if (inViewer) {
    const key = new URLSearchParams(new URL(url).search).get('key');
    const snap = await FF.getSnapshot(key);
    url = snap?.url || key;
  }

  if (!/^https?:/.test(url)) {
    $('status').textContent = 'Nothing to freeze on this page.';
    $('reset').textContent = '';
    return;
  }

  const s = await send({ type: 'getState', url, tabId: tab.id });
  $('reset').textContent =
    `New edition at ${s.resetHour === 0 ? 'midnight' : `${String(s.resetHour).padStart(2, '0')}:00`}`;

  const toggle = $('toggle');
  if (s.frozen) {
    const at = s.snapshotAt
      ? new Date(s.snapshotAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : null;
    $('status').textContent = at
      ? `Frozen for today at ${at}.`
      : "Frozen daily. Today's copy is taken on your first visit.";
    toggle.textContent = 'Stop freezing this page';
    toggle.className = '';
    toggle.hidden = false;
    toggle.onclick = async () => {
      await send({ type: 'optOut', url });
      chrome.tabs.update(tab.id, { url });
      window.close();
    };
    if (s.hasSnapshot) {
      $('late').hidden = false;
      $('late').onclick = async () => {
        await send({ type: 'lateEdition', url });
        chrome.tabs.update(tab.id, { url });
        window.close();
      };
    }
  } else {
    const c = s.classification;
    if (c?.isLanding && !s.excluded) {
      $('status').textContent = 'This looks like a front page.';
      $('why').textContent = `${c.reasons.slice(0, 3).join(', ')}.`;
      $('why').hidden = false;
    } else {
      $('status').textContent = s.excluded ? 'You chose to keep this page live.' : 'This page is live.';
    }
    toggle.textContent = 'Freeze this page daily';
    toggle.hidden = false;
    toggle.onclick = async () => {
      await send({ type: 'optIn', url, tabId: tab.id });
      window.close();
    };
  }
})();
