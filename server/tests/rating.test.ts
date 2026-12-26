// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import type { Db } from '../db.ts';
import { migrate } from '../db.ts';
import { createSession } from '../sessions.ts';
import {
  consumeRatingOverviewRequest,
  initialGlickoState,
  ratingEventKey,
  ratingEventStatements,
  ratingOverview,
  skillTypeForDailyPlanKind,
  skillTypeForHangingType,
  skillTypeForSolveKind,
  skillTypeForWoodpeckerMode,
  updateGlicko2,
} from '../rating.ts';
import type { RatingModule, RatingSkillType } from '../../shared/rating.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

type TestDb = Db;

// Independent oracle: replay the append-only ledger with the public Glicko
// update and compare it to whatever the server persisted.
const replayLedger = async (db: TestDb, userId: string) => {
  const res = await db.execute({
    sql: `SELECT puzzle_rating, puzzle_deviation, score FROM app_rating_events
          WHERE user_id = ? ORDER BY played_at, id`,
    args: [userId],
  });
  let state = initialGlickoState();
  let games = 0;
  let wins = 0;
  for (const row of res.rows) {
    const score = Number(row.score) >= 0.5 ? 1 : 0;
    state = updateGlicko2(state, {
      rating: Number(row.puzzle_rating),
      deviation: Number(row.puzzle_deviation),
      score,
    });
    games++;
    wins += score;
  }
  return { ...state, games, wins };
};

const persistedState = async (db: TestDb, userId: string) => {
  const res = await db.execute({
    sql: `SELECT rating, deviation, volatility, games, wins
          FROM app_rating_state WHERE user_id = ?`,
    args: [userId],
  });
  const row = res.rows[0];
  return {
    rating: Number(row.rating),
    deviation: Number(row.deviation),
    volatility: Number(row.volatility),
    games: Number(row.games),
    wins: Number(row.wins),
  };
};

const insertUser = (db: TestDb, id: string) =>
  db.execute({
    sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
    args: [id, id, Date.now(), Date.now()],
  });

describe('app puzzle rating', () => {
  it('maps trusted source classifications to stable skill types', () => {
    expect(['rating', 'review'].map(skillTypeForDailyPlanKind)).toEqual(['normalTactics', 'normalTactics']);
    expect(skillTypeForDailyPlanKind('calculation')).toBe('fullCalculation');
    expect(skillTypeForDailyPlanKind('blind')).toBe('blindTactics');
    expect(skillTypeForDailyPlanKind('hanging')).toBeUndefined();
    expect(skillTypeForSolveKind('normal')).toBe('normalTactics');
    expect(skillTypeForSolveKind('calculation')).toBe('fullCalculation');
    expect(skillTypeForWoodpeckerMode('normal')).toBe('normalTactics');
    expect(skillTypeForWoodpeckerMode('completeCalculation')).toBe('fullCalculation');
    expect(skillTypeForHangingType('oneMoveBlunder')).toBe('hangingAfterMove');
    expect(skillTypeForHangingType('variationBlunder')).toBe('hangingAfterVariation');
    expect(skillTypeForHangingType('loosePieces')).toBe('undefendedPieces');
    expect(skillTypeForHangingType('unknown')).toBeUndefined();
  });

  it('updates with Glicko-2 and lowers uncertainty after a rated puzzle', () => {
    const initial = initialGlickoState();
    const win = updateGlicko2(initial, { rating: 1500, deviation: 0, score: 1 });
    const loss = updateGlicko2(initial, { rating: 1500, deviation: 0, score: 0 });

    expect(win.rating).toBeGreaterThan(initial.rating);
    expect(loss.rating).toBeLessThan(initial.rating);
    expect(win.deviation).toBeLessThan(initial.deviation);
    expect(win.volatility).toBeGreaterThan(0);
    expect(Number.isFinite(win.rating)).toBe(true);
  });

  it('returns a user-scoped pooled rating with per-module totals', async () => {
    const db = await createTestDb();
    const now = Date.now();
    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['alice', 'Alice', now, now],
    });
    const modules: RatingModule[] = [
      'dailyPlan',
      'solve',
      'woodpecker',
      'review',
      'hanging',
      'attackedPieces',
    ];
    for (let i = 0; i < modules.length; i++) {
      await db.execute({
        sql: `INSERT INTO app_rating_events
                (id, user_id, module, puzzle_rating, puzzle_deviation, score, played_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [`event-${i}`, 'alice', modules[i], 1500 + i * 100, 50, i % 2, now + i],
      });
    }
    await db.execute({
      sql: `INSERT INTO app_rating_events
              (id, user_id, module, puzzle_rating, puzzle_deviation, score, played_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ['other-user-event', 'bob', 'solve', 4000, 0, 1, now],
    });

    const overview = await ratingOverview(db, 'alice');
    expect(overview.games).toBe(6);
    expect(overview.wins).toBe(3);
    expect(overview.losses).toBe(3);
    expect(overview.modules.map(module => module.games)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(overview.modules.map(module => module.wins)).toEqual([0, 1, 0, 1, 0, 1]);
    expect(overview.updatedAt).toBe(now + 5);
  });

  it('protects the rating API and returns an initial rating for a new user', async () => {
    const db = await createTestDb();
    const now = Date.now();
    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['alice', 'Alice', now, now],
    });
    const cookie = `liu_session=${await createSession(db, 'alice', 60_000)}`;
    const app = createApp({
      db,
      config: loadConfig({
        APP_URL: 'http://localhost:8080',
        TOKEN_ENCRYPTION_KEY: KEY,
        COOKIE_SECURE: 'false',
      }),
    });

    expect((await app.request('http://localhost/api/rating/overview')).status).toBe(401);
    const untouchedLimit = await db.execute(
      'SELECT request_count FROM app_rating_overview_rate_limits WHERE user_id = ?',
      ['alice'],
    );
    expect(untouchedLimit.rows).toHaveLength(0);
    const response = await app.request('http://localhost/api/rating/overview', {
      headers: { Cookie: cookie },
    });
    expect(response.status).toBe(200);
    const overview = (await response.json()) as Awaited<ReturnType<typeof ratingOverview>>;
    expect(overview.rating).toBe(1500);
    expect(overview.ratingDeviation).toBe(350);
    expect(overview.games).toBe(0);
    expect(overview.attempts).toBe(0);
    expect(overview.sampleSize).toBe(0);
    expect(overview.firstTrySolveRate).toBeNull();
    expect(overview.medianResponseTimeMs).toBeNull();
    expect(overview.provisional).toBe(true);
    expect(overview.trends.allTime.ratedAttempts).toBe(0);

    const windowStartedAt = Math.floor(now / 60_000) * 60_000;
    await db.execute({
      sql: `INSERT INTO app_rating_overview_rate_limits (user_id, window_started_at, request_count)
            VALUES (?, ?, 30)
            ON CONFLICT(user_id) DO UPDATE SET
              window_started_at = excluded.window_started_at,
              request_count = excluded.request_count`,
      args: ['alice', windowStartedAt],
    });
    const limited = await app.request('http://localhost/api/rating/overview', {
      headers: { Cookie: cookie },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/);
    expect(Number(limited.headers.get('Retry-After'))).toBeLessThanOrEqual(60);
    expect(await limited.json()).toEqual({ error: 'Too many requests' });
  });

  it('atomically limits each user to 30 overview requests per fixed minute and then resets', async () => {
    const db = await createTestDb();
    const now = Date.now();
    const requests = await Promise.all(
      Array.from({ length: 36 }, () => consumeRatingOverviewRequest(db, 'alice', now)),
    );

    expect(requests.filter(request => request.allowed)).toHaveLength(30);
    expect(requests.filter(request => !request.allowed)).toHaveLength(6);
    expect(requests.filter(request => !request.allowed).every(request => request.retryAfterSeconds > 0)).toBe(
      true,
    );
    expect((await consumeRatingOverviewRequest(db, 'bob', now)).allowed).toBe(true);
    expect((await consumeRatingOverviewRequest(db, 'alice', now + 60_000)).allowed).toBe(true);

    const rows = await db.execute(
      'SELECT user_id, window_started_at, request_count FROM app_rating_overview_rate_limits ORDER BY user_id',
    );
    expect(rows.rows.map(row => [String(row.user_id), Number(row.request_count)])).toEqual([
      ['alice', 1],
      ['bob', 1],
    ]);
  });

  it('aggregates skill performance, response-time samples and rating trends from the user-scoped ledger', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const attempts: {
      id: string;
      module: RatingModule;
      skillType: RatingSkillType;
      solved: boolean;
      playedAt: number;
      duration: number | null;
    }[] = [
      {
        id: 'normal-attempt',
        module: 'solve',
        skillType: 'normalTactics',
        solved: true,
        playedAt: now - 40 * day,
        duration: 10_000,
      },
      {
        id: 'calculation-attempt',
        module: 'dailyPlan',
        skillType: 'fullCalculation',
        solved: false,
        playedAt: now - 10 * day,
        duration: 30_000,
      },
      {
        id: 'hanging-attempt',
        module: 'hanging',
        skillType: 'hangingAfterMove',
        solved: true,
        playedAt: now - 2 * day,
        duration: null,
      },
    ];
    for (const attempt of attempts) {
      if (attempt.module === 'solve') {
        await db.execute({
          sql: `INSERT INTO solve_attempts
                  (id, session_id, user_id, puzzle_id, started_at, duration_ms, result)
                VALUES (?, 'session', 'alice', 'p1', ?, ?, ?)`,
          args: [
            attempt.id,
            attempt.playedAt - attempt.duration!,
            attempt.duration,
            attempt.solved ? 'solved' : 'failed',
          ],
        });
      } else if (attempt.module === 'dailyPlan') {
        await db.execute({
          sql: `INSERT INTO daily_plan_attempts
                  (id, user_id, plan_date, puzzle_id, kind, started_at, duration_ms, result)
                VALUES (?, 'alice', '2026-01-01', 'p2', 'calculation', ?, ?, ?)`,
          args: [
            attempt.id,
            attempt.playedAt - attempt.duration!,
            attempt.duration,
            attempt.solved ? 'solved' : 'failed',
          ],
        });
      }
      await db.batch(
        await ratingEventStatements(
          db,
          attempt.id,
          'alice',
          attempt.module,
          attempt.skillType,
          ratingEventKey(attempt.module, 'alice', attempt.id),
          1500,
          50,
          attempt.solved,
          attempt.playedAt,
        ),
        'write',
      );
    }

    const overview = await ratingOverview(db, 'alice', now);
    expect(overview.attempts).toBe(3);
    expect(overview.sampleSize).toBe(3);
    expect(overview.wins).toBe(2);
    expect(overview.losses).toBe(1);
    expect(overview.firstTrySolveRate).toBeCloseTo(2 / 3);
    expect(overview.medianResponseTimeMs).toBe(20_000);
    expect(overview.responseTimeSampleSize).toBe(2);
    expect(overview.trends.days30.ratedAttempts).toBe(2);
    expect(overview.trends.days90.ratedAttempts).toBe(3);
    expect(overview.trends.allTime.ratedAttempts).toBe(3);
    expect(overview.trends.allTime.currentRating).toBe(overview.rating);
    expect(overview.modules.map(module => module.games)).toEqual([1, 1, 0, 0, 1, 0]);
    expect(overview.skillTypes.map(skill => [skill.skillType, skill.games, skill.firstTrySolveRate])).toEqual(
      [
        ['normalTactics', 1, 1],
        ['fullCalculation', 1, 0],
        ['blindTactics', 0, null],
        ['hangingAfterMove', 1, 1],
        ['hangingAfterVariation', 0, null],
        ['undefendedPieces', 0, null],
        ['attackedPieces', 0, null],
      ],
    );
    expect(overview.skillTypes[0]?.medianResponseTimeMs).toBe(10_000);
    expect(overview.skillTypes[3]?.medianResponseTimeMs).toBeNull();
    expect(overview.skillTypes[3]?.responseTimeSampleSize).toBe(0);
    expect(overview.skillTypes.every(skill => skill.provisional)).toBe(true);
    expect(overview.skillTypes.every(skill => !skill.comparisonEligible)).toBe(true);
  });

  it('caches trend replay until the event ledger changes', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO solve_attempts
              (id, session_id, user_id, puzzle_id, started_at, duration_ms, result)
            VALUES ('event-1', 'session', 'alice', 'p1', ?, 10000, 'solved')`,
      args: [now - 10_000],
    });
    await db.execute({
      sql: `INSERT INTO app_rating_events
              (id, user_id, module, skill_type, puzzle_rating, puzzle_deviation, score, played_at)
            VALUES ('event-1', 'alice', 'solve', 'normalTactics', 1500, 50, 1, ?)`,
      args: [now],
    });

    await ratingOverview(db, 'alice', now);
    const firstCache = await db.execute(
      'SELECT computed_at FROM app_rating_performance_cache WHERE user_id = ?',
      ['alice'],
    );
    const firstComputedAt = Number(firstCache.rows[0].computed_at);
    expect(firstComputedAt).toBeGreaterThanOrEqual(now);

    await ratingOverview(db, 'alice', now + 1000);
    const hitCache = await db.execute(
      'SELECT computed_at FROM app_rating_performance_cache WHERE user_id = ?',
      ['alice'],
    );
    expect(Number(hitCache.rows[0].computed_at)).toBe(firstComputedAt);

    await db.execute({
      sql: `INSERT INTO solve_attempts
              (id, session_id, user_id, puzzle_id, started_at, duration_ms, result)
            VALUES ('event-2', 'session', 'alice', 'p2', ?, 20000, 'failed')`,
      args: [now - 19_000],
    });
    await db.execute({
      sql: `INSERT INTO app_rating_events
              (id, user_id, module, skill_type, puzzle_rating, puzzle_deviation, score, played_at)
            VALUES ('event-2', 'alice', 'solve', 'normalTactics', 1500, 50, 0, ?)`,
      args: [now + 2000],
    });

    const refreshed = await ratingOverview(db, 'alice', now + 2000);
    expect(refreshed.attempts).toBe(2);
    expect(refreshed.medianResponseTimeMs).toBe(15_000);
    const refreshedCache = await db.execute(
      'SELECT computed_at FROM app_rating_performance_cache WHERE user_id = ?',
      ['alice'],
    );
    expect(Number(refreshedCache.rows[0].computed_at)).toBeGreaterThanOrEqual(now + 2000);
  });

  it('coalesces concurrent performance-cache misses across database clients', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    await ratingOverview(db, 'alice', now);

    let historyQueryCount = 0;
    const instrumentedDbs = Array.from({ length: 2 }, () => {
      const execute = db.execute.bind(db);
      return new Proxy(db, {
        get(target, property) {
          if (property === 'execute') {
            return (statement: string | { sql: string; args?: unknown[] }) => {
              const sql = typeof statement === 'string' ? statement : statement.sql;
              if (sql.includes('FROM app_rating_events e')) historyQueryCount++;
              return Reflect.apply(execute, undefined, [statement]);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        ratingOverview(instrumentedDbs[index % instrumentedDbs.length]!, 'alice', now + 10 * 60 * 1000 + 1),
      ),
    );

    expect(results).toHaveLength(8);
    expect(results.every(result => result.games === 0)).toBe(true);
    // Real Postgres adds async scheduling jitter; the important invariant is
    // coalescing (not 8 independent recalculations), not a single lucky race.
    expect(historyQueryCount).toBeLessThanOrEqual(2);
  });

  it('releases the shared performance lock when history calculation fails', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    let failHistoryQuery = true;
    const execute = db.execute.bind(db);
    const failingDb = new Proxy(db, {
      get(target, property) {
        if (property === 'execute') {
          return (statement: string | { sql: string; args?: unknown[] }) => {
            const sql = typeof statement === 'string' ? statement : statement.sql;
            if (failHistoryQuery && sql.includes('FROM app_rating_events e')) {
              failHistoryQuery = false;
              throw new Error('simulated history query failure');
            }
            return Reflect.apply(execute, undefined, [statement]);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await expect(ratingOverview(failingDb, 'alice')).rejects.toThrow('simulated history query failure');
    const remainingLocks = await db.execute(
      'SELECT COUNT(*) AS count FROM app_rating_performance_locks WHERE user_id = ?',
      ['alice'],
    );
    expect(Number(remainingLocks.rows[0].count)).toBe(0);
    expect((await ratingOverview(db, 'alice')).games).toBe(0);
  });

  it('does not let a stale lease owner overwrite a replacement cache entry', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO app_rating_events
              (id, user_id, module, skill_type, puzzle_rating, puzzle_deviation, score, played_at)
            VALUES ('event-1', 'alice', 'solve', 'normalTactics', 1500, 50, 1, ?)`,
      args: [now],
    });
    await ratingOverview(db, 'alice', now);

    let unblockFirstQuery!: () => void;
    let signalFirstQuery!: () => void;
    const firstQueryStarted = new Promise<void>(resolve => {
      signalFirstQuery = resolve;
    });
    const firstQueryCanFinish = new Promise<void>(resolve => {
      unblockFirstQuery = resolve;
    });
    let pauseFirstQuery = true;
    const execute = db.execute.bind(db);
    const staleOwnerDb = new Proxy(db, {
      get(target, property) {
        if (property === 'execute') {
          return async (statement: string | { sql: string; args?: unknown[] }) => {
            const sql = typeof statement === 'string' ? statement : statement.sql;
            const result = await Reflect.apply(execute, undefined, [statement]);
            if (pauseFirstQuery && sql.includes('FROM app_rating_events e')) {
              pauseFirstQuery = false;
              signalFirstQuery();
              await firstQueryCanFinish;
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const staleRequest = ratingOverview(staleOwnerDb, 'alice', now + 10 * 60 * 1000 + 1);
    await firstQueryStarted;
    await db.execute({
      sql: 'UPDATE app_rating_performance_locks SET expires_at = 0 WHERE user_id = ?',
      args: ['alice'],
    });
    await db.execute({
      sql: `INSERT INTO app_rating_events
              (id, user_id, module, skill_type, puzzle_rating, puzzle_deviation, score, played_at)
            VALUES ('event-2', 'alice', 'solve', 'normalTactics', 1500, 50, 0, ?)`,
      args: [now + 1],
    });

    const replacement = await ratingOverview(db, 'alice', now + 10 * 60 * 1000 + 1);
    unblockFirstQuery();
    const stale = await staleRequest;

    expect(replacement.games).toBe(2);
    expect(stale.games).toBe(1);
    const cache = await db.execute(
      'SELECT games, summary_json FROM app_rating_performance_cache WHERE user_id = ?',
      ['alice'],
    );
    expect(Number(cache.rows[0].games)).toBe(2);
    expect(JSON.parse(String(cache.rows[0].summary_json)).overall.attempts).toBe(2);
  });

  it('excludes zero-duration attempts from response-time medians', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO solve_attempts
              (id, session_id, user_id, puzzle_id, started_at, duration_ms, result)
            VALUES ('instant-event', 'session', 'alice', 'p1', ?, 0, 'solved')`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO app_rating_events
              (id, user_id, module, skill_type, puzzle_rating, puzzle_deviation, score, played_at)
            VALUES ('instant-event', 'alice', 'solve', 'normalTactics', 1500, 50, 1, ?)`,
      args: [now],
    });

    const overview = await ratingOverview(db, 'alice', now);
    expect(overview.medianResponseTimeMs).toBeNull();
    expect(overview.responseTimeSampleSize).toBe(0);
    expect(overview.skillTypes[0]?.medianResponseTimeMs).toBeNull();
    expect(overview.skillTypes[0]?.responseTimeSampleSize).toBe(0);
  });

  it('marks a skill comparison-ready only after enough rated results and a lower rating deviation', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    for (let index = 0; index < 20; index++) {
      await db.batch(
        await ratingEventStatements(
          db,
          `normal-${index}`,
          'alice',
          'solve',
          'normalTactics',
          ratingEventKey('solve', 'alice', `normal-${index}`),
          1500,
          0,
          index % 2 === 0,
          now - (20 - index) * 1000,
        ),
        'write',
      );
    }

    const overview = await ratingOverview(db, 'alice', now);
    const normal = overview.skillTypes[0]!;
    expect(normal.sampleSize).toBe(20);
    expect(normal.ratingDeviation).toBeLessThanOrEqual(100);
    expect(normal.comparisonEligible).toBe(true);
    expect(normal.provisional).toBe(false);
  });

  it('persists the running state for each event and matches a full ledger replay', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    const events: [RatingModule, RatingSkillType, number, number, boolean][] = [
      ['solve', 'normalTactics', 1500, 60, true],
      ['dailyPlan', 'fullCalculation', 1700, 70, false],
      ['woodpecker', 'blindTactics', 1200, 40, true],
      ['review', 'hangingAfterMove', 900, 100, false],
      ['hanging', 'undefendedPieces', 2000, 50, true],
    ];
    for (let i = 0; i < events.length; i++) {
      const [module, skillType, rating, deviation, solved] = events[i];
      await db.batch(
        await ratingEventStatements(
          db,
          `event-${i}`,
          'alice',
          module,
          skillType,
          ratingEventKey('test', 'alice', `event-${i}`),
          rating,
          deviation,
          solved,
          now + i,
        ),
        'write',
      );
    }

    const replay = await replayLedger(db, 'alice');
    expect(await persistedState(db, 'alice')).toEqual(replay);

    const overview = await ratingOverview(db, 'alice');
    expect(overview.rating).toBe(Math.round(replay.rating));
    expect(overview.ratingDeviation).toBe(Math.round(replay.deviation));
    expect(overview.games).toBe(5);
    expect(overview.wins).toBe(3);
    expect(overview.updatedAt).toBe(now + 4);
    expect(overview.skillTypes.map(skill => skill.games)).toEqual([1, 1, 1, 1, 0, 1, 0]);
    expect(overview.legacyUnclassified.games).toBe(0);
  });

  it('backfills a missing state row from the ledger', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      await db.execute({
        sql: `INSERT INTO app_rating_events
                (id, user_id, module, puzzle_rating, puzzle_deviation, score, played_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [`event-${i}`, 'alice', 'solve', 1600 - i * 150, 80, i % 2, now + i],
      });
    }
    const missing = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM app_rating_state WHERE user_id = ?',
      args: ['alice'],
    });
    expect(Number(missing.rows[0].n)).toBe(0);

    const overview = await ratingOverview(db, 'alice');
    const replay = await replayLedger(db, 'alice');
    expect(await persistedState(db, 'alice')).toEqual(replay);
    expect(overview.rating).toBe(Math.round(replay.rating));
    expect(overview.games).toBe(3);
  });

  it('backfills only recoverable legacy skill types without changing pooled state', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    await db.execute('DROP TABLE app_rating_events');
    await db.execute(`CREATE TABLE app_rating_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      module TEXT NOT NULL,
      puzzle_rating INTEGER NOT NULL,
      puzzle_deviation REAL NOT NULL DEFAULT 0,
      score INTEGER NOT NULL,
      played_at BIGINT NOT NULL
    )`);

    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO daily_plan_attempts
              (id, user_id, plan_date, puzzle_id, kind, started_at, duration_ms, result, moves_played)
            VALUES ('daily-blind', 'alice', '2026-01-01', 'p1', 'blind', ?, 10, 'solved', 1)`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO solve_sessions (id, user_id, selection, mode, created_at)
            VALUES ('session-1', 'alice', 'random', 'normal', ?)`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO solve_session_items (session_id, position, kind, puzzle_id)
            VALUES ('session-1', 0, 'calculation', 'p2')`,
    });
    await db.execute({
      sql: `INSERT INTO solve_attempts
              (id, session_id, user_id, puzzle_id, started_at, duration_ms, result)
            VALUES ('solve-calculation', 'session-1', 'alice', 'p2', ?, 10, 'failed')`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO sets
              (id, user_id, name, themes, rating_min, rating_max, puzzle_count, repetitions, mode, created_at)
            VALUES ('set-1', 'alice', 'set', '[]', 0, 4000, 1, 1, 'completeCalculation', ?)`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO runs (id, set_id, user_id, seed, status, started_at)
            VALUES ('run-1', 'set-1', 'alice', 'seed', 'finished', ?)`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO attempts (id, run_id, puzzle_id, round, started_at, duration_ms, result)
            VALUES ('woodpecker-calculation', 'run-1', 'p3', 0, ?, 10, 'solved')`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO review_attempts (id, user_id, puzzle_id, started_at, duration_ms, result)
            VALUES ('review-normal', 'alice', 'p4', ?, 10, 'solved')`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO hanging_runs (id, user_id, mode, status, started_at)
            VALUES ('hanging-run', 'alice', 'untimed', 'finished', ?)`,
      args: [now],
    });
    await db.execute({
      sql: `INSERT INTO hanging_exercises
              (id, run_id, position, type, fen, payload, answer, served_at)
            VALUES ('hanging-loose', 'hanging-run', 0, 'loosePieces', 'fen', '{}', '{}', ?)`,
      args: [now],
    });

    const legacyEvents: [string, RatingModule][] = [
      ['daily-blind', 'dailyPlan'],
      ['solve-calculation', 'solve'],
      ['woodpecker-calculation', 'woodpecker'],
      ['review-normal', 'review'],
      ['hanging-loose', 'hanging'],
      ['orphan-event', 'solve'],
    ];
    for (let i = 0; i < legacyEvents.length; i++) {
      const [id, module] = legacyEvents[i]!;
      await db.execute({
        sql: `INSERT INTO app_rating_events
                (id, user_id, module, puzzle_rating, puzzle_deviation, score, played_at)
              VALUES (?, 'alice', ?, ?, 60, ?, ?)`,
        args: [id, module, 1400 + i * 100, i % 2, now + i],
      });
    }

    const pooled = await replayLedger(db, 'alice');
    const moduleTallies: Record<RatingModule, { games: number; wins: number }> = {
      dailyPlan: { games: 1, wins: 0 },
      solve: { games: 2, wins: 2 },
      woodpecker: { games: 1, wins: 0 },
      review: { games: 1, wins: 1 },
      hanging: { games: 1, wins: 0 },
      attackedPieces: { games: 0, wins: 0 },
    };
    await db.execute({
      sql: `INSERT INTO app_rating_state
              (user_id, rating, deviation, volatility, games, wins, modules, last_event_id, updated_at)
            VALUES ('alice', ?, ?, ?, ?, ?, ?, 'orphan-event', ?)`,
      args: [
        pooled.rating,
        pooled.deviation,
        pooled.volatility,
        pooled.games,
        pooled.wins,
        JSON.stringify(moduleTallies),
        now + legacyEvents.length - 1,
      ],
    });
    const before = await db.execute('SELECT * FROM app_rating_state WHERE user_id = ?', ['alice']);

    await migrate(db);
    const events = await db.execute({
      sql: 'SELECT id, skill_type FROM app_rating_events WHERE user_id = ? ORDER BY played_at, id',
      args: ['alice'],
    });
    expect(events.rows.map(row => [String(row.id), String(row.skill_type)])).toEqual([
      ['daily-blind', 'blindTactics'],
      ['solve-calculation', 'fullCalculation'],
      ['woodpecker-calculation', 'fullCalculation'],
      ['review-normal', 'normalTactics'],
      ['hanging-loose', 'undefendedPieces'],
      ['orphan-event', 'unclassified'],
    ]);

    const overview = await ratingOverview(db, 'alice');
    const after = await db.execute('SELECT * FROM app_rating_state WHERE user_id = ?', ['alice']);
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(overview.games).toBe(pooled.games);
    expect(overview.legacyUnclassified).toEqual({ games: 1, wins: 1, losses: 0 });
    expect(overview.skillTypes.map(skill => skill.games)).toEqual([1, 2, 1, 0, 0, 1, 0]);

    await migrate(db);
    const rerun = await db.execute({
      sql: 'SELECT id, skill_type FROM app_rating_events WHERE user_id = ? ORDER BY played_at, id',
      args: ['alice'],
    });
    expect(rerun.rows).toEqual(events.rows);
    expect((await db.execute('SELECT * FROM app_rating_state WHERE user_id = ?', ['alice'])).rows[0]).toEqual(
      before.rows[0],
    );
  });

  it('repairs concurrent event updates by replaying each ledger once and isolates users', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    await insertUser(db, 'bob');
    const now = Date.now();
    const [aliceA, aliceB] = await Promise.all([
      ratingEventStatements(
        db,
        'alice-a',
        'alice',
        'solve',
        'normalTactics',
        ratingEventKey('solve', 'alice', 'alice-a'),
        1600,
        40,
        true,
        now,
      ),
      ratingEventStatements(
        db,
        'alice-b',
        'alice',
        'solve',
        'normalTactics',
        ratingEventKey('solve', 'alice', 'alice-b'),
        1700,
        50,
        false,
        now + 1,
      ),
    ]);
    await Promise.all([db.batch(aliceA, 'write'), db.batch(aliceB, 'write')]);
    await db.batch(
      await ratingEventStatements(
        db,
        'bob-a',
        'bob',
        'solve',
        'normalTactics',
        ratingEventKey('solve', 'bob', 'bob-a'),
        2500,
        10,
        true,
        now,
      ),
      'write',
    );

    const aliceOverview = await ratingOverview(db, 'alice');
    const bobOverview = await ratingOverview(db, 'bob');
    expect(aliceOverview.games).toBe(2);
    expect(aliceOverview.skillTypes[0]?.games).toBe(2);
    expect(await persistedState(db, 'alice')).toEqual(await replayLedger(db, 'alice'));
    expect(bobOverview.games).toBe(1);
    expect(bobOverview.skillTypes[0]?.games).toBe(1);
    expect(aliceOverview.skillTypes[0]?.games).toBe(2);
  });

  it('does not apply a duplicated rating event twice', async () => {
    const db = await createTestDb();
    await insertUser(db, 'alice');
    const now = Date.now();
    const first = await ratingEventStatements(
      db,
      'event-0',
      'alice',
      'solve',
      'normalTactics',
      ratingEventKey('solve', 'alice', 'event-0'),
      1800,
      60,
      true,
      now,
    );
    await db.batch(first, 'write');
    const duplicate = await ratingEventStatements(
      db,
      'event-0',
      'alice',
      'solve',
      'normalTactics',
      ratingEventKey('solve', 'alice', 'event-0'),
      1800,
      60,
      true,
      now,
    );
    await db.batch(duplicate, 'write');
    const retriedWithNewAttemptId = await ratingEventStatements(
      db,
      'event-retry',
      'alice',
      'solve',
      'normalTactics',
      ratingEventKey('solve', 'alice', 'event-0'),
      1800,
      60,
      true,
      now,
    );
    await db.batch(retriedWithNewAttemptId, 'write');

    const state = await persistedState(db, 'alice');
    expect(state.games).toBe(1);
    expect(state).toEqual(await replayLedger(db, 'alice'));
    const overview = await ratingOverview(db, 'alice');
    expect(overview.skillTypes[0]?.games).toBe(1);
    expect(overview.skillTypes.slice(1).every(skill => skill.games === 0)).toBe(true);
    const events = await db.execute('SELECT COUNT(*) AS n FROM app_rating_events WHERE user_id = ?', [
      'alice',
    ]);
    expect(Number(events.rows[0].n)).toBe(1);
  });
});
