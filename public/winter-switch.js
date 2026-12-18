// Sleeping browsers can suspend the HTTP Refresh countdown. Ask the Worker which
// page to show on wake, reconnect and periodically, even if the device clock is off.
const display = '/winter-break';
const destination = location.pathname === display ? '/' : display;
const listeners = new AbortController();
const { signal } = listeners;
let lastTick = Date.now();
let lastCheck = lastTick;

async function checkBreak() {
  lastCheck = Date.now();
  try {
    const response = await fetch(location.href, { method: 'HEAD', cache: 'no-store' });
    if (response.redirected && new URL(response.url).pathname === destination) {
      location.replace(destination);
    } else if (response.ok && !response.redirected && !response.headers.has('refresh')) {
      // Regular pages have no more scheduled changes after reopening.
      clearInterval(timer);
      listeners.abort();
    }
  } catch {
    // Keep the current page offline. Retry on reconnect or the next check.
  }
}

window.addEventListener('online', checkBreak, { signal });
window.addEventListener(
  'pageshow',
  (event) => {
    if (event.persisted) checkBreak();
  },
  { signal },
);
document.addEventListener(
  'visibilitychange',
  () => {
    if (!document.hidden) checkBreak();
  },
  { signal },
);
const timer = setInterval(() => {
  const now = Date.now();
  if (now - lastTick > 5000 || now < lastTick || now - lastCheck >= 60_000) checkBreak();
  lastTick = now;
}, 1000);
