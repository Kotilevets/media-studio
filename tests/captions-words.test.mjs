import test from 'node:test';
import assert from 'node:assert/strict';
import { mapCaptionWords, wordCaptions, parseSrt } from '../studio/helpers/captions.mjs';

const spoken = text => text.split(' ').map((word, i) => ({ text: word, start_sec: i * .5, end_sec: i * .5 + .4 }));
const words = spoken('Эй пи ай обрабатывает двадцать пять запросов');
const cues = [{ start: 0, end: 3.5, text: 'API обрабатывает 25 запросов.' }];

test('numerals and acronyms use written tokens and the span of their spoken equivalents', () => {
  const result = mapCaptionWords(cues[0].text, words);
  assert.deepEqual(result.map(item => [item.text, item.start, item.end]), [
    ['API', 0, 1.4], ['обрабатывает', 1.5, 1.9], ['25', 2, 2.9], ['запросов.', 3, 3.4],
  ]);
  const { ass, srt } = wordCaptions(cues, words, 3.5);
  assert.equal(parseSrt(srt)[0].text, cues[0].text);
  assert.match(ass, /0:00:02.00,0:00:02.90,.*\\1c&H38DFFB&\}25/);
  assert.doesNotMatch(ass + srt, /Эй|двадцать/);
  assert.doesNotMatch(srt, /\\1c/);
  assert.deepEqual(mapCaptionWords('Всего — 25', spoken('всего двадцать пять')), [
    { text: 'Всего —', start: 0, end: .4 }, { text: '25', start: .5, end: 1.4 },
  ]);
});

test('long text is paginated, legible and protected from ASS override sequences', () => {
  const text = 'Посмотрите, как меняется диаграмма при выборе новой даты. Подпись сохраняет обозначения {\\pos(0,0)} и \\N.';
  const input = spoken(text), duration = input.length * .5;
  const { ass, srt } = wordCaptions([{ start: 0, end: duration, text }], input, duration);
  assert.doesNotMatch(ass, /\\pos/);
  const pages = parseSrt(srt);
  assert.ok(pages.length > 1);
  for (const [index, page] of pages.entries()) {
    assert.ok(page.text.split('\n').length <= 2);
    assert.ok(page.text.split('\n').every(line => line.length <= 32));
    if (index) assert.equal(page.start, pages[index - 1].end);
  }
  assert.equal(pages.map(cue => cue.text).join(' ').replaceAll('\n', ' '), text);
});

test('a bottom target moves captions up without colliding with an intro plate', () => {
  const actions = { viewport: { height: 600 }, actions: [{ type: 'click', t_sec: .1, y: 500 }] };
  assert.match(wordCaptions(cues, words, 3.5, actions).ass, /\\an8/);
  assert.doesNotMatch(wordCaptions(cues, words, 3.5, actions, { intro_text: 'Заголовок' }).ass, /\\an8/);
});

test('missing timing, invalid timing and overflowing text fail before encoding', () => {
  assert.throws(() => wordCaptions(cues, [], 3.5), /word timings/);
  assert.throws(() => wordCaptions(cues, words.slice().reverse(), 3.5), /word timings/);
  assert.throws(() => wordCaptions(cues, words, 1), /word timings/);
  assert.throws(() => wordCaptions([{ ...cues[0], text: 'Ы'.repeat(33) }], words, 3.5), /Shorten/);
});

test('a trailing one-word page is rebalanced without losing text', () => {
  const text='Откроем источник, найдём цитату и сверим её с полным текстом статьи.';
  const words=spoken(text);
  const cues=parseSrt(wordCaptions([{start:0,end:6,text}],words,6).srt);
  assert.ok(cues.at(-1).text.split(' ').length>=3);
  assert.equal(cues.map(c=>c.text).join(' ').replaceAll('\n',' '),text);
});
