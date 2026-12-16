import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio24-'));
process.env.WORKSPACE = root;
test.after(() => fs.rm(root, { recursive: true, force: true }));
const { speechWindows, wordTimings, alignWords } = await import('../studio/helpers/word-timing.mjs');
const { reviewTimes, signalReport, inspectVideo } = await import('../studio/helpers/quality.mjs');
const { directScenes, planVideo } = await import('../studio/helpers/director.mjs');
const { fileHash } = await import('../studio/helpers/artifact-cache.mjs');

// Two voiced 10 ms frames separated by silence. The odd-sized JUNK chunk
// prevents a parser hardcoded to 44-byte WAV headers from passing.
function pcm(bits) {
  const stride = bits / 8, rate = 24000, samples = rate / 20;
  const clip = Buffer.alloc(54 + samples * stride);
  clip.write('RIFF');
  clip.writeUInt32LE(clip.length - 8, 4);
  clip.write('WAVEJUNK', 8);
  clip.writeUInt32LE(1, 16);
  clip.write('fmt ', 22);
  clip.writeUInt32LE(16, 26);
  clip.writeUInt16LE(1, 30);
  clip.writeUInt16LE(1, 32);
  clip.writeUInt32LE(rate, 34);
  clip.writeUInt32LE(rate * stride, 38);
  clip.writeUInt16LE(stride, 42);
  clip.writeUInt16LE(bits, 44);
  clip.write('data', 46);
  clip.writeUInt32LE(samples * stride, 50);
  for (const i of [1, 3]) for (let j = 0; j < rate / 100; j++) {
    clip.writeIntLE(-500 * (stride === 3 ? 256 : 1), 54 + (i * rate / 100 + j) * stride, stride);
  }
  return clip;
}

test('energy analysis handles mono PCM16/24, metadata padding, silent gaps and the off switch', async () => {
  for (const bits of [16, 24]) assert.deepEqual(speechWindows(pcm(bits)), { duration: .05, active: [.01, .03] });
  const stereo = pcm(16);
  stereo.writeUInt16LE(2, 32);
  assert.throws(() => speechWindows(stereo), /mono PCM/);
  assert.deepEqual(await alignWords({}, 'off'), {});
  const wavPath = path.join(root, 'speech.wav');
  await fs.writeFile(wavPath, pcm(24));
  const result = await alignWords({ scene: { tts_text: 'Слово' }, wavPath, projectDir: root }, 'energy');
  assert.equal(result.alignment.method, 'estimated-energy');
  assert.deepEqual(result.words, [{ text: 'Слово', start_sec: .01, end_sec: .04 }]);
});

const word = (text, start_sec, end_sec) => ({ text, start_sec, end_sec });
test('ASR anchors match repeated Russian words in order, normalize ё, and bound the last timestamp', () => {
  const result = wordTimings('Ещё, — ещё один шаг!', { duration: 2, active: [] },
    [word('еще', .1, .3), word('ошибка', .35, .39), word('ЕЩЕ', .4, .8), word('шаг', 1.5, 2.08)]);
  assert.deepEqual(result.words, [
    word('Ещё,', .1, .3), word('ещё', .4, .8), word('один', .8, 1.5), word('шаг!', 1.5, 2),
  ]);
  assert.equal(result.alignment.matched, 3);
  assert.equal(result.alignment.estimated, 1);
  assert.equal(result.alignment.method, 'whisper+script');
});

test('dense estimates follow speech islands and sparse or overlapping input cannot produce invalid words', () => {
  const active = [.1, .11, .12, .13, .8, .81, .82, .83];
  const dense = wordTimings('два три', { duration: 1, active });
  assert.ok(dense.words[0].end_sec < .15 && dense.words[1].start_sec === .8);
  const heard = [word('а', .2, .4), word('электромагнитный', .3, .7), word('б', 1.01, 1.05)];
  for (const windows of [[], active.slice(0, 4), active]) for (const asr of [[], heard]) {
    const result = wordTimings('а электромагнитный б', { duration: 1, active: windows }, asr);
    assert.equal(result.alignment.matched, asr.length ? 1 : 0);
    assert.equal(result.words.length, 3);
    let end = 0;
    for (const w of result.words) {
      assert.ok(w.start_sec >= end && w.end_sec > w.start_sec && w.end_sec <= 1);
      end = w.end_sec;
    }
  }
  assert.deepEqual(wordTimings('... —', { duration: 1, active }).words, []);
});

const scenes = [
  { id: 'intro', start_sec: 0, end_sec: 2, duration_sec: 2, silent: true },
  { id: 'ui', start_sec: 2, end_sec: 4, duration_sec: 2, actions: [{ type: 'click', t_sec: .3 }] },
  { id: 'data', start_sec: 4, end_sec: 6, duration_sec: 2 },
];
const media = { duration: 6, streams: [{ codec_type: 'video', duration: '6' }, { codec_type: 'audio', duration: '5.8' }] };
test('QC prioritizes selected shots, observed events and UI actions over extra boundary samples', () => {
  assert.deepEqual(reviewTimes(6, 2, scenes, { quality_check: true }), [1, 5]);
  assert.deepEqual(reviewTimes(6, 1, scenes, { scene_ids: ['data', 'ui'] }), [3, 5]);
  const times = reviewTimes(6, 3, scenes, { scene_ids: ['ui'] },
    [{ start_sec: .1, end_sec: .4 }, { start_sec: 3.2, end_sec: 3.6 }]);
  assert.deepEqual(times.map(t => Number(t.toFixed(3))), [2.53, 3, 3.25]);
  assert.deepEqual(reviewTimes(6, 6, scenes, { timestamps_sec: [0, 5.99] }), [0, 5.99]);
  for (const options of [{ scene_ids: ['data', 'data'] }, { scene_ids: ['unknown'] }, { timestamps_sec: [6] },
    { timestamps_sec: [.2], scene_ids: ['ui'] }]) assert.throws(() => reviewTimes(6, 6, scenes, options));
});

test('QC clamps late clicks and events to the chosen shot, includes spanning events and handles a brief final shot', () => {
  const ui = { ...scenes[1], actions: [{ type: 'click', t_sec: 1.99 }] };
  const options = { scene_ids: ['ui'] };
  const events = [{ start_sec: 1.5, end_sec: 2.4 }, { start_sec: 3.99, end_sec: 4.5 }];
  const samples = reviewTimes(6, 6, [scenes[0], ui, scenes[2]], options, events);
  assert.ok(samples.includes(2.05));
  assert.ok(samples.every(t => t >= ui.start_sec && t < ui.end_sec));
  const brief = { ...ui, start_sec: 5.96, end_sec: 6, duration_sec: .04 };
  const tail = reviewTimes(6, 6, [brief], options);
  assert.ok(tail.length && tail.every(t => t >= brief.start_sec && t < 6));
});

test('signal report closes open events, ignores planned silence and never asserts human review', () => {
  const log = [
    'silence_start: 0 silence_end: 1.9', 'black_start:1.75 black_end:2.1 black_duration:0.35',
    'silence_start: 2.5 silence_end: 3.6', 'lavfi.freezedetect.freeze_start: 4.5',
    'Summary:\n I: -12.1 LUFS\n True peak:\n Peak: -0.5 dBFS',
  ].join('\n');
  const report = signalReport(log, media, scenes);
  assert.deepEqual(report.events.map(e => [e.kind, e.scene_ids]), [
    ['black', ['intro', 'ui']], ['silence', ['ui']], ['freeze', ['data']],
  ]);
  assert.equal(report.events.at(-1).end_sec, 6);
  assert.deepEqual(report.review_scene_ids, ['intro', 'ui', 'data']);
  assert.deepEqual(report.warnings, ['av_duration_mismatch', 'true_peak_above_minus_1', 'check_loudness']);
  assert.equal(report.integrated_lufs, -12.1);
  assert.equal(report.true_peak_dbtp, -.5);
  assert.equal(report.visual_review, 'required');
  assert.equal(report.listening_review, 'required');
  const videoOnly = { duration: 2, streams: [media.streams[0]] };
  assert.deepEqual(signalReport('', videoOnly, [scenes[0]]).warnings, []);
  assert.deepEqual(signalReport('', videoOnly, [scenes[1]]).warnings, ['missing_audio']);
});

test('QC scene selection uses the manifest only when its hash still matches the file', async () => {
  const file = path.join(root, 'sample.mp4');
  await fs.writeFile(file, 'fixture');
  const save = (name, data) => fs.writeFile(path.join(root, name), JSON.stringify(data));
  await save('render-result.json', { file_path: file, sha256: await fileHash(file) });
  await save('render-timings.json', { scenes });
  await save('.render-state.json', { scenes });
  const options = { frame_count: 1, scene_ids: ['ui'] };
  const { samples } = await inspectVideo(file, media, options, root);
  assert.deepEqual(samples, [{ t_sec: 3, scene_id: 'ui' }]);
  await fs.writeFile(file, 'replaced');
  await assert.rejects(inspectVideo(file, media, options, root), /No matching scene/);
});

const timing = { fps: 60, pause_ms: 0, scenes: [
  scenes[0], { ...scenes[1], words: [word('пример', .1, .8)], alignment: { estimated: 1 } }, scenes[2],
] };
const data = [{ label: 'А', value: 3 }, { label: 'Б', value: 2 }];
const shots = [
  { id: 'data', intent: 'compare', source: 'Тестовая таблица', graphic: { title: 'Группы', data } },
  { id: 'intro', intent: 'explain', graphic: { title: 'Задача', subtitle: 'Сравнить группы' } },
  { id: 'ui', intent: 'demo', source_video: 'capture.mp4', actions_json: 'actions.json' },
];

test('director preserves narration order, cites data, flags short shots and writes a reusable render plan', async () => {
  const project = path.join(root, 'videos', 'test');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'timings.json'), JSON.stringify(timing));
  const plan = await planVideo({ project_slug: 'test', shots });
  const saved = JSON.parse(await fs.readFile(plan.plan_path, 'utf8'));
  assert.deepEqual(saved.render, plan.render);
  assert.equal(saved.render.fps, 60);
  assert.equal(saved.render.pause_ms, 0);
  assert.deepEqual(saved.cues.map(c => [c.id, c.kind, c.start_sec]), [
    ['intro', 'definition', 0], ['ui', 'demo_ui', 2], ['data', 'comparison', 4],
  ]);
  const [intro, demo, chart] = saved.render.scenes;
  assert.equal(intro.caption_style, 'plain');
  assert.equal(demo.caption_style, 'words');
  assert.equal(demo.camera, 'smart');
  assert.equal(demo.actions_json, 'actions.json');
  assert.deepEqual(chart.motion.data, data);
  assert.deepEqual(saved.sources, { data: 'Тестовая таблица' });
  assert.deepEqual(saved.warnings.map(w => w.id), ['ui', 'data']);
});

test('director rejects missing, duplicate or unverified shots and accidental UI/graphics mixing', () => {
  const [chart, intro, demo] = shots;
  for (const invalid of [shots.slice(1), [...shots, demo], [...shots, { id: 'other' }],
    [intro, demo, { ...chart, source: ' ' }], [intro, demo, { id: 'data', intent: 'quote', graphic: { title: 'Цитата' } }],
    [intro, chart, { ...demo, graphic: intro.graphic }], [intro, chart, { ...demo, source_video: undefined }],
    [intro, demo, { ...chart, actions_json: 'actions.json' }]]) assert.throws(() => directScenes(timing, invalid));
});

test('director uses structured fields to choose visuals and preserves explicit template choices', () => {
  const items = data.map(({ label }) => ({ label }));
  for (const [intent, fields, template] of [
    ['auto', { expression: 'a + b' }, 'formula'],
    ['changes', { lines: ['- a', '+ b'] }, 'diff'],
    ['history', { items }, 'timeline'],
    ['auto', { items, links: [{ from: 0, to: 1 }] }, 'network'],
    ['selection', { data }, 'prisma'],
    ['trend', { data, axes: ['Время', 'Значение'] }, 'line'],
    ['auto', { data: data.slice(0, 1) }, 'kpi'],
    ['compare', { data, template: 'chart' }, 'chart'],
  ]) {
    const shot = { id: 'data', intent, source: 'Тест', graphic: { title: 'Тест', ...fields } };
    const plan = directScenes({ scenes: [scenes[2]] }, [shot]);
    assert.equal(plan.scenes[0].motion.template, template);
  }
});
