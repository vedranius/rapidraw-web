// rapidraw_merge: RapidRAW's photo merges (src-tauri/src/merge: panorama, HDR, focus stack, burst denoise, long
// exposure) for MCP clients, without a browser tab, and the search for photos of a folder that belong together.
//
// RapidRAW holds one merge at a time: start_merge analyses the photos and keeps the session, update_merge_preview
// renders it with other settings, save_merge writes it at full size, discard_merge drops it (and cancels a running
// one). So here, too, one merge exists at a time:
// - a job discards its merge whenever it fails, is cancelled or is done; only a finished preview stays held, for
//   HOLD_MS, so that saving it needs no second analysis;
// - a merge window open in the editor is never thrown away by a job, and the editor cannot throw away a job's merge
//   (tabGuard, called by relay.mjs for the commands of browser tabs).
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const HOLD_MS = 10 * 60 * 1000;
const MAX_FRAMES = 64; // the limit of RapidRAW's own menu for bursts
const KEEP_PREVIEWS = 4;
const MAX_VARIANTS = 4;
const CHECK_EDGE = 800;
const CHECK_FRAMES = 6;
const VIDEO = /\.(mp4|mov|m4v|avi|mkv|webm|mts|m2ts|mxf|braw|r3d)$/i;
const RAW = /\.(raf|cr2|cr3|crw|nef|nrw|arw|sr2|srf|dng|orf|rw2|pef|srw|3fr|fff|iiq|rwl|x3f|erf|kdc|mrw|mos)$/i;

const MERGED = /_(Burst|HDR|Pano|Stacked|LongExposure)(_\d+)?\.(dng|tiff)$/; // what save_merge writes, with the EXIF of a frame

const bool = { type: 'boolean' };
// the settings of each kind and their defaults: src/types/library.ts DEFAULT_MERGE_SETTINGS
const KINDS = {
  panorama: { title: 'Panorama', defaults: { autoCrop: true, boundaryWarp: 0, exposureCompensation: true, projection: 'auto' },
    settings: { projection: ['auto', 'perspective', 'cylindrical', 'spherical'], boundaryWarp: [0, 100], exposureCompensation: bool, autoCrop: bool } },
  hdr: { title: 'HDR', defaults: { autoCrop: true }, settings: { autoCrop: bool } },
  focusStack: { title: 'Focus stack', defaults: { autoCrop: true, method: 'detail' }, settings: { method: ['detail', 'smooth'], autoCrop: bool } },
  burstDenoise: { title: 'Burst denoise', defaults: {}, settings: {} },
  longExposure: { title: 'Long exposure', defaults: { autoCrop: true, smoothMotion: true }, settings: { smoothMotion: bool, autoCrop: bool } },
};
export const MERGE_KINDS = Object.keys(KINDS);

const settingsSchema = { type: 'object', additionalProperties: false, description: 'Only what differs from the defaults', properties: {
  projection: { enum: KINDS.panorama.settings.projection, description: 'panorama: auto (default) chooses by the angle; perspective keeps lines straight (narrow panoramas), cylindrical for wide ones, spherical for very wide or several rows' },
  boundaryWarp: { type: 'integer', minimum: 0, maximum: 100, description: 'panorama: bends the ragged edge outwards to fill the frame, so less is cropped (default 0)' },
  exposureCompensation: { type: 'boolean', description: 'panorama: evens out brightness between frames (default true)' },
  method: { enum: ['detail', 'smooth'], description: 'focusStack: detail (default) for fine structures, smooth for soft surfaces without halos' },
  smoothMotion: { type: 'boolean', description: 'longExposure: fills the gaps between frames so trails are continuous (default true)' },
  autoCrop: { type: 'boolean', description: 'All but burstDenoise: crop to the area every frame covers (default true)' },
} };

export const MERGE_TOOL = {
  name: 'rapidraw_merge', title: 'Merge photos (headless job)',
  description: 'Merges several photos of one scene into a new file next to the first one; the originals are not touched. RAW files give a linear DNG that is edited like a RAW, others a 16-bit TIFF. Kinds: '
    + 'burstDenoise: 2 to 64 frames of one burst into one clean photo (the cleanest result for high ISO concert shots: 4 frames halve the noise without inventing detail; what moved is taken from the sharpest frame and stays noisier, so with a performer in motion it cleans the stage and the background more than the performer); '
    + 'panorama: frames turned across a wide scene, overlapping by about a third (crowd, stage, hall); hdr: a bracket of different exposures; longExposure: averages a burst so that lights and movement blur; focusStack: frames focused at different distances. '
    + 'Actions: "find" searches a folder (or paths) for bursts, brackets and panoramas by capture time and exposure, tests the proposals on small versions, and merges nothing. "preview" analyses the photos and renders the result at up to 1600 px, once per entry of variants; then "show" returns those pictures to look at. '
    + '"merge" writes the file: pass jobId of a preview (fast within 10 minutes, no second analysis) or kind and paths. "discard" frees the memory of a preview you will not save. find, preview and merge return a jobId for rapidraw_job. '
    + 'Give paths of one kind of file (all RAW or all JPEG), same size and orientation. Then look at the file with rapidraw_preview; it carries no edit unless copyEditFrom is set.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { enum: ['find', 'preview', 'show', 'merge', 'discard'] },
    kind: { enum: MERGE_KINDS, description: 'preview, merge' },
    paths: { type: 'array', items: { type: 'string' }, description: 'preview, merge: the photos to merge (2 to 64). find: search only these' },
    settings: settingsSchema,
    variants: { type: 'array', maxItems: MAX_VARIANTS, items: settingsSchema, description: 'preview: compare settings, e.g. [{"projection": "cylindrical"}, {"projection": "perspective"}]' },
    jobId: { type: 'string', description: 'show, merge: a preview job' },
    variant: { type: 'integer', minimum: 0, description: 'show, merge: which variant of the preview (default: show all, merge the first)' },
    copyEditFrom: { type: 'string', description: 'merge: one of the merged photos; its look (tone, colour, detail) is copied to the new file, without masks, crop, erasures and denoise. A burst DNG keeps the camera colours of its reference frame; the other merges of RAWs have no camera colour match, so their colours still differ from the frame' },
    folder: { type: 'string', description: 'find: default the photo library' }, recursive: bool,
    kinds: { type: 'array', items: { enum: ['burst', 'bracket', 'panorama'] }, description: 'find: only these (default all)' },
    minFrames: { type: 'integer', minimum: 2, maximum: 20, description: 'find: smallest burst (default 3)' },
    check: { type: 'boolean', description: 'find: test bursts and panoramas on small versions, a few seconds per set (default true; the first 12 of each)' },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'find: sets per answer' },
    offset: { type: 'integer', minimum: 0, description: 'find: with jobId of a finished search, the next sets of it' },
  } },
  annotations: { destructiveHint: false },
};

// ---- settings and EXIF ----------------------------------------------------------------------------------------

export function mergeSettings(kind, given = {}) {
  const k = KINDS[kind];
  if (!k) throw new Error(`kind must be one of ${MERGE_KINDS.join(', ')}`);
  for (const [key, v] of Object.entries(given ?? {})) {
    const rule = k.settings[key];
    if (!rule) throw new Error(`${kind} has no setting ${key}${Object.keys(k.settings).length ? ` (it has ${Object.keys(k.settings).join(', ')})` : ' (it needs none)'}`);
    if (rule === bool ? typeof v !== 'boolean' : typeof rule[0] === 'number' ? !(typeof v === 'number' && v >= rule[0] && v <= rule[1]) : !rule.includes(v)) {
      throw new Error(`${key} must be ${rule === bool ? 'true or false' : typeof rule[0] === 'number' ? `${rule[0]} to ${rule[1]}` : rule.join(', ')}`);
    }
  }
  return { ...k.defaults, ...given };
}

// "1/250 s", "0.5", "f/2.8", "50 mm", "-1.33 EV"
function number(v) {
  if (v === undefined || v === null) return undefined;
  const m = /(-?\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?/.exec(String(v).replace(/^f\//i, ''));
  if (!m) return undefined;
  const n = Number(m[1]) / (m[2] ? Number(m[2]) : 1);
  return Number.isFinite(n) ? n : undefined;
}

/** The EXIF of one photo as findSets needs it */
export function shot(p, e = {}) {
  const d = /(\d{4})[:-](\d\d)[:-](\d\d)[T ](\d\d):(\d\d):(\d\d)/.exec(e.DateTimeOriginal ?? e.CreateDate ?? '');
  const sub = String(e.SubSecTimeOriginal ?? e.SubSecTimeDigitized ?? e.SubSecTime ?? '').trim();
  const time = d ? Date.UTC(+d[1], d[2] - 1, +d[3], +d[4], +d[5], +d[6]) + (/^\d+$/.test(sub) ? Math.round(Number(`0.${sub}`) * 1000) : 0) : undefined;
  const shutter = number(e.ExposureTime), aperture = number(e.FNumber), iso = number(e.PhotographicSensitivity ?? e.ISOSpeedRatings ?? e.ISO);
  return { path: p, time, shutter, aperture, iso, focal: number(e.FocalLength), bias: number(e.ExposureBiasValue),
    camera: [e.Make, e.Model, e.BodySerialNumber].filter(Boolean).join(' '), lens: e.LensModel ?? '',
    // brightness of the recording in stops; manual lenses report aperture 0
    ev: shutter > 0 && iso > 0 ? Math.log2((shutter * iso) / (aperture > 0 ? aperture * aperture : 1)) : undefined };
}

const r1 = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);
const nameOf = (p) => path.basename(p);
const natural = (a, b) => nameOf(a.path).localeCompare(nameOf(b.path), 'en', { numeric: true });
const speed = (s) => (s === undefined ? undefined : s >= 0.3 ? `${r1(s)} s` : `1/${Math.round(1 / s)} s`);

function describe(kind, frames, more) {
  const [a] = frames;
  const isos = [...new Set(frames.map((f) => f.iso))];
  return { kind, ...more, count: frames.length, start: new Date(a.time).toISOString().slice(0, 19).replace('T', ' '),
    seconds: r1((frames[frames.length - 1].time - a.time) / 1000), iso: isos.length === 1 ? isos[0] : isos, shutter: [...new Set(frames.map((f) => speed(f.shutter)))].join(', '), focal: a.focal,
    paths: frames.map((f) => f.path) };
}

/** Distinct exposures in equal steps, as a camera brackets them: how many frames from i on, or 0 */
function bracketAt(list, i) {
  let best = 0;
  for (let n = 2; n <= 9 && i + n <= list.length; n++) {
    const f = list.slice(i, i + n);
    if (f[n - 1].ev === undefined || (n > 1 && gap(f[n - 2], f[n - 1]) > 3)) break;
    const evs = f.map((x) => x.ev).sort((a, b) => a - b);
    const steps = evs.slice(1).map((v, k) => v - evs[k]);
    const step = (evs[n - 1] - evs[0]) / (n - 1);
    if (steps.some((s) => s < 0.25)) break; // an exposure comes again: the next bracket begins
    const even = steps.every((s) => Math.abs(s - step) <= 0.35);
    const biased = new Set(f.map((x) => x.bias)).size === n;
    if (even && step >= 0.6 && (n >= 3 || (biased && step >= 0.9))) best = n;
  }
  return best;
}
const gap = (a, b) => (b.time - a.time) / 1000 - (a.shutter ?? 0);
const sameView = (a, b) => a.camera === b.camera && a.lens === b.lens && (a.focal === undefined || b.focal === undefined || Math.abs(a.focal - b.focal) <= 0.03 * a.focal + 0.5);

/** Bursts, brackets and possible panoramas among photos (shot()), by capture time and exposure only */
export function findSets(shots, { kinds = ['burst', 'bracket', 'panorama'], minFrames = 3 } = {}) {
  // RAW + JPEG of one shot: the RAW counts
  const byShot = new Map();
  for (const s of shots) {
    if (s.path.includes('?vc=') || VIDEO.test(s.path) || MERGED.test(s.path)) continue;
    const key = path.join(path.dirname(s.path), path.parse(s.path).name).toLowerCase();
    const old = byShot.get(key);
    if (!old || (RAW.test(s.path) && !RAW.test(old.path))) byShot.set(key, s);
  }
  const all = [...byShot.values()];
  const cameras = new Map();
  for (const s of all.filter((x) => x.time !== undefined)) {
    const key = `${s.camera}|${RAW.test(s.path)}`;
    if (!cameras.has(key)) cameras.set(key, []);
    cameras.get(key).push(s);
  }
  const sets = [];
  for (const list of cameras.values()) {
    list.sort((a, b) => a.time - b.time || natural(a, b));
    const used = new Set();
    for (let i = 0; i < list.length;) {
      const n = bracketAt(list, i);
      const frames = list.slice(i, i + n);
      if (!n || frames.some((f) => !sameView(frames[0], f) || (f.aperture !== frames[0].aperture))) { i++; continue; }
      const evs = frames.map((f) => r1(f.ev - frames[0].ev));
      const biased = new Set(frames.map((f) => f.bias)).size === n;
      frames.forEach((f) => used.add(f));
      sets.push(describe('bracket', frames, { merge: ['hdr'], confidence: biased ? 'high' : 'medium', why: `${n} exposures ${evs.map((e) => `${e > 0 ? '+' : ''}${e}`).join(' / ')} EV${biased ? ', set as exposure compensation' : ''}` }));
      i += n;
    }
    // consecutive frames that keep a rule, without those of a bracket
    const runs = (rule) => {
      const out = [];
      for (const s of list) {
        const last = out[out.length - 1];
        const before = last?.[last.length - 1];
        if (used.has(s)) { if (last?.length) out.push([]); continue; }
        if (before && sameView(before, s) && rule(before, s)) last.push(s);
        else out.push([s]);
      }
      return out;
    };
    const near = (a, b, stops) => a.ev === undefined || b.ev === undefined || Math.abs(a.ev - b.ev) <= stops;
    // cameras without sub-second times: up to a second between frames of a burst
    for (const run of runs((a, b) => gap(a, b) <= 1.001 && near(a, b, 0.5))) {
      if (run.length < minFrames) continue;
      for (let k = 0; k < run.length; k += MAX_FRAMES) {
        const frames = run.slice(k, k + MAX_FRAMES);
        if (frames.length < minFrames) continue;
        frames.forEach((f) => used.add(f));
        sets.push(describe('burst', frames, { merge: frames.length >= 5 ? ['burstDenoise', 'longExposure'] : ['burstDenoise'], confidence: 'medium', why: `${frames.length} frames within a second of each other, same exposure and focal length` }));
      }
    }
    for (const run of runs((a, b) => gap(a, b) <= 8 && near(a, b, 0.7))) {
      if (run.length < 2 || run.length > 24) continue;
      const fixed = new Set(run.map((f) => `${f.shutter} ${f.aperture} ${f.iso}`)).size === 1;
      sets.push(describe('panorama', run, { merge: ['panorama'], confidence: 'low', why: `${run.length} frames a few seconds apart${fixed ? ', exposure kept fixed' : ''}`, tested: 'no: only a test can tell whether they overlap' }));
    }
  }
  return { sets: sets.filter((s) => kinds.includes(s.kind)).sort((a, b) => a.start.localeCompare(b.start)), photos: all.length, withoutTime: all.filter((x) => x.time === undefined).length };
}

/** What speaks against merging these photos as this kind */
export function mergeWarnings(kind, shots) {
  const out = [];
  const evs = shots.map((s) => s.ev).filter((v) => v !== undefined);
  const range = evs.length > 1 ? Math.max(...evs) - Math.min(...evs) : 0;
  if (kind === 'hdr' && evs.length === shots.length && range < 0.7) out.push('The photos have (nearly) the same exposure: this is no bracket. For less noise use burstDenoise.');
  if (['burstDenoise', 'longExposure', 'focusStack'].includes(kind) && range > 1) out.push(`The exposures differ by ${r1(range)} stops: use hdr for a bracket.`);
  if (new Set(shots.map((s) => RAW.test(s.path))).size > 1) out.push('RAW and other files are mixed: the result is a TIFF without the RAW\'s reserves. Better use only the RAW files.');
  if (!shots.every((s) => sameView(shots[0], s))) out.push('The photos come from different cameras, lenses or focal lengths.');
  return out;
}

// Of an edit, what belongs to one frame and must not move to the merged picture
const NOT_COPIED = /^(masks|aiPatches|crop|aspectRatio|rotation|orientationSteps|flip.*|transform.*|guidedPerspective|aiDenoise.*|aiUpscale.*|shakeReduction.*|lumaNoiseReduction|colorNoiseReduction|lens.*|relight.*|fog.*|motionBlur.*|negative.*|video|showClipping|toneMapper|cameraMatch|baselineExposure|activeTools)$/;
export const copyableEdit = (edit) => Object.fromEntries(Object.entries(edit).filter(([k]) => !NOT_COPIED.test(k)));

// ---- the merges -----------------------------------------------------------------------------------------------

export function createMerge({ bridge, proc, defaults = {}, diff, checkPath, listPhotos, submit, accepted, getJob, notifyTab = () => {}, log = console, holdMs = HOLD_MS }) {
  let active = null; // the job whose merge RapidRAW works on now: { job, message }
  let held = null; // a finished preview RapidRAW still keeps: { jobId, timer }
  let tab = null; // a browser tab with its merge window open
  const previews = new Map(); // preview job → [{ settings, image, overlay, ... }]

  const discard = () => bridge('discard_merge', {}).catch((e) => log.warn?.(`[merge] discard: ${e.message}`));
  async function release() {
    if (!held) return false;
    clearTimeout(held.timer);
    held = null;
    await discard();
    return true;
  }
  function hold(jobId) {
    if (held) clearTimeout(held.timer);
    const timer = setTimeout(() => { if (held?.jobId === jobId && !active) release(); }, holdMs);
    timer.unref?.();
    held = { jobId, timer };
  }
  const tabBusy = () => { if (tab?.readyState === 1) throw new Error('A merge window is open in RapidRAW in the browser, and RapidRAW holds one merge at a time: ask the user to save or close it, then try again.'); };

  /** For relay.mjs: a tab sends cmd; an answer means the command is not passed on */
  function tabGuard(cmd, ws) {
    if (!['start_merge', 'update_merge_preview', 'save_merge', 'discard_merge'].includes(cmd)) return null;
    // closing the window sends discard even if its start was refused: it must not end the job's merge
    if (active) return cmd === 'discard_merge' ? { result: null } : { error: 'An AI client is merging photos right now. Try again when it is done.' };
    if (cmd === 'start_merge') { if (held) clearTimeout(held.timer); held = null; tab = ws; } // replaces a held preview
    else if (cmd === 'discard_merge') { if (held && tab !== ws) return { result: null }; tab = null; }
    else if (cmd === 'save_merge') tab = null;
    return null;
  }
  function dropClient(ws) { if (tab === ws) { tab = null; if (!active && !held) discard(); } }

  function onEvent(event, payload) {
    if (event !== 'merge-progress' || !active || active.quiet) return;
    const { ctx } = active;
    ctx.log(String(payload));
    active.step = Math.min(active.step + 1, active.steps - 1);
    ctx.progress(active.step, active.steps, String(payload));
  }

  /** Runs work(start) with RapidRAW's one merge; whatever happens, nothing stays held unless work says so (keep) */
  async function exclusive(ctx, steps, work, { quiet = false } = {}) {
    tabBusy();
    active = { ctx, step: 0, steps, quiet }; // quiet: RapidRAW's messages would name temporary files
    ctx.onCancel(discard);
    let keep = false;
    try {
      return await work(() => { keep = true; });
    } catch (e) {
      if (ctx.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      throw e;
    } finally {
      active = null;
      if (!keep || ctx.cancelled) { if (held) clearTimeout(held.timer); held = null; await discard(); }
    }
  }
  async function start(ctx, kind, paths, settings) {
    if (held) clearTimeout(held.timer);
    held = null; // start_merge drops it
    ctx.checkCancelled();
    const p = await bridge('start_merge', { kind, paths, settings });
    ctx.checkCancelled();
    return p;
  }

  const facts = (p) => ({ width: p.width, height: p.height, images: p.imageCount, ...(p.reference ? { reference: p.reference } : {}), ...(p.projection ? { projection: p.projection } : {}), ...(p.excludedCount ? { excluded: p.excludedCount } : {}), ...(p.unalignedCount ? { unaligned: p.unalignedCount } : {}) });
  const problems = (p) => [
    ...(p.excludedCount ? [`${p.excludedCount} photo(s) did not match the others and were left out.`] : []),
    ...(p.unalignedCount ? [`${p.unalignedCount} photo(s) could not be aligned and were used unshifted: look for doubled edges, or leave out the frame that moved.`] : []),
  ];
  const picture = (url) => (url ? url.slice(url.indexOf(',') + 1) : null);

  async function preview(ctx, spec) {
    const { kind, paths, variants } = spec;
    return exclusive(ctx, paths.length + 4 + variants.length, async (keep) => {
      const out = [];
      for (const [i, settings] of variants.entries()) {
        const p = i === 0 ? await start(ctx, kind, paths, settings) : await bridge('update_merge_preview', { settings });
        ctx.checkCancelled();
        out.push({ settings, image: picture(p.base64), overlay: picture(p.overlayBase64), facts: facts(p), warnings: problems(p) });
      }
      previews.set(ctx.job.id, out);
      while (previews.size > KEEP_PREVIEWS) previews.delete(previews.keys().next().value);
      hold(ctx.job.id);
      keep();
      ctx.progress(active.steps, active.steps, null);
      return { kind, variants: out.map(({ settings, facts: f, warnings }, variant) => ({ variant, settings, ...f, ...(warnings.length ? { warnings } : {}) })), warnings: spec.warnings,
        next: `Look at it: rapidraw_merge {action: "show", jobId: "${ctx.job.id}"}. Save: {action: "merge", jobId: "${ctx.job.id}"} (with variant), else {action: "discard"}.` };
    });
  }

  async function merge(ctx, spec) {
    const { kind, paths, settings, from, copyEditFrom } = spec;
    if (spec.saved) return spec.saved; // resumed after the file was written
    const summary = await exclusive(ctx, paths.length * 2 + 6, async () => {
      let p = from && held?.jobId === from ? previews.get(from)?.find((v) => JSON.stringify(v.settings) === JSON.stringify(settings)) : null;
      if (p) clearTimeout(held.timer);
      else { const s = await start(ctx, kind, paths, settings); p = { facts: facts(s), warnings: problems(s) }; }
      const file = await bridge('save_merge', { settings });
      held = null;
      return { kind, path: file, ...p.facts, settings, warnings: [...(spec.warnings ?? []), ...p.warnings] };
    });
    summary.bytes = await fsp.stat(summary.path).then((s) => s.size, () => undefined);
    if (!summary.warnings.length) delete summary.warnings;
    spec.saved = summary;
    spec.done = [...paths];
    if (copyEditFrom) {
      const edit = copyableEdit(diff((await bridge('load_metadata', { path: copyEditFrom }))?.adjustments ?? {}, defaults));
      if (Object.keys(edit).length) await proc.patchPhoto(summary.path, edit);
      summary.copiedEdit = Object.keys(edit);
    }
    // a burst DNG carries the camera JPEG of its reference frame (src-tauri/src/rrweb_merge.rs), the others have none
    if (kind !== 'burstDenoise' && summary.path.endsWith('.dng') && (await proc.load(paths[0])).cameraMatch) {
      summary.look = 'RapidRAW matches single RAWs to the camera\'s own JPEG colours; a merged DNG has no such JPEG, so it starts flatter and with other colours. Compare it with a frame in rapidraw_preview and correct contrast, temperature and hue.';
    }
    if (kind === 'burstDenoise') {
      try {
        // the same look on one frame and on the result, both without noise reduction
        const look = await proc.load(summary.path);
        const frame = summary.reference ?? paths[0];
        const one = await proc.measureSource(frame, { ...look, toneMapper: (await proc.load(frame)).toneMapper });
        const all = await proc.measureSource(summary.path, look);
        summary.noise = { oneFrame: Math.round(one.noise * 100) / 100, merged: Math.round(all.noise * 100) / 100,
          // RapidRAW's capture sharpening is for camera RAWs only, so a part of the difference is sharpness
          ...(summary.path.endsWith('.dng') ? { note: 'Single RAWs are sharpened when developed, the merged DNG is not: add a little sharpness if it looks soft' } : {}) };
        summary.motion = 'What moved comes from the sharpest frame alone (reference) and has its noise. Look at the performer at full size; if it is visibly noisier than the background, use a light noise reduction on the new photo.';
      } catch (e) { ctx.log(`noise not measured: ${e.message}`); }
    }
    ctx.result({ path: summary.path, ok: true });
    ctx.progress(ctx.job.total, ctx.job.total, null);
    notifyTab([summary.path]);
    summary.next = 'Look at rapidraw_preview {path}. It is a new photo: edit and export it like any other.';
    return summary;
  }

  /** Whether the frames of a set really fit together: RapidRAW's own alignment on small versions */
  async function checkSet(ctx, set, dir) {
    const step = Math.max(1, (set.paths.length - 1) / (CHECK_FRAMES - 1));
    const some = set.kind === 'burst' && set.paths.length > CHECK_FRAMES ? [...new Set(Array.from({ length: CHECK_FRAMES }, (_, i) => set.paths[Math.round(i * step)]))] : set.paths;
    const files = [];
    try {
      for (const [i, p] of some.entries()) {
        ctx.checkCancelled();
        const jpeg = await bridge('generate_preview_for_path', { path: p, jsAdjustments: defaults, maxEdge: CHECK_EDGE });
        if (!Buffer.isBuffer(jpeg)) throw new Error(`no preview of ${nameOf(p)}`);
        const f = path.join(dir, `${String(i).padStart(2, '0')}_${randomBytes(4).toString('hex')}.jpg`);
        await fsp.writeFile(f, jpeg);
        files.push(f);
      }
      const size = jpegSize(await fsp.readFile(files[0]));
      const area = size.width * size.height;
      if (set.kind === 'burst') {
        // any kind that aligns and crops to the common area tells the same; hdr is many times faster than the burst kinds
        const r = await start(ctx, 'hdr', files, KINDS.hdr.defaults);
        const common = (r.width * r.height) / area;
        set.tested = `${some.length - r.unalignedCount} of ${some.length} frames align, ${Math.round(common * 100)} % of the picture in all of them`;
        set.confidence = r.unalignedCount || common < 0.5 ? 'low' : common < 0.85 ? 'medium' : 'high';
        if (common < 0.85 || r.unalignedCount) set.merge = set.merge.filter((m) => m !== 'longExposure');
        return true;
      }
      let r;
      try { r = await start(ctx, 'panorama', files, KINDS.panorama.defaults); } catch (e) {
        if (ctx.cancelled) throw e;
        set.tested = 'the frames do not overlap';
        return false;
      }
      const wider = (r.width * r.height) / area;
      const joined = files.length - r.excludedCount;
      set.tested = `${joined} of ${files.length} frames join to ${r1(r.width / size.width)} x ${r1(r.height / size.height)} times one frame`;
      if (joined < 2 || joined < files.length / 2) return false;
      if (wider < 1.15) { Object.assign(set, { kind: 'burst', merge: ['burstDenoise'], confidence: joined === files.length ? 'medium' : 'low', why: `${files.length} frames of the same view a few seconds apart` }); return true; }
      set.confidence = r.excludedCount ? 'medium' : 'high';
      return true;
    } finally { for (const f of files) fsp.rm(f, { force: true }).catch(() => {}); }
  }

  async function find(ctx, { paths, kinds, minFrames, check, limit }) {
    ctx.progress(0, 1, 'reading EXIF');
    const exif = {};
    for (let i = 0; i < paths.length; i += 200) {
      ctx.checkCancelled();
      Object.assign(exif, await proc.exif(paths.slice(i, i + 200)));
      ctx.progress(0, 1, `EXIF ${Math.min(i + 200, paths.length)} of ${paths.length}`);
    }
    const found = findSets(paths.map((p) => shot(p, exif[p])), { kinds, minFrames });
    let { sets } = found;
    let dropped = 0;
    const toTest = check ? ['burst', 'panorama'].flatMap((k) => sets.filter((s) => s.kind === k).sort((a, b) => (k === 'burst' ? maxIso(b) - maxIso(a) : a.count - b.count || 0)).slice(0, 12)) : [];
    if (toTest.length) {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rrweb-merge-'));
      try {
        await exclusive(ctx, toTest.length + 1, async () => {
          for (const [i, set] of toTest.entries()) {
            ctx.checkCancelled();
            ctx.progress(i, toTest.length, `testing ${nameOf(set.paths[0])} and ${set.count - 1} more`);
            try { if (!(await checkSet(ctx, set, dir))) { sets = sets.filter((s) => s !== set); dropped++; } } catch (e) {
              if (e.cancelled || ctx.cancelled) throw e;
              set.tested = `not tested: ${e.message}`;
              ctx.log(`${nameOf(set.paths[0])}: ${e.message}`);
            }
          }
        }, { quiet: true });
      } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
    }
    ctx.job.sets = sets;
    ctx.progress(ctx.job.total, ctx.job.total, null);
    const count = (k) => sets.filter((s) => s.kind === k).length;
    return { photos: found.photos, withoutTime: found.withoutTime || undefined, bursts: count('burst'), brackets: count('bracket'), panoramas: count('panorama'),
      noOverlap: dropped || undefined, ...page(ctx.job, 0, limit),
      note: 'Nothing was merged. Look at one or two frames of a set (rapidraw_preview), then rapidraw_merge {action: "preview", kind, paths}. "merge" lists the kinds that fit. Focus stacks cannot be told from EXIF. In a long burst 8 to 16 frames are enough.' };
  }
  const maxIso = (s) => Math.max(...[s.iso].flat().map((v) => v ?? 0));
  const page = (job, offset, limit) => ({ total: job.sets.length, offset, nextOffset: offset + limit < job.sets.length ? offset + limit : undefined, sets: job.sets.slice(offset, offset + limit) });

  async function checked(paths) {
    if (!Array.isArray(paths) || paths.length < 2) throw new Error('Pass at least two photos (paths)');
    const list = [...new Set(paths.map((p) => String(p).split('?vc=')[0]))];
    if (list.length < 2) throw new Error('The paths are all the same photo');
    if (list.length > MAX_FRAMES) throw new Error(`At most ${MAX_FRAMES} photos can be merged; 8 to 16 frames of a burst are enough`);
    for (const p of list) {
      await checkPath(p);
      if (VIDEO.test(p)) throw new Error(`${nameOf(p)} is a video`);
      if (!(await fsp.stat(p).catch(() => null))?.isFile()) throw new Error(`Photo not found: ${p}`);
    }
    const stems = new Map();
    for (const p of list) {
      const stem = path.join(path.dirname(p), path.parse(p).name).toLowerCase();
      if (stems.has(stem)) throw new Error(`${nameOf(stems.get(stem))} and ${nameOf(p)} are the same shot: pass only one of them (the RAW)`);
      stems.set(stem, p);
    }
    return list;
  }
  const warningsFor = async (kind, paths) => { const e = await proc.exif(paths); return mergeWarnings(kind, paths.map((p) => shot(p, e[p]))); };
  const previewJob = (jobId) => {
    const job = getJob(jobId);
    if (job?.kind !== 'merge-preview') throw new Error(`${jobId} is no merge preview; make one with {action: "preview", kind, paths}`);
    if (job.state !== 'done') throw new Error(`The preview is ${job.state}${job.error ? `: ${job.error}` : ''}`);
    return job;
  };

  async function handler(args) {
    const { action, kind, variant, jobId } = args;
    switch (action) {
      case 'find': {
        const limit = args.limit ?? 20;
        if (jobId) {
          const job = getJob(jobId);
          if (job?.kind !== 'merge-find' || job.state !== 'done') throw new Error(`${jobId} is no finished search`);
          return page(job, args.offset ?? 0, limit);
        }
        const paths = args.paths?.length ? args.paths : await listPhotos(args);
        if (args.paths) for (const p of paths) await checkPath(p);
        if (paths.length < 2) throw new Error('Fewer than two photos there');
        if (args.check !== false) tabBusy();
        const opts = { paths, kinds: args.kinds?.length ? args.kinds : undefined, minFrames: args.minFrames, check: args.check !== false, limit };
        return accepted(submit({ kind: 'merge-find', title: `sets to merge among ${paths.length} photo(s)`, total: 1, runner: (ctx) => find(ctx, opts) }));
      }
      case 'preview': {
        if (args.settings && args.variants) throw new Error('Pass settings or variants, not both');
        const variants = (args.variants?.length ? args.variants : [args.settings]).map((s) => mergeSettings(kind, s));
        if (variants.length > MAX_VARIANTS) throw new Error(`At most ${MAX_VARIANTS} variants`);
        const paths = await checked(args.paths);
        tabBusy();
        const spec = { kind, paths, variants, warnings: await warningsFor(kind, paths) };
        if (!spec.warnings.length) delete spec.warnings;
        const job = submit({ kind: 'merge-preview', title: `${KINDS[kind].title} preview of ${paths.length} photos`, total: paths.length, spec, runner: (ctx) => preview(ctx, spec) });
        return accepted(job, { warnings: spec.warnings });
      }
      case 'show': {
        const job = previewJob(jobId);
        const all = previews.get(jobId);
        if (!all) throw new Error('These pictures are no longer kept; make the preview again');
        if (variant !== undefined && !all[variant]) throw new Error(`The preview has variants 0 to ${all.length - 1}`);
        const list = all.map((v, i) => ({ ...v, i })).filter((v) => variant === undefined || v.i === variant);
        const content = [];
        for (const v of list) {
          content.push({ type: 'image', data: v.image, mimeType: 'image/jpeg' });
          if (v.overlay && variant !== undefined) content.push({ type: 'image', data: v.overlay, mimeType: 'image/jpeg' });
        }
        content.push({ type: 'text', text: JSON.stringify({ kind: job.spec.kind, variants: list.map((v) => ({ variant: v.i, settings: v.settings, ...v.facts, ...(v.warnings.length ? { warnings: v.warnings } : {}) })),
          ...(list.some((v) => v.overlay) ? { depthMap: variant === undefined ? 'Pass variant to see the depth map too' : 'The second picture: which frame each part comes from' } : {}),
          held: held?.jobId === jobId ? 'Saving is fast now' : 'No longer in memory: saving analyses the photos again' }, null, 1) });
        return { content };
      }
      case 'merge': {
        let from, paths, k = kind, settings;
        if (jobId) {
          const job = previewJob(jobId);
          if (args.paths || (kind && kind !== job.spec.kind)) throw new Error('With jobId of a preview leave out kind and paths');
          from = jobId;
          ({ kind: k, paths } = job.spec);
          const base = job.spec.variants[variant ?? 0];
          if (!base) throw new Error(`The preview has variants 0 to ${job.spec.variants.length - 1}`);
          settings = mergeSettings(k, { ...base, ...args.settings });
        } else {
          if (args.variants) throw new Error('variants is for action "preview"; pass settings');
          settings = mergeSettings(k, args.settings);
          paths = args.paths;
        }
        paths = await checked(paths);
        const copyEditFrom = args.copyEditFrom;
        if (copyEditFrom && !paths.includes(copyEditFrom.split('?vc=')[0])) throw new Error('copyEditFrom must be one of the merged photos');
        tabBusy();
        const spec = { kind: k, paths, settings, from, copyEditFrom, warnings: from ? getJob(from).spec.warnings : await warningsFor(k, paths), done: [] };
        const job = submit({ kind: 'merge', title: `${KINDS[k].title} of ${paths.length} photos`, total: paths.length * 2, spec, runner: (ctx) => merge(ctx, spec) });
        return accepted(job, { warnings: spec.warnings?.length ? spec.warnings : undefined });
      }
      case 'discard': {
        if (active) throw new Error('A merge is running: cancel it with rapidraw_job {action: "cancel"}');
        return { discarded: await release() };
      }
      default: throw new Error('action must be find, preview, show, merge or discard');
    }
  }

  return { handler, merge, onEvent, tabGuard, dropClient, state: () => ({ active: !!active, held: held?.jobId ?? null, tab: !!tab }) };
}

/** Width and height of a JPEG from its header */
export function jpegSize(b) {
  for (let i = 2; i + 9 < b.length && b[i] === 0xff;) {
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('no JPEG');
}
