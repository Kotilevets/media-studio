import { srtTime } from './common.mjs';

function seconds(text) {
  const match = text.match(/^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})$/);
  if (!match || Number(match[2]) > 59 || Number(match[3]) > 59) throw new Error('Invalid SRT timestamp');
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

export function parseSrt(text) {
  const clean = String(text).replace(/^\uFEFF/, '').replaceAll('\r', '').trim();
  if (!clean) return [];
  return clean.split(/\n\s*\n/).map(block => {
    const lines = block.split('\n');
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const time = lines.shift()?.match(/^(\S+)\s+-->\s+(\S+)\s*$/);
    if (!time || !lines.length) throw new Error('Invalid SRT cue');
    const start = seconds(time[1]), end = seconds(time[2]);
    if (end <= start) throw new Error('SRT cue must have a positive duration');
    return { start, end, text: lines.join('\n') };
  });
}

export function serializeSrt(cues) {
  return cues.map((cue, index) => `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`).join('\n');
}

export function sliceCaptions(cues, start, duration) {
  return serializeSrt(cues.filter(cue => cue.start < start + duration && cue.end > start).map(cue => ({
    ...cue, start: Math.max(0, cue.start - start), end: Math.min(duration, cue.end - start),
  })));
}
