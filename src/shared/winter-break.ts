// One winter break, not an annual schedule. Both times are CET in Gothenburg.
export const BREAK_START = Date.parse('2026-12-18T14:00:00+01:00');
export const BREAK_END = Date.parse('2027-01-11T00:00:00+01:00');
export const DISPLAY_PATH = '/winter-break';

export function winterRedirect(pathname: string, now = Date.now()): string | null {
  const closed = now >= BREAK_START && now < BREAK_END;
  if (pathname === DISPLAY_PATH) return closed ? null : '/';
  const page = pathname === '/' || pathname === '/stats' || pathname === '/news' || pathname.startsWith('/news/');
  return closed && page ? DISPLAY_PATH : null;
}
