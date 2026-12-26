import { Hono } from 'hono';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Row } from './db.ts';
import type { Db } from './db.ts';
import { requireUser, type Env } from './middleware.ts';
import { RATING_SKILL_TYPES } from '../shared/rating.ts';
import type {
  AppRatingOverview,
  RatingModule,
  RatingModuleSummary,
  RatingSkillSummary,
  RatingSkillType,
  RatingTrendOverview,
  RatingTrendSummary,
  RatingUnclassifiedSummary,
} from '../shared/rating.ts';

const DEFAULT_RATING = 1500;
const DEFAULT_DEVIATION = 350;
const DEFAULT_VOLATILITY = 0.06;
const SCALE = 173.7178;
const TAU = 0.5;
const EPSILON = 0.000001;
const MIN_COMPARISON_ATTEMPTS = 10;
const MAX_COMPARISON_DEVIATION = 100;
const PERFORMANCE_CACHE_TTL_MS = 5 * 60 * 1000;
const PERFORMANCE_LOCK_TTL_MS = 2 * 60 * 1000;
const PERFORMANCE_LOCK_RENEW_INTERVAL_MS = 30 * 1000;
const PERFORMANCE_LOCK_POLL_MS = 250;
const RATING_OVERVIEW_RATE_WINDOW_MS = 60 * 1000;
const RATING_OVERVIEW_RATE_LIMIT = 30;
const MODULES: RatingModule[] = ['dailyPlan', 'solve', 'woodpecker', 'review', 'hanging', 'attackedPieces'];

export const skillTypeForDailyPlanKind = (kind: string): RatingSkillType | undefined => {
  switch (kind) {
    case 'rating':
    case 'review':
      return 'normalTactics';
    case 'calculation':
      return 'fullCalculation';
    case 'blind':
      return 'blindTactics';
    default:
      return undefined;
  }
};

export const skillTypeForSolveKind = (kind: string): RatingSkillType | undefined =>
  kind === 'normal' ? 'normalTactics' : kind === 'calculation' ? 'fullCalculation' : undefined;

export const skillTypeForWoodpeckerMode = (mode: string): RatingSkillType | undefined =>
  mode === 'normal' ? 'normalTactics' : mode === 'completeCalculation' ? 'fullCalculation' : undefined;

export const skillTypeForHangingType = (type: string): RatingSkillType | undefined =>
  type === 'oneMoveBlunder'
    ? 'hangingAfterMove'
    : type === 'variationBlunder'
      ? 'hangingAfterVariation'
      : type === 'loosePieces'
        ? 'undefendedPieces'
        : undefined;

/** A stable, private key for idempotently recording one logical training result. */
export const ratingEventKey = (scope: string, userId: string, sourceId: string): string =>
  createHash('sha256').update(`${scope}\0${userId}\0${sourceId}`).digest('hex');

export interface GlickoState {
  rating: number;
  deviation: number;
  volatility: number;
}

export interface GlickoOpponent {
  rating: number;
  deviation: number;
  score: 0 | 1;
}

export const initialGlickoState = (): GlickoState => ({
  rating: DEFAULT_RATING,
  deviation: DEFAULT_DEVIATION,
  volatility: DEFAULT_VOLATILITY,
});

const g = (deviation: number): number => 1 / Math.sqrt(1 + (3 * deviation ** 2) / Math.PI ** 2);

const volatilityFunction = (x: number, delta: number, phi: number, variance: number, a: number): number => {
  const expX = Math.exp(x);
  const denominator = phi ** 2 + variance + expX;
  return (expX * (delta ** 2 - phi ** 2 - variance - expX)) / (2 * denominator ** 2) - (x - a) / TAU ** 2;
};

const nextVolatility = (phi: number, sigma: number, delta: number, variance: number): number => {
  const a = Math.log(sigma ** 2);
  let lower = a;
  let upper: number;
  if (delta ** 2 > phi ** 2 + variance) {
    upper = Math.log(delta ** 2 - phi ** 2 - variance);
  } else {
    let k = 1;
    while (volatilityFunction(a - k * TAU, delta, phi, variance, a) >= 0 && k < 100) k++;
    upper = a - k * TAU;
  }

  let lowerValue = volatilityFunction(lower, delta, phi, variance, a);
  let upperValue = volatilityFunction(upper, delta, phi, variance, a);
  for (let i = 0; i < 100 && Math.abs(upper - lower) > EPSILON; i++) {
    const candidate = lower + ((lower - upper) * lowerValue) / (upperValue - lowerValue);
    const candidateValue = volatilityFunction(candidate, delta, phi, variance, a);
    if (candidateValue * upperValue <= 0) {
      lower = upper;
      lowerValue = upperValue;
    } else {
      lowerValue /= 2;
    }
    upper = candidate;
    upperValue = candidateValue;
  }
  return Math.exp(lower / 2);
};

/** Apply one Lichess-style Glicko-2 rating period against a puzzle opponent. */
export const updateGlicko2 = (state: GlickoState, opponent: GlickoOpponent): GlickoState => {
  const mu = (state.rating - DEFAULT_RATING) / SCALE;
  const phi = state.deviation / SCALE;
  const opponentMu = (opponent.rating - DEFAULT_RATING) / SCALE;
  const opponentPhi = opponent.deviation / SCALE;
  const weight = g(opponentPhi);
  const expected = 1 / (1 + Math.exp(-weight * (mu - opponentMu)));
  const variance = 1 / (weight ** 2 * expected * (1 - expected));
  const delta = variance * weight * (opponent.score - expected);
  const volatility = nextVolatility(phi, state.volatility, delta, variance);
  const preRatingDeviation = Math.sqrt(phi ** 2 + volatility ** 2);
  const newPhi = 1 / Math.sqrt(1 / preRatingDeviation ** 2 + 1 / variance);
  const newMu = mu + newPhi ** 2 * weight * (opponent.score - expected);
  return {
    rating: newMu * SCALE + DEFAULT_RATING,
    deviation: newPhi * SCALE,
    volatility,
  };
};

const toNumber = (row: Row, key: string, fallback = 0): number => {
  const value = Number(row[key]);
  return Number.isFinite(value) ? value : fallback;
};

interface ModuleTally {
  games: number;
  wins: number;
}

// The materialized result of replaying app_rating_events. The ledger stays the
// audit source; this row is the running state so the overview is O(1).
export interface RatingState {
  rating: number;
  deviation: number;
  volatility: number;
  games: number;
  wins: number;
  modules: Record<RatingModule, ModuleTally>;
  lastEventId: string | null;
  updatedAt?: number;
}

interface RatingEvent {
  id: string;
  module: RatingModule;
  skillType: RatingSkillType | 'unclassified';
  puzzleRating: number;
  puzzleDeviation: number;
  score: 0 | 1;
  playedAt: number;
}

interface SkillRatingState extends GlickoState {
  games: number;
  wins: number;
  lastEventId: string | null;
  updatedAt?: number;
}

interface PerformanceAggregate {
  games: number;
  wins: number;
  responseTimes: number[];
}

export type RatingStatement = { sql: string; args: (string | number | null)[] };

const emptyModuleTallies = (): Record<RatingModule, ModuleTally> => {
  const modules = {} as Record<RatingModule, ModuleTally>;
  for (const module of MODULES) modules[module] = { games: 0, wins: 0 };
  return modules;
};

export const initialRatingState = (): RatingState => ({
  ...initialGlickoState(),
  games: 0,
  wins: 0,
  modules: emptyModuleTallies(),
  lastEventId: null,
});

const initialSkillRatingState = (): SkillRatingState => ({
  ...initialGlickoState(),
  games: 0,
  wins: 0,
  lastEventId: null,
});

const applyRatingEvent = (state: RatingState, event: RatingEvent): RatingState => {
  const glicko = updateGlicko2(state, {
    rating: event.puzzleRating,
    deviation: event.puzzleDeviation,
    score: event.score,
  });
  const tally = state.modules[event.module] ?? { games: 0, wins: 0 };
  return {
    ...glicko,
    games: state.games + 1,
    wins: state.wins + event.score,
    modules: {
      ...state.modules,
      [event.module]: { games: tally.games + 1, wins: tally.wins + event.score },
    },
    lastEventId: event.id,
    updatedAt: event.playedAt,
  };
};

const rowToEvent = (row: Row): RatingEvent => ({
  id: String(row.id),
  module: String(row.module) as RatingModule,
  skillType: String(row.skill_type ?? 'unclassified') as RatingSkillType | 'unclassified',
  puzzleRating: toNumber(row, 'puzzle_rating', DEFAULT_RATING),
  puzzleDeviation: toNumber(row, 'puzzle_deviation'),
  score: toNumber(row, 'score') >= 0.5 ? 1 : 0,
  playedAt: toNumber(row, 'played_at'),
});

const emptyPerformanceAggregate = (): PerformanceAggregate => ({ games: 0, wins: 0, responseTimes: [] });

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!);
};

const trend = (
  periodDays: 30 | 90 | null,
  startRating: number,
  currentRating: number,
  ratedAttempts: number,
): RatingTrendSummary => {
  const roundedStart = Math.round(startRating);
  const roundedCurrent = Math.round(currentRating);
  return {
    periodDays,
    startRating: roundedStart,
    currentRating: roundedCurrent,
    ratingChange: roundedCurrent - roundedStart,
    ratedAttempts,
  };
};

/** Replays rated results only to calculate historical rating movement. */
const ratingTrends = async (
  rows: Row[],
  now: number,
  renewLease: () => Promise<void>,
): Promise<RatingTrendOverview> => {
  const periods = [{ cutoff: now - 30 * 24 * 60 * 60 * 1000 }, { cutoff: now - 90 * 24 * 60 * 60 * 1000 }];
  let state = initialGlickoState();
  let allTimeAttempts = 0;
  const starts: (number | undefined)[] = [undefined, undefined];
  const attempts = [0, 0];

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!;
    const event = rowToEvent(row);
    for (let index = 0; index < periods.length; index++) {
      if (event.playedAt >= periods[index]!.cutoff) {
        starts[index] ??= state.rating;
        attempts[index] = attempts[index]! + 1;
      }
    }
    state = updateGlicko2(state, {
      rating: event.puzzleRating,
      deviation: event.puzzleDeviation,
      score: event.score,
    });
    allTimeAttempts++;
    if ((rowIndex + 1) % 256 === 0) {
      // Yield so the lease heartbeat can renew while replaying large histories.
      await yieldToEventLoop();
      await renewLease();
    }
  }

  return {
    days30: trend(30, starts[0] ?? state.rating, state.rating, attempts[0]!),
    days90: trend(90, starts[1] ?? state.rating, state.rating, attempts[1]!),
    allTime: trend(null, DEFAULT_RATING, state.rating, allTimeAttempts),
  };
};

const skillRatingTrends = (
  rows: Row[],
  skillType: RatingSkillType,
  now: number,
  renewLease: () => Promise<void>,
): Promise<RatingTrendOverview> =>
  ratingTrends(
    rows.filter(row => String(row.skill_type) === skillType),
    now,
    renewLease,
  );

const ratingPerformanceRows = async (db: Db, userId: string): Promise<Row[]> => {
  const result = await db.execute({
    sql: `SELECT e.id, e.module, e.skill_type, e.puzzle_rating, e.puzzle_deviation, e.score, e.played_at,
            CASE e.module
              WHEN 'dailyPlan' THEN COALESCE(
                (SELECT a.duration_ms FROM daily_plan_attempts a
                 WHERE a.id = e.id AND a.user_id = e.user_id),
                (SELECT a.duration_ms FROM review_attempts a
                 WHERE a.id = e.id AND a.user_id = e.user_id)
              )
              WHEN 'solve' THEN
                (SELECT a.duration_ms FROM solve_attempts a
                 WHERE a.id = e.id AND a.user_id = e.user_id)
              WHEN 'woodpecker' THEN
                (SELECT a.duration_ms FROM attempts a
                 JOIN runs r ON r.id = a.run_id AND r.user_id = e.user_id
                 JOIN sets s ON s.id = r.set_id AND s.user_id = e.user_id
                 WHERE a.id = e.id)
              WHEN 'review' THEN
                (SELECT a.duration_ms FROM review_attempts a
                 WHERE a.id = e.id AND a.user_id = e.user_id)
              ELSE NULL
            END AS response_time_ms
          FROM app_rating_events e
          WHERE e.user_id = ?
          ORDER BY e.played_at, e.id`,
    args: [userId],
  });
  return result.rows;
};

const performanceSummary = (
  aggregate: PerformanceAggregate,
  ratingDeviation: number,
  trends: RatingTrendOverview,
) => {
  const comparisonEligible =
    aggregate.games >= MIN_COMPARISON_ATTEMPTS && ratingDeviation <= MAX_COMPARISON_DEVIATION;
  return {
    attempts: aggregate.games,
    sampleSize: aggregate.games,
    firstTrySolveRate: aggregate.games ? aggregate.wins / aggregate.games : null,
    medianResponseTimeMs: median(aggregate.responseTimes),
    responseTimeSampleSize: aggregate.responseTimes.length,
    provisional: !comparisonEligible,
    comparisonEligible,
    trends,
  };
};

type PerformanceSummary = ReturnType<typeof performanceSummary>;

interface RatingPerformanceOverview {
  overall: PerformanceSummary;
  skills: Record<RatingSkillType, PerformanceSummary>;
}

const performanceOverviewInflight = new WeakMap<
  Db,
  Map<string, Map<string, Promise<RatingPerformanceOverview>>>
>();

const loadPerformanceCache = async (
  db: Db,
  userId: string,
  state: RatingState,
  now: number,
): Promise<RatingPerformanceOverview | null> => {
  const result = await db.execute({
    sql: `SELECT games, last_event_id, computed_at, summary_json
          FROM app_rating_performance_cache WHERE user_id = ?`,
    args: [userId],
  });
  const row = result.rows[0];
  if (!row) return null;
  const cachedGames = toNumber(row, 'games', -1);
  const cachedLastEventId = row.last_event_id == null ? null : String(row.last_event_id);
  const computedAt = toNumber(row, 'computed_at', -1);
  if (
    cachedGames !== state.games ||
    cachedLastEventId !== state.lastEventId ||
    computedAt > now ||
    now - computedAt >= PERFORMANCE_CACHE_TTL_MS
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(String(row.summary_json));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const skills = record.skills;
    if (
      !('overall' in record) ||
      typeof skills !== 'object' ||
      skills === null ||
      !RATING_SKILL_TYPES.every(skillType => skillType in skills)
    ) {
      return null;
    }
    return record as unknown as RatingPerformanceOverview;
  } catch {
    return null;
  }
};

const savePerformanceCache = async (
  db: Db,
  userId: string,
  state: RatingState,
  now: number,
  summary: RatingPerformanceOverview,
  lockToken: string,
): Promise<boolean> => {
  const result = await db.execute({
    sql: `WITH lock AS (
            UPDATE app_rating_performance_locks
            SET expires_at = ?
            WHERE user_id = ? AND lock_token = ? AND expires_at > ?
            RETURNING user_id
          )
          INSERT INTO app_rating_performance_cache
            (user_id, games, last_event_id, computed_at, summary_json)
          SELECT ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM lock)
          ON CONFLICT(user_id) DO UPDATE SET
            games = excluded.games,
            last_event_id = excluded.last_event_id,
            computed_at = excluded.computed_at,
            summary_json = excluded.summary_json`,
    args: [
      now + PERFORMANCE_LOCK_TTL_MS,
      userId,
      lockToken,
      now,
      userId,
      state.games,
      state.lastEventId,
      now,
      JSON.stringify(summary),
    ],
  });
  return result.rowsAffected === 1;
};

const acquirePerformanceLock = async (
  db: Db,
  userId: string,
  lockToken: string,
  now: number,
): Promise<boolean> => {
  const result = await db.execute({
    sql: `INSERT INTO app_rating_performance_locks (user_id, lock_token, expires_at)
          VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            lock_token = excluded.lock_token,
            expires_at = excluded.expires_at
          WHERE app_rating_performance_locks.expires_at <= ?`,
    args: [userId, lockToken, now + PERFORMANCE_LOCK_TTL_MS, now],
  });
  return result.rowsAffected === 1;
};

const renewPerformanceLock = async (
  db: Db,
  userId: string,
  lockToken: string,
  now: number,
): Promise<boolean> => {
  const result = await db.execute({
    sql: `UPDATE app_rating_performance_locks
          SET expires_at = ?
          WHERE user_id = ? AND lock_token = ? AND expires_at > ?`,
    args: [now + PERFORMANCE_LOCK_TTL_MS, userId, lockToken, now],
  });
  return result.rowsAffected === 1;
};

const releasePerformanceLock = async (db: Db, userId: string, lockToken: string): Promise<void> => {
  await db.execute({
    sql: 'DELETE FROM app_rating_performance_locks WHERE user_id = ? AND lock_token = ?',
    args: [userId, lockToken],
  });
};

const waitForPerformanceLock = (): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, PERFORMANCE_LOCK_POLL_MS));

const calculatePerformanceOverview = async (
  rows: Row[],
  state: RatingState,
  skillStates: SkillRatingState[],
  now: number,
  renewLease: () => Promise<void>,
): Promise<RatingPerformanceOverview> => {
  const overall = emptyPerformanceAggregate();
  const skills = new Map<RatingSkillType, PerformanceAggregate>(
    RATING_SKILL_TYPES.map(skillType => [skillType, emptyPerformanceAggregate()]),
  );
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!;
    const score = toNumber(row, 'score') >= 0.5 ? 1 : 0;
    overall.games++;
    overall.wins += score;
    const skillType = String(row.skill_type) as RatingSkillType;
    const skillAggregate = skills.get(skillType);
    if (skillAggregate) {
      skillAggregate.games++;
      skillAggregate.wins += score;
    }
    if (row.response_time_ms != null) {
      const duration = Number(row.response_time_ms);
      if (Number.isFinite(duration) && duration > 0) {
        overall.responseTimes.push(duration);
        skillAggregate?.responseTimes.push(duration);
      }
    }
    if ((rowIndex + 1) % 512 === 0) {
      await yieldToEventLoop();
      await renewLease();
    }
  }

  const perSkill = {} as Record<RatingSkillType, PerformanceSummary>;
  for (const [index, skillType] of RATING_SKILL_TYPES.entries()) {
    perSkill[skillType] = performanceSummary(
      skills.get(skillType)!,
      skillStates[index]!.deviation,
      await skillRatingTrends(rows, skillType, now, renewLease),
    );
  }
  return {
    overall: performanceSummary(overall, state.deviation, await ratingTrends(rows, now, renewLease)),
    skills: perSkill,
  };
};

const loadOrCalculatePerformanceOverview = async (
  db: Db,
  userId: string,
  state: RatingState,
  skillStates: SkillRatingState[],
  now: number,
): Promise<RatingPerformanceOverview> => {
  const startedAt = Date.now();
  const cacheNow = () => now + (Date.now() - startedAt);
  const inflightKey = ((db as unknown as { $client?: object }).$client ?? db) as Db;
  let userRequests = performanceOverviewInflight.get(inflightKey);
  if (!userRequests) {
    userRequests = new Map();
    performanceOverviewInflight.set(inflightKey, userRequests);
  }
  let stateRequests = userRequests.get(userId);
  if (!stateRequests) {
    stateRequests = new Map();
    userRequests.set(userId, stateRequests);
  }
  const stateKey = JSON.stringify([state.games, state.lastEventId]);
  const existing = stateRequests.get(stateKey);
  if (existing) return existing;

  const pending = (async () => {
    for (;;) {
      const cached = await loadPerformanceCache(db, userId, state, cacheNow());
      if (cached) return cached;

      const lockToken = randomUUID();
      if (!(await acquirePerformanceLock(db, userId, lockToken, cacheNow()))) {
        await waitForPerformanceLock();
        continue;
      }

      try {
        const freshCache = await loadPerformanceCache(db, userId, state, cacheNow());
        if (freshCache) return freshCache;

        let lastRenewedAt = Date.now();
        let renewalFailure: unknown;
        let renewalPromise: Promise<void> | undefined;
        const renewLease = (): Promise<void> => {
          if (renewalPromise) return renewalPromise;
          renewalPromise = renewPerformanceLock(db, userId, lockToken, Date.now())
            .then(renewed => {
              if (!renewed) throw new Error('Rating performance cache lease was lost');
              lastRenewedAt = Date.now();
            })
            .catch(error => {
              renewalFailure = error;
              throw error;
            })
            .finally(() => {
              renewalPromise = undefined;
            });
          return renewalPromise;
        };
        const renewLeaseIfNeeded = async (): Promise<void> => {
          if (renewalPromise) await renewalPromise;
          if (renewalFailure) throw renewalFailure;
          if (Date.now() - lastRenewedAt >= PERFORMANCE_LOCK_RENEW_INTERVAL_MS) await renewLease();
        };
        const heartbeat = setInterval(() => {
          if (
            !renewalPromise &&
            !renewalFailure &&
            Date.now() - lastRenewedAt >= PERFORMANCE_LOCK_RENEW_INTERVAL_MS
          ) {
            void renewLease().catch(() => undefined);
          }
        }, PERFORMANCE_LOCK_RENEW_INTERVAL_MS);

        try {
          const rows = await ratingPerformanceRows(db, userId);
          await renewLeaseIfNeeded();
          const calculatedAt = cacheNow();
          const performance = await calculatePerformanceOverview(
            rows,
            state,
            skillStates,
            calculatedAt,
            renewLeaseIfNeeded,
          );
          await renewLeaseIfNeeded();
          const saved = await savePerformanceCache(db, userId, state, cacheNow(), performance, lockToken);
          if (!saved) {
            return (await loadPerformanceCache(db, userId, state, cacheNow())) ?? performance;
          }
          return performance;
        } finally {
          clearInterval(heartbeat);
          if (renewalPromise) await renewalPromise.catch(() => undefined);
        }
      } finally {
        await releasePerformanceLock(db, userId, lockToken);
      }
    }
  })();
  stateRequests.set(stateKey, pending);

  try {
    return await pending;
  } finally {
    if (stateRequests.get(stateKey) === pending) stateRequests.delete(stateKey);
    if (stateRequests.size === 0) userRequests.delete(userId);
    if (userRequests.size === 0) performanceOverviewInflight.delete(db);
  }
};

const applySkillRatingEvent = (state: SkillRatingState, event: RatingEvent): SkillRatingState => ({
  ...updateGlicko2(state, {
    rating: event.puzzleRating,
    deviation: event.puzzleDeviation,
    score: event.score,
  }),
  games: state.games + 1,
  wins: state.wins + event.score,
  lastEventId: event.id,
  updatedAt: event.playedAt,
});

const loadRatingState = async (db: Db, userId: string): Promise<RatingState | null> => {
  const res = await db.execute({
    sql: 'SELECT * FROM app_rating_state WHERE user_id = ?',
    args: [userId],
  });
  const row = res.rows[0];
  if (!row) return null;
  let saved: Partial<Record<RatingModule, ModuleTally>> = {};
  try {
    saved = JSON.parse(String(row.modules)) as Partial<Record<RatingModule, ModuleTally>>;
  } catch {
    saved = {};
  }
  const modules = emptyModuleTallies();
  for (const module of MODULES) {
    const tally = saved[module];
    if (tally) modules[module] = { games: Number(tally.games) || 0, wins: Number(tally.wins) || 0 };
  }
  return {
    rating: toNumber(row, 'rating', DEFAULT_RATING),
    deviation: toNumber(row, 'deviation', DEFAULT_DEVIATION),
    volatility: toNumber(row, 'volatility', DEFAULT_VOLATILITY),
    games: toNumber(row, 'games'),
    wins: toNumber(row, 'wins'),
    modules,
    lastEventId: row.last_event_id == null ? null : String(row.last_event_id),
    ...(row.updated_at == null ? {} : { updatedAt: toNumber(row, 'updated_at') }),
  };
};

// The state is current when it has seen every ledger row and its last event is
// the newest one in replay order (played_at, id). An out-of-order insert makes
// the second check fail, so the state is rebuilt rather than trusted.
const ratingStateIsCurrent = async (db: Db, userId: string, state: RatingState): Promise<boolean> => {
  const res = await db.execute({
    sql: `SELECT
            (SELECT COUNT(*) FROM app_rating_events WHERE user_id = ?) AS total,
            (SELECT id FROM app_rating_events WHERE user_id = ?
              ORDER BY played_at DESC, id DESC LIMIT 1) AS latest_id`,
    args: [userId, userId],
  });
  const row = res.rows[0];
  if (!row) return false;
  const latestId = row.latest_id == null ? null : String(row.latest_id);
  return toNumber(row, 'total') === state.games && latestId === state.lastEventId;
};

const replayRatingState = async (db: Db, userId: string): Promise<RatingState> => {
  const res = await db.execute({
    sql: `SELECT id, module, puzzle_rating, puzzle_deviation, score, played_at
          FROM app_rating_events WHERE user_id = ? ORDER BY played_at, id`,
    args: [userId],
  });
  let state = initialRatingState();
  for (const row of res.rows) state = applyRatingEvent(state, rowToEvent(row));
  return state;
};

const ratingStateStatement = (userId: string, state: RatingState): RatingStatement => ({
  sql: `INSERT INTO app_rating_state
          (user_id, rating, deviation, volatility, games, wins, modules, last_event_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          rating = excluded.rating,
          deviation = excluded.deviation,
          volatility = excluded.volatility,
          games = excluded.games,
          wins = excluded.wins,
          modules = excluded.modules,
          last_event_id = excluded.last_event_id,
          updated_at = excluded.updated_at`,
  args: [
    userId,
    state.rating,
    state.deviation,
    state.volatility,
    state.games,
    state.wins,
    JSON.stringify(state.modules),
    state.lastEventId,
    state.updatedAt ?? null,
  ],
});

const loadSkillRatingState = async (
  db: Db,
  userId: string,
  skillType: RatingSkillType,
): Promise<SkillRatingState | null> => {
  const res = await db.execute({
    sql: 'SELECT * FROM app_rating_skill_state WHERE user_id = ? AND skill_type = ?',
    args: [userId, skillType],
  });
  const row = res.rows[0];
  if (!row) return null;
  return {
    rating: toNumber(row, 'rating', DEFAULT_RATING),
    deviation: toNumber(row, 'deviation', DEFAULT_DEVIATION),
    volatility: toNumber(row, 'volatility', DEFAULT_VOLATILITY),
    games: toNumber(row, 'games'),
    wins: toNumber(row, 'wins'),
    lastEventId: row.last_event_id == null ? null : String(row.last_event_id),
    ...(row.updated_at == null ? {} : { updatedAt: toNumber(row, 'updated_at') }),
  };
};

const replaySkillRatingState = async (
  db: Db,
  userId: string,
  skillType: RatingSkillType,
): Promise<SkillRatingState> => {
  const res = await db.execute({
    sql: `SELECT id, module, skill_type, puzzle_rating, puzzle_deviation, score, played_at
          FROM app_rating_events
          WHERE user_id = ? AND skill_type = ?
          ORDER BY played_at, id`,
    args: [userId, skillType],
  });
  let state = initialSkillRatingState();
  for (const row of res.rows) state = applySkillRatingEvent(state, rowToEvent(row));
  return state;
};

const skillRatingStateIsCurrent = async (
  db: Db,
  userId: string,
  skillType: RatingSkillType,
  state: SkillRatingState,
): Promise<boolean> => {
  const res = await db.execute({
    sql: `SELECT
            (SELECT COUNT(*) FROM app_rating_events WHERE user_id = ? AND skill_type = ?) AS total,
            (SELECT id FROM app_rating_events WHERE user_id = ? AND skill_type = ?
              ORDER BY played_at DESC, id DESC LIMIT 1) AS latest_id`,
    args: [userId, skillType, userId, skillType],
  });
  const row = res.rows[0];
  if (!row) return false;
  const latestId = row.latest_id == null ? null : String(row.latest_id);
  return toNumber(row, 'total') === state.games && latestId === state.lastEventId;
};

const skillRatingStateStatement = (
  userId: string,
  skillType: RatingSkillType,
  state: SkillRatingState,
): RatingStatement => ({
  sql: `INSERT INTO app_rating_skill_state
          (user_id, skill_type, rating, deviation, volatility, games, wins, last_event_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, skill_type) DO UPDATE SET
          rating = excluded.rating,
          deviation = excluded.deviation,
          volatility = excluded.volatility,
          games = excluded.games,
          wins = excluded.wins,
          last_event_id = excluded.last_event_id,
          updated_at = excluded.updated_at`,
  args: [
    userId,
    skillType,
    state.rating,
    state.deviation,
    state.volatility,
    state.games,
    state.wins,
    state.lastEventId,
    state.updatedAt ?? null,
  ],
});

const syncSkillRatingState = async (
  db: Db,
  userId: string,
  skillType: RatingSkillType,
): Promise<SkillRatingState> => {
  const stored = await loadSkillRatingState(db, userId, skillType);
  if (stored && (await skillRatingStateIsCurrent(db, userId, skillType, stored))) return stored;
  const replayed = await replaySkillRatingState(db, userId, skillType);
  await db.execute(skillRatingStateStatement(userId, skillType, replayed));
  return replayed;
};

// Lazy backfill: existing users have no state row yet, so replay once and cache
// the result. Later reads return the cached state unless the ledger moved.
export const syncRatingState = async (db: Db, userId: string): Promise<RatingState> => {
  const stored = await loadRatingState(db, userId);
  if (stored && (await ratingStateIsCurrent(db, userId, stored))) return stored;
  const replayed = await replayRatingState(db, userId);
  await db.execute(ratingStateStatement(userId, replayed));
  return replayed;
};

// The ledger insert and both materialized-state updates must stay in one
// atomic statement. The insert ignores duplicate event ids/dedupe keys; the
// pooled-state update runs only when a row was inserted, and the skill-state
// update runs only when that pooled update applied. A games mismatch leaves
// state stale for deterministic replay rather than losing an event under
// concurrent writes.
export const ratingEventStatements = async (
  db: Db,
  attemptId: string,
  userId: string,
  module: RatingModule,
  skillType: RatingSkillType,
  dedupeKey: string,
  puzzleRating: number,
  puzzleDeviation: number,
  solved: boolean,
  playedAt: number,
): Promise<RatingStatement[]> => {
  const event: RatingEvent = {
    id: attemptId,
    module,
    skillType,
    puzzleRating: Math.max(0, Math.min(4000, Math.round(puzzleRating))),
    puzzleDeviation: Math.max(0, Math.min(350, puzzleDeviation)),
    score: solved ? 1 : 0,
    playedAt,
  };
  const current = await syncRatingState(db, userId);
  const next = applyRatingEvent(current, event);
  const currentSkill = await syncSkillRatingState(db, userId, skillType);
  const nextSkill = applySkillRatingEvent(currentSkill, event);
  return [
    {
      sql: `WITH ins AS (
              INSERT INTO app_rating_events
                (id, user_id, module, dedupe_key, skill_type, puzzle_rating, puzzle_deviation, score, played_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT DO NOTHING
              RETURNING id
            ), upd AS (
              UPDATE app_rating_state
              SET rating = ?, deviation = ?, volatility = ?, games = ?, wins = ?, modules = ?,
                  last_event_id = ?, updated_at = ?
              WHERE user_id = ? AND games = ? AND EXISTS (SELECT 1 FROM ins)
              RETURNING user_id
            )
            UPDATE app_rating_skill_state
            SET rating = ?, deviation = ?, volatility = ?, games = ?, wins = ?,
                last_event_id = ?, updated_at = ?
            WHERE user_id = ? AND skill_type = ? AND games = ? AND EXISTS (SELECT 1 FROM upd)`,
      args: [
        event.id,
        userId,
        event.module,
        dedupeKey,
        event.skillType,
        event.puzzleRating,
        event.puzzleDeviation,
        event.score,
        event.playedAt,
        next.rating,
        next.deviation,
        next.volatility,
        next.games,
        next.wins,
        JSON.stringify(next.modules),
        next.lastEventId,
        next.updatedAt ?? null,
        userId,
        current.games,
        nextSkill.rating,
        nextSkill.deviation,
        nextSkill.volatility,
        nextSkill.games,
        nextSkill.wins,
        nextSkill.lastEventId,
        nextSkill.updatedAt ?? null,
        userId,
        skillType,
        currentSkill.games,
      ],
    },
  ];
};

export const ratingOverview = async (
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<AppRatingOverview> => {
  const state = await syncRatingState(db, userId);
  const skillStates = await Promise.all(
    RATING_SKILL_TYPES.map(skillType => syncSkillRatingState(db, userId, skillType)),
  );
  const performance = await loadOrCalculatePerformanceOverview(db, userId, state, skillStates, now);
  const unclassifiedRes = await db.execute({
    sql: `SELECT COUNT(*) AS games, COALESCE(SUM(score), 0) AS wins
          FROM app_rating_events WHERE user_id = ? AND skill_type = 'unclassified'`,
    args: [userId],
  });
  const unclassifiedRow = unclassifiedRes.rows[0];
  const unclassifiedGames = toNumber(unclassifiedRow ?? {}, 'games');
  const legacyUnclassified: RatingUnclassifiedSummary = {
    games: unclassifiedGames,
    wins: toNumber(unclassifiedRow ?? {}, 'wins'),
    losses: unclassifiedGames - toNumber(unclassifiedRow ?? {}, 'wins'),
  };
  const modules: RatingModuleSummary[] = MODULES.map(module => {
    const tally = state.modules[module];
    return { module, games: tally.games, wins: tally.wins, losses: tally.games - tally.wins };
  });

  const skillModuleRes = await db.execute({
    sql: `SELECT skill_type, module, COUNT(*) AS games, COALESCE(SUM(score), 0) AS wins
          FROM app_rating_events WHERE user_id = ? GROUP BY skill_type, module`,
    args: [userId],
  });
  const skillModules = new Map<string, RatingModuleSummary[]>();
  for (const row of skillModuleRes.rows) {
    const skillType = String(row.skill_type);
    const module = String(row.module) as RatingModule;
    const games = toNumber(row, 'games');
    const wins = toNumber(row, 'wins');
    const list = skillModules.get(skillType) ?? [];
    list.push({ module, games, wins, losses: games - wins });
    skillModules.set(skillType, list);
  }
  const sourceModulesFor = (skillType: string): RatingModuleSummary[] => {
    const present = skillModules.get(skillType) ?? [];
    const byModule = new Map(present.map(item => [item.module, item]));
    return MODULES.map(module => byModule.get(module) ?? { module, games: 0, wins: 0, losses: 0 });
  };

  return {
    rating: Math.round(state.rating),
    ratingDeviation: Math.round(state.deviation),
    games: state.games,
    wins: state.wins,
    losses: state.games - state.wins,
    ...performance.overall,
    modules,
    skillTypes: RATING_SKILL_TYPES.map((skillType, index): RatingSkillSummary => {
      const skill = skillStates[index]!;
      const sourceModules = sourceModulesFor(skillType);
      return {
        skillType,
        rating: Math.round(skill.rating),
        ratingDeviation: Math.round(skill.deviation),
        games: skill.games,
        wins: skill.wins,
        losses: skill.games - skill.wins,
        ...performance.skills[skillType],
        modules: sourceModules,
        sourceModules,
        byModule: sourceModules,
      };
    }),
    legacyUnclassified,
    ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }),
  };
};

export const consumeRatingOverviewRequest = async (
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds: number }> => {
  const windowStartedAt = Math.floor(now / RATING_OVERVIEW_RATE_WINDOW_MS) * RATING_OVERVIEW_RATE_WINDOW_MS;
  const result = await db.execute({
    sql: `INSERT INTO app_rating_overview_rate_limits (user_id, window_started_at, request_count)
          VALUES (?, ?, 1)
          ON CONFLICT(user_id) DO UPDATE SET
            request_count = CASE
              WHEN app_rating_overview_rate_limits.window_started_at < excluded.window_started_at THEN 1
              WHEN app_rating_overview_rate_limits.request_count < ? THEN
                app_rating_overview_rate_limits.request_count + 1
              ELSE app_rating_overview_rate_limits.request_count
            END,
            window_started_at = GREATEST(
              app_rating_overview_rate_limits.window_started_at,
              excluded.window_started_at
            )
          RETURNING request_count, window_started_at`,
    args: [userId, windowStartedAt, RATING_OVERVIEW_RATE_LIMIT + 1],
  });
  const row = result.rows[0];
  const requestCount = Number(row?.request_count ?? RATING_OVERVIEW_RATE_LIMIT + 1);
  const actualWindowStart = Number(row?.window_started_at ?? windowStartedAt);
  return {
    allowed: requestCount <= RATING_OVERVIEW_RATE_LIMIT,
    retryAfterSeconds: Math.max(
      1,
      Math.ceil((actualWindowStart + RATING_OVERVIEW_RATE_WINDOW_MS - now) / 1000),
    ),
  };
};

export const ratingRoutes = (deps: { db: Db }): Hono<Env> => {
  const app = new Hono<Env>();
  app.use('*', requireUser(deps.db));
  app.get('/overview', async c => {
    const limit = await consumeRatingOverviewRequest(deps.db, c.get('user').id);
    if (!limit.allowed) {
      c.header('Retry-After', String(limit.retryAfterSeconds));
      return c.json({ error: 'Too many requests' }, 429);
    }
    return c.json(await ratingOverview(deps.db, c.get('user').id));
  });
  return app;
};
