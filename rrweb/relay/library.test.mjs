// node --test rrweb/relay/   (the photo library tools; RapidRAW's bridge is faked)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcp, deepMerge, loadMcpData, TOOLS } from './mcp.mjs';
import { compareStates, keywordPath, LIBRARY_TOOLS, proposeKeep, queryProblems, sourceOf } from './library.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rr-library-')));
const [lib, usb] = [path.join(tmp, 'photos'), path.join(tmp, 'usb')];
for (const d of [lib, usb, path.join(lib, 'backup')]) fs.mkdirSync(d, { recursive: true });
const file = (...p) => { const f = path.join(...p); fs.writeFileSync(f, 'x'); return f; };
const [a, b, dup] = [file(lib, 'A.RAF'), file(lib, 'B.RAF'), file(lib, 'backup', 'A.RAF')];
const jpg = file(lib, 'A.JPG');
const u = file(usb, 'U.RAF');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A small RapidRAW: metadata, edits, snapshots, albums and settings in memory
function setup({ rootFolders = [lib] } = {}) {
  const st = { calls: [], settings: { rootFolders }, meta: {}, edits: {}, snaps: {}, flags: {}, albums: [], offline: new Set(), queries: [], dups: [] };
  const metaOf = (p) => (st.meta[p] ??= { title: '', caption: '', creator: '', copyright: '', keywords: [] });
  const all = [a, b, dup, jpg, u];
  const bridge = async (cmd, x) => {
    st.calls.push([cmd, x]);
    switch (cmd) {
      case 'library_roots': return st.settings.rootFolders.map((p) => ({ path: p, state: st.offline.has(p) ? 'offline' : 'online', photoCount: 2, scanning: false }));
      case 'load_settings': return structuredClone(st.settings);
      case 'save_settings': st.settings = x.settings; return null;
      case 'library_query': st.queries.push(x); return (x.scope.paths ?? all).filter((p) => (x.query.includes('ext:jpg') ? p.endsWith('JPG') : true));
      case 'list_images_recursive': return all.filter((p) => p.startsWith(x.path)).map((p) => ({ path: p }));
      case 'get_album_images': return x.paths.map((p) => ({ path: p, rating: 0, flag: st.flags[p] ?? null, keywords: metaOf(p).keywords, is_edited: !!st.edits[p] }));
      case 'read_sort_values': return x.paths.map((p) => [p === b ? '2026-11-08 21:00:00' : p === a ? '2026-11-08 20:00:00' : null, 3200]);
      case 'duplicates_find': return st.dups;
      case 'set_flag_for_paths': for (const p of x.paths) st.flags[p] = x.flag; return null;
      case 'load_meta_for_paths': return structuredClone(Object.fromEntries(x.paths.map((p) => [p, metaOf(p)])));
      case 'set_meta_for_paths': for (const p of x.paths) {
        const { location, ...text } = x.patch;
        Object.assign(metaOf(p), text);
        if (location) { const { countryCode, ...l } = location; metaOf(p).location = { ...metaOf(p).location, ...l, ...(countryCode === undefined ? {} : { country_code: countryCode }) }; }
      } return null;
      case 'add_keywords_for_paths': for (const p of x.paths) metaOf(p).keywords.push(...x.keywords.filter((k) => !metaOf(p).keywords.some((h) => h.join() === k.join()))); return null;
      case 'remove_keywords_for_paths': for (const p of x.paths) metaOf(p).keywords = metaOf(p).keywords.filter((k) => !x.keywords.some((r) => r.join() === k.join())); return null;
      case 'load_metadata': return { adjustments: structuredClone(st.edits[x.path] ?? null) };
      case 'save_metadata_and_update_thumbnail': st.edits[x.path] = x.adjustments; return null;
      case 'snapshot_list': return (st.snaps[x.path] ?? []).map(({ id, name, at }) => ({ id, name, at }));
      case 'snapshot_create': { const s = { id: `s_${st.calls.length}`, name: x.name, at: 1, adjustments: structuredClone(x.adjustments ?? st.edits[x.path] ?? null) }; (st.snaps[x.path] ??= []).push(s); return { id: s.id, name: s.name, at: 1 }; }
      case 'snapshot_state': return structuredClone(st.snaps[x.path].find((s) => s.id === x.id).adjustments);
      case 'snapshot_delete': st.snaps[x.path] = st.snaps[x.path].filter((s) => s.id !== x.id); return null;
      case 'history_list': return [];
      case 'get_albums': return structuredClone(st.albums);
      case 'album_create': st.albums.push({ type: x.kind === 'group' ? 'group' : 'album', id: `al${st.albums.length}`, name: x.name, kind: x.kind === 'smart' ? 'smart' : undefined, rule: x.rule ?? undefined, images: [], children: x.kind === 'group' ? [] : undefined }); return st.albums.at(-1).id;
      case 'add_to_album': st.albums.find((al) => al.id === x.albumId).images.push(...x.paths); return null;
      case 'album_delete': { const gone = st.albums.filter((al) => x.ids.includes(al.id)); st.albums = st.albums.filter((al) => !x.ids.includes(al.id)); return gone.map((item) => ({ parent: null, item })); }
      case 'album_restore': st.albums.push(...x.items.map((i) => i.item)); return null;
      case 'keyword_tree': return [{ id: 'bands', name: 'Bands', path: ['Bands'], count: 2, children: [{ id: 'bands/kreator', name: 'Kreator', path: ['Bands', 'Kreator'], count: 2, children: [] }] }];
      case 'keyword_suggestions': return x.paths.length ? [{ path: ['Bands'], count: 1, total: 1, fromTree: true, paths: [x.paths[0]] }] : null;
      case 'generate_preview_for_path': return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      default: return null;
    }
  };
  const within = async (p) => { const r = fs.realpathSync(p); if (!r.startsWith(lib) && !r.startsWith(usb)) throw new Error(`Outside the photo folders: ${p}`); return r; };
  const mcp = createMcp({ bridge, within, library: () => lib, config: {}, dataDir: fs.mkdtempSync(path.join(tmp, 'data-')), data: loadMcpData(), log: { log() {}, warn() {} } });
  st.call = async (name, args) => {
    const r = await mcp.dispatch({ method: 'tools/call', params: { name: `rapidraw_${name}`, arguments: args } });
    const last = r.content.at(-1).text;
    if (r.isError) return { error: last };
    try { return Object.assign(JSON.parse(last), { content: r.content }); } catch { return { text: last }; }
  };
  st.mcp = mcp;
  return st;
}
const count = (st, cmd) => st.calls.filter(([c]) => c === cmd).length;

test('the tools are listed and every action has a handler', async () => {
  const st = setup();
  for (const t of LIBRARY_TOOLS) {
    assert.ok(TOOLS.includes(t));
    for (const action of t.inputSchema.properties.action.enum) assert.doesNotMatch(String((await st.call(t.name.slice(9), { action })).error), /Unknown action/, `${t.name} ${action}`);
  }
});

test('query problems name what RapidRAW would misread', () => {
  assert.deepEqual(queryProblems('iso>=3200 (rating>=4 OR flag:pick) -kw:"a:b" name:"venue:x" "caption or title"'), []);
  assert.match(queryProblems('venue:zagreb')[0], /"venue" is not a search field/);
  assert.match(queryProblems('flag:good')[0], /matches nothing/);
  assert.match(queryProblems('iso>100 or iso<50')[0], /capitals/);
});

test('search: whole catalog, a folder outside it, sorting', async () => {
  const st = setup();
  const r = await st.call('library', { action: 'search', query: 'iso>100', limit: 2 });
  assert.deepEqual([r.total, r.nextOffset, r.images.map((i) => i.path)], [5, 2, [b, a]]);
  assert.deepEqual(st.queries[0].scope, { library: true });
  await st.call('library', { action: 'search', query: 'ext:jpg', folder: usb });
  assert.deepEqual(st.queries[1].scope, { paths: [u] }, 'a folder that is not indexed is listed first');
  assert.match((await st.call('library', { action: 'search', folder: '/etc' })).error, /Outside/);
});

test('index adds a folder to the catalog, undo takes it out again', async () => {
  const st = setup({ rootFolders: [] });
  assert.match((await st.call('library', { seconds: 0 })).next, /not indexed yet/);
  const r = await st.call('library', { action: 'index' });
  assert.deepEqual(st.settings.rootFolders, [lib]);
  assert.equal((await st.call('library', { action: 'index', folder: path.join(lib, 'backup') })).rescanning, path.join(lib, 'backup'));
  await st.call('library', { action: 'undo', undoId: r.undoId });
  assert.deepEqual(st.settings.rootFolders, []);
  assert.match((await st.call('library', { action: 'undo', undoId: r.undoId })).error, /undone already/);
  assert.match((await st.call('library', { action: 'undo', undoId: '../x' })).error, /not valid/);
});

test('duplicates: work decides, then the original place; unclear groups wait for the user', () => {
  const f = (p, o = {}) => ({ path: p, size: 1, modified: 1, ...o });
  assert.equal(proposeKeep([f('/p/backup/A.RAF'), f('/p/show/A.RAF')], 'fingerprint').keep, '/p/show/A.RAF');
  assert.equal(proposeKeep([f('/p/A (1).RAF'), f('/p/A.RAF')], 'fingerprint').keep, '/p/A.RAF');
  const edited = proposeKeep([f('/p/A.RAF'), f('/p/backup/A.RAF', { edited: true })], 'fingerprint');
  assert.deepEqual([edited.keep, edited.review], ['/p/backup/A.RAF', undefined]);
  assert.match(proposeKeep([f('/p/A.RAF', { edited: true }), f('/p/b/A.RAF', { edited: true })], 'fingerprint').review[0], /its own edit/);
  assert.ok(proposeKeep([f('/p/A.RAF'), f('/p/b/A.RAF')], 'capture').review);
  assert.ok(proposeKeep([f('/p/A.RAF', { edited: true, offline: true }), f('/p/b/A.RAF')], 'fingerprint').review);
});

test('duplicates: reject only flags the copies, and can be undone', async () => {
  const st = setup();
  st.dups = [{ reason: 'fingerprint', paths: [dup, a] }, { reason: 'capture', paths: [b, u] }];
  assert.equal((await st.call('library', { action: 'duplicates' })).groups[0].keep, a);
  assert.deepEqual(st.flags, {});
  const r = await st.call('library', { action: 'duplicates', reject: true });
  assert.deepEqual([st.flags, r.rejected.flagged, r.rejected.leftForReview], [{ [dup]: 'reject' }, 1, 1]);
  await st.call('library', { action: 'undo', undoId: r.rejected.undoId });
  assert.equal(st.flags[dup], null);
  assert.equal(count(st, 'delete_files_from_disk'), 0);
});

test('metadata: a set, single photos, pairs, and undo', async () => {
  const st = setup();
  st.meta[a] = { title: 'old', caption: '', creator: '', copyright: '', keywords: [['x']] };
  const r = await st.call('metadata', { action: 'write', paths: [a, b], title: 'Kreator', city: 'Zagreb', countryCode: 'HRV', addKeywords: ['Bands > Kreator'], removeKeywords: ['x'], perPhoto: { [b]: { title: 'Mille' } }, includePairs: true });
  assert.deepEqual([r.written, r.replacedOlderText], [3, 1]);
  assert.deepEqual([st.meta[a].title, st.meta[b].title, st.meta[jpg].title], ['Kreator', 'Mille', 'Kreator']);
  assert.deepEqual([st.meta[a].keywords, st.meta[a].location], [[['Bands', 'Kreator']], { city: 'Zagreb', country_code: 'HRV' }]);
  assert.equal(count(st, 'set_meta_for_paths'), 2, 'photos with the same values go together');
  await st.call('metadata', { action: 'undo', undoId: r.undoId });
  assert.deepEqual([st.meta[a].title, st.meta[a].keywords, st.meta[a].location.city], ['old', [['x']], '']);
  assert.match((await st.call('metadata', { action: 'write', paths: [a], perPhoto: { [a]: { titel: 'x' } } })).error, /unknown field titel/);
  assert.match((await st.call('metadata', { action: 'write', paths: [a] })).error, /Nothing to write/);
  assert.match((await st.call('metadata', { action: 'write', title: 'x' })).error, /Pass paths/);
});

test('a drive that is not connected: nothing is written, the answer says why', async () => {
  const st = setup({ rootFolders: [lib, usb] });
  fs.renameSync(usb, `${usb}-away`);
  try {
    assert.match((await st.call('metadata', { action: 'write', paths: [a, u], title: 'x' })).error, /1 of 2 photos are on .*usb, which is not connected/);
    assert.match((await st.call('set_library', { paths: [u], flag: 'pick' })).error, /not connected right now/, 'other tools too');
    assert.equal(count(st, 'set_meta_for_paths') + count(st, 'set_flag_for_paths'), 0);
    assert.equal((await st.call('library', { seconds: 0 })).folders[1].connected, false);
    assert.equal((await st.call('library', { action: 'search', folder: usb })).total, 5, 'still searchable');
  } finally { fs.renameSync(`${usb}-away`, usb); }
  st.offline.add(usb);
  await new Promise((r) => setTimeout(r, 1050));
  assert.match((await st.call('metadata', { action: 'write', paths: [u], title: 'x' })).error, /connected again a moment ago/);
});

test('albums: create, smart rules are checked, delete needs allowRisky and can be undone', async () => {
  const st = setup();
  const r = await st.call('albums', { action: 'create', name: 'Best', paths: [a] });
  const added = await st.call('albums', { action: 'add', album: 'best', paths: [a, b] });
  assert.deepEqual([added.added, added.alreadyIn, added.count], [1, 1, 2]);
  assert.match((await st.call('albums', { action: 'create', name: 'best' })).error, /already exists/);
  assert.match((await st.call('albums', { action: 'create', name: 'S', kind: 'smart', rule: 'venue:x' })).error, /not a search field/);
  assert.equal((await st.call('albums', { action: 'create', name: 'S', kind: 'smart', rule: 'ext:jpg' })).photos, 1);
  assert.match((await st.call('albums', { action: 'add', album: 'S', paths: [a] })).error, /smart album/);
  assert.match((await st.call('albums', { action: 'delete', album: r.id })).error, /allowRisky/);
  const gone = await st.call('albums', { action: 'delete', album: r.id, allowRisky: true });
  assert.match((await st.call('albums', { action: 'photos', album: 'Best' })).error, /No album/);
  await st.call('albums', { action: 'undo', undoId: gone.undoId });
  assert.deepEqual((await st.call('albums', { action: 'photos', album: 'Best', pathsOnly: true })).paths, [a, b]);
});

test('keywords: paths, suggestions run as a job', async () => {
  assert.deepEqual(keywordPath('Bands > Kreator'), keywordPath('Bands|Kreator'));
  const st = setup();
  assert.deepEqual((await st.call('keywords', {})).keywords, ['Bands (2)', 'Bands > Kreator (2)']);
  assert.match((await st.call('keywords', { action: 'delete', keyword: 'kreator' })).error, /allowRisky/);
  assert.match((await st.call('keywords', { action: 'merge', keyword: 'Kreator', into: 'Slayer' })).error, /No keyword/);
  const { jobId } = await st.call('keywords', { action: 'suggest', paths: [a, b] });
  await st.mcp.jobs.wait(jobId, 5000);
  const job = await st.call('job', { jobId, full: true });
  assert.deepEqual([job.state, job.results[0].keywords, job.summary.keywords[0].photos], ['done', ['Bands'], 1]);
  assert.equal(count(st, 'add_keywords_for_paths'), 0);
});

test('snapshots: variants leave the edit alone, restore can always be undone', async () => {
  const st = setup();
  st.edits[a] = { exposure: 0.2 };
  await st.call('snapshots', { action: 'create', path: a, name: 'Before' });
  await st.call('snapshots', { action: 'create', path: a, variants: [{ name: 'Warm', adjustments: { temperature: 20 } }] });
  assert.deepEqual(st.edits[a], { exposure: 0.2 });
  assert.match((await st.call('snapshots', { action: 'create', path: a, name: 'x', adjustments: { brightness: 12 } })).error, /Out of range/);
  const cmp = await st.call('snapshots', { action: 'compare', path: a, a: 'Before', b: 'warm', preview: true });
  assert.deepEqual([cmp.changes, cmp.content.filter((c) => c.type === 'image').length], [{ temperature: [0, 20] }, 2]);
  const same = await st.call('snapshots', { action: 'restore', path: a, state: 'Warm' });
  assert.equal(same.undo.snapshots[0].name, 'Before', 'the edit was saved already, no second copy');
  st.edits[a].exposure = 1;
  const r = await st.call('snapshots', { action: 'restore', path: a, state: 'unedited' });
  assert.deepEqual(st.edits[a], {});
  await st.call('snapshots', { action: 'restore', path: a, state: r.undo.snapshots[0].id });
  assert.deepEqual([st.edits[a].exposure, st.edits[a].temperature], [1, 20]);
  assert.match((await st.call('snapshots', { action: 'restore', path: a, state: 'nope' })).error, /has no state "nope"/);
  assert.match((await st.call('snapshots', { action: 'delete', path: a, allowRisky: true })).error, /Photos are never deleted/);
  const d = await st.call('snapshots', { action: 'delete', path: a, state: 'Warm', allowRisky: true });
  await st.call('snapshots', { action: 'undo', undoId: d.undoId });
  assert.ok(st.snaps[a].some((s) => s.name === 'Warm'));
});

test('virtual copies are photos for every tool, as long as they exist', async () => {
  const st = setup();
  file(lib, 'A.RAF.0123ab.rrdata');
  assert.equal(sourceOf(`${a}?vc=0123ab`), a);
  assert.equal((await st.call('get_edit', { path: `${a}?vc=0123ab` })).path, `${a}?vc=0123ab`);
  assert.match((await st.call('get_edit', { path: `${a}?vc=ffffff` })).error, /no longer exists/);
  assert.match((await st.call('get_edit', { path: `${a}?vc=../../x` })).error, /Not found/);
  assert.deepEqual((await st.call('snapshots', { path: a })).virtualCopies, [`${a}?vc=0123ab`]);
});

test('compareStates looks into groups and masks', () => {
  const m = (id, name, exposure) => ({ id, name, adjustments: { exposure } });
  assert.deepEqual(compareStates({ hsl: { reds: { hue: 1 } }, masks: [m(1, 'Face', 0.1), m(2, 'Sky', 0)] }, deepMerge({ hsl: { reds: { hue: 5 } } }, { masks: [m(1, 'Face', 0.3), m(3, 'Hand', 0)] })),
    { 'hsl.reds.hue': [1, 5], 'mask Face: exposure': [0.1, 0.3], 'mask Sky': ['present', 'removed'], 'mask Hand': ['-', 'added'] });
});

test('an export into a folder that does not exist yet is accepted, outside the photo folders it is not', async () => {
  const { call } = setup();
  const ok = await call('export', { paths: [a], folder: path.join(lib, 'web', 'new'), allowRisky: true });
  assert.ok(ok.jobId, JSON.stringify(ok));
  await call('job', { jobId: ok.jobId, action: 'cancel' });
  assert.match((await call('export', { paths: [a], folder: '/etc/new', allowRisky: true })).error, /Outside/);
});
