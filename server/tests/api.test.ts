// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import type {
  NextPuzzle,
  Report,
  Run,
  WeaknessList,
  WoodpeckerSet,
  WoodpeckerSetListItem,
  WoodpeckerSetStats,
} from '../../shared/woodpecker.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

// The user's moves in a Lichess puzzle solution are the odd-indexed entries
// (the list starts with the opponent's setup move).
const userMoves = (solution: string): string[] =>
  solution
    .split(' ')
    .filter(Boolean)
    .filter((_, index) => index % 2 === 1);

const setup = async (account: Record<string, unknown> = { id: 'alice', username: 'Alice' }) => {
  const db = await createTestDb();
  for (let i = 1; i <= 6; i++) {
    await db.execute({
      sql: 'INSERT INTO puzzles (id, fen, moves, rating) VALUES (?, ?, ?, ?)',
      args: [`p${i}`, 'rk6/8/8/8/8/8/8/6K1 w - - 0 1', 'a1a2 a8a7', 1200 + i * 100],
    });
    await db.execute({
      sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?)',
      args: [`p${i}`, i % 2 ? 'fork' : 'pin'],
    });
  }

  const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/token'))
      return Response.json({ access_token: 'token-abc', refresh_token: 'refresh-abc', expires_in: 3600 });
    if (url.endsWith('/api/account')) return Response.json(account);
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });

  const config = loadConfig({
    APP_URL: 'http://localhost:8080',
    TOKEN_ENCRYPTION_KEY: KEY,
    COOKIE_SECURE: 'false',
  });
  const app = createApp({ db, config, fetch: fetchMock as unknown as typeof fetch });
  return { app, db, fetchMock };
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
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const stateCookie = (start.headers.get('set-cookie') ?? '').split(';')[0];
  const callback = await app.request(`http://localhost/api/auth/callback?code=abc&state=${state}`, {
    headers: { Cookie: stateCookie },
  });
  expect(callback.status).toBe(302);
  return cookieOf(callback);
};

describe('auth', () => {
  it('completes the OAuth callback and exposes the session', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    expect(cookie).toMatch(/^liu_session=/);
    const me = await app.request('http://localhost/api/auth/me', authed(cookie));
    expect(await jsonOf(me)).toEqual({ id: 'alice', username: 'Alice' });
  });

  it('exposes the Lichess puzzle rating for the navbar', async () => {
    const { app } = await setup({
      id: 'alice',
      username: 'Alice',
      perfs: { puzzle: { rating: 1512.4 } },
    });
    const cookie = await login(app);
    const res = await app.request('http://localhost/api/auth/puzzle-rating', authed(cookie));
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({ rating: 1512 });
  });

  it('omits the puzzle rating when Lichess has none', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    const res = await app.request('http://localhost/api/auth/puzzle-rating', authed(cookie));
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({});
  });

  it('requires a session for the puzzle rating', async () => {
    const { app } = await setup();
    const res = await app.request('http://localhost/api/auth/puzzle-rating');
    expect(res.status).toBe(401);
  });

  it('rejects unknown or expired state', async () => {
    const { app } = await setup();
    const res = await app.request('http://localhost/api/auth/callback?code=abc&state=nope');
    expect(res.status).toBe(400);
  });

  it('requires a session for protected routes', async () => {
    const { app } = await setup();
    const res = await app.request('http://localhost/api/woodpecker/sets');
    expect(res.status).toBe(401);
  });

  it('logs out and clears the session', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    const out = await app.request('http://localhost/api/auth/logout', authed(cookie, { method: 'POST' }));
    expect(out.status).toBe(200);
    const me = await app.request('http://localhost/api/auth/me', authed(cookie));
    expect(me.status).toBe(401);
  });
});

describe('CSRF guard', () => {
  it('rejects mutating requests without the custom header', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    const res = await app.request('http://localhost/api/woodpecker/sets', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(res.status).toBe(403);
  });
});

describe('woodpecker', () => {
  it('creates a set, runs it to completion and reports weaknesses', async () => {
    const { app, db } = await setup();
    const cookie = await login(app);

    const created = await app.request(
      'http://localhost/api/woodpecker/sets',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Forks',
          themes: ['fork'],
          ratingMin: 1000,
          ratingMax: 2000,
          puzzleCount: 4,
          repetitions: 2,
        }),
      }),
    );
    expect(created.status).toBe(201);
    const set = await jsonOf<WoodpeckerSet>(created);
    expect(set.puzzleCount).toBe(3); // only 3 fork puzzles exist
    expect(set.repetitions).toBe(2);

    const runRes = await app.request(
      `http://localhost/api/woodpecker/sets/${set.id}/runs`,
      authed(cookie, { method: 'POST' }),
    );
    const run = await jsonOf<Run>(runRes);
    expect(run.status).toBe('active');

    for (let i = 0; i < 6; i++) {
      const nextRes = await app.request(
        `http://localhost/api/woodpecker/runs/${run.id}/next`,
        authed(cookie),
      );
      const next = await jsonOf<NextPuzzle>(nextRes);
      expect(next.done).toBe(false);
      const puzzle = next.puzzle!;
      const attempt = await app.request(
        `http://localhost/api/woodpecker/runs/${run.id}/attempts`,
        authed(cookie, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            puzzleId: puzzle.id,
            round: puzzle.round,
            durationMs: 1000,
            result: i % 2 ? 'failed' : 'solved',
            movesPlayed: 2,
            moves: i % 2 ? [] : userMoves(puzzle.moves),
          }),
        }),
      );
      expect(attempt.status).toBe(200);
      if (i === 0) {
        const duplicate = await app.request(
          `http://localhost/api/woodpecker/runs/${run.id}/attempts`,
          authed(cookie, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              puzzleId: puzzle.id,
              round: puzzle.round,
              durationMs: 1000,
              result: 'solved',
              movesPlayed: 2,
              moves: userMoves(puzzle.moves),
            }),
          }),
        );
        expect(duplicate.status).toBe(409);
      }
    }

    const done = await jsonOf<NextPuzzle>(
      await app.request(`http://localhost/api/woodpecker/runs/${run.id}/next`, authed(cookie)),
    );
    expect(done.done).toBe(true);
    expect(done.run.status).toBe('finished');

    const report = await jsonOf<Report>(
      await app.request(`http://localhost/api/woodpecker/runs/${run.id}/report`, authed(cookie)),
    );
    expect(report.attempts).toBe(6);
    expect(report.solved).toBe(3);
    expect(report.rounds).toHaveLength(2);
    expect(report.themes[0].theme).toBe('fork');
    expect(report.weaknesses[0].theme).toBe('fork');
    const ratings = await db.execute({
      sql: `SELECT module, skill_type, COUNT(*) AS games FROM app_rating_events
            WHERE user_id = 'alice' GROUP BY module, skill_type`,
    });
    expect(ratings.rows.map(row => [String(row.module), String(row.skill_type), Number(row.games)])).toEqual([
      ['woodpecker', 'normalTactics', 3],
    ]);

    const details = await jsonOf<{ set: WoodpeckerSet; runs: Run[] }>(
      await app.request(`http://localhost/api/woodpecker/sets/${set.id}`, authed(cookie)),
    );
    const [finished] = details.runs;
    expect(finished.status).toBe('finished');
    expect(finished.roundStats.map(r => r.round)).toEqual([1, 2]);
    expect(finished.roundStats[0]).toMatchObject({
      attempts: 3,
      solved: 2,
      failed: 1,
      avgMs: 1000,
      totalMs: 3000,
    });
    expect(finished.roundStats[0].accuracy).toBeCloseTo(2 / 3);
    expect(finished.roundStats[1]).toMatchObject({
      attempts: 3,
      solved: 1,
      failed: 2,
      avgMs: 1000,
      totalMs: 3000,
    });

    const sets = await jsonOf<WoodpeckerSetListItem[]>(
      await app.request('http://localhost/api/woodpecker/sets', authed(cookie)),
    );
    expect(sets[0].progress).toMatchObject({
      puzzlesCompleted: 6,
      totalPuzzles: 6,
      performance: 0.5,
      cyclesCompleted: 2,
      totalCycles: 2,
    });
    expect(sets[0].progress.lastPlayedAt).toBeTypeOf('number');
  });

  it('aggregates cycle, speed, first-try and retention stats', async () => {
    const { app } = await setup();
    const cookie = await login(app);

    const created = await app.request(
      'http://localhost/api/woodpecker/sets',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Forks',
          themes: ['fork'],
          ratingMin: 0,
          ratingMax: 4000,
          puzzleCount: 3,
          repetitions: 2,
        }),
      }),
    );
    expect(created.status).toBe(201);
    const set = await jsonOf<WoodpeckerSet>(created);
    expect(set.puzzleCount).toBe(3);

    const run = await jsonOf<Run>(
      await app.request(
        `http://localhost/api/woodpecker/sets/${set.id}/runs`,
        authed(cookie, { method: 'POST' }),
      ),
    );

    // Fail p1 in both cycles and solve the rest; the second cycle is twice as fast.
    for (let i = 0; i < 6; i++) {
      const next = await jsonOf<NextPuzzle>(
        await app.request(`http://localhost/api/woodpecker/runs/${run.id}/next`, authed(cookie)),
      );
      expect(next.done).toBe(false);
      const puzzle = next.puzzle!;
      const solved = puzzle.id !== 'p1';
      const attempt = await app.request(
        `http://localhost/api/woodpecker/runs/${run.id}/attempts`,
        authed(cookie, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            puzzleId: puzzle.id,
            round: puzzle.round,
            durationMs: puzzle.round === 1 ? 10000 : 5000,
            result: solved ? 'solved' : 'failed',
            movesPlayed: 2,
            moves: solved ? userMoves(puzzle.moves) : [],
          }),
        }),
      );
      expect(attempt.status).toBe(200);
    }

    const stats = await jsonOf<WoodpeckerSetStats>(
      await app.request(`http://localhost/api/woodpecker/sets/${set.id}/stats`, authed(cookie)),
    );
    expect(stats.cycles).toHaveLength(2);
    expect(stats.cycles[0]).toMatchObject({
      round: 1,
      attempts: 3,
      solved: 2,
      failed: 1,
      secPerPuzzle: 10,
    });
    expect(stats.cycles[0].accuracy).toBeCloseTo(2 / 3);
    expect(stats.cycles[1]).toMatchObject({
      round: 2,
      attempts: 3,
      solved: 2,
      failed: 1,
      secPerPuzzle: 5,
      speedup: 2,
    });
    expect(stats.cycles[1].accuracyDelta).toBeCloseTo(0);
    expect(stats.firstTryRate).toBeCloseTo(2 / 3);
    expect(stats.speedup).toBe(2);
    expect(stats.cyclesCompleted).toBe(2);
    expect(stats.activeCycle).toBe(2);
    expect(stats.activeCycleAttempts).toBe(3);
    expect(stats.leeches.map(leech => leech.puzzleId)).toEqual(['p1']);
    expect(stats.leeches[0].failedCycles).toBe(2);
    expect(stats.overdueReviews).toBeGreaterThanOrEqual(1);
    expect(stats.baselineAccuracy).toBeCloseTo(2 / 3);
    expect(stats.themes.find(theme => theme.theme === 'fork')?.attempts).toBe(6);
    expect(stats.activity.days14).toBe(1);
    expect(stats.activity.streak).toBe(1);

    const sets = await jsonOf<WoodpeckerSetListItem[]>(
      await app.request('http://localhost/api/woodpecker/sets', authed(cookie)),
    );
    const listed = sets.find(item => item.id === set.id)!;
    expect(listed.progress).toMatchObject({
      activeCycle: 2,
      activeCycleCompleted: 3,
      cyclesCompleted: 2,
      totalCycles: 2,
    });
    expect(listed.progress.activeCycleAccuracy).toBeCloseTo(2 / 3);
    expect(listed.progress.activeCycleAvgMs).toBe(5000);
    expect(listed.progress.lastCycleAccuracy).toBeCloseTo(2 / 3);
  });

  it('only shows the current user data', async () => {
    const { app, db } = await setup();
    const aliceCookie = await login(app);
    const created = await app.request(
      'http://localhost/api/woodpecker/sets',
      authed(aliceCookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Alice set',
          themes: [],
          ratingMin: 1000,
          ratingMax: 2000,
          puzzleCount: 2,
          repetitions: 1,
        }),
      }),
    );
    const set = await jsonOf<WoodpeckerSet>(created);

    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', Date.now(), Date.now()],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;

    const bobList = await jsonOf<WoodpeckerSet[]>(
      await app.request('http://localhost/api/woodpecker/sets', authed(bobCookie)),
    );
    expect(bobList).toEqual([]);
    const bobSet = await app.request(`http://localhost/api/woodpecker/sets/${set.id}`, authed(bobCookie));
    expect(bobSet.status).toBe(404);
    const bobStats = await app.request(
      `http://localhost/api/woodpecker/sets/${set.id}/stats`,
      authed(bobCookie),
    );
    expect(bobStats.status).toBe(404);
  });

  it('persists the set mode and defaults to normal', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    const createSet = (body: Record<string, unknown>) =>
      app.request(
        'http://localhost/api/woodpecker/sets',
        authed(cookie, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );

    const normalRes = await createSet({
      name: 'Normal set',
      themes: [],
      ratingMin: 1000,
      ratingMax: 2000,
      puzzleCount: 1,
      repetitions: 1,
    });
    expect(normalRes.status).toBe(201);
    const normalSet = await jsonOf<WoodpeckerSet>(normalRes);
    expect(normalSet.mode).toBe('normal');
    const normalRun = await jsonOf<Run>(
      await app.request(
        `http://localhost/api/woodpecker/sets/${normalSet.id}/runs`,
        authed(cookie, { method: 'POST' }),
      ),
    );
    expect(normalRun.mode).toBe('normal');
    const normalNext = await jsonOf<NextPuzzle>(
      await app.request(`http://localhost/api/woodpecker/runs/${normalRun.id}/next`, authed(cookie)),
    );
    expect(normalNext.run.mode).toBe('normal');

    const completeRes = await createSet({
      name: 'Complete calculation set',
      themes: [],
      ratingMin: 1000,
      ratingMax: 2000,
      puzzleCount: 1,
      repetitions: 1,
      mode: 'completeCalculation',
    });
    expect(completeRes.status).toBe(201);
    const completeSet = await jsonOf<WoodpeckerSet>(completeRes);
    expect(completeSet.mode).toBe('completeCalculation');
    const completeDetail = await jsonOf<{ set: WoodpeckerSet }>(
      await app.request(`http://localhost/api/woodpecker/sets/${completeSet.id}`, authed(cookie)),
    );
    expect(completeDetail.set.mode).toBe('completeCalculation');
    const completeRun = await jsonOf<Run>(
      await app.request(
        `http://localhost/api/woodpecker/sets/${completeSet.id}/runs`,
        authed(cookie, { method: 'POST' }),
      ),
    );
    expect(completeRun.mode).toBe('completeCalculation');
    const completeNext = await jsonOf<NextPuzzle>(
      await app.request(`http://localhost/api/woodpecker/runs/${completeRun.id}/next`, authed(cookie)),
    );
    expect(completeNext.run.mode).toBe('completeCalculation');

    const invalid = await createSet({
      name: 'Invalid mode',
      themes: [],
      ratingMin: 1000,
      ratingMax: 2000,
      puzzleCount: 1,
      repetitions: 1,
      mode: 'blitz',
    });
    expect(invalid.status).toBe(422);
  });

  it('accepts the Lichess swallowstailMate theme key', async () => {
    const { app, db } = await setup();
    const cookie = await login(app);
    await db.execute({
      sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?) ON CONFLICT (puzzle_id, theme) DO NOTHING',
      args: ['p1', 'swallowstailMate'],
    });

    const res = await app.request(
      'http://localhost/api/woodpecker/sets',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Swallowtail mate set',
          themes: ['swallowstailMate'],
          ratingMin: 0,
          ratingMax: 4000,
          puzzleCount: 1,
          repetitions: 1,
        }),
      }),
    );
    expect(res.status).toBe(201);
    const set = await jsonOf<WoodpeckerSet>(res);
    expect(set.themes).toEqual(['swallowstailMate']);
  });

  it('ranks weaknesses across solving surfaces and returns the Lichess rating band', async () => {
    const { app, db, fetchMock } = await setup({
      id: 'alice',
      username: 'Alice',
      perfs: { puzzle: { rating: 1500 } },
    });
    const cookie = await login(app);

    // p1 is a fork puzzle, p2 is a pin puzzle. Fail the forks in review,
    // solve the pins in a solving session: both surfaces feed the ranking.
    for (let i = 0; i < 3; i++) {
      await db.execute({
        sql: `INSERT INTO review_attempts (id, user_id, puzzle_id, started_at, duration_ms, result)
              VALUES (?, 'alice', 'p1', ?, 8000, 'failed')`,
        args: [`ra${i}`, Date.now()],
      });
      await db.execute({
        sql: `INSERT INTO solve_attempts (id, session_id, user_id, puzzle_id, started_at, duration_ms, result)
              VALUES (?, 's1', 'alice', 'p2', ?, 1000, 'solved')`,
        args: [`sa${i}`, Date.now()],
      });
    }

    const res = await app.request('http://localhost/api/woodpecker/weaknesses', authed(cookie));
    expect(res.status).toBe(200);
    const data = await jsonOf<WeaknessList>(res);
    expect(data.weaknesses.map(w => w.theme)).toEqual(['fork', 'pin']);
    expect(data.weaknesses[0].score).toBeGreaterThan(data.weaknesses[1].score);
    expect(data.rating).toBe(1500);
    expect(data.ratingMin).toBe(1450);
    expect(data.ratingMax).toBe(1650);

    // Without a Lichess puzzle rating the list still loads and the band is omitted.
    // Drop the cached rating first so this simulates an expired cache entry and
    // the next request asks Lichess again.
    await db.execute('DELETE FROM lichess_puzzle_rating');
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'alice', username: 'Alice' }));
    const noRating = await jsonOf<WeaknessList>(
      await app.request('http://localhost/api/woodpecker/weaknesses', authed(cookie)),
    );
    expect(noRating.weaknesses).toHaveLength(2);
    expect(noRating.rating).toBeUndefined();
    expect(noRating.ratingMin).toBeUndefined();
    expect(noRating.ratingError).toBeTruthy();
  });

  it('validates set input', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    const res = await app.request(
      'http://localhost/api/woodpecker/sets',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '', repetitions: 999 }),
      }),
    );
    expect(res.status).toBe(422);
  });
});
