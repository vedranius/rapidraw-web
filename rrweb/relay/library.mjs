// The photo library of RapidRAW for AI clients (MCP tools, hooked into mcp.mjs), headless through the bridge:
//   rapidraw_library    index a folder, search with RapidRAW's query language, facets, completion, duplicates
//   rapidraw_albums     albums, smart albums and groups
//   rapidraw_metadata   IPTC title/caption/creator/copyright/location and keywords, for a whole set at once
//   rapidraw_keywords   the keyword tree, and keyword suggestions for photos (CLIP, a background job)
//   rapidraw_snapshots  named states of an edit: save, variants, restore, compare, virtual copies; edit history
//
// - A drive that is not connected: RapidRAW keeps its photos in the index (searchable) but blocks changes. Every path
//   goes through resolve(), which turns the bare ENOENT into "this drive is not connected".
// - Nothing here deletes photos. Changes that lose something first write an undo record (<config>/mcp-undo/<id>.json);
//   action "undo" with that id brings it back.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const KEEP_UNDO = 60;
const CHUNK = 500; // photos per bridge call for writes
const SUGGEST_BATCH = 8;
const RESTORE_NOW = 40, CREATE_NOW = 1000; // more photos: a background job
const SAMPLE = 8; // snapshots listed in an answer about a whole set
const VC = /\?vc=[0-9a-f]{6}$/;
/** The file of a photo path: virtual copies are "<file>?vc=<6 hex digits>" */
export const sourceOf = (p) => String(p).replace(VC, '');

// --- the query language (src-tauri/src/catalog/query.rs; smartRules.ts builds the same syntax in the app) ------------

const FIELDS = ['iso', 'aperture', 'f', 'shutter', 's', 'focal', 'mm', 'rating', 'color', 'camera', 'make', 'model', 'lens', 'label', 'flag', 'kw', 'keyword', 'tag',
  'taken', 'date', 'edited', 'added', 'type', 'ext', 'name', 'file', 'folder', 'title', 'caption', 'dur', 'duration', 'fps', 'city', 'country', 'dup', 'duplicate'];
export const QUERY_SYNTAX = `Terms are ANDed; OR (capitals) binds two neighbours, "-" negates, ( ) groups, "..." keeps spaces together. A bare word searches name, title, caption, keywords, camera and lens.
Numbers: iso, aperture, focal, rating, shutter (1/250), dur, fps with : >= <= > < or a range, e.g. iso>=3200, focal:70..200, shutter<1/500, rating:0.
Dates: taken, added, edited with 2026, 2026-11, 2026-11-08, a range 2026-11-01..2026-11-08, > <, or the last n d/w/m/y (added:7d; taken>30d = older than 30 days). edited:yes|no.
Choices: flag:pick|reject|none, label:red|yellow|green|blue|purple|none, type:raw|jpeg|photo|video|project, ext:raf, dup:yes|no.
Text (contains): name, folder, title, caption, camera, lens. Exact: city, country (or none). Keywords: kw:kreator, kw:"Bands|Kreator" for a path, kw:none.
Example: folder:"2026-11 Kreator" type:raw iso>=3200 (rating>=4 OR flag:pick) -flag:reject -kw:crowd`;

/** What RapidRAW would silently misread: unknown fields are searched as plain text, bad values match nothing. */
export function queryProblems(query) {
  const out = [];
  const bare = String(query ?? '').replace(/(:|[<>=]=?)?\s*"[^"]*"?/g, (m, op) => (op ? `${op}x` : ' '));
  for (const [, name] of bare.matchAll(/(?:^|[\s(-])([A-Za-z]+)\s*[:<>=]/g)) if (!FIELDS.includes(name.toLowerCase())) out.push(`"${name}" is not a search field and was searched as text`);
  if (/(^|\s)(or|and|not)(\s|$)/.test(bare)) out.push('OR and AND must be in capitals, "not" is written as "-" before the term');
  const choice = (field, values) => { for (const m of bare.matchAll(new RegExp(`\\b${field}:(\\w+)`, 'gi'))) if (m[1] !== 'x' && !values.includes(m[1].toLowerCase())) out.push(`${field}:${m[1]} matches nothing (${values.join(', ')})`); };
  choice('flag', ['pick', 'picked', 'reject', 'rejected', 'none', 'unflagged']);
  choice('label', ['red', 'yellow', 'green', 'blue', 'purple', 'none']);
  choice('dup', ['yes', 'no', 'true', 'false', '1', '0']);
  return out;
}

/** "Bands > Kreator" or "Bands|Kreator" → ["Bands", "Kreator"] */
export const keywordPath = (t) => String(t).split(/[>|]/).map((x) => x.trim()).filter(Boolean);
const keywordText = (p) => p.join(' > ');

// --- duplicates -------------------------------------------------------------------------------------------------------

const COPY_NAME = /(\(\d+\)|[ _-](copy|kopija|kopie)( ?\d*)?|[_-]\d)$/i;
const COPY_DIR = /(^|[\s_-])(backup|backups|bak|copy|copies|kopija|kopije|duplicates?|duplikati|old|temp|tmp|trash|export|exports|izvoz)([\s_-]|$)/i;

/**
 * Which file of a duplicate group to keep, and why. Work done on a photo decides first (flag, edit, rating, albums,
 * keywords), then which one looks like the original (folder and file name, size, age).
 * review: the group is not a clear case; it is never flagged without includeReview.
 */
export function proposeKeep(files, reason) {
  const flagged = (f) => (f.flag === 'pick' ? 1 : f.flag === 'reject' ? -1 : 0);
  const clean = (f) => (COPY_NAME.test(path.parse(f.path).name) ? 0 : 1);
  const home = (f) => (COPY_DIR.test(path.dirname(f.path).split(/[\\/]/).slice(-2).join(' ')) ? 0 : 1);
  const criteria = [
    ['picked', flagged], ['edited', (f) => (f.edited ? 1 : 0)], ['has virtual copies', (f) => f.virtualCopies ?? 0], ['higher rating', (f) => f.rating ?? 0],
    ['in an album', (f) => f.albums?.length ?? 0], ['more keywords and captions', (f) => f.keywords?.length ?? 0],
    ['not in a backup or export folder', home], ['original file name', clean], ['larger file', (f) => f.size ?? 0], ['older file', (f) => -(f.modified ?? 0)], ['shorter path', (f) => -f.path.length],
  ];
  const compare = (a, b) => { for (const [, of] of criteria) { const d = of(b) - of(a); if (d) return d; } return a.path < b.path ? -1 : 1; };
  const [keep, ...rest] = [...files].sort(compare);
  const why = criteria.filter(([, of]) => rest.some((r) => of(keep) > of(r))).map(([name]) => name).slice(0, 3);
  const review = [];
  if (keep.offline) review.push('the file to keep is on a drive that is not connected right now');
  if (reason === 'capture') review.push('same camera, time and size, but the files differ: compare them with rapidraw_preview');
  for (const f of rest) {
    const own = [f.edited && 'its own edit', f.flag === 'pick' && 'a pick flag', f.virtualCopies && 'virtual copies', f.albums?.length && `a place in ${f.albums.join(', ')}`].filter(Boolean);
    if (own.length) review.push(`${path.basename(f.path)} (${path.basename(path.dirname(f.path))}) has ${own.join(' and ')}`);
  }
  return { keep: keep.path, why: why.length ? why.join(', ') : 'the files are equal, first path', drop: rest.map((f) => f.path), review: review.length ? review : undefined };
}

// --- comparing edits --------------------------------------------------------------------------------------------------

const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
/** What differs between two states: { "exposure": [a, b], "hsl.reds.hue": [a, b], "mask Face lift": ["-", "added"] } */
export function compareStates(a, b, prefix = '', out = {}) {
  for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
    const [x, y] = [a?.[k], b?.[k]];
    if (JSON.stringify(x) === JSON.stringify(y)) continue;
    if (!prefix && (k === 'masks' || k === 'aiPatches') && Array.isArray(x ?? []) && Array.isArray(y ?? [])) {
      const what = k === 'masks' ? 'mask' : 'erased area';
      const byId = (list) => new Map((list ?? []).map((m) => [m.id ?? m.name, m]));
      const [mx, my] = [byId(x), byId(y)];
      for (const id of new Set([...mx.keys(), ...my.keys()])) {
        const [p, q] = [mx.get(id), my.get(id)];
        const label = `${what} ${(q ?? p).name ?? id}`;
        if (!p) out[label] = ['-', 'added'];
        else if (!q) out[label] = ['present', 'removed'];
        else if (plain(p.adjustments) && JSON.stringify(p.adjustments) !== JSON.stringify(q.adjustments)) compareStates(p.adjustments, q.adjustments, `${label}: `, out);
        else if (JSON.stringify(p) !== JSON.stringify(q)) out[label] = ['...', 'changed'];
      }
    } else if (plain(x) && plain(y)) compareStates(x, y, `${prefix}${k}.`, out);
    else {
      const short = (v) => (v === undefined ? null : JSON.stringify(v).length > 160 ? '...' : v);
      out[prefix + k] = [short(x), short(y)];
    }
  }
  return out;
}

// --- tools ------------------------------------------------------------------------------------------------------------

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const int = (minimum, maximum, def, description) => ({ type: 'integer', minimum, maximum, ...(def === undefined ? {} : { default: def }), ...(description ? { description } : {}) });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const UNDO = str('undo: the undoId an earlier call returned');
const SELECT = {
  paths: list('Absolute photo paths. Or select a set with folder, query and/or album'),
  folder: str('Every photo of this folder'), recursive: { type: 'boolean', default: true, description: 'With folder: subfolders too' },
  query: str('Only photos matching this search (syntax: rapidraw_library)'), album: str('Every photo of this album: id or name'),
};
const LOCATION = { venue: str('Sublocation, e.g. the hall or club'), city: { type: 'string' }, state: { type: 'string' }, country: { type: 'string' }, countryCode: str('ISO code, e.g. HRV') };
const IPTC = { title: str('Short title or headline'), caption: str('Description/caption'), creator: str('Photographer (credit)'), copyright: { type: 'string' }, ...LOCATION };
const PATCH = { ...IPTC, addKeywords: list('Keywords to add; "Bands > Kreator" is a path in the tree'), removeKeywords: list('Keywords to remove') };

export const LIBRARY_TOOLS = [
  { name: 'rapidraw_library', title: 'Search the photo library',
    description: 'RapidRAW\'s catalog: finds photos by EXIF, rating, keywords, text or place across all folders in milliseconds, without opening files. Use it instead of rapidraw_list_images when you look for something ("RAWs above ISO 6400 from November", "picks without a caption").\n'
      + 'status (default): indexed folders, whether they are connected or still being scanned, counts. index: adds a folder (default: the photo library) to the catalog like "Add folder" in the app, or rescans it; files are not touched, RapidRAW scans in the background, call status or index again to follow. search: query + optional folder or album → paged photos with rating, flag, label, keywords. values: every date, camera, lens, place or file type with its count and the query for it (what is in the library). complete: existing values of a field that start with text. '
      + 'duplicates: files that are copies of each other, with a proposal which one to keep and why; groups with "review" are not clear. Nothing is ever deleted: reject: true only sets the reject flag on the other copies of the groups on this page (clear groups only, unless includeReview).\n'
      + `Query syntax: ${QUERY_SYNTAX}`,
    inputSchema: obj({ action: { enum: ['status', 'index', 'search', 'values', 'complete', 'duplicates', 'undo'], default: 'status' },
      query: str('search, duplicates: see the syntax above; empty = all'), folder: str('search, duplicates: only this folder (it does not have to be indexed). index: the folder to add or rescan'),
      recursive: { type: 'boolean', default: true }, album: str('search: only inside this album (id or name)'),
      sort: { enum: ['newest', 'oldest', 'name', 'rating'], default: 'newest', description: 'search: newest/oldest by capture time' },
      kind: { enum: ['dates', 'cameras', 'lenses', 'places', 'types'], description: 'values' },
      field: { enum: ['kw', 'camera', 'lens', 'city', 'country', 'place', 'ext', 'type'], description: 'complete' }, text: str('complete: beginning (or part) of the value'),
      pathsOnly: { type: 'boolean', description: 'search: only paths (smallest answer)' },
      offset: int(0, 1e7, 0), limit: int(1, 1000, 100, 'search: photos, duplicates: groups (at most 200)'),
      seconds: int(0, 50, 10, 'index, status: wait up to this long for a running scan'),
      reject: { type: 'boolean', description: 'duplicates: set the reject flag on the copies that are not kept' }, includeReview: { type: 'boolean', description: 'With reject: also in groups marked "review" (ask the user first)' }, undoId: UNDO }),
    annotations: { destructiveHint: false } },
  { name: 'rapidraw_albums', title: 'Albums and smart albums',
    description: 'Albums collect photos from any folder without moving files (a delivery set, a portfolio); a smart album is a saved search that fills itself; a group holds albums. '
      + 'list (default): all of them with id, kind, count and the rule of smart albums. photos: the photos of one album, paged. create: kind album (optionally with photos right away: paths, folder or query), smart (rule = a query, see rapidraw_library) or group. update: name, rule or parent (parent "" = top level). add / remove: photos of a normal album; "quick" is the app\'s Quick album. delete: removes the album, never its photos (allowRisky: ask the user). undo: brings a deleted album back.',
    inputSchema: obj({ action: { enum: ['list', 'photos', 'create', 'update', 'add', 'remove', 'delete', 'undo'], default: 'list' }, ...SELECT,
      album: str('Album or group: id, name or "Group / Name"'), kind: { enum: ['album', 'smart', 'group'], default: 'album' }, name: str('create, update: the name'),
      parent: str('create, update: the group to put it in (id or name)'), rule: str('Smart album: the query, over the indexed folders'),
      offset: int(0, 1e7, 0), limit: int(1, 1000, 100), pathsOnly: { type: 'boolean' }, allowRisky: { type: 'boolean', description: 'Needed for delete' }, undoId: UNDO }),
    annotations: { destructiveHint: true } },
  { name: 'rapidraw_metadata', title: 'Captions, credits and keywords',
    description: 'IPTC metadata of photos: title, caption, creator (credit), copyright, location and keywords. Written to RapidRAW\'s sidecars (originals are never touched) and into every file exported afterwards, so caption and credit a set before delivering it. '
      + 'write: one call for a whole band\'s set (paths, or folder/query/album), e.g. {folder, caption: "Kreator live in Zagreb, 8 Nov 2026", creator: "...", venue: "Tvornica kulture", city: "Zagreb", country: "Croatia", addKeywords: ["Bands > Kreator"]}. Only the fields you pass change, "" clears a field; perPhoto {"<path>": {caption: ...}} adds or overrides fields for single photos. includePairs also writes to the JPG next to a RAW. Returns an undoId. read (default): the metadata of photos, paged; missing lists how many have no caption, creator... '
      + 'Take names, places and dates from the user or from rapidraw_library, never guess who is in a picture.',
    inputSchema: obj({ action: { enum: ['read', 'write', 'undo'], default: 'read' }, ...SELECT, ...PATCH,
      perPhoto: { type: 'object', description: '{"<path>": {title, caption, creator, copyright, venue, city, state, country, countryCode, addKeywords, removeKeywords}}' },
      includePairs: { type: 'boolean', default: false }, offset: int(0, 1e7, 0), limit: int(1, 500, 50), undoId: UNDO }),
    annotations: { destructiveHint: false, idempotentHint: true } },
  { name: 'rapidraw_keywords', title: 'Keyword tree and suggestions',
    description: 'The keyword hierarchy of the library. Keywords are written as paths: "Bands > Kreator". list (default): the tree with photo counts and synonyms, filtered by contains, paged. create: also creates missing parents; synonyms optional. rename (name), move (parent, "" = top level), merge (into: e.g. two spellings of a band): these also rewrite every photo that has the keyword, in the background. delete: removes it and its children from the tree and from all photos (allowRisky: ask the user). undo with the returned undoId. '
      + 'suggest: looks at the photos with a local AI model (CLIP, free) and proposes keywords from the tree and general ones; nothing is written. A background job: returns a jobId, results per photo in rapidraw_job {full: true}; the first use downloads the model (about 600 MB). Check the proposals, then write the good ones with rapidraw_metadata addKeywords. Put keywords on photos with rapidraw_metadata, not here.',
    inputSchema: obj({ action: { enum: ['list', 'create', 'rename', 'move', 'merge', 'delete', 'suggest', 'undo'], default: 'list' }, ...SELECT,
      keyword: str('The keyword, e.g. "Bands > Kreator"'), name: str('rename: the new name (of the last part)'), parent: str('move: the new parent'), into: str('merge: the keyword that stays'),
      synonyms: list('create: other names of the keyword (exported with it if the app is set so)'), contains: str('list: only keywords containing this text'),
      offset: int(0, 1e6, 0), limit: int(1, 1000, 200), allowRisky: { type: 'boolean', description: 'Needed for delete' }, undoId: UNDO }),
    annotations: { destructiveHint: true } },
  { name: 'rapidraw_snapshots', title: 'Snapshots, variants, history, virtual copies',
    description: 'Named states of a photo\'s edit, kept in its sidecar and visible in the app. Save one before you experiment, then try variants and restore the best. '
      + 'list (default): snapshots, the edit history and the virtual copies of a photo. create: saves the current edit of one photo or a whole set under name ("Before"); with adjustments it saves the current edit plus that patch as a snapshot, or variants [{name, adjustments}] several, all without changing the photo. compare: what differs between two states a and b (default: b = current) and, with preview, both pictures. restore: makes a state the current edit; the edit before is saved as a snapshot first, so it can always be undone (restore that one). For a set, pass paths (or folder...) and the common name; more than 40 photos run as a job (jobId). copy: a virtual copy, a second independent version of the photo without a second file (path "<file>?vc=..." works in all tools), from the current edit or from a state, optionally into an album. rename; delete (a snapshot or a virtual copy, never a photo; allowRisky).\n'
      + 'A state is: a snapshot id or name, a history step id, "current", "start" (before the first recorded step) or "unedited".',
    inputSchema: obj({ action: { enum: ['list', 'create', 'restore', 'compare', 'copy', 'rename', 'delete', 'undo'], default: 'list' }, path: str('Absolute photo path'), ...SELECT,
      name: str('create, rename: the name of the snapshot'), state: str('restore, copy, rename, delete: the state (delete: or the path of a virtual copy in path)'),
      adjustments: { type: 'object', description: 'create: patch over the current edit, as in rapidraw_apply_adjustments' },
      variants: { type: 'array', maxItems: 8, items: obj({ name: { type: 'string' }, adjustments: { type: 'object' } }, ['name', 'adjustments']) },
      a: str('compare: first state'), b: str('compare: second state (default "current")'), preview: { type: 'boolean', description: 'compare: also return both pictures' }, maxEdge: int(256, 2048, 900),
      album: str('copy: put the copy into this album. Else: every photo of this album'), allowRisky: { type: 'boolean', description: 'Needed for delete' }, undoId: UNDO }),
    annotations: { destructiveHint: true } },
];

// checkPatch, submit, accepted, preview (a render as JPEG), withPairs, notifyTab, jobs: from mcp.mjs
export function createLibrary({ bridge, within, library, dataDir, defaults = {}, merge, checkPatch, submit, accepted, preview, withPairs, notifyTab = () => {}, jobs, settle = 300 }) {
  const text = (v) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 1) }] });
  const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  // RapidRAW notices only after a while that a drive is gone: the folder is checked here too, and RapidRAW told by
  // listing it. An empty folder that had photos is the mount point of a drive that is not mounted.
  async function roots({ probe = false } = {}) {
    const all = (await bridge('library_roots', {}).catch(() => null)) ?? [];
    if (probe) for (const r of all) {
      const known = r.state !== 'offline';
      const names = await fsp.readdir(r.path).catch(() => null);
      if (names?.length || (names && !r.photoCount)) { r.back = !known || undefined; continue; }
      r.state = 'offline';
      if (!names && known) await bridge('list_images_in_dir', { path: r.path }).catch(() => {});
    }
    return all;
  }
  // the deepest indexed folder that holds p
  const rootOf = (p, all) => all.filter((r) => inside(p, r.path)).sort((a, b) => b.path.length - a.path.length)[0];
  const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
  const need = (v, what) => { if (v === undefined || v === null || v === '') throw new Error(`Pass ${what}`); return v; };

  // --- paths ------------------------------------------------------------------------------------------------------------

  /** Checks a photo or folder path (also "?vc=" of virtual copies) and explains a drive that is not connected. */
  let lately = { at: 0, offline: [] };
  async function resolve(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('path must be an absolute path');
    const source = sourceOf(p);
    try { await within(source); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const root = rootOf(source, await roots({ probe: true }));
      if (root?.state === 'offline') throw Object.assign(new Error(`${root.path} is not connected right now, so ${path.basename(source)} cannot be read or changed. Its photos can still be searched with rapidraw_library. Ask the user to connect the drive and try again. Nothing was changed.`), { offline: true });
      throw Object.assign(new Error(`Not found: ${source}${root ? '' : ' (if it is on an external drive, the drive may not be connected)'}. Nothing was changed.`), { code: 'ENOENT' }); // checkFolder (export.mjs) looks for the first folder that exists
    }
    // RapidRAW refuses changes until it has noticed that a drive is connected again (it looks once a minute)
    if (Date.now() - lately.at > 1000) lately = { at: Date.now(), offline: (await roots()).filter((r) => r.state === 'offline') };
    const back = rootOf(source, lately.offline);
    if (back) throw Object.assign(new Error(`${back.path} was connected again a moment ago and RapidRAW has not noticed yet: call rapidraw_library {action: "status", seconds: 50}, then try again. Nothing was changed.`), { back: true });
    if (source !== p) {
      const sidecar = `${source}.${p.slice(-6)}.rrdata`;
      if (!(await fsp.access(sidecar).then(() => true, () => false))) throw new Error(`This virtual copy no longer exists: ${p}`);
    }
    return p;
  }
  // a whole set, checked before anything changes; one answer for all photos of a drive that is not connected
  async function resolveAll(paths) {
    const all = [...new Set(paths)];
    for (const [i, p] of all.entries()) {
      try { await resolve(p); } catch (e) {
        if (!e.offline || all.length === 1) throw e;
        const root = rootOf(sourceOf(p), await roots({ probe: true }));
        throw new Error(`${all.slice(i).filter((x) => inside(x, root.path)).length} of ${all.length} photos are on ${root.path}, which is not connected right now. Nothing was changed. Ask the user to connect the drive, or leave these photos out.`);
      }
    }
    return all;
  }

  // --- scans ------------------------------------------------------------------------------------------------------------

  const scans = new Map(); // library-scan events: id → { label, phase, current, total }
  let keywordRewrites = 0;
  function onEvent(event, payload) {
    if (event === 'library-scan' && payload?.id) {
      if (payload.state === 'finished') scans.delete(payload.id);
      else scans.set(payload.id, { folder: payload.label, phase: payload.phase === 'folders' ? 'listing folders' : 'reading photos', done: payload.current, total: payload.total });
    } else if (event === 'library-job' && payload?.kind === 'keywordRewrite') {
      if (payload.state === 'started') keywordRewrites++;
      else if (payload.state === 'finished' || payload.state === 'failed') keywordRewrites = Math.max(0, keywordRewrites - 1);
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const scanning = async (probe) => scans.size > 0 || (await roots({ probe })).some((r) => r.scanning || r.back);
  async function waitScan(ms, probe) {
    const end = Date.now() + ms;
    await sleep(Math.min(settle, ms));
    while (Date.now() < end && await scanning(probe)) await sleep(Math.min(250, settle));
    return !(await scanning(probe));
  }
  const scanNote = () => (scans.size ? { running: [...scans.values()], note: 'RapidRAW is still reading these photos: results may be incomplete' } : undefined);

  // --- finding photos ---------------------------------------------------------------------------------------------------

  // a folder of a drive that is not connected can still be searched in the catalog
  const searchable = (dir, root) => resolve(dir).catch((e) => { if (!(e.offline || e.back) || !root) throw e; });
  async function find({ query = '', folder, recursive = true, album }) {
    let scope;
    if (album) scope = { paths: await albumPaths(await findAlbum(album)) };
    else {
      const all = await roots();
      const dir = folder || (all.length ? null : library());
      if (!dir && !all.length) throw new Error('The library is empty and no photo library is set. Pass folder, or {action: "index", folder} once');
      if (!dir) scope = { library: true };
      else {
        const root = rootOf(dir, all);
        await searchable(dir, root);
        if (root) scope = { folder: dir, recursive };
        else {
          // not in the catalog: listing it makes RapidRAW read it now, then only these photos are searched
          const files = (await bridge(recursive ? 'list_images_recursive' : 'list_images_in_dir', { path: dir })) ?? [];
          scope = { paths: files.map((f) => f.path) };
          if (scope.paths.length) await waitScan(20000);
        }
      }
    }
    if (scope.paths && !scope.paths.length) return [];
    if (scope.paths && !query.trim()) return scope.paths;
    return (await bridge('library_query', { query, scope })) ?? [];
  }
  async function select(args, { required = true } = {}) {
    const { paths, folder, query, album } = args;
    if (paths?.length) {
      if (folder || query || album) throw new Error('Pass paths, or folder/query/album, not both');
      return resolveAll(paths);
    }
    if (folder === undefined && query === undefined && album === undefined) {
      if (!required) return [];
      throw new Error('Pass paths, or select photos with folder, query and/or album');
    }
    if (folder && album) throw new Error('Pass folder or album, not both');
    const found = await find(args);
    if (!found.length) throw new Error(`No photos match${queryProblems(query).map((x) => `; ${x}`).join('')}`);
    return resolveAll(found);
  }
  const describe = (f) => ({ path: f.path, rating: f.rating || undefined, flag: f.flag ?? undefined, label: f.label ?? undefined,
    keywords: f.keywords?.length ? f.keywords.map(keywordText) : undefined, edited: f.is_edited || undefined, offline: f.is_offline || undefined });
  const images = async (paths) => { const by = new Map(((await bridge('get_album_images', { paths })) ?? []).map((f) => [f.path, f])); return by; };
  async function page(paths, { offset = 0, limit = 100, pathsOnly }) {
    const part = paths.slice(offset, offset + limit);
    const nextOffset = offset + part.length < paths.length ? offset + part.length : undefined;
    if (pathsOnly) return { total: paths.length, offset, nextOffset, paths: part };
    const by = part.length ? await images(part) : new Map();
    const exif = (part.length && (await bridge('read_sort_values', { paths: part }))) || []; // [capture time, ISO, ...]
    return { total: paths.length, offset, nextOffset, images: part.map((p, i) => (by.has(p) ? { ...describe(by.get(p)), taken: exif[i]?.[0] ?? undefined, iso: exif[i]?.[1] ?? undefined } : { path: p, missing: true })) };
  }
  async function sorted(paths, sort) {
    if (sort === 'name') return [...paths].sort((a, b) => a.localeCompare(b));
    if (sort === 'rating') { const by = await images(paths); return [...paths].sort((a, b) => (by.get(b)?.rating ?? 0) - (by.get(a)?.rating ?? 0) || a.localeCompare(b)); }
    const values = (await bridge('read_sort_values', { paths })) ?? [];
    const at = new Map(paths.map((p, i) => [p, values[i]?.[0] ?? '']));
    const dir = sort === 'oldest' ? 1 : -1;
    // photos without a capture time come last either way
    return [...paths].sort((a, b) => (!at.get(a) - !at.get(b)) || dir * (at.get(a) < at.get(b) ? -1 : at.get(a) > at.get(b) ? 1 : 0) || a.localeCompare(b));
  }

  // --- undo records -----------------------------------------------------------------------------------------------------

  const undoDir = path.join(dataDir, 'mcp-undo');
  async function remember(tool, kind, data) {
    const id = `u${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
    await fsp.mkdir(undoDir, { recursive: true });
    await fsp.writeFile(path.join(undoDir, `${id}.json`), JSON.stringify({ tool, kind, data }));
    const old = (await fsp.readdir(undoDir)).filter((n) => n.endsWith('.json')).sort().slice(0, -KEEP_UNDO);
    for (const n of old) await fsp.rm(path.join(undoDir, n), { force: true });
    return id;
  }
  const undoers = {
    flags: async (data) => {
      const by = new Map();
      for (const [p, flag] of data) by.set(flag, [...(by.get(flag) ?? []), p]);
      await resolveAll(data.map(([p]) => p));
      for (const [flag, paths] of by) await bridge('set_flag_for_paths', { paths, flag });
      notifyTab(data.map(([p]) => p));
      return { restored: data.length };
    },
    root: async ({ folder }) => {
      const settings = await bridge('load_settings', {});
      await bridge('save_settings', { settings: { ...settings, rootFolders: (settings.rootFolders ?? []).filter((f) => f !== folder) } });
      return { removedFromCatalog: folder, note: 'The files were not touched' };
    },
    albums: async (items) => { await bridge('album_restore', { items }); return { restored: items.map((i) => i.item?.name) }; },
    keywords: async (deleted) => { await bridge('keyword_restore', { deleted }); return { restored: true, note: 'RapidRAW puts the keywords back on the photos in the background' }; },
    keywordMove: async ({ from, to }) => {
      const nodes = await keywordNodes();
      const parent = from.slice(0, -1);
      let id = await keywordId(to, nodes);
      if (to.length !== from.length || keywordText(to.slice(0, -1)) !== keywordText(parent)) id = await bridge('keyword_move', { id, parent: parent.length ? await keywordId(parent, nodes) : null });
      if (to.at(-1) !== from.at(-1)) await bridge('keyword_rename', { id, name: from.at(-1) });
      return { keyword: keywordText(from) };
    },
    metadata: async (before) => {
      await resolveAll(before.map((b) => b.path));
      const now = (await bridge('load_meta_for_paths', { paths: before.map((b) => b.path) })) ?? {};
      await writeAll(before.map((b) => {
        const had = b.keywords.map(keywordText), has = (now[b.path]?.keywords ?? []).map(keywordText);
        return { path: b.path, meta: b.meta, location: b.location, add: b.keywords.filter((k) => !has.includes(keywordText(k))), remove: (now[b.path]?.keywords ?? []).filter((k) => !had.includes(keywordText(k))) };
      }));
      return { restored: before.length };
    },
    snapshot: async ({ path: p, name, adjustments }) => { await resolve(p); const s = await bridge('snapshot_create', { path: p, name, adjustments }); return { path: p, snapshot: s }; },
  };
  async function undo(tool, id) {
    if (!/^u[a-z0-9]{6,24}$/.test(need(id, 'undoId'))) throw new Error('undoId is not valid');
    const file = path.join(undoDir, `${id}.json`);
    let rec;
    try { rec = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { throw new Error(`Nothing to undo for ${id}: it was undone already, or is too old (the last ${KEEP_UNDO} are kept)`); }
    if (rec.tool !== tool) throw new Error(`${id} belongs to ${rec.tool}`);
    const out = await undoers[rec.kind](rec.data);
    await fsp.rm(file, { force: true });
    return text({ undone: id, ...out });
  }

  // --- albums -----------------------------------------------------------------------------------------------------------

  async function flatAlbums() {
    const out = [];
    const walk = (items, parents) => { for (const a of items ?? []) {
      const kind = a.type === 'group' ? 'group' : (a.kind ?? 'manual') === 'manual' ? 'album' : a.kind;
      out.push({ id: a.id, name: a.name, fullName: [...parents, a.name].join(' / '), parent: parents.join(' / '), kind, count: a.count ?? 0, rule: a.rule ?? undefined, images: a.images ?? [] });
      walk(a.children, [...parents, a.name]);
    } };
    walk(await bridge('get_albums', {}), []);
    return out;
  }
  async function findAlbum(ref, all = null, kinds = null) {
    const albums = (all ?? await flatAlbums()).filter((a) => !kinds || kinds.includes(a.kind));
    const key = String(need(ref, 'album (id or name)')).toLowerCase();
    const hits = albums.filter((a) => a.id === ref);
    const named = hits.length ? hits : albums.filter((a) => a.fullName.toLowerCase() === key || a.name.toLowerCase() === key);
    if (named.length === 1) return named[0];
    if (named.length) throw new Error(`Several albums are called "${ref}": pass the id (${named.map((a) => `${a.fullName}: ${a.id}`).join('; ')})`);
    throw new Error(`No ${kinds ? kinds.join('/') : 'album'} "${ref}". rapidraw_albums {action: "list"} shows them.`);
  }
  async function albumPaths(a) {
    if (a.kind === 'group') throw new Error(`${a.fullName} is a group: pass one of its albums`);
    return a.kind === 'smart' ? ((await bridge('library_query', { query: a.rule ?? '', scope: { library: true } })) ?? []) : a.images;
  }
  async function checkRule(rule) {
    const bad = queryProblems(need(rule?.trim(), 'rule (a query, see rapidraw_library)'));
    if (bad.length) throw new Error(`The rule would not work: ${bad.join('; ')}`);
    if (!(await roots()).length) throw new Error('A smart album searches the indexed folders and none is indexed yet: call rapidraw_library {action: "index"} first');
    return ((await bridge('library_query', { query: rule, scope: { library: true } })) ?? []).length;
  }

  // --- metadata ---------------------------------------------------------------------------------------------------------

  const TEXT = ['title', 'caption', 'creator', 'copyright'];
  const PLACE = { venue: 'sublocation', city: 'city', state: 'state', country: 'country', countryCode: 'countryCode' };
  function split(patch, where = '') {
    const meta = {}, location = {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'addKeywords' || k === 'removeKeywords') {
        if (!Array.isArray(v) || v.some((t) => typeof t !== 'string' || !keywordPath(t).length)) throw new Error(`${where}${k} must be a list of keywords`);
        continue;
      }
      if (!(k in IPTC)) throw new Error(`${where}unknown field ${k} (${Object.keys(PATCH).join(', ')})`);
      if (typeof v !== 'string') throw new Error(`${where}${k} must be text`);
      if (v.length > 8000) throw new Error(`${where}${k} is too long`);
      if (TEXT.includes(k)) meta[k] = v; else location[PLACE[k]] = v;
    }
    return { meta, location, add: (patch.addKeywords ?? []).map(keywordPath), remove: (patch.removeKeywords ?? []).map(keywordPath) };
  }
  // photos that get the same values go into one bridge call
  async function writeAll(rows) {
    const groups = (of) => { const m = new Map(); for (const r of rows) { const v = of(r); if (v === undefined) continue; const k = JSON.stringify(v); if (!m.has(k)) m.set(k, { v, paths: [] }); m.get(k).paths.push(r.path); } return [...m.values()]; };
    const filled = (o) => Object.keys(o ?? {}).length > 0;
    for (const { v, paths } of groups((r) => (filled(r.meta) || filled(r.location) ? { ...r.meta, ...(filled(r.location) ? { location: r.location } : {}) } : undefined))) {
      for (const part of chunks(paths, CHUNK)) await bridge('set_meta_for_paths', { paths: part, patch: v });
    }
    for (const { v, paths } of groups((r) => (r.remove?.length ? r.remove : undefined))) for (const part of chunks(paths, CHUNK)) await bridge('remove_keywords_for_paths', { paths: part, keywords: v });
    for (const { v, paths } of groups((r) => (r.add?.length ? r.add : undefined))) for (const part of chunks(paths, CHUNK)) await bridge('add_keywords_for_paths', { paths: part, keywords: v, fromAi: false });
    notifyTab(rows.map((r) => r.path));
  }
  const loadMeta = async (paths) => { const out = {}; for (const part of chunks(paths, CHUNK)) Object.assign(out, await bridge('load_meta_for_paths', { paths: part })); return out; };
  const showMeta = (p, m = {}) => ({ path: p, title: m.title || undefined, caption: m.caption || undefined, creator: m.creator || undefined, copyright: m.copyright || undefined,
    venue: m.location?.sublocation || undefined, city: m.location?.city || undefined, state: m.location?.state || undefined, country: m.location?.country || undefined, countryCode: m.location?.country_code || undefined,
    keywords: m.keywords?.length ? m.keywords.map(keywordText) : undefined, gps: m.gps ? [m.gps.lat, m.gps.lon] : undefined });

  // --- keywords ---------------------------------------------------------------------------------------------------------

  async function keywordNodes() {
    const out = [];
    const walk = (nodes) => { for (const n of nodes ?? []) { out.push(n); walk(n.children); } };
    walk(await bridge('keyword_tree', {}));
    return out;
  }
  async function keywordId(ref, nodes = null) {
    const want = (Array.isArray(ref) ? ref : keywordPath(need(ref, 'keyword'))).map((x) => x.toLowerCase());
    const all = nodes ?? await keywordNodes();
    const same = (n) => n.path.length === want.length && n.path.every((x, i) => x.toLowerCase() === want[i]);
    const exact = all.find(same);
    if (exact) return exact.id;
    const leaves = want.length === 1 ? all.filter((n) => n.name.toLowerCase() === want[0]) : [];
    if (leaves.length === 1) return leaves[0].id;
    throw new Error(leaves.length ? `Several keywords are called "${want[0]}": ${leaves.map((n) => keywordText(n.path)).join('; ')}. Pass the whole path` : `No keyword "${keywordText(want)}" (rapidraw_keywords {action: "list", contains})`);
  }
  async function runSuggest(ctx, paths) {
    // cancelling: RapidRAW stops a run when the same channel asks again without photos
    ctx.onCancel(() => bridge('keyword_suggestions', { paths: [], channel: 'mcp' }).catch(() => {}));
    const totals = new Map();
    let done = 0;
    for (const part of chunks(paths, SUGGEST_BATCH)) {
      ctx.checkCancelled();
      ctx.progress(done, paths.length, part[0]);
      const found = await bridge('keyword_suggestions', { paths: part, channel: 'mcp' });
      ctx.checkCancelled();
      const per = new Map(part.map((p) => [p, []]));
      for (const s of found ?? []) {
        const k = keywordText(s.path);
        const t = totals.get(k) ?? { keyword: k, photos: 0, inYourTree: s.fromTree || undefined };
        for (const p of s.paths) if (per.has(p)) { per.get(p).push(k); t.photos++; }
        totals.set(k, t);
      }
      for (const [p, keywords] of per) ctx.result({ path: p, ok: true, keywords });
      done += part.length;
      ctx.progress(done, paths.length, null);
    }
    return { photos: paths.length, keywords: [...totals.values()].sort((a, b) => b.photos - a.photos).slice(0, 40),
      next: 'Proposals only, nothing was written. rapidraw_job {full: true} lists them per photo; write the right ones with rapidraw_metadata {action: "write", paths, addKeywords} or perPhoto.' };
  }

  // --- snapshots --------------------------------------------------------------------------------------------------------

  const full = (adj) => merge(defaults, adj ?? {});
  const current = async (p) => (await bridge('load_metadata', { path: p }))?.adjustments ?? null;
  /** A state of a photo's edit → { name, adjustments } */
  async function stateOf(p, ref) {
    need(ref, 'state');
    if (ref === 'current') return { name: 'current', adjustments: await current(p) };
    if (ref === 'unedited') return { name: 'unedited', adjustments: null };
    const snapshots = (await bridge('snapshot_list', { path: p })) ?? [];
    const named = snapshots.find((s) => s.id === ref) ?? snapshots.findLast((s) => s.name.toLowerCase() === String(ref).toLowerCase());
    if (named) return { name: named.name, id: named.id, snapshot: true, adjustments: await bridge('snapshot_state', { path: p, id: named.id }) };
    const history = (await bridge('history_list', { path: p })) ?? [];
    if (ref === 'start') return history.length ? { name: 'start of the history', step: 'origin', adjustments: await bridge('history_state', { path: p, id: 'origin' }) } : { name: 'start', adjustments: await current(p) };
    const step = history.find((h) => h.id === ref);
    if (step) return { name: `step ${step.label ?? step.kind}`, step: step.id, adjustments: await bridge('history_state', { path: p, id: step.id }) };
    throw new Error(`${path.basename(p)} has no state "${ref}". Snapshots: ${snapshots.map((s) => `${s.name} (${s.id})`).join(', ') || 'none'}; or a history step id, "current", "start", "unedited"`);
  }
  const newSnapshot = async (p, name, adjustments) => ({ ...(await bridge('snapshot_create', { path: p, name, ...(adjustments === undefined ? {} : { adjustments }) })) });
  // the edit is already saved under some name: no second copy of it
  async function sameSnapshot(p, cur) {
    for (const s of ((await bridge('snapshot_list', { path: p })) ?? []).slice(-12).reverse()) {
      if (!Object.keys(compareStates(cur, full(await bridge('snapshot_state', { path: p, id: s.id })))).length) return s;
    }
    return null;
  }
  const snapshotName = (name) => { const n = String(need(name, 'name')).trim(); if (!n || n.length > 120) throw new Error('name must have 1 to 120 characters'); return n; };
  const when = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  async function virtualCopies(p) {
    const source = sourceOf(p), base = `${path.basename(source)}.`;
    const names = await fsp.readdir(path.dirname(source)).catch(() => []);
    return names.filter((n) => n.startsWith(base) && /^[0-9a-f]{6}\.rrdata$/.test(n.slice(base.length))).map((n) => `${source}?vc=${n.slice(base.length, base.length + 6)}`);
  }
  // a job writes the edits of its photos one by one: a restore in between would be overwritten, or overwrite it
  function notBusy(paths) {
    const running = jobs.running();
    const busy = new Set(running?.kind === 'keywords' || running?.kind === 'analyze' || running?.kind === 'review' ? [] : running?.spec?.paths ?? []);
    if (paths.some((p) => busy.has(p))) throw new Error(`"${running.title}" is working on these photos right now (${running.id}): wait for it with rapidraw_job, or cancel it`);
  }

  const handlers = {
    async rapidraw_library(args) {
      const { action = 'status', offset = 0, limit = 100, folder, recursive = true, query = '', seconds = 10 } = args;
      if (action === 'undo') return undo('rapidraw_library', args.undoId);
      if (action === 'status' || action === 'index') {
        let started;
        if (action === 'index') {
          const dir = folder || library();
          if (!dir) throw new Error('Pass folder (no photo library is set)');
          await resolve(dir);
          if (!(await fsp.stat(dir)).isDirectory()) throw new Error(`Not a folder: ${dir}`);
          const root = rootOf(dir, await roots());
          if (root) { await bridge('library_rescan', { path: dir }); started = { rescanning: dir }; }
          else {
            const settings = await bridge('load_settings', {});
            await bridge('save_settings', { settings: { ...settings, rootFolders: [...(settings.rootFolders ?? []), dir] } });
            started = { added: dir, undoId: await remember('rapidraw_library', 'root', { folder: dir }) };
            for (let i = 0; i < 20 && !rootOf(dir, await roots()); i++) await sleep(settle / 3);
          }
        }
        const complete = await waitScan(Math.min(50, Math.max(0, seconds)) * 1000, true);
        const all = await roots({ probe: true });
        const lib = library();
        return text({ ...started, folders: all.map((r) => ({ path: r.path, photos: r.photoCount, connected: r.state !== 'offline', scanning: r.scanning || undefined, note: r.back ? 'connected again; RapidRAW opens it within a minute' : undefined })),
          counts: all.length ? await bridge('library_counts', {}) : undefined, values: all.length ? await bridge('library_facet_kinds', {}) : undefined, photoLibrary: lib ?? undefined,
          scan: complete ? undefined : scanNote() ?? { note: 'RapidRAW is still scanning: call status again' },
          next: lib && !rootOf(lib, all) ? 'The photo library is not indexed yet: {action: "index"} adds it (needed for smart albums, values, counts and searches over everything). search with folder works without it.' : undefined });
      }
      if (action === 'values') {
        if (!(await roots()).length) throw new Error('No folder is indexed yet: call {action: "index"} first');
        if (!args.kind) return text({ kinds: await bridge('library_facet_kinds', {}), next: 'Pass kind' });
        const slim = (f) => ({ label: f.label, count: f.count, query: f.query, children: f.children?.length ? f.children.map(slim) : undefined });
        return text({ kind: args.kind, values: ((await bridge('library_facets', { kind: args.kind })) ?? []).map(slim), scan: scanNote() });
      }
      if (action === 'complete') return text({ field: need(args.field, 'field'), values: await bridge('library_complete', { field: args.field, prefix: args.text ?? '' }) });
      if (action === 'search') {
        if (folder && args.album) throw new Error('Pass folder or album, not both');
        const found = await sorted(await find({ query, folder, recursive, album: args.album }), args.sort ?? 'newest');
        const problems = queryProblems(query);
        const dirs = {};
        for (const p of found) { const d = path.dirname(p); dirs[d] = (dirs[d] ?? 0) + 1; }
        const names = Object.entries(dirs).sort((a, b) => b[1] - a[1]);
        return text({ ...(await page(found, args)), folders: names.length > 1 ? Object.fromEntries(names.slice(0, 12)) : undefined, moreFolders: names.length > 12 ? names.length - 12 : undefined,
          warnings: problems.length ? problems : undefined, scan: scanNote() });
      }
      if (action === 'duplicates') return duplicates({ ...args, offset, limit: Math.min(limit, 200), folder, recursive, query });
      throw new Error(`Unknown action ${action}`);
    },

    async rapidraw_albums(args) {
      const { action = 'list', name, kind = 'album', rule } = args;
      if (action === 'undo') return undo('rapidraw_albums', args.undoId);
      const all = await flatAlbums();
      const show = ({ images: _i, parent: _p, ...a }) => a;
      if (action === 'list') return text({ albums: all.map(show) });
      if (action === 'photos') { const a = await findAlbum(args.album, all); return text({ album: show(a), ...(await page(await albumPaths(a), args)) }); }
      const set = async () => { const { album: _a, ...sel } = args; return select(sel, { required: false }); };
      if (action === 'create') {
        const title = String(need(name, 'name')).trim();
        const parent = args.parent ? await findAlbum(args.parent, all, ['group']) : null;
        const same = all.find((a) => a.name.toLowerCase() === title.toLowerCase() && a.parent === (parent?.fullName ?? ''));
        if (same) throw new Error(`"${same.fullName}" already exists (${same.kind}, ${same.id}): add photos to it or choose another name`);
        const matches = kind === 'smart' ? await checkRule(rule) : undefined;
        if (kind !== 'smart' && rule) throw new Error('rule is only for kind "smart"');
        const paths = await set();
        if (paths.length && kind !== 'album') throw new Error(`A ${kind === 'smart' ? 'smart album' : 'group'} cannot hold photos directly`);
        const id = await bridge('album_create', { parent: parent?.id ?? null, name: title, kind, rule: kind === 'smart' ? rule : null, icon: null });
        if (paths.length) await bridge('add_to_album', { albumId: id, paths });
        return text({ id, name: title, kind, photos: kind === 'smart' ? matches : paths.length });
      }
      const a = await findAlbum(args.album, all);
      if (action === 'update') {
        const patch = {};
        if (name !== undefined) patch.name = name;
        if (rule !== undefined) { if (a.kind !== 'smart') throw new Error('Only smart albums have a rule'); await checkRule(rule); patch.rule = rule; }
        if (args.parent !== undefined) patch.parent = args.parent ? (await findAlbum(args.parent, all, ['group'])).id : null;
        if (!Object.keys(patch).length) throw new Error('Pass name, rule or parent');
        await bridge('album_update', { id: a.id, patch });
        return text({ album: show((await flatAlbums()).find((x) => x.id === a.id)), before: show(a) });
      }
      if (action === 'add' || action === 'remove') {
        if (a.kind === 'smart') throw new Error(`${a.fullName} is a smart album: it fills itself from its rule (${a.rule}). Change the rule with update`);
        if (a.kind === 'group') throw new Error(`${a.fullName} is a group: pass one of its albums`);
        // photos can be taken out of an album while their drive is not connected
        const given = action === 'remove' && args.paths?.length ? [...new Set(args.paths)] : await set();
        if (!given.length) throw new Error('Pass paths, folder or query');
        const had = new Set(a.images);
        const paths = given.filter((p) => had.has(p) === (action === 'remove'));
        if (paths.length) await bridge(action === 'add' ? 'add_to_album' : 'album_remove', { albumId: a.id, paths });
        return text({ album: a.fullName, [action === 'add' ? 'added' : 'removed']: paths.length, [action === 'add' ? 'alreadyIn' : 'notIn']: given.length - paths.length || undefined, count: had.size + (action === 'add' ? 1 : -1) * paths.length });
      }
      if (action === 'delete') {
        if (!args.allowRisky) throw new Error(`This deletes the ${a.kind} "${a.fullName}" (${a.count} photos stay on disk)${a.kind === 'group' ? ' with all albums in it' : ''}. Confirm with the user, then pass allowRisky=true.`);
        const removed = await bridge('album_delete', { ids: [a.id] });
        return text({ deleted: a.fullName, photosDeleted: 0, undoId: await remember('rapidraw_albums', 'albums', removed) });
      }
      throw new Error(`Unknown action ${action}`);
    },

    async rapidraw_metadata(args) {
      const { action = 'read', offset = 0, limit = 50, perPhoto = {} } = args;
      if (action === 'undo') return undo('rapidraw_metadata', args.undoId);
      const { paths: _p, folder: _f, recursive: _r, query: _q, album: _a, action: _x, perPhoto: _pp, includePairs, offset: _o, limit: _l, undoId: _u, ...patch } = args;
      if (action === 'read') {
        const paths = await select(args);
        const meta = await loadMeta(paths);
        const missing = {};
        for (const f of [...TEXT, 'keywords', 'location']) { const n = paths.filter((p) => { const v = meta[p]?.[f]; return Array.isArray(v) ? !v.length : !v; }).length; if (n) missing[f] = n; }
        const part = paths.slice(offset, offset + limit);
        return text({ total: paths.length, offset, nextOffset: offset + part.length < paths.length ? offset + part.length : undefined, missing, photos: part.map((p) => showMeta(p, meta[p])) });
      }
      if (action !== 'write') throw new Error(`Unknown action ${action}`);
      const common = split(patch);
      const single = new Map(Object.entries(perPhoto).map(([p, v]) => { if (!plain(v)) throw new Error('perPhoto must be {"<path>": {caption: ...}}'); return [p, split(v, `${path.basename(p)}: `)]; }));
      const isEmpty = (s) => !Object.keys(s.meta).length && !Object.keys(s.location).length && !s.add.length && !s.remove.length;
      if (isEmpty(common) && !single.size) throw new Error(`Nothing to write: pass ${Object.keys(PATCH).join(', ')} or perPhoto`);
      await resolveAll([...single.keys()]);
      const chosen = await select(args, { required: !single.size });
      const rowsOf = new Map();
      if (!isEmpty(common)) for (const p of chosen) rowsOf.set(p, { path: p, ...common });
      for (const [p, s] of single) {
        const c = rowsOf.get(p) ?? { meta: {}, location: {}, add: [], remove: [] };
        rowsOf.set(p, { path: p, meta: { ...c.meta, ...s.meta }, location: { ...c.location, ...s.location }, add: [...c.add, ...s.add], remove: [...c.remove, ...s.remove] });
      }
      if (includePairs) for (const row of [...rowsOf.values()]) for (const q of await withPairs([sourceOf(row.path)])) if (!rowsOf.has(q)) rowsOf.set(q, { ...row, path: q });
      const rows = [...rowsOf.values()];
      const before = await loadMeta(rows.map((r) => r.path));
      const undoId = await remember('rapidraw_metadata', 'metadata', rows.map((r) => {
        const m = before[r.path] ?? {};
        const l = m.location;
        return { path: r.path, meta: Object.fromEntries(Object.keys(r.meta).map((k) => [k, m[k] ?? ''])), keywords: m.keywords ?? [],
          location: Object.keys(r.location).length ? Object.fromEntries(Object.values(PLACE).map((k) => [k, l?.[k === 'countryCode' ? 'country_code' : k] ?? ''])) : {} };
      }));
      try { await writeAll(rows); } catch (e) { throw new Error(`${e.message}. Some photos may be written already: {action: "undo", undoId: "${undoId}"} restores them.`); }
      const overwritten = rows.filter((r) => Object.entries(r.meta).some(([k, v]) => before[r.path]?.[k] && before[r.path][k] !== v)).length;
      const sample = (await loadMeta([rows[0].path]))[rows[0].path];
      return text({ written: rows.length, replacedOlderText: overwritten || undefined, undoId, example: showMeta(rows[0].path, sample) });
    },

    async rapidraw_keywords(args) {
      const { action = 'list', offset = 0, limit = 200, contains } = args;
      if (action === 'undo') return undo('rapidraw_keywords', args.undoId);
      if (action === 'suggest') {
        const paths = await select(args);
        const job = submit({ kind: 'keywords', title: `keyword suggestions for ${paths.length} photo(s)`, total: paths.length, runner: (ctx) => runSuggest(ctx, paths) });
        return accepted(job);
      }
      const nodes = await keywordNodes();
      if (action === 'list') {
        const q = contains?.toLowerCase();
        const hits = nodes.filter((n) => !q || keywordText(n.path).toLowerCase().includes(q) || n.synonyms?.some((s) => s.toLowerCase().includes(q)));
        const part = hits.slice(offset, offset + limit);
        return text({ total: hits.length, offset, nextOffset: offset + part.length < hits.length ? offset + part.length : undefined,
          keywords: part.map((n) => `${keywordText(n.path)} (${n.count})${n.synonyms?.length ? ` = ${n.synonyms.join(', ')}` : ''}`), rewriting: keywordRewrites ? 'RapidRAW is still rewriting photos after a change' : undefined });
      }
      if (action === 'create') {
        const parts = keywordPath(need(args.keyword, 'keyword'));
        let parent = null, created = false;
        for (const name of parts) { const r = await bridge('keyword_create', { parent, name }); parent = r.id; created = r.created; }
        if (args.synonyms) await bridge('keyword_set_synonyms', { id: parent, list: args.synonyms });
        return text({ keyword: keywordText(parts), created, note: created ? undefined : 'It existed already' });
      }
      const id = await keywordId(args.keyword, nodes);
      const node = nodes.find((n) => n.id === id);
      const under = node.count; // RapidRAW counts the photos of the children too
      const background = under ? 'RapidRAW rewrites the photos in the background; photos on drives that are not connected keep the old keyword' : undefined;
      if (action === 'rename' || action === 'move') {
        if (action === 'move' && args.parent === undefined) throw new Error('Pass parent ("" = top level)');
        const parent = action === 'move' && args.parent ? await keywordId(args.parent, nodes) : null;
        const to = action === 'rename' ? [...node.path.slice(0, -1), String(need(args.name, 'name')).trim()] : [...(parent ? nodes.find((n) => n.id === parent).path : []), node.name];
        if (action === 'rename') await bridge('keyword_rename', { id, name: to.at(-1) }); else await bridge('keyword_move', { id, parent });
        return text({ from: keywordText(node.path), to: keywordText(to), photos: under, note: background, undoId: await remember('rapidraw_keywords', 'keywordMove', { from: node.path, to }) });
      }
      if (action === 'merge' || action === 'delete') {
        if (action === 'delete' && !args.allowRisky) throw new Error(`This removes "${keywordText(node.path)}"${node.children?.length ? ' and everything under it' : ''} from ${under} photo(s). Confirm with the user, then pass allowRisky=true.`);
        const into = action === 'merge' ? await keywordId(need(args.into, 'into'), nodes) : null;
        if (into === id) throw new Error('keyword and into are the same keyword');
        const deleted = await bridge(action === 'merge' ? 'keyword_merge' : 'keyword_delete', { id, ...(into ? { into } : {}) });
        return text({ [action === 'merge' ? 'merged' : 'deleted']: keywordText(node.path), into: into ? keywordText(nodes.find((n) => n.id === into).path) : undefined, photos: under, note: background, undoId: await remember('rapidraw_keywords', 'keywords', deleted) });
      }
      throw new Error(`Unknown action ${action}`);
    },

    async rapidraw_snapshots(args) {
      const { action = 'list', state } = args;
      if (action === 'undo') return undo('rapidraw_snapshots', args.undoId);
      const p = args.path;
      if (p && args.paths) throw new Error('Pass path or paths, not both');
      const one = async () => resolve(need(p ?? (args.paths?.length === 1 ? args.paths[0] : undefined), 'path (one photo)'));
      if (action === 'list') {
        const photo = await one();
        const history = (await bridge('history_list', { path: photo })) ?? [];
        return text({ path: photo, snapshots: ((await bridge('snapshot_list', { path: photo })) ?? []).map((s) => ({ id: s.id, name: s.name, at: when(s.at) })),
          history: history.slice(-25).map((h) => ({ id: h.id, at: when(h.at), what: h.label ? `${h.kind}: ${h.label}` : h.kind, changed: h.keys.map((k) => k.replace(/^a\./, '').replace(/^m\..*/, 'a mask')).filter((k, i, all) => all.indexOf(k) === i).slice(0, 12).join(', ') })),
          olderSteps: Math.max(0, history.length - 25) || undefined, virtualCopies: await virtualCopies(photo) });
      }
      if (action === 'create') {
        const { path: _p, ...sel } = args;
        const paths = p ? [await one()] : await select(sel);
        if (args.adjustments && args.variants) throw new Error('Pass adjustments or variants, not both');
        const todo = args.variants?.length ? args.variants.map((v) => ({ name: snapshotName(v.name), adjustments: v.adjustments })) : [{ name: snapshotName(args.name), adjustments: args.adjustments }];
        for (const v of todo) if (v.adjustments) checkPatch(v.adjustments);
        const run = async (ctx) => {
          const made = [];
          for (const [i, photo] of paths.entries()) {
            ctx?.checkCancelled();
            ctx?.progress(i, paths.length, photo);
            const cur = todo.some((v) => v.adjustments) ? await current(photo) : null;
            for (const v of todo) { const s = await newSnapshot(photo, v.name, v.adjustments ? merge(full(cur), v.adjustments) : undefined); if (made.length < SAMPLE) made.push({ ...(paths.length > 1 ? { path: photo } : {}), id: s.id, name: s.name }); }
          }
          ctx?.progress(paths.length, paths.length, null);
          notifyTab(paths);
          return { photos: paths.length, names: todo.map((v) => v.name), snapshots: made, more: paths.length * todo.length > made.length ? 'the same names on the other photos' : undefined, currentEdit: 'unchanged',
            next: args.variants || args.adjustments ? 'Look at them with {action: "compare", a: "current", b: "<name>", preview: true}, then restore the best' : undefined };
        };
        if (paths.length * todo.length <= CREATE_NOW) return text(await run());
        return accepted(submit({ kind: 'snapshot', title: `snapshot "${todo[0].name}" of ${paths.length} photo(s)`, total: paths.length, runner: run }));
      }
      if (action === 'compare') {
        const photo = await one();
        const [a, b] = [await stateOf(photo, need(args.a, 'a')), await stateOf(photo, args.b ?? 'current')];
        const diff = compareStates(full(a.adjustments), full(b.adjustments));
        const out = { path: photo, a: a.name, b: b.name, equal: !Object.keys(diff).length || undefined, changes: diff, note: 'changes: [value in a, value in b]' };
        const content = [];
        if (args.preview) for (const s of [a, b]) {
          const jpeg = await preview(photo, full(s.adjustments), args.maxEdge ?? 900);
          content.push({ type: 'text', text: s === a ? `a: ${a.name}` : `b: ${b.name}` }, { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' });
        }
        return { content: [...content, ...text(out).content] };
      }
      if (action === 'restore') {
        need(state, 'state');
        const { path: _p, ...sel } = args;
        const paths = p ? [await one()] : await select(sel);
        notBusy(paths);
        const plan = [], skipped = [];
        for (const photo of paths) {
          try { plan.push([photo, await stateOf(photo, state)]); } catch (e) { if (paths.length === 1) throw e; skipped.push(photo); }
        }
        if (!plan.length) throw new Error(`None of these photos has a state "${state}"`);
        // going back to such a snapshot would otherwise give "Before Before ..."
        const label = (/^Before\b/.test(plan[0][1].name) ? 'Before going back' : `Before ${plan[0][1].name}`).slice(0, 120);
        const run = async (ctx) => {
          const saved = [];
          let same = 0;
          for (const [i, [photo, s]] of plan.entries()) {
            ctx?.checkCancelled();
            ctx?.progress(i, plan.length, photo);
            const cur = full(await current(photo));
            if (!Object.keys(compareStates(cur, full(s.adjustments))).length) { same++; continue; }
            const before = (plan.length === 1 && await sameSnapshot(photo, cur)) || await newSnapshot(photo, label);
            await bridge('save_metadata_and_update_thumbnail', { path: photo, adjustments: s.adjustments ?? {}, historyKind: s.name === 'unedited' ? 'reset' : 'snapshot', historyLabel: s.name });
            saved.push({ path: photo, id: before.id, name: before.name });
          }
          ctx?.progress(plan.length, plan.length, null);
          notifyTab(plan.map(([photo]) => photo));
          return { restored: saved.length, state: plan[0][1].name, alreadyThatState: same || undefined, withoutThatState: skipped.length ? skipped.slice(0, 20) : undefined,
            undo: saved.length ? { snapshots: saved.slice(0, SAMPLE), how: `restore with state "${saved[0].name}"` } : undefined };
        };
        if (plan.length <= RESTORE_NOW) return text(await run());
        return accepted(submit({ kind: 'restore', title: `restore "${plan[0][1].name}" on ${plan.length} photo(s)`, total: plan.length, runner: run }), { undo: `restore with state "${label}"` });
      }
      if (action === 'copy') {
        const photo = await one();
        const album = args.album ? await findAlbum(args.album, null, ['album', 'quick']) : null;
        const s = state && state !== 'current' ? await stateOf(photo, state) : null;
        let made;
        if (s?.snapshot) made = await bridge('snapshot_to_virtual_copy', { path: photo, id: s.id, targetAlbumId: album?.id ?? null });
        else {
          made = await bridge('create_virtual_copy', { sourceVirtualPath: photo, targetAlbumId: album?.id ?? null });
          if (s) await bridge('save_metadata_and_update_thumbnail', { path: made, adjustments: s.adjustments ?? {}, historyKind: 'snapshot', historyLabel: s.name });
        }
        notifyTab([photo]);
        return text({ virtualCopy: made, of: photo, from: s?.name ?? 'current', album: album?.fullName, note: 'An independent edit of the same file: use this path in rapidraw_apply_adjustments, rapidraw_preview, rapidraw_export...' });
      }
      if (action === 'rename' || action === 'delete') {
        const photo = await one();
        if (action === 'delete' && !state) {
          if (!VC.test(photo)) throw new Error('Pass state (a snapshot), or the path of a virtual copy. Photos are never deleted here');
          if (!args.allowRisky) throw new Error(`This deletes the virtual copy ${photo} with its edit (the photo stays). Confirm with the user, then pass allowRisky=true.`);
          const left = await bridge('delete_files_from_disk', { paths: [photo], permanently: false });
          if (left?.length) throw new Error('The copy could not be moved to the trash of the server; it is still there');
          return text({ deleted: photo, note: 'Only the copy, its sidecar is in the trash of the server' });
        }
        const s = await stateOf(photo, state);
        if (!s.snapshot) throw new Error(`"${state}" is not a snapshot`);
        if (action === 'rename') { const name = snapshotName(args.name); await bridge('snapshot_rename', { path: photo, id: s.id, name }); return text({ id: s.id, from: s.name, name }); }
        if (!args.allowRisky) throw new Error(`This deletes the snapshot "${s.name}" of ${path.basename(photo)}. Confirm with the user, then pass allowRisky=true.`);
        const undoId = await remember('rapidraw_snapshots', 'snapshot', { path: photo, name: s.name, adjustments: s.adjustments });
        await bridge('snapshot_delete', { path: photo, id: s.id });
        return text({ deleted: s.name, undoId });
      }
      throw new Error(`Unknown action ${action}`);
    },
  };

  async function duplicates({ query, folder, recursive, offset, limit, reject, includeReview }) {
    const all = await roots();
    const dir = folder || (all.length ? null : library());
    if (!dir && !all.length) throw new Error('Pass folder, or {action: "index"} first');
    let scope = { library: true, ...(query.trim() ? { query } : {}) };
    if (dir) {
      const root = rootOf(dir, all);
      await searchable(dir, root);
      if (!root) { await bridge(recursive ? 'list_images_recursive' : 'list_images_in_dir', { path: dir }); await waitScan(40000); }
      scope = { folder: dir, recursive, ...(query.trim() ? { query } : {}) };
    } else if (!query.trim()) scope = null;
    const groups = ((await bridge('duplicates_find', { scope })) ?? []);
    const part = groups.slice(offset, offset + limit);
    const paths = [...new Set(part.flatMap((g) => g.paths))];
    const by = paths.length ? await images(paths) : new Map();
    const meta = paths.length ? await loadMeta(paths) : {};
    const albums = paths.length ? (await flatAlbums()).filter((a) => a.kind === 'album' || a.kind === 'quick') : [];
    const members = new Map(albums.map((a) => [a, new Set(a.images)]));
    const info = async (p) => {
      const f = by.get(p) ?? {};
      const st = await fsp.stat(p).catch(() => null);
      return { path: p, rating: f.rating || 0, flag: f.flag ?? undefined, edited: !!f.is_edited, size: st?.size, modified: st?.mtimeMs, offline: !!f.is_offline || !st,
        keywords: [...(f.keywords ?? []), ...TEXT.filter((k) => meta[p]?.[k])], albums: albums.filter((a) => members.get(a).has(p)).map((a) => a.name), virtualCopies: (await virtualCopies(p)).length };
    };
    const out = [];
    for (const g of part) {
      const files = await Promise.all(g.paths.map(info));
      const r = proposeKeep(files, g.reason);
      const mark = (p) => { const f = files.find((x) => x.path === p); return [f.edited && 'edited', f.flag, f.rating && `${f.rating}*`, f.offline && 'not connected'].filter(Boolean).join(', '); };
      out.push({ match: g.reason === 'fingerprint' ? 'identical picture data' : 'same shot, different file', keep: r.keep, why: r.why, others: r.drop.map((p) => (mark(p) ? `${p} [${mark(p)}]` : p)), review: r.review,
        done: files.filter((f) => r.drop.includes(f.path)).every((f) => f.flag === 'reject') || undefined, files, drop: r.drop });
    }
    let rejected;
    if (reject) {
      // a photo in two groups (identical file and same shot) is only flagged if no group keeps it
      const kept = new Set(out.map((g) => g.keep));
      const todo = [...new Map(out.filter((g) => !g.review || includeReview).flatMap((g) => g.files.filter((f) => g.drop.includes(f.path) && !kept.has(f.path) && f.flag !== 'reject' && !f.offline)).map((f) => [f.path, f])).values()];
      if (todo.length) {
        const list = await resolveAll(todo.map((f) => f.path));
        const undoId = await remember('rapidraw_library', 'flags', todo.map((f) => [f.path, f.flag ?? null]));
        await bridge('set_flag_for_paths', { paths: list, flag: 'reject' });
        notifyTab(list);
        rejected = { flagged: list.length, undoId };
      } else rejected = { flagged: 0 };
      rejected.leftForReview = includeReview ? undefined : out.filter((g) => g.review).length || undefined;
      rejected.note = 'Only the reject flag was set, no file was deleted or moved';
    }
    return text({ total: groups.length, offset, nextOffset: offset + part.length < groups.length ? offset + part.length : undefined, rejected,
      groups: out.map(({ files: _f, drop: _d, ...g }) => g), scan: scanNote(),
      note: groups.length ? 'A RAW and its JPG are not duplicates, and neither are frames of a burst (rapidraw_rank groups those).' : 'No duplicates found.' });
  }

  return { handlers, onEvent, resolve };
}
