import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WORKSPACE, safePath, slug, sleep } from './common.mjs';
import { atomicJson, cacheKey, fileHash, optionalJson } from './artifact-cache.mjs';

const profiles = { neutral: 350, lecture: 500, demo: 220, expressive: 650 };
const models = {
  'f5-v002': ['igor-v002-f5-01', 'epoch-025', 'evaluation-v002-final'],
  'f5-v003': ['igor-v003-low', 'epoch-020', 'evaluation-v003'],
};

function seed(value) {
  if (!Number.isInteger(value) || value < 0 || value >= 2 ** 32) throw new Error('Use an unsigned 32-bit seed');
  return value;
}

export function voiceSettings(previous, request) {
  const settings = { voice: 'speaker', language: 'Russian', provider: 'auto', pause_ms: 350, fps: 30,
    engine: 'auto', voice_profile: 'neutral', glossary: {}, voice_job: null, seed: null, alignment_mode: 'auto', ...previous };
  if (request.engine && request.engine !== settings.engine) {
    settings.voice_job = null;
    settings.seed = null;
  }
  if (request.voice_job != null && request.voice_job !== settings.voice_job) settings.seed = null;
  if (request.voice_profile !== undefined) settings.pause_ms = profiles[request.voice_profile];
  for (const key of Object.keys(settings)) if (request[key] !== undefined) settings[key] = request[key];
  if (!Object.hasOwn(profiles, settings.voice_profile)) throw new Error('Unknown voice_profile');
  if (settings.seed != null) seed(settings.seed);
  if (settings.voice_job != null) slug(settings.voice_job);
  if (Object.hasOwn(models, settings.engine)) {
    if (!['auto', 'local'].includes(settings.provider) || settings.language !== 'Russian' || settings.voice !== 'speaker') {
      throw new Error('F5 requires local Russian narration with the fixed speaker');
    }
  } else if (!['auto', 'qwen'].includes(settings.engine) || settings.voice_job != null || settings.seed != null) {
    throw new Error('Select f5-v002 or f5-v003 for Voice Lab jobs and seeds');
  }
  return settings;
}

// Match the longest literal term once. Pronunciations must never rewrite subtitles
// or feed back into a later substitution in the same glossary.
export function applyGlossary(scenes, glossary) {
  const terms = Object.keys(glossary).sort((a, b) => b.length - a.length);
  if (!terms.length) return scenes;
  if (terms.length > 200 || terms.some(term => !term.trim() || term.length > 128 ||
      typeof glossary[term] !== 'string' || !glossary[term].trim() || glossary[term].length > 256)) {
    throw new Error('Invalid pronunciation glossary');
  }
  const pattern = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const match = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`, 'gu');
  return scenes.map(scene => {
    const text = scene.tts_text.replace(match, term => glossary[term]);
    if (text.length > 2000) throw new Error(`Expanded tts_text exceeds 2000 characters for ${scene.id}`);
    return { ...scene, tts_text: text };
  });
}

async function local(...parts) {
  const filename = await safePath(path.join('voice-lab', ...parts), { mustExist: true });
  const relative = path.relative(await fs.realpath(WORKSPACE), await fs.realpath(filename));
  if (relative !== path.relative(WORKSPACE, filename)) throw new Error('Voice Lab symlinks are not allowed');
  return filename;
}

const json = async (...parts) => optionalJson(await local(...parts));

async function modelIdentity(engine) {
  const [run, epoch, evaluation] = models[engine];
  const checkpoint = `${run}.${epoch}`, filename = `${epoch}.safetensors`;
  const manifest = await json('runs', run, 'manifest.json');
  const hashes = await json('runs', run, 'exports-sha.json');
  const report = await json(evaluation, 'report.json');
  const chosen = report.checkpoints?.[checkpoint];
  if (manifest.track !== 'f5' || manifest.run_id !== run || manifest.status !== 'trained' ||
      !manifest.checkpoints.includes(filename) || report.laptop_attested !== true ||
      report.selected !== checkpoint || chosen?.engine !== 'f5' || chosen.status !== 'PASS' ||
      await fileHash(await local('runs', run, 'manifest.json')) !== hashes['manifest.json']?.[1]) {
    throw new Error('Voice Lab requires a trained, locally evaluated and passing checkpoint');
  }
  const identity = {
    weights_sha256: hashes[`models/${filename}`]?.[1], vocab_sha256: hashes['vocab.txt']?.[1],
    reference_sha256: manifest.reference['reference.wav'], ref_text_sha256: manifest.reference['reference.f5.txt'],
  };
  if (!Object.values(identity).every(value => /^[a-f0-9]{64}$/.test(value))) throw new Error('Missing F5 identity hashes');
  return { ...identity, engine: 'f5', checkpoint, f5_timing: 'extended', f5_steps: 32, reference_id: null };
}

function verify(meta, identity, id, expectedSeed, runId) {
  const actual = { f5_steps: 32, reference_id: null, ...meta };
  if (Object.entries(identity).some(([key, value]) => actual[key] !== value) ||
      meta.id !== id || meta.seed !== expectedSeed || !runId || meta.run_id !== runId ||
      meta.device !== 'cuda:0' || meta.dtype !== 'bf16' || meta.sample_rate !== 48000 ||
      !Number.isFinite(meta.lufs) || Math.abs(meta.lufs + 16) > 0.20001 ||
      !Number.isFinite(meta.true_peak_dbtp) || meta.true_peak_dbtp > -1 ||
      !Number.isFinite(meta.duration_sec) || meta.duration_sec <= 0 || meta.duration_sec > 600 ||
      !/^[a-f0-9]{64}$/.test(meta.wav_sha256)) throw new Error(`Invalid F5 take for ${id}`);
}

function sameSpeech(text, chunks) {
  const normalize = s => s.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase().replaceAll('ё', 'е');
  const spoken = normalize(chunks.join(' ')), wanted = normalize(text);
  if (spoken.replaceAll('+', '') !== wanted.replaceAll('+', '')) return false;
  const words = spoken.split(' ');
  return wanted.split(' ').every((word, i) => !word.includes('+') || word === words[i]);
}

async function selectedTakes(settings, scenes, identity) {
  const folder = ['exports', slug(settings.voice_job)];
  const session = await json(...folder, 'session.json');
  const chosen = await json(...folder, 'slides', 'chosen.json');
  if (session.engine !== 'f5' || session.checkpoint !== identity.checkpoint) throw new Error('Wrong F5 export checkpoint');
  const takes = [];
  for (const scene of scenes) {
    const id = slug(scene.voice_take_id ?? scene.id);
    const expected = seed(scene.seed ?? settings.seed ?? chosen[id]);
    if (expected !== chosen[id] || !session.seeds.includes(expected)) throw new Error(`Unselected F5 seed for ${id}`);
    const meta = await json(...folder, `seed-${expected}`, `${id}.json`);
    verify(meta, identity, id, expected, session.run_id);
    const rows = session.slides.filter(row => row.id === id);
    if (rows.length !== 1 || rows[0].text !== meta.text || cacheKey(rows[0].chunks) !== cacheKey(meta.chunks) ||
        !sameSpeech(scene.tts_text, meta.chunks)) throw new Error(`F5 export does not match tts_text for ${id}`);
    const file = await local(...folder, 'slides', `${id}.wav`);
    if (await fileHash(file) !== meta.wav_sha256) throw new Error(`F5 audio changed for ${id}`);
    takes.push({ id, file, seed: expected, sha256: meta.wav_sha256, duration: meta.duration_sec });
  }
  return takes;
}

export async function speechProvider(settings, scenes, dependencies) {
  if (!Object.hasOwn(models, settings.engine)) {
    if (scenes.some(scene => scene.seed != null || scene.voice_take_id != null)) throw new Error('F5 take options require an F5 engine');
    return { ...await dependencies.providerIdentity(settings), engine: 'qwen' };
  }
  const identity = await modelIdentity(settings.engine);
  if (!settings.voice_job && scenes.some(scene => scene.voice_take_id != null)) throw new Error('Specify voice_job to import selected takes');
  const takes = settings.voice_job ? await selectedTakes(settings, scenes, identity)
    : scenes.map(scene => ({ seed: seed(scene.seed ?? settings.seed ?? 17) }));
  return { provider: 'local', engine: settings.engine, identity, takes };
}

// The worker runs in a separate --network none container. No commands, URLs,
// credentials or caller-selected paths cross the filesystem queue.
async function bridge(payload, consume, wavPath) {
  const root = path.join(WORKSPACE, 'voice-lab', 'bridge');
  const heartbeat = async () => {
    const stat = await local('bridge', 'ready').then(file => fs.stat(file)).catch(() => null);
    if (!stat || Math.abs(Date.now() - stat.mtimeMs) > 15000) {
      throw new Error('Local Voice Lab bridge unavailable. Run python -B -m voice_lab.start_bridge or import a selected voice_job.');
    }
  };
  await heartbeat();
  const id = randomUUID(), folder = await safePath(path.join(root, id));
  await fs.mkdir(folder, { mode: 0o700 });
  try {
    if (wavPath) await fs.copyFile(await safePath(wavPath, { mustExist: true }), path.join(folder, 'input.wav'));
    const deadline = Date.now() + 900000;
    await atomicJson(path.join(folder, 'request.json'), { ...payload, deadline });
    while (Date.now() < deadline) {
      const result = await optionalJson(path.join(folder, 'result.json'));
      if (result) {
        if (result.ok !== true) throw new Error('Local Voice Lab job failed. Check the bridge terminal.');
        return await consume(id, result);
      }
      await sleep(350);
      await heartbeat();
    }
    throw new Error('Local Voice Lab job timed out');
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

export async function bridgeAlign(wavPath) {
  return bridge({ operation: 'align' }, (id, result) => {
    if (!Array.isArray(result.words)) throw new Error('Invalid ASR word timings');
    return result.words;
  }, wavPath);
}

export async function withLiveTakes(provider, missing, dependencies, consume) {
  if (!missing.length) return consume();
  await dependencies.unload();
  const scenes = missing.map(({ scene, take }) => ({ id: scene.id, text: scene.tts_text, seed: take.seed }));
  return bridge({ operation: 'speak', engine: provider.engine, scenes }, async job => {
    for (const { scene, take } of missing) {
      const meta = await json('bridge', job, `take-${scene.id}.json`);
      verify(meta, provider.identity, scene.id, take.seed, job);
      if (meta.text !== scene.tts_text) throw new Error('F5 worker returned the wrong speech text');
      take.file = await local('bridge', job, `take-${scene.id}.wav`);
      take.sha256 = meta.wav_sha256;
      take.duration = meta.duration_sec;
    }
    return consume();
  });
}

export async function saveTake(take, output, probe) {
  await fs.copyFile(take.file, output);
  if (await fileHash(output) !== take.sha256) throw new Error('F5 WAV changed before import');
  const info = await probe(output), stream = info.streams?.[0];
  if (info.streams?.length !== 1 || stream.codec_name !== 'pcm_s24le' || stream.channels !== 1 ||
      Number(stream.sample_rate) !== 48000 || !(Math.abs(info.duration - take.duration) < 1 / 48000)) {
    throw new Error('F5 WAV differs from its mastering report');
  }
  return { duration: take.duration };
}
