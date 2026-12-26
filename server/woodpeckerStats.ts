import type { Db } from './db.ts';
import { skillTypeForWoodpeckerMode } from './rating.ts';
import { puzzlesByIds, themesForPuzzles } from './puzzles.ts';
import type {
  WoodpeckerActivityStats,
  WoodpeckerCycleStats,
  WoodpeckerLeech,
  WoodpeckerSetStats,
  WoodpeckerThemeDelta,
} from '../shared/woodpecker.ts';

// Aggregates are computed from the existing runs/attempts tables with grouped
// queries; every statement is scoped by the session user id.
const MAX_LEECHES = 25;
const THEME_MIN_ATTEMPTS = 3;

interface SetStatsInput {
  id: string;
  puzzleCount: number;
  repetitions: number;
}

interface CycleRow {
  round: number;
  attempts: number;
  solved: number;
  failed: number;
  avgMs: number;
  totalMs: number;
}

const dayKey = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(
    2,
    '0',
  )}`;

export const activityFromDays = (days: Set<string>, now: Date): WoodpeckerActivityStats => {
  let streak = 0;
  const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // A streak survives until the end of today, so it may also end yesterday.
  if (!days.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (days.has(dayKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  const countWithin = (window: number): number => {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    start.setDate(start.getDate() - (window - 1));
    const first = dayKey(start);
    const last = dayKey(now);
    let count = 0;
    for (const day of days) if (day >= first && day <= last) count++;
    return count;
  };
  return { streak, days14: countWithin(14), days30: countWithin(30) };
};

const cycleStats = (rows: CycleRow[], firstTry: Map<number, { attempts: number; solved: number }>) => {
  let previousAccuracy: number | undefined;
  const cycles: WoodpeckerCycleStats[] = rows.map(row => {
    const accuracy = row.attempts ? row.solved / row.attempts : 0;
    const first = firstTry.get(row.round) ?? { attempts: 0, solved: 0 };
    const stat: WoodpeckerCycleStats = {
      round: row.round,
      attempts: row.attempts,
      solved: row.solved,
      failed: row.failed,
      accuracy,
      ...(previousAccuracy === undefined ? {} : { accuracyDelta: accuracy - previousAccuracy }),
      avgMs: row.avgMs,
      totalMs: row.totalMs,
      secPerPuzzle: row.attempts ? row.totalMs / row.attempts / 1000 : 0,
      firstTryAttempts: first.attempts,
      firstTrySolved: first.solved,
    };
    previousAccuracy = accuracy;
    return stat;
  });
  const baselineSec = cycles[0]?.secPerPuzzle ?? 0;
  for (const cycle of cycles) {
    if (cycle.round !== cycles[0]?.round && baselineSec > 0 && cycle.secPerPuzzle > 0) {
      cycle.speedup = baselineSec / cycle.secPerPuzzle;
    }
  }
  return cycles;
};

export async function computeSetStats(
  db: Db,
  userId: string,
  set: SetStatsInput,
): Promise<WoodpeckerSetStats> {
  const runRes = await db.execute({
    sql: 'SELECT id FROM runs WHERE set_id = ? AND user_id = ? ORDER BY started_at DESC, id DESC LIMIT 1',
    args: [set.id, userId],
  });
  const runId = runRes.rows[0] ? String(runRes.rows[0].id) : undefined;

  const cycles: WoodpeckerCycleStats[] = [];
  let firstTryRate: number | undefined;
  if (runId) {
    const cycleRes = await db.execute({
      sql: `SELECT round, COUNT(*) AS n,
              SUM(CASE WHEN result = 'solved' THEN 1 ELSE 0 END) AS solved,
              SUM(CASE WHEN result = 'failed' THEN 1 ELSE 0 END) AS failed,
              AVG(duration_ms) AS avg_ms,
              SUM(duration_ms) AS total_ms
            FROM attempts WHERE run_id = ?
            GROUP BY round ORDER BY round`,
      args: [runId],
    });
    // First exposure per puzzle: the attempt in the earliest cycle that
    // contains the puzzle. A puzzle counts as a first-try solve only if that
    // earliest attempt succeeded.
    const firstTryRes = await db.execute({
      sql: `SELECT a.round, COUNT(*) AS n,
              SUM(CASE WHEN a.result = 'solved' THEN 1 ELSE 0 END) AS solved
            FROM attempts a
            WHERE a.run_id = ?
              AND a.round = (
                SELECT MIN(b.round) FROM attempts b
                WHERE b.run_id = a.run_id AND b.puzzle_id = a.puzzle_id
              )
            GROUP BY a.round`,
      args: [runId],
    });
    const firstTry = new Map<number, { attempts: number; solved: number }>();
    for (const row of firstTryRes.rows) {
      firstTry.set(Number(row.round), {
        attempts: Number(row.n),
        solved: Number(row.solved ?? 0),
      });
    }
    const rows: CycleRow[] = cycleRes.rows.map(row => ({
      round: Number(row.round),
      attempts: Number(row.n),
      solved: Number(row.solved ?? 0),
      failed: Number(row.failed ?? 0),
      avgMs: Math.round(Number(row.avg_ms ?? 0)),
      totalMs: Math.round(Number(row.total_ms ?? 0)),
    }));
    cycles.push(...cycleStats(rows, firstTry));
    const firstTryAttempts = [...firstTry.values()].reduce((sum, row) => sum + row.attempts, 0);
    const firstTrySolved = [...firstTry.values()].reduce((sum, row) => sum + row.solved, 0);
    if (firstTryAttempts) firstTryRate = firstTrySolved / firstTryAttempts;
  }

  // The active cycle is the first cycle that is not complete, capped at the
  // configured repetitions (matching the run summary's round calculation).
  let activeCycle = 1;
  while (
    activeCycle <= set.repetitions &&
    (cycles.find(cycle => cycle.round === activeCycle)?.attempts ?? 0) >= set.puzzleCount
  ) {
    activeCycle++;
  }
  if (activeCycle > set.repetitions) activeCycle = set.repetitions;

  const leechRes = await db.execute({
    sql: `SELECT a.puzzle_id,
            COUNT(DISTINCT a.run_id || ':' || a.round) AS failed_cycles,
            COUNT(*) AS failed_attempts,
            MAX(a.started_at) AS last_failed_at
          FROM attempts a
          JOIN runs r ON r.id = a.run_id
          WHERE r.user_id = ? AND r.set_id = ? AND a.result = 'failed'
          GROUP BY a.puzzle_id
          HAVING COUNT(DISTINCT a.run_id || ':' || a.round) >= 2
          ORDER BY failed_cycles DESC, last_failed_at DESC
          LIMIT ${MAX_LEECHES}`,
    args: [userId, set.id],
  });
  const leechRows = leechRes.rows.map(row => ({
    puzzleId: String(row.puzzle_id),
    failedCycles: Number(row.failed_cycles),
    failedAttempts: Number(row.failed_attempts),
    lastFailedAt: Number(row.last_failed_at),
  }));
  const leechIds = leechRows.map(leech => leech.puzzleId);
  const leechRating = new Map<string, number>();
  let leechThemes = new Map<string, string[]>();
  const leechDue = new Map<string, number>();
  if (leechIds.length) {
    const [leechPuzzles, themes, cards] = await Promise.all([
      puzzlesByIds(db, leechIds),
      themesForPuzzles(db, leechIds),
      db.execute({
        sql: `SELECT puzzle_id, MIN(due_at) AS due_at FROM review_cards
              WHERE user_id = ? AND puzzle_id IN (${leechIds.map(() => '?').join(', ')})
              GROUP BY puzzle_id`,
        args: [userId, ...leechIds],
      }),
    ]);
    for (const puzzle of leechPuzzles) leechRating.set(puzzle.id, puzzle.rating);
    leechThemes = themes;
    for (const row of cards.rows) leechDue.set(String(row.puzzle_id), Number(row.due_at));
  }
  const leeches: WoodpeckerLeech[] = leechRows.map(leech => ({
    puzzleId: leech.puzzleId,
    ...(leechRating.has(leech.puzzleId) ? { rating: leechRating.get(leech.puzzleId) } : {}),
    themes: leechThemes.get(leech.puzzleId) ?? [],
    failedCycles: leech.failedCycles,
    failedAttempts: leech.failedAttempts,
    lastFailedAt: leech.lastFailedAt,
    ...(leechDue.has(leech.puzzleId) ? { dueAt: leechDue.get(leech.puzzleId) } : {}),
  }));

  const baselineRes = await db.execute({
    sql: `SELECT COUNT(*) AS n,
            SUM(CASE WHEN a.result = 'solved' THEN 1 ELSE 0 END) AS solved
          FROM attempts a JOIN runs r ON r.id = a.run_id
          WHERE r.user_id = ? AND r.set_id = ?`,
    args: [userId, set.id],
  });
  const baselineAttempts = Number(baselineRes.rows[0]?.n ?? 0);
  const baselineAccuracy = baselineAttempts
    ? Number(baselineRes.rows[0]?.solved ?? 0) / baselineAttempts
    : undefined;
  const themeRes = await db.execute({
    sql: `SELECT pt.theme, COUNT(*) AS n,
            SUM(CASE WHEN a.result = 'solved' THEN 1 ELSE 0 END) AS solved
          FROM attempts a
          JOIN runs r ON r.id = a.run_id
          JOIN puzzle_themes pt ON pt.puzzle_id = a.puzzle_id
          WHERE r.user_id = ? AND r.set_id = ?
          GROUP BY pt.theme
          HAVING COUNT(*) >= ${THEME_MIN_ATTEMPTS}
          ORDER BY CAST(SUM(CASE WHEN a.result = 'solved' THEN 1 ELSE 0 END) AS REAL) / COUNT(*) ASC
          LIMIT 50`,
    args: [userId, set.id],
  });
  const themes: WoodpeckerThemeDelta[] = themeRes.rows.map(row => {
    const attempts = Number(row.n);
    const accuracy = attempts ? Number(row.solved ?? 0) / attempts : 0;
    return {
      theme: String(row.theme),
      attempts,
      accuracy,
      delta: accuracy - (baselineAccuracy ?? accuracy),
    };
  });

  const overdueRes = await db.execute({
    sql: 'SELECT COUNT(*) AS n FROM review_cards WHERE user_id = ? AND due_at <= ?',
    args: [userId, Date.now()],
  });

  // Training days across every module, not just Woodpecker, so the streak
  // reflects overall practice.
  const daysRes = await db.execute({
    sql: `SELECT DISTINCT day FROM (
            SELECT to_char(to_timestamp(a.started_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
            FROM attempts a JOIN runs r ON r.id = a.run_id WHERE r.user_id = ?
            UNION ALL
            SELECT to_char(to_timestamp(started_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM review_attempts WHERE user_id = ?
            UNION ALL
            SELECT to_char(to_timestamp(started_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM solve_attempts WHERE user_id = ?
            UNION ALL
            SELECT to_char(to_timestamp(started_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM daily_plan_attempts WHERE user_id = ?
            UNION ALL
            SELECT to_char(to_timestamp(COALESCE(finished_at, started_at) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD')
            FROM hanging_runs WHERE user_id = ?
          ) days(day) WHERE day IS NOT NULL`,
    args: [userId, userId, userId, userId, userId],
  });
  const days = new Set(daysRes.rows.map(row => String(row.day)));

  const cyclesCompleted = cycles.filter(cycle => cycle.attempts >= set.puzzleCount).length;
  const latestSpeedup = [...cycles].reverse().find(cycle => cycle.speedup !== undefined)?.speedup;
  const activeCycleStats = cycles.find(cycle => cycle.round === activeCycle);

  const modeRes = await db.execute({
    sql: 'SELECT mode FROM sets WHERE id = ? AND user_id = ?',
    args: [set.id, userId],
  });
  const mode = String(modeRes.rows[0]?.mode ?? 'normal');
  const skillType = skillTypeForWoodpeckerMode(mode);

  return {
    setId: set.id,
    ...(runId ? { runId } : {}),
    setSize: set.puzzleCount,
    rounds: set.repetitions,
    cycles,
    ...(firstTryRate === undefined ? {} : { firstTryRate }),
    ...(cycles.length ? { activeCycle } : {}),
    activeCycleAttempts: cycles.find(cycle => cycle.round === activeCycle)?.attempts ?? 0,
    ...(activeCycleStats
      ? {
          activeCycleAccuracy: activeCycleStats.accuracy,
          activeCycleAvgMs: activeCycleStats.avgMs,
          activeCycleTotalMs: activeCycleStats.totalMs,
          activeCycleSecPerPuzzle: activeCycleStats.secPerPuzzle,
          activeCycleStats,
        }
      : {}),
    cyclesCompleted,
    ...(latestSpeedup === undefined ? {} : { speedup: latestSpeedup }),
    ...(baselineAccuracy === undefined ? {} : { baselineAccuracy }),
    ...(skillType ? { skillType, puzzleType: skillType } : {}),
    themes,
    leeches,
    overdueReviews: Number(overdueRes.rows[0]?.n ?? 0),
    activity: activityFromDays(days, new Date()),
  };
}
