// Other photo programs on this server, for the studio (studio.mjs) and for AI clients that want to talk to them
// through RapidRAW's MCP server (rapidraw_apps):
//  - PhotoCraft (layers, over its own MCP server), GIMP 3 (filters) and Blender (light and 3D lettering) are found by
//    themselves and work without a window;
//  - any other MCP server can be added in <config>/mcp-apps.json, in the format every AI client uses:
//      {"mcpServers": {"comfy": {"command": "comfy-mcp"}, "krita": {"url": "http://127.0.0.1:9000/mcp"}}}
//    That file is written on the server only: nothing that comes over MCP or from the browser can add a program.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(here, 'studio');
const home = (...p) => path.join(os.homedir(), ...p);
const flatpak = (id) => [`/var/lib/flatpak/exports/bin/${id}`, home('.local/share/flatpak/exports/bin', id)];

// names on the PATH, then the usual places (a systemd service or a desktop app often has a short PATH)
const PROGRAMS = {
  photocraft: {
    title: 'PhotoCraft', does: 'layers, masks, blend modes, text, layer styles', get: 'https://github.com/storytold/photocraft', env: 'RR_PHOTOCRAFT_BIN',
    names: ['photocraft-cli'], places: [home('.local/bin/photocraft-cli'), home('.local/opt/photocraft/bin/photocraft-cli'), '/usr/bin/photocraft-cli',
      '/Applications/PhotoCraft.app/Contents/MacOS/photocraft-cli'], needs: [0, 23],
  },
  gimp: {
    title: 'GIMP', does: 'about 200 filters: prisms, glitch, halftone, distortions, light effects', get: 'https://www.gimp.org/downloads/', env: 'RR_GIMP_BIN',
    names: ['gimp-console', 'gimp-console-3', 'gimp-console-3.0', 'gimp-console-3.2'],
    places: ['/usr/bin/gimp-console', '/Applications/GIMP.app/Contents/MacOS/gimp-console', 'C:\\Program Files\\GIMP 3\\bin\\gimp-console-3.0.exe', 'C:\\Program Files\\GIMP 3\\bin\\gimp-console.exe'],
    flatpak: { id: 'org.gimp.GIMP', command: 'gimp-console' }, needs: [3, 0],
  },
  blender: {
    title: 'Blender', does: 'stage beams in haze, flying sparks, 3D lettering', get: 'https://www.blender.org/download/', env: 'RR_BLENDER_BIN',
    names: ['blender'], places: ['/usr/bin/blender', '/snap/bin/blender', '/Applications/Blender.app/Contents/MacOS/Blender', ...windowsBlenders()],
    flatpak: { id: 'org.blender.Blender', command: 'blender' }, needs: [4, 2],
  },
};
function windowsBlenders() {
  if (process.platform !== 'win32') return [];
  const root = 'C:\\Program Files\\Blender Foundation';
  try { return fs.readdirSync(root).sort().reverse().map((d) => path.join(root, d, 'blender.exe')); } catch { return []; }
}

const executable = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
function onPath(name) {
  for (const d of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']) { const f = path.join(d, name + ext); if (executable(f)) return f; }
  }
  return null;
}

/** Environment for another program: without our secrets, and without what an AppImage sets for its own libraries */
export function cleanEnv(env = process.env) {
  const out = {};
  const appdir = env.APPDIR;
  for (const [k, v] of Object.entries(env)) {
    if (/^RR_|TOKEN|SECRET|PASSWORD|API_KEY/i.test(k)) continue;
    if (/^(APPDIR|APPIMAGE|ARGV0|OWD|LD_LIBRARY_PATH|LD_PRELOAD|PYTHONHOME|PYTHONPATH|ORT_DYLIB_PATH)$/.test(k) || /^(GTK_|GDK_PIXBUF|GIO_|GST_|GSETTINGS_)/.test(k)) continue;
    if (appdir && v.includes(appdir)) {
      const rest = v.split(path.delimiter).filter((x) => x && !x.startsWith(appdir)).join(path.delimiter);
      if (rest) out[k] = rest;
      continue;
    }
    out[k] = v;
  }
  return out;
}

const children = new Set();
process.on('exit', () => { for (const c of children) c.kill(); });

/** Runs a program to its end; the answer has the last lines of its output */
export function run(bin, args, { timeout = 10 * 60 * 1000, onCancel, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    let out = '';
    let why = null;
    const keep = (d) => { out = (out + d).slice(-20000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const stop = (reason) => { why = reason; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop(new Error(`${path.basename(bin)} did not finish within ${Math.round(timeout / 1000)} s`)), timeout);
    onCancel?.(() => stop(Object.assign(new Error('Cancelled'), { cancelled: true })));
    child.on('error', (e) => { clearTimeout(timer); children.delete(child); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      children.delete(child);
      why ? reject(why) : resolve({ code, out });
    });
  });
}

// --- MCP client ---------------------------------------------------------------------------------------------------

const HELLO = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rapidraw-web', version: '1' } };

/** Connection to an MCP server: a program (stdio) or an address (Streamable HTTP) */
export async function connectMcp({ command, args = [], env = {}, cwd, url, headers = {} }, { timeout = 5 * 60 * 1000 } = {}) {
  let seq = 0;
  let request;
  let notify;
  let close = () => {};
  let alive = () => true;
  if (url) {
    let session = null;
    const post = async (msg) => {
      const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(timeout), body: JSON.stringify(msg),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': HELLO.protocolVersion, ...(session ? { 'mcp-session-id': session } : {}), ...headers } });
      session = r.headers.get('mcp-session-id') ?? session;
      const body = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status} ${body.slice(0, 200)}`);
      if (msg.id === undefined) return null;
      const parts = /text\/event-stream/.test(r.headers.get('content-type') ?? '') ? body.split(/\r?\n\r?\n/).map((e) => e.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')).filter(Boolean) : [body];
      for (const p of parts) { const m = JSON.parse(p); if (m.id === msg.id) return m; }
      throw new Error('the server sent no answer');
    };
    request = post;
    notify = post;
  } else {
    const child = spawn(command, args, { cwd, env: { ...cleanEnv(), ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    const waiting = new Map();
    let buf = '';
    let err = '';
    let dead = null;
    const end = (e) => {
      if (dead) return;
      dead = e;
      children.delete(child);
      for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(e); }
      waiting.clear();
    };
    child.on('error', end);
    child.on('close', (code) => end(new Error(`${path.basename(command)} stopped (${code})${err ? `: ${err.trim().slice(-300)}` : ''}`)));
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        const w = m.method ? null : waiting.get(m.id);
        if (w) { waiting.delete(m.id); clearTimeout(w.timer); w.resolve(m); }
        // nothing is offered to the server (no sampling, no roots)
        else if (m.method && m.id !== undefined) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported' } })}\n`);
      }
    });
    request = (msg) => new Promise((resolve, reject) => {
      if (dead) { reject(dead); return; }
      const timer = setTimeout(() => { waiting.delete(msg.id); reject(new Error(`${msg.params?.name ?? msg.method} did not answer within ${Math.round(timeout / 1000)} s`)); }, timeout);
      waiting.set(msg.id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    });
    notify = async (msg) => { child.stdin.write(`${JSON.stringify(msg)}\n`); };
    close = () => child.kill();
    alive = () => !dead;
  }
  const rpc = async (method, params) => {
    const m = await request({ jsonrpc: '2.0', id: ++seq, method, params });
    if (m.error) throw new Error(m.error.message ?? 'MCP error');
    return m.result;
  };
  let info;
  try {
    info = await rpc('initialize', HELLO);
    await notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  } catch (e) { close(); throw e; }
  return {
    info,
    alive,
    close,
    tools: async () => (await rpc('tools/list', {})).tools ?? [],
    call: (name, a = {}) => rpc('tools/call', { name, arguments: a }),
  };
}
/** The text of a tool answer as JSON where it is JSON; an error answer is thrown */
export function answer(result) {
  const t = (result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (result?.isError) throw new Error(t || 'the tool failed');
  try { return JSON.parse(t); } catch { return t; }
}

// --- the programs of this server ----------------------------------------------------------------------------------

export function createApps({ dataDir, config = {}, roots = () => [], log = console }) {
  const found = new Map(); // name -> { at, promise }
  const appsFile = path.join(dataDir, 'mcp-apps.json');

  function locate(name) {
    const p = PROGRAMS[name];
    const own = process.env[p.env] || config.apps?.[name];
    if (own) return executable(own) ? { bin: own, args: [] } : null;
    for (const n of p.names) { const f = onPath(n); if (f) return { bin: f, args: [] }; }
    for (const f of p.places) if (executable(f)) return { bin: f, args: [] };
    if (p.flatpak && flatpak(p.flatpak.id).some(executable)) return { bin: onPath('flatpak') ?? '/usr/bin/flatpak', args: ['run', `--command=${p.flatpak.command}`, '--filesystem=home', p.flatpak.id] };
    return null;
  }
  async function probe(name) {
    const p = PROGRAMS[name];
    const at = locate(name);
    const base = { name, title: p.title, does: p.does };
    if (!at) return { ...base, installed: false, get: p.get };
    try {
      const { out } = await run(at.bin, [...at.args, '--version'], { timeout: 30000 });
      const version = /(\d+)\.(\d+)(?:\.\d+)?/.exec(out);
      if (!version) return { ...base, installed: false, get: p.get, problem: `${at.bin} did not tell its version` };
      const old = Number(version[1]) < p.needs[0] || (Number(version[1]) === p.needs[0] && Number(version[2]) < p.needs[1]);
      return { ...base, installed: !old, version: version[0], ...at, ...(old ? { get: p.get, problem: `${p.title} ${p.needs.join('.')} or newer is needed` } : {}) };
    } catch (e) { return { ...base, installed: false, get: p.get, problem: e.message }; }
  }
  /** What is known about a program (looked up again after a minute, so a new install is seen without a restart) */
  function app(name) {
    const c = found.get(name);
    if (c && Date.now() - c.at < 60000) return c.promise;
    const promise = probe(name);
    found.set(name, { at: Date.now(), promise });
    return promise;
  }
  async function need(name) {
    const a = await app(name);
    if (!a.installed) throw new Error(`${a.title} is not available on the RapidRAW server${a.problem ? ` (${a.problem})` : ''}. Get it from ${a.get}, or run rrweb/studio/setup.sh on Linux.`);
    return a;
  }

  // Scripts are copied next to the job: a flatpak program does not see the inside of an AppImage
  async function script(name, dir) {
    const f = path.join(dir, name);
    await fsp.copyFile(path.join(SCRIPTS, name), f);
    return f;
  }
  const lastLines = (out) => out.trim().split('\n').slice(-4).join(' ').slice(-400);

  async function gimpJob(dir, spec, opts) {
    const a = await need('gimp');
    const job = path.join(dir, `gimp-${Math.random().toString(36).slice(2, 8)}.json`);
    await fsp.writeFile(job, JSON.stringify(spec));
    const py = await script('gimp_filters.py', dir);
    const loader = `import os; os.environ["RR_STUDIO_JOB"] = ${JSON.stringify(job)}; exec(compile(open(${JSON.stringify(py)}, encoding="utf-8").read(), "gimp_filters.py", "exec"))`;
    const { out } = await run(a.bin, [...a.args, '-idfs', '--batch-interpreter=python-fu-eval', '-b', loader, '--quit'], opts);
    let r;
    try { r = JSON.parse(await fsp.readFile(`${job}.result`, 'utf8')); } catch { throw new Error(`GIMP gave no result: ${lastLines(out)}`); }
    if (r.error) throw new Error(`GIMP: ${r.error}`);
    return r;
  }
  let filterList = null;
  /** Every GIMP filter with its parameters and ranges */
  async function gimpFilters() {
    if (!filterList) {
      await fsp.mkdir(dataDir, { recursive: true });
      const dir = await fsp.mkdtemp(path.join(dataDir, 'gimp-'));
      try { filterList = (await gimpJob(dir, { list: true })).filters; } finally { await fsp.rm(dir, { recursive: true, force: true }); }
    }
    return filterList;
  }
  const gimp = (dir, { input, output, filters }, opts) => gimpJob(dir, { input, output, filters }, opts);

  async function blender(dir, spec, opts) {
    const a = await need('blender');
    const job = path.join(dir, `blender-${Math.random().toString(36).slice(2, 8)}.json`);
    await fsp.writeFile(job, JSON.stringify({ device: process.env.RR_BLENDER_DEVICE === 'cpu' ? 'cpu' : 'auto', ...spec }));
    const { out } = await run(a.bin, [...a.args, '-b', '--factory-startup', '--python-exit-code', '1', '-P', await script('blender_scene.py', dir), '--', job], opts);
    if (!fs.existsSync(spec.output)) throw new Error(`Blender rendered nothing: ${lastLines(out)}`);
    return { output: spec.output, device: /RR_STUDIO_DEVICE (\w+)/.exec(out)?.[1] };
  }

  /** A PhotoCraft of its own for one job: it reads and writes only in the given folders */
  async function photocraft({ read, write }) {
    const a = await need('photocraft');
    return connectMcp({ command: a.bin, args: [...a.args, ...photocraftArgs(a, read, write)] });
  }
  const photocraftArgs = (a, read, write) => ['mcp', ...(Number(a.version.split('.')[1]) >= 24 || Number(a.version.split('.')[0]) > 0 ? ['--headless'] : []),
    ...read.flatMap((r) => ['--automation-read-root', r]), '--automation-write-root', write];

  // --- servers to talk to -----------------------------------------------------------------------------------------

  function configured() {
    let list;
    try { list = JSON.parse(fs.readFileSync(appsFile, 'utf8')).mcpServers ?? {}; } catch (e) {
      if (e.code !== 'ENOENT') log.warn?.(`[apps] ${appsFile}: ${e.message}`);
      return {};
    }
    return Object.fromEntries(Object.entries(list).filter(([, s]) => s && !s.disabled && (typeof s.command === 'string' || typeof s.url === 'string')));
  }
  const open = new Map(); // name -> { key, promise, timer }
  const shareDir = path.join(dataDir, 'studio-files');
  async function talk(name) {
    let spec = configured()[name];
    if (!spec && name === 'photocraft') {
      const a = await need('photocraft');
      await fsp.mkdir(shareDir, { recursive: true });
      spec = { command: a.bin, args: [...a.args, ...photocraftArgs(a, [...new Set([...roots(), shareDir])], shareDir)] };
    }
    if (!spec) throw new Error(`No MCP server named ${name}. Known: ${[...new Set([...Object.keys(configured()), 'photocraft'])].join(', ')}. Others are added on the server in ${appsFile}.`);
    const key = JSON.stringify(spec);
    let c = open.get(name);
    if (c && (c.key !== key || !(await c.promise.then((x) => x.alive(), () => false)))) { c.promise.then((x) => x.close(), () => {}); clearTimeout(c.timer); open.delete(name); c = null; }
    if (!c) { c = { key, promise: connectMcp(spec) }; open.set(name, c); c.promise.catch(() => open.delete(name)); }
    clearTimeout(c.timer);
    // an unused program is closed after 15 minutes
    c.timer = setTimeout(() => { open.delete(name); c.promise.then((x) => x.close(), () => {}); }, 15 * 60 * 1000);
    c.timer.unref?.();
    return c.promise;
  }

  async function status() {
    const own = await Promise.all(Object.keys(PROGRAMS).map(app));
    return { programs: own.map(({ bin, args, ...a }) => ({ ...a, path: bin })), servers: [...new Set([...(own.find((a) => a.name === 'photocraft')?.installed ? ['photocraft'] : []), ...Object.keys(configured())])], configFile: appsFile };
  }

  return { app, status, talk, gimp, gimpFilters, blender, photocraft, shareDir,
    close() { for (const c of open.values()) { clearTimeout(c.timer); c.promise.then((x) => x.close(), () => {}); } open.clear(); } };
}
