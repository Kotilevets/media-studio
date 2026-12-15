import fs from 'node:fs/promises';
import path from 'node:path';
import { renderMedia, selectComposition } from '@remotion/renderer';

export async function renderMotion(inputProps, outputLocation) {
  const browserExecutable = process.env.HYPERFRAMES_BROWSER_PATH;
  if (!browserExecutable) throw new Error('Remotion needs the studio Chromium executable');
  await fs.access(browserExecutable, fs.constants.X_OK);
  const options = {
    serveUrl: path.join(import.meta.dirname, 'dist'), inputProps, browserExecutable,
    chromiumOptions: { gl: 'swangle' }, logLevel: 'error',
  };
  const composition = await selectComposition({ ...options, id: 'StudioScene' });
  if (composition.durationInFrames !== inputProps.frames || composition.fps !== inputProps.fps) {
    throw new Error('Remotion metadata does not match the scene timing');
  }
  // Keep the 4 GiB studio budget, including Chromium and the 3D renderer.
  await renderMedia({
    ...options, composition, outputLocation, overwrite: true, concurrency: 1,
    codec: 'h264', crf: 15, x264Preset: 'veryfast', muted: true,
    imageFormat: 'jpeg', jpegQuality: 96, pixelFormat: 'yuv420p',
  });
}
