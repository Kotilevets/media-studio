import fs from 'node:fs/promises';
import path from 'node:path';
import { optionalJson, atomicJson, fileHash, cacheKey } from './artifact-cache.mjs';
import { safePath } from './common.mjs';

const key = text => String(text).toLowerCase().replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]/gu, '');

// Read the studio's 16- or 24-bit mono PCM, skipping metadata chunks. Active windows
// give the fallback a time base that doesn't count long pauses as speech.
export function speechWindows(bytes) {
  let pos = 12, rate, data, stride;
  while (pos + 8 <= bytes.length) {
    const id = bytes.toString('ascii', pos, pos+4), size = bytes.readUInt32LE(pos+4);
    pos += 8;
    if (id === 'fmt ' && size >= 16 && bytes.readUInt16LE(pos) === 1 &&
        bytes.readUInt16LE(pos+2) === 1 && [16,24].includes(bytes.readUInt16LE(pos+14))) {
      stride = bytes.readUInt16LE(pos+14)/8;
      rate = bytes.readUInt32LE(pos+4);
    }
    if (id === 'data') { data = bytes.subarray(pos, pos+size); break; }
    pos += size + size % 2;
  }
  if (!rate || !data?.length) throw new Error('Alignment requires mono PCM16 or PCM24 WAV');
  const duration = data.length / (stride * rate), frame = stride * Math.max(1, Math.round(rate / 100));
  const levels = [];
  for (let i = 0; i < data.length; i += frame) {
    let sum = 0;
    for (let j=i; j+stride <= Math.min(data.length,i+frame); j+=stride) {
      const sample = data.readIntLE(j,stride) / (stride === 3 ? 256 : 1);
      sum += sample ** 2;
    }
    levels.push(Math.sqrt(stride*sum/frame));
  }
  const threshold = Math.max(16, levels.reduce((a,b) => Math.max(a,b), 0)*0.035);
  const active = levels.flatMap((level,i) => level >= threshold ? [i*frame/(stride*rate)] : []);
  return { duration, active };
}

// Match repeated words in order. Only exact normalized matches become anchors.
// Unmatched stretches (e.g. multi-token English product names) are interpolated.
export function wordTimings(text, {duration, active}, heard = []) {
  const tokens = text.trim().split(/\s+/u).filter(key);
  if (!tokens.length) return {words:[],alignment:{method:"no-words",matched:0,estimated:0}};
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('No alignable spoken words');
  const ref = tokens.map(key), asr = heard.slice(0, 2000).filter(w => key(w.text) && w.start_sec >= 0 &&
    w.start_sec < duration && w.start_sec < w.end_sec && Number.isFinite(w.end_sec) && w.end_sec <= duration+0.1);
  const hyp = asr.map(w => key(w.text));
  const costs = Array.from({length: ref.length+1}, () => new Uint16Array(hyp.length+1));
  for (let i=ref.length-1; i>=0; i--) for (let j=hyp.length-1; j>=0; j--)
    costs[i][j] = ref[i] === hyp[j] ? 1 + costs[i+1][j+1] : Math.max(costs[i+1][j], costs[i][j+1]);
  const anchors = new Map();
  let last = 0;
  for (let i=0,j=0; i<ref.length && j<hyp.length;) {
    if (ref[i] === hyp[j]) {
      const {start_sec, end_sec} = asr[j];
      if (Number.isFinite(start_sec) && start_sec >= last && (start_sec > last || anchors.has(i-1) || i === 0) &&
          (i === ref.length-1 || end_sec < duration)) {
        last = Math.min(end_sec, duration);
        anchors.set(i, {text:tokens[i], start_sec, end_sec:last});
      }
      i++; j++;
    } else if (costs[i+1][j] > costs[i][j+1]) i++;
    else j++;
  }
  const words = [];
  for (let i=0; i<tokens.length;) {
    if (anchors.has(i)) { words.push(anchors.get(i++)); continue; }
    let next=i+1;
    while (next<tokens.length && !anchors.has(next)) next++;
    const left = words.at(-1)?.end_sec || 0, right = anchors.get(next)?.start_sec ?? duration;
    const windows = active.filter(t => t>=left && t+0.01<=right);
    const weights = ref.slice(i,next).map(w => Math.sqrt(w.length));
    const total = weights.reduce((a,b)=>a+b,0);
    let cumulative=0;
    const dense = windows.length * Math.min(...weights) >= 1.01 * total;
    for (const weight of weights) {
      const from=cumulative/total, to=(cumulative+=weight)/total;
      const start_sec = dense ? windows[Math.floor(from*windows.length)] : left+(right-left)*from;
      const end_sec = dense ? Math.min(right, windows[Math.floor(to*windows.length)-1]+0.01) : left+(right-left)*to;
      words.push({text:tokens[i++], start_sec:Math.max(words.at(-1)?.end_sec||0,start_sec), end_sec});
    }
  }
  return { words, alignment: { method: anchors.size ? 'whisper+script' : 'estimated-energy',
    matched:anchors.size, estimated:tokens.length-anchors.size, active_frames:active.length } };
}

export async function alignWords({scene,projectDir,wavPath}, mode = 'auto') {
  if (mode === 'off') return {};
  const file = await safePath(wavPath,{mustExist:true});
  const cache = path.join(projectDir,'.cache','alignment',cacheKey({v:1,sha:await fileHash(file),text:scene.tts_text})+'.json');
  if (mode !== 'energy') {
    const saved = await optionalJson(cache);
    if (saved?.alignment?.method === 'whisper+script') return saved;
  }
  let heard = [];
  if (mode !== 'energy') {
    try {
      const { bridgeAlign } = await import('./voice-routing.mjs');
      heard = await bridgeAlign(file);
    } catch (error) {
      if (mode === 'whisper') throw error;
    }
  }
  const result = wordTimings(scene.tts_text, speechWindows(await fs.readFile(file)), heard);
  if (result.alignment.matched) await atomicJson(cache,result);
  else if (mode === 'whisper') throw new Error('Whisper did not match any words in scene '+scene.id);
  return result;
}
