'use strict';
// Fallback for unknown sites: take the largest picture on screen, press "next",
// wait for the picture to change. The viewer's page number is unknown here, so
// files are numbered in the order they are shown.

const HELPERS = `
  const IMG = __IMAGE__, NEXT = __NEXT__;
  const area = (e) => { const r = e.getBoundingClientRect();
    if (getComputedStyle(e).visibility === 'hidden') return 0;
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)); };
  const findImage = () => {
    const all = [...document.querySelectorAll(IMG || 'img, canvas')].map(e => [e, area(e)]).filter(x => x[1] > (IMG ? 0 : 40000));
    return all.sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || null;
  };
  const label = (e) => [e.getAttribute('aria-label'), e.title, e.value, e.textContent, e.id, e.getAttribute('class')].filter(v => typeof v === 'string').join(' ').replace(/\\s+/g, ' ').trim();
  const depth = (a, b) => { let n = 0; for (let p = b; p; p = p.parentElement) if (p.contains(a)) { for (; p; p = p.parentElement) n++; return n; } return 0; };
  const findNext = (img) => {
    if (NEXT) return document.querySelector(NEXT);
    const found = [];
    for (const e of document.querySelectorAll('button, a, [role=button], input[type=button], input[type=image]')) {
      if (!area(e)) continue;
      const l = label(e), t = e.textContent.trim();
      if (/найден|result|search|поиск|last|послед|новост|news/i.test(l)) continue;
      const s = /след|вперед|вперёд|next|forward/i.test(l) ? 100 : /^[›»→>▶]$/.test(t) ? 50 : 0;
      if (s) found.push([e, s + (img ? depth(e, img) : 0)]);
    }
    return found.sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || null;
  };
  const off = (e) => e.disabled || e.getAttribute('aria-disabled') === 'true' || /(^|[\\s_-])disabled($|\\s)/.test(e.getAttribute('class') || '');
  const keyOf = (e) => {
    if (e.tagName !== 'CANVAS') return e.currentSrc || e.src;
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'); x.drawImage(e, 0, 0, 64, 64);
    let h = 0; for (const v of x.getImageData(0, 0, 64, 64).data) h = (h * 31 + v) | 0;
    return 'canvas:' + h;
  };`;

const JS_STATE = `() => { ${HELPERS}
  const e = findImage();
  if (!e) return { error: 'no page image found' };
  const canvas = e.tagName === 'CANVAS';
  const n = findNext(e);
  return { key: keyOf(e), canvas, ready: canvas || (e.complete && e.naturalWidth > 0),
    w: canvas ? e.width : e.naturalWidth, h: canvas ? e.height : e.naturalHeight,
    next: n ? '<' + n.tagName.toLowerCase() + '> ' + label(n).slice(0, 80) : null, nextOff: n ? off(n) : null,
    host: location.hostname, title: document.title };
}`;

const JS_CLICK = `() => { ${HELPERS}
  const n = findNext(findImage());
  if (!n) return { end: 'no "next" button' };
  if (off(n)) return { end: '"next" button is disabled — last page' };
  n.click();
  return { clicked: true };
}`;

const JS_GRAB = `async () => { ${HELPERS}
  const e = findImage();
  if (!e) return { error: 'noviewer' };
  if (keyOf(e) !== __KEY__) return { error: 'picture changed while saving' };
  if (e.tagName === 'CANVAS') return { b64: e.toDataURL('image/jpeg', __QUALITY__).split(',', 2)[1], type: 'image/jpeg', w: e.width, h: e.height };
  const src = e.currentSrc || e.src;
  let r;
  try { r = await fetch(src, { credentials: new URL(src).origin === location.origin ? 'include' : 'same-origin', signal: AbortSignal.timeout(45000) }); }
  catch (x) { return { error: 'the page is not allowed to read the image (' + x.message + ') — this site needs its own adapter' }; }
  if (r.status === 403 || r.status === 429) return { error: 'guard' };
  if (!r.ok) return { error: 'HTTP ' + r.status };
  const blob = await r.blob();
  if (!blob.type.startsWith('image/')) return { error: 'guard' };
  const url = await new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = no; f.readAsDataURL(blob); });
  return { b64: url.slice(url.indexOf(',') + 1), type: blob.type.split(';')[0], w: e.naturalWidth, h: e.naturalHeight };
}`;

function create({ opts, browser }) {
  const { ev, log, sleep } = browser;
  const fill = (js) => js.replace('__IMAGE__', () => JSON.stringify(opts.image)).replace('__NEXT__', () => JSON.stringify(opts.next));
  let meta = null;
  const state = (pageId) => ev(fill(JS_STATE), pageId);

  return {
    sequential: true,
    async open(pageId) {
      const s = await state(pageId);
      if (s.error) throw new Error(s.error + ' — open the viewer or pass --image "<css>"');
      if (!s.next) throw new Error('no "next" button found — pass --next "<css>"');
      log(`Picture: ${s.w}x${s.h}${s.canvas ? ' (canvas)' : ''} | next button: ${s.next}`);
      if (s.canvas) log('WARNING: the viewer draws on a canvas, so only its on-screen resolution is saved. For full size the site needs its own adapter.');
      meta = s;
      return { name: 'page 1', key: s.key, index: 1, total: null };
    },
    lastIndex: () => null,
    async next(pageId, st) {
      const c = await ev(fill(JS_CLICK), pageId);
      if (c.end) return c;
      let prev = null;
      for (let t = 0; t < 60; t++) {
        await sleep(700);
        const s = await state(pageId).catch(() => null); // may be mid-navigation
        // same new picture twice in a row = finished loading
        if (s && s.ready && s.key !== st.key && s.key === prev) return { st: { name: `page ${st.index + 1}`, key: s.key, index: st.index + 1, total: null } };
        prev = s && s.ready ? s.key : null;
      }
      return { end: 'the picture did not change after pressing "next" (last page?)' };
    },
    async recover(pageId, st) {
      const s = await state(pageId);
      if (s.error) throw new Error(s.error);
      // numbering is positional: never guess where we are
      if (s.key !== st.key) throw Object.assign(new Error(`lost the position after page ${st.index} — put the viewer on the first unsaved page and rerun with --continue`), { fatal: true });
      return st;
    },
    async grab(pageId, st) {
      const r = await ev(fill(JS_GRAB).replace('__KEY__', () => JSON.stringify(st.key)).replace('__QUALITY__', String(opts.quality)), pageId);
      if (r.error) return r;
      return { buffer: Buffer.from(r.b64, 'base64'), type: r.type, info: `${r.w}x${r.h}` };
    },
    folderName: () => `${meta.title} (${meta.host})`,
  };
}

module.exports = { id: 'generic', title: 'универсальный режим', matchUrl: () => false, create };
