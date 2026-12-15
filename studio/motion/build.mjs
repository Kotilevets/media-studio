import { bundle } from '@remotion/bundler';
import path from 'node:path';

// Only the checked-in React entry point is compiled. No workspace JS or
// dependencies get loaded by the renderer at request time.
await bundle({
  entryPoint: path.join(import.meta.dirname, 'src/index.jsx'),
  outDir: path.join(import.meta.dirname, 'dist'),
  enableCaching: false,
  gitSource: null,
});
