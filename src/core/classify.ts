import type { SessionState } from './types';

/**
 * Classify the text of a web notification fired by claude.ai itself.
 * The text is used only for this classification and is never stored.
 * Order matters: approval/input checks come before "done" words because a
 * message like "Claude finished planning and needs your approval" is an approval.
 */
const RULES: Array<[SessionState, RegExp]> = [
  ['needs_approval', /(permission|approv|allow|authori[sz]e|승인|허용|권한)/i],
  ['needs_input', /(waiting for (you|your)|needs? (your )?(input|response|reply|answer)|question|respond|입력|응답|답변|질문|기다리)/i],
  ['limit_reached', /(usage limit|rate limit|limit reached|out of (usage|credits)|한도|사용량)/i],
  ['error', /(error|failed|failure|crash|오류|실패|에러)/i],
  ['completed', /(complete|completed|finished|done|ready|완료|끝났|준비)/i],
];

export function classifyNotificationText(title: string, body: string): { state: SessionState; rule: string } {
  const text = `${title}\n${body}`;
  for (const [state, re] of RULES) {
    if (re.test(text)) return { state, rule: `notif:${state}` };
  }
  // claude.ai fired a notification but the wording is unfamiliar: it still means
  // "look at me". Treat as needs_input with a distinct rule id so diagnostics show it.
  return { state: 'needs_input', rule: 'notif:unclassified' };
}
