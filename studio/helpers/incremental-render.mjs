import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safePath, readJson, run, probe, buildTimings, isMain, slug } from './common.mjs';
import { ArtifactCache, atomicJson, optionalJson, cacheKey, fileHash, treeHash, copyIfChanged, mergeScenes, timingSignature } from './artifact-cache.mjs';
import { parseSrt, serializeSrt, sliceCaptions, wordCaptions } from './captions.mjs';
import { wordSignature } from './capture-plan.mjs';
import { joinNarration } from './audio-pipeline.mjs';
import { compose, chooseEncoder } from './video-composer.mjs';
import { mixEffects, normalizeEffects } from './effects.mjs';
import { motionProps, motionVersion } from './motion.mjs';

const STYLE_KEYS = ['mode', 'layout', 'fps', 'pause_ms', 'brand_bg', 'burn_subtitles', 'zoom_on_clicks', 'camera', 'caption_style', 'intro_text', 'outro_text', 'output_name'];
const DEFAULTS = { mode: 'demo_ui', fps: 30, pause_ms: 350, brand_bg: '#0f172a,#312e81',
  burn_subtitles: true, zoom_on_clicks: true, camera: 'auto', caption_style: 'plain', output_name: 'final.mp4' };

async function engineIdentity() {
  const hash = createHash('sha256');
  for (const file of ['common.mjs', 'artifact-cache.mjs', 'audio-pipeline.mjs', 'camera.mjs', 'captions.mjs', 'video-composer.mjs', 'incremental-render.mjs', 'motion.mjs']) {
    hash.update(await fs.readFile(new URL(file, import.meta.url)));
  }
  hash.update(await fs.readFile('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'));
  hash.update((await run('ffmpeg', ['-version'])).stdout.split('\n')[0]);
  return hash.digest('hex');
}

async function snapshotVideo(source, start, duration, output, fps) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-i', source,
    '-t', String(duration), '-an', '-vf', `tpad=stop_mode=clone:stop_duration=${duration},fps=${fps},setpts=PTS-STARTPTS`,
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', output]);
}

async function snapshotAudio(source, start, duration, output) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-i', source,
    '-t', String(duration), '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', output]);
}

function localActions(data, start, duration) {
  return { viewport: data.viewport || { width: 1920, height: 1080 },
    actions: (data.actions || []).filter(action => Number.isFinite(action.t_sec) && action.t_sec >= start && action.t_sec < start + duration)
      .map(action => ({ ...action, t_sec: action.t_sec - start })) };
}

async function inputIdentity(scene, motionId) {
  const result = { mode: scene.mode };
  if (scene.mode === 'demo_ui') result.video = await fileHash(scene.source_video);
  else if (scene.mode === 'brag_hyperframes') result.composition = await treeHash(scene.composition_dir);
  else if (scene.mode === 'remotion') {
    result.renderer = motionId;
    result.motion = motionProps(scene.motion);
    if (scene.image_path) {
      if (result.motion.template !== 'title') throw new Error('Only a motion title accepts image_path');
      result.image = await fileHash(scene.image_path);
    }
  }
  else if (scene.image_path) result.image = await fileHash(scene.image_path);
  else if (scene.html_path) result.html_assets = await treeHash(path.dirname(await safePath(scene.html_path, { mustExist: true })));
  else throw new Error('A synthetic scene needs image_path or html_path');
  result.assets = [];
  for (const asset of scene.asset_paths || []) {
    const item = await safePath(asset, { mustExist: false });
    const stat = await fs.stat(item);
    result.assets.push([asset, stat.isDirectory() ? await treeHash(item) : await fileHash(item)]);
  }
  return result;
}

async function seedScenes(request, directory, globals, dependencies, cache) {
  const inputs = new ArtifactCache(directory, { folder: '.scene-inputs' });
  const defaultTiming = await optionalJson(path.join(directory, 'timings.json'));
  const timing = request.timings_json ? await readJson(request.timings_json) : defaultTiming;
  const speech = await optionalJson(path.join(directory, '.tts-state.json'));
  const recording = await optionalJson(path.join(directory, 'capture-result.json'));
  if ((recording?.timings_signature || recording?.timings_sha256) && request.source_video && timing && recording.raw_video === await safePath(request.source_video)) {
    const timingPath = request.timings_json || path.join(directory, 'timings.json');
    const matches = recording.timings_signature ? recording.timings_signature === timingSignature(timing) : recording.timings_sha256 === await fileHash(timingPath);
    if (!matches || (recording.word_signature && recording.word_signature !== wordSignature(timing))) {
      throw new Error('Capture and narration timings differ: recapture the UI, or patch individual scenes');
    }
  }
  const definitions = request.scenes || (globals.mode === 'brag_hyperframes' ? [{ id: 'main' }] :
    (timing?.scenes?.length ? timing.scenes.map(item => ({ id: item.id })) : [{ id: 'main' }]));
  if (!definitions.length) throw new Error('At least one render scene is required');
  const actions = request.actions_json ? await readJson(request.actions_json) : { actions: [] };
  let sequentialStart = 0;
  const hashes = new Map();
  const hash = filename => { if (!hashes.has(filename)) hashes.set(filename, fileHash(filename)); return hashes.get(filename); };
  const narrationMatchesSpeech = !request.narration_audio || (speech?.narration?.sha256 &&
    await hash(await safePath(request.narration_audio, { mustExist: true })) === speech.narration.sha256);
  if (request.narration_audio && timing?.scenes?.length && definitions.length > 1 && !narrationMatchesSpeech) {
    const actual = await dependencies.probe(await safePath(request.narration_audio, { mustExist: true }));
    if (Math.abs(actual.duration - timing.total_duration_sec) > .05) throw new Error('Full narration duration does not match scene timings');
  }
  const result = [];
  for (let index = 0; index < definitions.length; index++) {
    const definition = definitions[index];
    const id = definition.id || timing?.scenes?.[index]?.id || `scene-${index + 1}`;
    slug(id);
    const timed = timing?.scenes?.find(item => item.id === id);
    const scene = { ...definition, id, mode: definition.mode || globals.mode };
    scene.subtitle_text = definition.subtitle_text ?? timed?.subtitle_text ?? '';
    if (!scene.silent && timed?.words && (request.timings_json || (!definition.narration_audio && narrationMatchesSpeech))) {
      scene.words = timed.words;
    }
    if (definition.silent) {
      if (definition.narration_audio || request.narration_audio) throw new Error('Silent scenes cannot include narration_audio');
      checkSilentDuration(scene.duration_sec);
    } else if (definition.narration_audio) scene.narration_audio = await safePath(definition.narration_audio, { mustExist: true });
    else if (timed && narrationMatchesSpeech && speech?.artifacts && Object.hasOwn(speech.artifacts, id)) scene.narration_audio = await safePath(speech.artifacts[id].file, { mustExist: true });
    else {
      if (!request.narration_audio) throw new Error(`Scene ${id} requires narration_audio or a successful tts_generate result`);
      const whole = await safePath(request.narration_audio, { mustExist: true });
      if (definitions.length === 1 && !timed) scene.narration_audio = whole;
      else {
        const duration = timed?.duration_sec ?? definition.duration_sec;
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('Splitting narration requires timings or per-scene duration_sec');
        const start = timed?.start_sec ?? sequentialStart;
        const key = cacheKey({ kind: 'source-audio-v1', hash: await hash(whole), start, duration });
        const snapshot = await inputs.obtain('sources', key, 'wav', async output => {
          await dependencies.snapshotAudio(whole, start, duration, output);
          return { duration: (await dependencies.probe(output)).duration };
        });
        scene.narration_audio = snapshot.file;
      }
    }
    const voice = scene.silent ? { duration: scene.duration_sec } : await dependencies.probe(scene.narration_audio);
    const sourceStart = definition.source_start_sec ?? timed?.start_sec ?? sequentialStart;
    const interval = timed ? timed.duration_sec + (timed.pause_after_sec || 0) : (definition.duration_sec || voice.duration);
    if (scene.mode === 'demo_ui') {
      const source = definition.source_video || request.source_video;
      if (!source) throw new Error(`Scene ${id} requires source_video`);
      if (definition.source_video && definition.source_start_sec === undefined) scene.source_video = await safePath(source, { mustExist: true });
      else if (definitions.length === 1 && !timed) scene.source_video = await safePath(source, { mustExist: true });
      else {
        const whole = await safePath(source, { mustExist: true });
        const key = cacheKey({ kind: 'source-video-v1', hash: await hash(whole), start: sourceStart, duration: interval, fps: globals.fps });
        const snapshot = await inputs.obtain('sources', key, 'mp4', async output => {
          await dependencies.snapshotVideo(whole, sourceStart, interval, output, globals.fps);
          return { duration: (await dependencies.probe(output)).duration };
        });
        scene.source_video = snapshot.file;
      }
    } else if (scene.mode === 'brag_hyperframes') scene.composition_dir = definition.composition_dir || request.composition_dir;
    if (definition.actions_json) scene.actions = await readJson(definition.actions_json);
    else scene.actions = localActions(actions, sourceStart, interval);
    delete scene.actions_json;
    delete scene.source_start_sec;
    sequentialStart += interval;
    result.push(scene);
  }
  return mergeScenes(null, result, null);
}

function checkSilentDuration(duration) {
  if (!Number.isFinite(duration) || duration < 1 / 24000 || duration > 600) {
    throw new Error('Silent scenes require a positive duration_sec of at most 600 seconds');
  }
}

async function silentTrack(directory, duration) {
  checkSilentDuration(duration);
  const samples = Math.ceil(duration * 24000 - 1e-7);
  const key = cacheKey({ kind: 'silence-v1', samples });
  const artifact = await new ArtifactCache(directory).obtain('silence', key, 'wav', async output => {
    await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-n', '-f', 'lavfi',
      '-i', 'anullsrc=r=24000:cl=mono', '-af', 'atrim=end_sample=' + samples, '-c:a', 'pcm_s16le', output]);
    return { samples };
  });
  return artifact.file;
}

async function validateScenes(scenes, dependencies, directory, globals) {
  const result = [];
  const motionId = scenes.some(s => s.mode === 'remotion') ? await dependencies.motionVersion() : null;
  for (const definition of scenes) {
    const scene = { ...definition };
    if (!['demo_ui', 'slides_video', 'brag_hyperframes', 'remotion'].includes(scene.mode)) throw new Error(`Invalid mode for scene ${scene.id}`);
    if (scene.layout !== undefined && !['window', 'full'].includes(scene.layout)) throw new Error('Invalid scene layout');
    if (!['auto', 'smart', 'off'].includes(scene.camera ?? globals.camera)) throw new Error('Invalid scene camera');
    if (!['plain', 'words'].includes(scene.caption_style ?? globals.caption_style)) throw new Error('Invalid scene caption_style');
    if (scene.silent) {
      if (scene.narration_audio) throw new Error('Silent scenes cannot include narration_audio');
      scene.narration_audio = await dependencies.silentTrack(directory, scene.duration_sec);
    }
    for (const field of ['narration_audio', 'source_video', 'image_path', 'html_path']) if (scene[field]) scene[field] = await safePath(scene[field], { mustExist: true });
    if (!scene.narration_audio) throw new Error(`Missing narration_audio for scene ${scene.id}`);
    if (scene.composition_dir) scene.composition_dir = await safePath(scene.composition_dir, { mustExist: true, directory: true });
    if (scene.actions_json) { scene.actions = await readJson(scene.actions_json); delete scene.actions_json; }
    const audio = await dependencies.probe(scene.narration_audio);
    if (!Number.isFinite(audio.duration) || audio.duration <= 0 || audio.duration > 600) throw new Error('Each scene audio must be between 0 and 600 seconds');
    if (scene.mode === 'remotion' && scene.motion?.template === 'flow' &&
        scene.motion.items?.some(item => item?.at_sec >= audio.duration)) {
      throw new Error('Flow cue outside narration in scene ' + scene.id);
    }
    if (scene.source_start_sec !== undefined) {
      if (scene.mode !== 'demo_ui' || !Number.isFinite(scene.source_start_sec) || scene.source_start_sec < 0 || scene.source_start_sec > 3600) throw new Error('Invalid scene source_start_sec');
      const duration = scene.duration_sec || audio.duration;
      const inputs = new ArtifactCache(directory, { folder: '.scene-inputs' });
      const source = scene.source_video;
      const key = cacheKey({ kind: 'source-video-v1', hash: await fileHash(source), start: scene.source_start_sec, duration, fps: globals.fps });
      const snapshot = await inputs.obtain('sources', key, 'mp4', async output => {
        await dependencies.snapshotVideo(source, scene.source_start_sec, duration, output, globals.fps);
        return { duration: (await dependencies.probe(output)).duration };
      });
      scene.source_video = snapshot.file;
      delete scene.source_start_sec;
    }
    result.push({ definition: scene, duration: audio.duration, audio_sha256: await fileHash(scene.narration_audio), input: await inputIdentity(scene, motionId) });
  }
  return result;
}

function videoMetadata(info, frames, fps) {
  const stream = info.streams.find(item => item.codec_type === 'video');
  if (!stream || stream.codec_name !== 'h264' || stream.width !== 1920 || stream.height !== 1080 ||
    Number(stream.nb_frames) !== frames || Math.abs(info.duration - frames / fps) > 0.08) throw new Error('Scene has incompatible video parameters or frame count');
  return { frames, fps, duration: frames / fps, codec: 'h264', width: 1920, height: 1080 };
}

async function assemble(segments, narration, totalDuration, output) {
  const list = await safePath(`${output}.ffconcat`);
  await fs.writeFile(list, 'ffconcat version 1.0\n' + segments.map(item => `file '${item.file.replaceAll("'", "'\\''")}'\n`).join(''));
  try {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list,
      '-i', narration, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-t', String(totalDuration), '-video_track_timescale', '90000', '-movflags', '+faststart', output]);
  } finally { await fs.unlink(list).catch(() => {}); }
}

export async function renderIncremental(request, directory, overrides = {}) {
  directory = await safePath(directory, { mustExist: true, directory: true });
  const dependencies = { run, probe, snapshotVideo, snapshotAudio, join: joinNarration,
    renderScene: compose, chooseEncoder, engineIdentity, assemble, motionVersion, silentTrack, mixEffects, ...overrides };
  const previous = await optionalJson(path.join(directory, '.render-state.json'));
  const reference = request.timings_json ? await readJson(request.timings_json) : await optionalJson(path.join(directory, 'timings.json'));
  const inferred = !previous || request.sync_tts ? { ...(reference?.fps ? { fps: reference.fps } : {}),
    ...(reference?.pause_ms !== undefined ? { pause_ms: reference.pause_ms } : {}) } : {};
  if (!previous && !reference && request.mode === 'slides_video' && request.narration_audio && request.scenes?.every(scene => !scene.narration_audio)) inferred.pause_ms = 0;
  const globals = { ...DEFAULTS, ...previous?.globals, ...inferred,
    ...Object.fromEntries(STYLE_KEYS.filter(key => request[key] !== undefined).map(key => [key, request[key]])) };
  if (![30, 60].includes(globals.fps)) throw new Error('fps must be 30 or 60');
  if (globals.layout !== undefined && !['full', 'window'].includes(globals.layout)) throw new Error('Invalid layout');
  if (!Number.isFinite(globals.pause_ms) || globals.pause_ms < 0 || globals.pause_ms > 2000) throw new Error('Invalid pause_ms');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\.mp4$/.test(globals.output_name)) throw new Error('Invalid output_name');
  const cache = new ArtifactCache(directory);
  let definitions;
  if (!previous || request.scenes || request.source_video || request.composition_dir) {
    if (request.scene_updates) throw new Error('scene_updates requires a prior render and cannot replace the whole source');
    definitions = await seedScenes(request, directory, globals, dependencies, cache);
  } else {
    definitions = previous.scenes;
    if (request.sync_tts) {
      const speech = await optionalJson(path.join(directory, '.tts-state.json'));
      if (!speech || canonicalIds(speech.scenes) !== canonicalIds(definitions)) throw new Error('TTS scene order changed: supply a full render scenes list');
      definitions = definitions.map(scene => ({ ...scene, silent: false, narration_audio: speech.artifacts[scene.id].file,
        subtitle_text: speech.scenes.find(item => item.id === scene.id).subtitle_text,
        captions_srt: undefined, subtitles_srt: undefined }));
    }
    definitions = mergeScenes(definitions, null, request.scene_updates);
    for (const update of request.scene_updates || []) {
      const scene = definitions.find(item => item.id === update.id);
      if (update.silent && !update.narration_audio) delete scene.narration_audio;
      if (update.narration_audio && !update.silent) scene.silent = false;
      if (update.narration_audio || update.silent) delete scene.words;
    }
    if (request.narration_audio || request.actions_json) {
      if (definitions.length !== 1) throw new Error('Patch multi-scene narration/actions with per-scene fields or sync_tts; full recordings require full sources');
      definitions = definitions.map(scene => ({ ...scene,
        ...(request.narration_audio ? { silent: false, narration_audio: request.narration_audio, words: undefined } : {}),
        ...(request.actions_json ? { actions_json: request.actions_json } : {}) }));
    }
    for (const update of request.scene_updates || []) if (update.subtitle_text !== undefined && !update.subtitles_srt) {
      const scene = definitions.find(item => item.id === update.id); delete scene.captions_srt; delete scene.subtitles_srt;
    }
    if (request.sync_tts || request.timings_json) {
      for (const scene of definitions) {
        const override = request.narration_audio || request.scene_updates?.some(item => item.id === scene.id && item.narration_audio);
        const timed = reference?.scenes?.find(item => item.id === scene.id);
        scene.words = scene.silent || (override && !request.timings_json) ? undefined : timed?.words;
      }
    }
  }
  const scenes = await validateScenes(definitions, dependencies, directory, globals);
  const timing = buildTimings(scenes.map(item => item.definition), scenes.map(item => item.duration), globals.pause_ms, globals.fps);
  const external = request.subtitles_srt ? parseSrt(await fs.readFile(await safePath(request.subtitles_srt, { mustExist: true }), 'utf8')) : null;
  for (const [index, scene] of scenes.entries()) {
    scene.effects = await normalizeEffects(scene.definition.effects, timing.scenes[index].interval_sec);
    if (external) scene.definition.captions_srt = sliceCaptions(external, timing.scenes[index].start_sec, timing.scenes[index].interval_sec);
    else if (scene.definition.subtitles_srt) scene.definition.captions_srt = await fs.readFile(await safePath(scene.definition.subtitles_srt, { mustExist: true }), 'utf8');
    scene.captions = scene.definition.captions_srt ?? (scene.definition.subtitle_text?.trim() ? buildTimings([scene.definition], [scene.duration], 0).srt : '');
    const cues = parseSrt(scene.captions);
    if (scene.definition.words?.length) timing.scenes[index].words = scene.definition.words;
    if (globals.burn_subtitles && cues.length && !scene.definition.silent &&
        (scene.definition.caption_style ?? globals.caption_style) === 'words') {
      const { ass, srt } = wordCaptions(cues, scene.definition.words, scene.duration, scene.definition.actions, {
        intro_text: index === 0 && globals.intro_text, outro_text: index === scenes.length - 1 && globals.outro_text });
      scene.captions_ass = ass;
      scene.captions = srt;
    }
  }
  if (timing.total_duration_sec > 3600) throw new Error('Maximum timeline duration is one hour');
  const force = new Set(request.force_scene_ids || []);
  for (const id of force) if (!definitions.some(scene => scene.id === id)) throw new Error(`Unknown forced scene ${id}`);
  const identity = await dependencies.engineIdentity();
  let encoder = await dependencies.chooseEncoder(), fallbackReason = null;
  const work = await safePath(path.join(directory, '.render', 'work'));
  await fs.mkdir(work, { recursive: true });
  async function renderAll(selectedEncoder) {
    const segments = [], generated = [], reused = [];
    for (let index = 0; index < scenes.length; index++) {
      const scene = scenes[index], details = timing.scenes[index];
      const layout = scene.definition.layout ?? globals.layout ?? (scene.definition.mode === 'remotion' ? 'full' : 'window');
      const camera = scene.definition.camera ?? globals.camera;
      const zoom = camera === 'smart' || (camera === 'auto' && globals.zoom_on_clicks);
      const style = { layout, fps: globals.fps, brand_bg: globals.brand_bg, camera, zoom_on_clicks: zoom,
        captions_ass: scene.captions_ass,
        intro_text: index === 0 ? (globals.intro_text || '') : '', outro_text: index === scenes.length - 1 ? (globals.outro_text || '') : '',
        captions: globals.burn_subtitles ? scene.captions : null };
      const key = cacheKey({ pipeline: 'scene-render-v1', engine: identity, encoder: selectedEncoder, input: scene.input,
        actions: zoom ? scene.definition.actions || { actions: [] } : null, frames: details.frame_count, style });
      const artifact = await cache.obtain('segments', key, 'mp4', async output => {
        const sceneWork = await safePath(path.join(work, key));
        await fs.mkdir(sceneWork, { recursive: true });
        const actionsFile = await atomicJson(path.join(sceneWork, 'actions.json'), scene.definition.actions || { actions: [] });
        const subtitles = await safePath(path.join(sceneWork, 'captions.srt'));
        await fs.writeFile(subtitles, scene.captions);
        await dependencies.renderScene({ ...globals, ...style, mode: scene.definition.mode, motion: scene.definition.motion,
          source_video: scene.definition.source_video, composition_dir: scene.definition.composition_dir,
          scenes: [{ image_path: scene.definition.image_path, html_path: scene.definition.html_path, duration_sec: details.frame_count / globals.fps }],
          narration_audio: scene.definition.narration_audio, subtitles_srt: subtitles, actions_json: actionsFile,
          burn_subtitles: globals.burn_subtitles && Boolean(scene.captions.trim()),
          output_path: output, work_dir: sceneWork, video_only: true, frame_count: details.frame_count,
          encoder: selectedEncoder, allow_fallback: false, write_result: false });
        return videoMetadata(await dependencies.probe(output), details.frame_count, globals.fps);
      }, { reuse: request.reuse_cache !== false && !force.has(scene.definition.id),
        validate: value => value?.frames === details.frame_count && value?.fps === globals.fps });
      segments.push({ ...artifact, id: scene.definition.id, frames: details.frame_count });
      (artifact.reused ? reused : generated).push(scene.definition.id);
    }
    return { segments, generated, reused };
  }
  let rendered;
  try { rendered = await renderAll(encoder); }
  catch (error) {
    if (encoder !== 'h264_nvenc') throw error;
    fallbackReason = error.message.slice(0, 500); encoder = 'libx264'; rendered = await renderAll(encoder);
  }
  // Effect changes invalidate only the relevant mix and the final mux.
  const tracks = [];
  for (const [index, scene] of scenes.entries()) {
    const duration = timing.scenes[index].interval_sec;
    if (!scene.effects.length) {
      tracks.push({ file: scene.definition.narration_audio, sha256: scene.audio_sha256 });
      continue;
    }
    const key = cacheKey({ pipeline: 'mix-v1', voice: scene.audio_sha256, effects: scene.effects, duration,
      mixer: createHash('sha256').update(await fs.readFile(new URL('effects.mjs', import.meta.url))).digest('hex') });
    tracks.push(await cache.obtain('mixes', key, 'wav', async output => {
      await dependencies.mixEffects({ narration: scene.definition.narration_audio, effects: scene.effects, duration, output });
      return { duration };
    }, { reuse: request.reuse_cache !== false }));
  }
  const narrationKey = cacheKey({ pipeline: 'narration-v1', scenes: tracks.map((track, index) => [track.sha256, timing.scenes[index].frame_count]), fps: globals.fps });
  const narration = await cache.obtain('narration', narrationKey, 'wav', async output => {
    await dependencies.join(tracks.map(track => track.file), timing, output);
    const actual = await dependencies.probe(output);
    if (Math.abs(actual.duration - timing.total_duration_sec) > 1 / 24000 + 1e-6) throw new Error('Assembled narration duration is invalid');
    return { duration: actual.duration };
  }, { reuse: request.reuse_cache !== false, validate: value => Number.isFinite(value?.duration) && Math.abs(value.duration - timing.total_duration_sec) < 1 / 24000 + 1e-6 });
  const assemblyKey = cacheKey({ pipeline: 'mux-v1', engine: identity,
    video: rendered.segments.map(item => item.sha256), audio: narration.sha256 });
  const totalFrames = timing.scenes.reduce((sum, scene) => sum + scene.frame_count, 0);
  const final = await cache.obtain('assemblies', assemblyKey, 'mp4', async output => {
    await dependencies.assemble(rendered.segments, narration.file, timing.total_duration_sec, output);
    const info = await dependencies.probe(output);
    videoMetadata(info, totalFrames, globals.fps);
    if (!info.streams.some(item => item.codec_type === 'audio')) throw new Error('Final video is missing audio');
    return { duration: timing.total_duration_sec, frames: totalFrames };
  }, { reuse: request.reuse_cache !== false, validate: value => value?.frames === totalFrames && value?.duration === timing.total_duration_sec });
  const output = await safePath(path.join(directory, globals.output_name));
  await copyIfChanged(final.file, output);
  const subtitlePath = await safePath(path.join(directory, 'render-subtitles.srt'));
  await fs.writeFile(subtitlePath, serializeSrt(scenes.flatMap((scene, index) => parseSrt(scene.captions).map(cue => ({ ...cue,
    start: cue.start + timing.scenes[index].start_sec, end: cue.end + timing.scenes[index].start_sec })))));
  const timingPath = await atomicJson(path.join(directory, 'render-timings.json'), { ...timing, srt: undefined });
  const savedScenes = scenes.map(({ definition }) => {
    const saved = { ...definition };
    if (saved.silent) delete saved.narration_audio;
    return saved;
  });
  await atomicJson(path.join(directory, '.render-state.json'), { version: 1, globals, scenes: savedScenes });
  const result = { file_path: output, sha256: final.sha256, size_bytes: (await fs.stat(output)).size, duration_sec: timing.total_duration_sec,
    codec: encoder, width: 1920, height: 1080, fps: globals.fps, frame_count: totalFrames,
    rendered_scene_ids: rendered.generated, reused_scene_ids: rendered.reused, assembly_reused: final.reused,
    narration_audio: narration.file, subtitles_srt: subtitlePath, timings_json: timingPath,
    scene_segments: rendered.segments.map(item => ({ id: item.id, file_path: item.file, sha256: item.sha256, frame_count: item.frames })),
    ...(fallbackReason ? { encoder_fallback: fallbackReason } : {}) };
  await atomicJson(path.join(directory, 'render-result.json'), result);
  return result;
}

const canonicalIds = scenes => JSON.stringify(scenes.map(scene => scene.id));

if (isMain(import.meta.url)) {
  const plan = await readJson(process.argv[2]);
  renderIncremental(plan, plan.project_dir).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error.stack); process.exitCode = 1; });
}
