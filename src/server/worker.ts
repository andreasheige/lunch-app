// Cloudflare Worker: live /lunch.json (edge-cached 30 min) and its English /translations.json, /releases.json,
// ratings (POST /rate, /ratings.json, /yesterday.json, /stats.json), menu history (/history.json), POST /report → GitHub issue, POST /salad (visitors' Picadeli salads); everything else is served from
// dist/ assets.
import type {
  HistoryResponse,
  LunchResponse,
  RatingSummary,
  ReleasePost,
  ReleaseSource,
  ReleaseText,
  StatsResponse,
  TodaysRatings,
  Weekday,
  YesterdayResponse,
} from '../shared/types.ts';
import { winterPage } from '../shared/winter-break.ts';
import { addDiets, type Classified, DIET_PROMPT, parseModelDiets, unlabelledDishes } from './diet.ts';
import {
  addServed,
  groupWeek,
  type HistoryDishRow,
  recurringDishes,
  type ServedOnRow,
  type ServedRow,
  weekBounds,
} from './history.ts';
import { getLunch, isoWeek, parseCaptured, stockholmDate } from './lunch.ts';
import { menuDayRows } from './menudays.ts';
import { type ContactRow, FROM, notifyEmail } from './notify.ts';
import { type PreviousMenu, parseRating, rangeStart, ratingKey } from './ratings.ts';
import { capturedIsStale, redeploy } from './redeploy.ts';
import { type NoteLang, noteLang, parseReleaseText, RELEASE_PROMPTS, releaseInput, toPosts } from './releases.ts';
import { githubHeaders, handleReport, type ReportEnv } from './report.ts';
import { RESTAURANTS } from './restaurants.ts';
import { approveSalads, handleSalad, type SaladRow, saladDishes } from './salads.ts';
import { menuStrings, parseTranslations, TRANSLATE_PROMPT, type Translations } from './translate.ts';

interface Env extends ReportEnv {
  AI: Ai;
  ASSETS: Fetcher;
  DB: D1Database;
  RATE_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
  EMAIL: SendEmail;
  CF_VERSION_METADATA: WorkerVersionMetadata;
}

const MAX_AGE = 30 * 60;
const DIET_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const DIET_MAX_AGE = 24 * 60 * 60;

// The model's JSON answer to `prompt` for these texts (sent as {"1": text, …}), edge-cached a day under
// `${origin}/${path}/<hash of model + input>`, so only the first request of the day per exact list waits for it.
// Cached answers are parsed again like fresh ones by the caller.
async function cachedAiJson(
  ai: Ai,
  origin: string,
  path: string,
  prompt: string,
  texts: string[],
  maxTokens: number,
): Promise<unknown> {
  const input = JSON.stringify(Object.fromEntries(texts.map((t, i) => [i + 1, t])));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${DIET_MODEL}\n${prompt}\n${input}`));
  const id = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const key = new Request(`${origin}/${path}/${id}`);
  const cached: unknown = await (await caches.default.match(key))?.json();
  if (cached !== undefined) return cached;
  const out = await ai.run(DIET_MODEL, {
    messages: [
      { role: 'system', content: prompt },
      { role: 'user', content: input },
    ],
    response_format: { type: 'json_object' },
    temperature: 0,
    max_tokens: maxTokens,
  });
  const answer = typeof out === 'object' && out !== null && 'response' in out ? out.response : null;
  await caches.default.put(
    key,
    new Response(JSON.stringify(answer), { headers: { 'cache-control': `public, max-age=${DIET_MAX_AGE}` } }),
  );
  return answer;
}

// Workers AI guesses for dishes without a telling label; any failure just leaves them without an icon.
async function classify(ai: Ai, lunch: LunchResponse, origin: string): Promise<Classified> {
  const dishes = unlabelledDishes(lunch);
  if (!dishes.size) return {};
  try {
    const answer = await cachedAiJson(ai, origin, 'diets', DIET_PROMPT, [...dishes.values()], 1024);
    const diets = parseModelDiets(answer, dishes.size);
    const keys = [...dishes.keys()];
    return Object.fromEntries(keys.flatMap((k, i) => (diets[i] ? [[k, diets[i]]] : [])));
  } catch {
    return {};
  }
}

const TRANSLATE_CHUNK = 40;

// English for these Swedish texts, in chunks small enough that the answer fits max_tokens; a failed chunk
// just leaves its texts Swedish.
async function translate(ai: Ai, texts: string[], origin: string): Promise<Translations> {
  const chunks = Array.from({ length: Math.ceil(texts.length / TRANSLATE_CHUNK) }, (_, i) =>
    texts.slice(i * TRANSLATE_CHUNK, (i + 1) * TRANSLATE_CHUNK),
  );
  const maps = await Promise.all(
    chunks.map(async (chunk) => {
      try {
        return parseTranslations(await cachedAiJson(ai, origin, 'translations', TRANSLATE_PROMPT, chunk, 3072), chunk);
      } catch {
        return {};
      }
    }),
  );
  return Object.assign({}, ...maps);
}

const RELEASE_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const RELEASE_BATCH = 4;

// Releases from the build (releases-source.json) with their text in `lang` from D1; up to RELEASE_BATCH without
// one are written by Workers AI and stored, so each release costs one call per language ever. `complete` is false
// while some still show their fallback text, so the response isn't cached until all are done.
async function releasePosts(
  env: Env,
  origin: string,
  lang: NoteLang,
): Promise<{ posts: ReleasePost[]; complete: boolean }> {
  const res = await env.ASSETS.fetch(new Request(`${origin}/releases-source.json`));
  const releases: ReleaseSource[] = res.ok ? await res.json() : [];
  const { results } = await env.DB.prepare('SELECT key, text FROM release_posts WHERE lang = ?')
    .bind(lang)
    .all<{ key: string; text: string }>();
  const texts = new Map<string, ReleaseText>();
  for (const r of results) {
    const t = parseReleaseText(r.text);
    if (t) texts.set(r.key, t);
  }
  const missing = releases.filter((r) => !texts.has(r.key)).slice(0, RELEASE_BATCH);
  await Promise.all(
    missing.map(async (r) => {
      try {
        const out = await env.AI.run(RELEASE_MODEL, {
          messages: [
            { role: 'system', content: RELEASE_PROMPTS[lang] },
            { role: 'user', content: releaseInput(r) },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.3,
          max_tokens: 1200,
        });
        const t = parseReleaseText(typeof out === 'object' && out !== null && 'response' in out ? out.response : null);
        if (!t) return;
        await env.DB.prepare('INSERT OR IGNORE INTO release_posts (key, lang, text) VALUES (?, ?, ?)')
          .bind(r.key, lang, JSON.stringify(t))
          .run();
        texts.set(r.key, t);
      } catch {
        // Left pending; the next request tries again.
      }
    }),
  );
  const posts = toPosts(releases, texts);
  return { posts, complete: posts.every((p) => !p.pending) };
}

const DAY_PARAMS: Record<string, Weekday | undefined> = Object.assign(Object.create(null), {
  mon: 'Måndag',
  tue: 'Tisdag',
  wed: 'Onsdag',
  thu: 'Torsdag',
  fri: 'Fredag',
});

// /lunch.json, edge-cached and keyed by deployed version, so a deploy starts with an empty cache instead of
// serving the old menu list.
async function lunchResponse(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { origin, searchParams } = new URL(request.url);
  const asked = searchParams.get('day');
  const requested = asked ? DAY_PARAMS[asked] : undefined;
  const key = new Request(`${origin}/lunch.json?v=${env.CF_VERSION_METADATA.id}${requested ? `&day=${asked}` : ''}`);
  const cached = await caches.default.match(key);
  if (cached) return cached;

  // Menus the build read with a real browser (captured.json, see scripts/capture.ts); 404 when none were.
  const capturedRes = await env.ASSETS.fetch(new Request(`${origin}/captured.json`));
  const lunch = await getLunch(
    parseCaptured(capturedRes.ok ? await capturedRes.text() : null),
    new Date(),
    undefined,
    requested,
  ).then((l) => withSalads(env, l));
  const preview = lunch.date !== stockholmDate().toISOString().slice(0, 10);
  const diets = addDiets(lunch, await classify(env.AI, lunch, origin));
  const data = preview ? diets : await servedBefore(env, diets);
  const res = new Response(JSON.stringify(data), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${MAX_AGE}` },
  });
  ctx.waitUntil(caches.default.put(key, res.clone()));
  if (!preview) ctx.waitUntil(saveMenuDay(env, data));
  return res;
}

// The approved salads (D1 salads) as the dishes of the place that shows visitors' salads; on a failure it keeps
// none, so the page still works.
async function withSalads(env: Env, lunch: LunchResponse): Promise<LunchResponse> {
  if (!lunch.day) return lunch;
  const place = lunch.restaurants.find((r) => r.userDishes);
  if (!place) return lunch;
  try {
    const { results } = await env.DB.prepare(
      `SELECT s.name, s.ingredients, s.price, s.created_at, AVG(r.stars) AS avg FROM salads s
       LEFT JOIN ratings r ON r.restaurant = ? AND r.dish = s.name
       WHERE s.status = 'approved' GROUP BY s.id`,
    )
      .bind(place.id)
      .all<SaladRow>();
    const dishes = saladDishes(results);
    return { ...lunch, restaurants: lunch.restaurants.map((r) => (r === place ? { ...r, dishes } : r)) };
  } catch (err) {
    console.error('salads: lookup failed', err instanceof Error ? err.message : err);
    return lunch;
  }
}

// Marks today's dishes a place served on earlier days (menu_days), for the "served before" line; a failure only
// leaves the marks out.
async function servedBefore(env: Env, lunch: LunchResponse): Promise<LunchResponse> {
  const names = [...new Set(lunch.restaurants.flatMap((r) => r.dishes.map((d) => d.name)))];
  if (!names.length) return lunch;
  try {
    const { results } = await env.DB.prepare(
      `SELECT restaurant, dish, COUNT(DISTINCT date) AS times, MAX(date) AS last FROM menu_days
       WHERE date < ? AND dish IN (SELECT value FROM json_each(?)) GROUP BY restaurant, dish`,
    )
      .bind(lunch.date, JSON.stringify(names))
      .all<ServedRow>();
    return addServed(lunch, results);
  } catch (err) {
    console.error('menu_days: served lookup failed', err instanceof Error ? err.message : err);
    return lunch;
  }
}

// Today's menus into D1 menu_days for the stats history; runs on each cache miss (every 30 min at most) and
// replaces the day's rows, so later diet guesses and menu fixes win. A failure only costs history, not the page.
async function saveMenuDay(env: Env, lunch: LunchResponse): Promise<void> {
  const rows = menuDayRows(lunch);
  if (!rows.length) return;
  const insert = env.DB.prepare(
    'INSERT OR REPLACE INTO menu_days (date, restaurant, dish, description, diet, mentions) VALUES (?, ?, ?, ?, ?, ?)',
  );
  try {
    await env.DB.batch(rows.map((r) => insert.bind(r.date, r.restaurant, r.dish, r.description, r.diet, r.mentions)));
  } catch (err) {
    console.error('menu_days: save failed', err instanceof Error ? err.message : err);
  }
}

const json = (data: unknown, status = 200, maxAge = 0): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    },
  });

// POST /rate: one vote per dish, voter and day (a new vote replaces the old); only for dishes on today's menu.
async function handleRate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Använd POST.' }, 405);
  if (request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'Fel ursprung.' }, 403);
  const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') ?? '' });
  if (!success) return json({ error: 'För många röster. Vänta en minut.' }, 429);
  const raw = await request.text();
  if (raw.length > 2000) return json({ error: 'Ogiltig förfrågan.' }, 413);
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return json({ error: 'Ogiltig förfrågan.' }, 400);
  }
  const lunch: LunchResponse = await (await lunchResponse(request, env, ctx)).json();
  // A vote for another day than today is only looked up against the previous lunch day.
  const forDate = typeof input === 'object' && input !== null && 'date' in input ? input.date : undefined;
  const previous = forDate !== undefined && forDate !== lunch.date ? await previousMenu(env, lunch.date) : null;
  const vote = parseRating(input, lunch, previous);
  if (!vote) return json({ error: 'Rätten finns inte på dagens meny.' }, 400);
  await env.DB.prepare(
    `INSERT INTO ratings (date, restaurant, dish, voter, stars) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (date, restaurant, dish, voter) DO UPDATE SET stars = excluded.stars, created_at = datetime('now')`,
  )
    .bind(vote.date, vote.restaurant, vote.dish, vote.voter, vote.stars)
    .run();
  const summary = await env.DB.prepare(
    'SELECT AVG(stars) AS avg, COUNT(*) AS count FROM ratings WHERE date = ? AND restaurant = ? AND dish = ?',
  )
    .bind(vote.date, vote.restaurant, vote.dish)
    .first<RatingSummary>();
  return json({ ok: true, ...summary });
}

// The previous lunch day (latest menu_days date before today) with its served dishes; null when there is none.
async function previousMenu(env: Env, today: string): Promise<(PreviousMenu & { rows: HistoryDishRow[] }) | null> {
  const { results } = await env.DB.prepare(
    `SELECT date, restaurant, dish, diet FROM menu_days
     WHERE date = (SELECT MAX(date) FROM menu_days WHERE date < ?) ORDER BY rowid`,
  )
    .bind(today)
    .all<HistoryDishRow>();
  const date = results[0]?.date;
  if (!date) return null;
  return { date, keys: new Set(results.map((r) => ratingKey(r.restaurant, r.dish))), rows: results };
}

// GET /yesterday.json?lang=sv|en: the previous lunch day's menu and its averages, to rate it the day after.
async function yesterday(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const lunch: LunchResponse = await (await lunchResponse(request, env, ctx)).json();
  const previous = await previousMenu(env, lunch.date);
  if (!previous) return json({ date: null, places: [], ratings: {}, translations: {} } satisfies YesterdayResponse);
  const { results } = await env.DB.prepare(
    'SELECT restaurant, dish, AVG(stars) AS avg, COUNT(*) AS count FROM ratings WHERE date = ? GROUP BY restaurant, dish',
  )
    .bind(previous.date)
    .all<{ restaurant: string; dish: string } & RatingSummary>();
  const places = groupWeek(previous.rows)[0]?.places ?? [];
  const translations =
    url.searchParams.get('lang') === 'en'
      ? await translate(env.AI, [...new Set(previous.rows.map((r) => r.dish))], url.origin)
      : {};
  return json({
    date: previous.date,
    places,
    ratings: Object.fromEntries(results.map((r) => [ratingKey(r.restaurant, r.dish), { avg: r.avg, count: r.count }])),
    translations,
  } satisfies YesterdayResponse);
}

// GET /ratings.json: averages for today's dishes, for the stars on the cards.
async function todaysRatings(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const lunch: LunchResponse = await (await lunchResponse(request, env, ctx)).json();
  const { results } = await env.DB.prepare(
    'SELECT restaurant, dish, AVG(stars) AS avg, COUNT(*) AS count FROM ratings WHERE date = ? GROUP BY restaurant, dish',
  )
    .bind(lunch.date)
    .all<{ restaurant: string; dish: string } & RatingSummary>();
  const data: TodaysRatings = Object.fromEntries(
    results.map((r) => [ratingKey(r.restaurant, r.dish), { avg: r.avg, count: r.count }]),
  );
  return json(data);
}

const STATS_MAX_AGE = 5 * 60;

// GET /stats.json?range=14|all: everything the /stats page shows, in one round trip.
async function stats(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const range = url.searchParams.get('range') === 'all' ? 'all' : '14';
  const lunch: LunchResponse = await (await lunchResponse(request, env, ctx)).json();
  const from = rangeStart(lunch.date, range);
  const names = new Map(RESTAURANTS.map((r) => [r.id, r.name]));
  const q = (sql: string) => env.DB.prepare(sql).bind(from);
  const [totals, restaurants, dishes, days, divisive, placeDays, stars, rated, menuDays] = await env.DB.batch([
    q(`SELECT COUNT(*) AS votes, COUNT(DISTINCT voter) AS voters,
         COUNT(DISTINCT restaurant || char(10) || dish) AS dishes, AVG(stars) AS avg
       FROM ratings WHERE date >= ?`),
    q(`SELECT restaurant AS id, AVG(stars) AS avg, COUNT(*) AS votes FROM ratings WHERE date >= ?
       GROUP BY restaurant ORDER BY (COUNT(*) >= 3) DESC, avg DESC, votes DESC`),
    q(`SELECT restaurant, dish, AVG(stars) AS avg, COUNT(*) AS votes FROM ratings WHERE date >= ?
       GROUP BY restaurant, dish ORDER BY (COUNT(*) >= 2) DESC, avg DESC, votes DESC LIMIT 5`),
    q(`SELECT date, COUNT(*) AS votes, AVG(stars) AS avg FROM ratings WHERE date >= ? GROUP BY date ORDER BY date`),
    q(`SELECT restaurant, dish, AVG(stars) AS avg, COUNT(*) AS votes,
         AVG(stars * stars) - AVG(stars) * AVG(stars) AS spread
       FROM ratings WHERE date >= ? GROUP BY restaurant, dish HAVING COUNT(*) >= 3 ORDER BY spread DESC LIMIT 1`),
    q(`SELECT restaurant AS id, date, AVG(stars) AS avg, COUNT(*) AS votes FROM ratings WHERE date >= ?
       GROUP BY restaurant, date ORDER BY date`),
    q(`SELECT restaurant AS id, stars, COUNT(*) AS votes FROM ratings WHERE date >= ? GROUP BY restaurant, stars`),
    q(`SELECT restaurant, dish, AVG(stars) AS avg, COUNT(*) AS votes, MIN(stars) AS min, MAX(stars) AS max,
         MAX(date) AS last FROM ratings WHERE date >= ? GROUP BY restaurant, dish ORDER BY avg DESC, votes DESC`),
    q(`SELECT date, COUNT(*) AS dishes, SUM(diet = 'veg') AS veg, SUM(diet = 'fish') AS fish,
         SUM(diet = 'meat') AS meat, SUM(diet IS NULL) AS none FROM menu_days WHERE date >= ? GROUP BY date ORDER BY date`),
  ]);
  const rows = <T>(r: D1Result | undefined) => (r?.results ?? []) as T[]; // D1 rows are untyped; shapes match the SELECTs above
  const name = (id: string) => names.get(id) ?? id;
  const t = rows<StatsResponse['totals']>(totals)[0] ?? { votes: 0, voters: 0, dishes: 0, avg: null };
  const data: StatsResponse = {
    range,
    from: range === 'all' ? (rows<{ date: string }>(days)[0]?.date ?? lunch.date) : from,
    to: lunch.date,
    totals: t,
    restaurants: rows<{ id: string; avg: number; votes: number }>(restaurants).map((r) => ({ ...r, name: name(r.id) })),
    dishes: rows<StatsResponse['dishes'][number]>(dishes).map((d) => ({ ...d, restaurant: name(d.restaurant) })),
    days: rows<StatsResponse['days'][number]>(days),
    divisive:
      rows<NonNullable<StatsResponse['divisive']>>(divisive).map((d) => ({
        ...d,
        restaurant: name(d.restaurant),
      }))[0] ?? null,
    placeDays: rows<StatsResponse['placeDays'][number]>(placeDays),
    stars: rows<StatsResponse['stars'][number]>(stars),
    rated: rows<StatsResponse['rated'][number]>(rated).map((d) => ({ ...d, restaurant: name(d.restaurant) })),
    menuDays: rows<StatsResponse['menuDays'][number]>(menuDays),
  };
  if (url.searchParams.get('lang') !== 'en') return json(data, 200, STATS_MAX_AGE);
  // Dish names are as the menu said them, in Swedish; restaurant names stay as they are.
  const en = await translate(
    env.AI,
    [
      ...new Set([
        ...data.dishes.map((d) => d.dish),
        ...data.rated.map((d) => d.dish),
        ...(data.divisive ? [data.divisive.dish] : []),
      ]),
    ],
    url.origin,
  );
  const tr = (s: string) => en[s] ?? s;
  return json(
    {
      ...data,
      dishes: data.dishes.map((d) => ({ ...d, dish: tr(d.dish) })),
      rated: data.rated.map((d) => ({ ...d, dish: tr(d.dish) })),
      divisive: data.divisive && { ...data.divisive, dish: tr(data.divisive.dish) },
    } satisfies StatsResponse,
    200,
    STATS_MAX_AGE,
  );
}

// GET /history.json?lang=sv|en: the latest week's menus, its best-rated dishes and the dishes that keep coming
// back, from menu_days and ratings.
async function history(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const lunch: LunchResponse = await (await lunchResponse(request, env, ctx)).json();
  const span = await env.DB.prepare(
    'SELECT MIN(date) AS since, MAX(date) AS latest, COUNT(DISTINCT date) AS days FROM menu_days WHERE date <= ?',
  )
    .bind(lunch.date)
    .first<{ since: string | null; latest: string | null; days: number }>();
  const names = new Map(RESTAURANTS.map((r) => [r.id, r.name]));
  const name = (id: string) => names.get(id) ?? id;
  let data: HistoryResponse = { since: span?.since ?? null, days: span?.days ?? 0, week: null, top: [], recurring: [] };
  if (span?.latest) {
    const { from, to } = weekBounds(span.latest);
    const [week, top, recurring] = await env.DB.batch([
      env.DB.prepare(
        'SELECT date, restaurant, dish, diet FROM menu_days WHERE date BETWEEN ? AND ? ORDER BY date, rowid',
      ).bind(from, to),
      env.DB.prepare(
        `SELECT restaurant, dish, AVG(stars) AS avg, COUNT(*) AS votes, MAX(date) AS date FROM ratings
         WHERE date BETWEEN ? AND ? GROUP BY restaurant, dish
         ORDER BY (COUNT(*) >= 2) DESC, avg DESC, votes DESC LIMIT 5`,
      ).bind(from, to),
      env.DB.prepare('SELECT date, restaurant, dish FROM menu_days WHERE date <= ?').bind(lunch.date),
    ]);
    const rows = <T>(r: D1Result | undefined) => (r?.results ?? []) as T[]; // D1 rows are untyped; shapes match the SELECTs above
    data = {
      ...data,
      week: { week: isoWeek(new Date(`${from}T00:00:00Z`)), from, to, days: groupWeek(rows<HistoryDishRow>(week)) },
      top: rows<HistoryResponse['top'][number]>(top).map((d) => ({ ...d, restaurant: name(d.restaurant) })),
      recurring: recurringDishes(rows<ServedOnRow>(recurring)).map((d) => ({
        ...d,
        restaurant: name(d.restaurant),
      })),
    };
  }
  if (url.searchParams.get('lang') !== 'en') return json(data, 200, STATS_MAX_AGE);
  // Dish names are as the menu said them, in Swedish; restaurant names stay as they are.
  const en = await translate(
    env.AI,
    [
      ...new Set([
        ...(data.week?.days.flatMap((d) => d.places.flatMap((p) => p.dishes.map((x) => x.dish))) ?? []),
        ...data.top.map((d) => d.dish),
        ...data.recurring.map((d) => d.dish),
      ]),
    ],
    url.origin,
  );
  const tr = (s: string) => en[s] ?? s;
  return json(
    {
      ...data,
      week: data.week && {
        ...data.week,
        days: data.week.days.map((d) => ({
          ...d,
          places: d.places.map((p) => ({ ...p, dishes: p.dishes.map((x) => ({ ...x, dish: tr(x.dish) })) })),
        })),
      },
      top: data.top.map((d) => ({ ...d, dish: tr(d.dish) })),
      recurring: data.recurring.map((d) => ({ ...d, dish: tr(d.dish) })),
    } satisfies HistoryResponse,
    200,
    STATS_MAX_AGE,
  );
}

// GET /translations.json: English for today's menu texts, by their Swedish original. Only English visitors ask,
// so Swedish page loads never wait on the model.
async function translations(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const origin = new URL(request.url).origin;
  const key = new Request(`${origin}/translations.json?v=${env.CF_VERSION_METADATA.id}`);
  const cached = await caches.default.match(key);
  if (cached) return cached;
  const lunch: LunchResponse = await (await lunchResponse(request, env, ctx)).json();
  const res = json(await translate(env.AI, menuStrings(lunch), origin), 200, MAX_AGE);
  ctx.waitUntil(caches.default.put(key, res.clone()));
  return res;
}

const NOTIFY_BATCH = 20;

// Cron (wrangler.jsonc triggers): for reporters who asked to hear back, checks their issue on GitHub; once it's
// closed, sends the email and deletes the contact. Contacts whose issue never closes go after 180 days.
async function notifyReporters(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM report_contacts WHERE created_at < datetime('now', '-180 days')").run();
  const { results } = await env.DB.prepare(
    `SELECT issue, kind, title, name, email FROM report_contacts ORDER BY issue LIMIT ${NOTIFY_BATCH}`,
  ).all<ContactRow>();
  for (const row of results) {
    try {
      const res = await fetch(`https://api.github.com/repos/andreasheige/lunch-app/issues/${row.issue}`, {
        headers: githubHeaders(env.GITHUB_TOKEN),
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM report_contacts WHERE issue = ?').bind(row.issue).run();
        continue;
      }
      if (!res.ok) continue;
      const issue: { state?: string; state_reason?: string | null } = await res.json();
      if (issue.state !== 'closed') continue;
      const mail = notifyEmail(row, issue.state_reason ?? null);
      await env.EMAIL.send({ from: FROM, to: row.email, replyTo: FROM, ...mail });
      await env.DB.prepare('DELETE FROM report_contacts WHERE issue = ?').bind(row.issue).run();
    } catch (err) {
      // Kept for the next run; surfaces in Workers Logs.
      console.error('notify: failed for issue', row.issue, err instanceof Error ? err.message : err);
    }
  }
}

// Cron: starts the deploy when the menu captured at build time is from another week (see redeploy.ts).
async function redeployIfStale(env: Env): Promise<void> {
  try {
    const res = await env.ASSETS.fetch(new Request('https://lunchit.se/captured.json'));
    if (capturedIsStale(parseCaptured(res.ok ? await res.text() : null))) await redeploy(env.GITHUB_TOKEN);
  } catch (err) {
    // Tried again on the next run; surfaces in Workers Logs.
    console.error('redeploy: failed', err instanceof Error ? err.message : err);
  }
}

export default {
  async scheduled(_event, env, ctx): Promise<void> {
    ctx.waitUntil(notifyReporters(env));
    ctx.waitUntil(redeployIfStale(env));
    ctx.waitUntil(approveSalads(env, NOTIFY_BATCH));
  },

  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    const winter = request.method === 'GET' || request.method === 'HEAD' ? winterPage(pathname) : null;
    if (winter?.redirect) {
      return new Response(null, { status: 302, headers: { location: winter.redirect, 'cache-control': 'no-store' } });
    }
    if (winter?.refresh) {
      const asset = await env.ASSETS.fetch(request);
      // A browser revalidating yesterday's HTML needs the new refresh header too.
      if (!asset.ok && asset.status !== 304) return asset;
      const page = new Response(asset.body, asset);
      page.headers.set('refresh', winter.refresh);
      page.headers.set('cache-control', 'no-store');
      return page;
    }
    if (pathname === '/report') return handleReport(request, env);
    if (pathname === '/salad') return handleSalad(request, env);
    if (pathname === '/releases.json') {
      const url = new URL(request.url);
      const lang = noteLang(url.searchParams.get('lang'));
      const key = new Request(`${url.origin}/releases.json?v=${env.CF_VERSION_METADATA.id}&lang=${lang}`);
      const cached = await caches.default.match(key);
      if (cached) return cached;
      const { posts, complete } = await releasePosts(env, url.origin, lang);
      const res = new Response(JSON.stringify(posts), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': complete ? `public, max-age=${MAX_AGE}` : 'no-store',
        },
      });
      if (complete) ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    }
    if (pathname === '/rate') return handleRate(request, env, ctx);
    if (pathname === '/ratings.json') return todaysRatings(request, env, ctx);
    if (pathname === '/yesterday.json') return yesterday(request, env, ctx);
    if (pathname === '/stats.json') return stats(request, env, ctx);
    if (pathname === '/history.json') return history(request, env, ctx);
    if (pathname === '/translations.json') return translations(request, env, ctx);
    if (pathname !== '/lunch.json') return env.ASSETS.fetch(request);
    return lunchResponse(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
