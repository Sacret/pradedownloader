'use strict';
// Any site using the Viewer.js library (.viewer-container), first of all the
// КАИСА catalogues of «Альт-Софт» (krdar.kaisa.ru and others). Pages are whole
// images, saved byte for byte as the server sent them. Numbers = viewer pages.

const HELPERS = `
  const box = [...document.querySelectorAll('.viewer-container.viewer-in')].find(e => e.getBoundingClientRect().width > 0);
  const items = box ? [...box.querySelectorAll('.viewer-list > li')] : [];
  const image = () => box.querySelector('.viewer-canvas > img');
  const abs = (u) => u ? new URL(u, location.href).href : null;
  const urlOf = (li) => { const i = li && li.querySelector('img'); return i ? abs(i.dataset.originalUrl || i.getAttribute('src')) : null; };
  const state = () => {
    const pos = items.findIndex(li => li.classList.contains('viewer-active'));
    const img = image();
    const src = img ? abs(img.getAttribute('src')) : null;
    const want = urlOf(items[pos]);
    return { index: pos + 1, total: items.length, src,
      ready: pos >= 0 && !!img && img.complete && img.naturalWidth > 0 && (!want || want === src),
      w: img ? img.naturalWidth : 0, h: img ? img.naturalHeight : 0 };
  };`;

const JS_STATE = `() => { ${HELPERS} return box && items.length ? state() : { closed: true }; }`;

const JS_GOTO = `async () => { ${HELPERS}
  if (!box) return { closed: true };
  const li = items[__N__ - 1];
  if (!li) return { error: 'no page __N__ in the viewer' };
  if (!li.classList.contains('viewer-active')) li.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 40000) {
    const s = state();
    if (s.index === __N__ && s.ready) return s;
    await new Promise(r => setTimeout(r, 150));
  }
  return { error: 'page __N__ did not load in 40s' };
}`;

const JS_GRAB = `async () => { ${HELPERS}
  if (!box) return { error: 'noviewer' };
  const s = state();
  if (!s.ready || s.index !== __N__) return { error: 'page __N__ is not shown' };
  let r;
  try { r = await fetch(s.src, { credentials: 'include', signal: AbortSignal.timeout(45000) }); }
  catch (e) { return { error: 'image request failed: ' + e.message }; }
  if (r.status === 403 || r.status === 429) return { error: 'guard' };
  if (!r.ok) return { error: 'HTTP ' + r.status };
  const type = (r.headers.get('content-type') || '').split(';')[0];
  if (!type.startsWith('image/')) return { error: 'guard' };
  const blob = await r.blob();
  const url = await new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = no; f.readAsDataURL(blob); });
  return { b64: url.slice(url.indexOf(',') + 1), type, w: s.w, h: s.h };
}`;

// one scan card on the page = nothing to choose from, open it ourselves
const JS_OPEN = `() => {
  const cards = [...document.querySelectorAll('.scan-card-clickable')];
  const n = __CARD__;
  const card = n === null ? (cards.length === 1 ? cards[0] : null) : cards[n];
  if (card) card.click();
  return { cards: cards.length, clicked: !!card };
}`;

// КАИСА hides the scan's identity in the image URL (base64 of inverted bytes);
// it is only read, to tell one scan's folder from another's.
const JS_META = `() => { ${HELPERS}
  let scan = null;
  try {
    const q = new URLSearchParams([...atob(new URL(urlOf(items[0])).searchParams.get('url').replace(/ /g, '+'))].map(c => String.fromCharCode(c.charCodeAt(0) ^ 255)).join(''));
    if (q.get('object')) scan = [q.get('object'), q.get('serial')].filter(Boolean).join('-');
  } catch (e) {}
  const text = (e) => e ? e.textContent.trim().replace(/\\s+/g, ' ') : '';
  const heads = [...document.querySelectorAll('h1')].map(text).filter(Boolean);
  return { scan, host: location.hostname, path: location.pathname,
    title: text(document.querySelector('.breadcrumb-item.active')) || heads.pop() || document.title };
}`;

function create({ browser }) {
  const { ev, log, sleep, reload } = browser;
  let meta = null;
  const fill = (js, n) => js.replace(/__N__/g, String(n));
  const wrap = (s) => ({ name: `page ${s.index}`, key: String(s.index), index: s.index, total: s.total });

  async function waitOpen(pageId, seconds) {
    for (let t = 0; t < seconds; t++) {
      const s = await ev(JS_STATE, pageId).catch(() => null);
      if (s && s.ready) return s;
      await sleep(1000);
    }
    return null;
  }
  async function openCard(pageId, card) {
    // after a reload the card appears only when the page's own requests finish
    for (let t = 0; t < 30; t++) {
      const r = await ev(JS_OPEN.replace('__CARD__', JSON.stringify(card)), pageId).catch(() => null);
      if (r && r.clicked) return waitOpen(pageId, 60);
      if (r && r.cards > 1) return null;
      await sleep(1000);
    }
    return null;
  }
  async function goTo(pageId, n) {
    const s = await ev(fill(JS_GOTO, n), pageId);
    if (s.closed) throw new Error('viewer is closed');
    if (s.error) throw new Error(s.error);
    return wrap(s);
  }

  return {
    randomAccess: true,
    async open(pageId) {
      let s = await ev(JS_STATE, pageId);
      if (s.closed) { log('Viewer not open — opening the scan...'); s = await openCard(pageId, null); }
      else if (!s.ready) s = await waitOpen(pageId, 60);
      if (!s) throw new Error('Viewer is not open. Open the scan in the browser and rerun.');
      meta = await ev(JS_META, pageId);
      return wrap(s);
    },
    lastIndex: (st) => st.total,
    first: (pageId) => goTo(pageId, 1),
    goTo,
    next: async (pageId, st) => ({ st: await goTo(pageId, st.index + 1) }),
    async recover(pageId, st) {
      const s = await ev(JS_STATE, pageId).catch(() => null);
      if (!s || s.closed) {
        log('Viewer is gone — reloading the tab and reopening the scan...');
        reload(pageId);
        if (!(await openCard(pageId, null))) throw new Error('could not reopen the viewer — open the scan by hand');
      }
      const now = await ev(JS_META, pageId);
      if (now.path !== meta.path || now.scan !== meta.scan) throw Object.assign(new Error('another scan is open in the tab now'), { fatal: true });
      return goTo(pageId, st.index);
    },
    async grab(pageId, st) {
      const r = await ev(fill(JS_GRAB, st.index), pageId);
      if (r.error) return r;
      return { buffer: Buffer.from(r.b64, 'base64'), type: r.type, info: `${r.w}x${r.h}` };
    },
    folderName: () => `${meta.title} (${meta.host}${meta.scan ? ' ' + meta.scan : ''})`,
    source: (st) => ({ scan: meta.scan || meta.host + meta.path, total: st.total }),
  };
}

module.exports = {
  id: 'viewerjs', title: 'Viewer.js / КАИСА',
  matchUrl: (url) => { try { return /(^|\.)kaisa\.ru$/.test(new URL(url).hostname); } catch (_) { return false; } },
  detect: `() => !!document.querySelector('.viewer-container.viewer-in')`,
  create,
};
