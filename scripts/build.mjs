// Bundles the demo app and the library (ESM + IIFE global) with esbuild.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, statSync } from 'node:fs';

const watch = process.argv.includes('--watch');
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/lib', { recursive: true });

const common = { bundle: true, target: 'es2020', sourcemap: true, logLevel: 'info' };

await Promise.all([
  build({ ...common, entryPoints: ['src/web/main.ts'], outfile: 'dist/app.js', format: 'esm', minify: true }),
  build({ ...common, entryPoints: ['src/lib.ts'], outfile: 'dist/lib/tracebar.esm.js', format: 'esm' }),
  build({ ...common, entryPoints: ['src/lib.ts'], outfile: 'dist/lib/tracebar.min.js', format: 'iife', globalName: 'Tracebar', minify: true }),
  build({ ...common, entryPoints: ['src/core/index.ts'], outfile: 'dist/lib/tracebar-core.esm.js', format: 'esm' }),
  // Node server: one self-contained CJS file, no node_modules needed at runtime.
  build({ ...common, entryPoints: ['server/server.ts'], outfile: 'dist/server.cjs', format: 'cjs', platform: 'node', target: 'node20', external: ['bufferutil', 'utf-8-validate'] }),
]);
cpSync('src/web/index.html', 'dist/index.html');
cpSync('src/web/style.css', 'dist/style.css');
cpSync('src/web/favicon.svg', 'dist/favicon.svg');
cpSync('examples', 'dist/examples', { recursive: true });
for (const f of ['app.js', 'lib/tracebar.min.js', 'lib/tracebar-core.esm.js']) {
  console.log(`${f}: ${(statSync('dist/' + f).size / 1024).toFixed(1)} KiB`);
}
