// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import { nextSchedule } from '../review.ts';
import type { ReviewAttemptResult, ReviewNext, ReviewOverview } from '../../shared/review.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
// The user's moves for the synthetic puzzle solution 'g8h8 e1e8'.
const USER_MOVES = ['e1e8'];
const DAY_MS = 24 * 60 * 60 * 1000;

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

const setup = async () => {
  const db = await createTestDb();
  for (const [id, rating] of [
    ['p1', 1200],
    ['p2', 1500],
  ] as const) {
    await db.execute({
      sql: 'INSERT INTO puzzles (id, fen, moves, rating) VALUES (?, ?, ?, ?)',
      args: [id, '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1', 'g8h8 e1e8', rating],
    });
    await db.execute({
      sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?)',
      args: [id, 'mateIn1'],
    });
  }

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/token'))
      return Response.json({ access_token: 'token-abc', refresh_token: 'refresh-abc', expires_in: 3600 });
    if (url.endsWith('/api/account')) return Response.json({ id: 'alice', username: 'Alice' });
    if (url.includes('/api/puzzle/batch/mix')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { solutions?: { id: string }[] };
      return Response.json({ rounds: (body.solutions ?? []).map(s => ({ id: s.id })) });
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });

  const config = loadConfig({
    APP_URL: 'http://localhost:8080',
    TOKEN_ENCRYPTION_KEY: KEY,
    COOKIE_SECURE: 'false',
  });
  const app = createApp({ db, config, fetch: fetchMock as unknown as typeof fetch });
  return { app, db };
};

const cookieOf = (res: Response): string => (res.headers.get('set-cookie') ?? '').split(';')[0];

const authed = (cookie: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set('Cookie', cookie);
  headers.set('X-Requested-With', 'fetch');
  return { ...init, headers };
};

const login = async (app: ReturnType<typeof createApp>): Promise<string> => {
  const start = await app.request('http://localhost/api/auth/login');
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const stateCookie = (start.headers.get('set-cookie') ?? '').split(';')[0];
  const callback = await app.request(`http://localhost/api/auth/callback?code=abc&state=${state}`, {
    headers: { Cookie: stateCookie },
  });
  return cookieOf(callback);
};

const getJson = async <T>(app: ReturnType<typeof createApp>, cookie: string, path: string): Promise<T> =>
  jsonOf<T>(await app.request(`http://localhost${path}`, authed(cookie)));

const postAttempt = (app: ReturnType<typeof createApp>, cookie: string, body: Record<string, unknown>) =>
  app.request(
    'http://localhost/api/review/attempts',
    authed(cookie, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

describe('review scheduling', () => {
  it('advances 1 day, 6 days, then interval × ease and resets on failure', () => {
    const now = 1_000_000;
    const first = nextSchedule({ ease: 2.5, intervalDays: 0, reps: 0, lapses: 0 }, 'solved', now);
    expect(first.intervalDays).toBe(1);
    expect(first.dueAt).toBe(now + DAY_MS);
    expect(first.reps).toBe(1);

    const second = nextSchedule(first, 'solved', now);
    expect(second.intervalDays).toBe(6);
    expect(second.reps).toBe(2);

    const third = nextSchedule(second, 'solved', now);
    expect(third.intervalDays).toBeCloseTo(6 * second.ease);

    const failed = nextSchedule(third, 'failed', now);
    expect(failed.intervalDays).toBe(1);
    expect(failed.reps).toBe(0);
    expect(failed.lapses).toBe(1);
    expect(failed.ease).toBeCloseTo(third.ease - 0.2);
    expect(failed.dueAt).toBe(now + DAY_MS);
  });

  it('never lowers the ease below the floor', () => {
    let state = { ease: 1.3, intervalDays: 1, reps: 0, lapses: 5 };
    for (let i = 0; i < 5; i++) state = nextSchedule(state, 'failed', 0);
    expect(state.ease).toBe(1.3);
  });
});

describe('review api', () => {
  it('requires a session', async () => {
    const { app } = await setup();
    const res = await app.request('http://localhost/api/review/overview');
    expect(res.status).toBe(401);
  });

  it('shows due review cards for the current user only', async () => {
    const { app, db } = await setup();
    const cookie = await login(app);
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO review_cards (user_id, puzzle_id, due_at, ease, interval_days, reps, lapses, last_result, last_reviewed_at, created_at)
            VALUES ('alice', 'p1', ?, 2.5, 1, 0, 0, 'failed', ?, ?)`,
      args: [0, now, now],
    });

    const overview = await getJson<ReviewOverview>(app, cookie, '/api/review/overview');
    expect(overview.total).toBe(1);
    expect(overview.due).toBe(1);
    expect(overview.cards[0].puzzleId).toBe('p1');
    expect(overview.cards[0].themes).toEqual(['mateIn1']);
    expect(overview.cards[0].rating).toBe(1200);

    // Another user sees nothing.
    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', now, now],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;
    const bobOverview = await getJson<ReviewOverview>(app, bobCookie, '/api/review/overview');
    expect(bobOverview.total).toBe(0);
    expect(bobOverview.cards).toEqual([]);
  });

  it('serves due cards, records attempts and reschedules them', async () => {
    const { app, db } = await setup();
    const cookie = await login(app);
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO review_cards (user_id, puzzle_id, due_at, created_at)
            VALUES ('alice', 'p1', 0, ?)`,
      args: [now],
    });

    const next = await getJson<ReviewNext>(app, cookie, '/api/review/next');
    expect(next.done).toBe(false);
    expect(next.due).toBe(1);
    expect(next.puzzle?.id).toBe('p1');
    expect(next.puzzle?.themes).toEqual(['mateIn1']);

    const solvedRes = await postAttempt(app, cookie, {
      puzzleId: 'p1',
      durationMs: 1500,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(solvedRes.status).toBe(200);
    const solved = await jsonOf<ReviewAttemptResult>(solvedRes);
    expect(solved.intervalDays).toBe(1);
    expect(solved.dueAt).toBeGreaterThan(now + DAY_MS - 5000);
    expect(solved.due).toBe(0);
    expect(solved.nextDueAt).toBe(solved.dueAt);

    const duplicate = await postAttempt(app, cookie, {
      puzzleId: 'p1',
      durationMs: 1500,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(duplicate.status).toBe(409);

    const done = await getJson<ReviewNext>(app, cookie, '/api/review/next');
    expect(done.done).toBe(true);

    // Make it due again, then fail it: the interval resets to one day.
    await db.execute({ sql: `UPDATE review_cards SET due_at = 0 WHERE user_id = 'alice'` });
    const failedRes = await postAttempt(app, cookie, {
      puzzleId: 'p1',
      durationMs: 2000,
      result: 'failed',
      movesPlayed: 0,
      failedAtMove: 1,
      moves: [],
    });
    const failed = await jsonOf<ReviewAttemptResult>(failedRes);
    expect(failed.intervalDays).toBe(1);
    expect(failed.dueAt).toBeGreaterThan(now + DAY_MS - 5000);
    const card = await db.execute(`SELECT * FROM review_cards WHERE user_id = 'alice' AND puzzle_id = 'p1'`);
    expect(Number(card.rows[0].lapses)).toBe(1);
    expect(Number(card.rows[0].reps)).toBe(0);
    expect(String(card.rows[0].last_result)).toBe('failed');
    const ratings = await db.execute({
      sql: `SELECT module, skill_type, COUNT(*) AS games FROM app_rating_events
            WHERE user_id = 'alice' GROUP BY module, skill_type`,
    });
    expect(ratings.rows.map(row => [String(row.module), String(row.skill_type), Number(row.games)])).toEqual([
      ['review', 'normalTactics', 2],
    ]);
  });

  it('queues review results for Lichess and exposes the sync status', async () => {
    const { app, db } = await setup();
    const cookie = await login(app);
    await db.execute({
      sql: `INSERT INTO review_cards (user_id, puzzle_id, due_at, created_at) VALUES ('alice', 'p1', 0, ?)`,
      args: [Date.now()],
    });

    await postAttempt(app, cookie, {
      puzzleId: 'p1',
      durationMs: 800,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });

    const submissions = await db.execute('SELECT attempt_id, puzzle_id, status FROM lichess_submissions');
    expect(submissions.rows).toHaveLength(1);
    expect(String(submissions.rows[0].status)).toBe('sent');
    const summary = await getJson<{ sent: number; pending: number }>(app, cookie, '/api/review/submissions');
    expect(summary.sent).toBe(1);
    expect(summary.pending).toBe(0);
  });

  it('rejects attempts for cards owned by another user', async () => {
    const { app, db } = await setup();
    const cookie = await login(app);
    await db.execute({
      sql: `INSERT INTO review_cards (user_id, puzzle_id, due_at, created_at) VALUES ('bob', 'p1', 0, ?)`,
      args: [Date.now()],
    });
    const res = await postAttempt(app, cookie, {
      puzzleId: 'p1',
      durationMs: 800,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(res.status).toBe(404);
  });

  it('queues failed Woodpecker attempts for review', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    const set = await jsonOf<{ id: string }>(
      await app.request(
        'http://localhost/api/woodpecker/sets',
        authed(cookie, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Review source',
            themes: [],
            ratingMin: 0,
            ratingMax: 4000,
            puzzleCount: 1,
            repetitions: 1,
          }),
        }),
      ),
    );
    const run = await jsonOf<{ id: string }>(
      await app.request(
        `http://localhost/api/woodpecker/sets/${set.id}/runs`,
        authed(cookie, { method: 'POST' }),
      ),
    );
    const next = await getJson<{ puzzle: { id: string; round: number } }>(
      app,
      cookie,
      `/api/woodpecker/runs/${run.id}/next`,
    );
    const attempt = await app.request(
      `http://localhost/api/woodpecker/runs/${run.id}/attempts`,
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          puzzleId: next.puzzle.id,
          round: next.puzzle.round,
          durationMs: 1000,
          result: 'failed',
          movesPlayed: 0,
          failedAtMove: 1,
          moves: [],
        }),
      }),
    );
    expect(attempt.status).toBe(200);

    const overview = await getJson<ReviewOverview>(app, cookie, '/api/review/overview');
    expect(overview.total).toBe(1);
    expect(overview.due).toBe(1);
    expect(overview.cards[0].puzzleId).toBe(next.puzzle.id);
  });
});
