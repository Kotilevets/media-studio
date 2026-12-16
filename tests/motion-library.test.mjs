import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { motionProps, motionTemplates, motionVersion } from '../studio/helpers/motion.mjs';

const plan = JSON.parse(await fs.readFile(new URL('../examples/motion-library.json', import.meta.url), 'utf8'));
const scene = (template, fields = {}) => ({ ...plan.scenes.find(s => s.id === template).motion, ...fields });
const clean = (template, fields) => motionProps(scene(template, fields));
const reject = (template, fields) => assert.throws(() => clean(template, fields), /Invalid motion/);
const row = value => ({ label: 'Доля', value });
const edge = (from, to) => ({ from, to });

test('catalog exercises every studio template exactly once with bounded silent inputs', async () => {
  assert.equal(plan.mode, 'remotion');
  assert.equal(plan.pause_ms, 0);
  assert.equal(motionTemplates.length, 23);
  assert.deepEqual(plan.scenes.map(s => s.id).sort(), [...motionTemplates].sort());
  for (const { id, motion, silent, duration_sec } of plan.scenes) {
    assert.equal(id, motion.template);
    assert.ok(silent && duration_sec > 0);
    const props = motionProps(motion);
    assert.deepEqual(props, { subtitle: '', accent: '#38bdf8', ...motion });
    assert.deepEqual(motionProps(props), props);
  }
  assert.match(await motionVersion(), /^[a-f0-9]{64}$/);
});

test('motion plans strip untrusted extras, reject misplaced fields and enforce text limits', () => {
  const valid = clean('architecture');
  const items = valid.items.map(item => ({ ...item, style: { background: 'url(file:///)' } }));
  const links = valid.links.map(e => ({ ...e, source: '../file' }));
  assert.deepEqual(clean('architecture', { items, links, fps: 90, image: 'data:text/html,' }), valid);
  reject('chapter', { index: 0 });
  reject('chapter', { index: 2.5 });
  reject('formula', { expression: ' ' });
  reject('definition', { subtitle: '' });
  reject('quote', { data: [row(3)] });
  reject('title', { items });
  reject('flow', { items: [{ label: 'a' }, { label: 'b', detail: 'x'.repeat(73) }] });
  reject('line', { axes: ['x'] });
  reject('line', { axes: ['x', ''] });
});

test('series require correct arity, finite values and valid stage counts', () => {
  reject('kpi', { data: [] });
  reject('kpi', { data: [row(1), row(2)] });
  reject('comparison', { data: [row(2)] });
  reject('comparison', { data: [row(2), row(NaN)] });
  reject('funnel', { data: [row(2), row(-1)] });
  reject('prisma', { data: [row(1.5), row(1)] });
  reject('prisma', { data: [row(1), row(2)] });
  reject('prisma', { data: Array(6).fill(row(1)) });
  reject('scatter', { data: [row(1), row(2)] });
  reject('line', { data: [{ ...row(1), x: 4 }, row(2)] });
  assert.equal(clean('kpi', { data: [row(-2.51)] }).data[0].value, -2.51);
  assert.equal(clean('prisma', { data: [row(0), row(0)] }).data[1].value, 0);
});

test('network is undirected, architecture is directed and both require valid node indices', () => {
  for (const template of ['network', 'architecture']) {
    for (const links of [[], [edge(0, 0)], [edge(-1, 0)], [edge(0, 1.5)], [edge(0, 5)],
      [edge(0, 1), edge(0, 1)]]) reject(template, { links });
  }
  const both = { links: [edge(1, 0), edge(0, 1)] };
  reject('network', both);
  assert.deepEqual(clean('architecture', both).links, both.links);
});

test('tables keep every row and column aligned and heatmaps require numbers', () => {
  const matrix = { columns: ['а', 'б'], rows: ['в', 'г'], cells: [[-1, 'да'], [1, 'нет']] };
  assert.deepEqual(clean('matrix', matrix).cells, matrix.cells);
  reject('heatmap', matrix);
  reject('matrix', { ...matrix, rows: ['а', 'б', 'в'] });
  reject('matrix', { ...matrix, cells: [[1], [1, 2]] });
  reject('heatmap', { ...matrix, cells: [[1, 2], [Infinity, 4]] });
});

test('snippet inputs preserve indentation and literal markup', () => {
  const lines = ['  <script>example()</script>', '', 'print("Пример")'];
  assert.deepEqual(clean('code', { lines }).lines, lines);
  reject('code', { lines, highlight: 0 });
  reject('code', { lines, highlight: 4 });
  reject('terminal', { lines: ['call\nother'] });
  reject('terminal', { lines: [''] });
  reject('diff', { lines });
  reject('diff', { lines: ['+   '] });
  assert.deepEqual(clean('diff', { lines: ['-x', '+y'] }).lines, ['-x', '+y']);
});

test('flow highlights are complete, increasing and scoped to flow', () => {
  const items = [{label:'A',at_sec:0},{label:'B',at_sec:1.75}];
  assert.deepEqual(clean('flow',{items}).items,items);
  reject('flow',{items:items.slice().reverse()});
  reject('timeline',{items});
  reject('flow',{items:[{label:'A'},items[1]]});
});
