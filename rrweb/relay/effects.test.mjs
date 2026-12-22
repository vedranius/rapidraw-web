import test from 'node:test';
import assert from 'node:assert/strict';
import { aiSteps, completeLights, createEffects, effectHints, missingMaps } from './effects.mjs';
import { aiMaskContainer } from './process.mjs';

test('an effect without its map is found, also in a mask', () => {
  assert.deepEqual(missingMaps({ fogEnabled: true, fogDepthMap: 'rrmap:1', lensBlurEnabled: true }), ['lens blur']);
  assert.deepEqual(missingMaps({ masks: [{ adjustments: { motionBlurDepthEnabled: true, motionBlurAmount: 20 } }] }), ['depth motion blur']);
  assert.deepEqual(missingMaps({ motionBlurAmount: 20 }), []);
  assert.deepEqual(aiSteps({ aiUpscaleEnabled: true, shakeReductionEnabled: true }), ['RapidRes', 'shake reduction']);
});

test('lights get an id and the defaults, and keep what the client set', () => {
  const { relightLights: [a, b] } = completeLights({ relightLights: [{ x: 0.2, y: 0.1, color: '#ff0000' }, { id: 'mine', x: 1, y: 1 }] });
  assert.ok(a.id);
  assert.deepEqual([a.x, a.color, a.intensity, a.type], [0.2, '#ff0000', 40, 'point']);
  assert.equal(b.id, 'mine');
});

test('hints for settings that would do nothing', () => {
  assert.equal(effectHints('/p/a.jpg', { cameraMatch: true }, {}).length, 1);
  assert.equal(effectHints('/p/a.RAF', { cameraMatch: true }, {}).length, 0);
  assert.equal(effectHints('/p/a.RAF', { relightEnabled: true }, { relightLights: [] }).length, 1);
});

test('a preview waits for the effect, but not for ever, and asks RapidRAW only once', async () => {
  let calls = 0;
  let finish;
  const resolve = createEffects({ bridge: () => { calls++; return new Promise((r) => { finish = r; }); } });
  const adj = { fogEnabled: true };
  assert.equal(await resolve('/p/a.jpg', {}), null);
  assert.deepEqual(await resolve('/p/a.jpg', adj, 0.02), { steps: ['fog'], ready: false });
  const second = resolve('/p/a.jpg', adj, 5);
  finish([{ ok: true }]);
  assert.equal((await second).ready, true);
  assert.equal(calls, 1);
});

test('AI masks: inverted and by depth', () => {
  assert.equal(aiMaskContainer({ type: 'foreground', invert: true }, {}).invert, true);
  assert.equal(aiMaskContainer({ type: 'foreground' }, {}).invert, false);
  const [sub] = aiMaskContainer({ type: 'depth', minDepth: 50, maxDepth: 100 }, {}).subMasks;
  assert.deepEqual([sub.type, sub.parameters.minDepth, sub.parameters.maxDepth], ['ai-depth', 50, 100]);
  assert.throws(() => aiMaskContainer({ type: 'depth', minDepth: 60, maxDepth: 10 }, {}), /minDepth/);
});
