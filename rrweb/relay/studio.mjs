// The studio: one request takes a photo from RAW to a finished, layered concert picture. RapidRAW develops it (16-bit)
// and finds the performer with its AI mask, Blender renders light and lettering, GIMP filters, PhotoCraft builds the
// layers. The looks are data (studio/looks.mjs); AI clients can send their own recipe in the same format.
//
// The photo and its sidecar are not changed. For every photo and look a new
// JPEG and, unless switched off, a layered PSD is written; nothing existing is ever overwritten.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { LOOKS } from './studio/looks.mjs';
import { NOISE, aiMaskContainer, chooseDenoise, isoOf, judge } from './process.mjs';
import { answer } from './apps.mjs';

export { LOOKS };

// --- small image helpers ------------------------------------------------------------------------------------------

/** Pixels of a PNG (8 or 16 bit, grey, RGB, with or without alpha, not interlaced), sampled down to about `max` px */
export function readPng(buf, max = 512) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let at = 8;
  let head;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') head = { w: body.readUInt32BE(0), h: body.readUInt32BE(4), depth: body[8], color: body[9], interlace: body[12] };
    else if (type === 'IDAT') idat.push(body);
    at += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[head?.color];
  if (!channels || head.interlace || (head.depth !== 8 && head.depth !== 16)) throw new Error('unsupported PNG');
  const { w, h } = head;
  const bytes = head.depth / 8;
  const bpp = channels * bytes;
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const step = Math.max(1, Math.ceil(Math.max(w, h) / max));
  const sw = Math.ceil(w / step);
  const sh = Math.ceil(h / step);
  const out = new Uint8Array(sw * sh * channels);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = filter ? 0 : stride; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      let p = 0;
      if (filter === 1) p = a;
      else if (filter === 2) p = b;
      else if (filter === 3) p = (a + b) >> 1;
      else {
        const c = i >= bpp ? prev[i - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i] += p;
    }
    if (y % step === 0) for (let x = 0, k = (y / step) * sw * channels; x < w; x += step) for (let c = 0; c < channels; c++) out[k++] = line[x * bpp + c * bytes];
    prev = line;
  }
  return { width: w, height: h, w: sw, h: sh, channels, data: out };
}

/**
 * Where the performer is: share of the frame, box and head, all as fractions; null when the mask found nobody.
 * The head is the highest part of the body that is as thick as a head: raised arms and guitar necks are thinner.
 */
export function analyseMask(m) {
  const { w, h, channels, data } = m;
  const rows = new Float64Array(h);
  let sum = 0;
  let sx = 0;
  let x0 = w, x1 = -1;
  // distance of every body pixel to the background (chamfer 3-4, so 3 = one pixel); the frame's edge is no background
  const far = 1e6;
  const dist = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = data[(y * w + x) * channels] / 255;
    if (v < 0.5) continue;
    dist[y * w + x] = far;
    rows[y] += v; sum += v; sx += v * x;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
  }
  const coverage = sum / (w * h);
  if (coverage < 0.006 || coverage > 0.9) return null;
  const pass = (sign) => {
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? far : dist[y * w + x]);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const x = sign > 0 ? i : w - 1 - i, y = sign > 0 ? j : h - 1 - j;
      const k = y * w + x;
      if (dist[k]) dist[k] = Math.min(dist[k], at(x - sign, y) + 3, at(x, y - sign) + 3, at(x - sign, y - sign) + 4, at(x + sign, y - sign) + 4);
    }
  };
  pass(1);
  pass(-1);
  let acc = 0;
  let top = 0;
  while (top < h - 1 && (acc += rows[top]) < sum * 0.03) top++;
  let bottom = h - 1;
  for (acc = 0; bottom > 0 && (acc += rows[bottom]) < sum * 0.01;) bottom--;
  // half the thickness of a head, by the size of the body
  const half = Math.max(1, Math.sqrt(sum) * 0.09);
  let hx = sx / sum, hy = top + (bottom - top) * 0.06, size = (bottom - top) * 0.13;
  // the highest thick part, but one above the middle of the body before one far beside it (a raised arm close to the camera)
  let first = -1;
  let best = Infinity;
  for (let k = 0; k < w * h; k++) {
    if (dist[k] < half * 3) continue;
    const x = k % w;
    const cost = (k - x) / w + Math.abs(x - sx / sum) * 0.5;
    if (cost < best) { best = cost; first = k; }
  }
  if (first >= 0) {
    const y0 = Math.floor(first / w), y1 = Math.min(h, Math.ceil(y0 + half * 1.5));
    hx = first % w;
    // from the first pixel to the middle of what is around it
    for (let i = 0; i < 6; i++) {
      let n = 0, cx = 0;
      for (let y = y0; y < y1; y++) for (let x = Math.max(0, Math.floor(hx - half * 3)); x < Math.min(w, hx + half * 3); x++) if (dist[y * w + x] >= half * 3) { cx += x; n++; }
      hx = cx / n;
    }
    hy = y0 + half * 1.9; size = half * 2.5;
    top = Math.max(top, Math.round(y0 - half));
  }
  const r = (v) => Math.round(v * 1000) / 1000;
  return { coverage: r(coverage), box: [r(x0 / w), r(top / h), r((x1 + 1) / w), r((bottom + 1) / h)], center: r(sx / sum / w),
    head: [r(hx / w), r(hy / h)], headSize: r(size / h) };
}
/** Faces of a face mask: { head: [x, y], headSize, faces } as fractions of the picture, the main one is big and near the middle; null when there is none */
export function analyseFaces(m) {
  const { w, h, channels, data } = m;
  const seen = new Uint8Array(w * h);
  const on = (k) => !seen[k] && data[k * channels] > 127;
  let best = null;
  const all = [];
  for (let s = 0; s < w * h; s++) {
    if (!on(s)) continue;
    const f = { n: 0, x0: w, x1: 0, y0: h, y1: 0 };
    const stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const k = stack.pop();
      const x = k % w, y = (k - x) / w;
      f.n++;
      f.x0 = Math.min(f.x0, x); f.x1 = Math.max(f.x1, x); f.y0 = Math.min(f.y0, y); f.y1 = Math.max(f.y1, y);
      for (const [to, ok] of [[k - 1, x > 0], [k + 1, x < w - 1], [k - w, y > 0], [k + w, y < h - 1]]) if (ok && on(to)) { seen[to] = 1; stack.push(to); }
    }
    f.score = Math.sqrt(f.n) * (1 - Math.abs((f.x0 + f.x1) / 2 / w - 0.5) * 1.2);
    if (f.n < w * h * 0.0001) continue;
    all.push(f);
    if (!(best?.score >= f.score)) best = f;
  }
  if (!best) return null;
  const r = (v) => Math.round(v * 1000) / 1000;
  // the skin of a face ends at the hair: the head is larger, and reaches higher
  const headOf = (f) => {
    const tall = Math.max(f.y1 - f.y0, f.x1 - f.x0) + 1;
    return { head: [r((f.x0 + f.x1 + 1) / 2 / w), r(((f.y0 + f.y1 + 1) / 2 - tall * 0.12) / h)], headSize: r((tall * 0.85) / h) };
  };
  return { ...headOf(best), faces: all.sort((a, b) => b.n - a.n).slice(0, 12).map(headOf) };
}

export function hsv(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const hue = !d ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hue * 60, mx ? d / mx : 0, mx / 255];
}
export function hex(hue, s, v) {
  const f = (n) => { const k = (n + hue / 60) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, '0'); };
  return `#${f(5)}${f(3)}${f(1)}`;
}
const gap = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
/** The two colours of the stage light, so that added light fits the photo; a missing second one is a neighbour, because an opposite one looks foreign */
export function stageColors(img) {
  const bins = new Float64Array(24);
  const n = img.w * img.h;
  if (img.channels >= 3) for (let i = 0; i < n; i++) {
    const k = i * img.channels;
    const [h, s, v] = hsv(img.data[k], img.data[k + 1], img.data[k + 2]);
    if (s > 0.35 && v > 0.25) bins[Math.floor(h / 15) % 24] += s * v;
  }
  const smooth = bins.map((v, i) => v + 0.5 * (bins[(i + 1) % 24] + bins[(i + 23) % 24]));
  const best = smooth.indexOf(Math.max(...smooth));
  if (smooth[best] < n * 0.002) return ['#ffb066', '#38c6ff'];
  const a = best * 15 + 7.5;
  let second = -1;
  smooth.forEach((v, i) => { if (gap(i * 15 + 7.5, a) >= 60 && v > (second < 0 ? smooth[best] * 0.2 : smooth[second])) second = i; });
  if (second >= 0) return [hex(a, 0.82, 1), hex(second * 15 + 7.5, 0.82, 1)];
  // red > amber, amber > orange red, green and blue > cyan, cyan > blue, violet > pink, pink > violet; never green, it makes skin look ill
  const b = a < 25 ? 40 : a < 70 ? 15 : a < 170 ? 190 : a < 205 ? 225 : a < 255 ? 195 : a < 300 ? 325 : a < 340 ? 275 : 40;
  return [hex(a, 0.82, 1), hex(b, 0.6, 1)];
}

const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
/**
 * Tones of the photo: lift = exposure (stops) that makes a performer in the dark readable (the light parts of the body
 * aim at 45 % grey); dark, mid, light = 10th, 50th, 96th percentile (0..1); backdrop = median behind the performer
 */
export function tones(img, mask) {
  const all = new Float64Array(256), body = new Float64Array(256), back = new Float64Array(256);
  const { data: d, channels: c } = img;
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
    const k = (y * img.w + x) * c;
    const v = Math.round(c < 3 ? d[k] : 0.3 * d[k] + 0.59 * d[k + 1] + 0.11 * d[k + 2]);
    all[v]++;
    if (mask) (mask.data[(Math.min(mask.h - 1, Math.floor((y * mask.h) / img.h)) * mask.w + Math.min(mask.w - 1, Math.floor((x * mask.w) / img.w))) * mask.channels] > 127 ? body : back)[v]++;
  }
  const at = (hist, q) => {
    const n = hist.reduce((a, b) => a + b, 0);
    if (!n) return 0;
    let v = 0;
    for (let acc = hist[0]; v < 255 && acc < n * q;) acc += hist[++v];
    return v / 255;
  };
  const r = (v) => Math.round(v * 1000) / 1000;
  const lit = at(body, 0.8);
  const lift = lit ? Math.round(Math.min(1.4, Math.max(-0.4, 0.7 * Math.log2(toLinear(0.45) / toLinear(Math.max(lit, 0.03))))) * 100) / 100 : 0;
  return { lift, dark: r(at(all, 0.1)), mid: r(at(all, 0.5)), light: r(at(all, 0.96)), backdrop: r(mask ? at(back, 0.5) : at(all, 0.5)) };
}
/** Values for the recipes: how much a bright room must fall into darkness, and levels that spread the tones evenly */
export function toneVars(t, lift = 0) {
  const lifted = (v) => Math.min(1, toSrgb(toLinear(v) * 2 ** lift));
  const lo = Math.min(0.35, lifted(t.dark));
  const hi = Math.min(1, Math.max(lo + 0.25, lifted(t.light)));
  const mid = Math.min(0.95, Math.max(0.05, (lifted(t.mid) - lo) / (hi - lo)));
  const two = (v) => Math.round(v * 100) / 100;
  return { dim: two(Math.min(0.82, Math.max(0, (lifted(t.backdrop) - 0.14) * 2.2))), lo: Math.round(lo * 255), hi: Math.round(hi * 255), hiPart: two(hi),
    gamma: two(Math.min(2, Math.max(0.5, Math.log(mid) / Math.log(0.4)))) };
}

// --- recipes ------------------------------------------------------------------------------------------------------

const APPS = new Set(['photocraft', 'gimp', 'blender']);
const KINDS = new Set(['beams', 'embers', 'title']);
const isName = (v) => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,30}$/i.test(v) && v !== 'photo';

/** Checks a recipe before any work starts; returns the programs it needs */
export function checkRecipe(recipe) {
  const steps = recipe?.steps;
  if (!Array.isArray(steps) || !steps.length || steps.length > 12) throw new Error('A recipe needs 1 to 12 steps');
  const made = new Set();
  const needs = new Set(['photocraft']);
  steps.forEach((s, i) => {
    const at = `step ${i + 1}`;
    if (!APPS.has(s?.app)) throw new Error(`${at}: app must be photocraft, gimp or blender`);
    needs.add(s.app);
    if (s.app === 'photocraft') {
      if (i !== steps.length - 1) throw new Error(`${at}: photocraft must be the last step, and only one`);
      if (!Array.isArray(s.layers) || s.layers.length > 60) throw new Error(`${at}: layers must be a list of up to 60`);
      for (const l of s.layers) {
        if (l.place !== undefined && !made.has(l.place)) throw new Error(`${at}: nothing named "${l.place}" was made before`);
        if (l.copy !== undefined && l.copy !== 'photo' && l.copy !== 'performer') throw new Error(`${at}: copy must be "photo" or "performer"`);
        if (l.mask !== undefined && !['behind', 'only', 'face', '$titleMask'].includes(l.mask)) throw new Error(`${at}: mask must be "behind", "only" or "face"`);
        if ([l.place, l.copy, l.id, l.text, l.rim, l.line, l.fill].filter((v) => v !== undefined).length !== 1) throw new Error(`${at}: every layer needs exactly one of place, copy, fill, rim, line, text or id`);
        if (l.id !== undefined && (typeof l.id !== 'string' || /^(file|actions|view|help|window)\./.test(l.id))) throw new Error(`${at}: command ${l.id} is not for recipes`);
      }
      return;
    }
    if (!isName(s.as)) throw new Error(`${at}: "as" must name the result (letters and digits)`);
    if (s.app === 'gimp') {
      if (!Array.isArray(s.filters) || !s.filters.length || s.filters.length > 12) throw new Error(`${at}: filters must be a list of 1 to 12`);
      if (s.input !== undefined && s.input !== 'photo' && !made.has(s.input)) throw new Error(`${at}: input "${s.input}" does not exist`);
    } else if (!KINDS.has(s.kind)) throw new Error(`${at}: kind must be beams, embers or title`);
    made.add(s.as);
  });
  if (steps.at(-1).app !== 'photocraft') throw new Error('The last step must be photocraft (it builds the picture)');
  return [...needs];
}

/** Fills "$name" values and "3%" lengths in the parameters of a step */
export function fill(v, vars, long) {
  if (Array.isArray(v)) return v.map((x) => fill(x, vars, long));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars, long)]));
  if (typeof v !== 'string') return v;
  if (/^\$[A-Za-z]+$/.test(v) && v.slice(1) in vars) return vars[v.slice(1)];
  const m = /^(-?\d+(?:\.\d+)?)%$/.exec(v);
  return m ? Math.round((Number(m[1]) / 100) * long * 10) / 10 : v;
}

const shorten = (s, n = 60) => String(s).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, n);

export function createStudio({ apps, proc, bridge, maskDefaults = {}, dataDir, log = console }) {
  const byId = new Map(LOOKS.map((l) => [l.id, l]));
  // a crash can leave work behind: it is removed at the next start
  const workRoot = path.join(dataDir, 'studio-work');
  fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});

  async function catalog() {
    const { programs } = await apps.status();
    const have = new Set(programs.filter((p) => p.installed).map((p) => p.name));
    return LOOKS.map(({ id, title, description, needs, wantsTitle, subject }) => ({ id, title, description, needs, needsTitle: !!wantsTitle, needsPerformer: !!subject,
      available: needs.every((n) => have.has(n)), missing: needs.filter((n) => !have.has(n)) }));
  }
  function look(id) {
    const l = byId.get(id);
    if (!l) throw new Error(`Unknown look ${id}. Looks: ${[...byId.keys()].join(', ')}`);
    return l;
  }

  /** What the other programs start from: the developed photo, the performer's mask and the light colours */
  async function develop(ctx, p, spec, dir, grade, clean) {
    const own = { ...(await proc.load(p)), ...clean };
    const adj = grade ? { ...own, ...merge(own, grade) } : own;
    const longEdge = spec.longEdge;
    const [photo] = await proc.exportPhotos(ctx, [p], { folder: path.join(dir, 'photo'), format: 'tiff', longEdge, adjustments: adj });
    if (photo.error || !photo.output) throw new Error(photo.error || 'RapidRAW exported no file');
    return { file: photo.output };
  }
  /** AI models are freed after every step that used them: together they do not fit on a small graphics card */
  const freeAi = () => bridge('rrweb_release_ai', {}).catch(() => {}); // not in an older RapidRAW
  /**
   * RapidRAW works on a copy in the work folder: AI masks are computed for a sidecar, and a job that is killed
   * must leave nothing in the edit of the photo.
   */
  async function workingCopy(p, dir, own) {
    const source = p.replace(/\?vc=[^/\\]*$/, ''); // a virtual copy has its own edit, not its own file
    const copy = path.join(dir, path.basename(source));
    await fsp.copyFile(source, copy, fs.constants.COPYFILE_FICLONE);
    const { atime, mtime } = await fsp.stat(source);
    await fsp.utimes(copy, atime, mtime);
    await bridge('save_metadata_and_update_thumbnail', { path: copy, adjustments: own });
    return copy;
  }
  async function aiMask(ctx, p, spec, dir, ai) {
    const before = await proc.load(p);
    const name = `Studio ${ai.type}`;
    await proc.patchPhoto(p, { masks: [...(before.masks ?? []), aiMaskContainer({ ...ai, name }, maskDefaults)] });
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('RapidRAW did not finish the AI mask within 10 minutes')), 10 * 60 * 1000); });
    let mine;
    try {
      const [res] = await Promise.race([bridge('rrweb_resolve_ai', { paths: [p], skipDenoise: true }), late]);
      if (res && !res.ok) throw new Error(res.error);
      mine = (await proc.load(p)).masks?.find((m) => m.name === name);
    } finally {
      clearTimeout(timer);
      await bridge('save_metadata_and_update_thumbnail', { path: p, adjustments: before });
    }
    if (!mine) throw new Error('RapidRAW returned no mask');
    const folder = path.join(dir, `mask-${ai.type}`);
    const [out] = await proc.exportPhotos(ctx, [p], { folder, format: 'png', longEdge: spec.longEdge, exportMasks: true, adjustments: { ...before, masks: [mine], aiDenoiseEnabled: false } });
    if (out.error || !out.output) throw new Error(out.error || 'RapidRAW exported no mask');
    const file = path.join(folder, `${path.parse(out.output).name}_mask_0_alpha.png`);
    return { file, pixels: readPng(await fsp.readFile(file)), photo: out.output };
  }
  async function findPerformer(ctx, p, spec, dir) {
    const { file, pixels, photo } = await aiMask(ctx, p, spec, dir, { type: spec.subject ?? 'foreground', prompt: spec.subjectPrompt });
    await freeAi(); // the face mask needs other models
    let where = analyseMask(pixels);
    if (where) {
      // the outline only suggests where the head is; RapidRAW's face mask knows it, unless the face is turned away
      try {
        const face = analyseFaces((await aiMask(ctx, p, spec, dir, { type: 'face', parts: ['faceSkin'] })).pixels);
        if (face) where = { ...where, ...face, face: true };
      } catch (e) { if (e.cancelled || ctx.cancelled) throw e; ctx.log(`${path.basename(p)}: no face found, the head is taken from the outline (${e.message})`); }
    }
    const look = readPng(await fsp.readFile(photo));
    return { mask: where ? file : null, where, colors: stageColors(look), tones: tones(look, where ? pixels : null) };
  }

  // --- PhotoCraft: the layers ------------------------------------------------------------------------------------
  async function compose({ dir, photo, size, mask, layers, made, vars, strength, outputs }) {
    const pc = await apps.photocraft({ read: [dir], write: dir });
    const warnings = [];
    try {
      const tool = async (name, args) => answer(await pc.call(name, args));
      const run = async (id, params = {}) => { try { return await tool('command_run', { id, params }); } catch (e) { throw new Error(`PhotoCraft ${id}: ${e.message}`); } };
      const { width: W, height: H } = size;
      await tool('doc_open', { path: photo });
      const long = Math.max(W, H);
      Object.assign(vars, { W, H, band: Math.round(H - long * 0.24) });
      const performer = async () => run('select.loadSelection', { channel: 'performer' });
      if (mask) {
        await tool('doc_open', { path: mask });
        await tool('doc_select', { index: 0 });
        await run('select.loadSelection', { document: 1, channel: 'composite' });
        await run('select.saveSelection', { name: 'performer' });
        await run('select.deselect');
        await tool('doc_close', { index: 1 });
        await tool('doc_select', { index: 0 });
      }
      let pending = null; // the mask of the current layer goes on last, so that filters act on the picture and not on the mask
      let skip = false;
      const finish = async () => {
        const m = pending;
        pending = null;
        if (!m || !mask) return;
        if (m.mask === 'face') {
          // a soft oval over every head: the effect goes everywhere but there
          for (const [i, f] of vars.faces.entries()) {
            const r = f.headSize * H;
            await run('select.rect', { x: Math.round(f.head[0] * W - r * 0.8), y: Math.round(f.head[1] * H - r), width: Math.round(r * 1.6), height: Math.round(r * 2), ellipse: true, mode: i ? 'add' : 'replace', feather: Math.max(1, Math.round(r * 0.35)) });
          }
          await run('layer.layerMask.hideSelection');
          await run('select.deselect').catch(() => {});
          return;
        }
        await performer();
        if (m.expand) await run('select.modify.expand', { radius: Math.max(1, Math.round(m.expand)) });
        if (m.feather) await run('select.modify.feather', { radius: Math.max(0.3, m.feather) });
        await run(m.mask === 'behind' ? 'layer.layerMask.hideSelection' : 'layer.layerMask.revealSelection');
      };
      for (const given of layers) {
        const l = fill(given, vars, long);
        if (l.id) { if (!skip) await run(l.id, l.params ?? {}); continue; }
        await finish();
        skip = false;
        if (l.text !== undefined) {
          if (!String(l.text ?? '').trim()) { skip = true; continue; }
          await run('layer.select', { layer: { ordinal: 'Frnt' } });
          // long titles are set smaller, to stay inside the picture
          const size = Math.min(l.size ?? long * 0.06, (W * 0.9) / (Math.max(1, String(l.text).length) * 0.74));
          await run('type.create', { x: W * (l.x ?? 0.5), y: H * (l.y ?? 0.93), text: String(l.text), size: Math.round(size), color: l.color ?? '#ffffff', align: l.align ?? 'center', weight: l.weight ?? 900, ...(l.font ? { font: l.font } : {}), ...(l.name ? { name: l.name } : {}) });
          continue;
        }
        if ((l.copy === 'performer' || l.rim || l.line) && !mask) { skip = true; continue; }
        if (l.fill) {
          if (!(l.opacity > 0.01)) { skip = true; continue; }
          await run('layer.select', { layer: { ordinal: 'Frnt' } });
          await run('layer.newFillLayer.solidColor', { color: l.fill });
          await run('layer.setProps', { name: l.name ?? 'Colour', blend: l.blend ?? 'normal', opacity: Math.min(1, l.opacity) });
          if (l.mask && mask) { await run('layer.layerMask.delete').catch(() => {}); pending = l; }
          continue;
        }
        if (l.line) {
          // a drawn line around the body: the outline is smoothed first, so that hair and mask errors don't make it shake
          const w = Math.max(1, Math.round(l.width ?? long * 0.003));
          const smooth = Math.max(1, Math.round(l.smooth ?? long * 0.006));
          await performer();
          await run('select.modify.feather', { radius: smooth });
          await run('select.refineEdge', { contrast: 85 });
          await run('select.saveSelection', { name: 'inside' });
          await run('select.modify.expand', { radius: w });
          await run('select.loadSelection', { channel: 'inside', operation: 'subtract' });
          if (l.soft) await run('select.modify.feather', { radius: Math.max(0.3, l.soft) });
          await run('layer.select', { layer: { ordinal: 'Frnt' } });
          await run('layer.newFillLayer.solidColor', { color: l.line });
          await run('layer.setProps', { name: l.name ?? 'Line', blend: l.blend ?? 'screen', opacity: Math.min(1, (l.opacity ?? 1) * (l.fixed ? 1 : strength)) });
          await run('channel.delete', { channel: 'inside' });
          continue;
        }
        if (l.rim) {
          // the body minus its soft inside; where the photo cuts the body off there is no edge to light
          const w = Math.max(2, Math.round(l.width ?? long * 0.008));
          await performer();
          await run('select.modify.contract', { radius: w });
          await run('select.modify.feather', { radius: w });
          await run('select.saveSelection', { name: 'inside' });
          await performer();
          await run('select.loadSelection', { channel: 'inside', operation: 'subtract' });
          await run('layer.select', { layer: { ordinal: 'Frnt' } });
          await run('layer.newFillLayer.solidColor', { color: l.rim });
          await run('layer.setProps', { name: l.name ?? 'Rim light', blend: l.blend ?? 'screen', opacity: Math.min(1, (l.opacity ?? 0.6) * strength) });
          await run('channel.delete', { channel: 'inside' });
          continue;
        }
        await run('layer.select', { layer: { ordinal: l.place ? 'Frnt' : 'Back' } });
        if (l.place) {
          const src = made.get(l.place);
          await tool('doc_place', { path: src.file, scale: (100 * W) / src.width, center: [W / 2, H / 2] });
          await run('layer.rasterize.smartObject');
        } else {
          if (l.copy === 'photo') await run('layer.duplicate');
          else { await performer(); await run('layer.new.layerViaCopy'); }
          await run('layer.arrange.bringToFront').catch(() => {}); // already in front
          if (l.dx || l.dy || l.zoom) {
            await run('edit.transform', { scaleX: 100 * (l.zoom ?? 1), scaleY: 100 * (l.zoom ?? 1), dx: l.dx ?? 0, dy: l.dy ?? 0, reference: [vars.x * W, vars.y * H] });
          }
        }
        const opacity = Math.min(1, Math.max(0, (l.opacity ?? 1) * (l.fixed ? 1 : strength)));
        await run('layer.setProps', { name: l.name ?? l.place ?? l.copy, blend: l.blend ?? 'normal', opacity, ...(l.channels ? { channels: l.channels } : {}) });
        if (l.mask) pending = l;
      }
      await finish();
      for (const o of outputs) {
        const r = await tool('doc_save', o);
        // a JPEG is flat and 8-bit by nature; only what the layered file loses is worth telling
        if (Array.isArray(r?.warnings) && !o.path.endsWith('.jpg')) warnings.push(...r.warnings.filter((w) => !/text metadata/.test(w)));
      }
      return { width: W, height: H, warnings };
    } finally { pc.close(); }
  }
  async function freeName(folder, stem, exts) {
    const taken = new Set(await fsp.readdir(folder).catch(() => []));
    for (let i = 1; ; i++) { const n = i === 1 ? stem : `${stem}-${i}`; if (exts.every((e) => !taken.has(`${n}.${e}`))) return n; }
  }

  /** One finished picture */
  async function make(ctx, p, l, base, spec, dir) {
    const work = path.join(dir, l.id);
    await fsp.mkdir(work, { recursive: true });
    const colors = spec.colors?.length ? spec.colors : l.colors ?? base.colors;
    const [a, b] = [colors[0], colors[1] ?? colors[0]];
    const hueOf = (c) => Math.round(hsv(...[1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)))[0]);
    const head = base.where?.head ?? [0.5, 0.42];
    const headSize = Math.min(0.3, Math.max(0.03, base.where?.headSize ?? 0.1));
    const top = head[1] - headSize; // of the head, not of a raised hand
    const vars = { x: head[0], y: head[1], a, b, deepA: hex(hueOf(a), 0.9, 0.38), title: spec.title ?? '', titleStyle: spec.titleStyle ?? 'chrome',
      // with room above the head the letters stand behind it: it covers only the lower part of one or two of them.
      // Without room they stand in front, at the bottom, where nothing hides them
      ...(top >= 0.17 ? { titleY: Math.min(0.42, top - 0.02), titleMask: 'behind' } : { titleY: 0.84, titleMask: '' }),
      // without a found face the outline tells only roughly where it is, in profile it can be beside the middle of the head
      headSize, faces: base.where?.faces ?? [{ head, headSize: headSize * 1.6 }], seed: spec.seed ?? 7,
      ...toneVars(base.tones ?? { dark: 0.05, mid: 0.3, light: 0.9, backdrop: 0.14 }, base.lift) };
    vars.dimAll = Math.round(vars.dim * 35) / 100;
    const { width: W, height: H } = base.size;
    const long = Math.max(W, H);
    const made = new Map();
    const devices = new Set();
    for (const s of l.steps) {
      ctx.checkCancelled();
      if (s.app === 'photocraft') continue;
      const file = path.join(work, `${s.as}.png`);
      ctx.log(`${path.basename(p)} · ${l.title}: ${s.app === 'gimp' ? 'GIMP' : 'Blender'} makes ${s.as}`);
      if (s.app === 'gimp') {
        const input = !s.input || s.input === 'photo' ? base.file : made.get(s.input).file;
        const r = await apps.gimp(work, { input, output: file, filters: fill(s.filters, vars, long) }, { onCancel: ctx.onCancel });
        made.set(s.as, { file, width: r.size[0] });
      } else {
        const k = Math.min(1, Math.max(0.1, s.scale ?? 0.5));
        const width = Math.round(W * k);
        const r = await apps.blender(work, { kind: s.kind, width, height: Math.round(H * k), output: file, params: fill(s.params ?? {}, vars, long * k) }, { timeout: 20 * 60 * 1000, onCancel: ctx.onCancel });
        if (r.device) devices.add(r.device);
        made.set(s.as, { file, width });
      }
    }
    ctx.checkCancelled();
    ctx.log(`${path.basename(p)} · ${l.title}: PhotoCraft builds the layers`);
    const master = spec.master === 'none' ? null : spec.master ?? 'psd';
    const layers = l.steps.at(-1).layers;
    let strength = spec.strength ?? 1;
    const jpg = path.join(work, 'out.jpg');
    const outputs = [...(master ? [{ path: path.join(work, `out.${master}`) }] : []), { path: jpg, quality: spec.quality ?? 93 }];
    // everything lives below `dir`, the only folder PhotoCraft sees
    const build = () => compose({ dir, photo: base.file, size: base.size, mask: base.mask, layers, made, vars, strength, outputs });
    let built = await build();
    let [m] = await proc.measureFiles([jpg]);
    let issues = m ? judge(m) : [];
    if (issues.some((x) => x.kind === 'white')) {
      strength *= 0.55;
      ctx.log(`${path.basename(p)} · ${l.title}: too bright, building again with less effect`);
      built = await build();
      [m] = await proc.measureFiles([jpg]);
      issues = m ? judge(m) : [];
    }
    const folder = spec.folder || path.join(path.dirname(p), 'Studio');
    await fsp.mkdir(folder, { recursive: true });
    const exts = ['jpg', ...(master ? [master] : [])];
    const name = await freeName(folder, `${shorten(path.parse(p).name)}-${l.id}`, exts);
    const output = path.join(folder, `${name}.jpg`);
    await fsp.copyFile(jpg, output);
    let masterFile;
    if (master) { masterFile = path.join(folder, `${name}.${master}`); await fsp.copyFile(path.join(work, `out.${master}`), masterFile); }
    await fsp.rm(work, { recursive: true, force: true });
    return { output, master: masterFile, colors: [a, b], strength, size: [built.width, built.height], warnings: built.warnings.length ? built.warnings.slice(0, 5) : undefined,
      renderedOn: devices.size ? [...devices].join(', ') : undefined, qa: m ? { median: r3(m.median), whiteClip: r3(m.whiteClip), issues: issues.map((x) => `${x.kind}: ${x.detail}`) } : undefined };
  }
  const r3 = (v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);

  /** spec: { paths, looks, recipe, title, titleStyle, colors, strength, longEdge, folder, grade, denoise, master, quality, seed, subject } */
  async function run(ctx, spec) {
    const looks = spec.recipe ? [{ id: shorten(spec.recipe.id || spec.recipe.title || 'custom', 40).toLowerCase() || 'custom', title: spec.recipe.title || 'Custom', ...spec.recipe, steps: spec.recipe.steps }] : spec.looks.map(look);
    const total = spec.paths.length * looks.length;
    const done = new Set((spec.done ??= []));
    ctx.progress(done.size, total);
    await fsp.mkdir(workRoot, { recursive: true });
    for (const p of spec.paths) {
      const todo = looks.filter((l) => !done.has(`${p}|${l.id}`));
      if (!todo.length) continue;
      const dir = await fsp.mkdtemp(path.join(workRoot, 'photo-'));
      let found = null;
      let findError = null;
      const developed = new Map(); // grade -> file: looks with the same grade share one export
      try {
        ctx.progress(done.size, total, p);
        const own = await proc.load(p);
        const copy = await workingCopy(p, dir, own);
        const clean = await denoise(ctx, copy, spec, own);
        const edited = spec.isEdited ? spec.isEdited(own) : false;
        const wantGrade = spec.grade === 'always' || (spec.grade !== 'never' && !edited);
        ctx.log(`${path.basename(p)}: RapidRAW finds the performer`);
        try { found = await findPerformer(ctx, copy, spec, dir); } catch (e) { if (e.cancelled) throw e; findError = e.message; ctx.log(`${path.basename(p)}: no performer mask (${e.message})`); }
        await freeAi();
        for (const l of todo) {
          ctx.checkCancelled();
          const t0 = Date.now();
          const r = { path: p, look: l.id };
          try {
            if (l.subject && !found?.mask) throw new Error(`${l.title} needs a performer, and none was found in this photo${findError ? ` (${findError})` : ''}`);
            const grade = wantGrade && l.grade ? { ...l.grade, exposure: Math.round(((l.grade.exposure ?? 0) + (found?.tones.lift ?? 0)) * 100) / 100 } : null;
            const key = JSON.stringify(grade);
            if (!developed.has(key)) {
              ctx.log(`${path.basename(p)}: RapidRAW develops the photo${grade ? ` for ${l.title}` : ' with its own edit'}`);
              const d = await develop(ctx, copy, spec, path.join(dir, `d${developed.size}`), grade, clean);
              developed.set(key, { ...d, size: await tiffSize(d.file), lift: grade ? found?.tones.lift ?? 0 : 0 });
            }
            Object.assign(r, await make(ctx, p, l, { ...found, colors: found?.colors ?? ['#ffb066', '#38c6ff'], ...developed.get(key) }, spec, dir), { ok: true, performer: found?.where ?? null });
          } catch (e) {
            if (e.cancelled || ctx.cancelled) throw e;
            r.ok = false;
            r.error = e.message;
            ctx.log(`${path.basename(p)} · ${l.title} failed: ${e.message}`);
            log.warn?.(`[studio] ${p} ${l.id}: ${e.message}`);
          }
          r.seconds = Math.round((Date.now() - t0) / 1000);
          ctx.result(r);
          if (r.ok) spec.done.push(`${p}|${l.id}`); // a failed one is tried again by "resume"
          done.add(`${p}|${l.id}`);
          ctx.progress(done.size, total);
        }
      } finally {
        await freeAi();
        if (process.env.RR_STUDIO_KEEP !== '1') await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); // RR_STUDIO_KEEP=1: look at the parts
      }
    }
    ctx.progress(done.size, total, null);
    const all = ctx.job.results;
    return { made: all.filter((r) => r.ok).map((r) => ({ photo: r.path, look: r.look, output: r.output, master: r.master })),
      failed: all.filter((r) => r.ok === false).map((r) => ({ photo: r.path, look: r.look, error: r.error })),
      note: 'Creative composites: light, sparks or letters were added that were not on stage. Say so when they are published next to reportage photos.' };
  }

  /** Denoise for the picture only (the edit of the photo is not changed); auto: by measured noise and ISO, unless the edit has it */
  async function denoise(ctx, p, spec, own) {
    const mode = spec.denoise ?? 'auto';
    if (mode === 'keep' || (mode === 'auto' && own.aiDenoiseEnabled)) return {};
    if (mode === 'none') return { aiDenoiseEnabled: false };
    let noise = 0;
    try { noise = (await proc.measureSource(p)).noise; } catch { /* the ISO decides */ }
    let iso = 0;
    try { iso = isoOf((await proc.exif([p]))[p]) || 0; } catch { /* the measure decides */ }
    // a dark RAW measures clean, because its noise hides in the black until the look brightens it: its ISO counts too.
    // Pictures from the camera (JPEG…) are denoised already. Asked for by name, denoise always runs.
    const byIso = /\.(jpe?g|png|tiff?|webp|hei[cf]|avif|jxl)$/i.test(p) ? 0 : Math.min(4.5, iso / 2600);
    const d = chooseDenoise(mode === 'auto' ? 'mixed' : mode, Math.max(noise, byIso, mode === 'auto' ? 0 : NOISE.low), iso);
    if (!d || d.method === 'none') return {};
    ctx.log(`${path.basename(p)}: ${d.method === 'ai' ? 'AI' : 'BM3D'} denoise${iso ? ` (ISO ${iso})` : ''}`);
    return { aiDenoiseEnabled: true, aiDenoiseMethod: d.method, aiDenoiseAmount: d.amount };
  }

  return { catalog, look, run, checkRecipe };
}

const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, patch) {
  const out = { ...(plain(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch ?? {})) out[k] = plain(v) && plain(out[k]) ? merge(out[k], v) : v;
  return out;
}

/** Width and height from the first directory of a TIFF */
export async function tiffSize(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const read = async (pos, n) => (await fh.read(Buffer.alloc(n), 0, n, pos)).buffer;
    const head = await read(0, 8);
    const le = head.toString('latin1', 0, 2) === 'II';
    const u16 = (b, o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
    const u32 = (b, o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    if (u16(head, 2) !== 42) throw new Error(`${path.basename(file)} is not a TIFF`);
    const at = u32(head, 4);
    const n = u16(await read(at, 2), 0);
    const dir = await read(at + 2, n * 12);
    const out = {};
    for (let i = 0; i < n; i++) {
      const tag = u16(dir, i * 12);
      if (tag === 256 || tag === 257) out[tag === 256 ? 'width' : 'height'] = u16(dir, i * 12 + 2) === 3 ? u16(dir, i * 12 + 8) : u32(dir, i * 12 + 8);
    }
    return out;
  } finally { await fh.close(); }
}
