import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { localFetch } from '../studio/helpers/local-http.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-studio-test-'));
process.env.WORKSPACE = root;
const { safePath, slug, buildTimings, TaskQueue, run } = await import('../studio/helpers/common.mjs');
const { chooseEncoder, gradientColors, zoomFilter } = await import('../studio/helpers/video-composer.mjs');
const { checkedUrl } = await import('../studio/helpers/capture-runner.mjs');
test.after(() => fs.rm(root, { recursive: true, force: true }));

test('workspace paths reject traversal, prefix siblings and absolute paths outside the root', async () => {
  assert.equal(await safePath('videos/demo/output.mp4'), path.join(root, 'videos/demo/output.mp4'));
  for (const value of ['../private.txt', root + '-other/private.txt', path.parse(root).root + 'etc/passwd']) {
    await assert.rejects(safePath(value));
  }
  for (const value of ['../demo', 'a/b', '', '--push']) assert.throws(() => slug(value));
});

test('workspace paths reject directory symlinks outside the root and dangling symlinks', async t => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'media-studio-outside-'));
  try {
    const link = path.join(root, 'escape');
    try { await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (error.code === 'EPERM') { t.skip('Symlink creation requires privileges on this Windows host'); return; } throw error; }
    await assert.rejects(safePath('escape/output.wav'));
    const missing = path.join(root, 'missing-link');
    await fs.symlink(path.join(outside, 'not-created'), missing, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(safePath('missing-link/output.wav'));
  } finally { await fs.rm(outside, { recursive: true, force: true }); }
});

test('audio timings use exact durations and inter-scene pauses; subtitles preserve written text', () => {
  const result = buildTimings([
    { id: 'one', tts_text: 'Эй пи ай', subtitle_text: 'API: 25 запросов' },
    { id: 'two', tts_text: 'Двадцать пять', subtitle_text: '25 результатов' },
  ], [1.25, 2.5], 350);
  assert.equal(result.scenes[1].start_sec, 1.6);
  assert.equal(result.total_duration_sec, 4.1);
  assert.match(result.srt, /00:00:01,600 --> 00:00:04,100/);
  assert.match(result.srt, /API: 25 запросов/);
  assert.doesNotMatch(result.srt, /Эй пи ай/);
  assert.throws(() => buildTimings([{ id: 'bad' }], [NaN]));
});

test('heavy tasks are serialized and a failed task does not poison the queue', async () => {
  const queue = new TaskQueue(), trace = [];
  const first = queue.run(async () => { trace.push('first-start'); await new Promise(resolve => setTimeout(resolve, 20)); trace.push('first-end'); throw new Error('expected'); });
  const second = queue.run(async () => { trace.push('second'); return 42; });
  await assert.rejects(first, /expected/);
  assert.equal(await second, 42);
  assert.deepEqual(trace, ['first-start', 'first-end', 'second']);
});

test('subprocess arguments are passed literally rather than interpreted as shell syntax', async () => {
  const text = '$(echo secret); & arbitrary | command';
  const result = await run(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', text], { cwd: root });
  assert.equal(result.stdout, text);
});

test('NVENC must encode real frames or the software encoder is selected', async () => {
  let probe;
  assert.equal(await chooseEncoder(async (cmd, args) => { probe = [cmd, ...args]; }), 'h264_nvenc');
  assert.equal(probe[0], 'ffmpeg');
  assert.ok(probe.includes('-frames:v') && probe.includes('h264_nvenc'));
  assert.equal(await chooseEncoder(async () => { throw new Error('No NVENC device'); }), 'libx264');
});

test('long local jobs preserve request headers, binary responses and caller cancellation', async t => {
  const server = http.createServer((request, response) => {
    if (request.url === '/wait') return;
    if (request.url === '/redirect') { response.writeHead(307, { location: '/speech' }).end(); return; }
    if (request.headers.authorization !== 'Bearer test') { response.writeHead(401).end(); return; }
    response.writeHead(200, { 'content-type': 'audio/wav' });
    response.write(Buffer.from([0, 255]));
    request.pipe(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const init = { method: 'POST', headers: new Headers({ authorization: 'Bearer test' }), body: 'ok' };
  const audio = await localFetch(url + '/speech', init);
  assert.equal(audio.headers.get('content-type'), 'audio/wav');
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), Uint8Array.of(0, 255, 111, 107));
  const redirect = await localFetch(url + '/redirect', init);
  assert.equal(redirect.status, 307);
  await redirect.body.cancel();
  await assert.rejects(localFetch(url + '/wait', { ...init, signal: AbortSignal.timeout(50) }), { name: 'AbortError' });
});

test('browser URLs reject executable schemes and embedded credentials', () => {
  assert.equal(checkedUrl('http://host.docker.internal:3000/demo'), 'http://host.docker.internal:3000/demo');
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'http://user:password@example.com']) assert.throws(() => checkedUrl(url));
});

test('v2 save always carries a title, a prompt, the render path and at least one change', async () => {
  const { v2SaveArguments } = await import('../studio-mcp/tools.mjs');
  assert.deepEqual(v2SaveArguments({ message: ' First\n demo ' }, 'final.mp4'),
    ['save', '-m', 'First demo', '--prompt', 'First demo', '--render', 'final.mp4', '--change', 'video final.mp4: First demo']);
  assert.deepEqual(v2SaveArguments({ message: 'Fix', prompt: 'make it shorter', model: 'claude',
    changes: ['0:04-0:09 voice scene_a.wav: new line'], resolves: ['c2'] }, null),
    ['save', '-m', 'Fix', '--prompt', 'make it shorter', '--model', 'claude',
      '--change', '0:04-0:09 voice scene_a.wav: new line', '--resolves', 'c2']);
  assert.throws(() => v2SaveArguments({ message: '  ' }));
  assert.throws(() => v2SaveArguments({ message: 'x', resolves: ['--push'] }));
});

test('a diff-preview log left in a video folder moves to .render, unless a saved version tracks it', async () => {
  const { previewLogDirectory } = await import('../studio-mcp/tools.mjs');
  const project = path.join(root, 'videos', 'legacy-log');
  await fs.mkdir(project, { recursive: true });
  await run('git', ['init', '--quiet', '.'], { cwd: project });
  const legacy = path.join(project, 'v2-preview.log');
  await fs.writeFile(legacy, 'older run\n');
  const scratch = await previewLogDirectory(project);
  assert.equal(scratch, path.join(project, '.render'));
  assert.equal(await fs.readFile(path.join(scratch, 'v2-preview.log'), 'utf8'), 'older run\n');
  await assert.rejects(fs.stat(legacy), { code: 'ENOENT' });
  await fs.writeFile(legacy, 'saved in a version\n');
  await run('git', ['add', 'v2-preview.log'], { cwd: project });
  await previewLogDirectory(project);
  assert.equal(await fs.readFile(legacy, 'utf8'), 'saved in a version\n');
  assert.equal(await fs.readFile(path.join(scratch, 'v2-preview.log'), 'utf8'), 'older run\n');
});

test('render colors and zooms are numeric and bounded inputs; invalid viewports fail', () => {
  assert.deepEqual(gradientColors('#0f172a,#312e81'), [[15, 23, 42], [49, 46, 129]]);
  assert.throws(() => gradientColors('red;movie=/etc/passwd'));
  assert.throws(() => zoomFilter([], { width: 0, height: 0 }));
  const filter = zoomFilter([{ type: 'click', x: 960, y: 540, t_sec: 2 }, { type: 'click', x: NaN, y: 3, t_sec: 1 }]);
  assert.doesNotMatch(filter, /NaN|undefined|Infinity/);
  assert.match(filter, /min\(1\.25/);
});
