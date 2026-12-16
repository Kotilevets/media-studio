import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { safePath, readJson, writeJson, run, probe, isMain } from './common.mjs';
import { motionSource } from './motion.mjs';
import { smartCameraFilter } from './camera.mjs';

// libass sizes SRT text against a 288-line canvas, so FontSize 12 is about
// 45 px in 1080p (FontSize 22 was 82 px and hid a third of the interface).
export const SUBTITLE_STYLE = 'FontName=Inter,FontSize=12,Outline=1,Shadow=0,MarginV=16,MarginL=30,MarginR=30';

export function gradientColors(value = '#0f172a,#312e81') {
  const colors = value.match(/#[0-9a-fA-F]{6}\b/g);
  if (!colors || colors.length > 2) throw new Error('brand_bg must contain one or two six-digit hex colors');
  return colors.map(color => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16)));
}

async function backgrounds(directory, brand) {
  const colors = gradientColors(brand), first = colors[0], second = colors[1] || first;
  const width = 1920, height = 1080, rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const t = (x / width + y / height) / 2;
    for (let channel = 0; channel < 3; channel++) rgb[(y * width + x) * 3 + channel] = Math.round(first[channel] * (1 - t) + second[channel] * t);
  }
  const background = await safePath(path.join(directory, 'background.ppm'));
  await fs.writeFile(background, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]));
  const fw = 1728, fh = 972, radius = 28, alpha = Buffer.alloc(fw * fh);
  for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
    const dx = Math.max(radius - x, 0, x - (fw - radius - 1));
    const dy = Math.max(radius - y, 0, y - (fh - radius - 1));
    alpha[y * fw + x] = dx * dx + dy * dy <= radius * radius ? 255 : 0;
  }
  const mask = await safePath(path.join(directory, 'mask.pgm'));
  await fs.writeFile(mask, Buffer.concat([Buffer.from(`P5\n${fw} ${fh}\n255\n`), alpha]));
  return { background, mask };
}

export function zoomFilter(actions = [], viewport = { width: 1920, height: 1080 }, fps = 30, full = false) {
  if (![viewport.width, viewport.height].every(value => Number.isFinite(value) && value > 0)) throw new Error('Invalid action viewport');
  const events = actions.filter(a => ['click', 'highlight'].includes(a.type) && [a.t_sec, a.x, a.y].every(Number.isFinite)).slice(0, 40);
  const pulses = events.map(action => {
    const start = Math.max(0, action.t_sec - 0.2).toFixed(4), end = (Math.max(0, action.t_sec - 0.2) + 2.4).toFixed(4);
    return `if(between(on/${fps},${start},${end}),pow(sin(PI*(on/${fps}-${start})/2.4),2),0)`;
  });
  const z = `min(1.25,1${pulses.map(p => `+0.18*(${p})`).join('')})`;
  const cx = `iw/2${events.map((a, i) => `+(${(a.x / viewport.width - 0.5).toFixed(6)}*iw)*(${pulses[i]})`).join('')}`;
  const cy = `ih/2${events.map((a, i) => `+(${(a.y / viewport.height - 0.5).toFixed(6)}*ih)*(${pulses[i]})`).join('')}`;
  return `zoompan=z='${z}':x='max(0,min(iw-iw/zoom,${cx}-iw/zoom/2))':y='max(0,min(ih-ih/zoom,${cy}-ih/zoom/2))':d=1:s=${full ? '1920x1080' : '1728x972'}:fps=${fps}`;
}

async function syntheticSource(plan, directory, duration) {
  if (plan.mode === 'remotion') return motionSource(plan, directory);
  if (plan.mode === 'brag_hyperframes') {
    const composition = await safePath(plan.composition_dir, { mustExist: true, directory: true });
    const rendered = await safePath(path.join(directory, 'hyperframes.mp4'));
    await run('hyperframes', ['render', composition, '--output', rendered], { cwd: composition, timeout: 1_800_000,
      env: { NODE_OPTIONS: '--max-old-space-size=2048' } });
    return rendered;
  }
  const scenes = plan.scenes || [];
  if (!scenes.length) throw new Error('slides_video requires scenes with image_path or html_path and duration_sec');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true, args: ['--disable-gpu', '--disable-dev-shm-usage'] });
  const parts = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    for (let index = 0; index < scenes.length; index++) {
      const scene = scenes[index];
      let image;
      if (scene.image_path) image = await safePath(scene.image_path, { mustExist: true });
      else if (scene.html_path) {
        const html = await safePath(scene.html_path, { mustExist: true });
        // A workspace-local HTTP server can be supplied for HTML with root-relative assets.
        await page.goto(pathToFileURL(html).href, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts.ready);
        image = await safePath(path.join(directory, `slide-${index}.png`));
        await page.screenshot({ path: image, animations: 'disabled' });
      } else throw new Error('Synthetic scene needs image_path or html_path');
      const seconds = Number(scene.duration_sec);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) throw new Error('Invalid synthetic scene duration');
      const part = await safePath(path.join(directory, `part-${index}.mp4`));
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-i', image, '-t', String(seconds),
        '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1',
        '-r', '30', '-an', '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p', part]);
      parts.push(part);
    }
  } finally { await browser.close(); }
  const list = await safePath(path.join(directory, 'parts.txt'));
  await fs.writeFile(list, parts.map(file => `file '${file.replaceAll("'", "'\\''")}'`).join('\n'));
  const result = await safePath(path.join(directory, 'synthetic.mp4'));
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-t', String(duration), '-c', 'copy', result]);
  return result;
}

export async function chooseEncoder(execute = run) {
  // NVENC rejects frames below its minimum size (128x128 always failed and
  // silently forced the CPU encoder), so the probe uses a supported frame size.
  try {
    await execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=30',
      '-frames:v', '2', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { timeout: 20_000 });
    return 'h264_nvenc';
  } catch { return 'libx264'; }
}

export async function compose(plan) {
  const output = await safePath(plan.output_path);
  const directory = await safePath(plan.work_dir || path.join(path.dirname(output), '.render'));
  await fs.mkdir(directory, { recursive: true });
  const narration = await safePath(plan.narration_audio, { mustExist: true });
  const audio = await probe(narration);
  const duration = plan.video_only ? Number(plan.frame_count) / (plan.fps === 60 ? 60 : 30) : audio.duration;
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid render duration');
  const source = plan.mode === 'demo_ui' ? await safePath(plan.source_video, { mustExist: true }) : await syntheticSource(plan, directory, duration);
  const full = plan.layout === 'full';
  const decoration = full ? null : await backgrounds(directory, plan.brand_bg);
  let actions = { actions: [], viewport: { width: 1920, height: 1080 } };
  if (plan.actions_json) actions = await readJson(plan.actions_json);
  const fps = plan.fps === 60 ? 60 : 30;
  const zoom = plan.camera === 'smart' ? smartCameraFilter(actions.actions, actions.viewport, fps, full, duration)
    : plan.camera !== 'off' && plan.zoom_on_clicks !== false && (!full || actions.actions?.length)
    ? zoomFilter(actions.actions, actions.viewport, fps, full)
    : full ? 'null' : `scale=1728:972,fps=${fps}`;
  // Title plates are drawn on the product window before the rounded mask, so
  // their corners follow the window instead of sticking out of it.
  const font = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const plates = [];
  for (const [kind, text, enable] of [['intro', plan.intro_text, 'lt(t,2.2)'], ['outro', plan.outro_text, `gte(t,${Math.max(0, duration - 2.2)})`]]) {
    if (!text) continue;
    const textFile = await safePath(path.join(directory, `${kind}.txt`));
    await fs.writeFile(textFile, String(text).slice(0, 180));
    plates.push(`drawbox=x=0:y=0:w=iw:h=112:color=black@0.75:t=fill:enable='${enable}'`,
      `drawtext=fontfile=${font}:textfile=${textFile}:expansion=none:fontcolor=white:fontsize=38:x=36:y=36:enable='${enable}'`);
  }
  let filter = `[0:v]tpad=stop_mode=clone:stop_duration=${duration.toFixed(3)},fps=${fps},scale=1920:1080,setsar=1,${zoom}${plates.map(item => `,${item}`).join('')}`;
  filter += full ? ',format=yuv420p[framed]'
    : ',format=rgba[fg];[2:v]format=gray[mask];[fg][mask]alphamerge[rounded];[1:v][rounded]overlay=96:54:shortest=1,format=yuv420p[framed]';
  let previous = 'framed';
  if (plan.burn_subtitles && plan.captions_ass) {
    const subtitleFile = await safePath(path.join(directory, 'captions.ass'));
    await fs.writeFile(subtitleFile, plan.captions_ass);
    filter += `;[${previous}]ass=filename=${subtitleFile}[captioned]`;
    previous = 'captioned';
  } else if (plan.burn_subtitles && plan.subtitles_srt) {
    const subtitleFile = await safePath(path.join(directory, 'captions.srt'));
    await fs.copyFile(await safePath(plan.subtitles_srt, { mustExist: true }), subtitleFile);
    filter += `;[${previous}]subtitles=filename=${subtitleFile}:force_style='${SUBTITLE_STYLE}'[captioned]`;
    previous = 'captioned';
  }
  const graph = await safePath(path.join(directory, 'compose.ffgraph'));
  await fs.writeFile(graph, filter);
  const base = ['-hide_banner', '-loglevel', 'error', '-y', '-threads', '4', '-filter_complex_threads', '2',
    '-i', source, ...(full ? [] : ['-loop', '1', '-framerate', String(fps), '-i', decoration.background,
      '-loop', '1', '-framerate', String(fps), '-i', decoration.mask]), '-i', narration,
    '-filter_complex_script', graph, '-map', `[${previous}]`,
    ...(plan.video_only ? ['-an', '-frames:v', String(plan.frame_count)] : ['-map', full ? '1:a:0' : '3:a:0', '-t', String(duration), '-c:a', 'aac', '-b:a', '192k']),
    '-r', String(fps), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-video_track_timescale', '90000'];
  let codec = plan.encoder || await chooseEncoder();
  if (!['h264_nvenc', 'libx264'].includes(codec)) throw new Error('Unsupported encoder');
  const encode = current => run('ffmpeg', [...base, '-c:v', current,
    '-profile:v', 'high', '-level:v', '4.2', '-bf', '0', '-g', String(fps * 2),
    ...(current === 'h264_nvenc' ? ['-preset', 'p4', '-cq', '21'] : ['-preset', 'fast', '-crf', '21']), output], { timeout: 1_800_000 });
  try { await encode(codec); }
  catch (error) { if (codec !== 'h264_nvenc' || plan.allow_fallback === false) throw error; codec = 'libx264'; await encode(codec); }
  const info = await probe(output);
  const video = info.streams.find(stream => stream.codec_type === 'video');
  if (!video || video.width !== 1920 || video.height !== 1080 || Math.abs(info.duration - duration) > 0.2 ||
    (plan.video_only && Number(video.nb_frames) !== plan.frame_count)) throw new Error('Rendered media failed resolution/duration/frame-count validation');
  const result = { file_path: output, size_bytes: info.size, duration_sec: info.duration, codec, width: video.width, height: video.height };
  if (plan.write_result !== false) await writeJson(path.join(path.dirname(output), 'render-result.json'), result);
  return result;
}

if (isMain(import.meta.url)) compose(await readJson(process.argv[2])).then(value => console.log(JSON.stringify(value))).catch(error => { console.error(error.stack); process.exitCode = 1; });
