// One winter break, not an annual schedule. Both times are CET in Gothenburg.
const BREAK_START = Date.parse('2026-12-18T14:00:00+01:00');
const BREAK_END = Date.parse('2027-01-11T00:00:00+01:00');
export const DISPLAY_PATH = '/winter-break';

export function winterPage(pathname: string, now = Date.now()) {
  const display = pathname === DISPLAY_PATH;
  const page = pathname === '/' || pathname === '/stats' || pathname === '/news' || pathname.startsWith('/news/');
  if (!display && !page) return null;

  const closed = now >= BREAK_START && now < BREAK_END;
  if (display !== closed) return { redirect: closed ? DISPLAY_PATH : '/' };
  if (now >= BREAK_END) return null;

  // HTTP Refresh takes a relative delay. A kiosk with a fast clock still waits for the server.
  const deadline = closed ? BREAK_END : BREAK_START;
  return { refresh: String(Math.ceil((deadline - now) / 1000)) };
}
