import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// These tests exercise real manifests, hashes and files. Media adapters are
// deterministic stand-ins: they do not claim to run FFmpeg, Chromium or a GPU.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-studio-incremental-'));
process.env.WORKSPACE = root;
const { ArtifactCache, cacheKey, fileHash, mergeScenes, timingSignature } = await import('../studio/helpers/artifact-cache.mjs');
const { parseSrt, sliceCaptions } = await import('../studio/helpers/captions.mjs');
const { buildTimings } = await import('../studio/helpers/common.mjs');
const { generateAudio } = await import('../studio/helpers/audio-pipeline.mjs');
const { renderIncremental } = await import('../studio/helpers/incremental-render.mjs');
const { selectCaptureScenes } = await import('../studio/helpers/capture-plan.mjs');
test.after(() => fs.rm(root, { recursive: true, force: true }));
let number = 0;
async function directory() { const value = path.join(root, `case-${++number}`); await fs.mkdir(value); return value; }
async function json(filename, data) { await fs.writeFile(filename, JSON.stringify(data)); return filename; }
async function fakeProbe(filename) {
  const data = JSON.parse(await fs.readFile(filename, 'utf8'));
  return { duration: data.duration, streams: data.type === 'audio' ? [{ codec_type: 'audio', codec_name: 'pcm_s16le' }] : [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, nb_frames: String(data.frames) },
    ...(data.type === 'mux' ? [{ codec_type: 'audio', codec_name: 'aac' }] : []),
  ] };
}
function audioAdapters() {
  const events = { speech: [], joined: 0, revision: 'voice-1', fail: null };
  return { events, deps: {
    providerIdentity: async settings => ({ provider: 'local', identity: { model: 'test-model', voice: settings.voice, revision: events.revision } }),
    synthesize: async (scene, settings, output) => {
      events.speech.push(scene.id);
      if (events.fail === scene.id) throw new Error('injected synthesis failure');
      const duration = 1.001 + scene.tts_text.length / 100;
      await json(output, { type: 'audio', duration, text: scene.tts_text, voice: settings.voice, revision: events.revision });
      return { duration };
    },
    join: async (files, timing, output) => { events.joined++; await json(output, { type: 'audio', duration: timing.total_duration_sec,
      inputs: await Promise.all(files.map(fileHash)), frames: timing.scenes.map(scene => scene.frame_count) }); },
    probe: fakeProbe,
  } };
}
function renderAdapters() {
  const events = { renders: [], assemblies: 0, snapshots: 0, failText: null, encoder: 'libx264', failNvenc: false };
  const deps = {
    probe: fakeProbe, engineIdentity: async () => 'test-renderer-1', chooseEncoder: async () => events.encoder,
    renderScene: async plan => {
      const captions = plan.burn_subtitles ? await fs.readFile(plan.subtitles_srt, 'utf8') : '';
      events.renders.push({ captions, codec: plan.encoder, frames: plan.frame_count });
      if (events.failText && captions.includes(events.failText)) throw new Error('injected render failure');
      if (events.failNvenc && plan.encoder === 'h264_nvenc') throw new Error('injected NVENC initialization failure');
      const source = plan.mode === 'demo_ui' ? plan.source_video : plan.mode === 'brag_hyperframes' ? path.join(plan.composition_dir, 'index.html') : plan.scenes[0].image_path;
      await json(plan.output_path, { type: 'video', duration: plan.frame_count / plan.fps, frames: plan.frame_count,
        source: await fileHash(source), codec: plan.encoder, captions, intro: plan.intro_text || '', outro: plan.outro_text || '', brand: plan.brand_bg });
    },
    join: async (files, timing, output) => json(output, { type: 'audio', duration: timing.total_duration_sec, hashes: await Promise.all(files.map(fileHash)), frames: timing.scenes.map(scene => scene.frame_count) }),
    assemble: async (segments, narration, duration, output) => {
      events.assemblies++;
      await json(output, { type: 'mux', duration, frames: segments.reduce((sum, item) => sum + item.frames, 0),
        segments: segments.map(item => item.sha256), audio: await fileHash(narration) });
    },
    snapshotVideo: async (source, start, duration, output, fps) => {
      events.snapshots++;
      await json(output, { type: 'video', duration, frames: Math.round(duration * fps), origin: await fileHash(source), start });
    },
    snapshotAudio: async (source, start, duration, output) => json(output, { type: 'audio', duration, origin: await fileHash(source), start }),
  };
  return { events, deps };
}
async function renderFixture(dir) {
  const scenes = [];
  for (const [index, id] of ['one', 'two'].entries()) {
    const source = await json(path.join(dir, `${id}.mp4`), { type: 'video', duration: 2, frames: 60, image: id });
    const audio = await json(path.join(dir, `${id}.wav`), { type: 'audio', duration: 1.001 + index / 10, words: id });
    scenes.push({ id, source_video: source, narration_audio: audio, subtitle_text: `Caption ${id}` });
  }
  return scenes;
}

test('audio patch generates one changed scene; caption-only edits reuse audio and narration', async () => {
  const dir = await directory(), { events, deps } = audioAdapters();
  const first = await generateAudio(dir, { scenes: [
    { id: 'one', tts_text: 'First voice', subtitle_text: 'First caption' },
    { id: 'two', tts_text: 'Second voice', subtitle_text: 'Second caption' },
  ] }, deps);
  assert.deepEqual(first.generated_scene_ids, ['one', 'two']);
  const unchangedHash = await fileHash(first.scene_files[1]);
  const second = await generateAudio(dir, { scene_updates: [{ id: 'one', tts_text: 'A longer replacement voice sentence', subtitle_text: 'New first caption' }] }, deps);
  assert.deepEqual(second.generated_scene_ids, ['one']);
  assert.deepEqual(second.reused_scene_ids, ['two']);
  assert.equal(await fileHash(second.scene_files[1]), unchangedHash);
  const calls = events.speech.length, joined = events.joined;
  const third = await generateAudio(dir, { scene_updates: [{ id: 'two', subtitle_text: 'ONLY a caption changed' }] }, deps);
  assert.equal(events.speech.length, calls);
  assert.equal(events.joined, joined);
  assert.equal(third.narration_reused, true);
  assert.match(await fs.readFile(third.subtitles_srt, 'utf8'), /ONLY a caption changed/);
});

test('voice/model identity and forced scene invalidation control speech reuse', async () => {
  const dir = await directory(), { events, deps } = audioAdapters();
  await generateAudio(dir, { scenes: [{ id: 'one', tts_text: 'A', subtitle_text: 'A' }, { id: 'two', tts_text: 'B', subtitle_text: 'B' }] }, deps);
  assert.deepEqual((await generateAudio(dir, { force_scene_ids: ['two'] }, deps)).generated_scene_ids, ['two']);
  events.revision = 'voice-2';
  assert.deepEqual((await generateAudio(dir, {}, deps)).generated_scene_ids, ['one', 'two']);
  await assert.rejects(generateAudio(dir, { scene_updates: [{ id: 'unknown', tts_text: 'bad' }] }, deps), /Unknown scene/);
});

test('failed audio patch preserves the published narration and speech state', async () => {
  const dir = await directory(), { events, deps } = audioAdapters();
  const initial = await generateAudio(dir, { scenes: [{ id: 'one', tts_text: 'A', subtitle_text: 'A' }] }, deps);
  const oldState = await fs.readFile(path.join(dir, '.tts-state.json'), 'utf8'), oldAudio = await fileHash(initial.narration_audio);
  events.fail = 'one';
  await assert.rejects(generateAudio(dir, { scene_updates: [{ id: 'one', tts_text: 'replacement' }] }, deps), /injected/);
  assert.equal(await fs.readFile(path.join(dir, '.tts-state.json'), 'utf8'), oldState);
  assert.equal(await fileHash(initial.narration_audio), oldAudio);
});

test('scene timing aligns audio samples and video frames without accumulating drift', () => {
  for (const fps of [30, 60]) {
    const scenes = Array.from({ length: 50 }, (_, index) => ({ id: `scene-${index}`, subtitle_text: `${index}` }));
    const durations = scenes.map((_, index) => 1 + (index * 17 % 997) / 24000);
    const timing = buildTimings(scenes, durations, 350, fps);
    let frames = 0;
    for (const [index, scene] of timing.scenes.entries()) {
      assert.ok(Math.abs(scene.start_sec * fps - frames) < 1e-8);
      assert.ok(scene.pause_after_sec >= -1e-8);
      assert.ok(Math.abs(scene.interval_sec * 24000 - Math.round(scene.interval_sec * 24000)) < 1e-7);
      assert.ok(scene.interval_sec >= durations[index]);
      frames += scene.frame_count;
    }
    assert.ok(Math.abs(timing.total_duration_sec - frames / fps) < 1e-8);
  }
});

test('one scene edit re-encodes only that scene; unchanged output is not republished', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { events, deps } = renderAdapters();
  const first = await renderIncremental({ scenes }, dir, deps);
  assert.deepEqual(first.rendered_scene_ids, ['one', 'two']);
  const unchanged = first.scene_segments[1];
  const next = await renderIncremental({ scene_updates: [{ id: 'one', subtitle_text: 'Changed first caption' }] }, dir, deps);
  assert.deepEqual(next.rendered_scene_ids, ['one']);
  assert.deepEqual(next.reused_scene_ids, ['two']);
  assert.deepEqual(next.scene_segments[1], unchanged);
  const mtime = (await fs.stat(next.file_path)).mtimeMs, count = events.renders.length;
  const repeated = await renderIncremental({}, dir, deps);
  assert.deepEqual(repeated.rendered_scene_ids, []);
  assert.equal(repeated.assembly_reused, true);
  assert.equal(events.renders.length, count);
  assert.equal((await fs.stat(next.file_path)).mtimeMs, mtime);
});

test('longer narration shifts following scene timestamps while preserving following video bytes', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { deps } = renderAdapters();
  const first = await renderIncremental({ scenes }, dir, deps);
  const oldSecond = first.scene_segments[1];
  const voice = await json(path.join(dir, 'replacement.wav'), { type: 'audio', duration: 2.37, words: 'longer' });
  const second = await renderIncremental({ scene_updates: [{ id: 'one', narration_audio: voice }] }, dir, deps);
  assert.deepEqual(second.rendered_scene_ids, ['one']);
  assert.deepEqual(second.scene_segments[1], oldSecond);
  const timeline = JSON.parse(await fs.readFile(second.timings_json));
  assert.ok(timeline.scenes[1].start_sec > 2.37);
  assert.ok(Math.abs(second.duration_sec * second.fps - second.frame_count) < 1e-7);
});

test('external subtitle edits do not re-encode video; global style changes invalidate all scenes', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { deps } = renderAdapters();
  await renderIncremental({ scenes, burn_subtitles: false }, dir, deps);
  const caption = await renderIncremental({ scene_updates: [{ id: 'two', subtitle_text: 'New external caption' }] }, dir, deps);
  assert.deepEqual(caption.rendered_scene_ids, []);
  assert.equal(caption.assembly_reused, true);
  assert.match(await fs.readFile(caption.subtitles_srt, 'utf8'), /New external caption/);
  const brand = await renderIncremental({ brand_bg: '#001122' }, dir, deps);
  assert.deepEqual(brand.rendered_scene_ids, ['one', 'two']);
  const outro = await renderIncremental({ outro_text: 'Only the last scene' }, dir, deps);
  assert.deepEqual(outro.rendered_scene_ids, ['two']);
});

test('changed source bytes and corrupted cached clips invalidate only the affected scene', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { deps } = renderAdapters();
  const first = await renderIncremental({ scenes }, dir, deps);
  await fs.writeFile(first.scene_segments[0].file_path, 'corrupted cache');
  const repaired = await renderIncremental({}, dir, deps);
  assert.deepEqual(repaired.rendered_scene_ids, ['one']);
  await json(scenes[1].source_video, { type: 'video', duration: 2, frames: 60, image: 'new second source' });
  const changed = await renderIncremental({}, dir, deps);
  assert.deepEqual(changed.rendered_scene_ids, ['two']);
});

test('failed render patch preserves the previous output and canonical scene plan', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { events, deps } = renderAdapters();
  const initial = await renderIncremental({ scenes }, dir, deps);
  const state = await fs.readFile(path.join(dir, '.render-state.json'), 'utf8'), digest = await fileHash(initial.file_path);
  events.failText = 'cannot render';
  await assert.rejects(renderIncremental({ scene_updates: [{ id: 'one', subtitle_text: 'cannot render' }] }, dir, deps), /injected/);
  assert.equal(await fs.readFile(path.join(dir, '.render-state.json'), 'utf8'), state);
  assert.equal(await fileHash(initial.file_path), digest);
  await assert.rejects(renderIncremental({ scene_updates: [{ id: 'missing', subtitle_text: 'bad' }] }, dir, deps), /Unknown scene/);
  await assert.rejects(renderIncremental({ scene_updates: [{ id: 'one', narration_audio: path.join(root, '..', 'private.wav') }] }, dir, deps), /leaves/);
});

test('encoder failure restarts the timeline with a uniform CPU codec', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { events, deps } = renderAdapters();
  events.encoder = 'h264_nvenc'; events.failNvenc = true;
  const result = await renderIncremental({ scenes }, dir, deps);
  assert.equal(result.codec, 'libx264');
  assert.match(result.encoder_fallback, /NVENC/);
  for (const segment of result.scene_segments) assert.equal(JSON.parse(await fs.readFile(segment.file_path, 'utf8')).codec, 'libx264');
});

test('initial full recordings become immutable per-scene inputs for later patches', async () => {
  const dir = await directory(), { deps, events } = renderAdapters();
  const video = await json(path.join(dir, 'raw.mp4'), { type: 'video', duration: 5, frames: 150 });
  const timing = buildTimings([{ id: 'one', subtitle_text: 'One' }, { id: 'two', subtitle_text: 'Two' }], [1, 1], 350, 30);
  const narration = await json(path.join(dir, 'narration.wav'), { type: 'audio', duration: timing.total_duration_sec });
  await json(path.join(dir, 'timings.json'), timing);
  const first = await renderIncremental({ source_video: video, narration_audio: narration }, dir, deps);
  assert.equal(events.snapshots, 2);
  await fs.writeFile(video, 'recording replaced by a later capture');
  const next = await renderIncremental({ scene_updates: [{ id: 'one', subtitle_text: 'Replacement' }] }, dir, deps);
  assert.deepEqual(next.rendered_scene_ids, ['one']);
  assert.deepEqual(next.scene_segments[1], first.scene_segments[1]);
  assert.equal(events.snapshots, 2);
});

test('cache writes are atomic and malformed metadata is rebuilt', async () => {
  const dir = await directory(), cache = new ArtifactCache(dir), key = cacheKey({ a: 1 });
  const build = async output => { await fs.writeFile(output, 'complete artifact'); return { valid: true }; };
  const result = await cache.obtain('test', key, 'bin', build);
  await json(path.join(dir, '.cache/test', `${key}.json`), { version: 2, key, sha256: result.sha256, metadata: {} });
  const repaired = await cache.obtain('test', key, 'bin', build, { validate: value => value?.valid === true });
  assert.equal(repaired.reused, false);
  await assert.rejects(cache.obtain('test', cacheKey('other'), 'bin', async output => { await fs.writeFile(output, 'partial'); throw new Error('failure'); }), /failure/);
  assert.ok(!(await fs.readdir(path.join(dir, '.cache/test'))).some(name => name.includes('.tmp.')));
  assert.throws(() => mergeScenes([{ id: 'one' }], null, [{ id: '../escape' }]));
});

test('partial capture replays setup, rebases reused steps and preserves edits for later captures', () => {
  const timing = buildTimings([{ id: 'one' }, { id: 'two' }], [2, 1], 350, 30);
  const previous = { timing_starts: { one: 0, two: 1.5 }, steps: [
    { type: 'click', scene_id: 'one', selector: '#open' },
    { type: 'click', scene_id: 'two', selector: '#old', at_sec: 1.7 },
  ] };
  const repeated = selectCaptureScenes(previous, { scene_ids: ['two'] }, timing);
  assert.deepEqual(repeated.setup_steps, [previous.steps[0]]);
  assert.ok(Math.abs(repeated.steps[0].at_sec - .2) < 1e-8);
  assert.equal(repeated.timing.scenes[0].start_sec, 0);
  const edited = selectCaptureScenes(previous, { scene_ids: ['two'], steps: [{ type: 'click', scene_id: 'two', selector: '#new', at_sec: .3 }] }, timing);
  assert.equal(edited.next_steps[1].selector, '#new');
  assert.ok(Math.abs(edited.next_steps[1].at_sec - 1.8) < 1e-8);
  assert.throws(() => selectCaptureScenes(previous, { scene_ids: ['missing'] }, timing), /Unknown/);
  assert.throws(() => selectCaptureScenes(null, { scene_ids: ['two'], steps: [{ type: 'click' }] }, timing), /setup_steps/);
});

test('forced regeneration creates a new immutable revision without changing earlier input bytes', async () => {
  const dir = await directory(), cache = new ArtifactCache(dir, { folder: '.scene-inputs' }), key = cacheKey('same request');
  const first = await cache.obtain('audio', key, 'wav', async output => { await fs.writeFile(output, 'first take'); return {}; });
  const second = await cache.obtain('audio', key, 'wav', async output => { await fs.writeFile(output, 'different take'); return {}; }, { reuse: false });
  assert.notEqual(first.file, second.file);
  assert.equal(await fs.readFile(first.file, 'utf8'), 'first take');
  assert.equal((await cache.get('audio', key, 'wav')).file, second.file);
});

test('custom SRT changes are sliced by scene and invalidate only the affected subtitle segment', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { deps } = renderAdapters();
  const subtitles = path.join(dir, 'custom.srt');
  const original = '1\n00:00:00,000 --> 00:00:00,500\nCustom first\n\n2\n00:00:01,500 --> 00:00:02,000\nCustom second\n';
  await fs.writeFile(subtitles, original);
  const first = await renderIncremental({ scenes, subtitles_srt: subtitles }, dir, deps);
  await fs.writeFile(subtitles, original.replace('Custom first', 'Changed custom first'));
  const second = await renderIncremental({ subtitles_srt: subtitles }, dir, deps);
  assert.deepEqual(second.rendered_scene_ids, ['one']);
  assert.deepEqual(second.scene_segments[1], first.scene_segments[1]);
  assert.match(await fs.readFile(second.subtitles_srt, 'utf8'), /Changed custom first/);
  const clipped = parseSrt(sliceCaptions([{ start: 1, end: 3, text: 'Across a boundary' }], 2, 2));
  assert.deepEqual(clipped, [{ start: 0, end: 1, text: 'Across a boundary' }]);
  assert.throws(() => parseSrt('1\n00:61:00,000 --> 00:62:00,000\nBad'), /timestamp/);
});

test('TTS-to-render patches preserve captured sources, inherit fps/pause and reject stale full recordings', async () => {
  const dir = await directory(), speech = audioAdapters(), renderer = renderAdapters();
  const audio = await generateAudio(dir, { fps: 60, pause_ms: 500, scenes: [
    { id: 'one', tts_text: 'First', subtitle_text: 'First' }, { id: 'two', tts_text: 'Second', subtitle_text: 'Second' },
  ] }, speech.deps);
  const video = await json(path.join(dir, 'raw.mp4'), { type: 'video', frames: 360, duration: 6 });
  const originalTiming = JSON.parse(await fs.readFile(audio.timings_json));
  await json(path.join(dir, 'capture-result.json'), { raw_video: video, timings_signature: timingSignature(originalTiming) });
  const first = await renderIncremental({ source_video: video, narration_audio: audio.narration_audio }, dir, renderer.deps);
  assert.equal(first.fps, 60);
  const savedTiming = JSON.parse(await fs.readFile(first.timings_json));
  assert.equal(savedTiming.pause_ms, 500);
  await generateAudio(dir, { scene_updates: [{ id: 'one', subtitle_text: 'Caption only' }] }, speech.deps);
  const captionTiming = JSON.parse(await fs.readFile(audio.timings_json));
  assert.equal(timingSignature(originalTiming), timingSignature(captionTiming));
  const caption = await renderIncremental({ sync_tts: true }, dir, renderer.deps);
  assert.deepEqual(caption.rendered_scene_ids, ['one']);
  await generateAudio(dir, { scene_updates: [{ id: 'one', tts_text: 'A much longer replacement sentence' }] }, speech.deps);
  await assert.rejects(renderIncremental({ source_video: video, narration_audio: audio.narration_audio }, dir, renderer.deps), /timings differ/);
  const updated = await renderIncremental({ sync_tts: true }, dir, renderer.deps);
  assert.deepEqual(updated.rendered_scene_ids, ['one']);
  assert.deepEqual(updated.scene_segments[1], first.scene_segments[1]);
  // Derived encodes can be dropped; canonical source/audio revisions survive.
  const derived = path.join(dir, '.cache');
  assert.equal(path.dirname(derived), dir);
  await fs.rm(derived, { recursive: true });
  const recovered = await renderIncremental({}, dir, renderer.deps);
  assert.deepEqual(recovered.rendered_scene_ids, ['one', 'two']);
});

test('a source offset in a scene patch materializes only that source interval', async () => {
  const dir = await directory(), scenes = await renderFixture(dir), { events, deps } = renderAdapters();
  const first = await renderIncremental({ scenes }, dir, deps);
  const second = await renderIncremental({ scene_updates: [{ id: 'one', source_start_sec: .5 }] }, dir, deps);
  assert.equal(events.snapshots, 1);
  assert.deepEqual(second.rendered_scene_ids, ['one']);
  assert.deepEqual(second.scene_segments[1], first.scene_segments[1]);
  const state = JSON.parse(await fs.readFile(path.join(dir, '.render-state.json')));
  assert.equal(JSON.parse(await fs.readFile(state.scenes[0].source_video)).start, .5);
  assert.equal(state.scenes[0].source_start_sec, undefined);
});

test('a whole HyperFrames composition is one scene rather than being repeated per speech scene', async () => {
  const dir = await directory(), { deps } = renderAdapters();
  const composition = path.join(dir, 'composition'); await fs.mkdir(composition);
  await fs.writeFile(path.join(composition, 'index.html'), '<html>Whole animation</html>');
  const audio = await json(path.join(dir, 'narration.wav'), { type: 'audio', duration: 2.5 });
  await json(path.join(dir, 'timings.json'), buildTimings([{ id: 'one' }, { id: 'two' }], [1, 1], 350, 30));
  const result = await renderIncremental({ mode: 'brag_hyperframes', composition_dir: composition, narration_audio: audio }, dir, deps);
  assert.deepEqual(result.rendered_scene_ids, ['main']);
  assert.equal(result.duration_sec, 2.5);
});

test('an unchanged HyperFrames composition is reused although the CLI rewrites its own state on every render', async () => {
  const dir = await directory(), { events, deps } = renderAdapters();
  const composition = path.join(dir, 'composition'); await fs.mkdir(composition);
  await fs.writeFile(path.join(composition, 'index.html'), '<html>Whole animation</html>');
  const audio = await json(path.join(dir, 'narration.wav'), { type: 'audio', duration: 2.5 });
  const renderScene = deps.renderScene;
  // Stand-in for `hyperframes render`, which leaves .hyperframes/video-state.json
  // (render id and completion time) inside the composition folder.
  deps.renderScene = async plan => {
    await fs.mkdir(path.join(plan.composition_dir, '.hyperframes'), { recursive: true });
    await json(path.join(plan.composition_dir, '.hyperframes', 'video-state.json'), { renders: { latest: { id: events.renders.length } } });
    return renderScene(plan);
  };
  const request = { mode: 'brag_hyperframes', composition_dir: composition, narration_audio: audio };
  assert.deepEqual((await renderIncremental(request, dir, deps)).rendered_scene_ids, ['main']);
  const second = await renderIncremental(request, dir, deps);
  assert.deepEqual(second.reused_scene_ids, ['main']);
  assert.equal(second.assembly_reused, true);
  assert.equal(events.renders.length, 1);
  await fs.writeFile(path.join(composition, 'index.html'), '<html>Edited animation</html>');
  assert.deepEqual((await renderIncremental(request, dir, deps)).rendered_scene_ids, ['main']);
  assert.equal(events.renders.length, 2);
});

test('an explicit narration file is honored instead of silently reusing old TTS scene tracks', async () => {
  const dir = await directory(), speech = audioAdapters(), { deps } = renderAdapters();
  const generated = await generateAudio(dir, { scenes: [
    { id: 'one', tts_text: 'A', subtitle_text: 'A' }, { id: 'two', tts_text: 'B', subtitle_text: 'B' },
  ] }, speech.deps);
  const custom = await json(path.join(dir, 'custom.wav'), { type: 'audio', duration: generated.total_duration_sec, custom: true });
  const video = await json(path.join(dir, 'raw.mp4'), { type: 'video', duration: 5, frames: 150 });
  await renderIncremental({ source_video: video, narration_audio: custom }, dir, deps);
  const state = JSON.parse(await fs.readFile(path.join(dir, '.render-state.json')));
  assert.equal(JSON.parse(await fs.readFile(state.scenes[0].narration_audio)).origin, await fileHash(custom));
  const bad = await json(path.join(dir, 'wrong-length.wav'), { type: 'audio', duration: generated.total_duration_sec + 1 });
  await assert.rejects(renderIncremental({ source_video: video, narration_audio: bad }, dir, deps), /duration/);
});
