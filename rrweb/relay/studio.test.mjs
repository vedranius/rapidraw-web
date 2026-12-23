// node --test rrweb/relay/studio.test.mjs   (the studio with stand-ins for RapidRAW, PhotoCraft, GIMP and Blender)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { LOOKS, analyseFaces, analyseMask, checkRecipe, createStudio, fill, hsv, readPng, stageColors, toneVars, tones } from './studio.mjs';
import { cleanEnv, createApps } from './apps.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-studio-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** An RGB PNG; pixel(x, y) gives [r, g, b] */
function png(w, h, pixel) {
  const raw = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(pixel(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type, body) => { const b = Buffer.alloc(12 + body.length); b.writeUInt32BE(body.length); b.write(type, 4, 'latin1'); body.copy(b, 8); return b; };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function tiff(w, h) {
  const b = Buffer.alloc(8 + 2 + 24 + 4);
  b.write('II'); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4); b.writeUInt16LE(2, 8);
  [[256, w], [257, h]].forEach(([tag, v], i) => { const o = 10 + i * 12; b.writeUInt16LE(tag, o); b.writeUInt16LE(4, o + 2); b.writeUInt32LE(1, o + 4); b.writeUInt32LE(v, o + 8); });
  return b;
}
const body = (x, y) => x >= 40 && x < 60 && y >= 20;
const maskPng = png(100, 80, (x, y) => (body(x, y) ? [255, 255, 255] : [0, 0, 0]));
const photoPng = png(100, 80, (x, y) => (body(x, y) ? [90, 70, 60] : x < 50 ? [220, 60, 10] : [10, 120, 220]));

test('the performer, the light colours and the tones are read from the pixels', () => {
  const m = readPng(maskPng);
  const where = analyseMask(m);
  assert.equal(where.box[0], 0.4);
  assert.equal(where.box[2], 0.6);
  assert.ok(where.box[1] >= 0.24 && where.box[1] < 0.35 && where.box[3] > 0.95);
  assert.ok(Math.abs(where.head[0] - 0.5) < 0.02 && where.head[1] < 0.4);
  assert.equal(analyseMask(readPng(png(100, 80, () => [0, 0, 0]))), null, 'an empty mask is nobody');
  const [a, b] = stageColors(readPng(photoPng));
  assert.notEqual(a, b);
  const t = tones(readPng(photoPng), m);
  assert.ok(t.lift > 0, 'a dark performer is lifted');
  const v = toneVars(t);
  assert.ok(v.dim >= 0 && v.dim <= 0.82 && v.lo < v.hi);
});

test('a raised arm is not the head, and the face mask gives the biggest face', () => {
  const round = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 < r * r;
  const singer = (x, y) => round(x, y, 100, 60, 15) || (x > 75 && x < 125 && y > 78) || (x > 66 && x < 78 && y > 12 && y < 100);
  const { head, headSize } = analyseMask(readPng(png(200, 160, (x, y) => (singer(x, y) ? [255, 255, 255] : [0, 0, 0]))));
  assert.ok(Math.abs(head[0] - 0.5) < 0.04 && Math.abs(head[1] - 60 / 160) < 0.06, `head at ${head}`);
  assert.ok(headSize > 0.05 && headSize < 0.16, `size ${headSize}`);
  const faces = analyseFaces(readPng(png(200, 160, (x, y) => (round(x, y, 30, 30, 4) || round(x, y, 140, 60, 12) ? [255, 255, 255] : [0, 0, 0]))));
  assert.ok(Math.abs(faces.head[0] - 0.7) < 0.01 && Math.abs(faces.head[1] - 0.36) < 0.02);
  assert.equal(faces.faces.length, 2, 'every face is known, the biggest first');
  assert.equal(analyseFaces(readPng(png(20, 20, () => [0, 0, 0]))), null);
});

test('one light colour gets a neighbour, not its opposite', () => {
  const hueOf = (c) => hsv(...[1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)))[0];
  for (const rgb of [[220, 20, 20], [20, 60, 220], [200, 30, 220]]) {
    const [a, b] = stageColors(readPng(png(40, 40, () => rgb))).map(hueOf);
    const d = Math.abs(a - b);
    assert.ok(Math.min(d, 360 - d) <= 65 && a !== b, `${rgb}: ${a} and ${b}`);
  }
});

test('without a face the head comes from the outline, and the edit stays as it was', async () => {
  const s = studioWith({ face: false });
  const out = await s.studio.run(s.ctx, { paths: [s.photo], looks: ['glitch'], longEdge: 1500 });
  assert.equal(out.failed.length, 0);
  assert.equal(s.ctx.job.results[0].performer.face, undefined);
  assert.deepEqual(s.sidecar, s.edit);
});

test('every built-in look is a valid recipe and names the programs it needs', () => {
  for (const l of LOOKS) assert.deepEqual([...checkRecipe(l)].sort(), [...l.needs].sort(), l.id);
});

test('recipes are data: file commands, unknown programs and wrong order are refused', () => {
  const end = { app: 'photocraft', layers: [] };
  assert.throws(() => checkRecipe({ steps: [{ app: 'bash', as: 'x' }, end] }), /app must be/);
  assert.throws(() => checkRecipe({ steps: [end, end] }), /last step/);
  assert.throws(() => checkRecipe({ steps: [{ app: 'photocraft', layers: [{ id: 'file.saveAs' }] }] }), /not for recipes/);
  assert.throws(() => checkRecipe({ steps: [{ app: 'photocraft', layers: [{ place: 'nope' }] }] }), /nothing named/);
  assert.throws(() => checkRecipe({ steps: [{ app: 'gimp', as: '../x', filters: [{ op: 'gegl:mirrors' }] }, end] }), /"as"/);
});

test('fill puts in values and lengths', () => {
  assert.deepEqual(fill({ a: '$x', b: ['2%', '$nope', 'text'], c: 4 }, { x: 0.25 }, 1000), { a: 0.25, b: [20, '$nope', 'text'], c: 4 });
});

// --- a whole job ---

function studioWith({ noise = 1, iso = 200, face = true, failGimp, coverage = true, white = 0, edit = { exposure: 0.4, masks: [{ name: 'Mine' }] } } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'job-'));
  const photo = path.join(dir, 'a.raf');
  fs.writeFileSync(photo, 'raw');
  const seen = { exports: [], commands: [], saved: [], freed: 0, whites: white };
  const sidecars = new Map([[photo, structuredClone(edit)]]);
  const sidecarOf = (p) => sidecars.get(p) ?? {};
  const bridge = async (cmd, args) => {
    if (cmd === 'load_metadata') return { adjustments: structuredClone(sidecarOf(args.path)) };
    if (cmd === 'rrweb_resolve_ai') return [face || !sidecarOf(args.paths[0]).masks.some((m) => m.name === 'Studio face') ? { ok: true } : { ok: false, error: 'No faces found' }];
    if (cmd === 'save_metadata_and_update_thumbnail') { sidecars.set(args.path, args.adjustments); seen.saved.push(args.path); }
    if (cmd === 'rrweb_release_ai') seen.freed++;
    return null;
  };
  const proc = {
    load: async (p) => structuredClone(sidecarOf(p)),
    patchPhoto: async (p, patch) => { sidecars.set(p, { ...sidecarOf(p), ...patch }); },
    exportPhotos: async (ctx, [p], o) => {
      seen.exports.push(o);
      fs.mkdirSync(o.folder, { recursive: true });
      const output = path.join(o.folder, `a.${o.format === 'tiff' ? 'tif' : 'png'}`);
      fs.writeFileSync(output, o.format === 'tiff' ? tiff(1500, 1000) : photoPng);
      if (o.exportMasks) fs.writeFileSync(path.join(o.folder, 'a_mask_0_alpha.png'), coverage ? maskPng : png(100, 80, () => [0, 0, 0]));
      return [{ path: p, output }];
    },
    measureSource: async () => ({ noise }),
    exif: async ([p]) => ({ [p]: { PhotographicSensitivity: String(iso) } }),
    measureFiles: async () => [{ median: 0.3, whiteClip: seen.whites-- > 0 ? 0.6 : 0, blackClip: 0 }],
  };
  const apps = {
    status: async () => ({ programs: [{ name: 'photocraft', installed: true }, { name: 'gimp', installed: true }, { name: 'blender', installed: false }] }),
    gimp: async (d, { output }) => { if (failGimp) throw new Error('GIMP: broken'); fs.writeFileSync(output, 'x'); return { size: [1500, 1000] }; },
    blender: async (d, { output }) => { fs.writeFileSync(output, 'x'); return { output, device: 'CPU' }; },
    photocraft: async ({ read, write }) => {
      assert.deepEqual(read, [write], 'PhotoCraft sees only the work folder');
      return { close() {}, call: async (name, args) => {
        seen.commands.push(name === 'command_run' ? args.id : name);
        if (name === 'doc_save') fs.writeFileSync(args.path, 'picture');
        return { content: [{ type: 'text', text: '{}' }] };
      } };
    },
  };
  const job = { results: [] };
  const ctx = { job, log() {}, progress() {}, checkCancelled() {}, onCancel() {}, result: (r) => job.results.push(r) };
  return { dir, photo, seen, ctx, get sidecar() { return sidecars.get(photo); }, studio: createStudio({ apps, proc, bridge, dataDir: path.join(dir, 'data'), log: {} }), edit };
}

test('one call makes a picture and a layered file, and leaves the edit of the photo as it was', async () => {
  const s = studioWith();
  const spec = { paths: [s.photo], looks: ['glitch', 'stadium-beams'], longEdge: 1500 };
  const out = await s.studio.run(s.ctx, spec);
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'Studio')).sort(), ['a-glitch.jpg', 'a-glitch.psd', 'a-stadium-beams.jpg', 'a-stadium-beams.psd']);
  assert.deepEqual(s.sidecar, s.edit);
  assert.ok(s.seen.commands.includes('select.saveSelection'));
  assert.ok(s.seen.saved.length && !s.seen.saved.includes(s.photo), 'only the copy gets masks, a killed job leaves no trace');
  assert.equal(s.seen.freed, 3, 'the AI models are freed after each mask and after the photo');
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'data', 'studio-work')), [], 'work files are gone');
  // again: nothing is overwritten
  await s.studio.run(s.ctx, { paths: [s.photo], looks: ['glitch'], longEdge: 1500, master: 'none' });
  assert.equal(fs.readdirSync(path.join(s.dir, 'Studio')).length, 5);
});

test('a photo that is already edited keeps its edit, an unedited one gets the grade of the look', async () => {
  for (const edited of [true, false]) {
    const s = studioWith();
    await s.studio.run(s.ctx, { paths: [s.photo], looks: ['glitch'], longEdge: 1500, isEdited: () => edited });
    const photo = s.seen.exports.find((o) => o.format === 'tiff');
    assert.equal(photo.adjustments.contrast === undefined, edited);
  }
});

test('a noisy photo is denoised for the picture, its edit stays as it was', async () => {
  const run = async (o, spec = {}) => {
    const s = studioWith(o);
    await s.studio.run(s.ctx, { paths: [s.photo], looks: ['glitch'], longEdge: 1500, ...spec });
    assert.deepEqual(s.sidecar, s.edit);
    return s.seen.exports.find((e) => e.format === 'tiff').adjustments;
  };
  assert.equal((await run({ noise: 30 })).aiDenoiseEnabled, true);
  assert.equal((await run({ noise: 0.1 })).aiDenoiseEnabled, undefined, 'a clean one is left alone');
  assert.equal((await run({ noise: 0.6, iso: 12800 })).aiDenoiseMethod, 'ai', 'a dark RAW measures clean, its ISO tells');
  assert.equal((await run({ noise: 0.6, iso: 6400 })).aiDenoiseMethod, 'bm3d');
  assert.equal((await run({ noise: 0.6 }, { denoise: 'ai' })).aiDenoiseMethod, 'ai', 'asked for by name it always runs');
  assert.equal((await run({ noise: 30 }, { denoise: 'keep' })).aiDenoiseEnabled, undefined);
  const own = { aiDenoiseEnabled: true, aiDenoiseMethod: 'bm3d', aiDenoiseAmount: 33, masks: [] };
  assert.equal((await run({ noise: 30, edit: own })).aiDenoiseAmount, 33, 'the photographer has chosen already');
});

test('a failed look does not stop the others, and resume makes only that one', async () => {
  const s = studioWith({ failGimp: true });
  const spec = { paths: [s.photo], looks: ['glitch', 'stadium-beams'], longEdge: 1500 };
  const out = await s.studio.run(s.ctx, spec);
  assert.deepEqual(out.failed.map((f) => f.look), ['glitch']);
  assert.deepEqual(spec.done, [`${s.photo}|stadium-beams`]);
});

test('too bright: built once more with less effect', async () => {
  const s = studioWith({ white: 1 });
  await s.studio.run(s.ctx, { paths: [s.photo], looks: ['stadium-beams'], longEdge: 1500 });
  assert.ok(s.ctx.job.results[0].strength < 1);
});

test('nobody in the photo: a look about the performer says so', async () => {
  const s = studioWith({ coverage: false });
  const id = LOOKS.find((l) => l.subject).id;
  await s.studio.run(s.ctx, { paths: [s.photo], looks: [id], longEdge: 1500, title: 'X' });
  assert.match(s.ctx.job.results[0].error, /needs a performer/);
});

test('the catalog tells which looks work with the installed programs', async () => {
  const list = await studioWith().studio.catalog();
  assert.equal(list.find((l) => l.id === 'glitch').available, true);
  assert.deepEqual(list.find((l) => l.id === 'stadium-beams').missing, ['blender']);
});

// --- other programs ---

test('other programs get no secrets and nothing of the AppImage', () => {
  const env = cleanEnv({ HOME: '/h', RR_AUTH: 'x', GH_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', APPDIR: '/tmp/.mount', LD_LIBRARY_PATH: '/tmp/.mount/lib', PATH: '/tmp/.mount/bin:/usr/bin' });
  assert.deepEqual(env, { HOME: '/h', PATH: '/usr/bin' });
});

const server = path.join(tmp, 'server.mjs');
fs.writeFileSync(server, `let b='';process.stdin.on('data',(d)=>{b+=d;for(let i;(i=b.indexOf('\\n'))>=0;){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id===undefined)continue;
const result=m.method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'t',version:'1'}}:m.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:JSON.stringify({...m.params.arguments,token:process.env.GH_TOKEN??null})}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');}});`);

test('an MCP server from mcp-apps.json can be used, an unknown one is refused', async () => {
  const dataDir = fs.mkdtempSync(path.join(tmp, 'apps-'));
  fs.writeFileSync(path.join(dataDir, 'mcp-apps.json'), JSON.stringify({ mcpServers: { mine: { command: process.execPath, args: [server] }, off: { command: 'x', disabled: true } } }));
  process.env.GH_TOKEN ??= 'secret';
  const apps = createApps({ dataDir, log: {} });
  try {
    const c = await apps.talk('mine');
    assert.deepEqual((await c.tools()).map((t) => t.name), ['echo']);
    assert.deepEqual(JSON.parse((await c.call('echo', { a: 1 })).content[0].text), { a: 1, token: null });
    assert.equal(await apps.talk('mine'), c, 'the connection is kept');
    await assert.rejects(apps.talk('off'), /No MCP server named off/);
  } finally { apps.close(); }
});

test('programs are found by their setting; an old one is named', { skip: process.platform === 'win32' }, async () => {
  const bin = (name, says) => { const f = path.join(tmp, name); fs.writeFileSync(f, `#!/bin/sh\necho "${says}"\n`, { mode: 0o755 }); return f; };
  const config = { apps: { photocraft: bin('pc', 'photocraft-cli 0.24.6'), gimp: bin('gimp', 'GIMP version 2.10.36'), blender: path.join(tmp, 'missing') } };
  const { programs } = await createApps({ dataDir: tmp, config, log: {} }).status();
  assert.deepEqual(programs.map((p) => p.installed), [true, false, false]);
  assert.match(programs[1].problem, /3\.0 or newer/);
});
