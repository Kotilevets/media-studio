import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { safePath } from './common.mjs';

const root = process.env.STUDIO_MOTION_DIR || path.resolve(import.meta.dirname, '../motion');

// Keep MCP's discoverable shape and the renderer's allowlist together. The
// renderer also receives saved plans that haven't passed through the MCP.
const series = {
  chart: [1, 6], kpi: [1, 1], comparison: [2, 2], funnel: [2, 5], prisma: [2, 5],
  scatter: [2, 8], line: [2, 8],
};
const sequences = { flow: 5, network: 8, architecture: 6, timeline: 5, roadmap: 5 };
const tables = ['matrix', 'heatmap'];
const snippets = ['code', 'terminal', 'diff'];
export const motionTemplates = Object.freeze([
  'title', 'orbit', 'chapter', 'quote', 'definition', 'formula',
  ...Object.keys(series), ...Object.keys(sequences), ...tables, ...snippets,
]);

export function motionSchema(z) {
  const text = n => z.string().trim().min(1).max(n);
  const number = z.number().finite().min(-999999999).max(999999999);
  const position = z.number().int().min(0).max(7);
  return z.object({
    template: z.enum(motionTemplates), title: text(96),
    subtitle: z.string().max(144).optional(), accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    index: z.number().int().min(1).max(99).optional(), expression: text(72).optional(),
    data: z.array(z.object({ label: text(40), value: number, x: number.optional() }).strict()).min(1).max(8).optional(),
    axes: z.array(text(32)).length(2).optional(), unit: text(16).optional(),
    items: z.array(z.object({ label: text(40), detail: text(72).optional(), at_sec: z.number().min(0).max(600).optional() }).strict()).min(2).max(8).optional(),
    links: z.array(z.object({ from: position, to: position }).strict()).min(1).max(12).optional(),
    rows: z.array(text(32)).min(2).max(5).optional(), columns: z.array(text(32)).min(2).max(5).optional(),
    cells: z.array(z.array(z.union([text(32), number])).min(2).max(5)).min(2).max(5).optional(),
    lines: z.array(z.string().max(72)).min(1).max(9).optional(),
    highlight: z.number().int().min(1).max(9).optional(),
  }).strict();
}

function ensure(condition, message) {
  if (!condition) throw new Error('Invalid motion ' + message);
}
function boundedText(value, maxLength, key) {
  ensure(typeof value === 'string' && value.trim() && value.length <= maxLength, key);
  return value.trim();
}
function numeric(value, key) {
  ensure(Number.isFinite(value) && Math.abs(value) <= 999999999, key);
  return value;
}
function list(value, min, max, key) {
  ensure(Array.isArray(value) && value.length >= min && value.length <= max, key + ' length (' + min + '–' + max + ')');
  return Array.from(value);
}

export function motionProps(motion) {
  const { template, title, subtitle = '', accent = '#38bdf8', data } = motion || {};
  if (!motionTemplates.includes(template)) throw new Error('Unknown motion template');
  if (typeof title !== 'string' || !title.trim() || title.length > 96 ||
      typeof subtitle !== 'string' || subtitle.length > 144) throw new Error('Invalid motion title or subtitle');
  if (typeof accent !== 'string' || !/^#[a-fA-F0-9]{6}$/.test(accent)) throw new Error('Invalid motion accent');
  const props = { template, title, subtitle, accent };
  if (template === 'chapter') {
    ensure(Number.isInteger(motion.index) && motion.index >= 1 && motion.index <= 99, 'chapter index (1–99)');
    props.index = motion.index;
  }
  if (template === 'definition') ensure(subtitle.trim(), 'definition needs subtitle');
  if (template === 'formula') props.expression = boundedText(motion.expression, 72, 'formula expression');
  if (series[template]) {
    props.data = list(data, ...series[template], template + ' data').map((row, i) => {
      const label = boundedText(row?.label, 40, 'data label');
      const value = numeric(row.value, 'data value');
      if (['chart', 'funnel', 'prisma'].includes(template)) ensure(value >= 0, 'negative ' + template + ' value');
      if (['funnel', 'prisma'].includes(template) && i) ensure(value <= data[i - 1].value, 'increasing stage count');
      if (template === 'prisma') ensure(Number.isInteger(value), 'prisma requires integer counts');
      if (template === 'scatter') return { label, value, x: numeric(row.x, 'scatter x') };
      ensure(row.x === undefined, 'x only applies to scatter');
      return { label, value };
    });
    if (template === 'line' || template === 'scatter') {
      props.axes = list(motion.axes, 2, 2, 'axes').map(axis => boundedText(axis, 32, 'axis label'));
    }
    if (['kpi', 'comparison', 'funnel'].includes(template) && motion.unit !== undefined) {
      props.unit = boundedText(motion.unit, 16, 'unit');
    }
  }
  if (sequences[template]) {
    props.items = list(motion.items, 2, sequences[template], 'items').map(item => {
      const label = boundedText(item?.label, 40, 'item label');
      return item.detail === undefined ? { label } : { label, detail: boundedText(item.detail, 72, 'item detail') };
    });
    if (motion.items.some(item => item.at_sec !== undefined)) {
      ensure(template === 'flow', 'timed items require flow');
      motion.items.forEach((item, i) => {
        ensure(Number.isFinite(item.at_sec) && item.at_sec >= 0 && item.at_sec <= 600 &&
          (!i || item.at_sec > motion.items[i - 1].at_sec), 'flow item times must increase');
        props.items[i].at_sec = item.at_sec;
      });
    }
    if (template === 'architecture' || template === 'network') {
      const edges = new Set();
      props.links = list(motion.links, 1, 12, 'links').map(edge => {
        const { from, to } = edge ?? {};
        ensure([from, to].every(i => Number.isInteger(i) && i >= 0 && i < props.items.length) && from !== to,
          'link endpoints require two different zero-based item indices');
        const key = template === 'network' ? [from, to].sort().join('/') : from + '/' + to;
        ensure(!edges.has(key), 'duplicate link');
        edges.add(key);
        return { from, to };
      });
    }
  }
  if (tables.includes(template)) {
    for (const key of ['rows', 'columns']) {
      props[key] = list(motion[key], 2, 5, key).map(label => boundedText(label, 32, key));
    }
    const height = props.rows.length, width = props.columns.length;
    props.cells = list(motion.cells, height, height, 'cells').map(row =>
      list(row, width, width, 'cells row').map(cell => typeof cell === 'string' && template === 'matrix'
        ? boundedText(cell, 32, 'matrix cell') : numeric(cell, 'numeric cell')));
  }
  if (snippets.includes(template)) {
    props.lines = list(motion.lines, 1, 9, 'lines').map(line => {
      ensure(typeof line === 'string' && line.length <= 72 && !/[\x00-\x1f]/.test(line), 'single line, up to 72 characters');
      return line;
    });
    ensure(props.lines.some(line => line.trim()), 'empty snippet');
    if (template === 'diff') ensure(props.lines.some(line => /^[+-].*\S/.test(line)), 'diff needs a + or - line');
    if (template === 'code' && motion.highlight !== undefined) {
      ensure(Number.isInteger(motion.highlight) && motion.highlight >= 1 && motion.highlight <= props.lines.length,
        'highlight requires a one-based line number');
      props.highlight = motion.highlight;
    }
  }
  for (const key of ['index', 'expression', 'data', 'axes', 'unit', 'items', 'links', 'rows', 'columns', 'cells', 'lines', 'highlight']) {
    ensure(motion[key] === undefined || props[key] !== undefined, key + ' does not apply to ' + template);
  }
  return props;
}

// Include the locked renderer and template sources in keys for motion scenes
// only. A change to a template does not invalidate recorded UI segments.
export async function motionVersion() {
  const hash = createHash('sha256');
  for (const name of ['package-lock.json', 'render.mjs', 'build.mjs', 'src/index.jsx', 'src/Orbit.jsx',
    'src/Fit.jsx', 'src/Library.jsx', 'src/Graphics.jsx']) {
    hash.update(await fs.readFile(path.join(root, name)));
  }
  return hash.digest('hex');
}

export async function localImage(filename) {
  const file = await safePath(filename, { mustExist: true });
  if ((await fs.stat(file)).size > 8 * 1024 * 1024) throw new Error('Title image exceeds 8 MiB');
  const data = await fs.readFile(file);
  const mime = data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
    : data.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpeg'
    : data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null;
  if (!mime) throw new Error('Expected local PNG, JPEG or WebP image');
  return 'data:image/' + mime + ';base64,' + data.toString('base64');
}

export async function motionSource(plan, directory) {
  const props = motionProps(plan.motion);
  const image = plan.scenes[0].image_path;
  if (image) {
    if (props.template !== 'title') throw new Error('Only a motion title accepts image_path');
    props.image = await localImage(image);
  }
  const output = await safePath(path.join(directory, 'remotion.mp4'));
  const { renderMotion } = await import(pathToFileURL(path.join(root, 'render.mjs')).href);
  await renderMotion({ ...props, frames: plan.frame_count, fps: plan.fps }, output);
  return output;
}
