import http from 'node:http';
import fs from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { TaskQueue } from '../studio/helpers/common.mjs';
import { ttsGenerate, captureUi, renderVideo, buildSlidev, v2Control, inspectMedia, shutdownPreviews } from './tools.mjs';

const queue = new TaskQueue();
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const file = z.string().min(1).max(1000);
const step = z.object({
  type: z.enum(['goto', 'waitForSelector', 'click', 'hover', 'type', 'scroll', 'wait', 'screenshot', 'highlight']),
  scene_id: id.optional(), selector: z.string().max(1000).optional(), url: z.string().url().optional(),
  text: z.string().max(4000).optional(), name: id.optional(),
  x: z.number().min(0).max(3840).optional(), y: z.number().min(0).max(2160).optional(),
  dx: z.number().min(-10000).max(10000).optional(), dy: z.number().min(-10000).max(10000).optional(),
  duration_ms: z.number().min(0).max(600000).optional(), duration_sec: z.number().min(0).max(600).optional(),
  at_sec: z.number().min(0).max(3600).optional(), delay_ms: z.number().min(10).max(500).optional(),
  timeout_ms: z.number().min(100).max(60000).optional(),
});
const renderMode = z.enum(['demo_ui', 'brag_hyperframes', 'slides_video', 'remotion']);
const layout = z.enum(['window', 'full']);
const renderScene = z.object({
  id: id.optional(), mode: renderMode.optional(), layout: layout.optional(),
  silent: z.boolean().optional().describe('Require duration_sec and omit narration for a silent scene. Effects are optional.'),
  motion: z.object({
    template: z.enum(['title', 'chart', 'orbit']), title: z.string().trim().min(1).max(96),
    subtitle: z.string().max(144).optional(), accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    data: z.array(z.object({ label: z.string().trim().min(1).max(40), value: z.number().finite().min(0).max(999999999) })).min(1).max(6).optional(),
  }).strict().optional(),
  effects: z.array(z.object({ path: file, at_sec: z.number().min(0).max(602).optional(),
    gain: z.number().min(0).max(1).optional() }).strict()).max(8).optional(),
  source_video: file.optional(), narration_audio: file.optional(), subtitle_text: z.string().max(2000).optional(),
  actions_json: file.optional(), subtitles_srt: file.optional(), source_start_sec: z.number().min(0).max(3600).optional(),
  image_path: file.optional(), html_path: file.optional(), composition_dir: file.optional(),
  asset_paths: z.array(file).max(100).optional(), duration_sec: z.number().positive().max(600).optional(),
});

// A client may say where this checkout lives on its own computer: the Claude
// Code entry written by scripts/connect-claude-code.mjs sends it in a header.
function hostDirectory(req) {
  try {
    const value = decodeURIComponent(String(req.headers['x-studio-host-dir'] || '')).trim();
    return value && value.length <= 400 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
  } catch { return null; }
}

function instructionsFor(hostDir) {
  const where = hostDir ? `On this computer the checkout is ${hostDir}` : 'If you do not know where that checkout is, ask the user';
  return [
    'Local media studio for UI demos, HyperFrames teasers, Remotion titles, charts and 3D, and Slidev decks.',
    `Every /workspace/... path in tool inputs and results is the workspace/ folder of the media-studio checkout on the host. ${where}.`,
    'Before the first job read AGENTS.md in that checkout (production rules and the route table) and workspace/brand/brand.md. The reviewed third-party skills (brag, the slide kit) are in its .agents/ folder.',
    'A call answers once, when the work is finished, without progress messages; speech and renders take minutes.',
  ].join(' ');
}

function buildServer(hostDir) {
  const server = new McpServer({ name: 'media-studio', version: '2.0.0' }, { instructions: instructionsFor(hostDir) });
  const register = (name, description, inputSchema, handler) => server.registerTool(name, { description, inputSchema }, args => queue.run(async () => {
    try {
      const result = await handler(args);
      if (name === 'inspect_media') return { content: [{ type: 'text', text: JSON.stringify({ files: result.files }) }, ...result.content] };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      console.error(`[${name}]`, error.message);
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  }));
  register('tts_generate', 'Generate or patch scene speech. Reuse audio by text, model and voice-reference hashes. Preserve scene IDs; scene_updates edits existing scenes only. Timings align to video frames; unload TTS in finally.', {
    project_slug: id, voice: id.optional(), language: z.string().optional(),
    provider: z.enum(['auto', 'local']).optional(), pause_ms: z.number().int().min(0).max(2000).optional(),
    fps: z.union([z.literal(30), z.literal(60)]).optional(), reuse_cache: z.boolean().default(true),
    force_scene_ids: z.array(id).max(50).optional(), auto_unload: z.boolean().default(true),
    scenes: z.array(z.object({ id, tts_text: z.string().min(1).max(2000), subtitle_text: z.string().min(1).max(2000) })).min(1).max(50).optional(),
    scene_updates: z.array(z.object({ id, tts_text: z.string().min(1).max(2000).optional(), subtitle_text: z.string().min(1).max(2000).optional() })).min(1).max(50).optional(),
  }, ttsGenerate);
  register('capture_ui', 'Record a headless UI with cursor and screenshots. scene_ids records a contiguous selected range; use separate calls for disjoint scenes. Replay preceding/setup steps before the final interval. Returns per-scene clips/actions for render_video scene_updates.', {
    project_slug: id, base_url: z.string().url().optional(), auth_profile: id.optional(), timings_json: file.optional(),
    viewport: z.object({ width: z.number().int().min(640).max(3840), height: z.number().int().min(360).max(2160) }).optional(),
    fps: z.union([z.literal(30), z.literal(60)]).optional(), steps: z.array(step).max(250).optional(),
    scene_ids: z.array(id).min(1).max(50).optional(), setup_steps: z.array(step).max(250).optional(),
  }, captureUi);
  register('render_video', 'Incremental 1080p. Supply scenes first, then scene_updates by id or sync_tts. For remotion pass motion with a title, chart (data rows) or 3D orbit template. Optional local image_path for title. Set layout full for edge-to-edge output. Local effects mix over speech or explicit silent scenes. Returns rendered/reused scene IDs.', {
    project_slug: id, mode: renderMode.optional(), layout: layout.optional(),
    source_video: file.optional(), narration_audio: file.optional(), subtitles_srt: file.optional(), actions_json: file.optional(), timings_json: file.optional(),
    burn_subtitles: z.boolean().optional(), zoom_on_clicks: z.boolean().optional(),
    brand_bg: z.string().max(150).optional(), output_name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\.mp4$/).optional(),
    fps: z.union([z.literal(30), z.literal(60)]).optional(), pause_ms: z.number().int().min(0).max(2000).optional(),
    reuse_cache: z.boolean().default(true), force_scene_ids: z.array(id).max(100).optional(), sync_tts: z.boolean().default(false),
    intro_text: z.string().max(180).optional(), outro_text: z.string().max(180).optional(), composition_dir: file.optional(),
    scenes: z.array(renderScene).min(1).max(100).optional(), scene_updates: z.array(renderScene.extend({ id })).min(1).max(100).optional(),
  }, renderVideo);
  register('build_slidev', 'Export a workspace-local Slidev deck as PDF/PNG/SPA, or manage the single preview on port 3030.', {
    project_slug: id, slides_md_path: file.optional(), action: z.enum(['export_pdf', 'export_png', 'build_spa', 'start_preview', 'stop_preview']),
  }, buildSlidev);
  register('v2_control', 'Local-only version control in /workspace/videos/<project_slug>. Cloud login/push are unavailable. save needs message (one-line title) and prompt (the user request, verbatim). changes lists what changed in v2 form "[time] [added|retimed] <text|captions|graphics|video|voice|music|sfx> <file in project>: what the viewer sees", e.g. "0:04-0:09 voice scene_details.wav: clearer narration"; when omitted, one whole-video change is recorded. resolves marks fixed diff comments (c1, c3).', {
    project_slug: id, action: z.enum(['init', 'status', 'save', 'log', 'comments', 'restore', 'start_diff', 'stop_diff']),
    message: z.string().max(1000).optional(), prompt: z.string().max(8000).optional(), version: z.string().regex(/^v?\d+$/).optional(),
    changes: z.array(z.string().min(3).max(400)).max(40).optional(),
    resolves: z.array(z.string().regex(/^c\d+$/)).max(40).optional(),
    model: z.string().max(100).optional(),
  }, v2Control);
  register('inspect_media', 'Extract evenly spaced MP4 frames or PDF pages as MCP image blocks. The agent must inspect these images and fix visual defects before delivery.', {
    file_path: file, frame_count: z.number().int().min(1).max(12).default(6),
  }, inspectMedia);
  return server;
}

function permittedRequest(req) {
  const allowed = new Set((process.env.STUDIO_ALLOWED_HOSTS || 'localhost,127.0.0.1,host.docker.internal,studio,::1').split(','));
  try {
    if (!allowed.has(new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, ''))) return false;
    if (req.headers.origin && !allowed.has(new URL(req.headers.origin).hostname.replace(/^\[|\]$/g, ''))) return false;
  } catch { return false; }
  const token = process.env.STUDIO_MCP_TOKEN;
  if (token) {
    const actual = Buffer.from(req.headers.authorization || ''), expected = Buffer.from(`Bearer ${token}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
  }
  return true;
}

const app = http.createServer(async (req, res) => {
  if (req.url === '/demo' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(await fs.readFile(new URL('./demo.html', import.meta.url))); return;
  }
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '2.0.0', transport: 'streamable-http', tools: 6 })); return;
  }
  if (req.url !== '/mcp') { res.writeHead(404); res.end(); return; }
  if (!permittedRequest(req)) { res.writeHead(403); res.end('Forbidden host, origin or bearer token'); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
  let server, transport;
  try {
    if (!String(req.headers['content-type'] || '').includes('application/json')) { res.writeHead(415); res.end(); return; }
    let size = 0;
    const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > 2_000_000) { res.writeHead(413); res.end(); return; } chunks.push(chunk); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { res.writeHead(400); res.end('Invalid JSON'); return; }
    server = buildServer(hostDirectory(req));
    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    console.error('MCP request failed:', error.message);
    if (!res.headersSent) { res.writeHead(500); res.end('MCP request failed; check studio logs'); }
  }
});
app.requestTimeout = 3_600_000;
app.listen(Number(process.env.PORT || 8090), '0.0.0.0', () => console.log('media-studio MCP listening on :8090/mcp'));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  await shutdownPreviews(); app.close(); process.exit(0);
});
