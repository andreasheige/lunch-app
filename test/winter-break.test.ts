import assert from 'node:assert/strict';
import { test } from 'node:test';
import { winterRedirect } from '../src/shared/winter-break.ts';

test('Lunchit closes at 14:00 on 18 December and reopens at midnight on 11 January in Gothenburg', () => {
  for (const [time, closed] of [
    ['2026-12-18T12:59:59.999Z', false],
    ['2026-12-18T13:00:00Z', true],
    ['2026-12-31T23:00:00Z', true],
    ['2027-01-10T22:59:59Z', true],
    ['2027-01-10T23:00:00Z', false],
    ['2027-12-24T11:00:00Z', false],
  ] as const) {
    const now = Date.parse(time);
    for (const page of ['/', '/stats', '/news', '/news/a-release']) {
      assert.equal(winterRedirect(page, now), closed ? '/winter-break' : null, `${page} at ${time}`);
    }
    assert.equal(winterRedirect('/winter-break', now), closed ? null : '/');
  }
});

test('the break leaves API calls and static assets alone', () => {
  for (const path of ['/lunch.json', '/report', '/stats.json', '/code-factory/slide.webp', '/news.js']) {
    assert.equal(winterRedirect(path, Date.parse('2026-12-25T12:00:00Z')), null);
  }
});
