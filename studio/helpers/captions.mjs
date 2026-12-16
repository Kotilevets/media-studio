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

const normalize = token => token.toLowerCase().replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]/gu, '');

// Keep the written tokens as the only source of visible text. Match common
// words, then distribute each remaining phrase across its spoken interval.
// E.g. "API" takes the entire interval of "эй пи ай", as does "25" for
// "двадцать пять". Work is bounded even when the two scripts are unrelated.
export function mapCaptionWords(text, words) {
  const tokens = [];
  for (const token of text.trim().split(/\s+/)) {
    // Punctuation gets no separate flash or spoken word index.
    if (tokens.length && !normalize(token)) tokens[tokens.length - 1] += ' ' + token;
    else tokens.push(token);
  }
  const written = tokens.map(normalize), spoken = words.map(word => normalize(word.text));
  const result = [];
  let i = 0, j = 0;
  while (i < tokens.length && j < words.length) {
    let m = tokens.length - i, n = words.length - j;
    if (m > 1 && n > 1 && written[i] && written[i] === spoken[j]) m = n = 1;
    for (let a = 1; a <= Math.min(12, tokens.length - i - 1); a++) {
      for (let b = 1; b <= Math.min(12, words.length - j - 1); b++) {
        if (written[i + a] && written[i + a] === spoken[j + b] && a + b < m + n) {
          m = a;
          n = b;
        }
      }
    }
    for (let k = 0; k < m; k++) {
      const start = k * n / m, end = (k + 1) * n / m;
      const first = words[j + Math.floor(start)], last = words[j + Math.ceil(end) - 1];
      result.push({ text: tokens[i + k],
        start: first.start_sec + (start % 1) * (first.end_sec - first.start_sec),
        end: last.end_sec - (Math.ceil(end) - end) * (last.end_sec - last.start_sec) });
    }
    i += m;
    j += n;
  }
  return result;
}

const ASS_HEADER = [
  '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1920', 'PlayResY: 1080',
  'ScaledBorderAndShadow: yes', 'WrapStyle: 2', '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Words,Inter,50,&H00FFFFFF,&H00FFFFFF,&H001E140D,&H001E140D,-1,0,0,0,100,100,0,0,3,7,0,2,96,96,66,1',
  '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
].join('\n');

function assTime(cs) {
  const two = n => String(n).padStart(2, '0');
  return Math.floor(cs / 360000) + ':' + two(Math.floor(cs / 6000) % 60) + ':' + two(Math.floor(cs / 100) % 60) + '.' + two(cs % 100);
}

function pages(words) {
  const result = [];
  let lines = [[]], chars = 0;
  for (const word of words) {
    const length = [...word.text].length;
    if (length > 32) throw new Error('Shorten subtitle tokens longer than 32 characters for word highlighting');
    if (chars && chars + 1 + length > 32) {
      if (lines.length === 2) { result.push(lines); lines = [[]]; }
      else lines.push([]);
      chars = 0;
    }
    lines.at(-1).push(word);
    chars += length + (chars ? 1 : 0);
    if (/[.!?…]$/u.test(word.text)) { result.push(lines); lines = [[]]; chars = 0; }
  }
  if (chars) result.push(lines);
  // A short final page should carry a phrase instead of a single flashing word.
  for (let i=1; i<result.length; i++) {
    const current=result[i], prev=result[i-1].at(-1);
    if (current.length!==1 || current[0].length>2 || /[.!?…]$/u.test(prev.at(-1).text)) continue;
    while (prev.length>1 && current[0].length<4) {
      const candidate=[prev.at(-1), ...current[0]].map(w=>w.text).join(' ');
      if ([...candidate].length>32) break;
      current[0].unshift(prev.pop());
    }
  }
  return result;
}

// A literal ASS override or \N must never become a control instruction.
const visible = text => text.replaceAll('\\', '＼').replaceAll('{', '｛').replaceAll('}', '｝');

export function wordCaptions(cues, words, duration, actions = {}, plates = {}) {
  if (!words?.length) throw new Error('caption_style words requires scene word timings. Generate narration with word alignment first');
  for (const [index, word] of words.entries()) {
    if (typeof word.text !== 'string' || !Number.isFinite(word.start_sec) || !Number.isFinite(word.end_sec) ||
        word.start_sec < 0 || word.start_sec >= word.end_sec || word.end_sec > duration + .02 ||
        (index && word.start_sec < words[index - 1].end_sec - .001)) throw new Error('Invalid scene word timings for captions');
  }
  const events = [ASS_HEADER], readable = [];
  for (const [index, cue] of cues.entries()) {
    if (index && cues[index - 1].end > cue.start) throw new Error('Overlapping SRT cues cannot use word highlighting');
    const local = words.filter(w => w.end_sec > cue.start && w.start_sec < cue.end);
    if (!local.length) throw new Error('No matching spoken words for SRT cue ' + (index + 1));
    const groups = pages(mapCaptionWords(cue.text, local));
    for (const [part, lines] of groups.entries()) {
      const start = part === 0 ? cue.start : Math.max(cue.start, lines[0][0].start);
      const end = Math.min(cue.end, duration, groups[part + 1]?.[0][0].start ?? Infinity);
      if (end <= start) continue;
      readable.push({ start, end, text: lines.map(line => line.map(w => w.text).join(' ')).join('\n') });
      // Move the entire phrase once if a target is in the lower caption band.
      // Top title plates take priority over automatic placement.
      const occupied = (plates.intro_text && start < 2.2) || (plates.outro_text && end > duration - 2.2);
      const top = !occupied && actions.actions?.some(a => ['click', 'hover', 'highlight'].includes(a.type) &&
        a.t_sec >= start - 1 && a.t_sec < end && a.y + (a.height || 0) / 2 > (actions.viewport?.height || 1080) * .76);
      let cursor = Math.round(start * 100);
      function emit(until, active) {
        const to = Math.round(Math.min(until, end) * 100);
        if (to <= cursor) return;
        const text = lines.map(line => line.map(word => word === active
          ? '{\\1c&H38DFFB&}' + visible(word.text) + '{\\1c&HFFFFFF&}'
          : visible(word.text)).join(' ')).join('\\N');
        events.push('Dialogue: 0,' + assTime(cursor) + ',' + assTime(to) + ',Words,,0,0,0,,' + (top ? '{\\an8}' : '') + text);
        cursor = to;
      }
      for (const word of lines.flat()) {
        emit(word.start, null);
        emit(word.end, word);
      }
      emit(end, null);
    }
  }
  return { ass: events.join('\n') + '\n', srt: serializeSrt(readable) };
}
