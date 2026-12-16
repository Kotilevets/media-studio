import fs from 'node:fs/promises';
import path from 'node:path';
import { safePath, buildTimings, run, probe } from './common.mjs';
import { ArtifactCache, atomicJson, optionalJson, cacheKey, copyIfChanged, mergeScenes } from './artifact-cache.mjs';
import { applyGlossary, saveTake, speechProvider, voiceSettings, withLiveTakes } from './voice-routing.mjs';

export async function joinNarration(files, timing, output, execute = run) {
  const graph = files.map((file, index) => {
    const scene = timing.scenes[index];
    const samples = Math.round((scene.duration_sec + scene.pause_after_sec) * 24000);
    return `[${index}:a]aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono,apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=PTS-STARTPTS[a${index}]`;
  });
  graph.push(`${files.map((_, index) => `[a${index}]`).join('')}concat=n=${files.length}:v=0:a=1[out]`);
  const filter = await safePath(`${output}.ffgraph`);
  await fs.writeFile(filter, graph.join(';'));
  try { await execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...files.flatMap(file => ['-i', file]),
    '-filter_complex_script', filter, '-map', '[out]', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', output]); }
  finally { await fs.unlink(filter).catch(() => {}); }
}

export async function generateAudio(directory, request, dependencies) {
  const statePath = await safePath(path.join(directory, '.tts-state.json'));
  const previous = await optionalJson(statePath);
  const settings = voiceSettings(previous?.settings, request);
  const priorScenes = previous?.scenes?.map(scene => {
    const copy = { ...scene };
    if (previous.settings?.engine !== settings.engine || previous.settings?.voice_job !== settings.voice_job) delete copy.seed;
    if (previous.settings?.voice_job !== settings.voice_job) delete copy.voice_take_id;
    return copy;
  });
  const scenes = mergeScenes(priorScenes, request.scenes, request.scene_updates);
  for (const scene of scenes) if (!scene.tts_text?.trim() || !scene.subtitle_text?.trim()) throw new Error('Every scene needs tts_text and subtitle_text');
  const spoken = applyGlossary(scenes, settings.glossary);
  const provider = await speechProvider(settings, spoken, dependencies);
  const originalIdentity = cacheKey(provider);
  const cache = new ArtifactCache(directory), audio = [], generated = [], reused = [];
  const inputs = new ArtifactCache(directory, { folder: '.scene-inputs' });
  const force = new Set(request.force_scene_ids || []);
  for (const id of force) if (!scenes.some(scene => scene.id === id)) throw new Error(`Unknown forced scene ${id}`);
  const valid = value => Number.isFinite(value?.duration) && value.duration > 0 && value.duration <= 600;
  const planned = spoken.map((scene, index) => {
    const take = provider.takes?.[index];
    const key = cacheKey({ pipeline: 'speech-v1', provider: provider.identity, voice: settings.voice,
      language: settings.language, text: scene.tts_text, seed: take?.seed, imported_sha256: take?.sha256 });
    return { scene, take, key, reuse: request.reuse_cache !== false && !force.has(scene.id) };
  });
  // Load a live F5 model at most once per batch. A fully cached revision needs no worker.
  const missing = [];
  for (const item of planned) {
    if (!item.take || item.take.file) continue;
    const cached = item.reuse && await inputs.get('audio', item.key, 'wav');
    if (!valid(cached?.metadata)) missing.push(item);
  }
  await withLiveTakes(provider, missing, dependencies, async () => {
    for (const { scene, take, key, reuse } of planned) {
      const artifact = await inputs.obtain('audio', key, 'wav', async output => {
        if (take) return saveTake(take, output, dependencies.probe || probe);
        const value = await dependencies.synthesize(scene, { ...settings, provider: provider.provider }, output);
        if (!valid(value)) throw new Error('Invalid synthesized scene duration');
        return { duration: value.duration };
      }, { reuse, validate: valid });
      if (take?.sha256 && (artifact.sha256 !== take.sha256 || artifact.metadata.duration !== take.duration)) {
        throw new Error('Cached audio differs from the selected F5 take');
      }
      const friendly = await safePath(path.join(directory, `scene_${scene.id}.wav`));
      audio.push({ ...artifact, friendly });
      (artifact.reused ? reused : generated).push(scene.id);
    }
  });
  const timing = buildTimings(scenes, audio.map(item => item.metadata.duration), settings.pause_ms, settings.fps);
  const align = settings.alignment_mode !== 'off' && dependencies.alignWords;
  for (const [index, scene] of timing.scenes.entries()) {
    const prior = previous?.artifacts?.[scene.id];
    if (align && previous?.settings?.alignment_mode === settings.alignment_mode &&
        prior?.sha256 === audio[index].sha256 && prior.aligned_text === spoken[index].tts_text &&
        prior.aligned_caption === scene.subtitle_text && prior.words && prior.alignment) {
      Object.assign(scene, { words: prior.words, alignment: prior.alignment });
    }
  }
  if (align && timing.scenes.some(scene => !scene.words)) {
    await dependencies.unload();
    for (const [index, scene] of timing.scenes.entries()) {
      if (scene.words) continue;
      const result = await dependencies.alignWords({ scene: { ...scene, tts_text: spoken[index].tts_text },
        projectDir: directory, wavPath: audio[index].file, mode: settings.alignment_mode });
      if (result) Object.assign(scene, { words: result.words, alignment: result.alignment });
    }
  }
  const narrationKey = cacheKey({ pipeline: 'narration-v1', scenes: audio.map((item, index) => [item.sha256, timing.scenes[index].frame_count]), fps: settings.fps });
  const narration = await cache.obtain('narration', narrationKey, 'wav', async output => {
    await (dependencies.join || joinNarration)(audio.map(item => item.file), timing, output);
    const info = await (dependencies.probe || probe)(output);
    if (Math.abs(info.duration - timing.total_duration_sec) > 1 / 24000 + 1e-6) throw new Error('Narration does not match frame-aligned scene timing');
    return { duration: info.duration };
  }, { reuse: request.reuse_cache !== false, validate: value => Number.isFinite(value?.duration) && Math.abs(value.duration - timing.total_duration_sec) < 1 / 24000 + 1e-6 });
  const currentProvider = await speechProvider(settings, spoken, dependencies);
  if (cacheKey(currentProvider) !== originalIdentity) throw new Error('Voice/provider configuration changed during generation; retry');
  for (const item of audio) await copyIfChanged(item.file, item.friendly);
  const narrationPath = await safePath(path.join(directory, 'narration.wav'));
  await copyIfChanged(narration.file, narrationPath);
  const subtitles = await safePath(path.join(directory, 'subtitles.srt'));
  await fs.writeFile(subtitles, timing.srt);
  const timings = await atomicJson(path.join(directory, 'timings.json'), { ...timing, srt: undefined });
  await atomicJson(statePath, { version: 1, settings, scenes, narration: { file: narration.file, sha256: narration.sha256, duration: timing.total_duration_sec }, artifacts: Object.fromEntries(audio.map((item, index) =>
    [scenes[index].id, { file: item.file, sha256: item.sha256, duration: item.metadata.duration,
      seed: planned[index].take?.seed, words: timing.scenes[index].words, alignment: timing.scenes[index].alignment,
      ...(timing.scenes[index].words ? { aligned_text: spoken[index].tts_text, aligned_caption: scenes[index].subtitle_text } : {}) }])) });
  return { narration_audio: narrationPath, subtitles_srt: subtitles, timings_json: timings,
    scene_files: audio.map(item => item.friendly), scenes: timing.scenes, total_duration_sec: timing.total_duration_sec,
    provider: provider.provider, engine: provider.engine, voice_profile: settings.voice_profile,
    ...(provider.takes ? { voice_job: settings.voice_job, seeds: Object.fromEntries(planned.map(({ scene, take }) => [scene.id, take.seed])) } : {}),
    reused_scene_ids: reused, generated_scene_ids: generated, narration_reused: narration.reused };
}
