const frame = document.querySelector('.frame');
const screen = frame.querySelector('.screen');
const play = document.getElementById('play');
const expand = document.getElementById('expand');
const counter = document.getElementById('current');
const slides = JSON.parse(frame.dataset.slides);
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const interval = 12_000;
let playing = !motion.matches;
let current = 0;
let requested = 0;
let timer;
let preload;

function schedule() {
  clearTimeout(timer);
  if (!playing || document.hidden) return;
  timer = setTimeout(() => step(1), interval);
  preload = new Image();
  preload.src = slides[(current + 1) % slides.length].src;
}

function setPlayback(on) {
  playing = on;
  play.setAttribute('aria-label', playing ? 'Pausa bildspel' : 'Starta bildspel');
  frame.classList.toggle('paused', !playing);
  schedule();
}

// Keep the old photo visible until the next one has decoded. A newer click wins even on slow connections.
async function step(direction) {
  clearTimeout(timer);
  const target = (requested + direction + slides.length) % slides.length;
  requested = target;
  const { src, alt } = slides[target];
  const photo = preload?.getAttribute('src') === src ? preload : new Image();
  // Consume the preloaded element once, even when paused and stepping back and forth.
  preload = undefined;
  photo.alt = alt;
  if (!photo.src) photo.src = src;
  try {
    await photo.decode();
  } catch {
    // Skip a missing file on the next tick without spinning through the gallery offline.
    if (requested === target) schedule();
    return;
  }
  if (requested !== target) return;
  const previous = screen.lastElementChild;
  screen.append(photo);
  if (!motion.matches) {
    const fade = photo.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 540, easing: 'ease-in-out' });
    fade.finished.then(() => previous.remove());
  } else {
    previous.remove();
  }
  current = target;
  counter.textContent = String(current + 1).padStart(2, '0');
  schedule();
}

document.getElementById('prev').onclick = () => step(-1);
document.getElementById('next').onclick = () => step(1);
play.onclick = () => setPlayback(!playing);
document.addEventListener('keydown', (event) => {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === 'ArrowLeft') step(-1);
  if (event.key === 'ArrowRight') step(1);
});
motion.addEventListener('change', () => {
  if (motion.matches) setPlayback(false);
});
document.addEventListener('visibilitychange', schedule);
if (document.fullscreenEnabled) {
  expand.hidden = false;
  expand.onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await frame.requestFullscreen();
    } catch {
      // Some embedded browsers expose the API but deny the request.
      expand.hidden = !document.fullscreenElement;
    }
  };
  document.addEventListener('fullscreenchange', () => {
    expand.setAttribute('aria-label', document.fullscreenElement ? 'Lämna helskärm' : 'Visa i helskärm');
  });
}
setPlayback(playing);
frame.querySelector('.controls').hidden = false;

const clock = document.querySelector('.clock');
const time = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm', timeStyle: 'medium' });
// A browser can suspend its Refresh timer while asleep. Ask the server on wake and
// periodically, without restarting the slideshow or leaving fullscreen during the break.
let lastTick = Date.now();
let lastCheck = lastTick;
async function checkBreak() {
  lastCheck = Date.now();
  try {
    const response = await fetch(location.href, { method: 'HEAD', cache: 'no-store' });
    if (response.redirected && new URL(response.url).pathname === '/') location.replace('/');
  } catch {
    // Keep the images visible offline. Retry on reconnect or the next check.
  }
}
window.addEventListener('online', checkBreak);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkBreak();
});
function tick() {
  const now = Date.now();
  if (now - lastTick > 5000 || now < lastTick || now - lastCheck >= 60_000) checkBreak();
  lastTick = now;
  clock.querySelector('time').textContent = time.format(now);
}
tick();
clock.hidden = false;
setInterval(tick, 1000);
