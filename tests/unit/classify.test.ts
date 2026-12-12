import { classifyNotificationText } from '../../src/core/classify';

describe('classifyNotificationText', () => {
  it.each([
    ['Claude needs your permission', 'Approve running npm test?', 'needs_approval'],
    ['Claude finished planning', 'and needs your approval to continue', 'needs_approval'],
    ['Claude is waiting for you', '', 'needs_input'],
    ['Claude has a question', '', 'needs_input'],
    ['Usage limit reached', 'resets at 5pm', 'limit_reached'],
    ['Task failed', 'An error occurred', 'error'],
    ['Task complete', 'Claude finished your task', 'completed'],
    ['작업 완료', '', 'completed'],
    ['승인이 필요합니다', '', 'needs_approval'],
  ])('%s / %s -> %s', (title, body, expected) => {
    expect(classifyNotificationText(title, body).state).toBe(expected);
  });
  it('unfamiliar wording is surfaced as attention with a distinct rule id', () => {
    expect(classifyNotificationText('Claude', 'Hello')).toEqual({ state: 'needs_input', rule: 'notif:unclassified' });
  });
});
