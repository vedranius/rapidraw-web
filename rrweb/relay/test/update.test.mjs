import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewer, parseTag, installKind, pickAsset, pickRelease, createUpdater } from '../update.mjs';
import { compareVersions, isBeta, packageVersion } from '../version.mjs';

test('parseTag', () => {
  assert.deepEqual(parseTag('rapidraw-v1.6.9-web-v1.15.6'), { up: '1.6.9', web: '1.15.6' });
  assert.equal(parseTag('v1.6.9'), null);
  assert.equal(parseTag(undefined), null);
});

test('isNewer compares the web layer first, then RapidRAW', () => {
  const cur = 'rapidraw-v1.6.9-web-v1.15.6';
  assert.ok(isNewer('rapidraw-v1.6.9-web-v1.16.0', cur));
  assert.ok(isNewer('rapidraw-v1.6.10-web-v1.15.6', cur));
  assert.ok(isNewer('rapidraw-v1.6.9-web-v1.15.10', cur), 'numeric, not lexical');
  assert.ok(!isNewer(cur, cur));
  assert.ok(!isNewer('rapidraw-v1.7.0-web-v1.15.5', cur), 'an older web layer is never an update');
  assert.ok(!isNewer('garbage', cur));
});

test('installKind', () => {
  assert.equal(installKind({ platform: 'win32', execPath: 'C:\\Program Files\\RapidRAW Web Bridge\\rrweb-node.exe' }).kind, 'nsis');
  assert.deepEqual(installKind({ platform: 'darwin', execPath: '/Applications/RapidRAW Web Bridge.app/Contents/MacOS/rrweb-node' }),
    { kind: 'dmg', app: '/Applications/RapidRAW Web Bridge.app' });
  assert.equal(installKind({ platform: 'darwin', execPath: '/usr/local/bin/node' }), null);
  assert.deepEqual(installKind({ platform: 'linux', env: { APPIMAGE: '/home/u/RR.AppImage' }, execPath: '/tmp/.mount_x/usr/bin/rrweb-node' }),
    { kind: 'appimage', file: '/home/u/RR.AppImage' });
  assert.equal(installKind({ platform: 'linux', env: {}, execPath: '/usr/bin/rrweb-node', exists: () => true }).kind, 'deb');
  assert.equal(installKind({ platform: 'linux', env: {}, execPath: '/usr/bin/rrweb-node', exists: () => false }).kind, 'rpm');
  assert.equal(installKind({ platform: 'linux', env: {}, execPath: '/home/u/node/bin/node' }), null);
  // extracted AppImage (no FUSE): APPDIR from AppRun, or the bridge's own path
  assert.deepEqual(installKind({ platform: 'linux', env: { APPDIR: '/opt/rr/squashfs-root' }, execPath: '/opt/rr/squashfs-root/usr/bin/rrweb-node', exists: (f) => f === '/opt/rr/squashfs-root/AppRun' }),
    { kind: 'appdir', dir: '/opt/rr/squashfs-root' });
  assert.deepEqual(installKind({ platform: 'linux', env: {}, execPath: '/home/u/rr/usr/bin/rrweb-node', exists: (f) => f === '/home/u/rr/AppRun' }),
    { kind: 'appdir', dir: '/home/u/rr' });
  assert.equal(pickAsset([{ name: 'x_linux_x64.AppImage' }], { kind: 'appdir' }, 'x64').name, 'x_linux_x64.AppImage');
});

test('pickAsset', () => {
  const t = 'rapidraw-v1.6.9-web-v1.16.0';
  const assets = ['_linux_arm64.AppImage', '_linux_x64.AppImage', '_linux_x64.deb', '_linux_arm64.rpm', '_linux_server.tar.gz',
    '_macos_arm64.dmg', '_macos_x64.dmg', '_windows_x64-setup.exe'].map((s) => ({ name: t + s }));
  assert.equal(pickAsset(assets, { kind: 'nsis' }, 'x64').name, `${t}_windows_x64-setup.exe`);
  assert.equal(pickAsset(assets, { kind: 'dmg' }, 'arm64').name, `${t}_macos_arm64.dmg`);
  assert.equal(pickAsset(assets, { kind: 'appimage' }, 'x64').name, `${t}_linux_x64.AppImage`);
  assert.equal(pickAsset(assets, { kind: 'rpm' }, 'arm64').name, `${t}_linux_arm64.rpm`);
  assert.equal(pickAsset(assets, { kind: 'deb' }, 'arm64'), null);
});

const UP = 'rapidraw-v1.7.3-web-v';
const file = (tag) => ({ name: `${tag}_linux_x64.AppImage`, browser_download_url: 'http://127.0.0.1:1/x', size: 1 });
const release = (web, extra = {}) => ({ tag_name: UP + web, draft: false, prerelease: isBeta(web), body: `notes ${web}`,
  html_url: `https://example.invalid/${web}`, assets: [file(UP + web)], ...extra });

test('beta tags: parsing and order', () => {
  assert.deepEqual(parseTag(`${UP}1.21.0-beta.1`), { up: '1.7.3', web: '1.21.0-beta.1' });
  for (const bad of ['1.21.0-beta', '1.21.0-beta.0', '1.21.0-beta.01', '1.21.0-rc.1', '1.21.0-beta.1.2', '1.21.0beta.1', '1.21']) assert.equal(parseTag(UP + bad), null, bad);
  const order = ['1.20.9', '1.21.0-beta.1', '1.21.0-beta.2', '1.21.0-beta.10', '1.21.0', '1.21.1-beta.1', '1.21.1'];
  for (const [i, a] of order.entries()) {
    for (const [j, b] of order.entries()) {
      assert.equal(Math.sign(compareVersions(a, b)), Math.sign(i - j), `${a} vs ${b}`);
      assert.equal(isNewer(UP + a, UP + b), i > j, `${a} newer than ${b}`);
    }
  }
  assert.ok(isNewer('rapidraw-v1.7.4-web-v1.21.0-beta.1', `${UP}1.21.0-beta.1`), 'the same beta on a newer RapidRAW');
});

test('package versions: a final version upgrades its betas', () => {
  assert.equal(packageVersion('1.7.3', '1.21.0'), '1.7.3+web.1.21.0');
  assert.equal(packageVersion('1.7.3', '1.21.0-beta.3'), '1.7.3+web.1.20.9999.3');
  assert.equal(packageVersion('1.7.3', '1.20.1-beta.3'), '1.7.3+web.1.20.0.9999.3');
  assert.equal(packageVersion('1.7.3', '2.0.0-beta.1'), '1.7.3+web.1.9999.1');
  // compared the way dpkg, rpm and semver do it for numbers: part by part, more parts is newer
  const less = (a, b) => {
    const [x, y] = [a, b].map((v) => v.split('web.')[1].split('.').map(Number));
    for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] === undefined || x[i] < y[i];
    return false;
  };
  const order = ['1.20.0', '1.20.1-beta.1', '1.20.1', '1.20.12', '1.21.0-beta.2', '1.21.0-beta.10', '1.21.0', '2.0.0-beta.1', '2.0.0'];
  for (let i = 1; i < order.length; i++) assert.ok(less(packageVersion('1.7.3', order[i - 1]), packageVersion('1.7.3', order[i])), `${order[i - 1]} < ${order[i]}`);
});

test('pickRelease', () => {
  const install = { kind: 'appimage' };
  const pick = (list, channel) => pickRelease(list, { channel, install, arch: 'x64' })?.tag_name.slice(UP.length);
  const list = [release('1.21.0-beta.2'), release('1.21.0-beta.10'), release('1.20.0'), release('1.19.0')];
  assert.equal(pick(list, 'beta'), '1.21.0-beta.10');
  assert.equal(pick(list, 'stable'), '1.20.0');
  assert.equal(pick([...list, release('1.21.0')], 'beta'), '1.21.0', 'the final version replaces its betas');
  assert.equal(pick([release('1.22.0-beta.1', { draft: true }), ...list], 'beta'), '1.21.0-beta.10', 'no drafts');
  assert.equal(pick([release('1.22.0-beta.1', { assets: [] }), ...list], 'beta'), '1.21.0-beta.10', 'still uploading');
  assert.equal(pick([{ ...release('9.0.0'), tag_name: 'v9.0.0' }, ...list], 'beta'), '1.21.0-beta.10', 'foreign tags');
  assert.equal(pick([release('1.21.0-beta.1', { prerelease: false })], 'stable'), undefined, 'a beta tag is never stable');
  assert.equal(pick([release('1.20.0', { assets: [] })], 'stable'), '1.20.0', 'reported, as before, without an installer');
  assert.equal(pick([], 'beta'), undefined);
});

// the updater against a faked GitHub; it runs as an AppImage of this architecture
function setup(t, { web = '1.20.0', releases, ...opts }) {
  const env = { RR_TAG: UP + web, APPIMAGE: '/x/RR.AppImage', RR_UPDATE_CHANNEL: undefined, RR_NO_UPDATE: undefined, ...opts.env };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const setEnv = (e) => { for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  setEnv(env);
  const gh = { releases, urls: [], down: false, gate: null };
  t.mock.method(globalThis, 'fetch', async (url) => {
    gh.urls.push(url.replace(/^.*\/releases/, ''));
    const answer = url.endsWith('/latest') ? gh.releases.find((r) => !r.draft && !r.prerelease) : gh.releases;
    if (gh.gate) await gh.gate;
    if (gh.down) throw new Error('offline');
    return new Response(JSON.stringify(answer));
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.after(() => setEnv(before));
  const saved = [];
  const updater = createUpdater({ work: '/tmp/rr-test/remote', saveChannel: (c) => saved.push(c), channel: opts.channel });
  return { updater, gh, saved };
}
const linux = { skip: process.platform !== 'linux' || process.arch !== 'x64' };

test('stable by default: only /releases/latest', linux, async (t) => {
  const { updater, gh } = setup(t, { releases: [release('1.22.0-beta.1'), release('1.21.0')] });
  const st = await updater.check(true);
  assert.deepEqual(gh.urls, ['/latest']);
  assert.equal(st.channel, 'stable');
  assert.equal(st.latest, `${UP}1.21.0`);
  assert.ok(st.available && st.canInstall);
});

test('beta: offered, saved, and forgotten when switching back; never a downgrade', linux, async (t) => {
  const { updater, gh, saved } = setup(t, { releases: [release('1.21.0-beta.1'), release('1.20.0')] });
  assert.equal((await updater.check(true)).available, false);
  let st = await updater.setChannel('beta');
  assert.equal(st.latest, `${UP}1.21.0-beta.1`);
  assert.ok(st.canInstall);
  gh.down = true; // even when GitHub does not answer, the beta is gone
  st = await updater.setChannel('stable');
  assert.deepEqual([st.channel, st.available, st.canInstall, st.checkError], ['stable', false, false, 'offline']);
  await assert.rejects(updater.apply(), /no update/);
  assert.deepEqual(saved, ['beta', 'stable']);
  await assert.rejects(updater.setChannel('nightly'), /unknown/);
});

test('an installed beta on stable waits for a newer stable version', linux, async (t) => {
  const { updater, gh } = setup(t, { web: '1.21.0-beta.2', channel: 'beta', releases: [release('1.21.0-beta.2'), release('1.20.5')] });
  let st = await updater.setChannel('stable');
  assert.equal(st.available, false);
  assert.equal(st.canInstall, false);
  gh.releases = [release('1.21.0'), ...gh.releases];
  st = await updater.check(true);
  assert.ok(st.available && st.canInstall);
});

test('a slow answer for the other channel is not used', linux, async (t) => {
  const { updater, gh } = setup(t, { channel: 'beta', releases: [release('1.21.0-beta.1'), release('1.20.0')] });
  let open;
  gh.gate = new Promise((r) => { open = r; });
  const slow = updater.check(true);
  gh.gate = null; // later requests are answered at once
  assert.equal((await updater.setChannel('stable')).available, false);
  open();
  await slow;
  assert.equal(updater.view().available, false);
  assert.equal(updater.view().latest, `${UP}1.20.0`);
});

test('RR_UPDATE_CHANNEL wins and locks the switch; a wrong value is ignored', linux, async (t) => {
  let { updater, saved } = setup(t, { env: { RR_UPDATE_CHANNEL: 'beta' }, channel: 'stable', releases: [release('1.21.0-beta.1')] });
  assert.equal(updater.view().channel, 'beta');
  assert.equal(updater.view().channelLocked, true);
  await assert.rejects(updater.setChannel('stable'), /RR_UPDATE_CHANNEL/);
  assert.deepEqual(saved, []);
  process.env.RR_UPDATE_CHANNEL = 'nightly';
  updater = createUpdater({ work: '/tmp/rr-test/remote', channel: 'wrong' });
  assert.equal(updater.view().channel, 'stable');
  assert.equal(updater.view().channelLocked, false);
});
