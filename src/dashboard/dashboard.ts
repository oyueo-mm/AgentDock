/**
 * Read-only integrated dashboard (v0.17.0): per project, the Claude state observed in the page, the
 * GitHub-inferred repository state, the harness summary and one merged timeline. Reads chrome.storage
 * only; it never writes, fetches or sends anything.
 */
import { displayLabel, projectKeyOf } from '../core/alert-policy';
import { derive, parseRepo, repoId, type GithubStore } from '../core/github';
import { RUN_LABEL, TASK_LABEL } from '../core/harness-status';
import { panelNeedsRefresh } from '../core/panel-refresh';
import { STATE_LABEL_KO } from '../core/reducer';
import { projectTimeline, type TimelineItem } from '../core/timeline';
import type { AlertRecord, SessionRecord, Settings } from '../core/types';
import type { ProjectLinks } from '../core/workspace';

const $ = (id: string) => document.getElementById(id)!;
const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: Array<Node | string>) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const fmt = (t: number) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60_000); return m < 1 ? '방금' : m < 60 ? `${m}분 전` : m < 2880 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
const SRC: Record<TimelineItem['source'], string> = { claude: 'Claude', github: 'GitHub 추론', harness: '하네스' };
const CLAUDE_LEVEL: Record<string, string> = { needs_approval: 'wait', needs_input: 'wait', error: 'bad', limit_reached: 'bad', completed: 'ok', working: 'info' };

function badge(source: TimelineItem['source']) { return h('span', { className: `src src-${source}`, textContent: SRC[source] }); }

function card(p: SessionRecord, all: SessionRecord[], alerts: AlertRecord[], settings: Settings, links: Record<string, ProjectLinks>, github: GithubStore | null, granted: boolean) {
  const key = p.sessionKey;
  const c = h('article', { className: 'card' });
  c.dataset.key = key;
  c.append(h('h2', { textContent: displayLabel({ projectNames: settings.projectNames ?? {} }, key, p.label) }));
  // Claude (observed)
  const threads = all.filter((s) => s.sessionKey !== key && projectKeyOf(s.sessionKey) === key);
  const waiting = threads.filter((s) => s.state === 'needs_approval' || s.state === 'needs_input').length;
  c.append(h('div', { className: 'row' }, badge('claude'),
    h('strong', { className: `lvl-${CLAUDE_LEVEL[p.state] ?? 'info'}`, textContent: STATE_LABEL_KO[p.state] }),
    h('span', { className: 'muted', textContent: `${ago(p.stateSince)}부터${threads.length ? ` · 스레드 ${threads.length}${waiting ? `, 대기 ${waiting}` : ''}` : ''}` })));
  // GitHub (inferred)
  const ref = links[key]?.watchGithub ? parseRepo(links[key]?.github) : null;
  const repo = ref && granted ? github?.repos[repoId(ref)] : undefined;
  if (ref && granted) {
    const d = derive(repo, Date.now());
    const a = h('a', { href: `https://github.com/${ref.owner}/${ref.repo}`, target: '_blank', rel: 'noopener noreferrer', textContent: `${ref.owner}/${ref.repo}` });
    c.append(h('div', { className: 'row' }, badge('github'), h('span', {}, h('span', { className: `lvl-${d.level === 'busy' || d.level === 'none' ? 'info' : d.level}`, textContent: d.summary }), ' · ', a)));
  }
  // Harness (published summary)
  const hs = repo?.data.hstatus;
  if (hs) {
    const parts = [`실행 ${RUN_LABEL[hs.run] ?? hs.run}`];
    if (hs.budget) parts.push(`오늘 ${hs.budget.usedToday}/${hs.budget.dayLimit}회`);
    if (hs.experiment) parts.push(`실험 ${hs.experiment.id} ${hs.experiment.used}/${hs.experiment.maxDispatches}`);
    if (hs.updatedAt) parts.push(`${ago(hs.updatedAt)} 갱신`);
    c.append(h('div', { className: 'row' }, badge('harness'), h('span', { textContent: parts.join(' · ') })));
    if (hs.tasks.length) {
      c.append(h('h3', { textContent: '하네스 작업' }));
      const ul = h('ul', { className: 'tasks' });
      for (const t of hs.tasks.slice(0, 12)) {
        const deps = t.dependsOn.length ? ` ← ${t.dependsOn.join(', ')}` : '';
        ul.append(h('li', { className: t.id === hs.next ? 'lvl-info' : '', textContent: `${t.id === hs.next ? '▶ 다음: ' : ''}${t.id} · ${TASK_LABEL[t.state]}${t.pr ? ` · PR #${t.pr}` : ''}${deps}` }));
      }
      c.append(ul);
    }
  }
  // Timeline
  const tl = projectTimeline(key, { alerts, repo, limit: 15 });
  c.append(h('h3', { textContent: '타임라인' }));
  if (!tl.length) c.append(h('p', { className: 'muted', textContent: '기록 없음' }));
  else {
    const ul = h('ul', { className: 'tl' });
    for (const i of tl) {
      const text = i.url ? h('a', { href: i.url, target: '_blank', rel: 'noopener noreferrer', textContent: i.text }) : h('span', { textContent: i.text });
      text.classList.add(`lvl-${i.level}`);
      ul.append(h('li', {}, h('time', { textContent: fmt(i.at), title: new Date(i.at).toISOString() }), badge(i.source), text));
    }
    c.append(ul);
  }
  return c;
}

async function render() {
  const r = await chrome.storage.local.get(['state', 'settings', 'links', 'github']);
  const settings = (r.settings ?? {}) as Settings;
  if (settings.theme === 'light' || settings.theme === 'dark') document.documentElement.dataset.theme = settings.theme; else delete document.documentElement.dataset.theme;
  const state = (r.state ?? { sessions: {}, alerts: [] }) as { sessions: Record<string, SessionRecord>; alerts: AlertRecord[] };
  const all = Object.values(state.sessions ?? {});
  const projects = all.filter((s) => projectKeyOf(s.sessionKey) === s.sessionKey).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  const granted = await chrome.permissions.contains({ origins: ['https://api.github.com/*'] }).catch(() => false);
  const github = granted ? (r.github ?? null) as GithubStore | null : null;
  const links = (r.links ?? {}) as Record<string, ProjectLinks>;
  $('empty').hidden = projects.length > 0;
  $('projects').replaceChildren(...projects.map((p) => card(p, all, state.alerts ?? [], settings, links, github, granted)));
  document.body.dataset.ready = '1';
}

let timer: ReturnType<typeof setTimeout> | null = null;
const later = () => { if (timer === null) timer = setTimeout(() => { timer = null; void render(); }, 300); };
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && panelNeedsRefresh(c)) later(); });
setInterval(() => { if (!document.hidden) later(); }, 60_000);
void render();
