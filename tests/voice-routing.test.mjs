import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-voice-'));
process.env.WORKSPACE = root;
const { fileHash, atomicJson } = await import('../studio/helpers/artifact-cache.mjs');
const { generateAudio } = await import('../studio/helpers/audio-pipeline.mjs');
const { applyGlossary, bridgeAlign, voiceSettings } = await import('../studio/helpers/voice-routing.mjs');
test.after(() => fs.rm(root, { recursive: true, force: true }));
const lab = path.join(root, 'voice-lab');
const run = 'igor-v003-low', checkpoint = run + '.epoch-020', engine = 'f5-v003';
const scene = { id: 'intro', tts_text: 'Наш тест.', subtitle_text: 'Наш тест.' };
const sample = { duration: 1, streams: [{ codec_name: 'pcm_s24le', sample_rate: '48000', channels: 1 }] };
const deps = {
  join: async (files, timing, output) => fs.writeFile(output, JSON.stringify({ duration: timing.total_duration_sec })),
  probe: async file => file.includes('narration') ? JSON.parse(await fs.readFile(file)) : sample,
};

async function fixture() {
  const dir = path.join(lab, 'runs', run);
  const file = await atomicJson(path.join(dir, 'manifest.json'), { track: 'f5', status: 'trained', run_id: run,
    checkpoints: ['epoch-020.safetensors'], reference: { 'reference.wav': 'a'.repeat(64), 'reference.f5.txt': 'b'.repeat(64) } });
  await atomicJson(path.join(dir, 'exports-sha.json'), { 'manifest.json': [123, await fileHash(file)],
    'models/epoch-020.safetensors': [1, 'c'.repeat(64)], 'vocab.txt': [1, 'd'.repeat(64)] });
  await atomicJson(path.join(lab, 'evaluation-v003/report.json'), { selected: checkpoint, laptop_attested: true,
    checkpoints: { [checkpoint]: { engine: 'f5', status: 'PASS' } } });
}

async function mockTake(dir, id, seed, runId, filename) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, 'approved take ' + seed);
  const meta = { id, seed, text: scene.tts_text, chunks: ['Н+аш т+ест.'], engine: 'f5', run_id: runId,
    checkpoint, weights_sha256: 'c'.repeat(64), vocab_sha256: 'd'.repeat(64), reference_sha256: 'a'.repeat(64),
    ref_text_sha256: 'b'.repeat(64), f5_timing: 'extended', device: 'cuda:0', dtype: 'bf16', duration_sec: 1,
    sample_rate: 48000, lufs: -16, true_peak_dbtp: -1.2, wav_sha256: await fileHash(filename) };
  await atomicJson(path.join(dir, id === 'slide' ? 'seed-43/slide.json' : 'take-' + id + '.json'), meta);
  return meta;
}

test('auto preserves Qwen, literal Russian glossary changes speech only, profiles retime without synthesis', async () => {
  const glossary = { 'C++': 'си плюс плюс', 'API': 'эй пи ай', 'API тест': 'проверка', 'проверка': 'замена' };
  assert.equal(applyGlossary([{ tts_text: 'C++ и API тест, APIа, API.' }], glossary)[0].tts_text, 'си плюс плюс и проверка, APIа, эй пи ай.');
  assert.throws(() => applyGlossary([{ id: 'long', tts_text: 'API '.repeat(400) }], glossary), /2000/);
  const dir = path.join(root, 'default'), events = [];
  const backend = { ...deps, providerIdentity: async () => ({ provider: 'local', identity: { device: 'cpu' } }),
    synthesize: async (s, options, output) => { events.push(s.tts_text); await fs.writeFile(output, s.tts_text); return { duration: 1 }; },
    unload: async () => events.push('unload'),
    alignWords: async ({ scene, mode, wavPath }) => {
      events.push('align ' + mode);
      assert.equal(await fs.readFile(wavPath, 'utf8'), scene.tts_text);
      return { words: [{ text: scene.subtitle_text, start_sec: 0, end_sec: 1 }], alignment: { method: mode } };
    } };
  const a = await generateAudio(dir, { scenes: [{ id: 'code', tts_text: 'API', subtitle_text: 'API' }, scene],
    voice_profile: 'lecture', glossary, alignment_mode: 'energy' }, backend);
  assert.equal(a.engine, 'qwen');
  assert.equal(a.scenes[0].pause_after_sec, 0.5);
  assert.match(await fs.readFile(a.subtitles_srt, 'utf8'), /API/);
  assert.deepEqual(events, ['эй пи ай', 'Наш тест.', 'unload', 'align energy', 'align energy']);
  events.length = 0;
  const b = await generateAudio(dir, { voice_profile: 'demo' }, backend);
  assert.deepEqual(events, []);
  assert.deepEqual(b.scenes[0].words, a.scenes[0].words);
  assert.ok(b.scenes[0].pause_after_sec < a.scenes[0].pause_after_sec);
  await generateAudio(dir, { glossary: { API: 'интерфейс' } }, backend);
  assert.deepEqual(events, ['интерфейс', 'unload', 'align energy']);
  events.length = 0;
  await generateAudio(dir, { alignment_mode: 'whisper' }, backend);
  assert.deepEqual(events, ['unload', 'align whisper', 'align whisper']);
  const c = await generateAudio(dir, { alignment_mode: 'off' }, backend);
  assert.equal(c.scenes[0].words, undefined);
  assert.throws(() => voiceSettings({}, { engine: 'qwen', seed: 33 }), /F5|f5/);
});

test('selected local F5 imports are bound to spoken text, chosen seed, model, waveform and mastering metadata', async () => {
  await fixture();
  const dir = path.join(root, 'approved'), folder = path.join(lab, 'exports', 'review');
  const wav = path.join(folder, 'slides', 'slide.wav');
  const meta = await mockTake(folder, 'slide', 43, 'runA', wav);
  await atomicJson(path.join(folder, 'session.json'), { engine: 'f5', run_id: 'runA', checkpoint, seeds: [17, 43],
    slides: [{ id: 'slide', text: scene.tts_text, chunks: meta.chunks }] });
  await atomicJson(path.join(folder, 'slides/chosen.json'), { slide: 43 });
  const a = await generateAudio(dir, { engine, voice_job: 'review', scenes: [{ ...scene, voice_take_id: 'slide' }] }, deps);
  assert.deepEqual(a.seeds, { intro: 43 });
  assert.equal(await fileHash(a.scene_files[0]), meta.wav_sha256);
  const b = await generateAudio(dir, { scene_updates: [{ id: 'intro', subtitle_text: 'Тест №1' }] }, deps);
  assert.deepEqual(b.reused_scene_ids, ['intro']);
  const manifest = path.join(dir, '.tts-state.json'), before = await fileHash(manifest);
  await assert.rejects(generateAudio(dir, { seed: 17 }, deps), /Unselected/);
  await assert.rejects(generateAudio(dir, { voice_job: '../other' }, deps), /identifier/);
  await assert.rejects(generateAudio(dir, { scene_updates: [{ id: 'intro', tts_text: 'Не тот текст.' }] }, deps), /tts_text/);
  await assert.rejects(generateAudio(dir, { reuse_cache: false }, { ...deps, probe: async () => ({ ...sample, duration: 2 }) }), /mastering/);
  await fs.writeFile(wav, 'unapproved');
  await assert.rejects(generateAudio(dir, {}, deps), /audio changed/);
  assert.equal(await fileHash(manifest), before);
});

async function respond(operation, handle) {
  const queue = path.join(lab, 'bridge');
  await fs.mkdir(queue, { recursive: true });
  await fs.writeFile(path.join(queue, 'ready'), '');
  for (let count = 0; count < 200; count++) {
    for (const id of await fs.readdir(queue)) {
      if (id === 'ready') continue;
      const dir = path.join(queue, id);
      const bytes = await fs.readFile(path.join(dir, 'request.json')).catch(() => null);
      if (!bytes) continue;
      const request = JSON.parse(bytes);
      assert.equal(request.operation, operation);
      const result = await handle(request, dir, id);
      return atomicJson(path.join(dir, 'result.json'), { ok: true, ...result });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Worker did not receive a request');
}

test('live batch waits for unload, changed seed regenerates only that scene and cached speech needs no bridge', async () => {
  await fixture();
  const dir = path.join(root, 'live');
  let unloads = 0;
  const backend = { ...deps, unload: async () => { unloads++; } };
  async function render(request, ids) {
    const queue = respond('speak', async (job, folder, id) => {
      assert.deepEqual(job.scenes.map(s => s.id), ids);
      for (const scene of job.scenes) await mockTake(folder, scene.id, scene.seed, id, path.join(folder, 'take-' + scene.id + '.wav'));
    });
    await fs.mkdir(path.join(lab, 'bridge'), { recursive: true });
    await fs.writeFile(path.join(lab, 'bridge/ready'), '');
    const [result] = await Promise.all([generateAudio(dir, request, backend), queue]);
    return result;
  }
  const first = await render({ engine, scenes: [scene, { ...scene, id: 'end', seed: 43 }] }, ['intro', 'end']);
  assert.deepEqual(first.seeds, { intro: 17, end: 43 });
  const changed = await render({ scene_updates: [{ id: 'end', seed: 79 }] }, ['end']);
  assert.deepEqual(changed.reused_scene_ids, ['intro']);
  assert.equal(unloads, 2);
  const words = [{ text: 'Наш', start_sec: 0, end_sec: 0.5 }];
  const [aligned] = await Promise.all([bridgeAlign(first.scene_files[0]), respond('align', async (job, folder) => {
    assert.equal(await fileHash(path.join(folder, 'input.wav')), await fileHash(first.scene_files[0]));
    return { words };
  })]);
  assert.deepEqual(aligned, words);
  await fs.unlink(path.join(lab, 'bridge/ready'));
  assert.deepEqual(await fs.readdir(path.join(lab, 'bridge')), []);
  assert.deepEqual((await generateAudio(dir, {}, backend)).reused_scene_ids, ['intro', 'end']);
  await assert.rejects(generateAudio(dir, { force_scene_ids: ['intro'] }, backend), /bridge unavailable/);
});
