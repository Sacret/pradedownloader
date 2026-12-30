'use strict';
// gavo.arsvo.ru (ГАВО): ASP.NET viewer with DeepZoom tiles.
//
// Positioning uses GRID ROW clicks, never the file dropdown: a combo jump can
// leave the server-side image session on the previous file, and every tile then
// returns the OLD page's pixels. Hence the pixel fingerprints on each jump/flip.
// Stitching is split START -> BATCH (~20s) -> FINISH to stay under the
// daemon's ~60s evaluate limit.

const fs = require('fs');
const path = require('path');

const matchUrl = (url) => url.includes('gavo.arsvo.ru');

function create({ opts, browser }) {
const { ev, log, sleep, reload, navigate } = browser;
const LEVEL = opts.level, QUALITY = opts.quality, BASE_DIR = opts.gavoBase;

// ---------- names and folders ----------
// Folders are named "ГАВО ФИ331Оп4Д302 (церковь, село, годы)". An existing
// folder of the same case is reused; a new one gets no brackets: add them by hand.
function caseDir(prefix) {
  const m = prefix.match(/^И-0*(\d+)_0*(\d+)_0*(\d+)_/) ||
    prefix.match(/^(?:Ф\.)?И-?(\d+)\.?Оп\.?(\d+)\.?Д\.?(\d+)(?:\.Л)?$/);
  if (!m) return path.join(BASE_DIR, prefix);
  const name = `ГАВО ФИ${m[1]}Оп${m[2]}Д${m[3]}`;
  const found = fs.existsSync(BASE_DIR) &&
    fs.readdirSync(BASE_DIR).find(d => d === name || d.startsWith(name + ' ('));
  return path.join(BASE_DIR, found || name);
}
// Site names include both "И331Оп4Д302_0000.jpg" and dotted names such as
// "Ф.И-18.Оп.1.Д.195.Л.0788.jpg". Preserve the stem and padding for jumps.
const parseName = (n) => { const m = String(n).match(/^(.*[._])(\d+)\.jpe?g$/i); return m ? { stem: m[1], num: parseInt(m[2], 10), width: m[2].length } : null; };
const coverMatch = (n) => String(n || '').match(/^(.*\.00_Обложка)(\d*)\.jpe?g$/i);
const indexFromName = (n) => { const c = coverMatch(n); if (c) return Number(c[2] || 0); const p = parseName(n); return p ? p.num : null; };
let coverStem = null;
const wantNameOf = (n, idx) => {
  if (coverStem && idx < 2) return coverStem + (idx || '') + '.jpg';
  const p = parseName(n) || { stem: 'дело_', width: 4 };
  return p.stem + String(idx).padStart(p.width, '0') + '.jpg';
};

// ---------- in-page snippets ----------
const JS_STATE = `async () => {
  const P = 'MainPlaceHolder__storageViewerControl_';
  const gv = (s) => { const e = document.getElementById(P + 'DeepZoomImageViewer_h_' + s); return e ? e.value : null; };
  const nameEl = document.getElementById(P + 'FilesDropDownList_I');
  const btn = document.getElementById(P + 'ForwardBtn');
  const cnt = (document.body.textContent.match(/Количество файлов:\\s*(\\d+)/) || [])[1];
  return { fileId: gv('fileId'), width: +gv('width'), height: +gv('height'),
           fileName: nameEl && nameEl.value || null, hasForward: !!btn, total: cnt ? +cnt : null };
}`;

const JS_GRID_EXISTS = `() => !!document.querySelector('#MainPlaceHolder__storageFilesGridControl__gStorageFiles a[href*="_bShowViewer"]')`;

// First file name of the collection (grid row 1) — its index is the
// numbering base: 0 for cases ("..._0000.jpg"), 1 for opis sheets ("Л.000001.jpg").
const JS_GRID_FIRST = `() => {
  const grid = document.querySelector('#MainPlaceHolder__storageFilesGridControl__gStorageFiles');
  if (!grid) return null;
  for (const td of grid.querySelectorAll('td')) {
    const t = td.textContent.trim();
    if (/^[^\\n]+\\.jpe?g$/i.test(t)) return t;
  }
  return null;
}`;

const JS_GET_ITEM_ID = `() => { const q = new URLSearchParams(location.search); return q.get('ItemId') || q.get('NodeId') || null; }`;

// Fingerprint of the IMAGE a fileId points to: one mid-level tile, hashed
// over DECODED pixels (the server re-encodes JPEG tiles per request, so raw
// bytes differ between fetches of the same page — pixels do not). Used to
// prove that fileId actually moved to different content.
const JS_FP = `async () => {
  const P = 'MainPlaceHolder__storageViewerControl_';
  const gv = (s) => { const e = document.getElementById(P + 'DeepZoomImageViewer_h_' + s); return e ? e.value : null; };
  const fileId = __FILEID__;
  if (!fileId) return { error: 'nofileid' };
  const W = +gv('width') || 2048, H = +gv('height') || 2048;
  const ts = +gv('tileSize') || 800, ov = +gv('tileOverlap') || 0;
  const maxL = Math.ceil(Math.log2(Math.max(W, H)));
  const L = Math.max(0, maxL - 3);
  const r = await fetch('/Pages/ImageFile.ashx?level=' + L + '&x=0&y=0&tileSize=' + ts + '&tileOverlap=' + ov +
    '&id=' + fileId + '&page=0&rotation=0&searchtext=', { credentials: 'include', signal: AbortSignal.timeout(12000) });
  if (!r.ok) return { error: 'HTTP ' + r.status };
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('image')) return { error: 'WAF' };
  const bmp = await createImageBitmap(await r.blob());
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const cx = c.getContext('2d');
  cx.drawImage(bmp, 0, 0);
  bmp.close();
  const d = cx.getImageData(0, 0, c.width, c.height).data;
  let h = 0;
  for (let i = 0; i < d.length; i += 101) h = (h * 31 + d[i]) | 0;
  return { fp: d.length + ':' + h };
}`;

const JS_CLICK_FIRST_VIEWER = `async () => {
  const link = document.querySelector('#MainPlaceHolder__storageFilesGridControl__gStorageFiles a[href*="_bShowViewer"]');
  if (!link) return { opened: false, error: 'no Показать файл link on this page' };
  // NB: never call __doPostBack directly — evaluated code is strict mode and
  // ASP.NET's __doPostBack touches arguments.callee.caller (TypeError).
  link.click();
  const P = 'MainPlaceHolder__storageViewerControl_DeepZoomImageViewer_h_fileId';
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    const v = document.getElementById(P);
    if (v && v.value) return { opened: true, fileId: v.value };
    await new Promise(r => setTimeout(r, 200));
  }
  return { opened: false, error: 'viewer did not open in 30s' };
}`;

// Open a file by clicking its GRID ROW "Показать файл" link (full postback —
// reliably switches the SERVER-side image session, unlike the combo whose
// async postback can be dropped while the client panel still updates).
// Flips the grid pager forward if the row is on a later page.
const JS_GRID_JUMP = `async () => {
  const want = __WANTNAME__;
  const gridSel = '#MainPlaceHolder__storageFilesGridControl__gStorageFiles';
  const P = 'MainPlaceHolder__storageViewerControl_DeepZoomImageViewer_h_fileId';
  const PN = 'MainPlaceHolder__storageViewerControl_FilesDropDownList_I';
  const cur = () => {
    const v = document.getElementById(P);
    const nm = document.getElementById(PN);
    return { fileId: v && v.value ? v.value : null, fileName: nm && nm.value ? nm.value : null };
  };
  const findRow = () => {
    const grid = document.querySelector(gridSel);
    if (!grid) return null;
    for (const tr of grid.querySelectorAll('tr')) {
      if ([...tr.querySelectorAll('td')].some(td => td.textContent.trim() === want)) return tr;
    }
    return null;
  };
  const row = findRow();
  if (row) {
    const a = row.querySelector('a[href*="_bShowViewer"]');
    if (!a) return { opened: false, error: 'no Показать файл link in row' };
    const before = cur().fileId;
    a.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const s = cur();
      if (s.fileId && s.fileName === want && (!before || s.fileId !== before))
        return { opened: true, fileId: s.fileId };
      await new Promise(r => setTimeout(r, 300));
    }
    return { opened: false, error: 'grid row click did not switch the viewer in 30s' };
  }
  const grid = document.querySelector(gridSel);
  const names = grid ? [...grid.querySelectorAll('td')].map(td => td.textContent.trim()) : [];
  const number = name => { const m = name.match(/[._](\\d+)\\.jpe?g$/i); return m ? +m[1] : null; };
  const target = number(want);
  const nums = names.map(number).filter(n => n !== null);
  if (target === null || !nums.length) return { opened: false, error: 'cannot determine file numbers in the list' };
  const min = Math.min(...nums), max = Math.max(...nums);
  if (target >= min && target <= max) return { opened: false, error: 'file not found in list: ' + want };
  const direction = target < min ? 'Back' : 'Forward';
  const button = document.getElementById('MainPlaceHolder__pagingControl__b' + direction);
  const page = document.getElementById('MainPlaceHolder__pagingControl__tbCurrentPage');
  if (!button || button.disabled) return { opened: false, error: 'no list page ' + direction.toLowerCase() + ' for ' + want };
  const beforePage = page && page.value;
  const beforeFirst = names.find(n => /\\.jpe?g$/i.test(n));
  button.click();
  return { paging: true, beforePage, beforeFirst };

}`;

const JS_STITCH_START = `() => {
  const P = 'MainPlaceHolder__storageViewerControl_';
  const gv = (s) => document.getElementById(P + 'DeepZoomImageViewer_h_' + s).value;
  const fileId = gv('fileId');
  if (!fileId) return { error: 'noviewer' };
  const W = +gv('width'), H = +gv('height');
  const ts = +gv('tileSize') || 800, ov = +gv('tileOverlap') || 0;
  const fileName = document.getElementById(P + 'FilesDropDownList_I').value;
  const maxL = Math.ceil(Math.log2(Math.max(W, H)));
  const L = Math.min(__LEVEL__, maxL);
  const wL = Math.ceil(W / Math.pow(2, maxL - L));
  const hL = Math.ceil(H / Math.pow(2, maxL - L));
  const cols = Math.ceil(wL / ts), rows = Math.ceil(hL / ts);
  const origin = (i) => (i === 0 ? 0 : i * ts - ov);
  const jobs = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) jobs.push([x, y]);
  const cv = document.createElement('canvas');
  cv.width = wL; cv.height = hL;
  const cnt = (document.body.textContent.match(/Количество файлов:\\s*(\\d+)/) || [])[1];
  window.__gavoStitch = {
    cv, ctx: cv.getContext('2d'), jobs, idx: 0, fails: [], guard: false, origin,
    tileUrl: (x, y) => '/Pages/ImageFile.ashx?level=' + L + '&x=' + x + '&y=' + y +
      '&tileSize=' + ts + '&tileOverlap=' + ov + '&id=' + fileId + '&page=0&rotation=0&searchtext=',
    meta: { fileName, fileId, W, H, level: L, w: wL, h: hL, tiles: jobs.length, total: cnt ? +cnt : null },
  };
  return window.__gavoStitch.meta;
}`
  .replace(/__LEVEL__/g, JSON.stringify(LEVEL));

// One call = ~20s of tile work plus at most one in-flight tile (12s abort
// cap, 2 tries), so a single eval never approaches the daemon's ~60s limit.
const JS_STITCH_BATCH = `async () => {
  const S = window.__gavoStitch;
  if (!S) return { error: 'nostitch' };
  const t0 = Date.now();
  while (S.idx < S.jobs.length && !S.guard && Date.now() - t0 < 20000) {
    const [x, y] = S.jobs[S.idx++];
    for (let a = 0; a < 2; a++) {
      if (S.guard) break;
      try {
        const r = await fetch(S.tileUrl(x, y), { credentials: 'include', signal: AbortSignal.timeout(12000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const ct = r.headers.get('content-type') || '';
        if (!ct.includes('image')) { S.guard = true; break; } // WAF: "Запрос не с сайта"
        const bmp = await createImageBitmap(await r.blob());
        S.ctx.drawImage(bmp, S.origin(x), S.origin(y));
        bmp.close();
        break;
      } catch (e) {
        if (a === 1) S.fails.push(x + ',' + y + ' ' + e.message);
        else await new Promise(rr => setTimeout(rr, 400));
      }
    }
  }
  return { done: S.idx, total: S.jobs.length, guard: S.guard, fails: S.fails.slice(0, 8) };
}`;

const JS_STITCH_FINISH = `() => {
  const S = window.__gavoStitch;
  if (!S) return { error: 'nostitch' };
  if (S.idx < S.jobs.length) return { error: 'incomplete', done: S.idx, total: S.jobs.length };
  if (S.guard) { window.__gavoStitch = null; return { error: 'guard', fileName: S.meta.fileName }; }
  if (S.fails.length) { window.__gavoStitch = null; return { error: 'tiles failed', fails: S.fails.slice(0, 8), fileName: S.meta.fileName }; }
  const b64 = S.cv.toDataURL('image/jpeg', __QUALITY__).split(',', 2)[1];
  window.__gavoStitch = null;
  return Object.assign({ b64 }, S.meta);
}`
  .replace(/__QUALITY__/g, JSON.stringify(QUALITY));

// Trigger only — the 3×30s in-page wait could outlive the daemon's ~60s
// evaluate limit; flipNext polls the state from Node instead.
const JS_NEXT_TRIG = `() => {
  const P = 'MainPlaceHolder__storageViewerControl_';
  const prm = window.Sys && Sys.WebForms ? Sys.WebForms.PageRequestManager.getInstance() : null;
  const busy = () => (prm ? prm.get_isInAsyncPostBack() : false);
  const cur = () => document.getElementById(P + 'DeepZoomImageViewer_h_fileId').value;
  const btn = document.getElementById(P + 'ForwardBtn');
  if (!btn) return { advanced: false, error: 'no ForwardBtn' };
  const before = cur();
  if (busy()) { try { prm.abortPostBack(); } catch (e) {} }
  btn.click();
  return { clicked: true, before };
}`;

// ---------- recovery helpers ----------
async function getState(pageId) { return ev(JS_STATE, pageId); }

// Fingerprint a fileId's pixels; throws on WAF/HTTP errors.
async function fileFp(pageId, fileId) {
  const r = await ev(JS_FP.replace(/__FILEID__/g, JSON.stringify(fileId)), pageId);
  if (r && r.error) throw new Error('fingerprint: ' + r.error);
  return r.fp;
}

// Open a file via its grid row and verify the pixels actually switched:
// when the server-side image session fails to advance, every tile fetch
// still returns the previous file and a stitch would save the wrong page
// under the new name (this is how 010 got the cover's pixels in Д304).
async function gridJump(pageId, fileName) {
  const st0 = await getState(pageId).catch(() => ({}));
  if (st0.fileName === fileName && st0.fileId) return { opened: true, fileId: st0.fileId };
  const fpBefore = st0.fileId ? await fileFp(pageId, st0.fileId).catch(() => null) : null;
  let open;
  for (let pages = 0; pages < 1000; pages++) {
    open = await ev(JS_GRID_JUMP.replace(/__WANTNAME__/g, JSON.stringify(fileName)), pageId);
    if (!open.paging) break;
    let changed = false;
    for (let t = 0; t < 30; t++) {
      await sleep(1000);
      const first = await ev(JS_GRID_FIRST, pageId).catch(() => null);
      if (first && first !== open.beforeFirst) { changed = true; break; }
    }
    if (!changed) return { opened: false, error: 'file list page did not change' };
  }
  if (!open || !open.opened) return open && !open.paging ? open : { opened: false, error: 'too many file list pages' };
  // the in-page wait can pass while the panel is still settling — do not
  // trust it until the viewer really parks on the wanted file
  let s = null;
  for (let t = 0; t < 20; t++) {
    await sleep(1500);
    const s2 = await getState(pageId).catch(() => null);
    if (s2 && s2.fileId && s2.fileName === fileName) { s = s2; break; }
  }
  if (!s) return { opened: false, error: 'viewer did not settle on ' + fileName + ' after grid jump' };
  const fpAfter = await fileFp(pageId, s.fileId).catch(() => null);
  if (fpBefore && fpAfter && fpAfter === fpBefore) {
    return { opened: false, error: 'grid jump landed on the same image (server session did not switch)' };
  }
  return { opened: true, fileId: s.fileId };
}

// One ForwardBtn click, then poll until the fileId changes.
async function flipNext(pageId) {
  const trig = await ev(JS_NEXT_TRIG, pageId);
  if (!trig.clicked) return trig;
  for (let t = 0; t < 40; t++) {
    await sleep(1500);
    try {
      const s = await getState(pageId);
      if (s.fileId && s.fileId !== trig.before) return { advanced: true, fileName: s.fileName, fileId: s.fileId };
    } catch (_) { /* mid-postback */ }
  }
  return { advanced: false, error: 'ForwardBtn did not advance in 60s' };
}

// Stitch the current page in chunked evals: setup -> tile batches -> encode.
async function stitch(pageId) {
  const start = await ev(JS_STITCH_START, pageId);
  if (start && start.error) return start;
  let last = null;
  while (!last || (last.done < last.total && !last.guard)) {
    last = await ev(JS_STITCH_BATCH, pageId);
    if (!last || last.error) return { error: (last && last.error) || 'batch failed' };
    if (last.guard) return { error: 'guard', fileName: start.fileName };
    if (last.fails && last.fails.length) return { error: 'tiles failed', fails: last.fails, fileName: start.fileName };
  }
  return ev(JS_STITCH_FINISH, pageId);
}

// make sure the viewer is open (click first row; navigate back to the list if
// a reload bounced the tab elsewhere), viewer parked on the first file
async function openViewerAtFirst(pageId, st) {
  if (st.fileId) return st;
  let hasGrid = await ev(JS_GRID_EXISTS, pageId);
  if (!hasGrid) {
    const id = await ev(JS_GET_ITEM_ID, pageId);
    if (!id) throw new Error('no Показать файл grid here and no ItemId in URL — open the file list manually');
    log(`Navigating back to the file list (ItemId ${id})...`);
    navigate(pageId, `https://gavo.arsvo.ru/Pages/StorageFiles/StorageFilesList.aspx?ItemId=${id}&ItemType=5`);
    hasGrid = false;
    for (let t = 0; t < 40; t++) {
      await sleep(1000);
      if (await ev(JS_GRID_EXISTS, pageId).catch(() => false)) { hasGrid = true; break; }
    }
    if (!hasGrid) throw new Error('file list did not load');
  }
  const open = await ev(JS_CLICK_FIRST_VIEWER, pageId);
  if (!open.opened) throw new Error(open.error || 'could not open viewer');
  return getState(pageId);
}

// after a WAF block or navigation loss: reload, reopen viewer, jump to wantIdx
async function ensureViewer(pageId, wantIdx) {
  log('Reloading tab...');
  reload(pageId);
  let st = null;
  for (let t = 0; t < 40; t++) {
    await sleep(1000);
    try {
      const s = await getState(pageId);
      if (s && typeof s.hasForward === 'boolean') { st = s; break; }
    } catch (_) { /* page mid-reload */ }
  }
  if (!st) throw new Error('tab did not recover after reload');
  st = await openViewerAtFirst(pageId, st);
  const gridName = await ev(JS_GRID_FIRST, pageId).catch(() => null);
  const wantName = wantNameOf(parseName(st.fileName) ? st.fileName : gridName, wantIdx);
  if (indexFromName(st.fileName) !== wantIdx) {
    let open = await gridJump(pageId, wantName);
    if (!open.opened && /same image/.test(open.error || '')) {
      log('Grid jump rejected after recovery — reloading and retrying...');
      reload(pageId);
      for (let t = 0; t < 30; t++) { await sleep(1000); if (await ev(JS_GRID_EXISTS, pageId).catch(() => false)) break; }
      open = await gridJump(pageId, wantName);
    }
    if (!open.opened) throw new Error(open.error || `could not jump to ${wantName}`);
  }
  const fin = await getState(pageId);
  if (indexFromName(fin.fileName) !== wantIdx) {
    throw new Error(`after jump viewer is on ${fin.fileName}, wanted ${wantName}`);
  }
  return fin;
}

// ---------- adapter interface ----------
let gridFirst = null, lastFp = null;
const wrap = (s) => ({ name: s.fileName, key: s.fileName, index: indexFromName(s.fileName), total: s.total, fileId: s.fileId });
const remember = async (pageId, s) => { lastFp = await fileFp(pageId, s.fileId).catch(() => null); return wrap(s); };

async function open(pageId) {
  let s = await getState(pageId);
  if (!s.fileId) {
    log('Viewer not open — clicking the first Показать файл row...');
    s = await openViewerAtFirst(pageId, s);
  }
  if (!s.fileId) throw new Error('Viewer is not open. Open any file via "Показать файл" and rerun.');
  gridFirst = await ev(JS_GRID_FIRST, pageId).catch(() => null);
  const c = coverMatch(gridFirst);
  if (c) coverStem = c[1];
  return remember(pageId, s);
}

async function jump(pageId, wantName) {
  let r = await gridJump(pageId, wantName);
  if (!r.opened) {
    if (/same image/.test(r.error || '')) {
      log('Grid jump rejected (server session did not switch) — reloading and retrying...');
      reload(pageId);
      for (let t = 0; t < 30; t++) { await sleep(1000); if (await ev(JS_GRID_EXISTS, pageId).catch(() => false)) break; }
    } else log(`Grid jump: ${r.error} — retrying...`);
    r = await gridJump(pageId, wantName);
  }
  const s = await getState(pageId);
  // never start off-position: a flip from a wrong page would skip an unsaved one
  if (!r.opened || s.fileName !== wantName) throw new Error(r.error || `viewer is on ${s.fileName}, wanted ${wantName}`);
  return remember(pageId, s);
}

return {
  open,
  // sheet numbers of cover-based collections have gaps, so their end is unknown
  lastIndex: (st) => {
    const base = indexFromName(gridFirst);
    return coverStem || base === null || !st.total ? null : base + st.total - 1;
  },
  first: async (pageId, st) => {
    if (!gridFirst) throw new Error('Cannot find the first file in the current table');
    return st.name === gridFirst ? st : jump(pageId, gridFirst);
  },
  goTo: async (pageId, idx, st) => {
    if (st.index === idx) return st;
    const template = parseName(st.name) ? st.name : gridFirst;
    if (!parseName(template) && !(coverStem && idx < 2)) throw new Error('Cannot determine file name format from viewer or file list');
    return jump(pageId, wantNameOf(template, idx));
  },
  recover: async (pageId, st) => remember(pageId, await ensureViewer(pageId, st.index)),
  next: async (pageId, st) => {
    const n = await flipNext(pageId);
    if (!n || (!n.advanced && !n.error)) throw new Error('empty result from page flip — retrying');
    if (!n.advanced) return { end: n.error };
    // a flip that leaves the image on the previous page would save one page's
    // pixels under the next name
    const fp = await fileFp(pageId, n.fileId).catch(() => null);
    if (fp && lastFp && fp === lastFp) {
      throw Object.assign(new Error(`flip desync: ${n.fileName} shows the same image as the previous page`), { at: wrap({ ...n, total: st.total }) });
    }
    if (fp) lastFp = fp;
    return { st: wrap({ ...n, total: st.total }) };
  },
  grab: async (pageId) => {
    const r = await stitch(pageId);
    if (!r || r.error) return { error: r && r.error || 'empty result', detail: r && r.fails };
    if (typeof r.b64 !== 'string' || !r.b64.length) return { error: 'no image data' };
    return { buffer: Buffer.from(r.b64, 'base64'), info: `${r.w}x${r.h} L${r.level}  ${r.tiles} tiles` };
  },
  outDir: (st) => {
    const pn = parseName(st.name), cover = coverMatch(st.name);
    return caseDir(cover ? cover[1].replace(/\.00_Обложка$/i, '') + '.Л' : pn ? pn.stem.replace(/[._]+$/, '') : 'дело');
  },
};
}

module.exports = {
  id: 'gavo', title: 'ГАВО (gavo.arsvo.ru)', matchUrl,
  prefer: (url) => url.includes('StorageFilesList.aspx'),
  create,
};
