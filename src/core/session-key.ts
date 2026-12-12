/**
 * Derive a stable session key from a Claude Code web URL.
 * Different sessions must never collapse into one key, so when the URL does
 * not contain a recognisable session id we fall back to the full path.
 */
export function sessionKeyFromUrl(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.hostname !== 'claude.ai') return null;
  const path = u.pathname.replace(/\/+$/, '');
  if (!path.startsWith('/code')) return null;
  const m = path.match(/\/(session_[A-Za-z0-9_-]+)/);
  if (m) return `claude-code-web:${m[1]}`;
  // Project/thread views and other pages: key on full path + thread param if present.
  const thread = u.searchParams.get('thread');
  return `claude-code-web:${path}${thread ? `?thread=${thread}` : ''}`;
}

/** True for URLs that point at one concrete session (not the /code landing page). */
export function isConcreteSession(rawUrl: string): boolean {
  const key = sessionKeyFromUrl(rawUrl);
  return key !== null && key !== 'claude-code-web:/code';
}
