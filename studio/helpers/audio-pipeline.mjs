import fs from 'node:fs/promises';
import path from 'node:path';
import { safePath, buildTimings, run, probe } from './common.mjs';
import { ArtifactCache, atomicJson, optionalJson, cacheKey, copyIfChanged, mergeScenes } from './artifact-cache.mjs';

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
  const settings = { voice: 'speaker', language: 'Russian', provider: 'auto', pause_ms: 350, fps: 30,
    ...previous?.settings, ...Object.fromEntries(Object.entries(request).filter(([key, value]) =>
      ['voice', 'language', 'provider', 'pause_ms', 'fps'].includes(key) && value !== undefined)) };
  const scenes = mergeScenes(previous?.scenes, request.scenes, request.scene_updates);
  for (const scene of scenes) if (!scene.tts_text?.trim() || !scene.subtitle_text?.trim()) throw new Error('Every scene needs tts_text and subtitle_text');
  const provider = await dependencies.providerIdentity(settings);
  const cache = new ArtifactCache(directory), audio = [], generated = [], reused = [];
  const inputs = new ArtifactCache(directory, { folder: '.scene-inputs' });
  const force = new Set(request.force_scene_ids || []);
  for (const id of force) if (!scenes.some(scene => scene.id === id)) throw new Error(`Unknown forced scene ${id}`);
  for (const scene of scenes) {
    const key = cacheKey({ pipeline: 'speech-v1', provider: provider.identity, voice: settings.voice,
      language: settings.language, text: scene.tts_text });
    const artifact = await inputs.obtain('audio', key, 'wav', async output => {
      const value = await dependencies.synthesize(scene, { ...settings, provider: provider.provider }, output);
      if (!Number.isFinite(value.duration) || value.duration <= 0) throw new Error('Invalid synthesized scene duration');
      return { duration: value.duration };
    }, { reuse: request.reuse_cache !== false && !force.has(scene.id), validate: value => Number.isFinite(value?.duration) && value.duration > 0 && value.duration <= 600 });
    const friendly = await safePath(path.join(directory, `scene_${scene.id}.wav`));
    audio.push({ ...artifact, friendly });
    (artifact.reused ? reused : generated).push(scene.id);
  }
  const timing = buildTimings(scenes, audio.map(item => item.metadata.duration), settings.pause_ms, settings.fps);
  const narrationKey = cacheKey({ pipeline: 'narration-v1', scenes: audio.map((item, index) => [item.sha256, timing.scenes[index].frame_count]), fps: settings.fps });
  const narration = await cache.obtain('narration', narrationKey, 'wav', async output => {
    await (dependencies.join || joinNarration)(audio.map(item => item.file), timing, output);
    const info = await (dependencies.probe || probe)(output);
    if (Math.abs(info.duration - timing.total_duration_sec) > 1 / 24000 + 1e-6) throw new Error('Narration does not match frame-aligned scene timing');
    return { duration: info.duration };
  }, { reuse: request.reuse_cache !== false, validate: value => Number.isFinite(value?.duration) && Math.abs(value.duration - timing.total_duration_sec) < 1 / 24000 + 1e-6 });
  const currentProvider = await dependencies.providerIdentity(settings);
  if (cacheKey(currentProvider.identity) !== cacheKey(provider.identity)) throw new Error('Voice/provider configuration changed during generation; retry');
  for (const item of audio) await copyIfChanged(item.file, item.friendly);
  const narrationPath = await safePath(path.join(directory, 'narration.wav'));
  await copyIfChanged(narration.file, narrationPath);
  const subtitles = await safePath(path.join(directory, 'subtitles.srt'));
  await fs.writeFile(subtitles, timing.srt);
  const timings = await atomicJson(path.join(directory, 'timings.json'), { ...timing, srt: undefined });
  await atomicJson(statePath, { version: 1, settings, scenes, narration: { file: narration.file, sha256: narration.sha256, duration: timing.total_duration_sec }, artifacts: Object.fromEntries(audio.map((item, index) =>
    [scenes[index].id, { file: item.file, sha256: item.sha256, duration: item.metadata.duration }])) });
  return { narration_audio: narrationPath, subtitles_srt: subtitles, timings_json: timings,
    scene_files: audio.map(item => item.friendly), scenes: timing.scenes, total_duration_sec: timing.total_duration_sec,
    provider: provider.provider, reused_scene_ids: reused, generated_scene_ids: generated, narration_reused: narration.reused };
}
