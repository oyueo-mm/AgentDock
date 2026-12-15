// Bundles the extension into dist/. Each entry is a self-contained IIFE/ESM file.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const out = 'dist';
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const common = { bundle: true, target: 'chrome116', minify: false, sourcemap: false, logLevel: 'warning', legalComments: 'none' };
await build({ ...common, entryPoints: { 'background/sw': 'src/background/sw.ts' }, outdir: out, format: 'esm' });
await build({
  ...common,
  entryPoints: {
    'content/claude-main': 'src/content/claude-main.ts',
    'content/claude-isolated': 'src/content/claude-isolated.ts',
    'sidepanel/sidepanel': 'src/sidepanel/sidepanel.ts',
    'analytics/analytics': 'src/analytics/analytics.ts',
    'dashboard/dashboard': 'src/dashboard/dashboard.ts',
    offscreen: 'src/offscreen/offscreen.ts',
  },
  outdir: out,
  format: 'iife',
});
await cp('public', out, { recursive: true });
await cp('src/sidepanel/sidepanel.html', `${out}/sidepanel/sidepanel.html`);
await cp('src/sidepanel/sidepanel.css', `${out}/sidepanel/sidepanel.css`);
await cp('src/analytics/analytics.html', `${out}/analytics/analytics.html`);
await cp('src/analytics/analytics.css', `${out}/analytics/analytics.css`);
await cp('src/dashboard/dashboard.html', `${out}/dashboard/dashboard.html`);
await cp('src/dashboard/dashboard.css', `${out}/dashboard/dashboard.css`);
await cp('src/offscreen/offscreen.html', `${out}/offscreen.html`);
console.log('built dist/');
