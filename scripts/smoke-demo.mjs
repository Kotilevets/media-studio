import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { localFetch } from '../studio/helpers/local-http.mjs';

const client = new Client({ name: 'media-studio-smoke', version: '2.4.0' });
const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8090/mcp'), {
  fetch: localFetch,
  requestInit: { headers: process.env.STUDIO_MCP_TOKEN ? { Authorization: `Bearer ${process.env.STUDIO_MCP_TOKEN}` } : {} },
});
await client.connect(transport);
try {
  const tools = await client.listTools();
  if (tools.tools.length !== 7) throw new Error('Expected seven MCP tools');
  if (process.argv.includes('--check-mcp')) {
    const render = tools.tools.find(tool => tool.name === 'render_video')?.inputSchema.properties;
    if (!render?.mode?.enum?.includes('remotion') || !render?.scenes?.items?.properties?.effects || !render.camera || !tools.tools.some(t=>t.name==='plan_video')) {
      throw new Error('The active server does not expose Media Studio 2.4 scene controls');
    }
    const rejected = await client.callTool({ name: 'inspect_media', arguments: { file_path: '/etc/passwd' } });
    if (!rejected.isError) throw new Error('Path isolation check failed');
    console.log('OK: MCP handshake, seven tools and path isolation');
  } else {
    const project_slug = 'first-demo';
    const call = async (name, args) => {
      console.log(`Running ${name}...`);
      const response = await client.callTool({ name, arguments: { project_slug, ...args } }, undefined, { timeout: 1_800_000 });
      if (response.isError) throw new Error(JSON.stringify(response.content));
      return JSON.parse(response.content.find(block => block.type === 'text').text);
    };
    await call('v2_control', { action: 'init' });
    const audio = await call('tts_generate', { scenes: [
      { id: 'overview', tts_text: 'Это медиастудия. Она превращает готовый сценарий в озвученную демонстрацию продукта.', subtitle_text: 'Это media-studio. Она превращает готовый сценарий в озвученную демонстрацию продукта.' },
      { id: 'details', tts_text: 'Откроем очередь проектов. Каждая задача проходит озвучку, съёмку интерфейса и проверку готовых кадров.', subtitle_text: 'Откроем очередь проектов. Каждая задача проходит TTS, съёмку UI и проверку готовых кадров.' },
    ] });
    const capture = await call('capture_ui', { base_url: 'http://127.0.0.1:8090/demo', steps: [
      { type: 'highlight', selector: '#start', scene_id: 'overview' },
      { type: 'click', selector: '#start', scene_id: 'details' },
      { type: 'highlight', selector: '#queue', scene_id: 'details' },
    ] });
    const rendered = await call('render_video', { mode: 'demo_ui', source_video: capture.raw_video,
      narration_audio: audio.narration_audio, subtitles_srt: audio.subtitles_srt, actions_json: capture.actions_json,
      intro_text: 'Media Studio', outro_text: 'От сценария к готовому видео' });
    await call('v2_control', { action: 'save', message: 'First narrated UI demo', prompt: 'Generate the bundled two-scene media-studio demonstration with the reference voice.' });
    const inspection = await call('inspect_media', { file_path: rendered.file_path, frame_count: 6 });
    console.log(JSON.stringify({ rendered, inspection }, null, 2));
    console.log('Review the six images with your vision-capable agent before delivering the video.');
  }
} finally { await client.close(); }
