import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-motion-'));
process.env.WORKSPACE = root;
const { motionProps, localImage } = await import('../studio/helpers/motion.mjs');
const { renderIncremental } = await import('../studio/helpers/incremental-render.mjs');
test.after(() => fs.rm(root, { recursive: true, force: true }));

test('template inputs are bounded and extra keys cannot reach the React bundle', () => {
  const valid = { template: 'chart', title: 'Время', data: [{ label: 'День', value: 0 }] };
  const clean = motionProps({ ...valid, image: 'https://example.org/', frames: 22 });
  assert.deepEqual(clean, { ...valid, subtitle: '', accent: '#38bdf8' });
  for (const change of [
    { title: ' ' }, { title: 'a'.repeat(97) }, { template: 'script' }, { accent: 'red' },
    { data: [] }, { data: Array(7).fill(valid.data[0]) }, { data: [{ label: 'x', value: -1 }] },
    { data: [{ label: 'x', value: Infinity }] }, { template: 'orbit' },
  ]) assert.throws(() => motionProps({ ...valid, ...change }));
});

test('motion images require local, bounded raster input', async () => {
  const bad = path.join(root, 'bad.png');
  await fs.writeFile(bad, '<svg/>');
  await assert.rejects(localImage(bad), /Expected local/);
  await fs.truncate(bad, 8 * 1024 * 1024 + 1);
  await assert.rejects(localImage(bad), /8 MiB/);
  await assert.rejects(localImage('../outside.png'), /leaves/);
});

test('silent scenes cannot silently discard a supplied narrator or use unbounded timing', async () => {
  const scene = { id: 'check', silent: true, motion: { template: 'title', title: 'Тест' } };
  const render = overrides => renderIncremental({ mode: 'remotion', scenes: [{ ...scene, ...overrides }] }, root);
  for (const duration_sec of [0, -1, 601, undefined, Infinity]) {
    await assert.rejects(render({ duration_sec }), /duration_sec/);
  }
  await assert.rejects(render({ duration_sec: 1, narration_audio: 'speech.wav' }), /cannot include/);
  await assert.rejects(renderIncremental({ layout: 'overlay' }, root), /layout/);
});
