/**
 * harness-cli — read-only. Writes (claim, status, fire) are done by the workflow so
 * that permissions stay visible in YAML.
 *
 *   node dist/harness-cli.mjs collect --config .harness/config.json > facts.json
 *   node dist/harness-cli.mjs plan --config .harness/config.json --queue .harness/queue.json \
 *        --experiment .harness/experiment.json --facts facts.json --out decision.json --summary summary.md [--live]
 *        (a missing experiment file means "not approved": nothing is dispatched or merged)
 *   node dist/harness-cli.mjs scope --config .harness/config.json --queue .harness/queue.json \
 *        --branch harness/<task>/a1 --files files.txt   (exit 1 on violation)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { collectFacts } from './collect.js';
import { buildFirePayload, renderSummary } from './payload.js';
import { checkScope } from './scope.js';
import { parseBranch, schedule } from './scheduler.js';
import type { Experiment, GitHubFacts, HarnessConfig, Queue } from './types.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function need(name: string): string {
  const v = arg(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}
const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const cfg = readJson<HarnessConfig>(need('config'));

  if (cmd === 'scope') {
    const queue = readJson<Queue>(need('queue'));
    const branch = need('branch');
    const parsed = parseBranch(cfg, branch);
    if (!parsed) throw new Error(`not a harness claim branch: ${branch}`);
    const task = queue.tasks.find((t) => t.id === parsed.taskId);
    if (!task) throw new Error(`branch ${branch} names no queued task`);
    const files = readFileSync(need('files'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    const res = checkScope(files, task, cfg);
    for (const v of res.violations) process.stdout.write(`::error::${v.reason}: ${v.path}\n`);
    process.stdout.write(res.ok ? `ok: ${files.length} files within scope of ${task.id}\n` : `scope violations: ${res.violations.length}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY is required');

  if (cmd === 'collect') {
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw new Error('GITHUB_TOKEN is required');
    const facts = await collectFacts({ repo, token, branchPrefix: cfg.branchPrefix, baseBranch: cfg.baseBranch });
    if (process.env.HARNESS_STOP) facts.stop = true;
    process.stdout.write(JSON.stringify(facts, null, 2));
    return;
  }
  if (cmd === 'plan') {
    const queue = readJson<Queue>(need('queue'));
    const facts = readJson<GitHubFacts>(need('facts'));
    const live = process.argv.includes('--live') && cfg.mode === 'live';
    const expPath = arg('experiment') ?? '.harness/experiment.json'; // missing file → not approved
    const experiment = existsSync(expPath) ? readJson<Experiment>(expPath) : null;
    const result = schedule(queue, cfg, facts, experiment);
    const payload = buildFirePayload(result.decision, queue, cfg, repo);
    writeFileSync(need('out'), JSON.stringify({ ...result, live, payload }, null, 2));
    writeFileSync(need('summary'), renderSummary(result, live) + (payload ? `\n\n<details><summary>예약 작업 전달 내용</summary>\n\n${payload}\n</details>\n` : ''));
    return;
  }
  throw new Error(`unknown command ${cmd ?? ''}`);
}

main().catch((e: unknown) => {
  process.stderr.write(`harness-cli: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
