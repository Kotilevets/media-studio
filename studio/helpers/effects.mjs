import { safePath, run } from './common.mjs';
import { fileHash } from './artifact-cache.mjs';

const RATE = 24000;

// The scene interval includes up to two seconds of pause and one frame of padding.
function samples(duration) {
  if (!Number.isFinite(duration) || duration > 603 || Math.round(duration * RATE) < 1) {
    throw new Error('Invalid scene duration for sound effects');
  }
  return Math.round(duration * RATE);
}

export async function normalizeEffects(effects = [], duration) {
  const length = samples(duration);
  if (!Array.isArray(effects) || effects.length > 8) throw new Error('Expected at most 8 sound effects per scene');
  const result = [];
  for (const effect of effects) {
    if (!effect || typeof effect !== 'object' || Array.isArray(effect)) throw new Error('Invalid sound effect');
    const { at_sec = 0, gain = 0.3 } = effect;
    if (!Number.isFinite(at_sec) || at_sec < 0 || Math.round(at_sec * RATE) >= length) {
      throw new Error('Sound effect at_sec must fall within the scene');
    }
    if (!Number.isFinite(gain) || gain < 0 || gain > 1) throw new Error('Sound effect gain must be between 0 and 1');
    const path = await safePath(effect.path, { mustExist: true });
    if (!/\.(wav|mp3|ogg|flac)$/i.test(path)) throw new Error('Expected a local WAV, MP3, OGG or FLAC sound effect');
    result.push({ path, at_sec, gain, sha256: await fileHash(path) });
  }
  return result;
}

// Called inside the render helper's existing GPU lease. The output is a fresh
// cache file, never the TTS recording or a source effect.
export async function mixEffects({ narration, effects, duration, output }) {
  const length = samples(duration);
  const voice = await safePath(narration, { mustExist: true });
  const target = await safePath(output);
  const cues = await normalizeEffects(effects, duration);
  const format = 'aresample=24000,aformat=sample_fmts=fltp:channel_layouts=mono,asetpts=N/SR/TB';
  const fit = `apad=whole_len=${length},atrim=end_sample=${length}`;
  const graph = [`[0:a:0]${format},${fit}[voice]`];
  const labels = ['[voice]'];
  for (const [index, cue] of cues.entries()) {
    if (effects[index].sha256 && effects[index].sha256 !== cue.sha256) {
      throw new Error('Sound effect changed during rendering; retry');
    }
    const delay = Math.round(cue.at_sec * RATE), label = `[sfx${index}]`;
    graph.push(`[${index + 1}:a:0]${format},atrim=end_sample=${length - delay},volume=${cue.gain},adelay=${delay}S${label}`);
    labels.push(label);
  }
  // Keep the voice at unity regardless of the number or length of cues.
  // Compensate limiter lookahead so clicks stay on their designated sample.
  graph.push(`${labels.join('')}amix=inputs=${labels.length}:duration=first:normalize=0,` +
    `alimiter=limit=0.88:level=0:latency=1,${fit},asetpts=N/SR/TB[out]`);
  const inputs = [voice, ...cues.map(cue => cue.path)];
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-n',
    ...inputs.flatMap((file, i) => ['-protocol_whitelist', 'file', '-format_whitelist',
      i === 0 ? 'wav,mp3,ogg,flac,aac,mov,mp4,m4a,3gp,3g2,mj2' : 'wav,mp3,ogg,flac', '-i', file]),
    '-filter_complex', graph.join(';'), '-map', '[out]', '-ac', '1', '-ar', String(RATE),
    '-c:a', 'pcm_s16le', '-f', 'wav', target]);
}
