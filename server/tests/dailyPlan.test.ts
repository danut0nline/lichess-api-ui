// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import type { Db } from '../db.ts';
import { createSession } from '../sessions.ts';
import type { DailyPlan, DailyPlanNext, DailyPlanSummary } from '../../shared/dailyPlan.ts';
import type { HangingAnswer, HangingExerciseType } from '../../shared/hanging.ts';
import { rankUserWeaknesses } from '../weaknesses.ts';
import { completeWeeklyEndgame } from '../dailyPlan/endgame.ts';
import { validateSettingsUpdate } from '../dailyPlan/validation.ts';

vi.mock('../hangingExercises.ts', () => {
  let generated = 0;
  return {
    generateExercise: vi.fn(async (_db: unknown, type: HangingExerciseType) => ({
      type,
      fen: `8/8/8/8/8/8/8/K6k w - - 0 ${++generated}`,
      payload:
        type === 'oneMoveBlunder'
          ? { kind: 'oneMoveBlunder', san: 'Kb2' }
          : type === 'variationBlunder'
            ? { kind: 'variationBlunder', lineSan: ['1. Kb2'], winningColor: 'white' }
            : { kind: 'loosePieces', color: 'white' },
      answer: (type === 'oneMoveBlunder'
        ? { kind: 'moves', moves: ['a1b2', 'h1g1'] }
        : {
            kind: 'squares',
            squares: type === 'variationBlunder' ? ['a1', 'a2'] : ['a1'],
          }) satisfies HangingAnswer,
      puzzleRating: 1500,
      puzzleDeviation: 0,
    })),
  };
});

vi.mock('../weaknesses.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../weaknesses.ts')>();
  return { ...actual, rankUserWeaknesses: vi.fn(actual.rankUserWeaknesses) };
});

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
// The user's moves for the synthetic puzzle solution 'a1a2 a8a7'.
const USER_MOVES = ['a8a7'];
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = '2026-12-19';

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

const addPuzzle = async (db: Db, id: string, rating: number, theme = 'fork') => {
  await db.execute({
    sql: 'INSERT INTO puzzles (id, fen, moves, rating, game_url) VALUES (?, ?, ?, ?, ?)',
    args: [id, 'rk6/8/8/8/8/8/8/6K1 w - - 0 1', 'a1a2 a8a7', rating, 'https://lichess.org/abc12345'],
  });
  await db.execute({
    sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?)',
    args: [id, theme],
  });
};

const setup = async (opts: { puzzles?: number; inBand?: number } = {}) => {
  const db = await createTestDb();
  await db.execute({
    sql: `INSERT INTO daily_plan_settings (user_id, endgame_enabled) VALUES ('alice', 0)`,
  });
  const puzzleCount = opts.puzzles ?? 24;
  if (opts.inBand !== undefined) {
    for (let i = 1; i <= opts.inBand; i++) await addPuzzle(db, `p${i}`, 1500);
    for (let i = opts.inBand + 1; i <= puzzleCount; i++) await addPuzzle(db, `p${i}`, 1350);
  } else {
    for (let i = 1; i <= puzzleCount; i++) await addPuzzle(db, `p${i}`, 1450 + (i - 1) * 5);
  }
  await db.batch(
    Array.from({ length: 3 }, (_, index) => ({
      sql: `INSERT INTO daily_plan_attempts
            (id, user_id, plan_date, puzzle_id, kind, started_at, duration_ms, result)
            VALUES (?, 'alice', ?, 'p1', 'rating', ?, 1000, 'failed')`,
      args: [`weakness-${index}`, DATE, Date.now() - index],
    })),
    'write',
  );

  const state = {
    puzzleRating: 1500 as number | undefined | null,
    accountStatus: 200,
    submissions: 0,
  };
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://tablebase.lichess.ovh/standard')) {
      const fen = new URL(url).searchParams.get('fen')!;
      const moves = new Chess(fen)
        .moves({ verbose: true })
        .slice(0, 4)
        .map(move => ({
          uci: `${move.from}${move.to}${move.promotion ?? ''}`,
          san: move.san,
          category: 'draw',
          dtz: 1,
        }));
      return Response.json({ category: 'draw', dtz: 1, moves });
    }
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
    if (url.includes('/game/export/')) return new Response('1. e4 e5 *');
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
  return { app, db, state, cookie };
};

const authed = (cookie: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set('Cookie', cookie);
  headers.set('X-Requested-With', 'fetch');
  return { ...init, headers };
};

const getJson = async <T>(app: ReturnType<typeof createApp>, cookie: string, path: string): Promise<T> =>
  jsonOf<T>(await app.request(`http://localhost${path}`, authed(cookie)));

const postJson = async <T>(
  app: ReturnType<typeof createApp>,
  cookie: string,
  path: string,
  body: unknown,
): Promise<T> =>
  jsonOf<T>(
    await app.request(
      `http://localhost${path}`,
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    ),
  );

const addReviewCard = async (db: Db, userId: string, puzzleId: string, dueAt: number, now = Date.now()) => {
  await db.execute({
    sql: `INSERT INTO review_cards (user_id, puzzle_id, due_at, interval_days, ease, reps, lapses, last_result, created_at)
          VALUES (?, ?, ?, 1, 2.5, 1, 0, 'failed', ?)`,
    args: [userId, puzzleId, dueAt, now],
  });
};

describe('daily plan api', () => {
  it('defaults the weekly endgame on for older settings payloads', () => {
    const parsed = validateSettingsUpdate({
      date: DATE,
      settings: { review: 0, rating: 0, calculation: 0, blind: 0, hanging: 0 },
    });
    expect('error' in parsed).toBe(false);
    if (!('error' in parsed)) expect(parsed.settings.endgameEnabled).toBe(true);
  });

  it('keeps the configured weekly endgame across daily plans and rolls over next week', async () => {
    const { app, cookie, db } = await setup();
    const initialSettings = {
      review: 0,
      rating: 0,
      calculation: 0,
      blind: 0,
      hanging: 0,
      endgameEnabled: true,
      endgameMaterialFamily: 'KPvK' as const,
      endgameSide: 'white' as const,
      endgameObjective: 'win' as const,
    };
    const settings = {
      review: 0,
      rating: 0,
      calculation: 0,
      blind: 0,
      hanging: 0,
      endgameEnabled: true,
      endgameMaterialFamily: 'KQvK' as const,
      endgameSide: 'black' as const,
      endgameObjective: 'draw' as const,
    };
    const initial = await postJson<{ plan: DailyPlan }>(app, cookie, '/api/daily-plan/settings', {
      date: DATE,
      settings: initialSettings,
    });
    const initialChallengeId = initial.plan.items.find(item => item.kind === 'endgame')?.puzzleId;
    const configured = await postJson<{ plan: DailyPlan }>(app, cookie, '/api/daily-plan/settings', {
      date: DATE,
      settings,
    });
    expect(configured.plan.settings).toEqual(settings);
    expect(configured.plan.counts.endgame.total).toBe(1);
    const firstItem = configured.plan.items.find(item => item.kind === 'endgame');
    expect(firstItem).toBeDefined();
    expect(firstItem?.puzzleId).not.toBe(initialChallengeId);

    const firstDay = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    expect(firstDay.endgame?.challengeId).toBe(firstItem?.puzzleId);
    const sameWeek = await getJson<DailyPlanNext>(app, cookie, '/api/daily-plan/next?date=2026-12-20');
    expect(sameWeek.endgame?.challengeId).toBe(firstDay.endgame?.challengeId);

    const followingWeek = await getJson<DailyPlanNext>(app, cookie, '/api/daily-plan/next?date=2026-12-21');
    expect(followingWeek.endgame?.challengeId).toBe(firstDay.endgame?.challengeId);
    expect(await completeWeeklyEndgame(db, 'alice', DATE, firstDay.endgame!.challengeId, Date.now())).toBe(
      true,
    );
    const restOfWeek = await getJson<DailyPlanNext>(app, cookie, '/api/daily-plan/next?date=2026-12-22');
    expect(restOfWeek.done).toBe(true);
    const afterCompletion = await getJson<DailyPlanNext>(app, cookie, '/api/daily-plan/next?date=2026-12-28');
    expect(afterCompletion.endgame?.challengeId).not.toBe(firstDay.endgame?.challengeId);
    const challenge = await getJson<{
      challenge: { materialFamily: string; sideToTrain: string; objective: string };
    }>(app, cookie, `/api/endgame/challenges/${encodeURIComponent(afterCompletion.endgame!.challengeId)}`);
    expect(challenge.challenge).toMatchObject({
      materialFamily: 'KQvK',
      sideToTrain: 'black',
      objective: 'draw',
    });
  });

  it('requires a session and validates the date', async () => {
    const { app, cookie } = await setup();
    const res = await app.request(`http://localhost/api/daily-plan/overview?date=${DATE}`);
    expect(res.status).toBe(401);
    const invalid = await app.request(
      'http://localhost/api/daily-plan/overview?date=2026-02-30',
      authed(cookie),
    );
    expect(invalid.status).toBe(422);
  });

  it('saves daily counts and restricts random puzzles to ranked weakness themes', async () => {
    const { app, db, cookie } = await setup();
    for (let i = 0; i < 10; i++) await addPuzzle(db, `pin-${i}`, 1500, 'pin');
    await addReviewCard(db, 'alice', 'p1', Date.now() - 1000);
    const settings = { review: 1, rating: 2, calculation: 1, blind: 1, hanging: 2 };
    const first = await postJson<{ plan: DailyPlan; appliedToCurrentPlan: boolean }>(
      app,
      cookie,
      '/api/daily-plan/settings',
      { date: DATE, settings },
    );
    expect(first.appliedToCurrentPlan).toBe(true);
    expect(first.plan.settings).toMatchObject(settings);
    expect(first.plan.counts).toMatchObject({
      total: 7,
      review: { total: 1 },
      rating: { total: 2 },
      calculation: { total: 1 },
      blind: { total: 1 },
      hanging: { total: 2 },
    });
    expect(
      first.plan.items
        .filter(item => item.kind === 'rating' || item.kind === 'calculation' || item.kind === 'blind')
        .every(item => item.themes.includes('fork')),
    ).toBe(true);
    expect(
      first.plan.items.some(
        item =>
          (item.kind === 'rating' || item.kind === 'calculation' || item.kind === 'blind') &&
          item.themes.includes('pin'),
      ),
    ).toBe(false);

    const changed = await postJson<{ plan: DailyPlan; appliedToCurrentPlan: boolean }>(
      app,
      cookie,
      '/api/daily-plan/settings',
      {
        date: DATE,
        settings: { review: 0, rating: 1, calculation: 0, blind: 0, hanging: 0 },
      },
    );
    expect(changed.appliedToCurrentPlan).toBe(true);
    expect(changed.plan.counts.total).toBe(1);
    expect(changed.plan.counts.rating.total).toBe(1);

    await db.execute({
      sql: `UPDATE daily_plan_items SET completed_at = ?, result = 'solved'
            WHERE user_id = 'alice' AND plan_date = ? AND kind = 'rating'`,
      args: [Date.now(), DATE],
    });
    const deferred = await postJson<{ plan: DailyPlan; appliedToCurrentPlan: boolean }>(
      app,
      cookie,
      '/api/daily-plan/settings',
      {
        date: DATE,
        settings: { review: 0, rating: 3, calculation: 0, blind: 0, hanging: 0 },
      },
    );
    expect(deferred.appliedToCurrentPlan).toBe(false);
    expect(deferred.plan.settingsAppliedToCurrentPlan).toBe(false);
    expect(deferred.plan.settings.rating).toBe(3);
    expect(deferred.plan.counts.rating.total).toBe(1);
  });

  it('rejects invalid daily plan counts', async () => {
    const { app, cookie } = await setup();
    const invalid = await app.request(
      'http://localhost/api/daily-plan/settings',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: DATE,
          settings: { review: 0, rating: 51, calculation: 0, blind: 0, hanging: 0 },
        }),
      }),
    );
    expect(invalid.status).toBe(422);
  });

  it('builds a stable daily plan with due reviews, random puzzles and interleaved exercises', async () => {
    const { app, db, cookie } = await setup();
    const now = Date.now();
    await addReviewCard(db, 'alice', 'p1', now - 2000, now);
    await addReviewCard(db, 'alice', 'p2', now - 1000, now);
    await addReviewCard(db, 'alice', 'p3', now + DAY_MS, now); // not due, but still excluded from random

    const shuffleRandom = vi.spyOn(Math, 'random').mockReturnValue(0);
    let plan: DailyPlan;
    try {
      plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    } finally {
      shuffleRandom.mockRestore();
    }
    expect(plan.date).toBe(DATE);
    expect(plan.puzzleRating).toBe(1500);
    expect(plan.ratingMin).toBe(1400);
    expect(plan.ratingMax).toBe(1600);
    expect(plan.needsReconnect).toBe(false);
    expect(plan.randomError).toBeUndefined();

    expect(plan.counts.review.total).toBe(2);
    expect(plan.items.slice(0, 2).map(item => [item.kind, item.puzzleId])).toEqual([
      ['review', 'p1'],
      ['review', 'p2'],
    ]);
    expect(plan.counts.rating.total).toBe(5);
    expect(plan.counts.calculation.total).toBe(5);
    expect(plan.counts.total).toBe(22);
    expect(plan.counts.hanging.total).toBe(5);
    expect(plan.counts.blind.total).toBe(5);

    const random = plan.items.filter(item => ['rating', 'calculation', 'blind'].includes(item.kind));
    expect(random.every(item => item.rating >= 1400 && item.rating <= 1600)).toBe(true);
    expect(new Set(random.map(item => item.puzzleId)).size).toBe(15);
    expect(random.some(item => ['p1', 'p2', 'p3'].includes(item.puzzleId))).toBe(false);
    const regular = plan.items.filter(item => item.kind !== 'hanging');
    expect(regular.slice(0, 2).every(item => item.kind === 'review')).toBe(true);
    expect(regular.slice(2, 7).every(item => item.kind === 'rating')).toBe(true);
    expect(regular.slice(7, 12).every(item => item.kind === 'calculation')).toBe(true);
    expect(regular.slice(12).every(item => item.kind === 'blind')).toBe(true);
    const hanging = plan.items.filter(item => item.kind === 'hanging');
    expect(hanging).toHaveLength(5);
    expect(new Set(hanging.map(item => item.puzzleId)).size).toBe(5);
    expect(plan.items.slice(2, 12).some(item => item.kind === 'hanging')).toBe(true);
    expect(plan.items.slice(2, 12).some(item => item.kind !== 'hanging')).toBe(true);

    const again = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(again.createdAt).toBe(plan.createdAt);
    expect(again.items).toEqual(plan.items);

    const next = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    expect(next.done).toBe(false);
    expect(next.puzzle?.id).toBe('p1');
    expect(next.puzzle?.kind).toBe('review');
    expect(next.puzzle?.mode).toBe('normal');
    expect(next.puzzle?.index).toBe(1);
    expect(next.puzzle?.total).toBe(22);

    const blindItem = plan.items.find(item => item.kind === 'blind')!;
    const game = await getJson<{ pgn: string }>(
      app,
      cookie,
      `/api/daily-plan/puzzles/${blindItem.puzzleId}/game?date=${DATE}`,
    );
    expect(game.pgn).toBe('1. e4 e5 *');
    const unrelated = await app.request(
      `http://localhost/api/daily-plan/puzzles/${blindItem.puzzleId}/game?date=2026-12-20`,
      authed(cookie),
    );
    expect(unrelated.status).toBe(404);
  });

  it('skips weakness ranking when the plan is already complete', async () => {
    const { app, cookie } = await setup();
    await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    const ranked = vi.mocked(rankUserWeaknesses);
    ranked.mockClear();

    await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(ranked).not.toHaveBeenCalled();
  });

  it('widens the rating band stepwise until all random sections have enough puzzles', async () => {
    const { app, cookie } = await setup({ puzzles: 20, inBand: 3 });
    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(plan.puzzleRating).toBe(1500);
    expect(plan.ratingMin).toBe(1300);
    expect(plan.ratingMax).toBe(1700);
    expect(plan.counts.rating.total).toBe(5);
    expect(plan.counts.calculation.total).toBe(5);
    expect(plan.counts.blind.total).toBe(5);
    expect(new Set(plan.items.filter(item => item.kind !== 'hanging').map(item => item.puzzleId)).size).toBe(
      15,
    );
    expect(plan.counts.hanging.total).toBe(5);
  });

  it('backfills blind-tactics items into an existing persisted daily plan', async () => {
    const { app, db, cookie } = await setup();
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO daily_plans
            (user_id, plan_date, puzzle_rating, rating_min, rating_max, created_at, updated_at)
            VALUES ('alice', ?, 1500, 1400, 1600, ?, ?)`,
      args: [DATE, now, now],
    });
    await db.batch(
      Array.from({ length: 10 }, (_, index) => ({
        sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
              VALUES ('alice', ?, ?, ?, ?)`,
        args: [DATE, index, index < 5 ? 'rating' : 'calculation', `p${index + 1}`],
      })),
      'write',
    );

    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(plan.counts.rating.total).toBe(5);
    expect(plan.counts.calculation.total).toBe(5);
    expect(plan.counts.blind.total).toBe(5);
    expect(plan.counts.hanging.total).toBe(5);
    expect(new Set(plan.items.filter(item => item.kind === 'blind').map(item => item.puzzleId)).size).toBe(5);
    expect(
      plan.items.filter(item => item.kind === 'blind').every(item => !/^p([1-9]|10)$/.test(item.puzzleId)),
    ).toBe(true);
  });

  it('reports an error when too few random puzzles exist in the library', async () => {
    const { app, cookie } = await setup({ puzzles: 6 });
    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(plan.counts.total).toBe(5);
    expect(plan.counts.hanging.total).toBe(5);
    expect(plan.randomError).toContain('Not enough puzzles');
    expect(plan.needsReconnect).toBe(false);
  });

  it('keeps reviews available when Lichess rating fails and fills random sections after reconnect', async () => {
    const { app, db, state, cookie } = await setup();
    const now = Date.now();
    await addReviewCard(db, 'alice', 'p1', now - 1000, now);
    state.accountStatus = 401;

    const partial = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(partial.needsReconnect).toBe(true);
    expect(partial.randomError).toBeTruthy();
    expect(partial.counts.review.total).toBe(1);
    expect(partial.counts.rating.total).toBe(0);
    expect(partial.counts.calculation.total).toBe(0);
    expect(partial.counts.hanging.total).toBe(5);
    expect(partial.items[0].puzzleId).toBe('p1');

    const reviewed = await postJson<DailyPlanSummary>(app, cookie, '/api/daily-plan/attempts', {
      date: DATE,
      puzzleId: 'p1',
      durationMs: 1000,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    expect(reviewed.counts.review.completed).toBe(1);
    expect(reviewed.needsReconnect).toBe(true);

    state.accountStatus = 200;
    const full = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(full.needsReconnect).toBe(false);
    expect(full.randomError).toBeUndefined();
    expect(full.counts.review.total).toBe(1);
    expect(full.counts.review.completed).toBe(1);
    expect(full.counts.rating.total).toBe(5);
    expect(full.counts.calculation.total).toBe(5);
    expect(full.counts.blind.total).toBe(5);
    expect(full.counts.hanging.total).toBe(5);
    expect(full.counts.total).toBe(21);
    expect(full.items[0]).toMatchObject({ puzzleId: 'p1', completed: true, result: 'solved' });
    expect(full.items.slice(1).some(item => item.puzzleId === 'p1')).toBe(false);
  });

  it('marks a review done when it was answered on the regular review page', async () => {
    const { app, db, cookie } = await setup();
    const now = Date.now();
    await addReviewCard(db, 'alice', 'p1', now - 1000, now);
    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(plan.counts.review.total).toBe(1);

    await postJson<unknown>(app, cookie, '/api/review/attempts', {
      puzzleId: 'p1',
      durationMs: 500,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });

    // /next has to apply the same review sync even though it only builds the summary.
    const next = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    expect(['rating', 'calculation', 'blind', 'hanging']).toContain(next.puzzle?.kind);
    expect(next.plan.counts.review.completed).toBe(1);

    const refreshed = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(refreshed.counts.review.completed).toBe(1);
    expect(refreshed.items[0]).toMatchObject({ puzzleId: 'p1', completed: true, result: 'solved' });
    expect(next.plan).toMatchObject({
      date: refreshed.date,
      createdAt: refreshed.createdAt,
      needsReconnect: refreshed.needsReconnect,
      counts: refreshed.counts,
    });
  });

  it('validates daily hanging answers, records completion once, and keeps answers server-side', async () => {
    const { app, db, cookie } = await setup();
    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    const item = plan.items.find(candidate => candidate.kind === 'hanging')!;
    await db.execute({
      sql: `UPDATE daily_plan_items SET completed_at = ?, result = 'solved'
            WHERE user_id = 'alice' AND plan_date = ? AND kind != 'hanging'`,
      args: [Date.now(), DATE],
    });
    const wrongAnswer: HangingAnswer =
      item.hangingType === 'oneMoveBlunder'
        ? { kind: 'moves', moves: ['a1a2', 'h1g1'] }
        : { kind: 'moves', moves: ['a1b2', 'h1g1'] };
    const next = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    expect(next.puzzle?.kind).toBe('hanging');
    expect(next.puzzle?.hanging?.id).toBe(item.puzzleId);
    expect(next.puzzle?.hanging).not.toHaveProperty('answer');

    const exerciseRes = await app.request(
      `http://localhost/api/daily-plan/hanging-attempts`,
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: DATE,
          exerciseId: item.puzzleId,
          answer: wrongAnswer,
        }),
      }),
    );
    expect(exerciseRes.status).toBe(200);
    expect(await jsonOf<{ correct: boolean }>(exerciseRes)).toEqual({ correct: false });

    const correct = await postJson<{ correct: boolean; plan: DailyPlanSummary }>(
      app,
      cookie,
      '/api/daily-plan/hanging-attempts',
      { date: DATE, exerciseId: item.puzzleId, answer: answerFor(item.hangingType!) },
    );
    expect(correct.correct).toBe(true);
    expect(correct.plan.counts.hanging.completed).toBe(1);

    const duplicate = await app.request(
      'http://localhost/api/daily-plan/hanging-attempts',
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: DATE,
          exerciseId: item.puzzleId,
          answer: answerFor(item.hangingType!),
        }),
      }),
    );
    expect(duplicate.status).toBe(409);
  });

  it('records one attempt per item, queues failures, syncs to Lichess and completes the plan', async () => {
    const { app, db, state, cookie } = await setup();
    const now = Date.now();
    await addReviewCard(db, 'alice', 'p1', now - 1000, now);

    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(plan.counts.total).toBe(21);

    // Review item: solved, advances the review schedule and marks the plan done.
    const reviewNext = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    expect(reviewNext.puzzle?.id).toBe('p1');
    await postJson<DailyPlanSummary>(app, cookie, '/api/daily-plan/attempts', {
      date: DATE,
      puzzleId: 'p1',
      durationMs: 1000,
      result: 'solved',
      movesPlayed: 1,
      moves: USER_MOVES,
    });
    const card = await db.execute(`SELECT * FROM review_cards WHERE user_id = 'alice' AND puzzle_id = 'p1'`);
    expect(Number(card.rows[0].due_at)).toBeGreaterThan(now + DAY_MS - 5000);
    expect(Number(card.rows[0].reps)).toBe(2);
    const reviewAttempts = await db.execute('SELECT COUNT(*) AS n FROM review_attempts');
    expect(Number(reviewAttempts.rows[0].n)).toBe(1);

    // First random rating puzzle: failed, becomes due for review immediately.
    let ratingNext = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    while (!ratingNext.done && ratingNext.puzzle?.kind !== 'rating') {
      if (ratingNext.puzzle?.kind === 'hanging') {
        await postJson<{ correct: boolean }>(app, cookie, '/api/daily-plan/hanging-attempts', {
          date: DATE,
          exerciseId: ratingNext.puzzle.id,
          answer: answerFor(ratingNext.puzzle.hanging!.type),
        });
      } else {
        await postJson<DailyPlanSummary>(app, cookie, '/api/daily-plan/attempts', {
          date: DATE,
          puzzleId: ratingNext.puzzle!.id,
          durationMs: 1200,
          result: 'solved',
          movesPlayed: 1,
          moves: USER_MOVES,
        });
      }
      ratingNext = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    }
    expect(ratingNext.puzzle?.kind).toBe('rating');
    expect(ratingNext.puzzle?.mode).toBe('normal');
    const failedPuzzleId = ratingNext.puzzle!.id;
    const failedSummary = await postJson<DailyPlanSummary>(app, cookie, '/api/daily-plan/attempts', {
      date: DATE,
      puzzleId: failedPuzzleId,
      durationMs: 1500,
      result: 'failed',
      movesPlayed: 0,
      failedAtMove: 1,
      moves: [],
    });
    expect(failedSummary.counts.completed).toBeGreaterThanOrEqual(2);
    expect(failedSummary.counts.rating.failed).toBe(1);

    const queued = await db.execute({
      sql: 'SELECT * FROM review_cards WHERE user_id = ? AND puzzle_id = ?',
      args: ['alice', failedPuzzleId],
    });
    expect(queued.rows).toHaveLength(1);
    expect(String(queued.rows[0].last_result)).toBe('failed');
    expect(Number(queued.rows[0].due_at)).toBeLessThanOrEqual(Date.now());
    const dailyAttempt = await db.execute({
      sql: 'SELECT * FROM daily_plan_attempts WHERE user_id = ? AND puzzle_id = ?',
      args: ['alice', failedPuzzleId],
    });
    expect(dailyAttempt.rows).toHaveLength(1);
    expect(String(dailyAttempt.rows[0].kind)).toBe('rating');

    const duplicate = await app.request(
      `http://localhost/api/daily-plan/attempts`,
      authed(cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: DATE,
          puzzleId: failedPuzzleId,
          durationMs: 1000,
          result: 'solved',
          movesPlayed: 1,
          moves: USER_MOVES,
        }),
      }),
    );
    expect(duplicate.status).toBe(409);

    // Exhaust the remaining items; hanging exercises are answered through their
    // own endpoint and do not submit results to Lichess.
    let calculationChecked = false;
    let blindChecked = false;
    for (let guard = 0; guard < 20; guard++) {
      const next = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
      if (next.done) break;
      if (next.puzzle!.kind === 'calculation') {
        calculationChecked = true;
        expect(next.puzzle!.mode).toBe('completeCalculation');
      }
      if (next.puzzle!.kind === 'blind') blindChecked = true;
      if (next.puzzle!.kind === 'hanging') {
        await postJson<{ correct: boolean }>(app, cookie, '/api/daily-plan/hanging-attempts', {
          date: DATE,
          exerciseId: next.puzzle!.id,
          answer: answerFor(next.puzzle!.hanging!.type),
        });
      } else {
        await postJson<DailyPlanSummary>(app, cookie, '/api/daily-plan/attempts', {
          date: DATE,
          puzzleId: next.puzzle!.id,
          durationMs: 1200,
          result: 'solved',
          movesPlayed: 1,
          moves: USER_MOVES,
        });
      }
    }
    expect(calculationChecked).toBe(true);
    expect(blindChecked).toBe(true);

    const finished = await getJson<DailyPlanNext>(app, cookie, `/api/daily-plan/next?date=${DATE}`);
    expect(finished.done).toBe(true);
    expect(finished.plan.counts).toMatchObject({
      total: 21,
      completed: 21,
      solved: 20,
      failed: 1,
      review: { total: 1, completed: 1, solved: 1, failed: 0 },
      rating: { total: 5, completed: 5, solved: 4, failed: 1 },
      calculation: { total: 5, completed: 5, solved: 5, failed: 0 },
      blind: { total: 5, completed: 5, solved: 5, failed: 0 },
      hanging: { total: 5, completed: 5, solved: 5, failed: 0 },
    });

    const skillTotals = await db.execute({
      sql: `SELECT module, skill_type, COUNT(*) AS games FROM app_rating_events
            WHERE user_id = 'alice' GROUP BY module, skill_type ORDER BY skill_type`,
    });
    expect(
      skillTotals.rows.map(row => [String(row.module), String(row.skill_type), Number(row.games)]),
    ).toEqual([
      ['dailyPlan', 'blindTactics', 5],
      ['dailyPlan', 'fullCalculation', 5],
      ['dailyPlan', 'hangingAfterMove', 2],
      ['dailyPlan', 'hangingAfterVariation', 2],
      ['dailyPlan', 'normalTactics', 6],
      ['dailyPlan', 'undefendedPieces', 1],
    ]);

    const submissions = await db.execute('SELECT status FROM lichess_submissions WHERE user_id = ?', [
      'alice',
    ]);
    expect(submissions.rows).toHaveLength(16);
    expect(submissions.rows.every(row => String(row.status) === 'sent')).toBe(true);
    expect(state.submissions).toBeGreaterThan(0);
  });

  it('does not let another user attempt or see the plan', async () => {
    const { app, db, cookie } = await setup();
    const now = Date.now();
    await addReviewCard(db, 'alice', 'p1', now - 1000, now);
    const plan = await getJson<DailyPlan>(app, cookie, `/api/daily-plan/overview?date=${DATE}`);
    expect(plan.items[0].puzzleId).toBe('p1');

    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', now, now],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;
    const res = await app.request(
      'http://localhost/api/daily-plan/attempts',
      authed(bobCookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: DATE,
          puzzleId: 'p1',
          durationMs: 1000,
          result: 'solved',
          movesPlayed: 1,
          moves: USER_MOVES,
        }),
      }),
    );
    expect(res.status).toBe(404);
  });
});

const answerFor = (type: HangingExerciseType): HangingAnswer =>
  type === 'oneMoveBlunder'
    ? { kind: 'moves', moves: ['a1b2', 'h1g1'] }
    : { kind: 'squares', squares: type === 'variationBlunder' ? ['a1', 'a2'] : ['a1'] };
