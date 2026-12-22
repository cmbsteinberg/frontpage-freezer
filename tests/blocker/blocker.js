// Hides ads the way real blockers do: CSS inserted with the USER origin, which the page can't see.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  chrome.scripting
    .insertCSS({ target: { tabId }, css: '.sponsored-box { display: none !important; }', origin: 'USER' })
    .catch(() => {}); // extension pages
});
