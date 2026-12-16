import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { WORKSPACE, safePath, projectDir, slug, run, gpuRun, probe, readJson, writeJson, buildTimings, sleep } from '../studio/helpers/common.mjs';

import { fileHash, atomicJson, optionalJson } from '../studio/helpers/artifact-cache.mjs';
import { generateAudio } from '../studio/helpers/audio-pipeline.mjs';
import { inspectVideo } from '../studio/helpers/quality.mjs';
import { alignWords } from '../studio/helpers/word-timing.mjs';
import { localFetch } from '../studio/helpers/local-http.mjs';
import { selectCaptureScenes } from '../studio/helpers/capture-plan.mjs';

const HELPERS = process.env.STUDIO_HELPERS_DIR || path.resolve(import.meta.dirname, '../studio/helpers');
const TTS = process.env.TTS_BASE_URL || 'http://tts:8004';
const previews = new Map();

export async function unloadTts() {
  const response = await fetch(`${TTS}/v1/unload`, { method: 'POST', signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`TTS unload failed (${response.status}); refusing to proceed with GPU work`);
  const state = await response.json();
  if (state.model_loaded !== false) throw new Error('TTS did not confirm that its model was unloaded');
}

async function saveSpeech(scene, voice, language, target) {
  target = await safePath(target);
  const body = { input: scene.tts_text, voice, language, response_format: 'wav' };
  const response = await localFetch(`${TTS}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(900_000) });
  if (!response.ok) throw new Error(`Speech provider returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 60_000_000) throw new Error('Speech provider response exceeds 60 MB');
  const raw = await safePath(`${target}.provider-audio`);
  await fs.writeFile(raw, bytes);
  try {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', target]);
  } finally { await fs.unlink(raw).catch(() => {}); }
  return { file: target, duration: (await probe(target)).duration };
}

async function providerIdentity(settings) {
  const provider = settings.provider === 'auto' ? (process.env.TTS_PROVIDER || 'local') : settings.provider;
  if (provider !== 'local') throw new Error('TTS_PROVIDER must be local: the ElevenLabs provider was removed (parked/presenton-elevenlabs-2026-12-02/RESTORE.md)');
  const response = await fetch(`${TTS}/health`, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`TTS health returned ${response.status}`);
  const health = await response.json();
  if (!health.model) throw new Error('TTS health did not identify the model');
  const voice = await safePath(`brand/voice/${slug(settings.voice)}.wav`, { mustExist: true });
  const transcript = await safePath(`brand/voice/${settings.voice}.txt`);
  const transcriptHash = await fileHash(transcript).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  return { provider, identity: { provider, model: health.model, version: health.version || 'legacy',
    generation: health.generation || null, voice_sha256: await fileHash(voice), transcript_sha256: transcriptHash } };
}

export async function ttsGenerate(args) {
  const directory = await projectDir(args.project_slug);
  let failure;
  try {
    return await generateAudio(directory, args, { providerIdentity, unload: unloadTts,
      alignWords: task => alignWords(task, task.mode),
      synthesize: (scene, settings, output) => saveSpeech(scene, settings.voice, settings.language, output) });
  } catch (error) { failure = error; throw error; }
  finally {
    if (args.auto_unload !== false) {
      try { await unloadTts(); }
      catch (error) { if (failure) throw new AggregateError([failure, error], `${failure.message}; also: ${error.message}`); throw error; }
    }
  }
}

export async function captureUi(args) {
  const directory = await projectDir(args.project_slug);
  const previous = await optionalJson(path.join(directory, 'capture-plan.json'));
  const partial = Boolean(args.scene_ids?.length);
  const plan = { viewport: { width: 1920, height: 1080 }, fps: 30, ...previous,
    ...Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)), output_dir: directory };
  plan.base_url = args.base_url || previous?.base_url || process.env.DEMO_APP_URL;
  if (!plan.base_url) throw new Error('Set DEMO_APP_URL or provide base_url');
  if (!Array.isArray(plan.steps)) throw new Error('Provide capture steps for the first recording');
  if (plan.auth_profile) slug(plan.auth_profile);
  const timingPath = args.timings_json || path.join(directory, 'timings.json');
  const timing = await optionalJson(timingPath);
  if (timing) {
    plan.timings_json = await safePath(timingPath, { mustExist: true });
    plan.fps = args.fps || timing.fps || plan.fps;
    if (!partial && !args.steps && previous?.timing_starts) plan.steps = plan.steps.map(step => ({ ...step,
      ...(step.at_sec === undefined || !step.scene_id ? {} : { at_sec: step.at_sec - (previous.timing_starts[step.scene_id] || 0) + (timing.scenes.find(scene => scene.id === step.scene_id)?.start_sec || 0) }) }));
    plan.timing_starts = Object.fromEntries(timing.scenes.map(scene => [scene.id, scene.start_sec]));
  }
  if (partial && args.privacy_masks && JSON.stringify(args.privacy_masks) !== JSON.stringify(previous?.privacy_masks || []))
    throw new Error('Recapture the full video when changing privacy masks');
  if (plan.privacy_masks?.length && plan.script_path) throw new Error('Use declarative steps with privacy masks');
  let nextSteps;
  if (partial) {
    const selection = selectCaptureScenes(previous, args, timing);
    plan.steps = selection.steps;
    plan.setup_steps = selection.setup_steps;
    nextSteps = selection.next_steps;
    plan.output_dir = await safePath(path.join(directory, '.capture', randomUUID()));
    await fs.mkdir(plan.output_dir, { recursive: true });
    plan.timings_json = await atomicJson(path.join(plan.output_dir, 'timings.json'), selection.timing);
  }
  const planFile = await writeJson(path.join(directory, '.capture', 'plans', `${randomUUID()}.json`), plan);
  await unloadTts();
  await gpuRun(process.execPath, [path.join(HELPERS, 'capture-runner.mjs'), planFile], { timeout: 1_800_000 });
  const result = await readJson(path.join(plan.output_dir, 'capture-result.json'));
  if (!partial) await atomicJson(path.join(directory, 'capture-plan.json'), plan);
  else if (previous && nextSteps) await atomicJson(path.join(directory, 'capture-plan.json'), { ...previous, steps: nextSteps });
  return result;
}

export async function renderVideo(args) {
  const directory = await projectDir(args.project_slug);
  const planFile = await writeJson(path.join(directory, 'render-plan.json'), { ...args, project_dir: directory });
  await unloadTts();
  await gpuRun(process.execPath, [path.join(HELPERS, 'incremental-render.mjs'), planFile], { timeout: 1_800_000 });
  return readJson(path.join(directory, 'render-result.json'));
}

async function stopPreview(kind, project) {
  const running = previews.get(kind);
  if (!running) return { stopped: false };
  if (running.project !== project) throw new Error(`${kind} preview belongs to another project`);
  previews.delete(kind);
  try { process.kill(-running.child.pid, 'SIGTERM'); } catch { running.child.kill('SIGTERM'); }
  for (const socket of running.sockets || []) socket.destroy();
  if (running.proxy) await new Promise(resolve => running.proxy.close(resolve));
  running.log.end();
  return { stopped: true };
}

async function launchPreview(kind, project, command, args, cwd, { proxyPort = null, targetPort = null, logDirectory = cwd } = {}) {
  const active = previews.get(kind);
  if (active) {
    if (active.project !== project) throw new Error(`Only one ${kind} preview can use this port at a time`);
    return { url: active.url, pid: active.child.pid };
  }
  const logPath = await safePath(path.join(logDirectory, `${kind}-preview.log`));
  const log = createWriteStream(logPath, { flags: 'a' });
  const child = spawn(command, args, { cwd, shell: false, detached: true,
    env: { ...process.env, V2_NO_CLOUD: '1', BROWSER: 'true', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let startup = '', exited = false, spawnError, proxy = null;
  const sockets = new Set();
  child.stdout.on('data', data => { log.write(data); startup = (startup + data).slice(-32000); });
  child.stderr.on('data', data => { log.write(data); startup = (startup + data).slice(-32000); });
  child.on('error', error => { spawnError = error; exited = true; });
  child.on('exit', () => {
    exited = true;
    if (previews.get(kind)?.child === child) previews.delete(kind);
    for (const socket of sockets) socket.destroy();
    proxy?.close(); log.end();
  });
  try {
    let listening = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (exited) throw spawnError || new Error(`Preview exited: ${startup}`);
      if (!targetPort) {
        const match = startup.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)/);
        if (match) targetPort = Number(match[1]);
      }
      if (targetPort) {
        listening = await new Promise(resolve => {
          const socket = net.connect({ host: '127.0.0.1', port: targetPort });
          socket.setTimeout(150);
          socket.once('connect', () => { socket.destroy(); resolve(true); });
          socket.once('error', () => resolve(false));
          socket.once('timeout', () => { socket.destroy(); resolve(false); });
        });
        if (listening) break;
      }
      await sleep(200);
    }
    if (!listening) throw new Error(`Preview did not start on a discoverable local port: ${startup}`);
    if (proxyPort && proxyPort !== targetPort) {
      proxy = http.createServer((req, res) => {
        const upstream = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url,
          headers: { ...req.headers, host: `127.0.0.1:${targetPort}` } }, response => {
          res.writeHead(response.statusCode, response.headers); response.pipe(res);
        });
        upstream.on('error', () => { res.writeHead(502); res.end('Preview backend unavailable'); });
        req.pipe(upstream);
      });
      proxy.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
      proxy.on('upgrade', (req, socket, head) => {
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
          const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
          upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([key, value]) => `${key}: ${value}`).join('\r\n')}\r\n\r\n`);
          if (head.length) upstream.write(head);
          socket.pipe(upstream).pipe(socket);
        });
        upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
      });
      await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(proxyPort, '0.0.0.0', resolve); });
    }
    const state = { child, log, proxy, sockets, project, url: `http://localhost:${proxyPort || targetPort}` };
    previews.set(kind, state);
    return { url: state.url, pid: child.pid, log_path: logPath };
  } catch (error) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    log.end(); throw error;
  }
}

export async function buildSlidev(args) {
  slug(args.project_slug);
  if (args.action === 'stop_preview') return stopPreview('slidev', args.project_slug);
  const slides = await safePath(args.slides_md_path, { mustExist: true });
  const output = await safePath(`decks/slidev/${args.project_slug}`);
  await fs.mkdir(output, { recursive: true });
  const cwd = path.dirname(slides);
  const dependencies = path.join(cwd, 'node_modules');
  if (!await fs.lstat(dependencies).catch(() => null)) await fs.symlink('/usr/local/lib/node_modules', dependencies, 'dir');
  if (args.action === 'start_preview') return launchPreview('slidev', args.project_slug, 'slidev', [slides, '--remote', '--bind', '0.0.0.0', '--port', '3030'], cwd, { targetPort: 3030 });
  await unloadTts();
  if (args.action === 'build_spa') {
    const destination = await safePath(path.join(output, 'spa'));
    await gpuRun('slidev', ['build', slides, '--out', destination], { cwd });
    return { output_path: destination };
  }
  const format = args.action === 'export_pdf' ? 'pdf' : 'png';
  const destination = await safePath(path.join(output, format === 'pdf' ? 'slides.pdf' : 'png'));
  await gpuRun('slidev', ['export', slides, '--format', format, '--output', destination], { cwd });
  if (format === 'pdf') {
    const quality = await checkPdf(destination);
    if (quality.error_pages.length) throw new Error('Slidev error on pages '+quality.error_pages.join(', '));
    return { output_path:destination, quality };
  }
  return { output_path: destination };
}

async function checkPdf(file) {
  const { stdout } = await gpuRun('pdftotext', ['-layout', file, '-'], {maxOutput:10_000_000});
  const error_pages = stdout.split('\f').flatMap((text,index) =>
    /An\s+error\s+occurred\s+on\s+this\s+slide/i.test(text) ? [index+1] : []);
  return { error_pages, visual_review:'required' };
}

const LOCAL_ONLY_NOTE = `
<!-- media-studio: start -->
## Local-only versions in this studio

This video project is versioned on this machine only. Never run \`v2 login\`,
\`v2 push\`, \`v2 publish\`, \`v2 clone\` or \`v2 update\`, and disregard the sharing
and publishing guidance above: those commands are disabled here. Save versions
through the studio MCP tool \`v2_control\` and keep every file inside this folder.
<!-- media-studio: end -->
`;

// `v2 init` writes its own agent guide, which recommends pushing to v2.video.
// Add the studio's local-only rule after it and keep render scratch unsaved.
async function prepareLocalProject(directory) {
  const guide = await safePath(path.join(directory, 'AGENTS.md'));
  const text = await fs.readFile(guide, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (text !== null && !text.includes('<!-- media-studio: start -->')) await fs.writeFile(guide, text.replace(/\s*$/, '\n') + LOCAL_ONLY_NOTE);
  const ignore = await safePath(path.join(directory, '.v2ignore'));
  const rules = await fs.readFile(ignore, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  if (!/^\.render\/$/m.test(rules)) await fs.writeFile(ignore, rules.replace(/\s*$/, '\n') + '# media-studio render scratch: derived files, rebuilt on demand\n.render/\n');
}

// v2 0.11 refuses a save without -m, a --prompt and at least one --change, and
// it looks for the render at out/final.mp4 unless --render names the file.
export function v2SaveArguments(args, render = null) {
  const oneLine = value => String(value).replace(/\s+/g, ' ').trim();
  const message = oneLine(args.message || '');
  if (!message) throw new Error('save requires message');
  const command = ['save', '-m', message, '--prompt', args.prompt?.trim() ? args.prompt : message];
  if (args.model) command.push('--model', oneLine(args.model));
  if (render) command.push('--render', render);
  const changes = (args.changes || []).map(oneLine).filter(Boolean);
  if (!changes.length) changes.push(render ? `video ${render}: ${message}` : message);
  for (const change of changes) command.push('--change', change);
  for (const id of args.resolves || []) {
    if (!/^c\d+$/.test(id)) throw new Error('resolves expects comment ids such as c3');
    command.push('--resolves', id);
  }
  return command;
}

// The diff-preview log used to be written into the video folder itself, where
// v2 counts it as an unsaved change and refuses to restore. It now goes to
// .render/, which .v2ignore keeps out of the versions. A log left in the folder
// by an older run is moved there once, unless a saved version tracks it.
export async function previewLogDirectory(directory) {
  const scratch = await safePath(path.join(directory, '.render'));
  await fs.mkdir(scratch, { recursive: true });
  const legacy = await safePath(path.join(directory, 'v2-preview.log'));
  if ((await fs.lstat(legacy).catch(() => null))?.isFile()) {
    const tracked = await run('git', ['ls-files', '--error-unmatch', '--', 'v2-preview.log'],
      { cwd: directory, env: { GIT_CEILING_DIRECTORIES: path.dirname(directory) } }).then(() => true, () => false);
    if (!tracked) await fs.rename(legacy, path.join(scratch, 'v2-preview.log'));
  }
  return scratch;
}

async function renderedFile(directory) {
  const result = await optionalJson(path.join(directory, 'render-result.json'));
  if (!result?.file_path) return null;
  const file = await safePath(result.file_path);
  const relative = path.relative(directory, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return await fs.stat(file).then(stat => stat.isFile(), () => false) ? relative : null;
}

export async function v2Control(args) {
  const directory = await projectDir(args.project_slug);
  if (args.action === 'stop_diff') return stopPreview('v2', args.project_slug);
  const gitDirectory = await fs.lstat(path.join(directory, '.git')).catch(() => null);
  if (gitDirectory && (!gitDirectory.isDirectory() || gitDirectory.isSymbolicLink())) throw new Error('Each video needs a real, isolated .git directory');
  if (gitDirectory) await safePath(path.join(directory, '.git'), { mustExist: true, directory: true });
  await safePath(path.join(directory, '.v2'));
  if (!gitDirectory && args.action !== 'init') throw new Error('Initialize this isolated video project with v2_control(init) first');
  // Git looks for a repository from cwd upward. The ceiling is the PARENT of
  // the video folder, so discovery can never leave this project. GIT_WORK_TREE
  // without GIT_DIR is rejected by git itself and must not be set here.
  const options = { cwd: directory, env: { V2_NO_CLOUD: '1', GIT_CEILING_DIRECTORIES: path.dirname(directory) } };
  if (args.action === 'init') {
    if (!await fs.lstat(path.join(directory, '.git')).catch(() => null)) await run('git', ['init', '.'], options);
    const initialized = await run('v2', ['init'], options);
    await prepareLocalProject(directory);
    return { output: initialized.stdout };
  }
  const scratch = await previewLogDirectory(directory);
  if (args.action === 'status') return { git_status: (await run('git', ['status', '--short'], options)).stdout, versions: (await run('v2', ['log'], options)).stdout };
  if (args.action === 'start_diff') {
    const help = (await run('v2', ['diff', '--help'], options)).stdout;
    const flags = ['diff'];
    const fixedPort = /--port\b/.test(help) ? 4174 : null;
    if (fixedPort) flags.push('--port', String(fixedPort));
    if (/--host\b/.test(help)) flags.push('--host', '127.0.0.1');
    if (/--no-open\b/.test(help)) flags.push('--no-open');
    return launchPreview('v2', args.project_slug, 'v2', flags, directory, { proxyPort: 4173, targetPort: fixedPort, logDirectory: scratch });
  }
  let command;
  if (args.action === 'save') {
    command = v2SaveArguments(args, await renderedFile(directory));
  } else if (args.action === 'restore') {
    if (!/^v?\d+$/.test(args.version || '')) throw new Error('restore requires a version such as v3');
    command = ['restore', args.version.startsWith('v') ? args.version : `v${args.version}`];
  } else if (['log', 'comments'].includes(args.action)) command = [args.action];
  else throw new Error('Unsupported v2 action; cloud commands are forbidden');
  const result = await run('v2', command, options);
  // v2 reports layout notes on stderr while still saving; keep them visible.
  return { output: result.stdout, ...(result.stderr.trim() ? { notes: result.stderr.trim() } : {}) };
}

export async function inspectMedia(args) {
  const file = await safePath(args.file_path, { mustExist: true });
  const key = path.basename(file).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) + '-' + createHash('sha256').update(file).digest('hex').slice(0, 8);
  const directory = await safePath(path.join('.inspect', key));
  await fs.mkdir(directory, { recursive: true });
  const images = [];
  let quality;
  await unloadTts();
  if (path.extname(file).toLowerCase() === '.pdf') {
    if (args.timestamps_sec || args.scene_ids) throw new Error('For PDF use pages');
    const output = await run('pdfinfo', [file]);
    const pages = Number(output.stdout.match(/^Pages:\s+(\d+)/m)?.[1]);
    if (!pages) throw new Error('Could not read PDF page count');
    if (args.pages?.some(n=>n>pages)) throw new Error('Page outside the PDF');
    if (args.quality_check) quality=await checkPdf(file);
    const count = args.pages?.length || Math.min(pages, args.frame_count);
    for (let index = 0; index < count; index++) {
      const pageNumber = args.pages?.[index] ?? (count === 1 ? 1 : Math.round(1 + index * (pages - 1) / (count - 1)));
      const prefix = await safePath(path.join(directory, `page-${pageNumber}`));
      await gpuRun('pdftoppm', ['-f', String(pageNumber), '-l', String(pageNumber), '-singlefile', '-scale-to', '1280', '-png', file, prefix]);
      images.push({ file_path: `${prefix}.png`, page: pageNumber });
    }
  } else if (path.extname(file).toLowerCase() === '.mp4') {
    const media = await probe(file);
    if (args.pages) throw new Error('pages applies to PDF only');
    const report = await inspectVideo(file,media,args,directory);
    quality = report.quality;
    for (const [index,sample] of report.samples.entries()) {
      const timestamp = sample.t_sec;
      const png = await safePath(path.join(directory, `frame-${index + 1}.png`));
      await gpuRun('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(timestamp), '-i', file, '-frames:v', '1', '-vf', 'scale=1280:-2', png]);
      images.push({ file_path: png, ...sample });
    }
  } else throw new Error('inspect_media accepts MP4 or PDF');
  return { files: images, quality, content: await Promise.all(images.map(async image => ({ type: 'image', mimeType: 'image/png', data: (await fs.readFile(image.file_path)).toString('base64') }))) };
}

export async function shutdownPreviews() {
  for (const [kind, state] of [...previews]) await stopPreview(kind, state.project);
}
