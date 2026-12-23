// node --test rrweb/relay/merge.test.mjs   (rapidraw_merge, the RapidRAW bridge is faked)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcp, loadMcpData } from './mcp.mjs';
import { shot, findSets, mergeSettings, mergeWarnings, copyableEdit, jpegSize } from './merge.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-merge-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const photo = (name) => { const p = path.join(dir, name); if (!fs.existsSync(p)) fs.writeFileSync(p, 'x'); return p; };
const abc = ['a.raf', 'b.raf', 'c.raf'].map(photo);

const exifOf = new Map();
const sidecars = new Map();
let calls = [];
let onStart = () => ({});
let failSave = null;
// SOI, SOF0 with 80 x 60
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 60, 0, 80, 1, 1, 0x11, 0, 0xff, 0xd9]);
const bridge = async (cmd, args) => {
  calls.push([cmd, args]);
  switch (cmd) {
    case 'read_exif_for_paths': return Object.fromEntries(args.paths.map((p) => [p, exifOf.get(p) ?? {}]));
    case 'load_metadata': return { adjustments: structuredClone(sidecars.get(args.path) ?? {}) };
    case 'save_metadata_and_update_thumbnail': sidecars.set(args.path, args.adjustments); return null;
    case 'generate_preview_for_path': return JPEG;
    case 'rrweb_measure_images': return args.paths.map(() => ({ noise: 2, median: 0.3 }));
    case 'start_merge': mcp.onEvent('merge-progress', `Processing '${path.basename(args.paths[0])}'`); return { base64: 'data:image/jpeg;base64,QUJD', overlayBase64: null, width: 80, height: 60, imageCount: args.paths.length, excludedCount: 0, unalignedCount: 0, projection: null, ...(await onStart(args)) };
    case 'update_merge_preview': return { base64: 'data:image/jpeg;base64,REVG', overlayBase64: null, width: 90, height: 60, imageCount: 3, excludedCount: 0, unalignedCount: 0, projection: args.settings.projection };
    case 'save_merge': if (failSave) throw new Error(failSave); return photo('a_Burst.dng');
    case 'list_images_in_dir': return [...exifOf.keys()].map((p) => ({ path: p }));
    default: return null;
  }
};
const mcp = createMcp({ bridge, within: async (p) => { if (!p.startsWith(dir)) throw new Error('outside'); return p; }, library: () => dir, config: {}, dataDir: dir, data: loadMcpData(), log: { log() {}, warn() {} } });
const call = async (args) => mcp.dispatch({ method: 'tools/call', params: { name: 'rapidraw_merge', arguments: args } });
const json = (r) => { assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content.at(-1).text); };
async function job(args) {
  const { jobId } = json(await call(args));
  await mcp.jobs.wait(jobId, 5000);
  return mcp.jobs.view(mcp.jobs.get(jobId), { full: true });
}
const names = () => calls.map(([c]) => c).filter((c) => c.includes('merge'));

const at = (name, s, { ms = '00', t = '1/250 s', f = 'f/2.8', iso = '6400', mm = '50 mm', bias } = {}) => shot(`/p/${name}`,
  { DateTimeOriginal: `2026:11:08 21:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`, SubSecTimeOriginal: ms, ExposureTime: t, FNumber: f, PhotographicSensitivity: iso, FocalLength: mm, Model: 'X-T5', ...(bias ? { ExposureBiasValue: bias } : {}) });

test('EXIF as RapidRAW writes it', () => {
  const s = at('a', 5, { ms: '25', t: '1/4 s', f: 'f/2', iso: '100', bias: '-1.33 EV' });
  assert.equal(s.time, Date.UTC(2026, 10, 8, 21, 0, 5, 250));
  assert.equal(s.ev, Math.log2(0.25 * 100 / 4));
  assert.equal(s.bias, -1.33);
  assert.equal(shot('/x', {}).time, undefined);
  assert.equal(shot('/x', { DateTimeOriginal: '2008-10-29 20:05:00' }).time, Date.UTC(2008, 9, 29, 20, 5));
});

test('find: bursts, brackets and possible panoramas; RAW before JPEG; single photos and changes of zoom are left alone', () => {
  const { sets } = findSets([
    ...[0, 1, 2, 3, 4].map((i) => at(`burst${i}.RAF`, 10, { ms: `${i}0` })), at('burst0.JPG', 10), at('burst0_Burst.dng', 10),
    at('single.RAF', 60),
    // two brackets of three, one after the other
    ...['1/125 s', '1/500 s', '1/30 s', '1/125 s', '1/500 s', '1/30 s'].map((t, i) => at(`br${i}.RAF`, 100 + i, { t, bias: ['0 EV', '-2 EV', '2 EV'][i % 3] })),
    ...[0, 1, 2].map((i) => at(`pano${i}.RAF`, 200 + i * 4)),
    at('zoom1.RAF', 300), at('zoom2.RAF', 302, { mm: '105 mm' }),
  ]);
  assert.deepEqual(sets.map((s) => [s.kind, s.count]), [['burst', 5], ['bracket', 3], ['bracket', 3], ['panorama', 3]]);
  assert.ok(sets[0].paths.every((p) => p.endsWith('.RAF')));
  assert.equal(sets[1].confidence, 'high');
  assert.equal(sets[3].confidence, 'low');
  assert.deepEqual(findSets([at('a', 1), at('b', 1)]).sets.map((s) => s.kind), ['panorama'], 'two frames are no burst');
});

test('find: exposure drifting with the stage light is no bracket', () => {
  const { sets } = findSets(['1/250 s', '1/320 s', '1/250 s', '1/200 s', '1/250 s'].map((t, i) => at(`d${i}`, 10, { ms: `${i}0`, t })));
  assert.deepEqual(sets.map((s) => s.kind), ['burst']);
});

test('settings: defaults of the app, unknown and wrong ones are refused by kind', () => {
  assert.deepEqual(mergeSettings('panorama', { projection: 'cylindrical' }), { autoCrop: true, boundaryWarp: 0, exposureCompensation: true, projection: 'cylindrical' });
  assert.throws(() => mergeSettings('burstDenoise', { autoCrop: true }), /has no setting/);
  assert.throws(() => mergeSettings('panorama', { boundaryWarp: 200 }), /0 to 100/);
  assert.throws(() => mergeSettings('nope'), /kind must be/);
  assert.match(mergeWarnings('hdr', [at('a', 1), at('b', 1)])[0], /no bracket/);
  assert.match(mergeWarnings('burstDenoise', [at('a', 1), at('b', 1, { t: '1/30 s' })])[0], /exposures differ/);
  assert.deepEqual(mergeWarnings('burstDenoise', [at('a', 1), at('b', 1)]), []);
});

test('of an edit only the look is copied', () => {
  assert.deepEqual(copyableEdit({ exposure: 1, hsl: { reds: { hue: 4 } }, crop: {}, masks: [1], aiPatches: [1], aiDenoiseEnabled: true, rotation: 2, toneMapper: 'agx', cameraMatch: true }), { exposure: 1, hsl: { reds: { hue: 4 } } });
  assert.deepEqual(jpegSize(JPEG), { width: 80, height: 60 });
});

test('preview keeps the merge, show returns the pictures, merge saves the chosen variant without a second analysis', async () => {
  calls = [];
  const v = await job({ action: 'preview', kind: 'panorama', paths: abc, variants: [{}, { projection: 'cylindrical' }] });
  assert.equal(v.state, 'done', v.error);
  assert.deepEqual(names(), ['start_merge', 'update_merge_preview']);
  const shown = await call({ action: 'show', jobId: v.jobId });
  assert.deepEqual(shown.content.map((c) => c.type), ['image', 'image', 'text']);
  assert.equal(shown.content[1].data, 'REVG');
  const s = await job({ action: 'merge', jobId: v.jobId, variant: 1 });
  assert.equal(s.state, 'done', s.error);
  assert.deepEqual(names(), ['start_merge', 'update_merge_preview', 'save_merge', 'discard_merge']);
  assert.equal(calls.find(([c]) => c === 'save_merge')[1].settings.projection, 'cylindrical');
  assert.ok(s.summary.path.endsWith('a_Burst.dng') && s.summary.bytes > 0);
  // the merge is gone: saving again analyses again
  calls = [];
  await job({ action: 'merge', jobId: v.jobId });
  assert.deepEqual(names().slice(0, 2), ['start_merge', 'save_merge']);
});

test('merge copies the look of a frame, measures the noise of a burst', async () => {
  sidecars.set(abc[1], { exposure: 0.7, masks: [{ id: 'm' }] });
  onStart = () => ({ reference: abc[2] });
  const s = await job({ action: 'merge', kind: 'burstDenoise', paths: abc, copyEditFrom: abc[1] });
  assert.equal(s.state, 'done', s.error);
  assert.deepEqual(s.summary.copiedEdit, ['exposure']);
  assert.equal(sidecars.get(s.summary.path).exposure, 0.7);
  assert.ok(s.summary.noise);
  assert.equal(s.summary.reference, abc[2], 'the frame that moving things come from');
  assert.ok(calls.some(([cmd, args]) => cmd === 'generate_preview_for_path' && args.path === abc[2]), 'noise is compared with that frame');
});

test('a failed or cancelled merge is discarded', async () => {
  calls = [];
  failSave = 'disk full';
  const f = await job({ action: 'merge', kind: 'hdr', paths: abc });
  failSave = null;
  assert.equal(f.state, 'failed');
  assert.equal(names().at(-1), 'discard_merge');
  calls = [];
  let stop;
  onStart = () => new Promise((_, rej) => { stop = () => rej(new Error('The merge was cancelled.')); });
  const { jobId } = json(await call({ action: 'merge', kind: 'hdr', paths: abc }));
  while (!stop) await new Promise((r) => setTimeout(r, 5));
  assert.match((await call({ action: 'discard' })).content[0].text, /is running/);
  // tabs while a job merges: refused, and closing their window ends nothing
  const ws = { readyState: 1 };
  assert.match(mcp.tabGuard('start_merge', ws).error, /AI client/);
  assert.deepEqual(mcp.tabGuard('discard_merge', ws), { result: null });
  assert.equal(mcp.tabGuard('load_image', ws), null);
  mcp.jobs.cancel(jobId);
  assert.equal(names().at(-1), 'discard_merge', 'cancel reaches RapidRAW at once');
  stop();
  await mcp.jobs.wait(jobId, 5000);
  onStart = () => ({});
  assert.equal(mcp.jobs.get(jobId).state, 'cancelled');
});

test('a merge window in the editor is not thrown away', async () => {
  const ws = { readyState: 1 };
  assert.equal(mcp.tabGuard('start_merge', ws), null);
  assert.match((await call({ action: 'merge', kind: 'hdr', paths: abc })).content[0].text, /merge window is open/);
  mcp.tabGuard('discard_merge', ws);
  assert.equal((await job({ action: 'merge', kind: 'hdr', paths: abc })).state, 'done');
  mcp.tabGuard('start_merge', ws);
  mcp.dropClient(ws);
  assert.equal((await job({ action: 'merge', kind: 'hdr', paths: abc })).state, 'done', 'a closed tab holds nothing');
});

test('what cannot be merged is refused before a job starts', async () => {
  const refused = async (args, re) => { const r = await call(args); assert.ok(r.isError); assert.match(r.content[0].text, re); };
  await refused({ action: 'merge', kind: 'hdr', paths: [abc[0]] }, /at least two/);
  await refused({ action: 'merge', kind: 'hdr', paths: [abc[0], `${abc[0]}?vc=1`] }, /same photo/);
  await refused({ action: 'merge', kind: 'hdr', paths: [abc[0], '/etc/passwd'] }, /outside/);
  await refused({ action: 'merge', kind: 'hdr', paths: [abc[0], path.join(dir, 'gone.raf')] }, /not found/);
  await refused({ action: 'merge', kind: 'hdr', paths: [abc[0], photo('a.jpg')] }, /same shot/);
  await refused({ action: 'merge', kind: 'hdr', paths: abc, copyEditFrom: photo('z.raf') }, /one of the merged/);
  await refused({ action: 'show', jobId: 'nope' }, /no merge preview/);
});

test('find tests its proposals: no overlap drops a panorama, a common view makes it a burst', async () => {
  const set = (name, start, step, n) => Array.from({ length: n }, (_, i) => { const p = photo(`${name}${i}.raf`); const s = start + step * i;
    exifOf.set(p, { DateTimeOriginal: `2026:11:08 20:00:${String(Math.floor(s)).padStart(2, '0')}`, SubSecTimeOriginal: String(Math.round((s % 1) * 100)).padStart(2, '0'), ExposureTime: '1/500 s', FNumber: 'f/4', PhotographicSensitivity: '800', Model: 'X' }); return p; });
  set('wide', 0, 3, 3); set('burst', 20, 0.2, 4); set('mixed', 35, 4, 2); set('same', 50, 3, 3);
  let n = 0;
  onStart = ({ kind }) => { if (kind !== 'panorama') return {}; n++; if (n === 1) throw new Error('No suitable matches'); return n === 2 ? { width: 200 } : { width: 80 }; };
  const v = await job({ action: 'find', minFrames: 3 });
  onStart = () => ({});
  assert.equal(v.state, 'done', v.error);
  assert.deepEqual(v.summary.sets.map((s) => [s.kind, path.basename(s.paths[0])]), [['panorama', 'wide0.raf'], ['burst', 'burst0.raf'], ['burst', 'same0.raf']]);
  assert.equal(v.summary.noOverlap, 1);
  assert.equal(v.summary.sets[0].confidence, 'high');
  const p2 = json(await call({ action: 'find', jobId: v.jobId, offset: 1, limit: 1 }));
  assert.equal(p2.sets.length, 1);
  assert.equal(p2.nextOffset, 2);
  exifOf.clear();
});
