/**
 * harness-cli — read-only. Writes (claim, status, fire) are done by the workflow so
 * that permissions stay visible in YAML.
 *
 *   node dist/harness-cli.mjs collect --config .harness/config.json > facts.json
 *   node dist/harness-cli.mjs plan --config .harness/config.json --queue .harness/queue.json \
 *        --facts facts.json --out decision.json --summary summary.md [--live]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { collectFacts } from './collect.js';
import { buildFirePayload, renderSummary } from './payload.js';
import { schedule } from './scheduler.js';
import type { GitHubFacts, HarnessConfig, Queue } from './types.js';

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
    const result = schedule(queue, cfg, facts);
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
