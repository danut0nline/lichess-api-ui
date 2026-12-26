// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import type { Db } from '../db.ts';
import { createSession } from '../sessions.ts';
import type { SolveNext, SolveOverview, SolveSession, SolveSessionSummary } from '../../shared/solve.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
// Puzzle solution used across this file; the user's moves are the odd-indexed
// entries because the list starts with the opponent's setup move.
const PUZZLE_MOVES = 'a1a2 a8a7';
const USER_MOVES = ['a8a7'];

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

const addPuzzle = async (db: Db, id: string, rating: number, theme: string) => {
  await db.execute({
    sql: 'INSERT INTO puzzles (id, fen, moves, rating) VALUES (?, ?, ?, ?)',
    args: [id, 'rk6/8/8/8/8/8/8/6K1 w - - 0 1', PUZZLE_MOVES, rating],
  });
  await db.execute({
    sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?)',
    args: [id, theme],
  });
};

const setup = async (opts: { puzzles?: number } = {}) => {
  const db = await createTestDb();
  const puzzleCount = opts.puzzles ?? 24;
  for (let i = 1; i <= puzzleCount; i++)
    await addPuzzle(db, `p${i}`, 1450 + (i - 1) * 5, i % 2 ? 'fork' : 'pin');

  const state = {
    puzzleRating: 1500 as number | undefined | null,
    accountStatus: 200,
    submissions: 0,
  };
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/token')) {
      if (init?.method === 'DELETE') return Response.json({ ok: true });
      return Response.json({ access_token: 'token-abc', refresh_token: 'refresh-abc', expires_in: 3600 });
    }
    if (url.endsWith('/api/account')) {
      if (state.accountStatus >= 400)
        return Response.json({ error: 'account failed' }, { status: state.accountStatus });
      return Response.json({
        id: 'alice',
        username: 'Alice',
        ...(state.puzzleRating == null ? {} : { perfs: { puzzle: { rating: state.puzzleRating } } }),
      });
    }
    if (url.includes('/game/export/'))
      return new Response('1. e4 e5 *', { headers: { 'Content-Type': 'application/x-chess-pgn' } });
    if (url.includes('/api/puzzle/batch/mix')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { solutions?: { id: string }[] };
      state.submissions++;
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
  const cookieOf = (res: Response): string => (res.headers.get('set-cookie') ?? '').split(';')[0];
  const start = await app.request('http://localhost/api/auth/login');
  const oauthState = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const stateCookie = (start.headers.get('set-cookie') ?? '').split(';')[0];
  const callback = await app.request(`http://localhost/api/auth/callback?code=abc&state=${oauthState}`, {
    headers: { Cookie: stateCookie },
  });
  const cookie = cookieOf(callback);
  return { app, db, state, cookie, fetchMock };
};

const authed = (cookie: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set('Cookie', cookie);
  headers.set('X-Requested-With', 'fetch');
  return { ...init, headers };
};

const getJson = async <T>(app: ReturnType<typeof createApp>, cookie: string, path: string): Promise<T> =>
  jsonOf<T>(await app.request(`http://localhost${path}`, authed(cookie)));

const postJson = async (
  app: ReturnType<typeof createApp>,
  cookie: string,
  path: string,
  body: unknown,
): Promise<Response> =>
  app.request(
    `http://localhost${path}`,
    authed(cookie, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

let attemptSeq = 0;
const addAttempt = async (db: Db, userId: string, puzzleId: string, result: 'solved' | 'failed') => {
  attemptSeq++;
  await db.execute({
    sql: `INSERT INTO review_attempts (id, user_id, puzzle_id, started_at, duration_ms, result, moves_played)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [`ra${attemptSeq}`, userId, puzzleId, Date.now(), 1000, result, 1],
  });
};

const startSolveSession = (app: ReturnType<typeof createApp>, cookie: string, body: unknown) =>
  postJson(app, cookie, '/api/solve/sessions', body);

describe('puzzle solving api', () => {
  it('requires a session', async () => {
    const { app } = await setup();
    const res = await app.request('http://localhost/api/solve/overview');
    expect(res.status).toBe(401);
  });

  it('reports the Lichess rating and the +/-100 band', async () => {
    const { app, cookie } = await setup();
    const overview = await getJson<SolveOverview>(app, cookie, '/api/solve/overview');
    expect(overview).toEqual({
      puzzleRating: 1500,
      ratingMin: 1400,
      ratingMax: 1600,
      needsReconnect: false,
    });
  });

  it('reports a reconnect when the Lichess account cannot be loaded', async () => {
    const { app, state, cookie } = await setup();
    state.accountStatus = 401;
    const overview = await getJson<SolveOverview>(app, cookie, '/api/solve/overview');
    expect(overview.needsReconnect).toBe(true);
    expect(overview.error).toBeTruthy();
    expect(overview.puzzleRating).toBeUndefined();
  });

  it('creates an infinite mixed session and serves puzzles on demand', async () => {
    const { app, db, cookie } = await setup();
    const res = await startSolveSession(app, cookie, { selection: 'random', mode: 'mixed' });
    expect(res.status).toBe(201);
    const session = await jsonOf<SolveSessionSummary>(res);
    expect(session.selection).toBe('random');
    expect(session.mode).toBe('mixed');
    expect(session.puzzleRating).toBe(1500);
    expect(session.ratingMin).toBe(1400);
    expect(session.ratingMax).toBe(1600);
    expect(session.focusThemes).toBeUndefined();
    expect(session.counts.total).toBe(0);

    const first = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
    expect(first.done).toBe(false);
    expect(first.puzzle?.kind).toBe('normal');
    expect(first.puzzle?.mode).toBe('normal');
    expect(first.puzzle?.index).toBe(1);

    const solved = await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
      puzzleId: first.puzzle!.id,
      durationMs: 1200,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(solved.status).toBe(200);

    const second = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
    expect(second.done).toBe(false);
    expect(second.puzzle?.kind).toBe('calculation');
    expect(second.puzzle?.mode).toBe('completeCalculation');
    expect(second.puzzle?.index).toBe(2);
    const calculation = await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
      puzzleId: second.puzzle!.id,
      durationMs: 1200,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(calculation.status).toBe(200);
    const ratings = await db.execute({
      sql: `SELECT module, skill_type FROM app_rating_events
            WHERE user_id = 'alice' ORDER BY played_at, id`,
    });
    expect(ratings.rows.map(row => [String(row.module), String(row.skill_type)])).toEqual([
      ['solve', 'normalTactics'],
      ['solve', 'fullCalculation'],
    ]);
  });

  it('retrieves the original Lichess game from a game URL only for a puzzle in the user session', async () => {
    const { app, db, cookie, fetchMock } = await setup({ puzzles: 1 });
    await db.execute({
      sql: 'UPDATE puzzles SET game_url = ? WHERE id = ?',
      args: ['https://lichess.org/game/787zsVup/black#48', 'p1'],
    });
    const created = await startSolveSession(app, cookie, { selection: 'random', mode: 'normal' });
    const session = await jsonOf<SolveSessionSummary>(created);
    await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);

    const response = await getJson<{ pgn: string }>(
      app,
      cookie,
      `/api/solve/sessions/${session.id}/puzzles/p1/game`,
    );
    expect(response.pgn).toBe('1. e4 e5 *');
    const gameRequest = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/game/export/787zsVup'),
    );
    expect(gameRequest).toBeTruthy();
    expect(String(gameRequest?.[0])).toBe(
      'https://lichess.org/game/export/787zsVup?clocks=false&evals=false&opening=false',
    );
    expect(gameRequest?.[1]?.headers).toEqual({ Accept: 'application/x-chess-pgn' });

    const unrelated = await app.request(
      'http://localhost/api/solve/sessions/not-owned/puzzles/p1/game',
      authed(cookie),
    );
    expect(unrelated.status).toBe(404);
  });

  it('creates single-mode infinite sessions', async () => {
    const { app, cookie } = await setup();
    const normalRes = await startSolveSession(app, cookie, { selection: 'random', mode: 'normal' });
    const normal = await jsonOf<SolveSessionSummary>(normalRes);
    expect(normal.counts.total).toBe(0);
    const normalNext = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${normal.id}/next`);
    expect(normalNext.puzzle?.mode).toBe('normal');
    await postJson(app, cookie, `/api/solve/sessions/${normal.id}/attempts`, {
      puzzleId: normalNext.puzzle!.id,
      durationMs: 1000,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    const normalNext2 = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${normal.id}/next`);
    expect(normalNext2.puzzle?.mode).toBe('normal');

    const calcRes = await startSolveSession(app, cookie, {
      selection: 'random',
      mode: 'completeCalculation',
    });
    const calc = await jsonOf<SolveSessionSummary>(calcRes);
    expect(calc.counts.total).toBe(0);
    const calcNext = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${calc.id}/next`);
    expect(calcNext.puzzle?.kind).toBe('calculation');
    expect(calcNext.puzzle?.mode).toBe('completeCalculation');
  });

  it('focuses weakness training on the themes you miss most', async () => {
    const { app, db, cookie } = await setup();
    for (let i = 0; i < 3; i++) await addAttempt(db, 'alice', 'p1', 'failed');
    const res = await startSolveSession(app, cookie, { selection: 'weakness', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);
    expect(session.selection).toBe('weakness');
    expect(session.focusThemes).toEqual(['fork']);

    const next = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
    expect(next.puzzle?.themes).toContain('fork');
  });

  it('fills a weakness session from the band when weak themes are scarce', async () => {
    const { app, db, cookie } = await setup({ puzzles: 12 });
    for (let i = 0; i < 3; i++) await addAttempt(db, 'alice', 'p1', 'failed');
    const res = await startSolveSession(app, cookie, { selection: 'weakness', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);
    expect(session.focusThemes).toEqual(['fork']);

    const seen: string[] = [];
    for (let i = 0; i < 10; i++) {
      const next = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
      expect(next.done).toBe(false);
      seen.push(next.puzzle!.id);
      const recorded = await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
        puzzleId: next.puzzle!.id,
        durationMs: 1000,
        result: 'solved',
        movesPlayed: 1,
        moves: USER_MOVES,
      });
      expect(recorded.status).toBe(200);
    }
    expect(new Set(seen).size).toBe(10);
    const detail = await getJson<SolveSession>(app, cookie, `/api/solve/sessions/${session.id}`);
    expect(detail.items.filter(item => item.themes.includes('fork')).length).toBeGreaterThanOrEqual(1);
  });

  it('falls back to random puzzles when there is no weakness data', async () => {
    const { app, cookie } = await setup();
    const res = await startSolveSession(app, cookie, { selection: 'weakness', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);
    expect(session.selection).toBe('weakness');
    expect(session.focusThemes).toBeUndefined();
    const next = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
    expect(next.done).toBe(false);
    expect(next.puzzle?.id).toBeTruthy();
  });

  it('records one attempt per puzzle, queues failures and finishes when requested', async () => {
    const { app, db, state, cookie } = await setup();
    const res = await startSolveSession(app, cookie, { selection: 'random', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);

    const next = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
    const failedId = next.puzzle!.id;
    const failed = await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
      puzzleId: failedId,
      durationMs: 1500,
      result: 'failed',
      movesPlayed: 0,
      failedAtMove: 1,
      moves: [],
    });
    expect(failed.status).toBe(200);
    const failedSummary = await jsonOf<SolveSessionSummary>(failed);
    expect(failedSummary.counts.completed).toBe(1);
    expect(failedSummary.counts.failed).toBe(1);

    const queued = await db.execute({
      sql: 'SELECT * FROM review_cards WHERE user_id = ? AND puzzle_id = ?',
      args: ['alice', failedId],
    });
    expect(queued.rows).toHaveLength(1);

    const duplicate = await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
      puzzleId: failedId,
      durationMs: 1000,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(duplicate.status).toBe(409);

    for (let i = 0; i < 9; i++) {
      const current = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
      expect(current.done).toBe(false);
      const recorded = await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
        puzzleId: current.puzzle!.id,
        durationMs: 1200,
        result: 'solved',
        movesPlayed: 1,
        moves: USER_MOVES,
      });
      expect(recorded.status).toBe(200);
    }

    const finishRes = await postJson(app, cookie, `/api/solve/sessions/${session.id}/finish`, {});
    expect(finishRes.status).toBe(200);
    const finished = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
    expect(finished.done).toBe(true);
    expect(finished.session.counts).toMatchObject({
      total: 10,
      completed: 10,
      solved: 9,
      failed: 1,
    });
    expect(finished.session.finishedAt).toBeDefined();

    const submissions = await db.execute('SELECT status FROM lichess_submissions WHERE user_id = ?', [
      'alice',
    ]);
    expect(submissions.rows).toHaveLength(10);
    expect(submissions.rows.every(row => String(row.status) === 'sent')).toBe(true);
    expect(state.submissions).toBeGreaterThan(0);
  });

  it('returns 404 instead of crashing when the session disappears while finishing', async () => {
    const { app, db, cookie } = await setup();
    const res = await startSolveSession(app, cookie, { selection: 'random', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);

    // Simulate a concurrent delete slipping in between the finish write and the re-read.
    await db.execute(`
      CREATE OR REPLACE FUNCTION delete_finished_session() RETURNS trigger AS $$
      BEGIN
        DELETE FROM solve_sessions WHERE id = NEW.id;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`);
    await db.execute(`CREATE TRIGGER delete_finished_session AFTER UPDATE OF finished_at ON solve_sessions
      FOR EACH ROW WHEN (NEW.finished_at IS NOT NULL)
      EXECUTE FUNCTION delete_finished_session()`);

    const finishRes = await postJson(app, cookie, `/api/solve/sessions/${session.id}/finish`, {});
    expect(finishRes.status).toBe(404);
    expect(await jsonOf<{ error: string }>(finishRes)).toEqual({ error: 'Not found' });
  });

  it('materializes the session items once per /next request', async () => {
    const { app, db, cookie } = await setup();
    const res = await startSolveSession(app, cookie, { selection: 'random', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);
    for (let i = 0; i < 3; i++) {
      const next = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
      await postJson(app, cookie, `/api/solve/sessions/${session.id}/attempts`, {
        puzzleId: next.puzzle!.id,
        durationMs: 1000,
        result: 'solved',
        movesPlayed: 1,
        moves: USER_MOVES,
      });
    }

    const execute = vi.spyOn(db, 'execute');
    try {
      const next = await getJson<SolveNext>(app, cookie, `/api/solve/sessions/${session.id}/next`);
      const itemQueries = execute.mock.calls.filter(call => {
        const stmt = call[0] as string | { sql: string };
        const sql = typeof stmt === 'string' ? stmt : stmt.sql;
        return sql.includes('FROM solve_session_items i');
      });
      expect(itemQueries).toHaveLength(1);
      expect(next.done).toBe(false);
      expect(next.session.counts).toMatchObject({ total: 4, completed: 3, solved: 3, failed: 0 });
      expect(next.puzzle?.index).toBe(4);
    } finally {
      execute.mockRestore();
    }
  });

  it('does not let another user see or attempt the session', async () => {
    const { app, db, cookie } = await setup();
    const res = await startSolveSession(app, cookie, { selection: 'random', mode: 'mixed' });
    const session = await jsonOf<SolveSessionSummary>(res);

    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', Date.now(), Date.now()],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;

    const seen = await app.request(`http://localhost/api/solve/sessions/${session.id}`, authed(bobCookie));
    expect(seen.status).toBe(404);
    const attempted = await postJson(app, bobCookie, `/api/solve/sessions/${session.id}/attempts`, {
      puzzleId: 'p1',
      durationMs: 1000,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(attempted.status).toBe(404);
  });
});
