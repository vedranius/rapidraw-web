// node --test rrweb/relay/export.test.mjs   (export options of the MCP server)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProcessor } from './process.mjs';
import { exportSettings, checkExport, checkFolder, fillSequence, outputFormat, checkBasis, measureEdge, estimateExport } from './export.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-export-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const inside = async (p) => { const real = fs.realpathSync(p); if (!real.startsWith(fs.realpathSync(dir))) throw new Error(`Outside the photo folders: ${p}`); };
const ok = (exp, paths = ['/p/a.raf', '/p/b.raf']) => checkExport({ folder: '/out', ...exp }, paths, inside);

test('without options the settings are the ones of earlier versions, key by key', () => {
  assert.deepEqual(exportSettings({ folder: '/out', format: 'jpeg' }), { filenameTemplate: null, jpegQuality: 90, tiffBitDepth: 16, keepMetadata: true, preserveTimestamps: false, stripGps: false,
    resize: null, border: null, pad: null, watermark: null, exportMasks: false, preserveFolders: false, destinationType: 'customFolder', subfolder: '', fastDenoise: false });
  const small = exportSettings({ longEdge: 2048 }, { index: 0, total: 1 });
  assert.deepEqual(small.resize, { mode: 'longEdge', value: 2048, dontEnlarge: true });
  assert.equal(small.fastDenoise, true);
  assert.equal(outputFormat({}), 'jpg');
  assert.equal(outputFormat({ format: 'jxl' }), 'jxl');
});

test('every option reaches RapidRAW in its own format', () => {
  const s = exportSettings({ colorSpace: 'displayP3', hdr: true, dpi: 300, onConflict: 'skip', metadata: 'strip', alsoOriginal: true, resize: { mode: 'height', value: 900 }, border: { percent: 2 }, pad: { ratio: '4:5', color: '#000000' },
    watermark: { text: 'x', anchor: 'bottomCenter', margin: 3 }, preserveFolders: '/p' });
  assert.equal(s.colorSpace, 'displayP3');
  assert.deepEqual([s.hdr, s.hdrHeadroom, s.dpi, s.onConflict, s.keepMetadata, s.preserveFolders], [true, 2, 300, 'skip', false, true]);
  assert.deepEqual(s.pad, { ratioWidth: 4, ratioHeight: 5, color: '#000000' });
  assert.deepEqual(s.resize, { mode: 'height', value: 900, dontEnlarge: true });
  assert.deepEqual([s.watermark.source.kind, s.watermark.offsetX, s.watermark.offsetY], ['text', 0, 3]);
  assert.equal(exportSettings({ metadata: 'removeGps' }).stripGps, true);
});

test('sequence counts through the job although photos are exported one by one', () => {
  assert.equal(fillSequence('gig_{sequence}', 6, 120), 'gig_007');
  assert.equal(fillSequence('gig_{sequence:2}_{YYYY}', 6, 120), 'gig_07_{YYYY}');
});

test('combinations RapidRAW would ignore are refused', async () => {
  await ok({ format: 'jxl', hdr: true });
  for (const [exp, re] of [[{ format: 'png', hdr: true }, /hdr needs/], [{ format: 'avif', colorSpace: 'adobeRgb' }, /always written in sRGB/], [{ format: 'jpeg', tiffBitDepth: 8 }, /needs format tiff/],
    [{ longEdge: 100, resize: { mode: 'width', value: 100 } }, /not both/], [{ quality: 0 }, /1 to 100/], [{ format: 'gif' }, /one of/], [{ border: { percent: 2, colour: '#fff' } }, /no option colour/],
    [{ filenameTemplate: '../x' }, /without folders/], [{ filenameTemplate: '{nr}' }, /Unknown variable/], [{ filenameTemplate: 'same', onConflict: 'overwrite' }, /replace each other/],
    [{ watermark: { text: 'a', image: '/b.png' } }, /either text or image/], [{ watermark: { image: '/etc/hostname' } }, /Outside/], [{ preserveFolders: dir }, /not below/]]) await assert.rejects(ok(exp), re, JSON.stringify(exp));
});

test('overwriting never reaches a folder with originals; a new output folder is fine', async () => {
  const src = path.join(dir, 'gig'); const out = path.join(dir, 'web');
  fs.mkdirSync(src); fs.mkdirSync(out);
  const p = path.join(src, 'a.jpg'); fs.writeFileSync(p, 'x');
  const go = (folder, onConflict) => checkExport({ folder, onConflict }, [p], inside);
  await assert.rejects(go(src, 'overwrite'), /holds original photos/);
  await go(src, 'createUnique');
  await go(out, 'overwriteIfChanged');
  fs.symlinkSync(src, path.join(dir, 'link'));
  await assert.rejects(go(path.join(dir, 'link'), 'overwrite'), /holds original photos/);
  fs.writeFileSync(path.join(out, 'other.RAF'), 'x');
  await assert.rejects(go(out, 'overwrite'), /holds original photos/);
  await checkFolder(path.join(dir, 'new', 'deeper'), inside);
  await assert.rejects(checkFolder('/etc/new', inside), /Outside/);
  await assert.rejects(checkFolder(`${dir}/../x`, inside), /without \.\./);
});

test('the check reads the file, the develop for bars and frames, nothing for a LUT', () => {
  assert.equal(checkBasis({ format: 'jxl' }), 'file');
  assert.equal(checkBasis({ pad: { ratio: '1:1' } }), 'preview');
  assert.equal(checkBasis({ format: 'cube' }), 'none');
  assert.equal(measureEdge({ longEdge: 800 }), 800);
  assert.equal(measureEdge({}), 2048);
});

test('in a job: skipped photos are no failure and are not checked, an unreadable AVIF is judged by its develop', async () => {
  const sent = [];
  let measured = 0;
  const bridge = async (cmd, args) => {
    if (cmd === 'export_images') {
      sent.push(args);
      const [p] = args.paths;
      setImmediate(() => {
        proc.onEvent('batch-export-progress', { path: p });
        if (p === '/p/old.jpg') { proc.onEvent('export-complete', { exported: 0, skipped: 1 }); return; }
        proc.onEvent('batch-export-progress', { path: p, output: '/nowhere/x.avif' });
        proc.onEvent('export-complete', { exported: 1, skipped: 0 });
      });
    }
    if (cmd === 'generate_preview_for_path') return Buffer.from('x');
    if (cmd === 'rrweb_measure_images') { measured++; return args.paths.map((f) => (f.endsWith('.avif') ? { error: 'no decoder' } : { median: 0.3, whiteClip: 0, blackClip: 0, centerBlack: 0, noise: 1, gridScore: 0 })); }
    if (cmd === 'load_metadata') return { adjustments: {} };
    return null;
  };
  const proc = createProcessor({ bridge });
  const results = [];
  const ctx = { job: { results }, progress() {}, log() {}, checkCancelled() {}, onCancel() {}, result: (r) => results.push(r) };
  const out = await proc.run(ctx, { paths: ['/p/old.jpg', '/p/new.jpg'], mode: 'keep', export: { folder: '/nowhere', format: 'avif', onConflict: 'skip', filenameTemplate: 'n{sequence:2}' } });
  assert.deepEqual([out.exported, out.skipped, out.failed.length], [1, 1, 0]);
  assert.equal(results[1].qa.checked, 'preview');
  assert.equal(measured, 2);
  assert.deepEqual(sent.map((a) => a.exportSettings.filenameTemplate), ['n01', 'n02']);
});

test('the size estimate averages a few photos', async () => {
  const r = await estimateExport(async (_, { paths }) => (paths[0] === 'a' ? 1e6 : 3e6), {}, ['a', 'b', 'c']);
  assert.equal(r.totalBytes, 7e6);
});
