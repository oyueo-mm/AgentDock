// Fails CI if the manifest asks for anything outside the approved allowlist.
// Widening permissions requires a user-approved change to this file + docs/policies/permissions.md.
import { readFile } from 'node:fs/promises';

const m = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
const ALLOWED_PERMISSIONS = ['notifications', 'storage', 'offscreen', 'alarms', 'sidePanel', 'scripting'];
const ALLOWED_HOSTS = ['https://claude.ai/*'];
// User-approved (2026-12-15): optional, requested only when the user switches on GitHub status for a project.
const ALLOWED_OPTIONAL_HOSTS = ['https://api.github.com/*'];
const FORBIDDEN = ['<all_urls>', '*://*/*', 'tabs', 'history', 'cookies', 'webRequest', 'debugger', 'clipboardRead', 'management', 'nativeMessaging'];

const errors = [];
for (const p of m.permissions ?? []) if (!ALLOWED_PERMISSIONS.includes(p)) errors.push(`permission not allowlisted: ${p}`);
for (const h of m.host_permissions ?? []) if (!ALLOWED_HOSTS.includes(h)) errors.push(`host not allowlisted: ${h}`);
for (const p of m.optional_permissions ?? []) if (FORBIDDEN.includes(p)) errors.push(`forbidden optional permission: ${p}`);
for (const h of m.optional_host_permissions ?? []) if (!ALLOWED_OPTIONAL_HOSTS.includes(h)) errors.push(`optional host not allowlisted: ${h}`);
for (const cs of m.content_scripts ?? []) for (const u of cs.matches) if (!u.startsWith('https://claude.ai/')) errors.push(`content script outside claude.ai: ${u}`);
if (m.externally_connectable) errors.push('externally_connectable must not be set without approval');

// No network calls to third parties in shipped code.
const files = ['background/sw.js', 'content/claude-isolated.js', 'content/claude-main.js', 'sidepanel/sidepanel.js', 'offscreen.js'];
// Approved exception (2026-12-12): one unauthenticated GET of this repo's public release list.
const ALLOWED_FETCH_URL = 'https://api.github.com/repos/oyueo-mm/AgentDock/releases?per_page=10';
for (const f of files) {
  const src = await readFile(`dist/${f}`, 'utf8');
  if (/XMLHttpRequest|WebSocket\(|sendBeacon|EventSource\(/.test(src)) errors.push(`network API used in ${f}`);
  // User-approved (2026-12-13): reading the extension's own packaged files via its chrome-extension:// URL
  // is local, not network. Used only in the service worker to notice a folder replaced by the local updater.
  // Exactly one call, in exactly this form (a bare identifier argument, nothing else inside getURL()).
  const local = f === 'background/sw.js' ? (src.match(/\bfetch\(chrome\.runtime\.getURL\([A-Za-z_$][\w$]*\), \{ cache: "no-store" \}\)/g) ?? []).length : 0;
  if (local > 1) errors.push(`more than one local own-file fetch in ${f}`);
  const fetches = (src.match(/\bfetch\(/g) ?? []).length - local;
  if (fetches === 0) continue;
  // User-approved (2026-12-15): unauthenticated read-only GETs of the official GitHub API for public
  // repositories the user switched on — exactly one call site, fetch(ghUrl(<path>), …) with credentials omitted.
  const gh = f === 'background/sw.js' ? (src.match(/\bfetch\(ghUrl\([A-Za-z_$][\w$]*\(/g) ?? []).length : 0;
  const okFetch = f === 'background/sw.js' && fetches === 1 + gh && gh <= 1 && /fetch\(RELEASES_API,/.test(src) && src.includes(`"${ALLOWED_FETCH_URL}"`)
    && (src.match(/credentials:\s*"omit"/g) ?? []).length >= 1 + gh && (gh === 0 || (/var GH_API = "https:\/\/api\.github\.com";/.test(src) && /var ghUrl = \(path\) => GH_API \+ path;/.test(src)));
  if (/authorization|\bcookie\b|\btoken=/i.test(src)) errors.push(`credentials must never be sent (${f})`);
  if (!okFetch) errors.push(`fetch() not allowed in ${f} (only the release check and the GitHub status reader in the service worker)`);
}

if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`permissions ok: ${m.permissions.join(', ')} | hosts: ${m.host_permissions.join(', ')}`);
