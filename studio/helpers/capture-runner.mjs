import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { safePath, readJson, writeJson, run, sleep, isMain, slug } from './common.mjs';
import { fileHash, timingSignature } from './artifact-cache.mjs';
import { privacyFilter, stepTime, wordSignature } from './capture-plan.mjs';

export function checkedUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP(S) URL without embedded credentials');
  return url.href;
}

function installCursor() {
  const install = () => {
    if (document.getElementById('__ms_cursor')) return;
    const cursor = document.createElement('div');
    cursor.id = '__ms_cursor';
    cursor.style.cssText = 'position:fixed;left:0;top:0;transform:translate(60px,60px);width:36px;height:42px;pointer-events:none;z-index:2147483647;filter:drop-shadow(0 3px 5px #0007)';
    cursor.innerHTML = '<svg viewBox="0 0 36 42"><path d="M4 3 L4 32 L12 24 L18 38 L24 35 L18 22 L30 22 Z" fill="#fff" stroke="#111827" stroke-width="2"/></svg>';
    document.documentElement.append(cursor);
    window.__msCursorPoint = { x: 60, y: 60 };
    window.__msMove = (x, y, duration = 450) => new Promise(resolve => {
      const from = window.__msCursorPoint, started = performance.now();
      const dx = x - from.x, dy = y - from.y;
      const bend = Math.min(70, Math.hypot(dx, dy) * 0.12);
      const c1 = { x: from.x + dx * 0.3, y: from.y + dy * 0.15 - bend };
      const c2 = { x: from.x + dx * 0.75, y: from.y + dy * 0.9 + bend };
      function frame(now) {
        const raw = Math.min(1, (now - started) / Math.max(1, duration));
        const t = raw * raw * (3 - 2 * raw), u = 1 - t;
        const px = u ** 3 * from.x + 3 * u ** 2 * t * c1.x + 3 * u * t ** 2 * c2.x + t ** 3 * x;
        const py = u ** 3 * from.y + 3 * u ** 2 * t * c1.y + 3 * u * t ** 2 * c2.y + t ** 3 * y;
        cursor.style.transform = `translate(${px}px,${py}px)`;
        if (raw < 1) requestAnimationFrame(frame);
        else { window.__msCursorPoint = { x, y }; resolve(); }
      }
      requestAnimationFrame(frame);
    });
    window.__msRipple = (x, y) => {
      const ring = document.createElement('div');
      ring.className = '__ms_ripple';
      ring.style.cssText = `position:fixed;left:${x - 22}px;top:${y - 22}px;width:44px;height:44px;border-radius:50%;border:3px solid #38bdf8;pointer-events:none;z-index:2147483646;box-sizing:border-box`;
      document.documentElement.append(ring);
      ring.animate([{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.8)', opacity: 0 }], { duration: 650, easing: 'ease-out' }).finished.finally(() => ring.remove());
    };
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
  else install();
}

export async function capture(plan) {
  const output = await safePath(plan.output_dir);
  await fs.mkdir(output, { recursive: true });
  const viewport = plan.viewport || { width: 1920, height: 1080 };
  const filter = privacyFilter(plan.privacy_masks ?? [], viewport);
  if (filter && plan.script_path) throw new Error('Privacy masks require declarative capture steps');
  const timings = plan.timings_json ? await readJson(plan.timings_json) : null;
  const sceneMap = new Map((timings?.scenes || []).map(scene => [String(scene.id), scene]));
  // Validate all requested anchors before opening the browser or interacting with the product.
  const steps = (plan.steps || []).map(step => ({ step, target: stepTime(step, sceneMap) }));
  // Keep the native, unmasked recordings outside the versioned video directory.
  let scratch = output;
  if (filter) {
    const cache = await safePath('.cache/private-captures');
    await fs.mkdir(cache, { recursive: true, mode: 0o700 });
    scratch = await fs.mkdtemp(path.join(cache, 'session-'));
  }
  try {
    return await captureSession(plan, { output, viewport, filter, scratch, timings, sceneMap, steps });
  } finally {
    // Playwright also records popups. Remove the entire disposable directory on errors.
    if (filter) await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function captureSession(plan, { output, viewport, filter, scratch, timings, sceneMap, steps }) {
  const { chromium } = await import('playwright');
  const screenshotsDir = await safePath(path.join(output, 'screenshots'));
  await fs.mkdir(screenshotsDir, { recursive: true });
  const fps = plan.fps === 60 ? 60 : 30;
  const contextOptions = { viewport, deviceScaleFactor: 1,
    recordVideo: { dir: scratch, size: viewport }, reducedMotion: 'no-preference' };
  if (plan.auth_profile) contextOptions.storageState = await safePath(`auth/${plan.auth_profile}.json`, { mustExist: true });
  const timingsSha = timings ? await fileHash(plan.timings_json) : null;
  const browser = await chromium.launch({ headless: true, args: ['--disable-gpu', '--disable-dev-shm-usage'] });
  let context, page, video, begin = 0, prelude = 0, duration = 0;
  const actions = [], screenshots = [];
  try {
    context = await browser.newContext(contextOptions);
    await context.addInitScript(installCursor);
    const pageCreated = performance.now();
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    video = page.video();
    const stable = async () => {
      await page.waitForLoadState('domcontentloaded');
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
      await page.evaluate(() => document.fonts.ready);
      await page.locator('body').waitFor({ state: 'visible' });
      await page.waitForTimeout(160);
    };
    if (plan.base_url) { await page.goto(checkedUrl(plan.base_url), { waitUntil: 'domcontentloaded' }); await stable(); }
    let recording = false;
    const time = () => (performance.now() - begin) / 1000;
    const recordAction = (type, details = {}) => { if (recording) actions.push({ type, t_sec: time(), ...details }); };
    const moveTo = async (x, y, milliseconds = 450) => {
      if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x > viewport.width || y > viewport.height) throw new Error('Cursor point is outside viewport');
      await page.evaluate(({ x, y, milliseconds }) => window.__msMove(x, y, milliseconds), { x, y, milliseconds });
      await page.mouse.move(x, y);
    };
    const screenshot = async (name = `frame-${screenshots.length + 1}`) => {
      if (!/^[\w-]+$/.test(name)) throw new Error('Invalid screenshot name');
      await stable();
      await page.addStyleTag({ content: '#__ms_cursor,.__ms_ripple,.__ms_highlight{visibility:hidden!important}' });
      const filename = await safePath(path.join(screenshotsDir, `${name}.png`));
      const source = filter ? path.join(scratch, `${name}.png`) : filename;
      try { await page.screenshot({ path: source, animations: 'disabled', caret: 'hide' }); }
      finally { await page.evaluate(() => { const styles = [...document.querySelectorAll('style')]; styles.filter(s => s.textContent.includes('#__ms_cursor,.__ms_ripple')).forEach(s => s.remove()); }); }
      screenshots.push(filename);
      return filename;
    };
    const checkDeadline = (step, target) => {
      if (target !== undefined && time() - target > 0.3) {
        throw new Error(`Missed at_word ${step.at_word} in scene ${step.scene_id}. Shorten earlier steps or wait for the UI in setup_steps`);
      }
    };
    const approach = async (x, y, target) => {
      if (target === undefined) return moveTo(x, y);
      await moveTo(x, y, Math.max(0, Math.min(450, (target - time()) * 1000 - 20)));
      if (time() < target) await sleep((target - time()) * 1000);
    };
    const clickAt = async (x, y, details = {}, target) => {
      await approach(x, y, target);
      recordAction('click', { x, y, ...details });
      await page.evaluate(({ x, y }) => window.__msRipple(x, y), { x, y });
      await page.mouse.click(x, y);
    };
    const executeStep = async (step, wordTarget) => {
      const details = { scene_id: step.scene_id, ...(wordTarget === undefined ? {} : { at_word: step.at_word }) };
      checkDeadline(step, wordTarget);
      if (step.keep_visible) {
        const area = await page.locator(step.keep_visible).first().boundingBox();
        if (!area || area.width <= 0 || area.height <= 0 || area.x < 0 || area.y < 0 ||
            area.x + area.width > viewport.width || area.y + area.height > viewport.height)
          throw new Error('keep_visible must identify a visible region inside the current viewport');
        details.keep_visible = area;
      }
      const locator = step.selector ? page.locator(step.selector).first() : null;
      const point = async () => {
        if (!locator) return { x: step.x, y: step.y };
        await locator.scrollIntoViewIfNeeded();
        const box = await locator.boundingBox();
        if (!box) throw new Error(`Element has no visible box: ${step.selector}`);
        checkDeadline(step, wordTarget);
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width, height: box.height };
      };
      switch (step.type) {
        case 'goto': await page.goto(checkedUrl(step.url || plan.base_url), { waitUntil: 'domcontentloaded' }); await stable(); recordAction('goto', { scene_id: step.scene_id }); break;
        case 'waitForSelector': if (!locator) throw new Error('selector required'); await locator.waitFor({ state: 'visible', timeout: step.timeout_ms || 15000 }); break;
        case 'click': { const { x, y, ...size } = await point(); await clickAt(x, y, { ...details, ...size }, wordTarget); break; }
        case 'hover': { const p = await point(); await approach(p.x, p.y, wordTarget); recordAction('hover', { ...p, ...details }); break; }
        case 'type': if (!locator) throw new Error('selector required'); await locator.fill(''); await locator.pressSequentially(step.text || '', { delay: step.delay_ms || 65 }); break;
        case 'scroll': await page.evaluate(({ dy, dx }) => window.scrollBy({ top: dy, left: dx, behavior: 'smooth' }), { dy: step.dy || 500, dx: step.dx || 0 }); await sleep(650); break;
        case 'wait': await sleep(Math.max(0, step.duration_ms ?? ((step.duration_sec || 1) * 1000))); break;
        case 'screenshot': await screenshot(step.name); break;
        case 'highlight': {
          if (!locator) throw new Error('selector required');
          const box = await point();
          await locator.evaluate((element, milliseconds) => {
            const box = element.getBoundingClientRect(), ring = document.createElement('div');
            ring.className = '__ms_highlight';
            ring.style.cssText = `position:fixed;left:${box.x - 5}px;top:${box.y - 5}px;width:${box.width + 10}px;height:${box.height + 10}px;border:3px solid #38bdf8;border-radius:12px;pointer-events:none;z-index:2147483645;box-shadow:0 0 25px #38bdf855`;
            document.documentElement.append(ring); setTimeout(() => ring.remove(), milliseconds);
          }, step.duration_ms || 1400);
          recordAction('highlight', { ...box, ...details });
          break;
        }
        default: throw new Error(`Unsupported capture step: ${step.type}`);
      }
    };
    let activeScene = null;
    const finishScene = async () => {
      if (!activeScene) return;
      const end = activeScene.end_sec + (activeScene.pause_after_sec || 0);
      if (time() > end + 0.3) throw new Error(`Scene ${activeScene.id} exceeded its narration interval; simplify actions or extend the narration`);
      if (time() < end) await sleep((end - time()) * 1000);
    };
    for (const step of plan.setup_steps || []) {
      if (!['screenshot', 'highlight'].includes(step.type)) await executeStep(step);
    }
    await stable();
    begin = performance.now();
    prelude = (begin - pageCreated) / 1000;
    recording = true;
    for (const { step, target } of steps) {
      if (step.scene_id && sceneMap.size && activeScene?.id !== step.scene_id) {
        await finishScene();
        const next = sceneMap.get(String(step.scene_id));
        if (!next || time() > next.start_sec + 0.3) throw new Error('Unknown or out-of-order scene timing');
        activeScene = next;
        if (time() < next.start_sec) await sleep((next.start_sec - time()) * 1000);
      }
      const wordTarget = step.at_word === undefined ? undefined : target;
      const lead = wordTarget !== undefined && ['click', 'hover'].includes(step.type) ? 0.45 : 0;
      if (target !== undefined && time() < target - lead) await sleep((target - lead - time()) * 1000);
      await executeStep(step, wordTarget);
    }
    if (plan.script_path) {
      const script = await import(pathToFileURL(await safePath(plan.script_path, { mustExist: true })).href);
      if (typeof script.default !== 'function') throw new Error('Capture module must export a default async function');
      await script.default({ page, context, moveTo, clickAt, recordAction, screenshot });
    }
    await finishScene();
    if (timings && time() < timings.total_duration_sec) await sleep((timings.total_duration_sec - time()) * 1000);
    if (!screenshots.length) await screenshot('overview');
    await sleep(plan.tail_ms ?? 300);
    duration = time();
  } finally {
    if (context) await context.close();
    await browser.close();
  }
  const original = await video.path();
  const rawWebm = await safePath(path.join(output, 'raw.webm'));
  if (filter) {
    // Redact the source itself before any seeking, scaling, zooming or cutting.
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', original, '-an', '-vf', filter,
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '5', '-b:v', '0', '-crf', '22', rawWebm]);
    for (const filename of new Set(screenshots)) {
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(scratch, path.basename(filename)),
        '-vf', filter, '-frames:v', '1', filename]);
    }
  } else if (original !== rawWebm) { await fs.copyFile(original, rawWebm); await fs.unlink(original); }
  const rawMp4 = await safePath(path.join(output, 'raw.mp4'));
  // Chromium's native recording cadence is resampled to the requested delivery fps.
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(prelude), '-i', rawWebm,
    '-t', String(duration), '-an', '-vf', `fps=${fps}`, '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', rawMp4]);
  const actionsFile = await writeJson(path.join(output, 'actions.json'), { viewport, fps, duration_sec: duration, actions });
  const sceneClips = [];
  if (timings) {
    const clipsDir = await safePath(path.join(output, 'scene-clips'));
    await fs.mkdir(clipsDir, { recursive: true });
    for (const scene of timings.scenes) {
      const id = slug(scene.id);
      const frames = Math.max(1, Math.ceil((scene.duration_sec + (scene.pause_after_sec || 0)) * fps - 1e-7));
      const clip = await safePath(path.join(clipsDir, `${id}.mp4`));
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(scene.start_sec), '-i', rawMp4,
        '-an', '-vf', `tpad=stop_mode=clone:stop_duration=1,fps=${fps},setpts=PTS-STARTPTS`, '-frames:v', String(frames),
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', clip]);
      const localActions = actions.filter(action => action.t_sec >= scene.start_sec && action.t_sec < scene.start_sec + frames / fps)
        .map(action => ({ ...action, t_sec: action.t_sec - scene.start_sec }));
      const localFile = await writeJson(path.join(clipsDir, `${id}-actions.json`), { viewport, fps, actions: localActions });
      sceneClips.push({ id, source_video: clip, actions_json: localFile, duration_sec: frames / fps });
    }
  }
  const result = { raw_video: rawMp4, raw_webm: rawWebm, actions_json: actionsFile, screenshots,
    ...(filter ? { privacy_masks: plan.privacy_masks } : {}),
    ...(steps.some(({ step }) => step.at_word !== undefined) ? { word_signature: wordSignature(timings) } : {}),
    duration_sec: duration, timings_sha256: timingsSha, timings_signature: timings ? timingSignature(timings) : null, scene_clips: sceneClips };
  await writeJson(path.join(output, 'capture-result.json'), result);
  return result;
}

if (isMain(import.meta.url)) capture(await readJson(process.argv[2])).then(value => console.log(JSON.stringify(value))).catch(error => { console.error(error.stack); process.exitCode = 1; });
