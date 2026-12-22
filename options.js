(async () => {
  const send = (msg) => chrome.runtime.sendMessage(msg);
  const $ = (id) => document.getElementById(id);
  const esc = (t) =>
    String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const kb = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

  async function render() {
    const s = await send({ type: 'getSettings' });
    const sel = $('resetHour');
    sel.innerHTML = '';
    for (let h = 0; h < 24; h++) {
      const o = document.createElement('option');
      o.value = h;
      o.textContent = h === 0 ? 'midnight' : `${String(h).padStart(2, '0')}:00`;
      o.selected = h === s.resetHour;
      sel.appendChild(o);
    }

    $('loadMoreRounds').max = FF.MAX_LOAD_MORE;
    $('loadMoreRounds').value = s.loadMoreRounds;

    const row = (text, btnText, onClick) => {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.innerHTML = text;
      li.appendChild(span);
      if (btnText) {
        const b = document.createElement('button');
        b.textContent = btnText;
        b.onclick = onClick;
        li.appendChild(b);
      }
      return li;
    };

    $('patterns').replaceChildren(
      ...s.patterns.map((p) =>
        row(
          `${esc(p.label)} <code>${esc(p.host + (p.path || ''))}</code>${p.seed ? ' <span class="muted">(starter)</span>' : ''}`,
          'Remove',
          async () => {
            await send({ type: 'setSettings', settings: { patterns: s.patterns.filter((x) => x.id !== p.id) } });
            render();
          },
        ),
      ),
    );

    const snaps = await send({ type: 'listSnapshots' });
    $('snapshots').replaceChildren(
      ...(snaps.length
        ? snaps.map((x) =>
            row(
              `<code>${esc(x.key)}</code> <span class="muted">${new Date(x.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, ${kb(x.bytes)}</span>`,
            ),
          )
        : [row('<span class="muted">None yet today</span>')]),
    );
    $('total').textContent = snaps.length
      ? `${snaps.length} pages, ${kb(snaps.reduce((n, x) => n + x.bytes, 0))} in total. Deleted at the next edition.`
      : '';
  }

  $('resetHour').onchange = async (e) => {
    await send({ type: 'setSettings', settings: { resetHour: Number(e.target.value) } });
  };
  $('loadMoreRounds').onchange = async (e) => {
    // Typed numbers can go past the limits, so show what is actually saved.
    if (e.target.value !== '') {
      const loadMoreRounds = FF.clampLoadMore(e.target.valueAsNumber);
      await send({ type: 'setSettings', settings: { loadMoreRounds } });
    }
    e.target.value = (await send({ type: 'getSettings' })).loadMoreRounds;
  };
  render();
})();
