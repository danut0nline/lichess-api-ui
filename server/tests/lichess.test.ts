// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import type { LichessSubmissionSummary, PuzzleDashboard, StatsDashboard } from '../../shared/lichess.ts';
import type { NextPuzzle, Run, WoodpeckerSet } from '../../shared/woodpecker.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

// The user's moves in a Lichess puzzle solution are the odd-indexed entries
// (the list starts with the opponent's setup move).
const userMoves = (solution: string): string[] =>
  solution
    .split(' ')
    .filter(Boolean)
    .filter((_, index) => index % 2 === 1);

const sampleDashboard = (days: number): PuzzleDashboard => ({
  days,
  global: { nb: 20, firstWins: 15, replayWins: 2, puzzleRatingAvg: 1500, performance: 1750 },
  themes: {
    fork: {
      theme: 'Fork',
      results: { nb: 10, firstWins: 8, replayWins: 1, puzzleRatingAvg: 1400, performance: 1800 },
    },
    pin: {
      theme: 'Pin',
      results: { nb: 10, firstWins: 7, replayWins: 1, puzzleRatingAvg: 1600, performance: 1700 },
    },
  },
});

interface Call {
  url: string;
  method: string;
  authorization?: string;
  body?: string;
}

const setup = async () => {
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

  const state = {
    batchStatus: 200,
    dashboardStatus: 200,
    batchUnauthorizedOnce: false,
    hangBatch: false,
    rejectPuzzleIds: new Set<string>(),
    accountRating: undefined as number | undefined,
    accountStatus: 200,
    batchCalls: [] as Call[],
    dashboardCalls: [] as Call[],
    accountCalls: [] as Call[],
    tokenCalls: [] as Call[],
  };

  const record = (url: string, init?: RequestInit): Call => {
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : undefined;
    return {
      url,
      method: init?.method ?? 'GET',
      authorization: headers.get('Authorization') ?? undefined,
      body,
    };
  };

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/token')) {
      state.tokenCalls.push(record(url, init));
      return Response.json({
        access_token: 'token-abc',
        refresh_token: 'refresh-abc',
        expires_in: 3600,
      });
    }
    if (url.endsWith('/api/account')) {
      state.accountCalls.push(record(url, init));
      if (state.accountStatus >= 400)
        return Response.json({ error: 'account failed' }, { status: state.accountStatus });
      return Response.json({
        id: 'alice',
        username: 'Alice',
        ...(state.accountRating === undefined ? {} : { perfs: { puzzle: { rating: state.accountRating } } }),
      });
    }
    if (url.includes('/api/puzzle/batch/')) {
      const call = record(url, init);
      state.batchCalls.push(call);
      if (state.hangBatch) {
        // Never resolves on its own; only the abort signal ends the request.
        const signal = init?.signal;
        return await new Promise<Response>((_, reject) => {
          const abort = () => reject(signal?.reason);
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      }
      if (state.batchUnauthorizedOnce) {
        state.batchUnauthorizedOnce = false;
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      if (state.batchStatus >= 400)
        return Response.json({ error: 'batch failed' }, { status: state.batchStatus });
      const payload = JSON.parse(call.body ?? '{}') as {
        solutions?: { id: string; win: boolean }[];
      };
      const rounds = (payload.solutions ?? [])
        .filter(solution => !state.rejectPuzzleIds.has(solution.id))
        .map(solution => ({ id: solution.id, win: solution.win, ratingDiff: 0 }));
      return Response.json({ puzzles: [], rounds });
    }
    if (url.includes('/api/puzzle/dashboard/')) {
      state.dashboardCalls.push(record(url, init));
      if (state.dashboardStatus >= 400)
        return Response.json({ error: 'dashboard failed' }, { status: state.dashboardStatus });
      const days = Number(url.split('/').pop());
      return Response.json(sampleDashboard(days));
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });

  const config = loadConfig({
    APP_URL: 'http://localhost:8080',
    TOKEN_ENCRYPTION_KEY: KEY,
    COOKIE_SECURE: 'false',
  });
  const app = createApp({ db, config, fetch: fetchMock as unknown as typeof fetch });
  return { app, db, state };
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

const createRun = async (
  app: ReturnType<typeof createApp>,
  cookie: string,
  puzzleCount = 1,
  repetitions = 1,
): Promise<{ set: WoodpeckerSet; run: Run }> => {
  const created = await app.request(
    'http://localhost/api/woodpecker/sets',
    authed(cookie, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Sync set',
        themes: [],
        ratingMin: 1000,
        ratingMax: 3000,
        puzzleCount,
        repetitions,
      }),
    }),
  );
  expect(created.status).toBe(201);
  const set = await jsonOf<WoodpeckerSet>(created);
  const runRes = await app.request(
    `http://localhost/api/woodpecker/sets/${set.id}/runs`,
    authed(cookie, { method: 'POST' }),
  );
  expect(runRes.status).toBe(201);
  const run = await jsonOf<Run>(runRes);
  return { set, run };
};

const nextPuzzle = async (
  app: ReturnType<typeof createApp>,
  cookie: string,
  runId: string,
): Promise<NextPuzzle> =>
  jsonOf<NextPuzzle>(await app.request(`http://localhost/api/woodpecker/runs/${runId}/next`, authed(cookie)));

const postAttempt = async (
  app: ReturnType<typeof createApp>,
  cookie: string,
  runId: string,
  puzzle: NonNullable<NextPuzzle['puzzle']>,
  result: 'solved' | 'failed',
): Promise<Response> =>
  app.request(
    `http://localhost/api/woodpecker/runs/${runId}/attempts`,
    authed(cookie, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        puzzleId: puzzle.id,
        round: puzzle.round,
        durationMs: 1000,
        result,
        movesPlayed: 2,
        moves: result === 'solved' ? userMoves(puzzle.moves) : [],
      }),
    }),
  );

const getSubmissions = async (
  app: ReturnType<typeof createApp>,
  cookie: string,
  runId: string,
): Promise<LichessSubmissionSummary> =>
  jsonOf<LichessSubmissionSummary>(
    await app.request(`http://localhost/api/woodpecker/runs/${runId}/submissions`, authed(cookie)),
  );

describe('Lichess result sync', () => {
  it('submits the first attempt of each puzzle in a run as a rated result', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    const { run } = await createRun(app, cookie, 3, 2);

    const submitted: { id: string; win: boolean }[] = [];
    for (let i = 0; i < 6; i++) {
      const next = await nextPuzzle(app, cookie, run.id);
      expect(next.done).toBe(false);
      const puzzle = next.puzzle!;
      const result = i % 2 ? 'failed' : 'solved';
      const res = await postAttempt(app, cookie, run.id, puzzle, result);
      expect(res.status).toBe(200);
      if (i < 3) submitted.push({ id: puzzle.id, win: result === 'solved' });
    }

    expect(state.batchCalls).toHaveLength(3);
    expect(state.batchCalls.every(call => call.url.includes('/api/puzzle/batch/mix?nb=0'))).toBe(true);
    expect(state.batchCalls.every(call => call.authorization === 'Bearer token-abc')).toBe(true);
    const solutions = state.batchCalls.flatMap(
      call =>
        (JSON.parse(call.body ?? '{}') as { solutions: { id: string; win: boolean; rated: boolean }[] })
          .solutions,
    );
    expect(solutions).toHaveLength(3);
    expect(solutions.every(s => s.rated === true)).toBe(true);
    expect(solutions.map(s => ({ id: s.id, win: s.win })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [...submitted].sort((a, b) => a.id.localeCompare(b.id)),
    );

    const summary = await getSubmissions(app, cookie, run.id);
    expect(summary).toEqual({ sent: 3, pending: 0, needsReconnect: false });
  });

  it('keeps failed submissions pending and retries them later', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.batchStatus = 500;
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const puzzle = next.puzzle!;

    const attempt = await postAttempt(app, cookie, run.id, puzzle, 'solved');
    expect(attempt.status).toBe(200);
    expect(state.batchCalls).toHaveLength(1);
    const pending = await getSubmissions(app, cookie, run.id);
    expect(pending).toEqual({
      sent: 0,
      pending: 1,
      lastError: 'Lichess puzzle submission failed (500)',
      needsReconnect: false,
    });

    state.batchStatus = 200;
    const retry = await app.request(
      'http://localhost/api/woodpecker/submissions/retry',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: run.id }),
      }),
    );
    expect(retry.status).toBe(200);
    expect(await jsonOf<LichessSubmissionSummary>(retry)).toEqual({
      sent: 1,
      pending: 0,
      needsReconnect: false,
    });
    expect(state.batchCalls).toHaveLength(2);
    expect(JSON.parse(state.batchCalls[1].body ?? '{}')).toEqual({
      solutions: [{ id: puzzle.id, win: true, rated: true }],
    });
    expect(await getSubmissions(app, cookie, run.id)).toEqual({
      sent: 1,
      pending: 0,
      needsReconnect: false,
    });
  });

  it('bounds the Lichess submission call and leaves the attempt pending on timeout', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);

    // Shorten the production timeout instead of waiting five seconds: the mock
    // fetch below only settles when the signal aborts.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(5));
    state.hangBatch = true;
    try {
      const attempt = await postAttempt(app, cookie, run.id, next.puzzle!, 'solved');
      expect(attempt.status).toBe(200);
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(state.batchCalls).toHaveLength(1);
    const summary = await getSubmissions(app, cookie, run.id);
    expect(summary.sent).toBe(0);
    expect(summary.pending).toBe(1);
    expect(summary.needsReconnect).toBe(false);
    expect(summary.lastError).toBeTruthy();
  });

  it('retries pending results on the next attempt without resubmitting repetitions', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.batchStatus = 500;
    const { run } = await createRun(app, cookie, 1, 2);
    const round1 = await nextPuzzle(app, cookie, run.id);
    expect(round1.puzzle!.round).toBe(1);
    const first = await postAttempt(app, cookie, run.id, round1.puzzle!, 'failed');
    expect(first.status).toBe(200);
    expect(await getSubmissions(app, cookie, run.id)).toMatchObject({ sent: 0, pending: 1 });

    state.batchStatus = 200;
    const round2 = await nextPuzzle(app, cookie, run.id);
    expect(round2.puzzle!.round).toBe(2);
    expect(round2.puzzle!.id).toBe(round1.puzzle!.id);
    const second = await postAttempt(app, cookie, run.id, round2.puzzle!, 'solved');
    expect(second.status).toBe(200);

    expect(state.batchCalls).toHaveLength(2);
    expect(JSON.parse(state.batchCalls[1].body ?? '{}')).toEqual({
      solutions: [{ id: round1.puzzle!.id, win: false, rated: true }],
    });
    expect(await getSubmissions(app, cookie, run.id)).toEqual({
      sent: 1,
      pending: 0,
      needsReconnect: false,
    });
  });

  it('keeps puzzles Lichess does not accept pending with an error', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const puzzle = next.puzzle!;
    state.rejectPuzzleIds.add(puzzle.id);
    const attempt = await postAttempt(app, cookie, run.id, puzzle, 'solved');
    expect(attempt.status).toBe(200);
    const summary = await getSubmissions(app, cookie, run.id);
    expect(summary).toMatchObject({ sent: 0, pending: 1, needsReconnect: false });
    expect(summary.lastError).toContain(`Lichess did not accept puzzle ${puzzle.id}`);
    expect(summary.lastError).toContain('attempt');

    state.rejectPuzzleIds.clear();
    const retry = await app.request(
      'http://localhost/api/woodpecker/submissions/retry',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: run.id }),
      }),
    );
    expect(await jsonOf<LichessSubmissionSummary>(retry)).toEqual({
      sent: 1,
      pending: 0,
      needsReconnect: false,
    });
    expect(state.batchCalls).toHaveLength(2);
  });

  it('submits a puzzle only once when it is pending more than once', async () => {
    const { app, db, state } = await setup();
    const cookie = await login(app);
    state.batchStatus = 500;
    const { run } = await createRun(app, cookie, 1, 2);

    const round1 = await nextPuzzle(app, cookie, run.id);
    const puzzle = round1.puzzle!;
    await postAttempt(app, cookie, run.id, puzzle, 'failed');
    const round2 = await nextPuzzle(app, cookie, run.id);
    expect(round2.puzzle!.id).toBe(puzzle.id);
    await postAttempt(app, cookie, run.id, round2.puzzle!, 'solved');

    // Queue the second attempt of the same puzzle again: the same puzzle is
    // now pending twice, which happens across modules or repeated runs.
    const attempts = await db.execute({
      sql: 'SELECT id FROM attempts WHERE run_id = ? AND puzzle_id = ? ORDER BY round',
      args: [run.id, puzzle.id],
    });
    expect(attempts.rows).toHaveLength(2);
    await db.execute({
      sql: `INSERT INTO lichess_submissions (attempt_id, user_id, run_id, puzzle_id, status, updated_at)
            VALUES (?, ?, ?, ?, 'pending', ?)`,
      args: [String(attempts.rows[1].id), 'alice', run.id, puzzle.id, Date.now()],
    });

    state.batchStatus = 200;
    const retry = await app.request(
      'http://localhost/api/woodpecker/submissions/retry',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: run.id }),
      }),
    );
    expect(await jsonOf<LichessSubmissionSummary>(retry)).toEqual({
      sent: 2,
      pending: 0,
      needsReconnect: false,
    });

    // The duplicate is never sent to Lichess twice: one solution per puzzle.
    // The successful attempt wins when the queued outcomes disagree.
    const lastCall = state.batchCalls[state.batchCalls.length - 1];
    expect(JSON.parse(lastCall.body ?? '{}')).toEqual({
      solutions: [{ id: puzzle.id, win: true, rated: true }],
    });
    const rows = await db.execute({
      sql: 'SELECT status FROM lichess_submissions WHERE run_id = ?',
      args: [run.id],
    });
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.every(row => String(row.status) === 'sent')).toBe(true);
  });

  it('submits failures as win:false and flags reconnects on 403', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.batchStatus = 403;
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const attempt = await postAttempt(app, cookie, run.id, next.puzzle!, 'failed');
    expect(attempt.status).toBe(200);

    const pending = await getSubmissions(app, cookie, run.id);
    expect(pending.sent).toBe(0);
    expect(pending.pending).toBe(1);
    expect(pending.needsReconnect).toBe(true);
    expect(pending.lastError).toContain('Reconnect Lichess');

    state.batchStatus = 200;
    const retry = await app.request(
      'http://localhost/api/woodpecker/submissions/retry',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: run.id }),
      }),
    );
    expect(retry.status).toBe(200);
    expect(await jsonOf<LichessSubmissionSummary>(retry)).toEqual({
      sent: 1,
      pending: 0,
      needsReconnect: false,
    });
    expect(JSON.parse(state.batchCalls[1].body ?? '{}')).toEqual({
      solutions: [{ id: next.puzzle!.id, win: false, rated: true }],
    });
  });

  it('flags results for reconnect when the stored token is expired', async () => {
    const { app, db, state } = await setup();
    const cookie = await login(app);
    await db.execute({
      sql: 'UPDATE users SET token_expires_at = ? WHERE id = ?',
      args: [Date.now() - 1000, 'alice'],
    });
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const attempt = await postAttempt(app, cookie, run.id, next.puzzle!, 'solved');
    expect(attempt.status).toBe(200);
    expect(state.batchCalls).toHaveLength(0);
    expect(state.tokenCalls).toHaveLength(1); // login only; Lichess has no refresh tokens
    expect(await getSubmissions(app, cookie, run.id)).toEqual({
      sent: 0,
      pending: 1,
      lastError:
        'Lichess authorization is missing or expired. Reconnect Lichess to grant puzzle:read and puzzle:write.',
      needsReconnect: true,
    });
  });

  it('flags a reconnect on 401 from Lichess without retrying', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.batchUnauthorizedOnce = true;
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const attempt = await postAttempt(app, cookie, run.id, next.puzzle!, 'solved');
    expect(attempt.status).toBe(200);
    expect(state.batchCalls).toHaveLength(1);
    expect(state.batchCalls[0].authorization).toBe('Bearer token-abc');
    expect(state.tokenCalls).toHaveLength(1);
    const summary = await getSubmissions(app, cookie, run.id);
    expect(summary.pending).toBe(1);
    expect(summary.needsReconnect).toBe(true);
  });

  it('returns a reconnect error from stats when the stored token is expired', async () => {
    const { app, db, state } = await setup();
    const cookie = await login(app);
    await db.execute({
      sql: 'UPDATE users SET token_expires_at = ? WHERE id = ?',
      args: [Date.now() - 1000, 'alice'],
    });
    const res = await app.request('http://localhost/api/stats/dashboard?days=30', authed(cookie));
    expect(res.status).toBe(401);
    const body = await jsonOf<{ error: string; code: string }>(res);
    expect(body.code).toBe('reconnect');
    expect(body.error).toContain('Reconnect Lichess');
    expect(state.dashboardCalls).toHaveLength(0);
  });
});

describe('Lichess puzzle rating cache', () => {
  it('serves the cached rating until a submission invalidates it', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.accountRating = 1512;
    const baseline = state.accountCalls.length; // the OAuth login lookup

    const first = await app.request('http://localhost/api/auth/puzzle-rating', authed(cookie));
    expect(await jsonOf<{ rating?: number }>(first)).toEqual({ rating: 1512 });
    expect(state.accountCalls).toHaveLength(baseline + 1);

    const second = await app.request('http://localhost/api/auth/puzzle-rating', authed(cookie));
    expect(await jsonOf<{ rating?: number }>(second)).toEqual({ rating: 1512 });
    expect(state.accountCalls).toHaveLength(baseline + 1); // cache hit, no second fetch

    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const attempt = await postAttempt(app, cookie, run.id, next.puzzle!, 'solved');
    expect(attempt.status).toBe(200);

    const third = await app.request('http://localhost/api/auth/puzzle-rating', authed(cookie));
    expect(await jsonOf<{ rating?: number }>(third)).toEqual({ rating: 1512 });
    expect(state.accountCalls).toHaveLength(baseline + 2); // invalidated by the submission
  });

  it('does not cache reconnect failures', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.accountStatus = 401;
    const baseline = state.accountCalls.length;

    for (let i = 0; i < 2; i++) {
      const res = await app.request('http://localhost/api/auth/puzzle-rating', authed(cookie));
      expect(await jsonOf<{ rating?: number }>(res)).toEqual({});
    }
    expect(state.accountCalls).toHaveLength(baseline + 2);
  });
});

describe('Lichess stats dashboard', () => {
  it('caches the dashboard per user and period and refreshes on demand', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);

    const firstRes = await app.request('http://localhost/api/stats/dashboard', authed(cookie));
    expect(firstRes.status).toBe(200);
    const first = await jsonOf<StatsDashboard>(firstRes);
    expect(first.cached).toBe(false);
    expect(first.dashboard.days).toBe(30);
    expect(first.dashboard.global).toEqual(sampleDashboard(30).global);
    expect(first.dashboard.themes.fork.theme).toBe('Fork');
    expect(state.dashboardCalls).toHaveLength(1);
    expect(state.dashboardCalls[0].url.endsWith('/api/puzzle/dashboard/30')).toBe(true);
    expect(state.dashboardCalls[0].authorization).toBe('Bearer token-abc');

    const secondRes = await app.request('http://localhost/api/stats/dashboard?days=30', authed(cookie));
    const second = await jsonOf<StatsDashboard>(secondRes);
    expect(second.cached).toBe(true);
    expect(second.fetchedAt).toBe(first.fetchedAt);
    expect(state.dashboardCalls).toHaveLength(1);

    const invalidRes = await app.request('http://localhost/api/stats/dashboard?days=13', authed(cookie));
    expect(invalidRes.status).toBe(422);
    expect(state.dashboardCalls).toHaveLength(1);

    const sevenRes = await app.request('http://localhost/api/stats/dashboard?days=7', authed(cookie));
    const seven = await jsonOf<StatsDashboard>(sevenRes);
    expect(seven.cached).toBe(false);
    expect(seven.dashboard.days).toBe(7);
    expect(state.dashboardCalls).toHaveLength(2);
    expect(state.dashboardCalls[1].url.endsWith('/api/puzzle/dashboard/7')).toBe(true);

    const refreshRes = await app.request(
      'http://localhost/api/stats/dashboard?days=30&refresh=1',
      authed(cookie),
    );
    const refreshed = await jsonOf<StatsDashboard>(refreshRes);
    expect(refreshed.cached).toBe(false);
    expect(state.dashboardCalls).toHaveLength(3);
    expect(state.dashboardCalls[2].url.endsWith('/api/puzzle/dashboard/30')).toBe(true);

    // A successful result submission invalidates the cached dashboard.
    const { run } = await createRun(app, cookie, 1, 1);
    const next = await nextPuzzle(app, cookie, run.id);
    const attempt = await postAttempt(app, cookie, run.id, next.puzzle!, 'solved');
    expect(attempt.status).toBe(200);
    const afterSubmit = await jsonOf<StatsDashboard>(
      await app.request('http://localhost/api/stats/dashboard?days=30', authed(cookie)),
    );
    expect(afterSubmit.cached).toBe(false);
    expect(state.dashboardCalls).toHaveLength(4);
  });

  it('treats a Lichess 404 as an empty dashboard for periods without activity', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.dashboardStatus = 404;
    const res = await app.request('http://localhost/api/stats/dashboard?days=30', authed(cookie));
    expect(res.status).toBe(200);
    const body = await jsonOf<StatsDashboard>(res);
    expect(body.cached).toBe(false);
    expect(body.dashboard).toEqual({
      days: 30,
      global: { nb: 0, firstWins: 0, replayWins: 0, puzzleRatingAvg: 0, performance: 0 },
      themes: {},
    });
    const cached = await app.request('http://localhost/api/stats/dashboard?days=30', authed(cookie));
    expect((await jsonOf<StatsDashboard>(cached)).cached).toBe(true);
    expect(state.dashboardCalls).toHaveLength(1);
  });

  it('returns a reconnect error when Lichess rejects dashboard access', async () => {
    const { app, state } = await setup();
    const cookie = await login(app);
    state.dashboardStatus = 403;
    const res = await app.request('http://localhost/api/stats/dashboard?days=30', authed(cookie));
    expect(res.status).toBe(401);
    expect(await jsonOf<{ code: string }>(res)).toMatchObject({ code: 'reconnect' });
    expect(state.dashboardCalls).toHaveLength(1);
  });

  it('scopes cached dashboards and submissions to the session user', async () => {
    const { app, db, state } = await setup();
    const aliceCookie = await login(app);
    await app.request('http://localhost/api/stats/dashboard?days=30', authed(aliceCookie));
    const { run } = await createRun(app, aliceCookie, 1, 1);
    const next = await nextPuzzle(app, aliceCookie, run.id);
    await postAttempt(app, aliceCookie, run.id, next.puzzle!, 'solved');

    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', Date.now(), Date.now()],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;

    const bobDashboard = await app.request('http://localhost/api/stats/dashboard?days=30', authed(bobCookie));
    expect(bobDashboard.status).toBe(401);
    expect(state.dashboardCalls).toHaveLength(1);

    const bobSubmissions = await app.request(
      `http://localhost/api/woodpecker/runs/${run.id}/submissions`,
      authed(bobCookie),
    );
    expect(bobSubmissions.status).toBe(404);
  });
});
