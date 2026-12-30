#!/usr/bin/env node
/**
 * archive_download.js — saves scanned pages from an archive's online viewer
 * that is open in Yandex Browser: grab the page, flip, repeat.
 *
 * lib/browser.js    connection to the browser (chrome-devtools CLI daemon)
 * adapters/*.js     what differs between sites: open / goTo / next / grab / recover
 * this file         options, choice of the tab, folders, main loop, retries
 *
 * Run with --help for options.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const browser = require('./lib/browser');
const { log, sleep, ev } = browser;

const ADAPTERS = [require('./adapters/gavo'), require('./adapters/viewerjs'), require('./adapters/generic')];

const HELP = `Usage: node archive_download.js [options]

Open the document in Yandex Browser first. Known sites (gavo.arsvo.ru, *.kaisa.ru)
are found by themselves; for any other site point at the tab with --tab.

  --tab <text|id>     tab to use: part of its URL or title, or its id
  --adapter <name>    ${ADAPTERS.map(a => a.id).join(' | ')} (default: detected)
  --continue          start from the page the viewer is on now (default: first page)
  --pages <ranges>    page numbers to save, inclusive (e.g. "7-533, 770-909")
  --out <dir>         output folder (default: named after the document)
  --max-pages <n>     stop after n pages (default: all)
  --delay <ms>        pause between pages (default 800)
  --guard-wait <s>    cooldown after the site blocks requests (default 240)
  --max-guards <n>    cooldowns per page before giving up (default 6)
  --connect-wait <s>  how long to wait for remote debugging to be enabled (default 300)

 gavo:
  --level <n>         DeepZoom level cap, higher = larger image (default 11)
  --quality <q>       JPEG quality 0..1 (default 0.92; also for canvas viewers)

 generic:
  --next <css>        "next page" button, when it is not found by itself
  --image <css>       page picture, when it is not found by itself`;

// ---------- options ----------
function parseArgs(argv) {
  const flags = ['continue', 'help'];
  const valued = ['tab', 'adapter', 'pages', 'out', 'max-pages', 'delay', 'guard-wait', 'max-guards',
    'connect-wait', 'level', 'quality', 'next', 'image'];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i] === '-h' ? 'help' : argv[i].replace(/^--/, '');
    if (argv[i] !== '-h' && !argv[i].startsWith('--')) throw new Error(`Unexpected argument: ${argv[i]}`);
    if (flags.includes(name)) o[name] = true;
    else if (!valued.includes(name)) throw new Error(`Unknown option: --${name}`);
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`--${name} requires a value`);
    else o[name] = argv[++i];
  }
  const num = (name, def) => {
    const v = o[name] === undefined ? def : Number(o[name]);
    if (!Number.isFinite(v) || v < 0) throw new Error(`--${name} must be a number`);
    return v;
  };
  return {
    help: o.help, tab: o.tab || null, adapter: o.adapter || null, continue: !!o.continue,
    ranges: parseRanges(o.pages), out: o.out || null,
    maxPages: num('max-pages', 0), delay: num('delay', 800), guardWait: num('guard-wait', 240),
    maxGuards: num('max-guards', 6), connectWait: num('connect-wait', 300),
    level: num('level', 11), quality: num('quality', 0.92), next: o.next || null, image: o.image || null,
    ...loadFolders(),
  };
}

// Personal folders live in config.local.json (not in git), see config.example.json
function loadFolders() {
  const file = path.join(__dirname, 'config.local.json');
  let c = {};
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${e.message}`); }
  const dir = (v) => path.resolve(v.replace(/^~(?=\/|$)/, os.homedir()));
  const base = dir(c.base || '~/Downloads/Архивы');
  return { base, gavoBase: c.gavoBase ? dir(c.gavoBase) : base };
}

function parseRanges(value) {
  if (value === undefined) return null;
  const ranges = value.split(',').map(part => {
    const m = part.trim().match(/^(\d+)(?:\s*[-–—]\s*(\d+))?$/);
    const start = m && Number(m[1]), end = m && Number(m[2] ?? m[1]);
    if (!m || !Number.isSafeInteger(end) || start > end) throw new Error(`Invalid --pages range: ${part.trim()}`);
    return [start, end];
  }).sort((a, b) => a[0] - b[0]);
  return ranges.reduce((merged, range) => {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
    return merged;
  }, []);
}

// ---------- tab and adapter ----------
async function findTab(opts, fixed) {
  const tabs = await browser.connectAndList();
  const byUrl = (t) => ADAPTERS.find(a => a.matchUrl(t.url || ''));
  // reconnect in the middle of a run: the same document, not just the same site
  if (fixed) {
    const same = tabs.filter(t => t.url === fixed.url);
    const t = same.find(x => String(x.id) === String(fixed.id)) || same[0];
    if (!t) throw new Error('the document tab is no longer open');
    return { id: Number(t.id), url: t.url };
  }
  const wanted = opts.adapter && ADAPTERS.find(a => a.id === opts.adapter);
  if (opts.adapter && !wanted) throw new Error(`Unknown --adapter: ${opts.adapter}`);

  let found;
  if (opts.tab) {
    const q = opts.tab.toLowerCase();
    found = tabs.filter(t => String(t.id) === q);
    if (!found.length) found = tabs.filter(t => `${t.url} ${t.title}`.toLowerCase().includes(q));
    if (!found.length) throw new Error(`No open tab matches --tab "${opts.tab}"`);
  } else {
    found = tabs.filter(t => (wanted && wanted.id !== 'generic' ? wanted.matchUrl(t.url || '') : byUrl(t)));
    if (!found.length) throw new Error('No tab of a known archive site is open. Open the document, or pass --tab "<part of its URL>".');
  }
  if (found.length > 1) {
    const preferred = found.filter(t => { const a = byUrl(t); return a && a.prefer && a.prefer(t.url); });
    const selected = found.filter(t => t.selected);
    found = preferred.length === 1 ? preferred : selected.length === 1 ? selected : found;
  }
  if (found.length > 1) {
    throw new Error('Several tabs match, choose one with --tab <id>:\n' +
      found.map(t => `  ${t.id}: ${(t.title || '').slice(0, 60)} ${t.url}`).join('\n'));
  }
  const tab = { id: Number(found[0].id), url: found[0].url };
  let adapter = wanted || byUrl(tab);
  for (const a of ADAPTERS) {
    if (!adapter && a.detect && await ev(a.detect, tab.id)) adapter = a;
  }
  adapter = adapter || ADAPTERS.find(a => a.id === 'generic');
  log(`Tab #${tab.id}: ${(found[0].title || '').slice(0, 50)} | ${adapter.title}`);
  return { ...tab, adapter };
}

// ---------- files ----------
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/tiff': 'tif' };
const pad3 = (i) => String(i).padStart(3, '0');
const safeName = (s) => s.replace(/[\/\\:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 110) || 'document';

function savedPages(dir) {
  const saved = new Map();
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(/^(\d{3,})\.(?:jpg|png|webp|gif|tif)$/);
    if (m) saved.set(Number(m[1]), path.join(dir, f));
  }
  return saved;
}

// Resuming into a folder of ANOTHER scan would silently skip its pages.
function checkSource(dir, source, hasFiles) {
  const file = path.join(dir, 'source.json');
  if (fs.existsSync(file)) {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (old.scan !== source.scan || old.total !== source.total) {
      throw new Error(`${dir} holds another document (${old.scan}, ${old.total} pages) — choose another --out`);
    }
  } else if (hasFiles) {
    throw new Error(`${dir} already has pages of an unknown document — choose another --out`);
  } else fs.writeFileSync(file, JSON.stringify(source, null, 2) + '\n');
}

function lock() {
  // shared with gavo_download.js: two drivers on one browser = chaos
  const file = path.join(os.tmpdir(), 'gavo-download.lock');
  let pid = 0;
  try { pid = parseInt(fs.readFileSync(file, 'utf8'), 10); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (pid) {
    let alive = true;
    try { process.kill(pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
    if (alive) throw new Error(`another run is active (pid ${pid}) — stop it first`);
  }
  fs.writeFileSync(file, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(file); } catch (_) {} });
}

// ---------- main ----------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  browser.configure(opts);
  lock();
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { log(`${sig} — stopping. Rerun to resume.`); process.exit(130); });
  }

  let tab = await findTab(opts);
  const site = tab.adapter.create({ opts, browser });
  let st = await site.open(tab.id);
  log(`Viewer ready: ${st.name}${st.total ? ` | total: ${st.total}` : ''}`);

  const outDir = opts.out ? path.resolve(opts.out)
    : site.outDir ? site.outDir(st) : path.join(opts.base, safeName(site.folderName()));
  fs.mkdirSync(outDir, { recursive: true });
  const saved = savedPages(outDir);
  if (site.source) checkSource(outDir, site.source(st), saved.size > 0);
  log(`Saving to: ${outDir}`);

  const ranges = opts.ranges;
  const inRanges = (n) => !ranges || ranges.some(([a, b]) => n >= a && n <= b);
  const last = Math.min(site.lastIndex(st) ?? Infinity, ranges ? ranges[ranges.length - 1][1] : Infinity);
  // first page >= from that is requested and not on disk yet; null = none
  const nextUnsaved = (from) => {
    for (const [a, b] of ranges || [[from, last]]) {
      for (let n = Math.max(a, from); n <= Math.min(b, last); n++) if (!saved.has(n)) return n;
    }
    return null;
  };

  // --- starting position
  if (site.sequential) {
    if (saved.size && !opts.continue) {
      throw new Error(`${outDir} already has pages. Put the viewer on the last saved page (or the one after it) and rerun with --continue, or choose another --out.`);
    }
    if (saved.size) {
      const top = Math.max(...saved.keys());
      const r = await site.grab(tab.id, st);
      if (r.error) throw new Error(r.error);
      st.index = r.buffer.equals(fs.readFileSync(saved.get(top))) ? top : top + 1;
      log(`Current page is number ${st.index}.`);
    }
  } else if (site.randomAccess || ranges) {
    const want = nextUnsaved(opts.continue ? st.index : site.randomAccess ? 1 : 0);
    if (want === null) { log('All pages already saved — nothing to do.'); return; }
    st = await site.goTo(tab.id, want, st);
  } else if (!opts.continue) {
    st = await site.first(tab.id, st);
  }

  const startKey = st.key, startIndex = st.index ?? 0;
  let written = 0, skipped = 0, done = 0, failures = 0, grabTries = 0, guards = 0;
  let prevBuffer = null, complete = true;
  const stop = (why, ok = true) => { log(why); complete = ok; };

  while (true) {
    try {
      const n = st.index ?? startIndex + done;
      if (inRanges(n)) {
        if (saved.has(n)) { skipped++; log(`[${pad3(n)}] exists — skipped`); }
        else {
          const t0 = Date.now();
          const r = await site.grab(tab.id, st);
          if (r.error === 'guard') {
            if (++guards > opts.maxGuards) { stop(`The site still blocks requests after ${opts.maxGuards} cooldowns — rerun later.`, false); break; }
            log(`The site blocked the request on ${st.name} — cooling down ${opts.guardWait}s (${guards}/${opts.maxGuards})...`);
            await sleep(opts.guardWait * 1000);
            st = await site.recover(tab.id, st);
            continue;
          }
          // byte-identical neighbours = a placeholder or a page that did not switch
          const error = r.error || (prevBuffer && prevBuffer.equals(r.buffer) ? 'same image as the previous page' : null);
          if (error) {
            if (++grabTries > 3) { stop(`ERROR on ${st.name}: ${error} — giving up.`, false); break; }
            log(`ERROR on ${st.name}: ${error} ${r.detail ? JSON.stringify(r.detail) : ''} — retrying (${grabTries}/3)...`);
            await sleep(error === 'noviewer' ? 0 : 5000);
            st = await site.recover(tab.id, st);
            continue;
          }
          guards = grabTries = 0;
          const file = path.join(outDir, `${pad3(n)}.${EXT[r.type || 'image/jpeg'] || 'jpg'}`);
          fs.writeFileSync(file + '.part', r.buffer); // an interrupted write must not look like a saved page
          fs.renameSync(file + '.part', file);
          saved.set(n, file);
          prevBuffer = r.buffer;
          written++;
          log(`[${pad3(n)}] ${path.basename(file)}  ${r.info}  ${(r.buffer.length / 1e6).toFixed(2)} MB  ${Math.round((Date.now() - t0) / 1000)}s`);
        }
        done++;
      }

      if (n >= last) { stop(ranges ? 'Selected pages complete.' : `All ${st.total} pages done.`); break; }
      if (opts.maxPages && done >= opts.maxPages) { stop(`--max-pages ${opts.maxPages} reached.`); break; }
      await sleep(opts.delay);

      if (site.randomAccess) {
        const want = nextUnsaved(n + 1);
        if (want === null) { stop('No unsaved pages left.'); break; }
        st = await site.goTo(tab.id, want, st);
      } else if (ranges && !site.sequential && !inRanges(n + 1)) {
        const want = ranges.find(([a]) => a > n)[0];
        log(`Opening next range at ${pad3(want)}...`);
        st = await site.goTo(tab.id, want, st);
      } else {
        const nx = await site.next(tab.id, st);
        if (nx.end) { stop(`Stop: ${nx.end}`); break; }
        st = nx.st;
        if (st.key === startKey) { stop('Wrapped around to the first page — done.'); break; }
      }
      failures = 0;
    } catch (e) {
      if (e.at) st = e.at; // the viewer has already moved on
      let err = e;
      while (true) {
        if (err.fatal) throw err;
        if (++failures > 5) throw new Error(`too many consecutive failures (${err.message.slice(0, 120)}). Rerun to resume.`);
        log(`Failed: ${err.message.slice(0, 120)} — recovering, attempt ${failures}/5...`);
        try {
          if (!(await ev('() => 1', tab.id).catch(() => null))) {
            log('Connection to the tab lost — reattaching...');
            tab = { ...tab, ...(await findTab(opts, tab)) };
          }
          const blocked = /did not switch|did not advance|guard|WAF|tiles failed/i.test(err.message);
          if (blocked) log(`Cooling down ${opts.guardWait}s...`);
          await sleep(blocked ? opts.guardWait * 1000 : 3000);
          st = await site.recover(tab.id, st);
          log(`Recovered at ${st.name} — continuing.`);
          break;
        } catch (e2) { err = e2; }
      }
    }
  }

  log(`Finished. Saved: ${written}, skipped (already existed): ${skipped}. Folder: ${outDir}`);
  if (!complete) process.exitCode = 1;
}

process.on('exit', browser.cleanup);
main().catch((e) => { console.error('FATAL:', e.message); process.exitCode = 1; });
