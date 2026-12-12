import type { TaskState } from './types.js';

/**
 * Explicit transition table. Anything not listed is illegal and throws.
 * Notably: `unknown` can never jump to passed/completed, and `failed` can only
 * leave via `retrying` (policy-limited) or `cancelled`.
 */
export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  pending: ['ready', 'paused', 'cancelled'],
  ready: ['running', 'awaiting_approval', 'paused', 'cancelled'],
  awaiting_approval: ['ready', 'paused', 'cancelled'],
  running: ['verifying', 'passed', 'failed', 'awaiting_input', 'unknown', 'cancelled'],
  awaiting_input: ['running', 'unknown', 'cancelled'],
  verifying: ['passed', 'failed', 'unknown', 'cancelled'],
  passed: ['completed'],
  failed: ['retrying', 'cancelled'],
  retrying: ['ready', 'paused', 'cancelled'],
  paused: ['pending', 'ready', 'cancelled'],
  unknown: ['running', 'verifying', 'ready', 'failed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export const TERMINAL: ReadonlySet<TaskState> = new Set(['completed', 'cancelled']);

/** States that hold resource locks and count toward concurrency. */
export const ACTIVE: ReadonlySet<TaskState> = new Set(['running', 'verifying', 'awaiting_input', 'unknown']);

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: TaskState,
    readonly to: TaskState,
  ) {
    super(`illegal transition ${from} → ${to}`);
  }
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskState, to: TaskState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}
