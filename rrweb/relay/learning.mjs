// Edit learning for the MCP server: remembers what AI clients did to which kind of photo, how the automatic check went,
// what the photographer said about it (rapidraw_feedback) and what they changed by hand afterwards, and turns that into
// lessons (preferred values, usual corrections, liked and disliked recipes, standing preferences) that go into the next
// edit plan (rapidraw_ai_plan) and to any AI client that asks (rapidraw_learned). Everything stays in one JSON file on
// the server (mcp-learning.json next to the MCP config); nothing is sent anywhere.
import fs from 'node:fs';
import path from 'node:path';

const MAX_RECORDS = 600;
const MAX_PREFERENCES = 60;
const SAMPLE_PATHS = 3; // photos of a record that are re-read to find hand corrections
const REVIEW_AFTER = 2 * 60 * 1000; // give the photographer time to touch the photos before reading them back
const REVIEW_EVERY = 30 * 60 * 1000;
const EPS = 1e-3;

// Scenes the lessons are grouped by: words in the request, the photos' AI and user tags, the skill or look used
const SCENES = [
  ['concert', /\b(concert|koncert|gig|stage|live|band|festival|musician|guitar|drum|singer|vocal|metal|rock)\b/i],
  ['wedding', /\b(wedding|vjenčanj|bride|groom|ceremony)\b/i],
  ['portrait', /\b(portrait|portret|face|headshot|model|person|people)\b/i],
  ['sport', /\b(sport|football|nogomet|basketball|match|race|athlete)\b/i],
  ['night', /\b(night|noć|astro|stars|milky|city lights)\b/i],
  ['landscape', /\b(landscape|pejzaž|mountain|sea|beach|sky|sunset|sunrise|nature|forest)\b/i],
  ['street', /\b(street|urban|city)\b/i],
  ['product', /\b(product|food|still life)\b/i],
];

export function sceneOf(text = '') {
  for (const [scene, re] of SCENES) if (re.test(text)) return scene;
  return 'general';
}

export function isoBand(iso) {
  if (!Number.isFinite(iso) || iso <= 0) return 'any';
  if (iso < 800) return 'low';
  if (iso < 3200) return 'mid';
  if (iso < 6400) return 'high';
  return 'extreme';
}

const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
const round = (v) => Math.round(v * 1000) / 1000;

/** Top-level numeric values of a patch (the sliders); nested tools (curves, hsl, masks) are kept as recipes only */
export function numericKeys(patch) {
  return Object.fromEntries(Object.entries(patch ?? {}).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)));
}

/** What the photographer changed after the AI edit: current - applied, for the sliders the AI set */
export function corrections(applied, current) {
  const out = {};
  for (const [k, v] of Object.entries(numericKeys(applied))) {
    const now = current?.[k];
    if (typeof now === 'number' && Math.abs(now - v) > EPS) out[k] = round(now - v);
  }
  return out;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function createLearning({ file, bridge, log = console, now = Date.now }) {
  let state = { version: 1, records: [], preferences: [] };
  try {
    const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(loaded.records)) state = { version: 1, records: loaded.records, preferences: loaded.preferences ?? [] };
  } catch { /* first run */ }
  let saveTimer = null;
  let lastReview = 0;
  let reviewing = null;

  function save(immediate = false) {
    const write = () => {
      saveTimer = null;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
        fs.renameSync(`${file}.tmp`, file);
      } catch (e) { log.log?.(`[mcp] could not save the edit learning: ${e.message}`); }
    };
    if (immediate) { clearTimeout(saveTimer); write(); return; }
    if (!saveTimer) saveTimer = setTimeout(write, 2000);
  }

  const id = () => `e${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  /**
   * An edit an AI client applied. context: { request, skill, tags: [], iso } (iso: the median of the photos)
   * patch: the global patch; perPhoto: { path: patch }; masks: [{ type, name, patch }]
   */
  function record({ source, jobId, paths, patch = {}, perPhoto = {}, masks = [], context = {} }) {
    const text = [context.request, context.skill, ...(context.tags ?? [])].filter(Boolean).join(' ');
    const rec = {
      id: id(), at: now(), source, jobId, paths: [...new Set(paths)].slice(0, 2000), count: new Set(paths).size,
      scene: context.scene || sceneOf(text), iso: context.iso ?? null, band: isoBand(context.iso),
      request: context.request ? String(context.request).slice(0, 500) : undefined, skill: context.skill,
      patch, perPhoto: Object.keys(perPhoto).length ? perPhoto : undefined,
      masks: masks.length ? masks.map(({ type, name, patch: p }) => ({ type, name, patch: p })) : undefined,
      feedback: [], corrections: null,
    };
    state.records.push(rec);
    if (state.records.length > MAX_RECORDS) state.records.splice(0, state.records.length - MAX_RECORDS);
    save();
    return rec;
  }

  /** Automatic check results of a processing job: how many photos needed a fix or still fail */
  function qa(jobId, result) {
    const rec = state.records.findLast((r) => r.jobId === jobId);
    if (!rec || !result) return;
    rec.qa = { photos: result.photos, fixed: Array.isArray(result.fixes) ? result.fixes.length : (result.fixes ?? 0),
      problems: (result.problems ?? []).length, issues: [...new Set((result.problems ?? []).flatMap((p) => (p.issues ?? []).map((i) => String(i).split(':')[0])))] };
    save();
  }

  /**
   * The photographer's verdict. Matches the record of jobId, or the latest record that contains any of paths, or the
   * latest record. scope "always" (or no matching record) keeps the note as a standing preference.
   */
  function feedback({ jobId, paths, rating, verdict, note, scope }) {
    const r = Number.isFinite(rating) ? Math.min(5, Math.max(1, Math.round(rating))) : verdict === 'good' ? 5 : verdict === 'bad' ? 1 : null;
    const wanted = new Set(paths ?? []);
    const rec = jobId ? state.records.findLast((x) => x.jobId === jobId)
      : wanted.size ? state.records.findLast((x) => x.paths.some((p) => wanted.has(p)))
        : state.records.at(-1);
    let preference = null;
    if (note && (scope === 'always' || !rec)) {
      preference = { at: now(), note: String(note).slice(0, 400), scene: scope === 'always' && rec ? undefined : rec?.scene };
      state.preferences.push(preference);
      if (state.preferences.length > MAX_PREFERENCES) state.preferences.splice(0, state.preferences.length - MAX_PREFERENCES);
    }
    if (rec && (r !== null || (note && scope !== 'always'))) rec.feedback.push({ at: now(), rating: r ?? undefined, note: note && scope !== 'always' ? String(note).slice(0, 400) : undefined });
    save(true);
    return { record: rec ? { id: rec.id, scene: rec.scene, band: rec.band, source: rec.source, photos: rec.count } : null, preference };
  }

  /** Reads back a few photos of recent records and stores what the photographer changed by hand */
  async function review({ force = false } = {}) {
    if (reviewing) return reviewing;
    if (!force && now() - lastReview < REVIEW_EVERY) return 0;
    reviewing = (async () => {
      lastReview = now();
      let changed = 0;
      for (const rec of state.records) {
        if (now() - rec.at < REVIEW_AFTER || !Object.keys(numericKeys(rec.patch)).length) continue;
        const found = {};
        for (const p of rec.paths.slice(0, SAMPLE_PATHS)) {
          let meta;
          try { meta = await bridge('load_metadata', { path: p }); } catch { continue; }
          if (!plain(meta?.adjustments)) continue;
          const applied = { ...numericKeys(rec.patch), ...numericKeys(rec.perPhoto?.[p]) };
          for (const [k, d] of Object.entries(corrections(applied, meta.adjustments))) (found[k] ??= []).push(d);
        }
        const next = Object.fromEntries(Object.entries(found).map(([k, ds]) => [k, round(mean(ds))]));
        if (JSON.stringify(next) !== JSON.stringify(rec.corrections ?? {})) { rec.corrections = next; changed++; }
      }
      if (changed) save();
      return changed;
    })();
    try { return await reviewing; } finally { reviewing = null; }
  }

  const ratingOf = (rec) => {
    const rs = rec.feedback.map((f) => f.rating).filter(Number.isFinite);
    return rs.length ? mean(rs) : null;
  };

  /** Lessons for a scene and ISO band, falling back to the scene, then to everything */
  function lessons({ scene, iso, band } = {}) {
    const b = band ?? isoBand(iso);
    const pools = [
      ['scene+iso', state.records.filter((r) => (!scene || r.scene === scene) && (b === 'any' || r.band === b))],
      ['scene', state.records.filter((r) => !scene || r.scene === scene)],
      ['all', state.records],
    ];
    const [level, pool] = pools.find(([, p]) => p.length >= 2) ?? ['all', state.records];
    // the photographer's rating decides; unrated edits count unless the automatic check failed a third of the photos
    const good = pool.filter((r) => (ratingOf(r) !== null ? ratingOf(r) >= 3 : !(r.qa?.problems > r.qa?.photos / 3)));

    // what the look ends up as after the photographer's own touch: applied value + their usual correction
    const finals = {};
    for (const r of good) {
      const vals = { ...numericKeys(r.patch) };
      for (const [k, d] of Object.entries(r.corrections ?? {})) vals[k] = (vals[k] ?? 0) + d;
      for (const [k, v] of Object.entries(vals)) (finals[k] ??= []).push(v);
    }
    const preferred = Object.fromEntries(Object.entries(finals).filter(([, vs]) => vs.length >= 2).map(([k, vs]) => [k, round(mean(vs))]));

    const corr = {};
    for (const r of pool) for (const [k, d] of Object.entries(r.corrections ?? {})) (corr[k] ??= []).push(d);
    const usualCorrections = Object.fromEntries(Object.entries(corr)
      .filter(([, ds]) => ds.length >= 2 && ds.filter((d) => Math.sign(d) === Math.sign(mean(ds))).length / ds.length >= 0.7)
      .map(([k, ds]) => [k, { delta: round(mean(ds)), times: ds.length }]));

    const recipe = (r) => ({ id: r.id, scene: r.scene, band: r.band, request: r.request, skill: r.skill, rating: ratingOf(r) ?? undefined,
      patch: r.patch, masks: r.masks, notes: r.feedback.map((f) => f.note).filter(Boolean) });
    const rated = pool.filter((r) => ratingOf(r) !== null);
    const liked = rated.filter((r) => ratingOf(r) >= 4).sort((a, b) => ratingOf(b) - ratingOf(a) || b.at - a.at).slice(0, 3).map(recipe);
    const disliked = rated.filter((r) => ratingOf(r) <= 2).sort((a, b) => b.at - a.at).slice(0, 3).map(recipe);
    const qaIssues = {};
    for (const r of pool) for (const i of r.qa?.issues ?? []) qaIssues[i] = (qaIssues[i] ?? 0) + 1;
    const preferences = state.preferences.filter((p) => !p.scene || !scene || p.scene === scene).slice(-12).map((p) => p.note);
    return { level, scene: scene ?? null, band: b, edits: pool.length, rated: rated.length, preferences, preferred, usualCorrections, liked, disliked, qaIssues };
  }

  /** The lessons as a few sentences for a model's prompt ('' when nothing was learned yet) */
  function guidance(context = {}) {
    const l = lessons(context);
    const lines = [];
    if (l.preferences.length) lines.push(`The photographer's standing preferences: ${l.preferences.map((p) => `"${p}"`).join('; ')}.`);
    const corr = Object.entries(l.usualCorrections);
    if (corr.length) lines.push(`After earlier AI edits of ${l.scene ?? 'such'} photos the photographer usually corrected by hand: ${corr.map(([k, c]) => `${k} ${c.delta > 0 ? '+' : ''}${c.delta}`).join(', ')}. Start closer to that.`);
    const pref = Object.entries(l.preferred);
    if (pref.length) lines.push(`Values the photographer kept on accepted edits (average): ${pref.slice(0, 14).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
    if (l.liked.length) lines.push(`Recipes rated well: ${l.liked.map((r) => JSON.stringify({ request: r.request, patch: r.patch, masks: r.masks?.map((m) => ({ type: m.type, patch: m.patch })) })).join(' | ').slice(0, 1500)}.`);
    if (l.disliked.length) lines.push(`Avoid what was rated badly: ${l.disliked.map((r) => JSON.stringify({ patch: r.patch, notes: r.notes })).join(' | ').slice(0, 800)}.`);
    const qa = Object.entries(l.qaIssues).sort((a, b) => b[1] - a[1]);
    if (qa.length) lines.push(`The automatic check often found: ${qa.slice(0, 4).map(([k, n]) => `${k} (${n}×)`).join(', ')}; prevent it in the plan.`);
    return lines.length ? `What was learned from ${l.edits} earlier edit(s) (${l.level}):\n${lines.join('\n')}` : '';
  }

  function forget({ id: rid, all }) {
    if (all) { const n = state.records.length + state.preferences.length; state = { version: 1, records: [], preferences: [] }; save(true); return n; }
    const before = state.records.length;
    state.records = state.records.filter((r) => r.id !== rid);
    save(true);
    return before - state.records.length;
  }

  const stats = () => ({ edits: state.records.length, rated: state.records.filter((r) => ratingOf(r) !== null).length,
    corrected: state.records.filter((r) => Object.keys(r.corrections ?? {}).length).length, preferences: state.preferences.length,
    scenes: [...new Set(state.records.map((r) => r.scene))] });

  return { record, qa, feedback, review, lessons, guidance, forget, stats, flush: () => save(true) };
}
