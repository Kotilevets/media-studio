import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { safePath } from './common.mjs';

const root = process.env.STUDIO_MOTION_DIR || path.resolve(import.meta.dirname, '../motion');

export function motionProps(motion) {
  const { template, title, subtitle = '', accent = '#38bdf8', data } = motion || {};
  if (!['chart', 'title', 'orbit'].includes(template)) throw new Error('Unknown motion template');
  if (typeof title !== 'string' || !title.trim() || title.length > 96 ||
      typeof subtitle !== 'string' || subtitle.length > 144) throw new Error('Invalid motion title or subtitle');
  if (typeof accent !== 'string' || !/^#[a-fA-F0-9]{6}$/.test(accent)) throw new Error('Invalid motion accent');
  const props = { template, title, subtitle, accent };
  if (template === 'chart') {
    if (!Array.isArray(data) || data.length < 1 || data.length > 6) throw new Error('Chart requires 1–6 data rows');
    props.data = data.map(row => {
      if (typeof row?.label !== 'string' || !row.label.trim() || row.label.length > 40 ||
          !Number.isFinite(row.value) || row.value < 0 || row.value > 999999999) throw new Error('Invalid chart row');
      return { label: row.label, value: row.value };
    });
  } else if (data !== undefined) throw new Error('Only charts accept data rows');
  return props;
}

// Include the locked renderer and template sources in keys for motion scenes
// only. A change to a template does not invalidate recorded UI segments.
export async function motionVersion() {
  const hash = createHash('sha256');
  for (const name of ['package-lock.json', 'render.mjs', 'build.mjs', 'src/index.jsx', 'src/Orbit.jsx']) {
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
