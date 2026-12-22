// AI effects of an edit without an open tab: fog, relight, lens blur and depth motion blur need a map of the photo,
// RapidRes and shake reduction their own result. The editor makes them when a switch is turned on; a patch from an
// MCP client only sets the switch, and RapidRAW renders the photo without the effect until the result exists.

import { randomUUID } from 'node:crypto';
import path from 'node:path';

const MAPS = [
  ['fog', 'fogEnabled', 'fogDepthMap'],
  ['lens blur', 'lensBlurEnabled', 'lensBlurDepthMap'],
  ['relight', 'relightEnabled', 'relightNormalMap'],
];
const needsMotionDepth = (a) => a?.motionBlurDepthEnabled && (a.motionBlurAmount > 0 || a.motionBlurShutter > 0);

/** Effects of the edit that still have no result (by name) */
export function missingMaps(adj) {
  const out = MAPS.filter(([, on, map]) => adj?.[on] && !adj[map]).map(([name]) => name);
  const masks = (adj?.masks ?? []).map((m) => m.adjustments);
  if (!adj?.motionBlurDepthMap && [adj, ...masks].some(needsMotionDepth)) out.push('depth motion blur');
  return out;
}

/** Everything the edit has that RapidRAW computes with an AI model before the photo can be rendered with it */
export function aiSteps(adj) {
  return [...missingMaps(adj), ...(adj?.aiUpscaleEnabled ? ['RapidRes'] : []), ...(adj?.shakeReductionEnabled ? ['shake reduction'] : [])];
}

const LIGHT = { type: 'point', x: 0.5, y: 0.5, depth: 0, intensity: 40, radius: 30, angle: 135, elevation: 60, cone: 40, feather: 50, temperature: 0, tint: 0, color: '#ffffff' };
const NEEDS_RAW = /\.(jpe?g|png|tiff?|webp|heic|heif|avif|jxl|bmp)$/i;

/** Lights as RapidRAW expects them: an id and the editor's defaults for what the client left out */
export function completeLights(patch) {
  if (Array.isArray(patch?.relightLights)) patch.relightLights = patch.relightLights.map((l) => ({ ...LIGHT, ...l, id: l.id ?? randomUUID() }));
  return patch;
}

/** An effect that would do nothing */
export function effectHints(p, patch, adj) {
  const hints = [];
  if (patch.relightEnabled && !adj.relightLights?.length) hints.push('relightEnabled without relightLights only darkens the photo (relightAmbient): add at least one light.');
  if (patch.cameraMatch && NEEDS_RAW.test(p.split('?vc=')[0])) hints.push(`cameraMatch does nothing on ${path.basename(p)}: it is not a RAW.`);
  return hints;
}

/**
 * Lets RapidRAW make the missing results of a saved edit, up to `seconds`. Denoise is left out: the export makes it.
 * → null when nothing was needed, else {steps, ready, error}. After the time RapidRAW goes on by itself.
 */
export function createEffects({ bridge }) {
  const running = new Map(); // path → promise
  return async function resolve(p, adj, seconds = 45) {
    const steps = aiSteps(adj);
    if (!steps.length) return null;
    let work = running.get(p);
    if (!work) {
      work = bridge('rrweb_resolve_ai', { paths: [p], skipDenoise: true }).finally(() => running.delete(p));
      running.set(p, work);
      work.catch(() => {});
    }
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r(null), seconds * 1000); });
    const done = await Promise.race([work, late]).finally(() => clearTimeout(timer));
    if (!done) return { steps, ready: false };
    return { steps, ready: !!done[0]?.ok, error: done[0]?.error ?? undefined };
  };
}
