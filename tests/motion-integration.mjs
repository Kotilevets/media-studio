// Offline CPU integration. Run in the studio image under its shared flock with TTS unloaded.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const base = await fs.realpath(process.env.WORKSPACE || '/workspace');
const root = await fs.mkdtemp(path.join(base, '.motion-check-'));
process.env.WORKSPACE = root;
try {
  const { run, probe } = await import('../studio/helpers/common.mjs');
  const { renderIncremental } = await import('../studio/helpers/incremental-render.mjs');
  const { fileHash } = await import('../studio/helpers/artifact-cache.mjs');
  const ffmpeg = args => run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', ...args]);
  const render = request => renderIncremental(request, root, { chooseEncoder: async () => 'libx264' });
  const cover = path.join(root, 'test-cover.png'), click = path.join(root, 'test-click.wav');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=1:duration=1',
    '-frames:v', '1', '-threads', '1', '-update', '1', cover]);
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=24000:duration=0.1',
    '-ac', '1', '-c:a', 'pcm_s16le', click]);

  const fps = 30, duration_sec = .4, frames = 12;
  const common = { silent: true, duration_sec };
  const chart = { template: 'chart', title: 'Проверка диаграммы', accent: '#6366f1',
    data: [{ label: 'Первая группа', value: 12 }, { label: 'Вторая группа', value: 5 }] };
  const scenes = [
    { ...common, id: 'title', image_path: cover, motion: { template: 'title', title: 'Медиа Студия', subtitle: 'Тест изображения' } },
    { ...common, id: 'chart', layout: 'window', motion: chart },
    { ...common, id: 'orbit', motion: { template: 'orbit', title: 'Орбита' } },
  ];
  const ids = scenes.map(scene => scene.id);
  const first = await render({ mode: 'remotion', layout: 'full', fps, pause_ms: 0, scenes });
  assert.deepEqual(first.rendered_scene_ids, ids);
  assert.deepEqual(first.scene_segments.map(scene => scene.frame_count), [frames, frames, frames]);
  // With two rows and the window layout this crop covers the chart heading,
  // below the cyan rule and above the bars. Tiny or missing text fails even
  // when the encoded MP4, labels and frame counts are all valid.
  await ffmpeg(['-i', first.scene_segments[1].file_path, '-frames:v', '1',
    '-vf', 'crop=1400:96:216:212,format=gray', '-threads', '1', '-f', 'rawvideo', 'heading.raw']);
  const heading = await fs.readFile(path.join(root, 'heading.raw'));
  assert.ok(heading.filter(pixel => pixel > 190).length > 3500, 'chart heading is missing or too small');
  const silentAudio = await fileHash(first.narration_audio);
  const visualHashes = result => result.scene_segments.map(scene => scene.sha256);

  const mixed = await render({ scene_updates: [{ id: 'chart', effects: [{ path: click, at_sec: .1, gain: .5 }] }] });
  assert.deepEqual(mixed.rendered_scene_ids, []);
  assert.deepEqual(mixed.reused_scene_ids, ids);
  assert.deepEqual(visualHashes(mixed), visualHashes(first));
  assert.equal(mixed.assembly_reused, false);
  const mixedAudio = await fileHash(mixed.narration_audio);
  assert.notEqual(mixedAudio, silentAudio);
  const repeated = await render({});
  assert.deepEqual(repeated.reused_scene_ids, ids);
  assert.equal(repeated.assembly_reused, true);

  const edited = await render({ scene_updates: [{ id: 'chart', motion: {
    ...chart, title: 'Обновлённая диаграмма', data: [{ label: 'Группа', value: 37 }],
  } }] });
  assert.deepEqual(edited.rendered_scene_ids, ['chart']);
  assert.deepEqual(edited.reused_scene_ids, ['title', 'orbit']);
  assert.notEqual(visualHashes(edited)[1], visualHashes(first)[1]);
  assert.equal(await fileHash(edited.narration_audio), mixedAudio);
  const expected = frames * scenes.length;
  const info = await probe(edited.file_path);
  const video = info.streams.find(stream => stream.codec_type === 'video');
  const audio = info.streams.find(stream => stream.codec_type === 'audio');
  assert.deepEqual([video.codec_name, video.width, video.height, Number(video.nb_frames)], ['h264', 1920, 1080, expected]);
  assert.deepEqual([audio.codec_name, audio.channels, Number(audio.sample_rate)], ['aac', 1, 24000]);
  assert.equal(edited.frame_count, expected);
  assert.ok(Math.abs(info.duration - expected / fps) < .08);

  // Decode the final mux without frame duplication. The effect belongs to the
  // middle scene only. Leave margin on both sides for AAC priming and ringing.
  await ffmpeg(['-i', edited.file_path, '-map', '0:v:0', '-vf', 'scale=64:36,format=gray',
    '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', 'frames.raw',
    '-map', '0:a:0', '-f', 's16le', 'samples.raw']);
  const decoded = await fs.readFile(path.join(root, 'frames.raw'));
  assert.equal(decoded.length, expected * 64 * 36);
  const samples = await fs.readFile(path.join(root, 'samples.raw'));
  assert.ok(Math.abs(samples.length / 2 - expected / fps * 24000) <= 1024);
  function peak(start, end) {
    let value = 0;
    for (let i = Math.round(start * 24000); i < Math.round(end * 24000); i++) {
      value = Math.max(value, Math.abs(samples.readInt16LE(i * 2)));
    }
    return value;
  }
  assert.ok(peak(.50, .60) > 400, 'missing scene effect');
  assert.ok(peak(0, .35) < 40 && peak(.85, 1.15) < 40, 'effect leaked into another scene');
  console.log(`PASS Remotion title, chart, Three.js orbit, isolated effect, cached edit and ${expected} decoded frames`);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
