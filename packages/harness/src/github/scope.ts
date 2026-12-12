import type { HarnessConfig, QueueTask } from './types.js';

/** Always protected, whatever config says: the AI may never change harness policy or workflows. */
export const ALWAYS_PROTECTED = ['.github/', '.harness/'];

/** Pattern match: exact path, or prefix when the pattern ends with "/". */
export function pathMatches(path: string, pattern: string): boolean {
  return pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern;
}

export interface ScopeResult {
  ok: boolean;
  violations: { path: string; reason: 'protected' | 'outside-allowed' | 'unsafe-path' }[];
}

/**
 * Change-scope check for a harness task PR. `files` should include both new and previous
 * names of renamed files. Runs from the base branch's code and config (never PR code).
 */
export function checkScope(files: string[], task: QueueTask, cfg: HarnessConfig): ScopeResult {
  const protectedPaths = [...ALWAYS_PROTECTED, ...(cfg.protectedPaths ?? [])];
  const violations: ScopeResult['violations'] = [];
  for (const path of new Set(files)) {
    if (path.startsWith('/') || path.split('/').includes('..')) {
      violations.push({ path, reason: 'unsafe-path' });
    } else if (protectedPaths.some((p) => pathMatches(path, p))) {
      violations.push({ path, reason: 'protected' });
    } else if (task.allowedPaths && !task.allowedPaths.some((p) => pathMatches(path, p))) {
      violations.push({ path, reason: 'outside-allowed' });
    }
  }
  return { ok: violations.length === 0, violations };
}
