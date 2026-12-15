/**
 * harness-cli — read-only. Writes (claim, status, fire) are done by the workflow so
 * that permissions stay visible in YAML.
 *
 *   node dist/harness-cli.mjs collect --config .harness/config.json [--fleet .harness/fleet.json] > facts.json
 *   node dist/harness-cli.mjs plan --config .harness/config.json --queue .harness/queue.json \
 *        --experiment .harness/experiment.json --facts facts.json --out decision.json --summary summary.md [--live]
 *        (a missing experiment file means "not approved": nothing is dispatched or merged)
 *   node dist/harness-cli.mjs scope --config .harness/config.json --queue .harness/queue.json \
 *        --branch harness/<task>/a1 --files files.txt   (exit 1 on violation)
 *   node dist/harness-cli.mjs validate --config .harness/config.json --queue .harness/queue.json \
 *        [--experiment .harness/experiment.json]        (exit 1 on any problem; CI runs this)
 *   node dist/harness-cli.mjs experiment-new --queue .harness/queue.json --id exp-2 --hours 48 \
 *        --max 4 [--goal a,b] [--approved-at ISO] [--out .harness/experiment.json]
 *        (writes an approval file for the user to review and merge in a PR; it activates nothing itself)
 *   node dist/harness-cli.mjs report --config .harness/config.json --queue .harness/queue.json --facts facts.json \
 *        [--experiment .harness/experiment.json] --out report.json [--status status.json] [--markdown daily|weekly --md report.md]
 *        (read-only dashboard/timeline data, GitHub-inferred; see docs/harness/report-format.md)
 *   node dist/harness-cli.mjs fleet --repos owner/a=../a,owner/b=../b --budget 4 [--facts-dir dir]
 *        (read-only overview of every repo's harness state and the shared daily budget; exit 1 on problems.
 *         facts files are optional: <facts-dir>/<owner>__<name>.json from `collect`)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { collectFacts } from './collect.js';
import { buildFirePayload, renderSummary } from './payload.js';
import { checkScope } from './scope.js';
import { buildReport, renderPeriodReport, toStatusFile } from './report.js';
import { renderFleet, summarizeFleet, type FleetRepo } from './fleet.js';
import { fleetGate, type FleetConfig, type FleetUsage } from './fleet-budget.js';
import { newExperiment, validateConfig, validateExperimentFile, validateQueueFile } from './validate.js';
import { countDispatches, parseBranch, schedule } from './scheduler.js';
import type { Experiment, GitHubFacts, HarnessConfig, Queue } from './types.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`--${name} needs a value`);
  return v;
}
function need(name: string): string {
  const v = arg(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}
const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;

async function main(): Promise<void> {
  const cmd = process.argv[2];

  if (cmd === 'experiment-new') {
    const queue = readJson<Queue>(need('queue'));
    const num = (n: string) => {
      const v = Number(need(n));
      if (!Number.isFinite(v)) throw new Error(`--${n} must be a number`);
      return v;
    };
    const exp = newExperiment(
      {
        id: need('id'),
        approvedAt: arg('approved-at') ?? new Date().toISOString(),
        hours: num('hours'),
        maxDispatches: num('max'),
        goalTasks: (arg('goal') ?? '').split(',').map((g) => g.trim()).filter(Boolean),
      },
      queue,
    );
    const json = JSON.stringify(exp, null, 2) + '\n';
    const out = arg('out');
    if (out && existsSync(out) && !process.argv.includes('--force')) throw new Error(`${out} exists; pass --force to replace it`);
    if (out) writeFileSync(out, json);
    else process.stdout.write(json);
    return;
  }

  if (cmd === 'fleet') {
    const budget = Number(need('budget'));
    if (!Number.isInteger(budget) || budget < 0) throw new Error('--budget must be a non-negative integer');
    const factsDir = arg('facts-dir');
    const repos: FleetRepo[] = need('repos').split(',').filter(Boolean).map((spec) => {
      const eq = spec.indexOf('=');
      if (eq <= 0) throw new Error(`--repos entry must be owner/name=path: ${spec}`);
      const repo = spec.slice(0, eq);
      const dir = spec.slice(eq + 1).replace(/[\\/]+$/, '') || '.';
      if (spec.slice(eq + 1) === '/' ) throw new Error(`--repos path must be a repository checkout: ${spec}`);
      const opt = <T>(f: string): T | null => (existsSync(`${dir}/.harness/${f}`) ? readJson<T>(`${dir}/.harness/${f}`) : null);
      const factsPath = factsDir ? `${factsDir}/${repo.replace('/', '__')}.json` : null;
      return {
        repo,
        cfg: opt<HarnessConfig>('config.json'),
        queue: opt<Queue>('queue.json'),
        experiment: opt<Experiment>('experiment.json'),
        stop: existsSync(`${dir}/.harness/STOP`),
        facts: factsPath && existsSync(factsPath) ? readJson<GitHubFacts>(factsPath) : undefined,
      };
    });
    const summary = summarizeFleet(repos, budget);
    process.stdout.write(renderFleet(summary));
    if (summary.problems.length) process.exit(1);
    return;
  }

  const cfg = readJson<HarnessConfig>(need('config'));

  if (cmd === 'validate') {
    const queue = readJson<Queue>(need('queue'));
    const errors = [...validateConfig(cfg).map((m) => `config: ${m}`), ...validateQueueFile(queue, cfg).map((m) => `queue: ${m}`)];
    const expPath = arg('experiment');
    if (expPath && existsSync(expPath)) {
      errors.push(...validateExperimentFile(readJson<Experiment>(expPath), queue).map((m) => `experiment: ${m}`));
    }
    for (const m of errors) process.stdout.write(`::error::${m}\n`);
    process.stdout.write(errors.length ? `${errors.length} problem(s)\n` : 'ok: harness policy files are valid\n');
    if (errors.length) process.exit(1);
    return;
  }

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
    // Shared account budget: count AI runs of the last 24h in every listed repo (read-only; unreadable → fail closed).
    const fleetPath = arg('fleet');
    if (fleetPath && !existsSync(fleetPath)) {
      facts.fleet = { allow: false, reason: `${fleetPath} not found (gate requested; fail closed)` };
    } else if (fleetPath) {
      const fleet = readJson<FleetConfig>(fleetPath);
      const usages: FleetUsage[] = [];
      for (const r of Array.isArray(fleet.repos) ? fleet.repos : []) {
        try {
          const f = r.repo.toLowerCase() === repo.toLowerCase()
            ? facts
            : await collectFacts({ repo: r.repo, token, branchPrefix: r.branchPrefix ?? cfg.branchPrefix, baseBranch: r.baseBranch ?? cfg.baseBranch });
          const rc = { ...cfg, branchPrefix: r.branchPrefix ?? cfg.branchPrefix };
          usages.push({ repo: r.repo, usedLast24h: countDispatches(rc, { ...f, now: facts.now }) });
        } catch {
          usages.push({ repo: r.repo, usedLast24h: null });
        }
      }
      const gate = fleetGate(fleet, usages, repo);
      facts.fleet = { allow: gate.allow, reason: gate.reason };
    }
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
  if (cmd === 'report') {
    const queue = readJson<Queue>(need('queue'));
    const facts = readJson<GitHubFacts>(need('facts'));
    const expPath = arg('experiment') ?? '.harness/experiment.json';
    const experiment = existsSync(expPath) ? readJson<Experiment>(expPath) : null;
    const rep = buildReport(repo, queue, cfg, facts, experiment);
    writeFileSync(need('out'), JSON.stringify(rep, null, 2) + '\n');
    const statusOut = arg('status');
    if (statusOut) writeFileSync(statusOut, JSON.stringify(toStatusFile(rep), null, 2) + '\n');
    const period = arg('markdown');
    if (period) {
      if (period !== 'daily' && period !== 'weekly') throw new Error('--markdown must be daily or weekly');
      writeFileSync(need('md'), renderPeriodReport(rep, period));
    }
    return;
  }
  throw new Error(`unknown command ${cmd ?? ''}`);
}

main().catch((e: unknown) => {
  process.stderr.write(`harness-cli: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
