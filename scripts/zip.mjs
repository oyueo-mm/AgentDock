// Packs dist/ into release/agentdock-<version>.zip (requires `zip` on PATH; CI has it).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const { version } = JSON.parse(readFileSync('dist/manifest.json', 'utf8'));
mkdirSync('release', { recursive: true });
const out = path.resolve(`release/agentdock-${version}.zip`);
rmSync(out, { force: true });
execFileSync('zip', ['-qr', out, '.'], { cwd: 'dist', stdio: 'inherit' });
console.log(out);
