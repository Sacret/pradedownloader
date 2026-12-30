'use strict';
// Attaches the `chrome-devtools` CLI daemon to the running Yandex Browser and
// evaluates scripts in its tabs. Knows nothing about particular sites.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-dl-'));
let CONNECT_WAIT = 300;
const CLI_TIMEOUT = 300000; // 5 min per CLI call
const ACTIVE_PORT_FILE = path.join(os.homedir(), 'Library/Application Support/Yandex/YandexBrowser/DevToolsActivePort');

// ---------- chrome-devtools CLI plumbing ----------
function log(...a) { console.log(new Date().toTimeString().slice(0, 8), ...a); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// stderr minus the CLI's "Update available" nag
const cleanErr = (s) => String(s || '').split('\n')
  .filter(l => l.trim() && !/Update available|npm install -g chrome-devtools-mcp/.test(l)).join(' ').trim();

function cli(args, timeout = CLI_TIMEOUT) {
  const res = spawnSync('chrome-devtools', args, { encoding: 'utf8', timeout });
  if (res.error) throw new Error('chrome-devtools ' + args[0] + ' failed: ' + res.error.message);
  if (res.status !== 0 && !(res.stdout || '').trim()) {
    throw new Error('chrome-devtools ' + args[0] + ' failed: ' + (cleanErr(res.stderr) || 'exit ' + res.status));
  }
  return res.stdout || '';
}

// ---------- attaching the daemon to Yandex Browser ----------
// "Allow remote debugging for this browser instance" (browser://inspect)
// writes DevToolsActivePort with a NEW /devtools/browser/<uuid> every time it
// is ticked; a daemon started earlier keeps the old uuid and is useless.

function readActivePort() {
  try {
    const [port, wsPath] = fs.readFileSync(ACTIVE_PORT_FILE, 'utf8').split('\n').map(s => s.trim());
    if (/^\d+$/.test(port) && /^\/devtools\/browser\//.test(wsPath || '')) {
      return { port: +port, ws: `ws://127.0.0.1:${port}${wsPath}` };
    }
  } catch (_) {}
  return null;
}

// the file outlives the setting, so check that someone is really listening
function portOpen(port, ms = 1500) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

const yandexRunning = () => spawnSync('pgrep', ['-x', 'Yandex']).status === 0;

async function waitForDebugPort() {
  let ap = readActivePort();
  if (ap && await portOpen(ap.port)) return ap;
  if (!yandexRunning()) throw new Error('Yandex Browser is not running — open it, open the document and rerun.');
  log('Remote debugging is OFF in Yandex Browser — opening browser://inspect/#remote-debugging ...');
  log(`Tick "Allow remote debugging for this browser instance" there. Waiting up to ${CONNECT_WAIT}s...`);
  spawnSync('osascript', ['-e', 'tell application "Yandex" to open location "browser://inspect/#remote-debugging"']);
  const t0 = Date.now();
  while (Date.now() - t0 < CONNECT_WAIT * 1000) {
    await sleep(2000);
    ap = readActivePort();
    if (ap && await portOpen(ap.port)) { log('Remote debugging is on.'); return ap; }
  }
  throw new Error('remote debugging was not enabled in time (browser://inspect/#remote-debugging)');
}

// ws endpoint the daemon is attached to: null = no daemon, '' = daemon with
// its own Chrome (auto-started by a bare CLI call)
function daemonWs() {
  const res = spawnSync('chrome-devtools', ['status'], { encoding: 'utf8', timeout: 30000 });
  const out = res.stdout || '';
  if (!/daemon is running/.test(out)) return null;
  const m = out.match(/ws-?endpoint=(ws:\/\/[^"\s,\]]+)/i);
  return m ? m[1] : '';
}

async function ensureConnection(force = false) {
  const ap = await waitForDebugPort();
  const cur = daemonWs();
  if (!force && cur === ap.ws) return;
  log(force ? 'chrome-devtools daemon cannot reach the browser — restarting it...'
    : cur === null ? 'chrome-devtools daemon is not running — starting it on Yandex Browser...'
    : cur ? 'chrome-devtools daemon is attached to an old browser session — reattaching...'
    : 'chrome-devtools daemon runs its own Chrome, not Yandex — reattaching...');
  cli(['start', '--wsEndpoint', ap.ws], 60000);
  log('Daemon attached. If Yandex asks to allow the debugging connection, confirm it.');
}

// list_pages, or null when the daemon is up but cannot talk to the browser
function listPages() {
  let out = '';
  try { out = cli(['list_pages', '--output-format', 'json']); } catch (_) { return null; }
  try { const p = JSON.parse(out).pages; if (Array.isArray(p)) return p; } catch (_) {}
  return null;
}

// Evaluate a JS source (string) in the page; returns the parsed JSON value.
async function ev(source, pageId) {
  const jsPath = path.join(TMP, 'eval.js');
  const outPath = path.join(TMP, 'eval-out.json');
  fs.writeFileSync(jsPath, source);
  try { fs.unlinkSync(outPath); } catch (_) {} // stale result from a previous call must never be re-read
  const res = spawnSync('chrome-devtools', [
    'evaluate_script',
    '--sourcePath', jsPath,
    '--pageId', String(pageId),
    '--filePath', outPath,
    '--waitForStableDom', 'false',
  ], { encoding: 'utf8', timeout: CLI_TIMEOUT });
  if (res.error) throw new Error('chrome-devtools evaluate_script failed: ' + res.error.message);
  const stdout = res.stdout || '';
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch (_) {}
  if (raw === null) {
    const m = stdout.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (!m) {
      throw new Error('cannot parse evaluate output: ' + (stdout.slice(0, 300) || '(empty)') +
        (cleanErr(res.stderr) ? ' | ' + cleanErr(res.stderr).slice(0, 300) : ''));
    }
    raw = JSON.parse(m[1]);
  }
  const value = raw && raw.result !== undefined ? raw.result : raw;
  if (value && value.__exception) throw new Error('Page error: ' + JSON.stringify(value).slice(0, 300));
  return value;
}

// Open tabs; restarts the daemon once when it cannot reach the browser. Page
// ids are daemon-local: list the tabs again after any reconnect.
async function connectAndList() {
  await ensureConnection();
  let pages = listPages();
  if (!pages) {
    await ensureConnection(true);
    pages = listPages();
    if (!pages) throw new Error('chrome-devtools daemon still cannot list the browser tabs');
  }
  return pages;
}

const reload = (pageId) => cli(['navigate_page', String(pageId), '--type', 'reload']);
const navigate = (pageId, url) => cli(['navigate_page', String(pageId), '--url', url]);

module.exports = {
  ev, log, sleep, reload, navigate, connectAndList,
  configure: (o) => { CONNECT_WAIT = o.connectWait; },
  cleanup: () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} },
};
