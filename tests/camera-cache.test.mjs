import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('word retiming changes only the highlighted scene and a camera patch only its own clip', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  process.env.WORKSPACE = dir;
  const { renderIncremental } = await import('../studio/helpers/incremental-render.mjs');
  const { buildTimings } = await import('../studio/helpers/common.mjs');
  const write = async (filename, data) => { await fs.writeFile(filename, JSON.stringify(data)); return filename; };
  const encoded = [];
  // Keep the real renderer orchestration and cache, substitute only codecs.
  const adapters = {
    engineIdentity: async () => 'camera',
    chooseEncoder: async () => 'libx264',
    probe: async file => JSON.parse(await fs.readFile(file, 'utf8')),
    renderScene: async plan => {
      encoded.push(plan);
      await write(plan.output_path, { duration: plan.frame_count / plan.fps, captions: plan.captions_ass,
        camera: plan.camera, streams: [{ codec_type: 'video', codec_name: 'h264', nb_frames: plan.frame_count,
          width: 1920, height: 1080 }] });
    },
    join: async (_, timing, output) => write(output, { duration: timing.total_duration_sec }),
    assemble: async (segments, _, duration, output) => write(output, { duration, streams: [
      { codec_type: 'video', codec_name: 'h264', nb_frames: segments.reduce((n, s) => n + s.frames, 0), width: 1920, height: 1080 },
      { codec_type: 'audio' },
    ] }),
  };
  const scenes = [];
  for (const id of ['one', 'two']) {
    scenes.push({ id, source_video: await write(path.join(dir, id + '.mp4'), { id }),
      narration_audio: await write(path.join(dir, id + '.wav'), { duration: 1 }), subtitle_text: 'Два слова' });
  }
  const timing = buildTimings(scenes, [1, 1], 0, 30);
  for (const scene of timing.scenes) scene.words = [
    { text: 'два', start_sec: .1, end_sec: .4 }, { text: 'слова', start_sec: .5, end_sec: .9 },
  ];
  const file = await write(path.join(dir, 'timings.json'), timing);
  await renderIncremental({ scenes, timings_json: file, camera: 'smart', caption_style: 'words' }, dir, adapters);
  assert.equal(encoded[0].camera, 'smart');
  assert.match(encoded[0].captions_ass, /0:00:00.10,0:00:00.40/);
  timing.scenes[0].words[0].start_sec = .2;
  await write(file, timing);
  const retimed = await renderIncremental({ timings_json: file }, dir, adapters);
  assert.deepEqual(retimed.rendered_scene_ids, ['one']);
  assert.deepEqual(retimed.reused_scene_ids, ['two']);
  const patched = await renderIncremental({ scene_updates: [{ id: 'two', camera: 'off' }] }, dir, adapters);
  assert.deepEqual(patched.rendered_scene_ids, ['two']);
  assert.equal(encoded.at(-1).camera, 'off');
  assert.deepEqual((await renderIncremental({}, dir, adapters)).rendered_scene_ids, []);
});
