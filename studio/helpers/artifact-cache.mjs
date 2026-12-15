import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { safePath, slug } from './common.mjs';

export function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite cache input');
    if (value === undefined) throw new Error('Undefined cache input');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export const cacheKey = value => createHash('sha256').update(canonical(value)).digest('hex');
export const timingSignature = timing => cacheKey({ fps: timing.fps || null, scenes: timing.scenes.map(scene =>
  [scene.id, scene.start_sec, scene.end_sec, scene.duration_sec, scene.pause_after_sec || 0]) });

export async function fileHash(filename) {
  const safe = await safePath(filename, { mustExist: true });
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(safe)) hash.update(chunk);
  return hash.digest('hex');
}

export async function treeHash(directory) {
  const root = await safePath(directory, { mustExist: true, directory: true });
  const visited = new Set();
  async function walk(current) {
    const safe = await safePath(current, { mustExist: true, directory: true });
    const actual = await fs.realpath(safe);
    if (visited.has(actual)) throw new Error('Asset directory contains a symlink cycle');
    visited.add(actual);
    const entries = [];
    for (const entry of (await fs.readdir(safe, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      // .hyperframes is the HyperFrames CLI's own bookkeeping: it rewrites
      // video-state.json inside the composition on every render, so hashing it
      // made an unchanged composition look new and re-render on each call.
      if (['.git', '.v2', '.cache', '.render', '.hyperframes', 'node_modules'].includes(entry.name)) continue;
      const item = await safePath(path.join(safe, entry.name));
      const stat = await fs.stat(item);
      if (stat.isDirectory()) entries.push([entry.name, await walk(item)]);
      else if (stat.isFile()) entries.push([entry.name, await fileHash(item)]);
      else throw new Error('Unsupported asset file type');
    }
    visited.delete(actual);
    return entries;
  }
  return cacheKey(await walk(root));
}

export async function optionalJson(filename) {
  const safe = await safePath(filename);
  try { return JSON.parse(await fs.readFile(safe, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function atomicJson(filename, value) {
  const safe = await safePath(filename);
  await fs.mkdir(path.dirname(safe), { recursive: true });
  const temporary = await safePath(`${safe}.${randomUUID()}.tmp`);
  try { await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n'); await fs.rename(temporary, safe); }
  finally { await fs.unlink(temporary).catch(() => {}); }
  return safe;
}

export async function copyIfChanged(source, destination) {
  const from = await safePath(source, { mustExist: true });
  const to = await safePath(destination);
  if (from === to) return false;
  const digest = await fileHash(from);
  if (await fileHash(to).catch(error => { if (error.code === 'ENOENT') return null; throw error; }) === digest) return false;
  await fs.mkdir(path.dirname(to), { recursive: true });
  const temporary = await safePath(`${to}.${randomUUID()}.tmp`);
  try { await fs.copyFile(from, temporary); await fs.rename(temporary, to); }
  finally { await fs.unlink(temporary).catch(() => {}); }
  return true;
}

export function mergeScenes(previous, scenes, updates) {
  if (scenes && updates) throw new Error('Use either scenes or scene_updates, not both');
  const result = (scenes || previous || []).map(scene => ({ ...scene }));
  if (!result.length) throw new Error('Provide the full scenes list for the first build');
  const ids = new Set();
  for (const scene of result) { slug(scene.id); if (ids.has(scene.id)) throw new Error('Scene IDs must be unique'); ids.add(scene.id); }
  const patched = new Set();
  for (const update of updates || []) {
    slug(update.id);
    if (!ids.has(update.id)) throw new Error(`Unknown scene ${update.id}; use scenes to add, remove or reorder`);
    if (patched.has(update.id)) throw new Error('Duplicate scene update');
    patched.add(update.id);
    const index = result.findIndex(scene => scene.id === update.id);
    result[index] = { ...result[index], ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) };
  }
  return result;
}

export class ArtifactCache {
  constructor(directory, { folder = '.cache' } = {}) {
    if (!['.cache', '.scene-inputs'].includes(folder)) throw new Error('Invalid artifact folder');
    this.directory = directory; this.folder = folder;
  }
  async get(kind, key, extension) {
    slug(kind);
    if (!/^[a-f0-9]{64}$/.test(key) || !/^[a-z0-9]+$/.test(extension)) throw new Error('Invalid cache key or extension');
    const metadataPath = await safePath(path.join(this.directory, this.folder, kind, `${key}.json`));
    let record;
    try { record = await optionalJson(metadataPath); }
    catch (error) { if (error instanceof SyntaxError) return null; throw error; }
    if (!record || record.version !== 2 || record.key !== key || !/^[a-f0-9]{64}$/.test(record.sha256 || '')) return null;
    const artifact = await safePath(path.join(this.directory, this.folder, kind, `${key}-${record.sha256}.${extension}`));
    try {
      if (await fileHash(artifact) !== record.sha256) return null;
      return { file: artifact, sha256: record.sha256, metadata: record.metadata, reused: true, key };
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async obtain(kind, key, extension, builder, { reuse = true, validate = () => true } = {}) {
    if (reuse) { const cached = await this.get(kind, key, extension); if (cached && validate(cached.metadata)) return cached; }
    slug(kind);
    if (!/^[a-f0-9]{64}$/.test(key) || !/^[a-z0-9]+$/.test(extension)) throw new Error('Invalid cache key or extension');
    const folder = await safePath(path.join(this.directory, this.folder, kind));
    await fs.mkdir(folder, { recursive: true });
    const temporary = await safePath(path.join(folder, `${key}.${randomUUID()}.tmp.${extension}`));
    try {
      const metadata = await builder(temporary);
      if (!validate(metadata)) throw new Error('Invalid cache artifact metadata');
      const digest = await fileHash(temporary);
      if (!(await fs.stat(temporary)).size) throw new Error('Empty cache artifact');
      const artifact = await safePath(path.join(folder, `${key}-${digest}.${extension}`));
      const existing = await fileHash(artifact).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (existing !== digest) await fs.rename(temporary, artifact);
      await atomicJson(path.join(folder, `${key}.json`), { version: 2, key, sha256: digest, metadata });
      return { file: artifact, sha256: digest, metadata, reused: false, key };
    } finally { await fs.unlink(temporary).catch(() => {}); }
  }
}
