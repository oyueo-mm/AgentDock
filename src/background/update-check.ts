import { compareVersions, pickLatest, type ReleaseInfo } from '../core/version';

/**
 * The ONLY network request AgentDock makes (approved by the user 2026-12-12):
 * an unauthenticated GET of this public repository's release list.
 * No token, no cookies, no referrer, no request body, no user/project data.
 * Nothing is downloaded or executed automatically; the user follows the release link.
 */
export const RELEASES_API = 'https://api.github.com/repos/oyueo-mm/AgentDock/releases?per_page=10';
export const CHECK_PERIOD_MINUTES = 6 * 60;

export interface UpdateState {
  current: string;
  latest: ReleaseInfo | null;
  available: boolean;
  checkedAt: number;
  error: string | null;
  /** Version we already showed a system notification for (notify once per version). */
  notifiedVersion?: string;
}

export async function checkForUpdate(current: string): Promise<Omit<UpdateState, 'notifiedVersion'>> {
  const checkedAt = Date.now();
  try {
    const res = await fetch(RELEASES_API, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return { current, latest: null, available: false, checkedAt, error: `HTTP ${res.status}` };
    const latest = pickLatest(await res.json());
    return { current, latest, available: !!latest && compareVersions(latest.version, current) > 0, checkedAt, error: null };
  } catch (e) {
    return { current, latest: null, available: false, checkedAt, error: String(e).slice(0, 120) };
  }
}
