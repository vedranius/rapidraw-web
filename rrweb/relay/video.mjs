// Video projects for the MCP server (rapidraw_video): photos and clips become a RapidRAW video project (.rrproj) that
// a person can open and keep editing in RapidRAW, and an MP4. Works without a browser tab.
//
// - The project is built by RapidRAW's own TypeScript, in the web view of the bridge (rrweb/bridge/video.ts:
//   __rr_video_build), so it is what the editor would have made. That web view also draws titles and captions.
// - Rendering is RapidRAW's video engine (video_export, video_export_frame).
// - A project travels as "revision": a binary body with the looks in front (src/utils/video/revisions.ts).
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const AUDIO = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus']);
const FORMATS = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1, '4:3': 4 / 3, '16:9': 16 / 9 };
const RATES = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60000, 1001], [60, 1]];
const KEN_BURNS = ['zoomIn', 'zoomOut', 'panLeft', 'panRight'];
const CAMERA = ['pushIn', 'pullOut', 'orbitLeft', 'orbitRight', 'rise', 'swoop', 'vertigo', 'float'];
const MOTIONS = ['random', 'camera', 'none', ...KEN_BURNS, 'sweepLeft', 'sweepRight', ...CAMERA];
const TRANSITIONS = ['none', 'dissolve', 'dipToBlack', 'flash', 'wipe', 'push', 'zoomBlur', 'spin', 'shake', 'glitch', 'lumaFade'];
const TEXT_ANIMATIONS = ['fade', 'slide', 'zoom', 'pop', 'blur', 'wipe', 'spin', 'typewriter', 'words'];
const DIRECTIONS = ['left', 'right', 'up', 'down'];
const PRESETS = ['title', 'lowerThird', 'bigBold', 'minimal'];
const LOUDNESS = { off: null, streaming: -14, podcast: -16, broadcast: -23 };
const EXTENSION = { h264: 'mp4', hevc: 'mp4', av1: 'mp4', proRes: 'mov' };
const SIZES = [360, 540, 720, 1080, 1440, 2160];
const MAX_ITEMS = 300;
// AI clients give up on a call after about a minute
const PREVIEW_MS = 45000;

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const num = (minimum, maximum, description) => ({ type: 'number', minimum, maximum, ...(description ? { description } : {}) });
const pair = (minimum, maximum, description) => ({ type: 'array', items: { type: 'number', minimum, maximum }, minItems: 2, maxItems: 2, description });

const color = (description) => ({ type: 'string', pattern: '^#[0-9a-fA-F]{6}$', ...(description ? { description } : {}) });
const transitionSchema = (description) => ({ ...obj({ kind: { enum: TRANSITIONS }, seconds: num(0.05, 3, 'Default 0.5'), direction: { enum: DIRECTIONS } }, ['kind']), description });
const captionStyle = obj({ size: num(0.02, 0.25, 'Fraction of the frame height, default 0.045'), color: color(), bold: { type: 'boolean' }, textCase: { enum: ['none', 'upper', 'lower'] },
  outline: num(0, 0.2), outlineColor: color(), backdrop: { type: 'boolean', description: 'Dark box behind the text, default true' }, backdropOpacity: num(0, 1),
  highlight: { type: 'boolean', description: 'Highlight each word while it is spoken' }, highlightColor: color(),
  y: num(-0.5, 0.5, 'Position from the middle of the frame, default 0.4 (bottom)'), font: str('Font installed on the server; default RapidRAW\'s own') });

export const VIDEO_TOOL = { name: 'rapidraw_video', title: 'Video from photos and clips',
  description: 'Makes a video (reel, story, slideshow, gig recap) from photos and/or video clips with RapidRAW\'s video editor, without a browser tab: moves on stills (Ken Burns or a 3D camera move with real depth), transitions, cuts on the beats of a music file, titles, captions, and the RapidRAW edit of every photo as its grade. The result is a normal RapidRAW project file (.rrproj) that the user can open and keep editing in the RapidRAW desktop app, and an MP4.\n' +
    'Order: 1. probe the clips and the music. 2. create the project (seconds; a new file, never overwrites). 3. preview it and LOOK at the frames: are people cut off, are titles readable? If something is wrong, create it again with changed arguments. 4. export (background job: follow with rapidraw_job).\n' +
    'Actions:\n- probe: paths → for each file length, size, fps, sound; for music also tempo and beat times.\n' +
    '- create: items (or paths) + format → project path, timeline and warnings. Without options: Ken Burns on photos, a short dissolve; with music hard cuts on the beat, music faded out at the end and the clips\' own sound muted.\n' +
    '- preview: project → a few rendered frames as images (times or frames). With path of a clip or a finished video: a strip of frames from it.\n' +
    '- read: project → its timeline (also a project the user made).\n' +
    '- export: project → video file next to the project; jobId.\n' +
    '- captions: project → speech is transcribed on the server (25 European languages, about 650 MB model on first use) and saved as a new project with captions; or path of a clip → only the text with times. Sung lyrics over loud music are not recognised reliably. jobId.\n' +
    '- status: encoders, speech model, recent projects.\n' +
    'Limits: original photos, clips and existing files are never changed; nothing is uploaded or posted. Rendering without a real GPU is slow. SDR only.',
  inputSchema: obj({
    action: { enum: ['probe', 'create', 'preview', 'read', 'export', 'captions', 'status'] },
    paths: { type: 'array', items: { type: 'string' }, maxItems: MAX_ITEMS, description: 'probe: files to look at (at most 50). create: photos and clips in order, when no item needs its own settings' },
    items: { type: 'array', maxItems: MAX_ITEMS, description: 'create: photos and clips in order. The options of the call are the defaults of every item', items: obj({
      path: str('Absolute path of a photo or clip'), seconds: num(0.1, 600, 'How long it is shown (not used when cutting on beats)'),
      in: num(0, 86400, 'Clip: start in the source, seconds'), out: num(0, 86400, 'Clip: end in the source, seconds'), speed: num(0.1, 16, 'Clip: 0.5 = slow motion'),
      volume: num(0, 4), muted: { type: 'boolean' }, stabilize: num(0, 1, 'Clip: steadies a shaky clip; 0.67 is a good start, 1 strong'),
      fit: { enum: ['fill', 'blur', 'fit'] }, focus: pair(0, 1, '[x, y] in the photo as shown by rapidraw_preview (0..1): the point to keep in the frame when fill crops it, e.g. the singer\'s face'),
      motion: { enum: MOTIONS }, transition: transitionSchema('Transition from the item before'),
      adjustments: { type: 'object', description: 'Extra RapidRAW adjustments for this item in the video only, on top of its saved edit, e.g. {exposure: 0.3}; keys as in rapidraw_apply_adjustments' } }, ['path']) },
    format: { enum: Object.keys(FORMATS), description: 'create: 9:16 reel/story, 4:5 feed, 1:1, 16:9' },
    size: { enum: SIZES, description: 'Short side in pixels. create: default 1080. export: default the project\'s' },
    fps: { enum: [24, 25, 30, 50, 60], description: 'create: default the fps of the first clip, or 30' },
    seconds: num(0.1, 600, 'create: seconds per photo, default 3 (with music: about 2, on the beat)'),
    length: num(1, 3600, 'create: total length in seconds; photos and untrimmed clips share it'),
    music: { ...obj({ path: str('mp3, wav, m4a, aac, flac, ogg or opus'), in: num(0, 86400, 'Start in the music, seconds'), volume: num(0, 4), fadeIn: num(0, 30), fadeOut: num(0, 30, 'Default 1.5'),
      everyBeats: { type: 'integer', minimum: 0, maximum: 64, description: 'A cut every n beats (4 = every bar); 0: do not cut on beats. Default: fits seconds or length' },
      duck: num(0, 40, 'Lowers the music by this many dB while a clip\'s speech is heard (12 is usual); unmute the clips') }, ['path']), description: 'create: music under the whole video. Ask the user for a file they may use' },
    motion: { enum: MOTIONS, description: 'create: move on photos. random (default): a different Ken Burns move for each; camera: a different 3D camera move for each (depth is computed once per photo, slower); sweepLeft/sweepRight: glides across a photo that is wider (or taller) than the frame, good for landscape photos in 9:16' },
    transition: transitionSchema('create: between all items; default dissolve 0.5 s, with music none'),
    fit: { enum: ['fill', 'blur', 'fit'], description: 'create: fill crops to the frame, blur shows the whole picture on a blurred copy, fit on the background colour. Default: fill, or blur where more than 40 % would be cut off and no focus is given' },
    muted: { type: 'boolean', description: 'create: mute the sound of the clips; default true with music' },
    background: color('create: #rrggbb, default #000000'),
    titles: { type: 'array', maxItems: 50, description: 'create: texts over the picture', items: obj({ text: str('Text; \\n starts a new line'), preset: { enum: PRESETS },
      start: num(-3600, 3600, 'Seconds; negative counts from the end. Default 0'), seconds: num(0.1, 3600, 'Default 3'), x: num(-0.5, 0.5, 'Position of the middle of the text, from the middle of the frame'), y: num(-0.5, 0.5, '-0.35 top, 0 middle, 0.35 bottom'),
      size: num(0.02, 0.25, 'Letter size as a fraction of the frame height; made smaller when a word does not fit'), color: color(), bold: { type: 'boolean' }, italic: { type: 'boolean' }, align: { enum: ['left', 'center', 'right'] },
      font: str('Font installed on the server; default RapidRAW\'s own'), backdrop: { type: 'boolean' }, outline: num(0, 0.2), outlineColor: color(), textCase: { enum: ['none', 'upper', 'lower'] }, letterSpacing: num(-0.1, 1),
      animIn: { enum: TEXT_ANIMATIONS }, animOut: { enum: TEXT_ANIMATIONS } }, ['text']) },
    captions: { ...obj({ items: { type: 'array', maxItems: 2000, items: obj({ start: num(0, 86400), end: num(0, 86400), text: { type: 'string' } }, ['start', 'end', 'text']) }, srt: str('Text of an .srt or .vtt file instead of items'),
      style: captionStyle, length: { enum: ['lines', 'line', 'short'], description: 'captions action: how the speech is split; short: a few words at a time' } }), description: 'create: captions with your own text. captions action: style and length' },
    name: str('create: name of the project file'),
    project: str('preview, read, export, captions: absolute path of an .rrproj file'),
    path: str('preview, captions: a clip or finished video instead of a project'),
    times: { type: 'array', items: { type: 'number', minimum: 0 }, minItems: 1, maxItems: 8, description: 'preview: seconds in the video' },
    frames: { type: 'integer', minimum: 1, maximum: 8, description: 'preview: this many frames spread over the video, default 4' },
    maxEdge: { type: 'integer', minimum: 128, maximum: 1920, description: 'preview: default 640' },
    codec: { enum: Object.keys(EXTENSION), description: 'export: default h264 (plays everywhere)' }, quality: { enum: ['high', 'medium', 'low'], description: 'export: default high' },
    range: pair(0, 86400, 'export: only from..to seconds'), loudness: { enum: Object.keys(LOUDNESS), description: 'export: default off; streaming = -14 LUFS' },
    folder: str('create, export: another existing folder than the default (create: the folder of the first item; export: the folder of the project). Needs allowRisky'),
    allowRisky: { type: 'boolean', description: 'Needed with folder (the user confirmed it)' },
  }, ['action']), annotations: { destructiveHint: false } };

const round = (v, digits = 2) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : v);
const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);

// The server does not know a client that checks the schema: everything is checked here again
export function checkArgs(value, schema, at = '') {
  const where = at || 'arguments';
  if (schema.enum) { if (!schema.enum.includes(value)) throw new Error(`${where} must be one of ${schema.enum.join(', ')}`); return; }
  switch (schema.type) {
    case 'object':
      if (!plain(value)) throw new Error(`${where} must be an object`);
      for (const k of schema.required ?? []) if (value[k] === undefined) throw new Error(`${at ? `${at}.` : ''}${k} is missing`);
      if (schema.properties) for (const [k, v] of Object.entries(value)) {
        if (!schema.properties[k]) throw new Error(`${where}: unknown option ${k} (known: ${Object.keys(schema.properties).join(', ')})`);
        if (v !== undefined) checkArgs(v, schema.properties[k], at ? `${at}.${k}` : k);
      }
      return;
    case 'array':
      if (!Array.isArray(value)) throw new Error(`${where} must be a list`);
      if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) throw new Error(`${where} must have ${schema.minItems ?? 0} to ${schema.maxItems} entries, not ${value.length}`);
      value.forEach((v, i) => checkArgs(v, schema.items, `${at}[${i}]`));
      return;
    case 'number': case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) throw new Error(`${where} must be ${schema.type === 'integer' ? 'a whole number' : 'a number'}`);
      if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) throw new Error(`${where} must be between ${schema.minimum} and ${schema.maximum}, not ${value}`);
      return;
    case 'boolean': case 'string':
      if (typeof value !== schema.type) throw new Error(`${where} must be a ${schema.type}`);
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw new Error(`${where} must look like #ff3b6b`);
  }
}

/** { width, height } with even sides; size is the short side */
export function canvas(ratio, size) {
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  return ratio >= 1 ? { width: even(size * ratio), height: even(size) } : { width: even(size), height: even(size / ratio) };
}

/** The usual frame rate closest to a clip's (variable rates and 119.88 end up at 60) */
export function frameRate(fps) {
  if (!(fps > 0)) return { num: 30, den: 1 };
  const [n, den] = RATES.reduce((best, r) => (Math.abs(r[0] / r[1] - fps) < Math.abs(best[0] / best[1] - fps) ? r : best));
  return { num: n, den };
}

/** Beats per cut: 1, 2, 4, 8... so that an item is shown about `seconds` */
export function beatsPerCut(analysis, seconds) {
  const { beats } = analysis;
  if (beats.length < 2) return 1;
  const beat = (beats.at(-1) - beats[0]) / (beats.length - 1);
  return [1, 2, 4, 8, 16, 32, 64].reduce((best, n) => (Math.abs(Math.log(n * beat / seconds)) < Math.abs(Math.log(best * beat / seconds)) ? n : best));
}

/** The body of video_set_project: length of the header, header with the looks, the rest of the project */
export function projectBody(project) {
  const header = Buffer.from(JSON.stringify({ base: null, keep: [], looks: project.looks ?? {} }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  return Buffer.concat([length, header, Buffer.from(JSON.stringify({ ...project, looks: undefined }))]);
}

async function freeFile(folder, stem, ext) {
  for (let n = 1; ; n++) {
    const file = path.join(folder, `${stem}${n > 1 ? ` ${n}` : ''}.${ext}`);
    if (!(await fsp.lstat(file).then(() => true, () => false))) return file;
  }
}

export function createVideo({ bridge, checkPath, checkPatch, merge, submit, jobs, text, isEdited }) {
  const setProject = (project) => bridge('video_set_project', undefined, { raw: projectBody(project), headers: {} });

  async function probe(p) {
    try { return await bridge('video_probe', { path: p }); } catch (e) { throw new Error(`${p} cannot be used: ${e.message}`); }
  }
  const isAudio = (p) => AUDIO.has(path.extname(p).toLowerCase());

  async function readProject(p) {
    await checkPath(p);
    if (path.extname(p).toLowerCase() !== '.rrproj') throw new Error('project must be an .rrproj file (action create makes one)');
    let raw;
    try { raw = JSON.parse(await fsp.readFile(p, 'utf8')); } catch (e) { throw new Error(`Cannot read the project ${p}: ${e.message}`); }
    return raw;
  }
  // a project can name files anywhere: they must exist and be in the photo folders, like every path of this server
  async function checkMedia(project) {
    const missing = [];
    for (const m of project.media ?? []) {
      if (m.kind === 'sequence') continue;
      for (const f of m.timelapse?.frames ?? [m.path]) {
        const file = String(f).split('?vc=')[0];
        if (!(await fsp.stat(file).then((s) => s.isFile(), () => false))) missing.push(file); else await checkPath(file);
      }
    }
    if (missing.length) throw new Error(`Files of the project are missing: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ` and ${missing.length - 10} more` : ''}`);
  }
  async function outputFolder(folder, fallback, allowRisky) {
    if (!folder) return fallback;
    if (!allowRisky) throw new Error(`This writes a new file into ${folder}: confirm the folder with the user, then pass allowRisky=true. Without folder it goes to ${fallback}.`);
    await checkPath(folder);
    if (!(await fsp.stat(folder)).isDirectory()) throw new Error(`${folder} is not a folder`);
    return folder;
  }
  async function save(project, folder, name) {
    const file = await bridge('video_new_project_path', { folder, name }); // a free name
    const revision = await setProject({ ...project, name: path.parse(file).name });
    await bridge('video_save_project', { path: file, revision });
    await bridge('video_project_saved', { path: file });
    return file;
  }
  // what a render needs besides the project: titles and captions as pictures
  async function prepare(project, size) {
    const { width, height } = project.settings ?? {};
    return bridge('__rr_video_prepare', { project, ...(size ? { size: canvas(width / height, size) } : {}) });
  }

  async function create(args) {
    const { paths, items, format, music, transition, titles = [], captions, seconds, length, background = '#000000' } = args;
    if (!paths?.length === !items?.length) throw new Error('Pass items or paths: photos and clips in the order of the video');
    if (!format) throw new Error(`Pass format: ${Object.keys(FORMATS).join(', ')}`);
    const wanted = items ?? paths.map((p) => ({ path: p }));
    const files = [...new Set(wanted.map((i) => i.path))];
    for (const f of [...files, ...(music ? [music.path] : [])]) await checkPath(f);
    for (const [i, item] of wanted.entries()) {
      if (item.adjustments) checkPatch(item.adjustments);
      if (item.in !== undefined && item.out !== undefined && item.out <= item.in) throw new Error(`items[${i}]: out must be after in`);
    }
    for (const [i, c] of (captions?.items ?? []).entries()) if (c.end <= c.start) throw new Error(`captions.items[${i}]: end must be after start`);
    if (music && !isAudio(music.path)) throw new Error(`music must be one of ${[...AUDIO].join(', ')}`);
    const folder = await outputFolder(args.folder, path.dirname(wanted[0].path), args.allowRisky);

    const infos = new Map();
    const looks = new Map();
    for (const f of files) {
      if (isAudio(f)) throw new Error(`${f} is a sound file; pass it as music`);
      const info = await probe(f);
      if (!info.hasVideo && !info.isStill) throw new Error(`${f} has no picture`);
      infos.set(f, info);
      const saved = (await bridge('load_metadata', { path: f }))?.adjustments;
      looks.set(f, plain(saved) && !saved.is_null && Object.keys(saved).length && isEdited(saved) ? saved : null);
    }
    for (const [i, item] of wanted.entries()) {
      const info = infos.get(item.path);
      if (info.isStill) { for (const k of ['in', 'out', 'speed', 'stabilize', 'volume']) if (item[k] !== undefined) throw new Error(`items[${i}]: ${k} is for clips, ${path.basename(item.path)} is a photo`); }
      else if ((item.in ?? 0) >= info.duration) throw new Error(`items[${i}]: in ${item.in} is after the end of the clip (${round(info.duration)} s)`);
    }
    let sound = null;
    let every;
    if (music) {
      const info = await probe(music.path);
      if ((music.in ?? 0) >= info.duration) throw new Error(`music.in is after the end of the music (${round(info.duration)} s)`);
      const beats = music.everyBeats === 0 ? null : await bridge('video_beats', { path: music.path });
      every = beats?.beats?.length > 1 ? music.everyBeats ?? beatsPerCut(beats, length ? length / wanted.length : seconds ?? 2) : undefined;
      sound = { path: music.path, info, in: music.in ?? 0, volume: music.volume ?? 1, fadeIn: music.fadeIn ?? 0, fadeOut: music.fadeOut ?? 1.5, duck: music.duck, beats: beats ?? undefined };
    }
    const clip = wanted.map((i) => infos.get(i.path)).find((i) => !i.isStill);
    const move = args.motion ?? 'random';
    const between = transition ?? (music ? { kind: 'none' } : { kind: 'dissolve' });
    const plan = {
      name: args.name?.trim() || `${path.parse(wanted[0].path).name} video`,
      ...canvas(FORMATS[format], args.size ?? 1080), fps: args.fps ? { num: args.fps, den: 1 } : frameRate(clip?.fps), background,
      length, every, music: sound ?? undefined,
      items: wanted.map((item) => {
        const info = infos.get(item.path);
        const look = item.adjustments ? merge(looks.get(item.path) ?? {}, item.adjustments) : looks.get(item.path);
        return { path: item.path, kind: info.isStill ? 'image' : 'video', info, look, in: item.in, out: item.out, speed: item.speed, volume: item.volume, stabilize: item.stabilize,
          seconds: item.seconds ?? (info.isStill && !length ? seconds : undefined), muted: item.muted ?? args.muted ?? !!music,
          fit: item.fit ?? args.fit, focus: item.focus, motion: item.motion ?? move, transition: { seconds: 0.5, ...(item.transition ?? between) } };
      }),
      titles: titles.map(({ text: t, preset, start, seconds: s, x, y, animIn, animOut, ...style }) => ({ text: t, preset, start, seconds: s, x, y, style,
        animIn: animIn && { kind: animIn }, animOut: animOut && { kind: animOut } })),
      captions: captions && (captions.items || captions.srt !== undefined) ? { items: captions.items, srt: captions.srt, style: captions.style } : undefined,
    };
    const { project, warnings, ...summary } = await bridge('__rr_video_build', { plan });
    if (plan.captions?.srt !== undefined && !summary.captions) warnings.push('No captions were found in srt.');
    const file = await save(project, folder, plan.name);
    return text({ project: file, ...summary, ...(sound?.beats ? { tempo: round(sound.beats.tempo, 1), everyBeats: every } : {}), warnings,
      next: `rapidraw_video {action: "preview", project: "${file}"} and look at the frames, then action "export"` });
  }

  async function probeAll({ paths = [], path: one }) {
    const list = [...new Set([...paths, ...(one ? [one] : [])])];
    if (!list.length) throw new Error('Pass paths');
    if (list.length > 50) throw new Error('At most 50 files per call');
    for (const p of list) await checkPath(p);
    const out = [];
    for (const p of list) {
      try {
        const i = await probe(p);
        if (isAudio(p)) {
          const b = await bridge('video_beats', { path: p });
          const shown = b.beats.slice(0, 400);
          out.push({ path: p, type: 'music', seconds: round(i.duration), tempo: round(b.tempo, 1), beats: shown.map((t) => round(t)), downbeats: b.downbeats.filter((t) => t <= (shown.at(-1) ?? 0)).map((t) => round(t)),
            ...(b.beats.length > shown.length ? { beatsTotal: b.beats.length } : {}) });
        } else out.push({ path: p, type: i.isStill ? 'photo' : 'clip', width: i.width, height: i.height, ...(i.isStill ? {} : { seconds: round(i.duration), fps: round(i.fps, 3), variableFrameRate: i.variableFrameRate || undefined, codec: i.codec, sound: i.hasAudio, hdr: i.hdr || undefined, cameraLog: i.detectedLog }) });
      } catch (e) { out.push({ path: p, error: e.message }); }
    }
    return text({ files: out });
  }

  const image = (bytes) => ({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: 'image/jpeg' });

  async function preview({ project: file, path: clip, times, frames = 4, maxEdge = 640 }) {
    if (!file === !clip) throw new Error('Pass project, or path of a clip or finished video');
    if (clip) {
      await checkPath(clip);
      const info = await probe(clip);
      if (info.isStill || !info.hasVideo) throw new Error('path must be a video; for a photo use rapidraw_preview');
      if (times) throw new Error('times works with a project; for a clip pass frames');
      const height = Math.max(16, Math.min(256, Math.round(maxEdge * Math.min(1, info.height / info.width))));
      const strip = await bridge('video_filmstrip', { path: clip, count: frames, height });
      return { content: [image(strip), ...text({ path: clip, seconds: round(info.duration), strip: 'left to right', times: Array.from({ length: frames }, (_, i) => round((i * info.duration) / frames)) }).content] };
    }
    const raw = await readProject(file);
    await checkMedia(raw);
    const { project, titleKeys } = await prepare(raw);
    const { seconds } = await bridge('__rr_video_describe', { project });
    if (!seconds) throw new Error('The timeline is empty');
    const wanted = times ?? Array.from({ length: frames }, (_, i) => round((seconds * (i + 0.5)) / frames, 3));
    const late = wanted.filter((t) => t >= seconds);
    if (late.length) throw new Error(`times must be before the end of the video (${seconds} s), not ${late.join(', ')}`);
    const revision = await setProject(project);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rr-video-'));
    const started = Date.now();
    const content = [];
    const shown = [];
    try {
      for (const [i, time] of wanted.entries()) {
        const left = PREVIEW_MS - (Date.now() - started);
        if (left < 2000) break;
        const out = path.join(dir, `${i}.jpg`);
        const work = bridge('video_export_frame', { path: out, request: { revision, time, view: { contentPath: '', targetResolution: maxEdge, titleKeys } } }).then(() => true);
        work.catch(() => {});
        let timer;
        const done = await Promise.race([work, new Promise((r) => { timer = setTimeout(() => r(false), left); })]).finally(() => clearTimeout(timer));
        if (!done) break;
        content.push(image(await fsp.readFile(out)));
        shown.push(time);
      }
    } finally {
      // a frame that is still being rendered writes into the folder later
      setTimeout(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}), content.length === wanted.length ? 0 : 10 * 60 * 1000).unref();
    }
    return { content: [...content, ...text({ project: file, seconds, times: shown,
      ...(shown.length < wanted.length ? { note: `The frame at ${wanted[shown.length]} s is not ready yet (depth and masks are computed once per photo). Call preview again in a minute${shown.length ? ' with the times that are missing' : ''}.` } : {}) }).content] };
  }

  async function stabilize(ctx, requests) {
    if (!requests.length) return;
    ctx.log(`steadying ${requests.length} clip(s)`);
    for (let retry = true; ; retry = false) {
      const states = Object.entries(await bridge('video_stabilize', { requests, retry, exclusive: false }));
      const failed = states.filter(([, s]) => ['failed', 'cancelled', 'none'].includes(s.state)).map(([p]) => p);
      if (failed.length) throw new Error(`Could not steady ${failed.map((p) => path.basename(p)).join(', ')}; create the project without stabilize for it`);
      const running = states.filter(([, s]) => s.state === 'running');
      if (!running.length) return;
      ctx.progress(0, undefined, `steadying clips ${Math.round((100 * running.reduce((sum, [, s]) => sum + s.progress, states.length - running.length)) / states.length)} %`);
      await new Promise((r) => setTimeout(r, 700));
      ctx.checkCancelled();
    }
  }

  async function runExport(ctx, spec) {
    const raw = await readProject(spec.project);
    await checkMedia(raw);
    const { project, titleKeys, stabilize: shaky } = await prepare(raw, spec.size);
    ctx.checkCancelled();
    await stabilize(ctx, shaky);
    const output = await freeFile(spec.folder, path.parse(spec.project).name, EXTENSION[spec.codec]);
    ctx.onCancel(() => { bridge('video_cancel_export', {}).catch(() => {}); });
    ctx.checkCancelled();
    let stopping = false;
    const progress = ({ frame, total, stage }) => {
      // a cancel that came before RapidRAW had started the export
      if (ctx.cancelled && !stopping) { stopping = true; bridge('video_cancel_export', {}).catch(() => {}); }
      if (stage === 'encoding') ctx.progress(frame, total, 'frames'); else ctx.progress(undefined, total, stage);
    };
    const saved = await bridge('video_export', { request: { project, outputPath: output, codec: spec.codec, quality: spec.quality, titleKeys, range: spec.range ?? null, loudness: LOUDNESS[spec.loudness] } },
      { channel: { arg: 'onProgress', on: progress } });
    const [info, { size }] = [await probe(saved), await fsp.stat(saved)];
    ctx.result({ path: saved, ok: true });
    return { path: saved, seconds: round(info.duration), width: info.width, height: info.height, fps: round(info.fps, 3), codec: info.codec, sound: info.hasAudio, megabytes: round(size / 1e6),
      next: `Look at it: rapidraw_video {action: "preview", path: "${saved}"}` };
  }

  async function exportVideo(args) {
    if (!args.project) throw new Error('Pass project');
    const raw = await readProject(args.project);
    await checkMedia(raw);
    if (args.range && args.range[1] <= args.range[0]) throw new Error('range must be [from, to] with to after from');
    const { codec = 'h264', quality = 'high', loudness = 'off', size, range } = args;
    const encoders = await bridge('video_encoders', {});
    if (!encoders.some((e) => e.codec === codec)) throw new Error(`This server cannot encode ${codec}; it has ${[...new Set(encoders.map((e) => e.codec))].join(', ') || 'none'}`);
    const folder = await outputFolder(args.folder, path.dirname(args.project), args.allowRisky);
    const spec = { paths: [args.project], done: [], project: args.project, folder, codec, quality, loudness, size, range };
    return start('video', `Video ${path.basename(args.project)}`, spec);
  }

  async function runCaptions(ctx, spec) {
    let project;
    if (spec.project) { project = await readProject(spec.project); await checkMedia(project); }
    else {
      const info = await probe(spec.path);
      ({ project } = await bridge('__rr_video_build', { plan: { name: 'speech', ...canvas(16 / 9, 360), fps: frameRate(info.fps), background: '#000000', titles: [],
        items: [{ path: spec.path, kind: 'video', info, look: null, motion: 'none', muted: false }] } }));
    }
    ctx.onCancel(() => { bridge('video_cancel_transcription', {}).catch(() => {}); });
    ctx.checkCancelled();
    ctx.progress(0, 100, (await bridge('video_speech_model_ready', {})) ? 'listening' : 'downloading the speech model');
    const words = await bridge('video_transcribe', { project }, { channel: { arg: 'onProgress', on: (p) => ctx.progress(Math.round(p * 100), 100, 'listening') } });
    if (!words.length) return { captions: [], note: 'No speech was found.' };
    const made = await bridge('__rr_video_captions', { project, captions: { words, style: spec.style, length: spec.length } });
    const captions = made.captions.slice(0, 500);
    if (!spec.project) return { captions, ...(made.captions.length > 500 ? { captionsTotal: made.captions.length } : {}), next: 'Pass them as captions.items of create (times are those of the clip)' };
    const file = await save(made.project, path.dirname(spec.project), `${path.parse(spec.project).name} captions`);
    ctx.result({ path: file, ok: true });
    return { project: file, captions, warnings: made.warnings, next: 'Check names and unclear words with the user; preview or export the new project' };
  }

  async function captionsJob({ project, path: clip, captions = {} }) {
    if (!project === !clip) throw new Error('Pass project, or path of a clip');
    if (project) await checkMedia(await readProject(project));
    else { await checkPath(clip); const i = await probe(clip); if (!i.hasAudio) throw new Error('This clip has no sound'); if (!i.hasVideo) throw new Error('path must be a clip with a picture'); }
    const spec = { paths: [project ?? clip], done: [], project, path: clip, style: captions.style, length: captions.length };
    return start('video-captions', `Captions for ${path.basename(project ?? clip)}`, spec);
  }

  /** The work of a job of this module, new or resumed; null for other jobs */
  const runner = (kind, spec) => (kind === 'video' ? (ctx) => runExport(ctx, spec) : kind === 'video-captions' ? (ctx) => runCaptions(ctx, spec) : null);
  function start(kind, title, spec) {
    const job = submit({ kind, title, total: 0, spec, runner: runner(kind, spec) });
    return text({ jobId: job.id, state: job.state, next: `rapidraw_job {jobId: "${job.id}", action: "wait"} until the state is done (each call waits up to 50 s); summary has the new file.` });
  }

  async function status() {
    const [version, encoders, speech, recent] = await Promise.all([bridge('video_ffmpeg_version', {}), bridge('video_encoders', {}), bridge('video_speech_model_ready', {}), bridge('video_recent_projects', {})]);
    const projects = [];
    for (const r of recent) { if (r.missing) continue; try { await checkPath(r.path); projects.push({ project: r.path, modified: new Date(r.modified).toISOString() }); } catch { /* outside the photo folders */ } }
    const running = jobs.running();
    return text({ ffmpeg: version, encoders: encoders.map((e) => ({ codec: e.codec, encoder: e.encoder, hardware: e.hardware })), speechModelReady: speech, projects,
      running: running?.kind.startsWith('video') ? jobs.view(running) : null });
  }

  const actions = {
    probe: probeAll, create, preview, export: exportVideo, captions: captionsJob, status,
    read: async ({ project }) => { if (!project) throw new Error('Pass project'); return text({ project, ...(await bridge('__rr_video_describe', { project: await readProject(project) })) }); },
  };
  return {
    runner,
    async rapidraw_video(args) {
      checkArgs(args, VIDEO_TOOL.inputSchema);
      return actions[args.action](args);
    },
  };
}
