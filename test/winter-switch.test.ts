import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { winterPage } from '../src/shared/winter-break.ts';

const script = readFileSync(new URL('../public/winter-switch.js', import.meta.url), 'utf8');

test('a sleeping tab asks the server about both transitions and stops polling after reopening', async () => {
  const start = Date.parse('2026-12-18T13:00:00Z');
  const end = Date.parse('2027-01-10T23:00:00Z');
  for (const pathname of ['/', '/stats', '/news', '/news/a-release', '/winter-break']) {
    const display = pathname === '/winter-break';
    const boundary = display ? end : start;
    let server = boundary - 120_000;
    const document = new EventTarget();
    const navigations: string[] = [];
    let tick: (() => void) | undefined;
    const href = `https://lunchit.test${pathname}`;
    runInNewContext(script, {
      document,
      window: new EventTarget(),
      AbortController,
      URL,
      location: { pathname, href, replace: (target: string) => navigations.push(target) },
      Date: { now: () => server + 5000 },
      setInterval(callback: () => void) {
        tick = callback;
      },
      clearInterval() {
        tick = undefined;
      },
      async fetch(url: string, options: { method: string }) {
        if (url !== href || options.method !== 'HEAD') throw new Error('Expected a HEAD request for the current page');
        const page = winterPage(pathname, server);
        const headers = new Headers();
        if (page?.refresh) headers.set('refresh', page.refresh);
        return { ok: true, redirected: !!page?.redirect, url: new URL(page?.redirect ?? href, href).href, headers };
      },
    });

    // The device is already past the boundary but the server is still before it.
    server = boundary - 1000;
    document.dispatchEvent(new Event('visibilitychange'));
    await setImmediate();
    assert.deepEqual(navigations, []);
    assert.ok(tick);

    // The browser missed the scheduled refresh and resumes with no visibility event.
    server = boundary + 30_000;
    tick();
    await setImmediate();
    assert.deepEqual(navigations, [display ? '/' : '/winter-break']);

    if (!display) {
      server = end + 1000;
      document.dispatchEvent(new Event('visibilitychange'));
      await setImmediate();
      assert.equal(tick, undefined);
    }
  }
});
