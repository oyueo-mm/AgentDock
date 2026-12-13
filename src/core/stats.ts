/**
 * Productivity statistics, kept locally as small daily aggregates (never sent anywhere).
 * Counts alerts by kind/hour/project and how long attention requests waited for the user.
 */
export const STAT_KINDS = ['completed', 'needs_approval', 'needs_input', 'error', 'limit_reached'] as const;
export type StatKind = (typeof STAT_KINDS)[number];
/** Upper bounds (ms) of the response-time buckets; the last bucket is "longer". */
export const RESPONSE_BUCKETS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
export const RESPONSE_BUCKET_LABELS = ['1분 이내', '1–5분', '5–15분', '15–60분', '1시간 이상'];
export const KEEP_DAYS = 90;
const MAX_PROJECTS_PER_DAY = 100;
/** Waits longer than this are treated as "away", not response time. */
export const MAX_RESPONSE_MS = 12 * 3600_000;

export interface ProjectDay { alerts: number; attention: number; responseMsSum: number; responseCount: number }
export interface DayStats {
  counts: Record<StatKind, number>;
  byHour: number[];
  responseMsSum: number;
  responseCount: number;
  responseBuckets: number[];
  byProject: Record<string, ProjectDay>;
}
export type Stats = Record<string, DayStats>;

export function dayKey(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const emptyDay = (): DayStats => ({
  counts: { completed: 0, needs_approval: 0, needs_input: 0, error: 0, limit_reached: 0 },
  byHour: Array(24).fill(0), responseMsSum: 0, responseCount: 0, responseBuckets: Array(RESPONSE_BUCKETS_MS.length + 1).fill(0), byProject: {},
});

function day(stats: Stats, t: number): DayStats {
  const k = dayKey(t);
  return (stats[k] ??= emptyDay());
}

function project(d: DayStats, label: string): ProjectDay | null {
  const name = label.slice(0, 80) || '(이름 없음)';
  if (!d.byProject[name] && Object.keys(d.byProject).length >= MAX_PROJECTS_PER_DAY) return null;
  return (d.byProject[name] ??= { alerts: 0, attention: 0, responseMsSum: 0, responseCount: 0 });
}

export const isAttention = (k: string) => k === 'needs_approval' || k === 'needs_input';

export function recordAlert(stats: Stats, kind: string, projectLabel: string, at: number): void {
  if (!(STAT_KINDS as readonly string[]).includes(kind)) return;
  const d = day(stats, at);
  d.counts[kind as StatKind]++;
  d.byHour[new Date(at).getHours()]!++;
  const p = project(d, projectLabel);
  if (p) { p.alerts++; if (isAttention(kind)) p.attention++; }
}

/** The user answered an attention request raised at `alertAt` (counted on the day it was raised). */
export function recordResponse(stats: Stats, alertAt: number, respondedAt: number, projectLabel: string): void {
  const ms = respondedAt - alertAt;
  if (ms < 0 || ms > MAX_RESPONSE_MS) return;
  const d = day(stats, alertAt);
  d.responseMsSum += ms;
  d.responseCount++;
  let b = RESPONSE_BUCKETS_MS.findIndex((x) => ms < x);
  if (b < 0) b = RESPONSE_BUCKETS_MS.length;
  d.responseBuckets[b]!++;
  const p = project(d, projectLabel);
  if (p) { p.responseMsSum += ms; p.responseCount++; }
}

export function pruneStats(stats: Stats, now: number, keepDays = KEEP_DAYS): Stats {
  const d = new Date(now);
  const oldest = dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (keepDays - 1), 12).getTime());
  return Object.fromEntries(Object.entries(stats).filter(([k]) => k >= oldest));
}

// ---------- summary for the analytics page ----------

export interface Summary {
  days: Array<{ key: string; completed: number; attention: number; other: number }>;
  totals: Record<StatKind, number>;
  attention: number;
  responseCount: number;
  avgResponseMs: number | null;
  /** Bucket containing the median response (by count), or null without data. */
  medianBucket: number | null;
  responseBuckets: number[];
  byHour: number[];
  projects: Array<{ name: string; alerts: number; attention: number; avgResponseMs: number | null }>;
  busiestHour: number | null;
}

export function summarize(stats: Stats, now: number, rangeDays: number): Summary {
  const days: Summary['days'] = [];
  const totals: Record<StatKind, number> = { completed: 0, needs_approval: 0, needs_input: 0, error: 0, limit_reached: 0 };
  const byHour = Array(24).fill(0) as number[];
  const buckets = Array(RESPONSE_BUCKETS_MS.length + 1).fill(0) as number[];
  const proj = new Map<string, ProjectDay>();
  let rSum = 0, rCount = 0;
  const today = new Date(now);
  for (let i = rangeDays - 1; i >= 0; i--) {
    // Calendar arithmetic, not 24h steps (safe across DST changes).
    const key = dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i, 12).getTime());
    const d = stats[key];
    if (!d) { days.push({ key, completed: 0, attention: 0, other: 0 }); continue; }
    days.push({ key, completed: d.counts.completed, attention: d.counts.needs_approval + d.counts.needs_input, other: d.counts.error + d.counts.limit_reached });
    for (const k of STAT_KINDS) totals[k] += d.counts[k];
    d.byHour.forEach((n, h) => (byHour[h]! += n));
    d.responseBuckets.forEach((n, b) => (buckets[b]! += n));
    rSum += d.responseMsSum;
    rCount += d.responseCount;
    for (const [name, p] of Object.entries(d.byProject)) {
      const acc = proj.get(name) ?? { alerts: 0, attention: 0, responseMsSum: 0, responseCount: 0 };
      acc.alerts += p.alerts; acc.attention += p.attention; acc.responseMsSum += p.responseMsSum; acc.responseCount += p.responseCount;
      proj.set(name, acc);
    }
  }
  let medianBucket: number | null = null;
  if (rCount) {
    let seen = 0;
    medianBucket = buckets.findIndex((n) => (seen += n) >= rCount / 2);
  }
  const maxHour = Math.max(...byHour);
  return {
    days, totals, attention: totals.needs_approval + totals.needs_input,
    responseCount: rCount, avgResponseMs: rCount ? rSum / rCount : null, medianBucket, responseBuckets: buckets, byHour,
    projects: [...proj.entries()].map(([name, p]) => ({ name, alerts: p.alerts, attention: p.attention, avgResponseMs: p.responseCount ? p.responseMsSum / p.responseCount : null }))
      .sort((a, b) => b.alerts - a.alerts),
    busiestHour: maxHour > 0 ? byHour.indexOf(maxHour) : null,
  };
}

/**
 * Close attention alerts whose request is over: the session left the waiting/approval state, or a
 * newer episode started. Response time = alert → that state change. Each alert counts once.
 */
export function sweepResponses(
  alerts: Array<{ sessionKey: string; state: string; at: number; resolvedAt?: number }>,
  sessions: Record<string, { state: string; stateSince: number } | undefined>,
  stats: Stats,
  now: number,
  labelOf: (sessionKey: string) => string,
): boolean {
  let changed = false;
  for (const a of alerts) {
    if (a.resolvedAt !== undefined || !isAttention(a.state)) continue;
    if (now - a.at > MAX_RESPONSE_MS) { a.resolvedAt = -1; continue; } // stale: not a response time
    const s = sessions[a.sessionKey];
    if (!s) continue;
    const left = !isAttention(s.state) || s.stateSince > a.at;
    if (!left) continue;
    // A closed tab, sleep or a detection gap is not the user answering.
    if (s.state === 'disconnected' || s.state === 'unknown') { a.resolvedAt = -1; continue; }
    const at = s.stateSince >= a.at ? s.stateSince : now;
    a.resolvedAt = at;
    recordResponse(stats, a.at, at, labelOf(a.sessionKey));
    changed = true;
  }
  return changed;
}
