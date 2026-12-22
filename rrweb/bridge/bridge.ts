/* eslint-disable @typescript-eslint/no-explicit-any -- untyped Tauri/WebSocket payloads */
// Runs INSIDE the real RapidRAW (Tauri) process, instead of its UI.
// Receives calls from the relay, calls the real invoke(), returns the result; forwards every event.
// If no relay is running (e.g. started from the menu), it starts the bundled one (all-in-one package) and opens a browser.
import { Channel as TauriChannel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { appCacheDir, appDataDir, delimiter, join, resourceDir } from '@tauri-apps/api/path';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { Command, open } from '@tauri-apps/plugin-shell';
import { EVENTS } from './events';
import { videoCommands } from './video';

declare const __RR_VERSION__: string;
declare const __RR_WEB_VERSION__: string;
const RELAY: string = import.meta.env.VITE_RR_RELAY ?? 'ws://127.0.0.1:8780/bridge';
const DEFAULT_UI = `http://localhost:${new URL(RELAY).port || 80}`; // a relay with another RR_PORT prints its own addresses
const NODE = '../rrweb/bundle/bin/rrweb-node'; // sidecar from rrweb/bundle/prepare.mjs
const el = (id: string) => document.getElementById(id)!;
let ws: WebSocket | undefined;
let calls = 0;
let failures = 0;
let relay: 'external' | 'bundled' | 'none' | undefined; // who started the relay
let opened = false;
let relayExited = false;
let quickExits = 0; // a bundled relay that stops right after starting (e.g. port taken) is not restarted forever
let library: string | null | undefined; // undefined = the relay hasn't reported yet
const urls = new Set<string>(); // "[relay] url …" lines of the bundled relay

const send = (o: unknown) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };

const CHANNEL_PREFIX = '__RR_CHANNEL__:';
function forwardChannel(channel: number, data: unknown) {
  const raw = data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : null;
  if (!raw) { send({ channel, data }); return; }
  const frame = new Uint8Array(8 + raw.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, 0, true);
  view.setUint32(4, channel, true);
  frame.set(raw, 8);
  if (ws?.readyState === WebSocket.OPEN) ws.send(frame);
}
// The browser sent a marker string; turn it into a real Tauri Channel so Rust can stream data back.
function hydrateChannels(value: any): any {
  if (typeof value === 'string' && value.startsWith(CHANNEL_PREFIX)) {
    const channel = Number(value.slice(CHANNEL_PREFIX.length));
    if (!Number.isInteger(channel) || channel <= 0) return value;
    const live = new TauriChannel<unknown>();
    live.onmessage = (data) => forwardChannel(channel, data);
    return live;
  }
  if (Array.isArray(value)) return value.map(hydrateChannels);
  if (value && typeof value === 'object' && !(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)) {
    for (const key of Object.keys(value)) value[key] = hydrateChannels(value[key]);
  }
  return value;
}
EVENTS.forEach((ev) => listen(ev, (e) => send({ event: ev, payload: e.payload })));

// On Windows/macOS RapidRAW by default draws the preview straight into the native window (wgpu surface) and returns
// "WGPU_RENDER" instead of an image → the browser sees nothing. So the bridge always keeps it off.
// Must happen before the first image is processed: the GPU context (and surface) is created lazily.
type Settings = Record<string, unknown>;
async function disableNativeRenderer() {
  const s = await invoke<Settings>('load_settings');
  if (s.useWgpuRenderer !== false) await invoke('save_settings', { settings: { ...s, useWgpuRenderer: false } });
}

function status(text: string, ok = false) {
  el('s').textContent = text;
  el('s').className = ok ? 'ok' : '';
}
function log(line: string) {
  const l = el('log');
  l.textContent = (l.textContent + line.trimEnd() + '\n').split('\n').slice(-30).join('\n');
}
function showUrls() {
  el('urls').replaceChildren(...(urls.size ? [...urls] : [DEFAULT_UI]).map((url) => {
    const a = document.createElement('a');
    a.href = url;
    a.textContent = url;
    a.onclick = (e) => { e.preventDefault(); open(url); };
    return a;
  }));
}

async function startBundledRelay() {
  relay = 'bundled';
  status('Starting server…');
  const started = Date.now();
  try {
    const script = await join(await resourceDir(), '_up_', 'rrweb', 'relay', 'relay.mjs');
    const env = {
      RR_ROOTS: [await appDataDir(), await appCacheDir()].join(delimiter()),
      RR_CONFIG: await join(await appDataDir(), 'rrweb.json'),
      RR_WORK: await join(await appCacheDir(), 'remote'),
      RR_LOG: await join(await appDataDir(), 'logs', 'relay.log'),
      RR_EXIT_WITH_PARENT: '1',
      RR_TAG: `rapidraw-v${__RR_VERSION__}-web-v${__RR_WEB_VERSION__}`, // enables one-click updates (relay/update.mjs)
    };
    const cmd = Command.sidecar(NODE, [script], { env });
    const line = (l: string) => {
      log(l);
      const m = /^\[relay\] url (\S+)/.exec(l);
      if (m) { urls.add(m[1]); showUrls(); }
    };
    cmd.stdout.on('data', line);
    cmd.stderr.on('data', line);
    cmd.on('close', ({ code }) => {
      log(`[relay] stopped (exit ${code})`);
      // the relay crashed: start it again, the browser and the bridge reconnect by themselves
      quickExits = Date.now() - started < 10000 ? quickExits + 1 : 0;
      if (quickExits < 3) { status('Server stopped, restarting…'); setTimeout(startBundledRelay, 2000); return; }
      relayExited = true;
      status('Server stopped, see the log below. Restart the app.');
    });
    await cmd.spawn();
    el('hint').textContent = 'Open RapidRAW in your browser (other devices: use your network address). Close this window to stop the server.';
  } catch (e) {
    // No bundled relay (a build without the rrweb/bundle overlay): run.sh / run.ps1 start the relay
    relay = 'none';
    log(String(e));
    el('hint').textContent = 'No bundled server in this build. Start the relay with rrweb/run.sh or rrweb/run.ps1.';
  }
}

function connect() {
  const sock = new WebSocket(RELAY);
  ws = sock;
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => {
    failures = 0;
    relay ??= 'external';
    status('Running', true);
    if (relay !== 'bundled') el('hint').textContent = '';
  };
  sock.onclose = () => {
    if (relay === undefined && ++failures >= 2) startBundledRelay(); // ~1 s to give run.sh/run.ps1 time to start its relay
    else if (!relayExited && (relay !== 'bundled' || opened)) status(`Server offline, retrying… (${RELAY})`);
    setTimeout(connect, 1000);
  };
  sock.onmessage = async (m) => {
    const msg = JSON.parse(m.data);
    if (msg.rr === 'library') {
      // the bundled relay's first message: open RapidRAW in the browser, except on a server without a screen
      if (relay === 'bundled' && !opened) {
        opened = true;
        if (!msg.headless) open([...urls][0] ?? DEFAULT_UI).catch(() => {});
      }
      showLibrary(msg.path ?? msg.env); // with a library chosen the window minimizes, without one it stays open
      return;
    }
    if (msg.rr === 'update') { showUpdate(msg); return; }
    if (msg.rr === 'quit') { status('Updating: RapidRAW Web restarts in a moment…'); setTimeout(() => getCurrentWindow().close(), 300); return; }
    const { id, cmd, args, raw, headers } = msg;
    if (cmd === 'save_settings' && args?.settings) args.settings.useWgpuRenderer = false;
    try {
      // raw (base64): commands that take a binary body with headers (video projects and titles)
      const result: unknown = videoCommands[cmd] ? await videoCommands[cmd](args)
        : raw === undefined ? await invoke(cmd, hydrateChannels(args))
          : await invoke(cmd, Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)), { headers: headers ?? {} });
      const bytes = result instanceof ArrayBuffer ? new Uint8Array(result)
        : result instanceof Uint8Array ? result : null;
      if (bytes) {
        const frame = new Uint8Array(4 + bytes.byteLength);
        new DataView(frame.buffer).setUint32(0, id, true);
        frame.set(bytes, 4);
        sock.send(frame);
      } else send({ id, result: result ?? null });
    } catch (error) {
      const { message } = (error ?? {}) as { message?: unknown }; // video_export fails with { message, kept }
      send({ id, error: typeof message === 'string' && !(error instanceof Error) ? message : String(error) });
    }
    el('calls').textContent = `${++calls} calls · last: ${cmd}`;
  };
}

// Photo library: the folder with photos on THIS computer, always first in the Files tab and the pickers in the browser
function showLibrary(path: string | null) {
  const first = library === undefined;
  library = path;
  el('libpath').textContent = path ?? 'not chosen yet';
  el('lib').className = path ? '' : 'todo';
  if (first && path && relay === 'bundled' && opened) getCurrentWindow().minimize();
}
el('libpick').onclick = async () => {
  const p = await pickFolder({ directory: true, title: 'Photo library folder', defaultPath: library ?? undefined });
  if (typeof p === 'string') send({ rr: 'set-library', path: p });
};

// A newer release (relay/update.mjs): one click downloads and installs it, RapidRAW Web then starts again
type Update = { available: boolean; latest: string | null; canInstall: boolean; phase: string; progress: number;
  error: string | null; manual: string | null; url: string | null };
function showUpdate(u: Update) {
  const box = el('upd');
  box.hidden = !u.available;
  if (!u.available) return;
  const busy = ['downloading', 'installing', 'restarting'].includes(u.phase);
  el('updtext').textContent = u.phase === 'downloading' ? `Downloading ${u.latest}… ${Math.round(u.progress * 100)} %`
    : u.phase === 'installing' ? `Installing ${u.latest}…`
      : u.phase === 'restarting' ? `Installed ${u.latest}, restarting…`
        : u.phase === 'error' ? `Update failed: ${u.error}${u.manual ? ` · run: ${u.manual}` : ''}`
          : `New version available: ${u.latest}`;
  const b = el('updgo') as HTMLButtonElement;
  b.hidden = !u.canInstall || busy;
  b.textContent = u.phase === 'error' ? 'Try again' : 'Update now';
  b.onclick = () => { b.disabled = true; send({ rr: 'update-apply' }); };
  b.disabled = false;
  const n = el('updnotes') as HTMLAnchorElement;
  n.onclick = (e) => { e.preventDefault(); if (u.url) open(u.url); };
}

el('ver').textContent = `RapidRAW ${__RR_VERSION__} · web ${__RR_WEB_VERSION__}`;
el('min').onclick = () => getCurrentWindow().minimize();
el('close').onclick = () => getCurrentWindow().close();
showUrls();
disableNativeRenderer().catch((e) => console.error('rrweb: useWgpuRenderer', e)).finally(connect);
