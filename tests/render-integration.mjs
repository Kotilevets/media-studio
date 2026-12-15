// Run inside ms-studio under the shared flock; this is real FFmpeg, no mocks.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const base = process.env.WORKSPACE || '/workspace';
const root = path.join(base, '.validation', `incremental-${randomUUID()}`);
await fs.mkdir(root, { recursive: true });
process.env.WORKSPACE = root;
const { run, probe } = await import('../studio/helpers/common.mjs');
const { renderIncremental } = await import('../studio/helpers/incremental-render.mjs');
const { fileHash } = await import('../studio/helpers/artifact-cache.mjs');
const options = { chooseEncoder: async () => 'libx264' };
const scenes = [];
for (const [index, id] of ['one', 'two'].entries()) {
  const source = path.join(root, `${id}.mp4`), audio = path.join(root, `${id}.wav`);
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `testsrc2=size=640x360:rate=30:duration=2`, '-an', '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p', source]);
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `sine=frequency=${400 + index * 100}:sample_rate=24000:duration=${1.013 + index * .037}`, '-ac', '1', '-c:a', 'pcm_s16le', audio]);
  scenes.push({ id, source_video: source, narration_audio: audio, subtitle_text: index === 0 ? 'Первый кадр.' : 'Второй кадр.' });
}
const first = await renderIncremental({ scenes, intro_text: 'Проверка' }, root, options);
assert.deepEqual(first.rendered_scene_ids, ['one', 'two']);
const oldSecond = first.scene_segments[1];
const edited = await renderIncremental({ scene_updates: [{ id: 'one', subtitle_text: 'Исправлена только первая сцена.' }] }, root, options);
assert.deepEqual(edited.rendered_scene_ids, ['one']);
assert.equal(edited.scene_segments[1].sha256, oldSecond.sha256);
const longer = path.join(root, 'longer.wav');
await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
  'sine=frequency=700:sample_rate=24000:duration=1.467', '-ac', '1', '-c:a', 'pcm_s16le', longer]);
const retimed = await renderIncremental({ scene_updates: [{ id: 'one', narration_audio: longer }] }, root, options);
assert.deepEqual(retimed.rendered_scene_ids, ['one']);
assert.equal(retimed.scene_segments[1].sha256, oldSecond.sha256);
const actual = await probe(retimed.file_path);
assert.ok(Math.abs(actual.duration - retimed.frame_count / retimed.fps) < .08);
// Decode the actual concatenated stream as well as checking container metadata.
await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', retimed.file_path, '-f', 'null', '-']);
const same = await renderIncremental({}, root, options);
assert.deepEqual(same.rendered_scene_ids, []);
assert.equal(same.assembly_reused, true);
const report = { status: 'passed', codec: 'libx264',
  frame_count: retimed.frame_count, duration_sec: actual.duration, unchanged_scene_sha256: await fileHash(oldSecond.file_path),
  note: 'Real CPU FFmpeg; no Qwen/Chromium/vision/GPU validation in this test. Media of the run is removed after a pass.' };
// Each run produced about 25 MB of clips; keep only the report after a pass.
for (const entry of await fs.readdir(root)) await fs.rm(path.join(root, entry), { recursive: true, force: true });
await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
console.log(`PASS: real scene encode, one-scene patch, retiming, cached reassembly and full decode. Report: ${root}/report.json`);
