import type { ProjectLinks } from './workspace';

/**
 * Read-only import of an IdeaDock JSON backup (spec §20 IdeaDock 연동).
 *
 * Accepted shapes (IdeaDock src/lib/migration.ts `jsonSources`):
 *  - { schema: 'ideadock-migration-v1' | 'ideadock-migration-v2', sources: [{ ideas: Idea[] }], images: [...] }
 *  - Idea[]
 *  - { ideas: Idea[] }
 *
 * Only what AgentDock needs is kept: title, GitHub repos from links, and open
 * improvements. Body text, images, tags, owners and checkpoints are dropped and
 * never stored. Nothing is sent anywhere; the file is parsed in the side panel.
 */
export interface IdeaDockItem {
  id: string;
  title: string;
  /** Lower-cased "owner/repo" from the idea's GitHub links. */
  repos: string[];
  improvements: Array<{ id: string; text: string }>;
}

export interface IdeaDockImport {
  importedAt: number;
  /** Ideas that are neither completed nor in the trash. */
  items: IdeaDockItem[];
  /** How many ideas the file held in total (for the status line). */
  total: number;
}

export const MAX_IDEAS = 5000;
const MAX_TITLE = 200;
const MAX_TEXT = 4000;

export class IdeaDockFormatError extends Error {}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function rawIdeas(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isObj(value)) throw new IdeaDockFormatError('IdeaDock 백업 형식이 아닙니다.');
  const schema = value.schema;
  if (schema === 'ideadock-migration-v1' || schema === 'ideadock-migration-v2') {
    if (!Array.isArray(value.sources)) throw new IdeaDockFormatError('손상된 IdeaDock 백업입니다.');
    return value.sources.flatMap((s) => (isObj(s) && Array.isArray(s.ideas) ? s.ideas : []));
  }
  if (typeof schema === 'string') throw new IdeaDockFormatError(`지원하지 않는 백업 버전입니다: ${schema.slice(0, 40)}`);
  if (Array.isArray(value.ideas)) return value.ideas;
  throw new IdeaDockFormatError('IdeaDock 백업 형식이 아닙니다.');
}

/** "https://github.com/Owner/Repo/tree/x" → "owner/repo"; anything else → null. */
export function githubRepo(url: string): string | null {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.hostname.toLowerCase() !== 'github.com' && u.hostname.toLowerCase() !== 'www.github.com') return null;
    const [owner, repo] = u.pathname.split('/').filter(Boolean);
    if (!owner || !repo) return null;
    return `${owner}/${repo.replace(/\.git$/i, '')}`.toLowerCase();
  } catch {
    return null;
  }
}

export function parseIdeaDockBackup(value: unknown, now: number): IdeaDockImport {
  const ideas = rawIdeas(value);
  if (ideas.length > MAX_IDEAS) throw new IdeaDockFormatError(`아이디어가 너무 많습니다 (최대 ${MAX_IDEAS}개).`);
  const items: IdeaDockItem[] = [];
  const seen = new Set<string>();
  for (const idea of ideas) {
    if (!isObj(idea)) throw new IdeaDockFormatError('손상된 아이디어 항목이 있습니다.');
    const id = str(idea.id);
    if (!id || typeof idea.title !== 'string') throw new IdeaDockFormatError('아이디어에 id 또는 제목이 없습니다.');
    if (idea.deleted_at || idea.is_completed === true || seen.has(id)) continue;
    seen.add(id);
    const repos = new Set<string>();
    for (const l of Array.isArray(idea.links) ? idea.links : []) {
      const r = isObj(l) ? githubRepo(str(l.url)) : null;
      if (r) repos.add(r);
    }
    const improvements: IdeaDockItem['improvements'] = [];
    for (const im of Array.isArray(idea.improvements) ? idea.improvements : []) {
      if (!isObj(im) || im.is_done === true) continue;
      const text = str(im.text).trim();
      if (text) improvements.push({ id: str(im.id) || `${id}:${improvements.length}`, text: text.slice(0, MAX_TEXT) });
    }
    items.push({ id, title: idea.title.trim().slice(0, MAX_TITLE) || '(제목 없음)', repos: [...repos], improvements });
  }
  return { importedAt: now, items, total: ideas.length };
}

/** Project keys whose saved GitHub link points at one of the idea's repos. */
export function matchProjects(item: IdeaDockItem, links: Record<string, ProjectLinks>): string[] {
  if (!item.repos.length) return [];
  const out: string[] = [];
  for (const [key, l] of Object.entries(links)) {
    const r = l.github ? githubRepo(l.github) : null;
    if (r && item.repos.includes(r)) out.push(key);
  }
  return out;
}

/** Queue text for one improvement; carries the idea title so the draft stands on its own. */
export function draftFor(item: IdeaDockItem, improvementId?: string): string {
  const im = item.improvements.find((x) => x.id === improvementId);
  if (im) return `[IdeaDock · ${item.title}] ${im.text}`;
  const open = item.improvements.map((x) => `- ${x.text}`).join('\n');
  return open ? `[IdeaDock · ${item.title}]\n${open}` : `[IdeaDock] ${item.title}`;
}
