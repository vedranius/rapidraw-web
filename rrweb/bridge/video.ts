// Video projects without the editor (MCP: rrweb/relay/video.mjs). A RapidRAW project is made by the UI's TypeScript,
// and titles and captions are drawn by a browser canvas, so both happen here, in the web view of the bridge, with
// upstream's own code from src/. Nothing of the editor's state (stores) is used.
import { invoke } from '@tauri-apps/api/core';
import type {
  AudioItem,
  BeatAnalysis,
  CaptionLength,
  CaptionStyle,
  ClipItem,
  Direction,
  FitMode,
  FrameRate,
  MediaInfo,
  Motion,
  Ticks,
  TimelineItem,
  TitleItem,
  TransitionKind,
  VideoProject,
} from '../../src/types/video';
import { INITIAL_ADJUSTMENTS, type Adjustments, normalizeLoadedAdjustments } from '../../src/utils/adjustments';
import { getCroppedDimensions } from '../../src/utils/cropUtils';
import { hasTextMotion, layoutTitle, rasterizeTitle } from '../../src/utils/video/titles';
import {
  DEFAULT_CAPTION_STYLE,
  DEFAULT_HIGHLIGHT_COLOR,
  captionAsTitle,
  captionLineLength,
  captionsFromWords,
  emptyCaptions,
  formatSrt,
  parseSubtitles,
  spokenWordTitle,
  transcriptOf,
  type SpokenWord,
} from '../../src/utils/video/captions';
import {
  addMedia,
  applyTransition,
  insertMainClips,
  placeItem,
  setAnimation,
  setItemFade,
  tidy,
  updateItem,
} from '../../src/utils/video/edit';
import {
  type TitlePreset,
  allTimelines,
  createAudioItem,
  createClipItem,
  createProject,
  createTitleItem,
  hashString,
  itemEnd,
  mainTrack,
  mediaDurationTicks,
  mediaOf,
  normalizeProject,
  sequenceDuration,
  sourceLength,
} from '../../src/utils/video/model';
import {
  type CameraMove,
  type KenBurnsMove,
  CAMERA_MOVES,
  KEN_BURNS,
  applyCamera,
  applyKenBurns,
  cameraPath,
  cameraPlan,
  cutToBeats,
  kenBurnsPlan,
} from '../../src/utils/video/montage';
import { frameTicks, secondsToTicks, snapTicks, ticksToSeconds } from '../../src/utils/video/time';
import { transitionDirection } from '../../src/utils/video/effectRegistry';

const SWEEPS = ['sweepLeft', 'sweepRight'];

interface PlanItem {
  path: string;
  kind: 'image' | 'video';
  info: MediaInfo;
  look: Adjustments | null;
  seconds?: number;
  in?: number;
  out?: number;
  speed?: number;
  volume?: number;
  muted?: boolean;
  stabilize?: number;
  fit?: FitMode;
  focus?: [number, number];
  motion?: string;
  transition?: { kind: TransitionKind | 'none'; seconds: number; direction?: Direction };
}

interface PlanTitle {
  text: string;
  preset?: TitlePreset;
  start?: number;
  seconds?: number;
  x?: number;
  y?: number;
  animIn?: Motion;
  animOut?: Motion;
  style?: Partial<TitleItem>;
}

interface Plan {
  name: string;
  width: number;
  height: number;
  fps: FrameRate;
  background: string;
  items: Array<PlanItem>;
  length?: number;
  every?: number;
  music?: {
    path: string;
    info: MediaInfo;
    in: number;
    volume: number;
    fadeIn: number;
    fadeOut: number;
    duck?: number;
    beats?: BeatAnalysis;
  };
  titles: Array<PlanTitle>;
  captions?: PlanCaptions;
}

interface PlanCaptions {
  style?: Partial<CaptionStyle>;
  length?: CaptionLength;
  items?: Array<{ start: number; end: number; text: string }>;
  srt?: string;
  words?: Array<SpokenWord>;
}

type ReadyItem = PlanItem & { fit: FitMode };
type ReadyPlan = Omit<Plan, 'items'> & { items: Array<ReadyItem> };

// More of the picture than this outside the frame would cut off the performer
const MAX_LOST = 0.4;

const round = (value: number) => Math.round(value * 1000) / 1000;
const seconds = (ticks: Ticks) => round(ticksToSeconds(ticks));

// The size of the picture after the crop and rotation of its edit
const shownSize = ({ info, look }: PlanItem) =>
  getCroppedDimensions(info.width, info.height, look?.orientationSteps || 0, look?.crop ?? null);

const share = (item: PlanItem, plan: Plan) => {
  const { width, height } = shownSize(item);
  return (width / Math.max(1, height)) / (plan.width / plan.height);
};

const lostShare = (item: PlanItem, plan: Plan) => {
  const ratio = share(item, plan);
  return 1 - Math.min(ratio, 1 / ratio);
};

// Without fit: fill the frame, but show the whole picture on a blurred background when too much would be cut off
const withFit = (plan: Plan): ReadyPlan => ({
  ...plan,
  items: plan.items.map((item) => ({
    ...item,
    fit:
      item.fit ??
      (item.focus || SWEEPS.includes(item.motion ?? '') || lostShare(item, plan) <= MAX_LOST ? 'fill' : 'blur'),
  })),
});

const sourceSpan = (item: PlanItem): [number, number] => {
  const end = Math.min(item.out ?? item.info.duration, item.info.duration);
  return [Math.min(item.in ?? 0, end), end];
};

// Seconds per item; items without their own time share what is left of the wanted length
const itemSeconds = (plan: Plan, warnings: Array<string>) => {
  const own = plan.items.map((item) => {
    if (item.kind === 'image') return item.seconds ?? null;
    const [from, to] = sourceSpan(item);
    const available = (to - from) / (item.speed ?? 1);
    return item.seconds !== undefined ? Math.min(item.seconds, available) : item.out !== undefined ? available : null;
  });
  const natural = plan.items.map((item, index) => {
    if (own[index] !== null) return own[index]!;
    if (item.kind === 'image') return 3;
    const [from, to] = sourceSpan(item);
    return (to - from) / (item.speed ?? 1);
  });
  const free = own.flatMap((value, index) => (value === null ? [index] : []));
  if (!plan.length || plan.every || free.length === 0) return natural;
  const result = [...natural];
  const overlaps = plan.items.reduce(
    (sum, item, index) => sum + (index > 0 && item.transition?.kind !== 'none' ? (item.transition?.seconds ?? 0) : 0),
    0,
  );
  let left = plan.length + overlaps - own.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  let open = free;
  for (;;) {
    const each = left / open.length;
    const short = open.filter((index) => plan.items[index].kind === 'video' && natural[index] < each);
    if (short.length === 0 || short.length === open.length) {
      open.forEach((index) => {
        result[index] = Math.max(0.2, plan.items[index].kind === 'video' ? Math.min(each, natural[index]) : each);
      });
      break;
    }
    left -= short.reduce((sum, index) => sum + natural[index], 0);
    open = open.filter((index) => !short.includes(index));
  }
  if (left / open.length < 0.2) warnings.push('The length is too short for this many photos and clips; each is shown for at least 0.2 s.');
  return result;
};

const sameLook = (a: Adjustments, b: Adjustments) => JSON.stringify(a) === JSON.stringify(b);

const seedLook = (project: VideoProject, look: Adjustments | null): [VideoProject, string | null] => {
  if (!look) return [project, null];
  const loaded = normalizeLoadedAdjustments({ ...structuredClone(INITIAL_ADJUSTMENTS), ...look }) as Adjustments;
  const known = Object.entries(project.looks).find(([, candidate]) => sameLook(candidate, loaded));
  if (known) return [project, known[0]];
  const id = crypto.randomUUID();
  return [{ ...project, looks: { ...project.looks, [id]: loaded } }, id];
};

// Where the picture has to move so that focus (0..1 of the picture) is in the middle of the canvas, as far as the
// picture reaches; the canvas is always covered
const focusShift = (item: ReadyItem, plan: Plan): [number, number] => {
  if (item.fit !== 'fill' || !item.focus) return [0, 0];
  const ratio = share(item, plan);
  const size = [Math.max(1, ratio), Math.max(1, 1 / ratio)];
  return size.map((side, axis) => {
    const room = (side - 1) / 2;
    return Math.max(-room, Math.min(room, (0.5 - item.focus![axis]) * side));
  }) as [number, number];
};

const beatTimes = (item: AudioItem, analysis: BeatAnalysis, every: number, fps: FrameRate): Array<Ticks> => {
  const downbeats = new Set(analysis.downbeats);
  const shown = analysis.beats
    .map((beat) => ({ time: item.start + secondsToTicks(beat) - item.sourceIn, isDownbeat: downbeats.has(beat) }))
    .filter(({ time }) => time > 0);
  const phase = Math.max(0, shown.findIndex((beat) => beat.isDownbeat));
  return [
    ...new Set(
      shown
        .filter((_, index) => (((index - phase) % every) + every) % every === 0)
        .map(({ time }) => snapTicks(time, fps)),
    ),
  ];
};

const applyMotion = (project: VideoProject, plan: Plan, ids: Array<string>) => {
  const kenBurns = kenBurnsPlan(ids.length, 'random');
  const camera = cameraPlan(ids.length);
  return ids.reduce((next, id, index) => {
    const item = plan.items[index];
    const motion = item.motion ?? 'none';
    if (item.kind !== 'image' || motion === 'none') return next;
    if (motion === 'random') return applyKenBurns(next, [id], [kenBurns[index]]);
    if (motion === 'camera') return applyCamera(next, [id], () => cameraPath(camera[index], null));
    if (CAMERA_MOVES.includes(motion as CameraMove))
      return applyCamera(next, [id], () => cameraPath(motion as CameraMove, null));
    if (KEN_BURNS.includes(motion as (typeof KEN_BURNS)[number]))
      return applyKenBurns(next, [id], [motion as KenBurnsMove]);
    if (!SWEEPS.includes(motion)) throw new Error(`Unknown motion ${motion}`);
    const ratio = share(item, plan);
    const axis = ratio >= 1 ? 'x' : 'y';
    const reach = ((ratio >= 1 ? ratio : 1 / ratio) - 1) / 2;
    const [from, to] = motion === 'sweepLeft' ? [-reach, reach] : [reach, -reach];
    return updateItem<ClipItem>(next, id, (clip) => ({
      ...clip,
      transform: {
        ...clip.transform,
        [axis]: {
          value: from,
          keys: [
            { time: 0, value: from, ease: 'ease' },
            { time: clip.duration, value: to, ease: 'ease' },
          ],
        },
      },
    }));
  }, project);
};

// A title that is wider than the canvas is wrapped, and made smaller if one word alone is too wide
const fittedTitle = (title: TitleItem, plan: Plan, warnings: Array<string>) => {
  const wrapWidth = title.wrapWidth ?? (plan.width / plan.height) * 0.9;
  const words = title.text.split(/\s+/).filter(Boolean);
  const widest = Math.max(
    ...words.map((text) => layoutTitle({ ...title, text, wrapWidth: undefined }, plan.height).width),
  );
  const room = wrapWidth * plan.height;
  const size = widest > room ? Math.max(0.01, title.size * (room / widest) * 0.98) : title.size;
  if (size !== title.size) warnings.push(`Title "${title.text.slice(0, 40)}": size ${round(title.size)} is too wide, ${round(size)} is used.`);
  return { ...title, size, wrapWidth };
};

const addTitles = (start: VideoProject, plan: Plan, warnings: Array<string>) =>
  plan.titles.reduce((project, wanted) => {
    const { fps } = project.settings;
    const end = Math.max(...mainTrack(project).items.map(itemEnd));
    const from = snapTicks(Math.max(0, (wanted.start ?? 0) < 0 ? end + secondsToTicks(wanted.start!) : secondsToTicks(wanted.start ?? 0)), fps);
    if (from >= end) {
      warnings.push(`Title "${wanted.text.slice(0, 40)}" starts after the end of the video and was left out.`);
      return project;
    }
    const length = Math.min(end - from, secondsToTicks(wanted.seconds ?? 3));
    const base = createTitleItem(wanted.preset ?? 'title', wanted.text, from, Math.max(frameTicks(fps) * 2, snapTicks(length, fps)), 0);
    const title = fittedTitle(
      {
        ...base,
        ...wanted.style,
        transform: {
          ...base.transform,
          x: { value: wanted.x ?? base.transform.x.value },
          y: { value: wanted.y ?? base.transform.y.value },
        },
      },
      plan,
      warnings,
    );
    const { animIn = title.animIn, animOut = title.animOut } = wanted;
    let next = placeItem(project, { ...title, animIn: null, animOut: null }, 1);
    if (animIn) next = setAnimation(next, title.id, 'in', animIn);
    if (animOut) next = setAnimation(next, title.id, 'out', animOut);
    return next;
  }, start);

const withCaptions = (project: VideoProject, { style, length = 'lines', items, srt, words }: PlanCaptions, warnings: Array<string>) => {
  const { fps, width, height } = project.settings;
  const captionStyle = { ...DEFAULT_CAPTION_STYLE, ...style };
  const transcript = words ? transcriptOf(words) : undefined;
  const made = transcript
    ? captionsFromWords(transcript, captionLineLength(width, height, captionStyle), fps, { length })
    : srt !== undefined
      ? parseSubtitles(srt)
      : (items ?? [])
          .map(({ start, end, text }) => ({
            id: crypto.randomUUID(),
            start: snapTicks(secondsToTicks(start), fps),
            duration: Math.max(frameTicks(fps), snapTicks(secondsToTicks(end - start), fps)),
            text,
          }))
          .sort((a, b) => a.start - b.start);
  const end = Math.max(0, ...mainTrack(project).items.map(itemEnd));
  const shown = made
    .filter((caption) => caption.start < end)
    .map((caption) => ({ ...caption, duration: Math.min(caption.duration, end - caption.start) }));
  if (shown.length < made.length) warnings.push(`${made.length - shown.length} caption(s) start after the end of the video and were left out.`);
  return {
    ...project,
    captions: { ...emptyCaptions(), style: captionStyle, length, items: shown, ...(transcript ? { transcript } : {}) },
  };
};

const build = (wanted: Plan) => {
  const plan = withFit(wanted);
  const warnings: Array<string> = [];
  let project = createProject(plan.name, {
    width: plan.width,
    height: plan.height,
    fps: plan.fps,
    background: plan.background,
    sampleRate: 48000,
  });
  const { settings } = project;
  const times = itemSeconds(plan, warnings);
  const clips: Array<ClipItem> = [];
  plan.items.forEach((item, index) => {
    const [withRef, media] = addMedia(project, item.path, item.kind, { log: item.look ? undefined : item.info.detectedLog });
    const [seeded, look] = seedLook(withRef, item.look);
    project = seeded;
    const clip = createClipItem(media, item.info, settings, look);
    const [x, y] = focusShift(item, plan);
    clips.push({
      ...clip,
      duration: Math.max(frameTicks(settings.fps) * 2, snapTicks(secondsToTicks(times[index]), settings.fps)),
      fit: item.fit,
      transform: { ...clip.transform, x: { value: x }, y: { value: y } },
      ...(item.kind === 'video'
        ? {
            sourceIn: secondsToTicks(sourceSpan(item)[0]),
            speed: item.speed ?? 1,
            volume: { value: item.volume ?? 1 },
            muted: !!item.muted,
            ...(item.stabilize ? { stabilize: { strength: item.stabilize } } : {}),
          }
        : {}),
    });
    const lost = lostShare(item, plan);
    if (item.fit === 'fill' && !item.focus && lost > MAX_LOST && !SWEEPS.includes(item.motion ?? ''))
      warnings.push(`items[${index}]: ${Math.round(lost * 100)} % of the picture is outside the frame and no focus was given. Look at a preview; set focus, fit "blur" or motion "sweepRight".`);
  });
  project = tidy(insertMainClips(project, clips, 0));
  const ids = clips.map((clip) => clip.id);

  let music: AudioItem | null = null;
  if (plan.music) {
    const { path, info, volume, beats } = plan.music;
    const [withRef, media] = addMedia(project, path, 'audio');
    const item = createAudioItem(media, info, 0, settings);
    const from = secondsToTicks(Math.min(plan.music.in, info.duration));
    music = {
      ...item,
      sourceIn: from,
      duration: snapTicks(Math.max(frameTicks(settings.fps) * 2, secondsToTicks(info.duration) - from), settings.fps),
      volume: { value: volume },
      ...(beats?.beats.length ? { beats: true } : {}),
      ...(plan.music.duck ? { duck: -Math.abs(plan.music.duck) } : {}),
    };
    project = placeItem(withRef, music, 0);
  }

  const cuts = music && plan.every && plan.music?.beats ? beatTimes(music, plan.music.beats, plan.every, settings.fps) : [];
  if (plan.every && cuts.length === 0) warnings.push('No beats were found in the music; the cuts are not on beats.');
  // a transition ends on the cut; it must stay short next to the time between two cuts
  const spacing = cuts.length > 1 ? (cuts[cuts.length - 1] - cuts[0]) / (cuts.length - 1) : Number.POSITIVE_INFINITY;
  plan.items.forEach(({ transition }, index) => {
    if (index === 0 || !transition || transition.kind === 'none') return;
    const direction = transitionDirection(transition.kind, transition.direction);
    project = applyTransition(project, ids[index], {
      kind: transition.kind,
      duration: Math.min(secondsToTicks(transition.seconds), Math.floor(spacing * 0.4)),
      ...(direction ? { direction } : {}),
    });
  });
  if (cuts.length > 0) {
    const infos = new Map(plan.items.map((item) => [item.path, item.info]));
    project = cutToBeats(project, ids, cuts, (current, item) => {
      const media = 'media' in item ? mediaOf(current, item.media) : null;
      return media ? mediaDurationTicks(infos.get(media.path), media.kind) : Number.POSITIVE_INFINITY;
    });
  }
  project = applyMotion(project, plan, ids);

  const end = Math.max(...mainTrack(project).items.map(itemEnd));
  if (music) {
    const { id } = music;
    if (music.duration < end) warnings.push(`The music ends at ${seconds(music.duration)} s, the video at ${seconds(end)} s.`);
    project = updateItem<AudioItem>(project, id, (item) => ({ ...item, duration: Math.min(item.duration, end) }));
    project = setItemFade(project, id, 'fadeIn', secondsToTicks(plan.music!.fadeIn));
    project = setItemFade(project, id, 'fadeOut', secondsToTicks(plan.music!.fadeOut));
  }
  project = addTitles(project, plan, warnings);
  if (plan.captions) project = withCaptions(project, plan.captions, warnings);
  project = tidy(project);

  const onBeat = new Set(cuts);
  return {
    project,
    warnings,
    ...describe(project),
    ...(cuts.length > 0
      ? { cutsOnBeat: mainTrack(project).items.slice(0, -1).filter((item) => onBeat.has(itemEnd(item))).length }
      : {}),
  };
};

const describe = (project: VideoProject) => ({
  seconds: seconds(sequenceDuration(project)),
  width: project.settings.width,
  height: project.settings.height,
  fps: round(project.settings.fps.num / project.settings.fps.den),
  timeline: mainTrack(project).items.map((item) => ({
    start: seconds(item.start),
    end: seconds(itemEnd(item)),
    type: item.type,
    ...(item.type === 'clip'
      ? {
          path: mediaOf(project, item.media)?.path,
          graded: !!item.look,
          ...(item.transitionIn ? { transition: item.transitionIn.kind } : {}),
          ...(item.camera ? { camera: true } : {}),
        }
      : {}),
  })),
  overlays: project.videoTracks
    .slice(1)
    .flatMap((track) => track.items)
    .map((item) => ({
      start: seconds(item.start),
      end: seconds(itemEnd(item)),
      type: item.type,
      ...(item.type === 'title' ? { text: item.text } : {}),
    })),
  audio: project.audioTracks
    .flatMap((track) => track.items)
    .map((item) => ({ start: seconds(item.start), end: seconds(itemEnd(item)), path: mediaOf(project, item.media)?.path })),
  captions: project.captions?.enabled ? project.captions.items.length : 0,
});

const FACES = import.meta.glob<string>('../../src/assets/fonts/poppins/poppins-{500,700}*.woff2', {
  eager: true,
  query: '?url',
  import: 'default',
});
const RANGES: Record<string, string> = {
  'latin-ext':
    'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF',
  latin:
    'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD',
};
let fonts: Promise<void> | null = null;

// The font of the app, which a title without a font of its own uses (src/styles.css, useAppInitialization.ts)
const loadFonts = () =>
  (fonts ??= (async () => {
    const settings = await invoke<{ fontFamily?: string }>('load_settings');
    if (settings.fontFamily === 'system') {
      document.body.style.fontFamily = '-apple-system, BlinkMacSystemFont, system-ui, sans-serif';
      return;
    }
    await Promise.all(
      Object.entries(FACES).map(async ([file, url]) => {
        const [, weight, italic, subset] = /poppins-(\d+)(-italic)?-(latin-ext|latin)\.woff2/.exec(file)!;
        const face = new FontFace('Poppins', `url(${url})`, {
          weight,
          style: italic ? 'italic' : 'normal',
          unicodeRange: RANGES[subset],
        });
        document.fonts.add(await face.load());
      }),
    );
    document.body.style.fontFamily = "'Poppins', system-ui, sans-serif";
  })().catch((err) => {
    fonts = null;
    throw err;
  }));

const titlesIn = (project: VideoProject): Array<TitleItem> => {
  const { captions, settings } = project;
  const aspect = settings.width / settings.height;
  const spoken = (captions?.enabled ? captions.items : []).flatMap((caption) => {
    const title = captionAsTitle(caption, captions!.style, aspect);
    return captions!.style.highlight
      ? [title, spokenWordTitle(title, captions!.style.highlightColor ?? DEFAULT_HIGHLIGHT_COLOR, captions!.style.highlightBold)]
      : [title];
  });
  return [...allTimelines(project).flatMap((timeline) => timeline.videoTracks.flatMap((track): Array<TimelineItem> => track.items)), ...spoken].filter(
    (item): item is TitleItem => item.type === 'title' && item.text.trim().length > 0,
  );
};

// Draws every title and caption the backend does not have yet; returns the key of each (ExportRequest.titleKeys)
const drawTitles = async (project: VideoProject) => {
  const titles = titlesIn(project);
  if (titles.length === 0) return {};
  await loadFonts();
  const { height } = project.settings;
  const keyOf = ({ id: _id, start: _start, duration: _duration, transform: _transform, ...title }: TitleItem) =>
    `rr${hashString(JSON.stringify([title, height]))}`;
  const keys = Object.fromEntries(titles.map((title) => [title.id, keyOf(title)]));
  const missing = new Set(await invoke<Array<string>>('video_missing_titles', { keys: [...new Set(Object.values(keys))] }));
  for (const title of titles) {
    const key = keys[title.id];
    if (!missing.delete(key)) continue;
    const raster = await rasterizeTitle(title, height);
    if (!raster) throw new Error(`The title "${title.text}" could not be drawn`);
    const { pixels, units } = raster;
    const body = new Uint8Array(pixels.length + (units?.pixels.length ?? 0));
    body.set(pixels);
    if (units) body.set(units.pixels, pixels.length);
    await invoke('video_upload_title', body, {
      headers: {
        'x-title-key': key,
        'x-title-width': String(raster.width),
        'x-title-height': String(raster.height),
        ...(units && hasTextMotion(title)
          ? { 'x-title-characters': String(units.characters), 'x-title-words': String(units.words) }
          : {}),
      },
    });
  }
  return keys;
};

const stabilizeRequests = (project: VideoProject) => {
  const ranges = new Map<string, Array<[number, number]>>();
  for (const item of allTimelines(project).flatMap((timeline) => timeline.videoTracks.flatMap((track) => track.items))) {
    if (item.type !== 'clip' || item.freeze || !((item.stabilize?.strength ?? 0) > 0)) continue;
    const media = mediaOf(project, item.media);
    if (media?.kind !== 'video') continue;
    const span = sourceLength(item, project.settings.fps);
    const low = item.reverse ? item.sourceIn - span : item.sourceIn;
    ranges.set(media.path, [...(ranges.get(media.path) ?? []), [ticksToSeconds(low), ticksToSeconds(low + span)]]);
  }
  return [...ranges].map(([path, list]) => ({ path, ranges: list }));
};

const opened = (raw: unknown): VideoProject => {
  const project = normalizeProject(raw);
  if (!project) throw new Error('This is not a RapidRAW video project');
  return project;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- checked by rrweb/relay/video.mjs
export const videoCommands: Record<string, (args: any) => Promise<unknown>> = {
  __rr_video_build: async ({ plan }: { plan: Plan }) => {
    if (plan.titles.length > 0 || plan.captions) await loadFonts();
    return build(plan);
  },
  __rr_video_describe: async ({ project }) => describe(opened(project)),
  // everything a render needs from the web view; size: the size of the export, if it is not the project's own
  __rr_video_prepare: async ({ project: raw, size }) => {
    const own = opened(raw);
    const project = size ? { ...own, settings: { ...own.settings, ...size } } : own;
    return { project, titleKeys: await drawTitles(project), stabilize: stabilizeRequests(project) };
  },
  __rr_video_captions: async ({ project: raw, captions }) => {
    const warnings: Array<string> = [];
    await loadFonts();
    const project = withCaptions(opened(raw), captions, warnings);
    return { project, warnings, srt: formatSrt(project.captions.items), captions: project.captions.items.map((c) => ({ start: seconds(c.start), end: seconds(c.start + c.duration), text: c.text })) };
  },
};
