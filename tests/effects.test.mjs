import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Content-hash fixtures, no media processing or external services.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-studio-effects-'));
process.env.WORKSPACE = root;
const { normalizeEffects, mixEffects } = await import('../studio/helpers/effects.mjs');
test.after(() => fs.rm(root, { recursive: true, force: true }));
const file = path.join(root, 'Щелчок.WAV');
await fs.writeFile(file, 'fixture');

test('sound effects normalize defaults, keep explicit zeros and hash actual file contents', async () => {
  const expected = createHash('sha256').update('fixture').digest('hex');
  assert.deepEqual(await normalizeEffects(undefined, 1), []);
  const cue = { path: path.basename(file), sha256: 'untrusted' };
  assert.deepEqual(await normalizeEffects([cue, { ...cue, at_sec: .875, gain: 0 }], 1), [
    { path: file, at_sec: 0, gain: .3, sha256: expected },
    { path: file, at_sec: .875, gain: 0, sha256: expected },
  ]);
  assert.equal((await normalizeEffects(Array(8).fill(cue), 1)).length, 8);
});

test('cue count, duration, time and gain validation leave no room for invalid FFmpeg expressions', async () => {
  for (const effects of [null, {}, false, [null], [[]], Array(9).fill({ path: file })]) {
    await assert.rejects(normalizeEffects(effects, 1), /sound effect/i);
  }
  for (const duration of [0, -1, NaN, 604, Infinity, '3']) {
    await assert.rejects(normalizeEffects([], duration), /duration/);
  }
  for (const at_sec of [-1, 1, .999999, NaN, Infinity, '0', null]) {
    await assert.rejects(normalizeEffects([{ path: file, at_sec }], 1), /at_sec/);
  }
  for (const gain of [-1, 1.01, NaN, Infinity, '1,atempo=2', null]) {
    await assert.rejects(normalizeEffects([{ path: file, gain }], 1), /gain/);
  }
});

test('cue files, narration and outputs remain within the workspace', async () => {
  const playlist = path.join(root, 'tracks.m3u8');
  await fs.writeFile(playlist, '#EXTM3U');
  for (const candidate of ['../external.wav', 'missing.wav', root, playlist, 'https://example.com/a.wav']) {
    await assert.rejects(normalizeEffects([{ path: candidate }], 1));
  }
  const input = { narration: file, effects: [{ path: file }], duration: 1, output: 'mix.wav' };
  await assert.rejects(mixEffects({ ...input, output: '../other.wav' }), /leaves/);
  await assert.rejects(mixEffects({ ...input, narration: '../other.wav' }), /leaves/);
});

test('a replaced effect invalidates its digest and cannot be mixed into a stale cache entry', async () => {
  const target = path.join(root, 'effect.ogg');
  await fs.writeFile(target, 'original');
  const effects = await normalizeEffects([{ path: target }], 1);
  await fs.writeFile(target, 'replacement');
  const updated = await normalizeEffects(effects, 1);
  assert.notEqual(updated[0].sha256, effects[0].sha256);
  await assert.rejects(mixEffects({ effects, narration: file, duration: 1, output: 'mix.wav' }), /changed/);
});
