// rrweb relay: serves the web UI and /files (thumbnails, images), and connects browser clients to the bridge.
//
// Env:
//   RR_PORT   (8780)        port
//   RR_HOST   (0.0.0.0)     bind address
//   RR_ROOTS  (required)    directories /files may serve, separated by path.delimiter (':' on Linux, ';' on Windows)
//   RR_AUTH   (optional)    "user:pass" → HTTP Basic auth for the UI, /files, /fm and /ipc
//   RR_PHOTOS (optional)    extra folder for the Files tab (besides the folders opened in RapidRAW)
//   RR_CONFIG (optional)    JSON with relay settings ({"library": "<photo library folder>"}), written by the bridge window
//   RR_ORIGINS (optional)   extra allowed Origins, comma-separated (e.g. https://photos.example.com behind a proxy)
//   RR_WORK   (tmp/rrweb-remote) work folder for folders from browsing computers (mirror, cache, FUSE mounts)
//   RR_FUSE_BIN               rrweb-fuse binary (default ../fuse/<arch>/rrweb-fuse[.exe] or next to Node.js)
//   RR_BRIDGE_PORT (8780)   loopback port the bridge connects to (VITE_RR_RELAY when the bridge is built)
//   RR_DIST   (../dist-web)
//   RR_NO_BROWSER=1           the bridge doesn't open a browser (server without a screen; detected under xvfb-run)
//   RR_LOG                    copy of the output in a file (bridge/run.sh: <app data>/logs/relay.log; up to 5 MB, then .1)
//   RR_VERBOSE=1              log every IPC call and the file operations of on-demand folders
//   RR_TAG                    this release (rapidraw-v…-web-v…), passed by the bridge: enables one-click updates (update.mjs)
//   RR_NO_UPDATE=1            don't check GitHub for updates; RR_UPDATE_REPO (vedranius/rapidraw-web) where to check
//   RR_UPDATE_CHANNEL         stable or beta (also prereleases); overrides the choice in the browser (kept in RR_CONFIG)
//   RR_MCP=0                  turns off the MCP server for AI clients at /mcp (mcp.mjs)
//   RR_MCP_TOKEN              token for MCP clients on other computers (default: generated, kept in RR_CONFIG)
// FUSE calls made by the relay itself (Files tab on a folder from a browsing computer) and their answers share the
// libuv thread pool
process.env.UV_THREADPOOL_SIZE ??= '64';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { format, promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { createFiles, validName } from './files.mjs';
import { createRemote, editor } from './remote.mjs';
import { createThumbs } from './thumbs.mjs';
import { createExif } from './exif.mjs';
import { createUpdater } from './update.mjs';
import { createMcp } from './mcp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

// The bundled relay only writes into the bridge window: keep a copy in a file, so errors (e.g. a RapidRAW crash)
// can be looked at later
if (process.env.RR_LOG) {
  try {
    const LOG = process.env.RR_LOG;
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    if (fs.statSync(LOG, { throwIfNoEntry: false })?.size > 5 << 20) fs.renameSync(LOG, `${LOG}.1`);
    const out = fs.createWriteStream(LOG, { flags: 'a' });
    out.on('error', () => {});
    for (const k of ['log', 'warn', 'error']) {
      const orig = console[k].bind(console);
      console[k] = (...a) => { orig(...a); out.write(`${new Date().toISOString()} ${format(...a)}\n`); };
    }
  } catch (e) { console.warn(`[relay] RR_LOG: ${e.message}`); }
}
const PORT = +(process.env.RR_PORT ?? 8780);
const BRIDGE_PORT = +(process.env.RR_BRIDGE_PORT ?? 8780); // = port in VITE_RR_RELAY of the bridge build
const HOST = process.env.RR_HOST ?? '0.0.0.0';
const DIST = path.resolve(process.env.RR_DIST ?? path.join(here, '../dist-web'));
const AUTH = process.env.RR_AUTH ? 'Basic ' + Buffer.from(process.env.RR_AUTH).toString('base64') : null;
const ROOTS = (process.env.RR_ROOTS ?? '').split(path.delimiter).filter(Boolean).map((r) => fs.realpathSync(r));
if (!ROOTS.length) { console.error('RR_ROOTS is not set'); process.exit(1); }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.tif': 'image/tiff', '.tiff': 'image/tiff' };
const SPEED = randomBytes(16 << 20); // random, so a proxy or gzip can't shrink it
const isLoopback = (a = '') => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
// constant-time compare, so the password can't be guessed byte by byte from response times
const authed = (req) => {
  if (!AUTH) return true;
  const got = Buffer.from(String(req.headers.authorization ?? '')), want = Buffer.from(AUTH);
  return got.length === want.length && timingSafeEqual(got, want);
};
const underRoots = (p) => ROOTS.some((r) => p === r || p.startsWith(r + path.sep));
// Browsers always send Origin: accept only our own host (or RR_ORIGINS), so another website can't reach /ipc and /fm
const ORIGINS = (process.env.RR_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o || ORIGINS.includes(o)) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

// ETag from size and mtime: a browser that already has the file (thumbnails when you come back to a folder, the UI
// after a reload) gets 304 Not Modified instead of the whole file again
const etagOf = (st) => `W/"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
function notModified(req, res, st, cache) {
  const tag = etagOf(st);
  const inm = req.headers['if-none-match'];
  const ims = Date.parse(req.headers['if-modified-since'] ?? '');
  const fresh = inm ? inm.split(',').some((t) => t.trim() === tag || t.trim() === '*')
    : Number.isFinite(ims) && Math.floor(st.mtimeMs / 1000) <= Math.floor(ims / 1000);
  if (!fresh) return false;
  res.writeHead(304, { ETag: tag, 'Cache-Control': cache, 'Last-Modified': st.mtime.toUTCString() }).end();
  return true;
}
function sendFile(req, res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end(); return; }
    if (notModified(req, res, st, cache)) return;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': cache, 'Last-Modified': st.mtime.toUTCString(), ETag: etagOf(st) });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
}
// RapidRAW names cached thumbnails by a hash of the photo, its edits and the render settings: a new edit is a new file
const THUMB_FILE = /^[0-9a-f]{64}_(small|medium)\.jpg$/;
const filesCache = (file) => (THUMB_FILE.test(path.basename(file)) ? 'private, max-age=3600' : 'private, no-cache');

// The web UI (a ~5 MB script) compressed once per file and kept in memory: over a VPN, tunnel or Wi-Fi the first load
// is several times faster (brotli ≈ 1/5 of the size). Photos and previews are already compressed and are sent as they are.
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.wasm', '.ico']);
const packed = new Map(); // file → { mtime, done: Promise<{ br, gzip }> }, compressed in the thread pool
const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);
function pack(file, st) {
  let p = packed.get(file);
  if (p?.mtime === st.mtimeMs) return p.done;
  const done = fs.promises.readFile(file).then(async (raw) => {
    const [br, gz] = await Promise.all([
      brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
      gzip(raw, { level: 9 }),
    ]);
    return { br, gzip: gz };
  });
  done.catch(() => packed.delete(file));
  packed.set(file, { mtime: st.mtimeMs, done });
  return done;
}
function sendDist(req, res, file, cache) {
  fs.stat(file, async (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end(); return; }
    const accept = String(req.headers['accept-encoding'] ?? '');
    const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null;
    const ext = path.extname(file).toLowerCase();
    if (notModified(req, res, st, cache)) return;
    if (!enc || !COMPRESSIBLE.has(ext) || st.size < 1024) { sendFile(req, res, file, cache); return; }
    let body;
    try { body = (await pack(file, st))[enc]; } catch { sendFile(req, res, file, cache); return; }
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Content-Encoding': enc, Vary: 'Accept-Encoding',
      'Content-Length': body.length, 'Cache-Control': cache, 'Last-Modified': st.mtime.toUTCString(), ETag: etagOf(st) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}
// Compress the UI's files right away, so even the first browser gets them small
function warmDist(dir = DIST) {
  fs.readdir(dir, { withFileTypes: true }, (err, list) => {
    if (err) return;
    for (const d of list) {
      const f = path.join(dir, d.name);
      if (d.isDirectory()) warmDist(f);
      else if (COMPRESSIBLE.has(path.extname(f).toLowerCase())) fs.stat(f, (e, st) => { if (!e && st.size >= 1024) pack(f, st).catch(() => {}); });
    }
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/mcp' || req.url.startsWith('/mcp?')) { // own token auth (mcp.mjs), AI clients can't do Basic auth prompts
    mcp.http(req, res, new URL(req.url, 'http://x'), { isLoopback, sameOrigin }).catch((e) => { console.warn(`[mcp] ${e.message}`); if (!res.headersSent) res.writeHead(500).end(); });
    return;
  }
  if (!authed(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="RapidRAW"' }).end(); return; }
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/files') {
    let real;
    try { real = fs.realpathSync(u.searchParams.get('path') ?? ''); } catch { res.writeHead(404).end(); return; }
    if (!underRoots(real)) { console.warn('[files] 403 outside RR_ROOTS:', real); res.writeHead(403).end(); return; }
    sendFile(req, res, real, filesCache(real));
    return;
  }
  if (u.pathname.startsWith('/fm/')) {
    if (req.method !== 'GET' && !sameOrigin(req)) { res.writeHead(403).end(); return; }
    files.http(req, res, u);
    return;
  }
  if (u.pathname === '/rr/skills.zip') { mcp.zip(res).catch((e) => { if (!res.headersSent) res.writeHead(500).end(e.message); }); return; } // AI Editor → AI clients (mcp.mjs)
  if (u.pathname === '/rr/speed') { // connection speed test for the preview quality recommendation (rrweb/files/network.ts)
    editor.touch(); // background transfers (folders from browsing computers) pause while it measures
    if (req.method === 'POST') { // upload: the browser sends, the relay only counts
      let n = 0;
      req.on('data', (c) => { n += c.length; });
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ bytes: n })));
      return;
    }
    const n = Math.min(Math.max(+u.searchParams.get('bytes') || 0, 1 << 16), SPEED.length);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': n, 'Cache-Control': 'no-store' });
    res.end(SPEED.subarray(0, n));
    return;
  }
  if (u.pathname.startsWith('/rfs/')) {
    if (!sameOrigin(req)) { res.writeHead(403).end(); return; }
    remote.http(req, res, u);
    return;
  }
  const rel = path.normalize(decodeURIComponent(u.pathname)).replace(/^([/\\])+/, '');
  const file = path.join(DIST, rel);
  if (!file.startsWith(DIST)) { res.writeHead(403).end(); return; }
  fs.stat(file, (err, st) => {
    if (!err && st.isFile()) sendDist(req, res, file, rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    else sendDist(req, res, path.join(DIST, 'index.html'), 'no-cache');
  });
});

// --- IPC routing ---
let bridge = null;
const clients = new Set();
const inflight = new Map(); // relayId -> { client, id, cmd, t0 }
let rid = 0;
// Tauri Channels: the browser sends "__RR_CHANNEL__:<local id>"; the relay gives the bridge a globally unique id and
// remembers which browser tab owns it. Messages from the bridge come back as [0][global id][payload] binary frames.
const channelOwners = new Map();
let channelSeq = 0;
const CHANNEL_PREFIX = '__RR_CHANNEL__:';
function rewriteChannels(value, ws) {
  if (typeof value === 'string' && value.startsWith(CHANNEL_PREFIX)) {
    const local = Number(value.slice(CHANNEL_PREFIX.length));
    if (Number.isInteger(local) && local > 0) {
      const id = ++channelSeq;
      channelOwners.set(id, { ws, local });
      return `${CHANNEL_PREFIX}${id}`;
    }
  }
  if (Array.isArray(value)) return value.map((entry) => rewriteChannels(entry, ws));
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) value[key] = rewriteChannels(value[key], ws);
  }
  return value;
}
function sendChannel(owner, local, payload) {
  if (!owner || owner.readyState !== 1) return;
  if (Buffer.isBuffer(payload)) {
    const frame = Buffer.allocUnsafe(8 + payload.length);
    frame.writeUInt32LE(0, 0);
    frame.writeUInt32LE(local, 4);
    payload.copy(frame, 8);
    owner.send(frame);
    return;
  }
  owner.send(JSON.stringify({ channel: local, data: payload }));
}
// Photo library folder: chosen in the RapidRAW Web window on the server (native dialog), stored in RR_CONFIG
const CONFIG = process.env.RR_CONFIG;
let config = {};
try { if (CONFIG && fs.existsSync(CONFIG)) config = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) { console.warn(`[relay] ${CONFIG}: ${e.message}`); }
const saveConfig = () => { if (CONFIG) fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2)); };
function setLibrary(p) {
  if (!fs.statSync(p).isDirectory()) throw new Error('not a folder');
  config.library = fs.realpathSync(p);
  saveConfig();
  files.invalidate();
  console.log(`[relay] photo library: ${config.library}`);
}
// Server without a screen (systemd service, xvfb-run): the bridge doesn't open a browser (xdg-open/kde-open would
// just fail without a screen)
const HEADLESS = !!process.env.RR_NO_BROWSER || /xvfb-run/.test(process.env.XAUTHORITY ?? '');
const libraryState = () => ({ rr: 'library', path: config.library ?? null, env: process.env.RR_PHOTOS ?? null, headless: HEADLESS });

const files = createFiles({
  settings: () => bridgeCall('load_settings', {}),
  bridge: bridgeCall,
  library: () => config.library ?? null,
  extraRoots: () => [...(process.env.RR_PHOTOS ? [process.env.RR_PHOTOS] : []), ...remote.roots()],
  labels: () => remote.labels(),
  offline: (p) => remote.offline(p),
});
// Folders from the browsing computer (the browser is the storage): rrweb/relay/remote.mjs
const remote = createRemote({ validName, insideRoots: (p) => files.within(p), onChange: () => files.invalidate() });
// Thumbnails are handed to RapidRAW by the relay, so the photo open in the editor always comes first (thumbs.mjs)
const thumbs = createThumbs({
  offline: (p) => remote.offline(p),
  fetching: (p) => remote.fetching(p),
  settings: () => bridgeCall('load_settings', {}),
  bridge: bridgeCall,
});
// Fuji RAF EXIF from the embedded JPEG's header instead of the whole file (exif.mjs)
const exif = createExif({ locate: (p) => remote.locate(p), offline: (p) => remote.offline(p), bridge: bridgeCall, work: remote.work });
// Progress for the UI (rrweb/files/progress.ts): opening a photo, and thumbnails that aren't ready yet
let decodeMs = 0; // average RAW decoding time (load_image without waiting for the browsing computer)
const progressCommands = {
  __rr_progress: ({ path: p }) => ({ ...(remote.progress(p) ?? { phase: 'decoding' }), decodeMs: Math.round(decodeMs) }),
  __rr_thumbs: ({ paths, ahead }) => thumbs.status(Array.isArray(paths) ? paths.slice(0, 300) : [], ahead),
  __rr_view: ({ mode }, ws) => { if (mode === 'library' || mode === 'editor') editor.setView(mode, ws); return null; },
  __rr_thumbs_summary: () => thumbs.summary(),
};
function loadDone(f) {
  if (f.cmd !== 'load_image' || !f.started) return;
  const from = Math.max(f.started, remote.progress(f.path)?.completedAt ?? 0);
  const ms = Date.now() - from;
  if (ms > 0 && ms < 120000) decodeMs = decodeMs ? decodeMs * 0.7 + ms * 0.3 : ms;
  if (ms > 0 && ms < 120000) thumbs.editTiming('load', ms);
}
// One-click updates (update.mjs): the browser and the bridge window show a newer release; installing it closes the
// bridge, the helper puts the new version in place and starts it again
const updater = createUpdater({
  work: remote.work,
  headless: HEADLESS,
  channel: config.updateChannel,
  saveChannel: (ch) => { config.updateChannel = ch; saveConfig(); },
  quitBridge: () => bridge?.send(JSON.stringify({ rr: 'quit' })),
  notify: (st) => {
    broadcast({ event: 'rr-update', payload: st });
    bridge?.send(JSON.stringify({ rr: 'update', ...st }));
  },
});
const updateCommands = {
  __rr_update_status: () => updater.view(),
  __rr_update_check: () => updater.check(true),
  __rr_update_apply: () => updater.apply(),
  __rr_update_channel: ({ channel }) => updater.setChannel(channel),
};
// MCP server for AI clients (mcp.mjs); plans run in an open RapidRAW Web tab (src/agent/McpHost.tsx)
const mcp = createMcp({
  bridge: bridgeCall,
  within: (p) => files.within(p),
  library: () => config.library ?? null,
  configFile: CONFIG,
  config,
  saveConfig,
  dataDir: process.env.RR_MCP_DIR ?? (CONFIG ? path.dirname(CONFIG) : path.join(os.homedir(), '.rapidraw-web')),
});
const LOCAL = { ...progressCommands, ...updateCommands, ...mcp.commands, __rr_home: () => os.homedir(), __rr_ping: () => Date.now(), ...files.commands, ...remote.commands };

// A RapidRAW command called by the relay itself (Files tab: settings, delete to trash)
// raw: a binary body (with headers) instead of args; channel: { arg, on }: the argument through which Rust streams progress
function bridgeCall(cmd, args, { raw, headers, channel } = {}) {
  return new Promise((resolve, reject) => {
    if (!bridge) { reject(new Error('the RapidRAW bridge is not connected')); return; }
    rid = (rid + 1) >>> 0 || 1;
    const client = { send: (data, opts) => {
      if (opts?.binary) { resolve(data.subarray(4)); return; }
      const m = JSON.parse(data);
      'error' in m ? reject(new Error(String(m.error))) : resolve(m.result);
    } };
    inflight.set(rid, { client, id: 0, cmd, t0: process.hrtime.bigint() });
    let sent = args;
    if (channel) {
      const id = ++channelSeq;
      channelOwners.set(id, { ws: { readyState: 1, send: (m) => { if (typeof m === 'string') channel.on(JSON.parse(m).data); } }, local: 1 });
      sent = { ...args, [channel.arg]: `${CHANNEL_PREFIX}${id}` };
      const end = (fn) => (v) => { channelOwners.delete(id); fn(v); };
      [resolve, reject] = [end(resolve), end(reject)];
    }
    bridge.send(JSON.stringify({ id: rid, cmd, args: sent, ...(raw ? { raw: Buffer.from(raw).toString('base64'), headers } : {}) }));
  });
}

const wssClient = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 << 20 });
const wssBridge = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1 << 30 });
const wssRfs = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 << 20 });

const upgrade = (bridgeOnly) => (req, sock, head) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/bridge' && isLoopback(req.socket.remoteAddress)) wssBridge.handleUpgrade(req, sock, head, (ws) => wssBridge.emit('connection', ws));
  else if (p === '/ipc' && !bridgeOnly && authed(req) && sameOrigin(req)) wssClient.handleUpgrade(req, sock, head, (ws) => wssClient.emit('connection', ws, req));
  else if (p === '/rfs' && !bridgeOnly && authed(req) && sameOrigin(req)) {
    const id = new URL(req.url, 'http://x').searchParams.get('id');
    wssRfs.handleUpgrade(req, sock, head, (ws) => remote.attach(ws, id));
  }
  else sock.destroy();
};
server.on('upgrade', upgrade(false));
// The bridge always connects to 127.0.0.1:8780 (VITE_RR_RELAY in the bridge build), so with another RR_PORT also
// listen there (only if nobody uses 8780: Windows would otherwise allow 127.0.0.1:8780 next to someone else's
// 0.0.0.0:8780 and take their traffic)
if (PORT !== BRIDGE_PORT) {
  const probe = net.connect(BRIDGE_PORT, '127.0.0.1');
  probe.on('connect', () => {
    probe.destroy();
    console.error(`[relay] port ${BRIDGE_PORT} is used by another program: the RapidRAW bridge cannot reach this relay`);
  });
  probe.on('error', () => {
    http.createServer((_req, res) => res.writeHead(404).end()).on('upgrade', upgrade(true))
      .on('error', (e) => console.error(`[relay] bridge port ${BRIDGE_PORT}: ${e.message}`))
      .listen(BRIDGE_PORT, '127.0.0.1');
  });
}

// A WebSocket without an 'error' listener throws (invalid frame, connection cut through a tunnel) and takes the
// whole relay down
const quiet = (ws, what) => ws.on('error', (e) => console.warn(`[relay] ${what}: ${e.message}`));
// Tunnels and proxies (Cloudflare: 100 s) close an idle WebSocket, so it is pinged. A connection that dies silently
// (TCP without any answer, e.g. Wi-Fi or a filter on the computer) would otherwise hang around for many minutes: one
// that answers nothing for CLIENT_SILENT is dropped. Generous, because a browser that uploads a folder over a slow
// uplink can be late with its answers for a while; the browser detects a dead connection itself (shim/transport.ts).
const CLIENT_SILENT = 90000;
const keepalive = (ws, what) => {
  let heard = Date.now();
  const ok = () => { heard = Date.now(); };
  ws.on('pong', ok);
  ws.on('message', ok);
  const t = setInterval(() => {
    if (ws.readyState !== 1) return;
    if (Date.now() - heard > CLIENT_SILENT) { console.warn(`[relay] ${what} not responding, closing the connection`); ws.terminate(); return; }
    ws.ping();
  }, 20000);
  ws.on('close', () => clearInterval(t));
};

// Events from RapidRAW go to every browser tab. A tab that loses its connection reconnects and says which event it
// got last (?seq=…&boot=…); the relay replays what it missed from the last EVENT_KEEP ms, so e.g. thumbnails that
// finished meanwhile don't stay "loading". boot changes when the relay restarts (then all kept events are replayed).
const EVENT_KEEP = 120000;
const BOOT = Math.random().toString(36).slice(2, 8);
const recentEvents = []; // [seq, at, json]
let eventSeq = 0;
function broadcast(msg) {
  msg.seq = ++eventSeq;
  msg.boot = BOOT;
  const s = JSON.stringify(msg);
  const now = Date.now();
  recentEvents.push([eventSeq, now, s]);
  while (recentEvents.length > 5000 || now - recentEvents[0][1] > EVENT_KEEP) recentEvents.shift();
  clients.forEach((c) => c.send(s));
}
function replay(ws, req) {
  const q = new URL(req?.url ?? '/', 'http://x').searchParams;
  const last = Number(q.get('seq')) || 0;
  if (!last) return; // a new tab: nothing missed
  const from = q.get('boot') === BOOT ? last : 0;
  for (const [n, , s] of recentEvents) if (n > from) ws.send(s);
}

// Which RapidRAW a tab talks to. After a restart of RapidRAW its editor has no photo open, while the tab still shows
// one: every preview failed ("No original image loaded") until the page was reloaded. A tab that sees another id opens
// its photo again (rrweb/shim/transport.ts, src/agent/McpHost.tsx).
let backendId = '';
const backendMessage = () => JSON.stringify({ event: '__rr_backend', payload: { id: backendId } });

wssBridge.on('connection', (ws) => {
  if (bridge) bridge.close();
  bridge = ws;
  backendId = randomBytes(6).toString('hex');
  clients.forEach((c) => c.send(backendMessage()));
  quiet(ws, 'bridge');
  console.log('[relay] bridge connected');
  ws.send(JSON.stringify(libraryState()));
  if (updater.view().available) ws.send(JSON.stringify({ rr: 'update', ...updater.view() }));
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const r = data.readUInt32LE(0);
      if (r === 0 && data.length >= 8) {
        const channel = data.readUInt32LE(4);
        const owner = channelOwners.get(channel);
        if (owner) sendChannel(owner.ws, owner.local, data.subarray(8));
        return;
      }
      const f = inflight.get(r); inflight.delete(r);
      if (!f) return;
      if (f.cmd === 'load_image') { editor.loaded(r); loadDone(f); }
      // the preview after a change is done on the server; from now on the UI (rrweb/files/adjust.ts) counts the transfer
      if (f.cmd === 'apply_adjustments') {
        const ms = Number(process.hrtime.bigint() - f.t0) / 1e6;
        thumbs.editTiming(f.interactive ? 'interactive' : 'final', ms);
        if (f.id) f.client.send(JSON.stringify({ event: '__rr_rendered', payload: { id: f.id, ms: Math.round(ms), bytes: data.length - 4 } }));
      }
      data.writeUInt32LE(f.id, 0);           // rewrite relayId → the client's id
      f.client.send(data, { binary: true });
      log(f, data.length - 4);
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.rr === 'update-apply') { updater.apply().catch((e) => console.warn(`[update] ${e.message}`)); return; }
    if (msg.rr === 'set-library') {
      try { setLibrary(msg.path); } catch (e) { console.error(`[relay] photo library ${msg.path}: ${e.message}`); }
      ws.send(JSON.stringify(libraryState()));
      return;
    }
    if (msg.channel !== undefined) {
      const owner = channelOwners.get(msg.channel);
      if (owner) sendChannel(owner.ws, owner.local, msg.data);
      return;
    }
    if (msg.event !== undefined) {
      if (msg.event === 'thumbnail-generated') thumbs.generated(msg.payload?.path);
      // the relay hands thumbnails to RapidRAW (thumbs.mjs): while it still has some, the UI sees the relay's progress
      if (msg.event === 'thumbnail-progress' || msg.event === 'thumbnail-generation-complete') {
        if (msg.event === 'thumbnail-generation-complete') thumbs.drained();
        const p = thumbs.progress();
        if (p) {
          if (msg.event === 'thumbnail-generation-complete') return;
          msg.payload = p;
        }
      }
      try { mcp.onEvent(msg.event, msg.payload); } catch (e) { console.warn(`[mcp] ${e.message}`); } // export progress for MCP jobs
      broadcast(msg);
      return;
    }
    const f = inflight.get(msg.id); inflight.delete(msg.id);
    if (!f) return;
    if (f.cmd === 'load_image') { editor.loaded(msg.id); if (!('error' in msg)) loadDone(f); }
    msg.id = f.id;
    f.client.send(JSON.stringify(msg));
    log(f);
  });
  ws.on('close', () => {
    if (bridge === ws) bridge = null;
    channelOwners.clear();
    console.log('[relay] bridge disconnected');
    for (const [r, f] of inflight) { f.client.send(JSON.stringify({ id: f.id, error: 'bridge disconnected' })); inflight.delete(r); }
    editor.loads.clear();
  });
});

wssClient.on('connection', (ws, req) => {
  clients.add(ws);
  quiet(ws, 'client');
  keepalive(ws, 'client');
  replay(ws, req);
  if (bridge) ws.send(backendMessage());
  console.log(`[relay] client +1 (${clients.size})`);
  ws.on('message', async (data) => {
    let id, cmd, args;
    try { ({ id, cmd, args } = JSON.parse(data)); } catch { return; }
    if (LOCAL[cmd]) {
      try { ws.send(JSON.stringify({ id, result: (await LOCAL[cmd](args ?? {}, ws)) ?? null })); }
      catch (e) { ws.send(JSON.stringify({ id, error: e.message ?? String(e) })); }
      return;
    }
    if (!bridge) { ws.send(JSON.stringify({ id, error: 'the RapidRAW bridge is not connected' })); return; }
    // A photo from a folder whose computer is not connected: RapidRAW must not read it (a read error through mmap
    // crashes it)
    if (typeof args?.path === 'string' && remote.offline(args.path)) {
      ws.send(JSON.stringify({ id, error: 'The folder on the computer you are browsing from is not connected. Open RapidRAW Web in Chrome or Edge on that computer (Files → This computer → Reconnect).' }));
      return;
    }
    const answer = mcp.tabGuard(cmd, ws); // a merge of an MCP job and one of a tab must not end each other
    if (answer) { ws.send(JSON.stringify({ id, ...answer })); return; }
    if (cmd === 'read_exif_for_paths' && Array.isArray(args?.paths)) {
      exif.readExif(args.paths).then(
        (result) => ws.send(JSON.stringify({ id, result: result ?? null })),
        (e) => ws.send(JSON.stringify({ id, error: e.message ?? String(e) })));
      return;
    }
    // the relay hands thumbnails to RapidRAW (thumbs.mjs), so the photo in the editor comes first; an empty list
    // (cancel) is passed on
    if (cmd === 'update_thumbnail_queue' && Array.isArray(args?.paths) && !thumbs.takeThumbs(args.paths)) {
      ws.send(JSON.stringify({ id, result: null }));
      return;
    }
    rid = (rid + 1) >>> 0 || 1;
    if (EDIT_CMDS.has(cmd)) editor.touch();
    if (cmd === 'load_image') { // the opened photo comes before all background transfers and thumbnails
      editor.loading(rid);
      remote.focus(args?.path);
    }
    const forwardedArgs = rewriteChannels(args, ws);
    inflight.set(rid, { client: ws, id, cmd, t0: process.hrtime.bigint(), ...(cmd === 'load_image' ? { path: args?.path, started: Date.now() } : {}),
      ...(cmd === 'apply_adjustments' ? { interactive: !!args?.isInteractive } : {}) });
    bridge.send(JSON.stringify({ id: rid, cmd, args: forwardedArgs }));
  });
  ws.on('close', () => {
    clients.delete(ws);
    editor.dropView(ws);
    mcp.dropClient(ws);
    for (const [r, f] of inflight) if (f.client === ws) { inflight.delete(r); editor.loaded(r); }
    for (const [id, owner] of channelOwners) if (owner.ws === ws) channelOwners.delete(id);
  });
});

const VERBOSE = !!process.env.RR_VERBOSE;
// Work in the editor: while it runs (and for a few seconds after), background work (thumbnails, folders from
// browsing computers) waits (remote.mjs: editor)
const EDIT_CMDS = new Set(['load_image', 'apply_adjustments', 'generate_uncropped_preview', 'generate_mask_overlay',
  'generate_preset_preview', 'apply_denoising', 'generate_ai_foreground_mask', 'generate_ai_sky_mask', 'generate_ai_subject_mask']);
// binary answers (previews) always; the rest with RR_VERBOSE or when it takes longer than 1 s (RapidRAW runs some
// commands on its main thread, so a slow command also stops slider previews)
function log(f, bytes) {
  const ms = Number(process.hrtime.bigint() - f.t0) / 1e6;
  if (!VERBOSE && bytes === undefined && ms < 1000) return;
  console.log(`[ipc] ${f.cmd} ${ms.toFixed(1)}ms${bytes !== undefined ? ` ${(bytes / 1024).toFixed(0)}KB` : ''}`);
}

// A relay started by the bridge (all-in-one packages) stops with it. RapidRAW exits without Tauri's Exit event, so
// the shell plugin doesn't get to kill the child process; this also covers a crashed bridge.
// On Linux an orphan gets a new parent (systemd, init), so a change of parent counts too.
if (process.env.RR_EXIT_WITH_PARENT) {
  const parent = process.ppid;
  setInterval(() => {
    let alive = process.ppid === parent;
    try { process.kill(parent, 0); } catch { alive = false; }
    if (!alive) { console.log('[relay] bridge exited, stopping'); shutdown(); }
  }, 2000).unref();
}
// On exit unmount the FUSE folders from browsing computers (otherwise "Transport endpoint is not connected" stays)
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 10000).unref(); // shutting down must not hang (e.g. on a dead FUSE mount) and keep the port
  await remote.shutdown();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, shutdown);
// An error in one request must not take the relay down: RapidRAW would lose its connection, and FUSE mounts would die
process.on('uncaughtException', (e) => console.error('[relay] uncaught exception:', e));
process.on('unhandledRejection', (e) => console.error('[relay] unhandled rejection:', e));

server.on('error', (e) => { console.error(`[relay] ${e.code === 'EADDRINUSE' ? `port ${PORT} is already in use` : e.message}`); process.exit(1); });
server.listen(PORT, HOST, () => {
  warmDist();
  remote.sweep();
  console.log(`[relay] http://${HOST}:${PORT}  dist=${DIST}  roots=${ROOTS.join(',')}  auth=${AUTH ? 'on' : 'off'}`);
  // the bridge reads the "[relay] url …" lines (window with the addresses to open in a browser)
  const lan = HOST === '0.0.0.0' || HOST === '::'
    ? Object.values(os.networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address)
    : HOST === '127.0.0.1' || HOST === 'localhost' ? [] : [HOST];
  for (const h of ['localhost', ...lan]) console.log(`[relay] url http://${h}:${PORT}`);
  if (mcp.enabled) console.log(`[relay] mcp http://localhost:${PORT}/mcp (AI clients; token in AI Editor → AI clients)`);
});
