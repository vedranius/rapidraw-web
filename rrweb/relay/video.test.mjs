// node --test rrweb/relay/video.test.mjs   (no RapidRAW needed: its commands are faked; the project itself is built by
// the real code of rrweb/bridge/video.ts when the packages of the UI are installed)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJobs } from './jobs.mjs';
import { beatsPerCut, canvas, checkArgs, createVideo, frameRate, projectBody, VIDEO_TOOL } from './video.mjs';

const TICKS = 705_600_000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-video-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name, content = 'x') => { const f = path.join(dir, name); fs.writeFileSync(f, content); return f; };

let builder = null;
try {
  const { build } = await import('vite');
  const out = path.join(dir, 'bridge');
  await build({ configFile: false, logLevel: 'silent', root: path.dirname(fileURLToPath(import.meta.url)),
    build: { outDir: out, ssr: fileURLToPath(new URL('../bridge/video.ts', import.meta.url)), rollupOptions: { output: { entryFileNames: 'video.mjs' } } }, ssr: { noExternal: true } });
  builder = (await import(pathToFileURL(path.join(out, 'video.mjs')))).videoCommands;
} catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
const needsUi = { skip: builder ? false : 'the packages of the UI are not installed' };

const still = { duration: 0, width: 6000, height: 4000, fps: 0, hasVideo: true, hasAudio: false, isStill: true, isRaw: true, hdr: false };
const moving = { ...still, duration: 4, width: 1920, height: 1080, fps: 25, hasAudio: true, isStill: false, isRaw: false };
const beats = { tempo: 120, beats: Array.from({ length: 40 }, (_, i) => 0.2 + i * 0.5), downbeats: Array.from({ length: 10 }, (_, i) => 0.7 + i * 2) };

function setup(overrides = {}) {
  const calls = [];
  let plan = null;
  const bridge = async (cmd, args, opts) => {
    calls.push([cmd, args, opts]);
    if (overrides[cmd]) return overrides[cmd](args, opts);
    switch (cmd) {
      case 'video_probe': return args.path.endsWith('.mp4') ? moving : args.path.endsWith('.mp3') ? { ...moving, duration: 20, hasVideo: false } : still;
      case 'load_metadata': return { adjustments: args.path.includes('edited') ? { exposure: 0.5 } : null };
      case 'video_beats': return beats;
      case 'video_new_project_path': return path.join(args.folder, `${args.name}.rrproj`);
      case 'video_set_project': return 7;
      case 'video_save_project': { fs.writeFileSync(args.path, JSON.stringify({ settings: {}, videoTracks: [], media: [] })); return null; }
      case 'video_encoders': return [{ codec: 'h264', encoder: 'libopenh264', hardware: false }];
      case '__rr_video_build': plan = args.plan; if (builder) return builder.__rr_video_build(args); return { project: { looks: {}, media: [] }, warnings: [], seconds: 6 };
      case '__rr_video_prepare': return { project: args.project, titleKeys: {}, stabilize: [] };
      default: return null;
    }
  };
  const jobs = createJobs({});
  const video = createVideo({ bridge, jobs, submit: jobs.submit, text: (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] }),
    checkPath: async (p) => { if (!p.startsWith(dir)) throw new Error('Outside the photo folders'); return p; }, merge: (a, b) => ({ ...a, ...b }),
    checkPatch: (p) => { if ('bogus' in p) throw new Error('Unknown adjustment keys: bogus'); }, isEdited: (a) => Object.keys(a).length > 0 });
  const call = async (args) => JSON.parse((await video.rapidraw_video(args)).content.at(-1).text);
  return { call, calls, jobs, plan: () => plan };
}
const clips = (project) => project.videoTracks[0].items;
const saved = (calls) => { // the project that was sent to RapidRAW
  const raw = calls.find(([c]) => c === 'video_set_project')[2].raw;
  const n = raw.readUInt32LE(0);
  return { ...JSON.parse(raw.subarray(4 + n)), looks: JSON.parse(raw.subarray(4, 4 + n)).looks };
};

test('sizes, frame rates, beats per cut', () => {
  assert.deepEqual(canvas(9 / 16, 1080), { width: 1080, height: 1920 });
  assert.deepEqual(canvas(4 / 5, 540), { width: 540, height: 676 });
  assert.deepEqual(canvas(16 / 9, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(frameRate(23.98), { num: 24000, den: 1001 });
  assert.deepEqual(frameRate(29.97), { num: 30000, den: 1001 });
  assert.deepEqual(frameRate(119.88), { num: 60, den: 1 });
  assert.deepEqual(frameRate(undefined), { num: 30, den: 1 });
  assert.equal(beatsPerCut(beats, 2), 4);
  assert.equal(beatsPerCut(beats, 0.6), 1);
});

test('arguments are checked', async () => {
  const bad = (args, message) => assert.throws(() => checkArgs(args, VIDEO_TOOL.inputSchema), message);
  bad({}, /action is missing/);
  bad({ action: 'post' }, /action must be one of/);
  bad({ action: 'create', titles: [{ text: 'A', color: 'red' }] }, /titles\[0\]\.color must look like/);
  bad({ action: 'create', items: [{ path: '/a', speed: 99 }] }, /items\[0\]\.speed must be between 0\.1 and 16/);
  bad({ action: 'create', beat: 1 }, /unknown option beat/);
  const { call } = setup();
  const a = file('a.jpg');
  await assert.rejects(call({ action: 'create', paths: [a] }), /Pass format/);
  await assert.rejects(call({ action: 'create', paths: ['/etc/passwd'], format: '1:1' }), /Outside/);
  await assert.rejects(call({ action: 'create', paths: [a], format: '1:1', folder: dir }), /allowRisky/);
  await assert.rejects(call({ action: 'create', items: [{ path: a, speed: 2 }], format: '1:1' }), /is for clips/);
  await assert.rejects(call({ action: 'create', items: [{ path: a, adjustments: { bogus: 1 } }], format: '1:1' }), /Unknown adjustment/);
  await assert.rejects(call({ action: 'create', paths: [a], format: '1:1', music: { path: a } }), /music must be/);
  await assert.rejects(call({ action: 'export', project: a }), /\.rrproj/);
});

test('the body of a project has its looks in front', () => {
  const body = projectBody({ name: 'x', looks: { l: { exposure: 1 } } });
  const n = body.readUInt32LE(0);
  assert.deepEqual(JSON.parse(body.subarray(4, 4 + n)), { base: null, keep: [], looks: { l: { exposure: 1 } } });
  assert.deepEqual(JSON.parse(body.subarray(4 + n)), { name: 'x' });
});

test('create: photos cut on the bars of the music', needsUi, async () => {
  const { call, calls } = setup();
  const r = await call({ action: 'create', format: '9:16', name: 'reel', music: { path: file('m.mp3') }, items: [{ path: file('a.jpg'), focus: [0.9, 0.5] }, { path: file('edited.jpg') }, { path: file('c.jpg'), motion: 'orbitLeft' }] });
  const project = saved(calls);
  const items = clips(project);
  assert.equal(r.everyBeats, 4);
  assert.deepEqual(items.map((i) => (i.start + i.duration) / TICKS), [2.7, 4.7, 6.7].map((t) => Math.round(t * 30) / 30));
  assert.equal(r.cutsOnBeat, 2);
  assert.equal(project.audioTracks[0].items[0].duration, items[2].start + items[2].duration);
  assert.ok(project.audioTracks[0].items[0].fadeOut > 0);
  // focus: as far right as the picture reaches (6000x4000 in 9:16 is 2.67 frames wide)
  assert.equal(items[0].fit, 'fill');
  assert.ok(Math.abs(items[0].transform.x.keys?.[0].value ?? items[0].transform.x.value) > 0.7);
  // no focus and most of it cut off: the whole photo on a blurred background
  assert.equal(items[1].fit, 'blur');
  assert.equal(project.looks[items[1].look].exposure, 0.5);
  assert.equal(items[0].look, null);
  assert.ok(items[2].camera && !items[0].camera);
});

test('create: length is shared, clips keep what they have, transitions overlap', needsUi, async () => {
  const { call, calls } = setup();
  const r = await call({ action: 'create', format: '16:9', length: 12, items: [{ path: file('a.jpg') }, { path: file('v.mp4'), in: 1, out: 3 }, { path: file('c.jpg') }] });
  const [a, v, c] = clips(saved(calls));
  assert.ok(Math.abs(r.seconds - 12) < 0.1, `${r.seconds}`);
  assert.equal(v.sourceIn, TICKS);
  assert.equal(v.duration, 2 * TICKS);
  assert.equal(v.muted, false);
  assert.ok(Math.abs(a.duration - c.duration) <= TICKS / 25);
  assert.equal(v.transitionIn.kind, 'dissolve');
  assert.equal(v.start, a.start + a.duration - v.transitionIn.duration);
  assert.equal(r.fps, 25);
});

test('sweep covers a wide photo from edge to edge', needsUi, async () => {
  const { call, calls } = setup();
  await call({ action: 'create', format: '9:16', paths: [file('a.jpg')], motion: 'sweepRight' });
  const { x } = clips(saved(calls))[0].transform;
  const reach = ((6000 / 4000) / (9 / 16) - 1) / 2;
  assert.deepEqual(x.keys.map((k) => Math.round(k.value * 1000)), [reach, -reach].map((v) => Math.round(v * 1000)));
});

test('export runs as a job with progress, never over an existing file, and can be cancelled', async () => {
  const project = file('p.rrproj', JSON.stringify({ settings: { width: 1080, height: 1920 }, videoTracks: [], media: [{ kind: 'image', path: file('a.jpg') }] }));
  file('p.mp4');
  let release;
  const { call, calls, jobs } = setup({
    video_export: async ({ request }, { channel }) => {
      channel.on({ frame: 3, total: 10, stage: 'encoding' });
      if (release !== undefined) await new Promise((_, no) => { release = () => no(new Error('Export cancelled')); });
      fs.writeFileSync(request.outputPath, 'video');
      return request.outputPath;
    },
    video_cancel_export: () => { release?.(); return null; },
  });
  const { jobId } = await call({ action: 'export', project, size: 540, loudness: 'streaming' });
  await jobs.wait(jobId, 3000);
  const job = jobs.view(jobs.get(jobId));
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.summary.path, path.join(dir, 'p 2.mp4'));
  assert.equal(job.total, 10);
  const { request } = calls.find(([c]) => c === 'video_export')[1];
  assert.equal(request.loudness, -14);
  assert.deepEqual(calls.find(([c]) => c === '__rr_video_prepare')[1].size, { width: 540, height: 960 });
  release = null;
  const second = (await call({ action: 'export', project })).jobId;
  while (!release) await new Promise((r) => setTimeout(r, 5));
  jobs.cancel(second);
  await jobs.wait(second, 3000);
  assert.equal(jobs.get(second).state, 'cancelled');
  await assert.rejects(call({ action: 'export', project, codec: 'av1' }), /cannot encode av1/);
  const lost = file('lost.rrproj', JSON.stringify({ settings: {}, media: [{ kind: 'image', path: path.join(dir, 'gone.jpg') }] }));
  await assert.rejects(call({ action: 'export', project: lost }), /missing: .*gone\.jpg/);
});
