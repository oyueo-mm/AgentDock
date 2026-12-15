import type { HarnessConfig, Queue } from '../github/types.js';

/**
 * Harness installer for other repositories — pure planning step (no I/O).
 * Produces the files to write into a target repository. Everything is installed
 * DISABLED: enabled=false, mode=dry_run, supervised, no auto-merge. Turning a repo on is
 * a separate, user-approved PR in that repo plus its own scheduled task and secrets.
 */
export interface InstallOptions {
  /** owner/name of the target repository; the dispatch workflow only runs there. */
  repo: string;
  baseBranch?: string;
  /** Check-run (job) names of the target repo's CI that harness tasks must pass, besides `guard`. */
  checks?: string[];
  /** Extra protected paths for this repo (exact file, or prefix ending in "/"). */
  protect?: string[];
  /** Per-repo AI budget. Defaults: 1 dispatch/day, 1 active task. Hard caps: 4/day, 2 active. */
  maxDispatchPerDay?: number;
  maxActiveTasks?: number;
}

export interface InstallFile {
  path: string;
  content: string;
  /** Repo-owned state (config, queue): never overwritten on re-install. */
  keepExisting?: boolean;
}

export const DEFAULT_PROTECTED = [
  '.github/',
  '.harness/',
  'CLAUDE.md',
  'AGENTS.md',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'scripts/',
  'docs/policies/',
];

export const HARD_CAPS = { maxDispatchPerDay: 4, maxActiveTasks: 2 } as const;

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const PATH_RE = /^[A-Za-z0-9._@/-]+$/;
const CHECK_RE = /^[A-Za-z0-9 ._/-]{1,100}$/;

export class InstallError extends Error {}

export function buildConfig(o: InstallOptions): HarnessConfig {
  const perDay = o.maxDispatchPerDay ?? 1;
  const active = o.maxActiveTasks ?? 1;
  if (!Number.isInteger(perDay) || perDay < 0 || perDay > HARD_CAPS.maxDispatchPerDay) {
    throw new InstallError(`maxDispatchPerDay must be 0..${HARD_CAPS.maxDispatchPerDay}`);
  }
  if (!Number.isInteger(active) || active < 1 || active > HARD_CAPS.maxActiveTasks) {
    throw new InstallError(`maxActiveTasks must be 1..${HARD_CAPS.maxActiveTasks}`);
  }
  for (const p of o.protect ?? []) {
    if (!PATH_RE.test(p) || p.startsWith('/') || p.split('/').includes('..')) throw new InstallError(`bad protected path ${p}`);
  }
  return {
    enabled: false,
    mode: 'dry_run',
    automation: 'supervised',
    baseBranch: o.baseBranch ?? 'main',
    branchPrefix: 'harness/',
    maxActiveTasks: active,
    maxDispatchPerDay: perDay,
    maxAttemptsPerTask: 3,
    maxFixRounds: 3,
    claimLeaseHours: 6,
    autoMergeRisks: [],
    autoMergeKinds: [],
    requireReview: true,
    protectedPaths: [...new Set([...DEFAULT_PROTECTED, ...(o.protect ?? [])])],
  };
}

/**
 * Per-repo schedule: two runs an hour at minutes derived from the repo name, so repositories that
 * share an account budget rarely plan at the same moment (each repo's concurrency group is its own,
 * so simultaneous plans could both see the same remaining budget).
 */
export function scheduleFor(repo: string): string {
  let h = 0;
  for (const ch of repo.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const m = 1 + (h % 29); // 1..29 and 31..59: never on the hour or half hour
  return `${m},${m + 30} * * * *`;
}

export function planInstall(
  o: InstallOptions,
  assets: { dispatchTemplate: string; guardTemplate: string; cli: string; workerPrompt: string },
): InstallFile[] {
  if (!REPO_RE.test(o.repo)) throw new InstallError(`bad repo ${o.repo} (owner/name)`);
  if (o.baseBranch !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(o.baseBranch)) throw new InstallError('bad base branch');
  for (const ph of ["github.repository == '__REPO__'", 'branches: [__BASE__]', '--ref __BASE__', 'heads/__BASE__', "cron: '__CRON__'"]) {
    if (!assets.dispatchTemplate.includes(ph)) throw new InstallError(`dispatch template lost placeholder ${ph}`);
  }
  for (const c of o.checks ?? []) if (!CHECK_RE.test(c)) throw new InstallError(`bad check name ${c}`);
  const cfg = buildConfig(o);
  const requiredChecks = ['guard', ...(o.checks ?? []).filter((c) => c !== 'guard')];
  const queue: Queue = { version: 1, tasks: [] };
  const example = {
    _comment: 'Copy into queue.json tasks[]. kind + allowedPaths are required for any future auto-merge policy.',
    id: 'example-docs',
    title: '문서 갱신',
    goal: '…',
    acceptance: ['관찰 가능한 완료 조건'],
    deps: [],
    resources: ['area:docs'],
    risk: 'low',
    kind: 'docs',
    allowedPaths: ['docs/'],
    requiredChecks,
  };
  const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
  return [
    { path: '.github/workflows/harness-dispatch.yml', content: assets.dispatchTemplate.replaceAll('__REPO__', o.repo).replaceAll('__BASE__', cfg.baseBranch).replaceAll('__CRON__', scheduleFor(o.repo)) },
    { path: '.github/workflows/harness-guard.yml', content: assets.guardTemplate },
    { path: '.harness/bin/harness-cli.mjs', content: assets.cli },
    { path: '.harness/config.json', content: json(cfg), keepExisting: true },
    { path: '.harness/queue.json', content: json(queue), keepExisting: true },
    { path: '.harness/templates/docs-task.json', content: json(example) },
    { path: '.harness/routine-prompt.md', content: assets.workerPrompt },
    { path: '.harness/README.md', content: readme(o.repo, cfg, requiredChecks) },
  ];
}

function readme(repo: string, cfg: HarnessConfig, checks: string[]): string {
  return `# .harness — 자동 개발 하네스 (설치됨, 꺼져 있음)

AgentDock 하네스 설치 도구로 만든 파일입니다. 대상 저장소: \`${repo}\`

현재 상태: \`enabled: false\`, \`mode: dry_run\`, \`supervised\`, 자동 병합 없음, 하루 디스패치 ${cfg.maxDispatchPerDay}회, 동시 작업 ${cfg.maxActiveTasks}개.
필수 검사(작업 기본값): ${checks.map((c) => `\`${c}\``).join(', ')}

## 켜기 전 (저장소 소유자가 직접, 저장소마다 별도 승인)
1. 이 저장소 전용 예약 작업(API 트리거만, 이 저장소만 연결)을 만들고 지침에 \`routine-prompt.md\` 내용을 넣습니다.
2. Actions Secrets에 \`HARNESS_ROUTINE_FIRE_URL\`, \`HARNESS_ROUTINE_TOKEN\`을 등록합니다(값은 대화·로그·저장소에 남기지 않음).
3. 큐에 작업을 넣고 \`enabled: true\`로 바꾸는 PR을 병합 → Actions의 Dry Run 요약으로 결정 확인.
4. 실제 실행: \`mode: "live"\` PR + 저장소 변수 \`HARNESS_LIVE=true\`. 끄기: 변수 삭제.
5. 긴급 정지: \`.harness/STOP\` 파일 또는 변수 \`HARNESS_STOP\`(값과 무관하게 정지).

이 폴더와 \`.github/\`는 하네스 작업이 바꿀 수 없습니다(Guard + 계획 단계 범위 검사).
`;
}
