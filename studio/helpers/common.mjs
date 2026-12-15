import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const WORKSPACE = path.resolve(process.env.WORKSPACE || '/workspace');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function contained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function safePath(value, { mustExist = false, directory = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Invalid workspace path');
  const candidate = path.resolve(WORKSPACE, value);
  if (!contained(WORKSPACE, candidate)) throw new Error('Path leaves /workspace');
  const root = await fs.realpath(WORKSPACE);
  let anchor = candidate;
  while (true) {
    try {
      const entry = await fs.lstat(anchor);
      if (entry.isSymbolicLink()) {
        try { await fs.realpath(anchor); }
        catch { throw new Error('Dangling symlink is not a safe output path'); }
      }
      const actual = await fs.realpath(anchor);
      if (!contained(root, actual)) throw new Error('Symlink leaves /workspace');
      break;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      if (anchor === WORKSPACE) throw error;
      anchor = path.dirname(anchor);
    }
  }
  if (mustExist) {
    const stat = await fs.stat(candidate);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('Wrong file type');
  }
  return candidate;
}

export function slug(value) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) throw new Error('Invalid project/scene identifier');
  return value;
}

export async function projectDir(value) {
  const result = await safePath(path.join('videos', slug(value)));
  await fs.mkdir(result, { recursive: true });
  return result;
}

export async function readJson(filename) {
  return JSON.parse(await fs.readFile(await safePath(filename, { mustExist: true }), 'utf8'));
}

export async function writeJson(filename, value) {
  const target = await safePath(filename);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(value, null, 2) + '\n');
  return target;
}

export function run(command, args, { cwd = WORKSPACE, timeout = 900_000, env = {}, maxOutput = 2_000_000,
  processGroup = process.env.MEDIA_STUDIO_MANAGED_GROUP !== '1' } = {}) {
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32' && processGroup;
    const child = spawn(command, args, { cwd, shell: false, detached: grouped,
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (!grouped && process.platform === 'linux' && process.env.MEDIA_STUDIO_MANAGED_GROUP === '1') {
        // gpuRun gives its helper an isolated process group. Stop that whole
        // group, including grandchildren, before its flock lease is released.
        try {
          const stat = readFileSync('/proc/self/stat', 'utf8');
          const groupId = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[2]);
          if (Number.isInteger(groupId) && groupId > 1) {
            process.stderr.write(`${command} timed out; stopping isolated media process group\n`);
            process.kill(-groupId, 'SIGKILL');
            return;
          }
        } catch {}
      }
      try { process.kill(grouped ? -child.pid : child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, timeout);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-maxOutput); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-maxOutput); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || expired) reject(new Error(`${command} ${expired ? 'timed out' : `exited ${code}`}: ${stderr || stdout}`));
      else resolve({ stdout, stderr });
    });
  });
}

export async function probe(filename) {
  const file = await safePath(filename, { mustExist: true });
  const result = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  const data = JSON.parse(result.stdout);
  const duration = Number(data.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid media duration');
  return { ...data, duration, size: Number(data.format.size) };
}

export function srtTime(seconds) {
  const total = Math.round(seconds * 1000);
  const pad = (number, width = 2) => String(number).padStart(width, '0');
  return `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor(total / 60_000) % 60)}:${pad(Math.floor(total / 1000) % 60)},${pad(total % 1000, 3)}`;
}

export function subtitleText(text, width = 48) {
  const words = String(text).replace(/[\r\n]+/g, ' ').trim().split(/\s+/);
  const lines = [''];
  for (const word of words) {
    const last = lines.length - 1;
    if (lines[last] && lines[last].length + word.length + 1 > width) lines.push(word);
    else lines[last] += (lines[last] ? ' ' : '') + word;
  }
  return lines.join('\n');
}

export function buildTimings(scenes, durations, pauseMs = 350, fps = null) {
  if (fps !== null && ![30, 60].includes(fps)) throw new Error('Timing fps must be 30 or 60');
  let cursor = 0;
  const timings = scenes.map((scene, index) => {
    const duration = durations[index];
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Scene has invalid duration');
    const requestedPause = index === scenes.length - 1 ? 0 : pauseMs / 1000;
    const frames = fps ? Math.max(1, Math.ceil((duration + requestedPause) * fps - 1e-7)) : null;
    const pause = fps ? frames / fps - duration : requestedPause;
    const value = { id: scene.id, subtitle_text: scene.subtitle_text, start_sec: cursor,
      end_sec: cursor + duration, duration_sec: duration, pause_after_sec: pause,
      ...(fps ? { frame_count: frames, interval_sec: frames / fps } : {}) };
    cursor += duration + pause;
    return value;
  });
  const srt = timings.map((scene, index) => `${index + 1}\n${srtTime(scene.start_sec)} --> ${srtTime(scene.end_sec)}\n${subtitleText(scene.subtitle_text)}\n`).join('\n');
  return { scenes: timings, total_duration_sec: cursor, pause_ms: pauseMs, ...(fps ? { fps } : {}), srt };
}

export class TaskQueue {
  #tail = Promise.resolve();
  run(task) {
    const next = this.#tail.then(task);
    this.#tail = next.catch(() => {});
    return next;
  }
}

export async function gpuRun(command, args, options = {}) {
  return run('flock', ['-w', '300', process.env.GPU_LOCK_FILE || '/gpu-lock/heavy.lock', command, ...args],
    { ...options, processGroup: true, env: { ...options.env, MEDIA_STUDIO_MANAGED_GROUP: '1' } });
}

export function isMain(url) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(url);
}
