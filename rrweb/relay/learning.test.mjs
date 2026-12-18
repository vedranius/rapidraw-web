// node --test rrweb/relay/learning.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLearning, corrections, isoBand, sceneOf } from './learning.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rr-learn-')), 'mcp-learning.json');

test('scene and ISO band', () => {
  assert.equal(sceneOf('warm look for the metal concert'), 'concert');
  assert.equal(sceneOf('soft portrait light'), 'portrait');
  assert.equal(sceneOf('make it nicer'), 'general');
  assert.equal(isoBand(200), 'low');
  assert.equal(isoBand(6400), 'extreme');
  assert.equal(isoBand(undefined), 'any');
});

test('corrections are current minus applied, for the sliders the AI set', () => {
  assert.deepEqual(corrections({ exposure: 0.5, contrast: 20, hsl: {} }, { exposure: 0.8, contrast: 20, shadows: 30 }), { exposure: 0.3 });
});

test('learns hand corrections, ratings and preferences, and turns them into guidance', async () => {
  let t = 1_000_000;
  const sidecars = { '/p/a': { exposure: 0.7, contrast: 10 }, '/p/b': { exposure: 0.6, contrast: 10 }, '/p/c': { exposure: 0.2, contrast: 40 } };
  const bridge = async (cmd, { path: p }) => (cmd === 'load_metadata' ? { adjustments: sidecars[p] } : null);
  const file = tmp();
  const l = createLearning({ file, bridge, log: { log() {} }, now: () => t });
  const ctx = { request: 'concert, warm', iso: 6400 };
  l.record({ source: 'apply', paths: ['/p/a'], patch: { exposure: 0.3, contrast: 10 }, context: ctx });
  l.record({ source: 'process', jobId: 'j1', paths: ['/p/b'], patch: { exposure: 0.2, contrast: 10 }, context: ctx });
  l.record({ source: 'apply', paths: ['/p/c'], patch: { exposure: 0.2, contrast: 40 }, context: { request: 'portrait', iso: 100 } });
  l.qa('j1', { photos: 1, fixes: [], problems: [{ path: '/p/b', issues: ['tileGrid: seams'] }] });

  t += 10 * 60 * 1000;
  assert.equal(await l.review({ force: true }), 2);
  const fb = l.feedback({ jobId: 'j1', rating: 5, note: 'great blacks' });
  assert.equal(fb.record.scene, 'concert');
  l.feedback({ note: 'never orange skin', scope: 'always' });

  const lessons = l.lessons({ scene: 'concert', iso: 12800 });
  assert.equal(lessons.level, 'scene+iso');
  assert.equal(lessons.edits, 2);
  assert.deepEqual(lessons.usualCorrections, { exposure: { delta: 0.4, times: 2 } });
  assert.equal(lessons.preferred.exposure, 0.65); // what the photographer kept: 0.7 and 0.6
  assert.equal(lessons.liked.length, 1);
  assert.deepEqual(lessons.qaIssues, { tileGrid: 1 });
  assert.deepEqual(lessons.preferences, ['never orange skin']);

  const g = l.guidance({ scene: 'concert', iso: 6400 });
  assert.match(g, /exposure \+0\.4/);
  assert.match(g, /never orange skin/);
  assert.match(g, /tileGrid/);
  assert.equal(createLearning({ file: tmp(), bridge }).guidance({ scene: 'concert' }), '');

  // persisted across restarts
  l.flush();
  const again = createLearning({ file, bridge, log: { log() {} } });
  assert.equal(again.stats().edits, 3);
  assert.equal(again.stats().preferences, 1);
  assert.equal(again.forget({ all: true }), 4);
  assert.equal(again.stats().edits, 0);
});
