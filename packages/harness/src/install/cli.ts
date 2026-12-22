/**
 * harness-install — writes the disabled harness skeleton into a local checkout of another repo.
 *   node dist/harness-install.mjs --target ../YachtLab --repo owner/YachtLab --check test --check lint \
 *        [--protect supabase/] [--per-day 1] [--active 1] [--base main] [--force]
 * Never touches the network, secrets, or repository settings. Review the diff and open a PR yourself.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessConfig } from '../github/types.js';
import { planInstall, type InstallOptions } from './plan.js';

const argv = process.argv.slice(2);
const all = (n: string) => argv.flatMap((a, i) => (a === `--${n}` && argv[i + 1] ? [argv[i + 1]!] : []));
const one = (n: string) => all(n)[0];
const num = (n: string) => (one(n) === undefined ? undefined : Number(one(n)));

function main(): void {
  const target = one('target');
  const repo = one('repo');
  if (!target || !repo) throw new Error('--target <dir> and --repo <owner/name> are required');
  const here = dirname(fileURLToPath(import.meta.url)); // packages/harness/dist
  const pkg = resolve(here, '..');
  const read = (p: string) => readFileSync(join(pkg, p), 'utf8');
  const doc = read('../../docs/harness/routine-prompt.md');
  const prompt = doc.slice(doc.indexOf('\n---\n') + 5).trimStart();
  const opts: InstallOptions = {
    repo,
    baseBranch: one('base'),
    checks: all('check'),
    protect: all('protect'),
    maxDispatchPerDay: num('per-day'),
    maxActiveTasks: num('active'),
    models: (JSON.parse(read('../../.harness/config.json')) as HarnessConfig).models,
  };
  const files = planInstall(opts, {
    dispatchTemplate: read('templates/workflows/harness-dispatch.yml'),
    guardTemplate: read('templates/workflows/harness-guard.yml'),
    cli: read('dist/harness-cli.mjs'),
    workerPrompt: prompt.replaceAll('AgentDock 저장소', `${repo} 저장소`),
  });
  if (!existsSync(target)) throw new Error(`target ${target} does not exist`);
  const root = realpathSync(resolve(target));
  const force = argv.includes('--force');
  // Refuse symlinks anywhere between the target root and each file (writes must stay inside the target).
  const assertInside = (rel: string) => {
    const out = resolve(root, rel);
    if (relative(root, out).startsWith('..')) throw new Error(`refusing to write outside target: ${rel}`);
    let cur = root;
    for (const part of relative(root, out).split(sep)) {
      cur = join(cur, part);
      if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) throw new Error(`refusing to write through symlink: ${relative(root, cur)}`);
    }
    return out;
  };
  const writes = files.filter((f) => !(f.keepExisting && existsSync(resolve(root, f.path))));
  for (const f of files) {
    const out = assertInside(f.path);
    if (existsSync(out) && !force) throw new Error(`${f.path} exists (use --force to update workflows/bin; config and queue are kept)`);
  }
  for (const f of writes) {
    const out = assertInside(f.path);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, f.content);
    process.stdout.write(`wrote ${f.path}\n`);
  }
  for (const f of files) if (!writes.includes(f)) process.stdout.write(`kept ${f.path}\n`);
  process.stdout.write('harness installed DISABLED (enabled=false, dry_run). Review, commit on a branch, open a PR.\n');
}

try {
  main();
} catch (e) {
  process.stderr.write(`harness-install: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
