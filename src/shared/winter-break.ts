// One winter break, not an annual schedule. Both times are CET in Gothenburg.
const BREAK_START = Date.parse('2026-12-18T14:00:00+01:00');
const BREAK_END = Date.parse('2027-01-11T00:00:00+01:00');
export const DISPLAY_PATH = '/winter-break';

function lunchPage(pathname: string) {
  return pathname === '/' || pathname === '/stats' || pathname === '/news' || pathname.startsWith('/news/');
}

export function winterRedirect(pathname: string, now = Date.now()): string | null {
  const closed = now >= BREAK_START && now < BREAK_END;
  if (pathname === DISPLAY_PATH) return closed ? null : '/';
  return closed && lunchPage(pathname) ? DISPLAY_PATH : null;
}

export function winterPage(pathname: string, now = Date.now()) {
  const redirect = winterRedirect(pathname, now);
  if (redirect) return { redirect };
  if (now >= BREAK_END || (pathname !== DISPLAY_PATH && !lunchPage(pathname))) return null;

  // HTTP Refresh takes a relative delay. A kiosk with a fast clock still waits for the server.
  const deadline = pathname === DISPLAY_PATH ? BREAK_END : BREAK_START;
  return { refresh: String(Math.ceil((deadline - now) / 1000)) };
}
