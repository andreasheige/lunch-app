import assert from 'node:assert/strict';
import { test } from 'node:test';
import { winterPage } from '../src/shared/winter-break.ts';

const start = Date.parse('2026-12-18T13:00:00Z');
const end = Date.parse('2027-01-10T23:00:00Z');

test('a kiosk refreshes on server time even when its own clock runs ahead', () => {
  for (const page of ['/', '/stats', '/news', '/news/a-release']) {
    assert.deepEqual(winterPage(page, start - 60_001), { refresh: '61' });
    assert.deepEqual(winterPage(page, start - 1), { refresh: '1' });
    assert.deepEqual(winterPage(page, start), { redirect: '/winter-break' });
    assert.equal(winterPage(page, end), null);
  }
  assert.deepEqual(winterPage('/winter-break', start), { refresh: '2023200' });
  assert.deepEqual(winterPage('/winter-break', end - 1), { refresh: '1' });
});

test('a display checking back after sleep is redirected home as soon as the break ends', () => {
  assert.deepEqual(winterPage('/winter-break', end), { redirect: '/' });
  assert.deepEqual(winterPage('/winter-break', end + 86_400_000), { redirect: '/' });
});

test('only pages get a refresh header', () => {
  for (const path of ['/lunch.json', '/report', '/stats.json', '/code-factory/slide.webp', '/news.js']) {
    assert.equal(winterPage(path, start - 1), null);
    assert.equal(winterPage(path, start), null);
  }
});
