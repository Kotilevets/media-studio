// Run in the studio image under the shared flock with TTS unloaded.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const root = path.join(process.env.WORKSPACE || '/workspace', '.validation', `effects-${randomUUID()}`);
await fs.mkdir(root, { recursive: true });
process.env.WORKSPACE = root;
const { run, probe } = await import('../studio/helpers/common.mjs');
const { normalizeEffects, mixEffects } = await import('../studio/helpers/effects.mjs');

async function fixture(file, value, duration) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    `aevalsrc=${value}:s=24000:d=${duration}`, '-c:a', 'pcm_s16le', file]);
}
async function pcm(filename) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', filename, '-f', 's16le', 'decoded.pcm']);
  const data = await fs.readFile(path.join(root, 'decoded.pcm'));
  await fs.unlink(path.join(root, 'decoded.pcm'));
  return Array.from({ length: data.length / 2 }, (_, index) => data.readInt16LE(index * 2));
}

await fixture('voice.wav', .125, .75);
await fixture('effect.wav', .25, 2);
const duration = 1;
const effects = await normalizeEffects([{ path: 'effect.wav', at_sec: .25, gain: .5 }], duration);
await mixEffects({ narration: 'voice.wav', effects, duration, output: 'mix.wav' });
const info = await probe('mix.wav');
assert.equal(info.streams[0].channels, 1);
assert.equal(Number(info.streams[0].sample_rate), 24000);
assert.equal(info.streams[0].codec_name, 'pcm_s16le');
const data = await pcm('mix.wav');
assert.equal(data.length, 24000);
// The voice stays at unity, the long effect starts at sample 6000, crosses
// into the padded pause, and stops at the last sample of this scene.
assert.equal(data[0], 4096);
assert.equal(data[5999], 4096);
assert.equal(data[6000], 8192);
assert.equal(data[17999], 8192);
assert.equal(data[18000], 4096);
assert.equal(data.at(-1), 4096);
const loud = Array(8).fill({ path: 'effect.wav', gain: 1, at_sec: .25 });
await mixEffects({ narration: 'voice.wav', effects: loud, duration, output: 'limited.wav' });
const limited = await pcm('limited.wav');
assert.equal(limited.length, 24000);
const peak = Math.max(...limited.map(Math.abs)) / 32768;
assert.ok(peak >= .87 && peak <= .881, `Unexpected limited peak ${peak}`);
await fixture('tap.wav', .25, .01);
await mixEffects({ narration: 'voice.wav', effects: [
  { path: 'tap.wav', at_sec: .1, gain: .5 }, { path: 'effect.wav', gain: 0 },
], duration, output: 'tap-mix.wav' });
const tap = await pcm('tap-mix.wav');
assert.equal(tap[2400], 8192);
assert.equal(tap[2640], 4096);
assert.equal(tap[17999], 4096);
assert.equal(tap[18000], 0);
// A file named .wav must not be able to open a playlist or nested sources.
await fs.writeFile(path.join(root, 'playlist.wav'), "ffconcat version 1.0\nfile 'tap.wav'\n");
await assert.rejects(mixEffects({ narration: 'voice.wav', effects: [{ path: 'playlist.wav' }],
  duration, output: 'rejected.wav' }), /ffmpeg exited/);
await fs.rm(root, { recursive: true });
console.log('PASS local effects, gain, sample alignment, scene cutoff, pause padding and limiting');
