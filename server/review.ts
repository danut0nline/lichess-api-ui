import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { Row } from './db.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { requireUser, type Env } from './middleware.ts';
import { readJsonBody, toInt } from './internal.ts';
import { puzzlesByIds, themesForPuzzles } from './puzzles.ts';
import { parsePlayedMoves, validatePlayedMoves } from './puzzleValidation.ts';
import { flushPendingSubmissions, submissionSummary } from './submissions.ts';
import { ratingEventKey, ratingEventStatements } from './rating.ts';
import type {
  ReviewAttemptInput,
  ReviewAttemptResult,
  ReviewCard,
  ReviewNext,
  ReviewOverview,
  ReviewResult,
  ReviewStats,
} from '../shared/review.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPT_MS = 60 * 60 * 1000;
const MIN_EASE = 1.3;
const MAX_EASE = 3;
const MAX_INTERVAL_DAYS = 365;
const MAX_LISTED_CARDS = 500;

export interface ReviewState {
  ease: number;
  intervalDays: number;
  reps: number;
  lapses: number;
}

export interface ReviewSchedule extends ReviewState {
  dueAt: number;
}

// SM-2 adapted to binary puzzle outcomes: a solved puzzle advances the
// interval (1 day, 6 days, then interval Ã— ease), a failed one resets it to a
// single day and lowers the ease factor.
export function nextSchedule(state: ReviewState, result: ReviewResult, now: number): ReviewSchedule {
  if (result === 'failed') {
    return {
      ease: Math.max(MIN_EASE, state.ease - 0.2),
      intervalDays: 1,
      reps: 0,
      lapses: state.lapses + 1,
      dueAt: now + DAY_MS,
    };
  }
  const intervalDays =
    state.reps === 0
      ? 1
      : state.reps === 1
        ? 6
        : Math.min(MAX_INTERVAL_DAYS, state.intervalDays * state.ease);
  return {
    ease: Math.min(MAX_EASE, state.ease + 0.1),
    intervalDays,
    reps: state.reps + 1,
    lapses: state.lapses,
    dueAt: now + intervalDays * DAY_MS,
  };
}

export interface SqlStatement {
  sql: string;
  args: (string | number | null)[];
}

// Shared with Woodpecker and daily-plan attempts: a failed puzzle becomes due
// immediately; an existing schedule is pulled forward and receives a lapse.
export const queueFailedPuzzleStatement = (userId: string, puzzleId: string, now: number): SqlStatement => ({
  sql: `INSERT INTO review_cards (user_id, puzzle_id, due_at, interval_days, ease, reps, lapses, last_result, created_at)
        VALUES (?, ?, ?, 1, 2.5, 0, 1, 'failed', ?)
        ON CONFLICT(user_id, puzzle_id) DO UPDATE SET
          due_at = LEAST(review_cards.due_at, excluded.due_at),
          interval_days = 1,
          ease = GREATEST(1.3, review_cards.ease - 0.2),
          reps = 0,
          lapses = review_cards.lapses + 1,
          last_result = 'failed'`,
  args: [userId, puzzleId, now, now],
});

export const prepareReviewAttempt = (
  userId: string,
  card: Row,
  parsed: ReviewAttemptInput,
  now: number,
): { attemptId: string; schedule: ReviewSchedule; statements: SqlStatement[] } => {
  const schedule = nextSchedule(
    {
      ease: Number(card.ease),
      intervalDays: Number(card.interval_days),
      reps: Number(card.reps),
      lapses: Number(card.lapses),
    },
    parsed.result,
    now,
  );
  const attemptId = randomUUID();
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO review_attempts (id, user_id, puzzle_id, started_at, duration_ms, result, moves_played, failed_at_move)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        attemptId,
        userId,
        parsed.puzzleId,
        now - parsed.durationMs,
        parsed.durationMs,
        parsed.result,
        parsed.movesPlayed,
        parsed.failedAtMove ?? null,
      ],
    },
    {
      sql: `UPDATE review_cards
            SET due_at = ?, interval_days = ?, ease = ?, reps = ?, lapses = ?, last_result = ?, last_reviewed_at = ?
            WHERE user_id = ? AND puzzle_id = ?`,
      args: [
        schedule.dueAt,
        schedule.intervalDays,
        schedule.ease,
        schedule.reps,
        schedule.lapses,
        parsed.result,
        now,
        userId,
        parsed.puzzleId,
      ],
    },
    {
      // Review attempts share the submission queue with run attempts; an
      // empty run_id keeps them out of per-run scopes.
      sql: `INSERT INTO lichess_submissions (attempt_id, user_id, run_id, puzzle_id, status, updated_at)
            VALUES (?, ?, '', ?, 'pending', ?)`,
      args: [attemptId, userId, parsed.puzzleId, now],
    },
  ];
  return { attemptId, schedule, statements };
};

const medianNumber = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
};

export const computeReviewStats = async (db: Db, userId: string): Promise<ReviewStats> => {
  const now = Date.now();
  const cardsRes = await db.execute({
    sql: `SELECT puzzle_id, due_at, lapses, interval_days, last_result, last_reviewed_at, created_at
          FROM review_cards WHERE user_id = ?`,
    args: [userId],
  });
  const totalCards = cardsRes.rows.length;
  const due = cardsRes.rows.filter(row => Number(row.due_at) <= now).length;
  const overdue = cardsRes.rows.filter(row => Number(row.due_at) < now).length;
  const lapses = cardsRes.rows.reduce((sum, row) => sum + Number(row.lapses ?? 0), 0);

  const attemptsRes = await db.execute({
    sql: `SELECT puzzle_id, started_at, result, duration_ms
          FROM review_attempts WHERE user_id = ? ORDER BY started_at, id`,
    args: [userId],
  });
  const totalReviews = attemptsRes.rows.length;
  const solved = attemptsRes.rows.filter(row => String(row.result) === 'solved').length;
  const failed = totalReviews - solved;

  const byPuzzle = new Map<string, typeof attemptsRes.rows>();
  for (const row of attemptsRes.rows) {
    const puzzleId = String(row.puzzle_id);
    const rows = byPuzzle.get(puzzleId) ?? [];
    rows.push(row);
    byPuzzle.set(puzzleId, rows);
  }

  let firstTimeSuccess = 0;
  let firstTimeAttempts = 0;
  let retentionSuccess = 0;
  let retentionAttempts = 0;
  let successAfterFailure = 0;
  for (const rows of byPuzzle.values()) {
    const ordered = [...rows].sort((a, b) => Number(a.started_at) - Number(b.started_at));
    ordered.forEach((row, index) => {
      const isRetention = index > 0;
      if (isRetention) {
        retentionAttempts++;
        if (String(row.result) === 'solved') retentionSuccess++;
        const previous = ordered[index - 1];
        if (previous && String(previous.result) === 'failed' && String(row.result) === 'solved') {
          successAfterFailure++;
        }
      } else {
        firstTimeAttempts++;
        if (String(row.result) === 'solved') firstTimeSuccess++;
      }
    });
  }

  const successIntervals = cardsRes.rows
    .filter(row => String(row.last_result ?? '') === 'solved')
    .map(row => Number(row.interval_days));
  const intervalAtSuccess = medianNumber(successIntervals);

  return {
    totalCards,
    due,
    overdue,
    overdueCount: overdue,
    totalReviews,
    solved,
    failed,
    retentionRate: totalReviews ? solved / totalReviews : null,
    lapseRate: totalReviews ? lapses / totalReviews : null,
    lapses,
    successAfterFailure,
    successAfterPriorFailure: successAfterFailure,
    successAfterFailureRate: failed ? successAfterFailure / failed : null,
    intervalAtSuccess,
    medianIntervalAtSuccessDays: intervalAtSuccess,
    firstTimeSuccess,
    firstTimeSuccessRate: firstTimeAttempts ? firstTimeSuccess / firstTimeAttempts : null,
    retentionSuccess,
    retentionSuccessRate: retentionAttempts ? retentionSuccess / retentionAttempts : null,
    skillType: 'normalTactics',
    puzzleType: 'normalTactics',
    sourceModule: 'review',
  };
};

export function reviewRoutes(deps: { db: Db; config: Config; fetch: typeof fetch }): Hono<Env> {
  const { db, config, fetch: fetchImpl } = deps;
  const app = new Hono<Env>();
  app.use('*', requireUser(db));

  const countsFor = async (userId: string) => {
    const now = Date.now();
    const res = await db.execute({
      sql: `SELECT COUNT(*) AS total,
                   SUM(CASE WHEN due_at <= ? THEN 1 ELSE 0 END) AS due,
                   MIN(CASE WHEN due_at > ? THEN due_at END) AS next_due
            FROM review_cards WHERE user_id = ?`,
      args: [now, now, userId],
    });
    const row = res.rows[0];
    return {
      due: Number(row?.due ?? 0),
      total: Number(row?.total ?? 0),
      nextDueAt: row?.next_due == null ? undefined : Number(row.next_due),
    };
  };

  const mapCard = (row: Row, themes: string[]): ReviewCard => ({
    puzzleId: String(row.puzzle_id),
    rating: row.rating == null ? 0 : Number(row.rating),
    themes,
    dueAt: Number(row.due_at),
    intervalDays: Number(row.interval_days),
    ease: Number(row.ease),
    reps: Number(row.reps),
    lapses: Number(row.lapses),
    lastResult: row.last_result == null ? undefined : (String(row.last_result) as ReviewResult),
    lastReviewedAt: row.last_reviewed_at == null ? undefined : Number(row.last_reviewed_at),
  });

  app.get('/overview', async c => {
    const userId = c.get('user').id;
    const counts = await countsFor(userId);
    const res = await db.execute({
      sql: `SELECT c.*, p.rating
            FROM review_cards c LEFT JOIN puzzles p ON p.id = c.puzzle_id
            WHERE c.user_id = ?
            ORDER BY c.due_at, c.puzzle_id
            LIMIT ${MAX_LISTED_CARDS}`,
      args: [userId],
    });
    const themes = await themesForPuzzles(
      db,
      res.rows.map(row => String(row.puzzle_id)),
    );
    const stats = await computeReviewStats(db, userId);
    return c.json({
      ...counts,
      cards: res.rows.map(row => mapCard(row, themes.get(String(row.puzzle_id)) ?? [])),
      overdue: stats.overdue,
      overdueCount: stats.overdueCount,
      retentionRate: stats.retentionRate,
      lapseRate: stats.lapseRate,
      successAfterFailure: stats.successAfterFailure,
      successAfterPriorFailure: stats.successAfterPriorFailure,
      successAfterFailureRate: stats.successAfterFailureRate,
      intervalAtSuccess: stats.intervalAtSuccess,
      medianIntervalAtSuccessDays: stats.medianIntervalAtSuccessDays,
      firstTimeSuccess: stats.firstTimeSuccess,
      firstTimeSuccessRate: stats.firstTimeSuccessRate,
      retentionSuccess: stats.retentionSuccess,
      retentionSuccessRate: stats.retentionSuccessRate,
      stats,
    } satisfies ReviewOverview);
  });

  app.get('/stats', async c => c.json(await computeReviewStats(db, c.get('user').id)));

  app.get('/next', async c => {
    const userId = c.get('user').id;
    const counts = await countsFor(userId);
    const res = await db.execute({
      sql: `SELECT c.puzzle_id FROM review_cards c
            JOIN puzzles p ON p.id = c.puzzle_id
            WHERE c.user_id = ? AND c.due_at <= ?
            ORDER BY c.due_at, c.puzzle_id LIMIT 1`,
      args: [userId, Date.now()],
    });
    const row = res.rows[0];
    if (!row) return c.json({ done: true, ...counts } satisfies ReviewNext);
    const puzzleId = String(row.puzzle_id);
    const [puzzle] = await puzzlesByIds(db, [puzzleId]);
    if (!puzzle) return c.json({ error: 'Puzzle missing from library' }, 500);
    const themes = (await themesForPuzzles(db, [puzzleId])).get(puzzleId) ?? [];
    return c.json({ done: false, ...counts, puzzle: { ...puzzle, themes } } satisfies ReviewNext);
  });

  app.post('/attempts', async c => {
    const userId = c.get('user').id;
    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const parsed = validateAttempt(json.body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 422);

    const cardRes = await db.execute({
      sql: 'SELECT * FROM review_cards WHERE user_id = ? AND puzzle_id = ?',
      args: [userId, parsed.puzzleId],
    });
    const card = cardRes.rows[0];
    if (!card) return c.json({ error: 'Not found' }, 404);
    if (Number(card.due_at) > Date.now()) return c.json({ error: 'Review card is not due' }, 409);

    // SEC-16: verify the played moves match the puzzle solution.
    const [puzzle] = await puzzlesByIds(db, [parsed.puzzleId]);
    if (!puzzle) return c.json({ error: 'Puzzle missing from library' }, 500);
    const moveError = validatePlayedMoves(puzzle.moves, parsed.result, parsed.moves, parsed.failedAtMove);
    if (moveError) return c.json({ error: moveError }, 422);

    const now = Date.now();
    const prepared = prepareReviewAttempt(userId, card, parsed, now);
    await db.batch(
      [
        ...prepared.statements,
        ...(await ratingEventStatements(
          db,
          prepared.attemptId,
          userId,
          'review',
          'normalTactics',
          ratingEventKey(
            'reviewCard',
            userId,
            `${parsed.puzzleId}:${card.last_reviewed_at ?? card.created_at}`,
          ),
          puzzle.rating,
          puzzle.ratingDeviation,
          parsed.result === 'solved',
          now,
        )),
      ],
      'write',
    );

    // Best-effort sync, like Woodpecker attempts: the local review already
    // succeeded at this point.
    try {
      await flushPendingSubmissions(db, config, fetchImpl, userId);
    } catch (err) {
      console.warn('Failed to sync review result to Lichess', err);
    }

    const counts = await countsFor(userId);
    return c.json({
      ...counts,
      dueAt: prepared.schedule.dueAt,
      intervalDays: prepared.schedule.intervalDays,
    } satisfies ReviewAttemptResult);
  });

  app.get('/submissions', async c => c.json(await submissionSummary(db, c.get('user').id)));

  app.post('/submissions/retry', async c =>
    c.json(await flushPendingSubmissions(db, config, fetchImpl, c.get('user').id)),
  );

  return app;
}

const validateAttempt = (body: unknown): ReviewAttemptInput | { error: string } => {
  if (typeof body !== 'object' || body === null) return { error: 'Expected an object' };
  const b = body as Record<string, unknown>;
  if (typeof b.puzzleId !== 'string' || !b.puzzleId) return { error: 'puzzleId is required' };
  const durationMs = toInt(b.durationMs, 0);
  if (durationMs === undefined || durationMs > MAX_ATTEMPT_MS) return { error: 'Invalid duration' };
  if (b.result !== 'solved' && b.result !== 'failed') return { error: 'result must be solved or failed' };
  const movesPlayed = toInt(b.movesPlayed, 0);
  if (movesPlayed === undefined) return { error: 'Invalid movesPlayed' };
  const failedAtMove = b.failedAtMove === undefined ? undefined : toInt(b.failedAtMove, 0);
  const moves = parsePlayedMoves(b.moves);
  if (moves === undefined) return { error: 'moves must be a list of UCI moves' };
  return {
    puzzleId: b.puzzleId,
    durationMs,
    result: b.result,
    movesPlayed,
    ...(failedAtMove === undefined ? {} : { failedAtMove }),
    moves,
  };
};
