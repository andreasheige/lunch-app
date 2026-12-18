import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { addDiets } from './src/server/diet.ts';
import { getLunch, parseCaptured } from './src/server/lunch.ts';
import { GIT_LOG_FORMAT, groupReleases, parseCommitLog, toPosts } from './src/server/releases.ts';
import type { Weekday } from './src/shared/types.ts';
import { DISPLAY_PATH, winterPage } from './src/shared/winter-break.ts';

const DAYS: Record<string, Weekday | undefined> = {
  mon: 'Måndag',
  tue: 'Tisdag',
  wed: 'Onsdag',
  thu: 'Torsdag',
  fri: 'Fredag',
};

const PORT = Number(process.env.PORT) || 3000;
// The pages as `astro build` wrote them (npm start builds first); lunch.json and releases.json are live below.
const DIST_DIR = path.join(import.meta.dirname, 'dist');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');

  // Keep the display directly previewable on the dev server outside the break.
  const winter = req.method === 'GET' || req.method === 'HEAD' ? winterPage(pathname) : null;
  if (winter?.redirect && pathname !== DISPLAY_PATH) {
    res.writeHead(302, { location: winter.redirect, 'cache-control': 'no-store' });
    return res.end();
  }
  if (winter?.refresh) {
    res.setHeader('refresh', winter.refresh);
    res.setHeader('cache-control', 'no-store');
  }

  if (pathname === '/lunch.json') {
    const captured = await fs.readFile(path.join(import.meta.dirname, 'captured.json'), 'utf8').catch(() => null);
    // Label-based diets only; Workers AI guesses need the Worker (wrangler dev).
    const data = addDiets(
      await getLunch(parseCaptured(captured), new Date(), undefined, DAYS[searchParams.get('day') ?? '']),
      {},
    );
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(data));
  }

  // Commit subjects only, one release per commit: PR grouping needs GitHub (npm run build) and the texts come from
  // Workers AI + D1, which need the Worker (wrangler dev).
  if (pathname === '/releases.json') {
    const log = execFileSync('git', ['log', '-n', '300', `--format=${GIT_LOG_FORMAT}`], { encoding: 'utf8' });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(toPosts(groupReleases(parseCommitLog(log), []), new Map())));
  }

  // Extensionless page URLs (/news) map to their .html file, as Cloudflare's asset handling does.
  const page = pathname === '/' ? 'index.html' : path.extname(pathname) ? pathname : `${pathname}.html`;
  const file = path.join(DIST_DIR, page);
  if (!file.startsWith(DIST_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  try {
    const body = await fs.readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, () => process.stdout.write(`Lunch app on http://localhost:${PORT}\n`));
