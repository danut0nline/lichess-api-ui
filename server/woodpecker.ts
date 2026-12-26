import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { Row } from './db.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { requireUser, type Env } from './middleware.ts';
import { readJsonBody, toInt } from './internal.ts';
import { buildReport, type Attempt } from './evaluation.ts';
import { fetchPuzzleRating, ReconnectError } from './lichess.ts';
import { libraryInfo, pickPuzzles, puzzlesByIds, setPuzzleIds, themesForPuzzles } from './puzzles.ts';
import { computeSetStats } from './woodpeckerStats.ts';
import { parsePlayedMoves, validatePlayedMoves } from './puzzleValidation.ts';
import { rankUserWeaknesses } from './weaknesses.ts';
import {
  flushPendingSubmissions as flushSubmissions,
  submissionSummary as summarizeSubmissions,
} from './submissions.ts';
import { seededShuffle } from './random.ts';
import { queueFailedPuzzleStatement } from './review.ts';
import { ratingEventKey, ratingEventStatements, skillTypeForWoodpeckerMode } from './rating.ts';
import { THEMES } from '../shared/woodpecker.ts';
import type {
  AttemptInput,
  CreateSetInput,
  NextPuzzle,
  Report,
  RoundStat,
  Run,
  WeaknessList,
  WoodpeckerMode,
  WoodpeckerSetListItem,
  WoodpeckerSet,
} from '../shared/woodpecker.ts';

const MAX_SET_SIZE = 500;
const MAX_REPETITIONS = 20;
const MAX_ATTEMPT_MS = 60 * 60 * 1000;

export function woodpeckerRoutes(deps: { db: Db; config: Config; fetch: typeof fetch }): Hono<Env> {
  const { db, config, fetch: fetchImpl } = deps;
  const app = new Hono<Env>();
  app.use('*', requireUser(db));

  const submissionSummary = (userId: string, runId?: string) => summarizeSubmissions(db, userId, runId);
  const flushPendingSubmissions = (userId: string, runId?: string) =>
    flushSubmissions(db, config, fetchImpl, userId, runId);

  const mapSet = (row: Row): WoodpeckerSet => ({
    id: String(row.id),
    name: String(row.name),
    themes: JSON.parse(String(row.themes)) as string[],
    ratingMin: Number(row.rating_min),
    ratingMax: Number(row.rating_max),
    puzzleCount: Number(row.puzzle_count),
    repetitions: Number(row.repetitions),
    mode: parseSetMode(row.mode),
    createdAt: Number(row.created_at),
  });

  const getSet = async (userId: string, setId: string): Promise<Row | undefined> => {
    const res = await db.execute({
      sql: 'SELECT * FROM sets WHERE id = ? AND user_id = ?',
      args: [setId, userId],
    });
    return res.rows[0];
  };

  const getRun = async (userId: string, runId: string): Promise<Row | undefined> => {
    const res = await db.execute({
      sql: 'SELECT * FROM runs WHERE id = ? AND user_id = ?',
      args: [runId, userId],
    });
    return res.rows[0];
  };

  const setSizeOf = async (setId: string): Promise<number> => {
    const res = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM set_puzzles WHERE set_id = ?',
      args: [setId],
    });
    return Number(res.rows[0]?.n ?? 0);
  };

  const roundStatOf = (row: Row): RoundStat => {
    const attempts = Number(row.n);
    const solved = Number(row.solved);
    return {
      round: Number(row.round),
      attempts,
      solved,
      failed: Number(row.failed),
      accuracy: attempts ? solved / attempts : 0,
      avgMs: Math.round(Number(row.avg_ms ?? 0)),
      totalMs: Math.round(Number(row.total_ms ?? 0)),
    };
  };

  // One grouped aggregate for every run in the list instead of a query per run.
  const roundStatsFor = async (runIds: string[]): Promise<Map<string, RoundStat[]>> => {
    const byRun = new Map<string, RoundStat[]>();
    if (!runIds.length) return byRun;
    const res = await db.execute({
      sql: `SELECT run_id, round, COUNT(*) AS n,
              SUM(CASE WHEN result = 'solved' THEN 1 ELSE 0 END) AS solved,
              SUM(CASE WHEN result = 'failed' THEN 1 ELSE 0 END) AS failed,
              AVG(duration_ms) AS avg_ms,
              SUM(duration_ms) AS total_ms
            FROM attempts WHERE run_id IN (${runIds.map(() => '?').join(', ')})
            GROUP BY run_id, round ORDER BY run_id, round`,
      args: runIds,
    });
    for (const row of res.rows) {
      const runId = String(row.run_id);
      const stats = byRun.get(runId);
      if (stats) stats.push(roundStatOf(row));
      else byRun.set(runId, [roundStatOf(row)]);
    }
    return byRun;
  };

  const runSummaryFrom = (run: Row, set: Row, roundStats: RoundStat[], setSize: number): Run => {
    let solved = 0;
    let failed = 0;
    for (const stat of roundStats) {
      solved += stat.solved;
      failed += stat.failed;
    }
    const rounds = Number(set.repetitions);
    let round = 1;
    while (round <= rounds && (roundStats.find(s => s.round === round)?.attempts ?? 0) >= setSize) round++;
    if (round > rounds) round = rounds;
    return {
      id: String(run.id),
      setId: String(set.id),
      setName: String(set.name),
      mode: parseSetMode(set.mode),
      status: String(run.status) === 'finished' ? 'finished' : 'active',
      startedAt: Number(run.started_at),
      finishedAt: run.finished_at ? Number(run.finished_at) : undefined,
      rounds,
      round,
      solved,
      failed,
      total: solved + failed,
      setSize,
      roundStats,
    };
  };

  const runSummary = async (run: Row, set: Row): Promise<Run> => {
    const [roundStats, setSize] = await Promise.all([
      roundStatsFor([String(run.id)]),
      setSizeOf(String(set.id)),
    ]);
    return runSummaryFrom(run, set, roundStats.get(String(run.id)) ?? [], setSize);
  };

  const computeReport = async (run: Row, set: Row): Promise<Report> => {
    const res = await db.execute({
      sql: 'SELECT puzzle_id, round, duration_ms, result FROM attempts WHERE run_id = ? ORDER BY round, started_at',
      args: [String(run.id)],
    });
    const attempts: Attempt[] = res.rows.map(row => ({
      puzzleId: String(row.puzzle_id),
      round: Number(row.round),
      durationMs: Number(row.duration_ms),
      result: String(row.result) === 'solved' ? 'solved' : 'failed',
    }));
    const themes = await themesForPuzzles(db, [...new Set(attempts.map(a => a.puzzleId))]);
    return buildReport({
      runId: String(run.id),
      setId: String(set.id),
      setName: String(set.name),
      attempts,
      themesByPuzzle: themes,
      generatedAt: Date.now(),
    });
  };

  const finishRun = async (run: Row, set: Row): Promise<void> => {
    const report = await computeReport(run, set);
    await db.execute({
      sql: `UPDATE runs SET status = 'finished', finished_at = ?, report = ? WHERE id = ?`,
      args: [Date.now(), JSON.stringify(report), String(run.id)],
    });
  };

  app.get('/library', async c => c.json(await libraryInfo(db)));

  // Ranked weaknesses plus the Lichess rating band used to prefill the rating
  // range of a new set. The band is -50/+150 around the puzzle rating; when
  // Lichess is unavailable the list still loads and the UI keeps its defaults.
  app.get('/weaknesses', async c => {
    const userId = c.get('user').id;
    const weaknesses = await rankUserWeaknesses(db, userId);
    let rating: number | undefined;
    let ratingError: string | undefined;
    let needsReconnect = false;
    try {
      rating = await fetchPuzzleRating(db, config, userId, fetchImpl);
      if (rating === undefined)
        ratingError = 'Your Lichess account has no puzzle rating yet, so the rating range was not prefilled.';
    } catch (err) {
      ratingError = err instanceof Error ? err.message : String(err);
      needsReconnect = err instanceof ReconnectError;
    }
    return c.json({
      weaknesses,
      ...(rating === undefined ? {} : { rating }),
      ...(rating === undefined
        ? {}
        : {
            ratingMin: Math.max(0, rating - 50),
            ratingMax: Math.min(4000, rating + 150),
          }),
      ...(ratingError === undefined ? {} : { ratingError }),
      ...(needsReconnect ? { needsReconnect } : {}),
    } satisfies WeaknessList);
  });

  app.get('/sets', async c => {
    const userId = c.get('user').id;
    const res = await db.execute({
      sql: 'SELECT * FROM sets WHERE user_id = ? ORDER BY created_at DESC',
      args: [userId],
    });
    const progressRes = await db.execute({
      sql: `SELECT latest.set_id, sets.puzzle_count, sets.repetitions, attempts.round,
              COUNT(attempts.puzzle_id) AS puzzles_completed,
              SUM(CASE WHEN attempts.result = 'solved' THEN 1 ELSE 0 END) AS solved,
              SUM(attempts.duration_ms) AS total_ms
            FROM runs AS latest
            JOIN sets ON sets.id = latest.set_id AND sets.user_id = latest.user_id
            LEFT JOIN attempts ON attempts.run_id = latest.id
            WHERE latest.user_id = ?
              AND latest.id = (
                SELECT newest.id FROM runs AS newest
                WHERE newest.set_id = latest.set_id AND newest.user_id = latest.user_id
                ORDER BY newest.started_at DESC, newest.id DESC LIMIT 1
              )
            GROUP BY latest.set_id, sets.puzzle_count, sets.repetitions, attempts.round`,
      args: [userId],
    });
    // One grouped pass over the user's history instead of a correlated
    // subquery that rescanned runs/attempts for every set.
    const historyRes = await db.execute({
      sql: `SELECT runs.set_id, MAX(attempts.started_at) AS last_played_at
            FROM runs
            JOIN attempts ON attempts.run_id = runs.id
            WHERE runs.user_id = ?
            GROUP BY runs.set_id`,
      args: [userId],
    });
    const lastPlayed = new Map<string, number>();
    for (const row of historyRes.rows) {
      if (row.last_played_at !== null) lastPlayed.set(String(row.set_id), Number(row.last_played_at));
    }
    interface RoundProgress {
      completed: number;
      solved: number;
      totalMs: number;
    }
    const progress = new Map<
      string,
      { puzzleCount: number; repetitions: number; rounds: Map<number, RoundProgress> }
    >();
    for (const row of progressRes.rows) {
      const setId = String(row.set_id);
      const entry = progress.get(setId) ?? {
        puzzleCount: Number(row.puzzle_count),
        repetitions: Number(row.repetitions),
        rounds: new Map<number, RoundProgress>(),
      };
      if (row.round !== null) {
        entry.rounds.set(Number(row.round), {
          completed: Number(row.puzzles_completed),
          solved: Number(row.solved ?? 0),
          totalMs: Number(row.total_ms ?? 0),
        });
      }
      progress.set(setId, entry);
    }
    const sets: WoodpeckerSetListItem[] = res.rows.map(row => {
      const set = mapSet(row);
      const entry = progress.get(set.id);
      const rounds = [...(entry?.rounds ?? new Map<number, RoundProgress>())].sort(([a], [b]) => a - b);
      const puzzlesCompleted = rounds.reduce((sum, [, stat]) => sum + stat.completed, 0);
      const solved = rounds.reduce((sum, [, stat]) => sum + stat.solved, 0);
      const cyclesCompleted = rounds.filter(([, stat]) => stat.completed >= set.puzzleCount).length;
      const activeCycle = Math.min(set.repetitions, cyclesCompleted + 1);
      const active = rounds.find(([round]) => round === activeCycle)?.[1];
      const last = rounds[rounds.length - 1]?.[1];
      const lastPlayedAt = lastPlayed.get(set.id);
      return {
        ...set,
        progress: {
          puzzlesCompleted,
          totalPuzzles: set.puzzleCount * set.repetitions,
          ...(puzzlesCompleted ? { performance: solved / puzzlesCompleted } : {}),
          cyclesCompleted,
          totalCycles: set.repetitions,
          ...(lastPlayedAt === undefined ? {} : { lastPlayedAt }),
          activeCycle,
          activeCycleCompleted: active?.completed ?? 0,
          ...(active?.completed
            ? {
                activeCycleAccuracy: active.solved / active.completed,
                activeCycleAvgMs: Math.round(active.totalMs / active.completed),
              }
            : {}),
          ...(last?.completed ? { lastCycleAccuracy: last.solved / last.completed } : {}),
        },
      };
    });
    return c.json(sets);
  });

  app.post('/sets', async c => {
    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const parsed = validateCreateSet(json.body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 422);

    const ids = await pickPuzzles(db, {
      themes: parsed.themes,
      ratingMin: parsed.ratingMin,
      ratingMax: parsed.ratingMax,
      count: parsed.puzzleCount,
    });
    if (!ids.length)
      return c.json({ error: 'No puzzles match these filters. Has the puzzle database been imported?' }, 422);

    const id = randomUUID();
    const now = Date.now();
    await db.batch(
      [
        {
          sql: `INSERT INTO sets (id, user_id, name, themes, rating_min, rating_max, puzzle_count, repetitions, mode, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            id,
            c.get('user').id,
            parsed.name,
            JSON.stringify(parsed.themes),
            parsed.ratingMin,
            parsed.ratingMax,
            ids.length,
            parsed.repetitions,
            parsed.mode,
            now,
          ],
        },
        ...ids.map((puzzleId, position) => ({
          sql: 'INSERT INTO set_puzzles (set_id, puzzle_id, position) VALUES (?, ?, ?)',
          args: [id, puzzleId, position],
        })),
      ],
      'write',
    );
    const created = await db.execute({ sql: 'SELECT * FROM sets WHERE id = ?', args: [id] });
    return c.json(mapSet(created.rows[0]), 201);
  });

  app.get('/sets/:id', async c => {
    const set = await getSet(c.get('user').id, c.req.param('id'));
    if (!set) return c.json({ error: 'Not found' }, 404);
    const runs = await db.execute({
      sql: 'SELECT * FROM runs WHERE set_id = ? AND user_id = ? ORDER BY started_at DESC',
      args: [String(set.id), c.get('user').id],
    });
    const runIds = runs.rows.map(run => String(run.id));
    const [roundStats, setSize] = await Promise.all([
      roundStatsFor(runIds),
      runIds.length ? setSizeOf(String(set.id)) : Promise.resolve(0),
    ]);
    const summaries = runs.rows.map(run =>
      runSummaryFrom(run, set, roundStats.get(String(run.id)) ?? [], setSize),
    );
    return c.json({ set: mapSet(set), runs: summaries });
  });

  // Cycle, speed and retention aggregates for the set's latest run.
  app.get('/sets/:id/stats', async c => {
    const set = await getSet(c.get('user').id, c.req.param('id'));
    if (!set) return c.json({ error: 'Not found' }, 404);
    return c.json(
      await computeSetStats(db, c.get('user').id, {
        id: String(set.id),
        puzzleCount: Number(set.puzzle_count),
        repetitions: Number(set.repetitions),
      }),
    );
  });

  app.delete('/sets/:id', async c => {
    const set = await getSet(c.get('user').id, c.req.param('id'));
    if (!set) return c.json({ error: 'Not found' }, 404);
    await db.batch(
      [
        {
          sql: 'DELETE FROM lichess_submissions WHERE run_id IN (SELECT id FROM runs WHERE set_id = ?)',
          args: [String(set.id)],
        },
        {
          sql: 'DELETE FROM attempts WHERE run_id IN (SELECT id FROM runs WHERE set_id = ?)',
          args: [String(set.id)],
        },
        { sql: 'DELETE FROM runs WHERE set_id = ?', args: [String(set.id)] },
        { sql: 'DELETE FROM set_puzzles WHERE set_id = ?', args: [String(set.id)] },
        { sql: 'DELETE FROM sets WHERE id = ? AND user_id = ?', args: [String(set.id), c.get('user').id] },
      ],
      'write',
    );
    return c.json({ ok: true });
  });

  // Starts a run, or resumes the active one.
  app.post('/sets/:id/runs', async c => {
    const set = await getSet(c.get('user').id, c.req.param('id'));
    if (!set) return c.json({ error: 'Not found' }, 404);
    const active = await db.execute({
      sql: `SELECT * FROM runs WHERE set_id = ? AND user_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1`,
      args: [String(set.id), c.get('user').id],
    });
    const run =
      active.rows[0] ??
      (await (async () => {
        const id = randomUUID();
        await db.execute({
          sql: `INSERT INTO runs (id, set_id, user_id, seed, status, started_at) VALUES (?, ?, ?, ?, 'active', ?)`,
          args: [id, String(set.id), c.get('user').id, randomUUID(), Date.now()],
        });
        const res = await db.execute({ sql: 'SELECT * FROM runs WHERE id = ?', args: [id] });
        return res.rows[0];
      })());
    return c.json(await runSummary(run, set), 201);
  });

  app.get('/runs/:id', async c => {
    const run = await getRun(c.get('user').id, c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    const set = await getSet(c.get('user').id, String(run.set_id));
    if (!set) return c.json({ error: 'Not found' }, 404);
    return c.json(await runSummary(run, set));
  });

  app.delete('/runs/:id', async c => {
    const run = await getRun(c.get('user').id, c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    await db.batch(
      [
        { sql: 'DELETE FROM lichess_submissions WHERE run_id = ?', args: [String(run.id)] },
        { sql: 'DELETE FROM attempts WHERE run_id = ?', args: [String(run.id)] },
        { sql: 'DELETE FROM runs WHERE id = ? AND user_id = ?', args: [String(run.id), c.get('user').id] },
      ],
      'write',
    );
    return c.json({ ok: true });
  });

  app.get('/runs/:id/next', async c => {
    const run = await getRun(c.get('user').id, c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    const set = await getSet(c.get('user').id, String(run.set_id));
    if (!set) return c.json({ error: 'Not found' }, 404);
    const summary = await runSummary(run, set);
    if (run.status === 'finished' || summary.total >= summary.setSize * summary.rounds)
      return c.json({ done: true, run: summary } satisfies NextPuzzle);

    const round = summary.round;
    const ids = await setPuzzleIds(db, String(set.id));
    const order = seededShuffle(ids, `${String(run.seed)}:${round}`);
    const takenRes = await db.execute({
      sql: 'SELECT puzzle_id FROM attempts WHERE run_id = ? AND round = ?',
      args: [String(run.id), round],
    });
    const taken = new Set(takenRes.rows.map(r => String(r.puzzle_id)));
    const puzzleId = order.find(id => !taken.has(id));
    if (!puzzleId) return c.json({ done: true, run: summary } satisfies NextPuzzle);

    const [puzzle] = await puzzlesByIds(db, [puzzleId]);
    if (!puzzle) return c.json({ error: 'Puzzle missing from library' }, 500);
    const themes = (await themesForPuzzles(db, [puzzleId])).get(puzzleId) ?? [];
    return c.json({
      done: false,
      run: summary,
      puzzle: { ...puzzle, themes, round, index: taken.size + 1, roundTotal: summary.setSize },
    } satisfies NextPuzzle);
  });

  app.post('/runs/:id/attempts', async c => {
    const run = await getRun(c.get('user').id, c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    if (String(run.status) !== 'active') return c.json({ error: 'Run is finished' }, 409);
    const set = await getSet(c.get('user').id, String(run.set_id));
    if (!set) return c.json({ error: 'Not found' }, 404);
    const skillType = skillTypeForWoodpeckerMode(String(set.mode));
    if (!skillType) return c.json({ error: 'Unsupported Woodpecker mode' }, 500);

    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const parsed = validateAttempt(json.body, Number(set.repetitions));
    if ('error' in parsed) return c.json({ error: parsed.error }, 422);

    const belongs = await db.execute({
      sql: 'SELECT 1 AS ok FROM set_puzzles WHERE set_id = ? AND puzzle_id = ?',
      args: [String(set.id), parsed.puzzleId],
    });
    if (!belongs.rows.length) return c.json({ error: 'Puzzle does not belong to this set' }, 422);

    // SEC-16: verify the played moves match the puzzle solution before
    // persisting the attempt or submitting it to Lichess.
    const [puzzle] = await puzzlesByIds(db, [parsed.puzzleId]);
    if (!puzzle) return c.json({ error: 'Puzzle missing from library' }, 500);
    const moveError = validatePlayedMoves(puzzle.moves, parsed.result, parsed.moves, parsed.failedAtMove);
    if (moveError) return c.json({ error: moveError }, 422);

    const now = Date.now();
    const attemptId = randomUUID();
    try {
      await db.execute({
        sql: `INSERT INTO attempts (id, run_id, puzzle_id, round, started_at, duration_ms, result, moves_played, failed_at_move)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          attemptId,
          String(run.id),
          parsed.puzzleId,
          parsed.round,
          now - parsed.durationMs,
          parsed.durationMs,
          parsed.result,
          parsed.movesPlayed,
          parsed.failedAtMove ?? null,
        ],
      });
    } catch (err) {
      const msg = String(err);
      if (msg.includes('UNIQUE') || msg.includes('unique') || msg.includes('duplicate key')) {
        return c.json({ error: 'Attempt already recorded' }, 409);
      }
      throw err;
    }

    // A failed attempt queues the puzzle for spaced-repetition review. It is due
    // immediately so it can be reworked right away; an existing schedule is
    // pulled forward and receives a lapse.
    if (parsed.result === 'failed') {
      try {
        await db.execute(queueFailedPuzzleStatement(c.get('user').id, parsed.puzzleId, now));
      } catch (err) {
        console.warn('Failed to queue puzzle for review', err);
      }
    }

    // Only the first attempt of a puzzle in a run is sent to Lichess; later
    // repetitions are practice and should not rewrite Lichess history.
    let firstAttemptForPuzzle = false;
    try {
      const firstAttempt = await db.execute({
        sql: 'SELECT COUNT(*) AS n FROM attempts WHERE run_id = ? AND puzzle_id = ?',
        args: [String(run.id), parsed.puzzleId],
      });
      firstAttemptForPuzzle = Number(firstAttempt.rows[0]?.n ?? 0) === 1;
    } catch (err) {
      console.warn('Failed to check whether the puzzle was already attempted', err);
    }
    if (firstAttemptForPuzzle) {
      try {
        await db.batch(
          await ratingEventStatements(
            db,
            attemptId,
            c.get('user').id,
            'woodpecker',
            skillType,
            ratingEventKey('woodpecker', c.get('user').id, `${String(run.id)}:${parsed.puzzleId}`),
            puzzle.rating,
            puzzle.ratingDeviation,
            parsed.result === 'solved',
            now,
          ),
          'write',
        );
      } catch (err) {
        console.warn('Failed to update the app puzzle rating', err);
      }
      try {
        await db.execute({
          sql: `INSERT INTO lichess_submissions (attempt_id, user_id, run_id, puzzle_id, status, updated_at)
                VALUES (?, ?, ?, ?, 'pending', ?)`,
          args: [attemptId, c.get('user').id, String(run.id), parsed.puzzleId, Date.now()],
        });
      } catch (err) {
        console.warn('Failed to queue puzzle result for Lichess', err);
      }
    }

    const summary = await runSummary(run, set);
    if (summary.total >= summary.setSize * summary.rounds && String(run.status) === 'active') {
      await finishRun(run, set);
      summary.status = 'finished';
      summary.finishedAt = Date.now();
    }

    // Best-effort sync: also flushes any results left pending from earlier
    // failures. The local attempt has already succeeded at this point.
    try {
      await flushPendingSubmissions(c.get('user').id);
    } catch (err) {
      console.warn('Failed to sync puzzle results to Lichess', err);
    }
    return c.json(summary);
  });

  app.get('/runs/:id/report', async c => {
    const run = await getRun(c.get('user').id, c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    if (run.report) return c.json(JSON.parse(String(run.report)) as Report);
    const set = await getSet(c.get('user').id, String(run.set_id));
    if (!set) return c.json({ error: 'Not found' }, 404);
    return c.json(await computeReport(run, set));
  });

  app.get('/runs/:id/submissions', async c => {
    const run = await getRun(c.get('user').id, c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    return c.json(await submissionSummary(c.get('user').id, String(run.id)));
  });

  app.post('/submissions/retry', async c => {
    let runId: string | undefined;
    try {
      const body: unknown = await c.req.json();
      if (typeof body === 'object' && body !== null) {
        const candidate = (body as Record<string, unknown>).runId;
        if (typeof candidate === 'string' && candidate) runId = candidate;
      }
    } catch {
      // Body is optional.
    }
    if (runId !== undefined) {
      const run = await getRun(c.get('user').id, runId);
      if (!run) return c.json({ error: 'Not found' }, 404);
    }
    return c.json(await flushPendingSubmissions(c.get('user').id, runId));
  });

  return app;
}

const parseSetMode = (value: unknown): WoodpeckerMode =>
  value === 'completeCalculation' ? 'completeCalculation' : 'normal';

const validateCreateSet = (body: unknown): CreateSetInput | { error: string } => {
  if (typeof body !== 'object' || body === null) return { error: 'Expected an object' };
  const b = body as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 100) return { error: 'Name must be 1-100 characters' };
  const themes = Array.isArray(b.themes) ? b.themes.filter((t): t is string => typeof t === 'string') : [];
  const known = new Set(THEMES.map(t => t.id));
  if (themes.some(t => !known.has(t))) return { error: 'Unknown theme' };
  const ratingMin = b.ratingMin === undefined ? 0 : toInt(b.ratingMin, 0);
  const ratingMax = b.ratingMax === undefined ? 4000 : toInt(b.ratingMax, 0);
  if (ratingMin === undefined || ratingMax === undefined || ratingMin > ratingMax)
    return { error: 'Rating range must be 0-4000 with min <= max' };
  const puzzleCount = b.puzzleCount === undefined ? 20 : toInt(b.puzzleCount, 0);
  if (puzzleCount === undefined || puzzleCount < 1 || puzzleCount > MAX_SET_SIZE)
    return { error: `Puzzle count must be 1-${MAX_SET_SIZE}` };
  const repetitions = b.repetitions === undefined ? 4 : toInt(b.repetitions, 0);
  if (repetitions === undefined || repetitions < 1 || repetitions > MAX_REPETITIONS)
    return { error: `Repetitions must be 1-${MAX_REPETITIONS}` };
  let mode: WoodpeckerMode = 'normal';
  if (b.mode !== undefined) {
    if (b.mode !== 'normal' && b.mode !== 'completeCalculation')
      return { error: 'Mode must be normal or completeCalculation' };
    mode = b.mode;
  }
  return {
    name,
    themes: [...new Set(themes)],
    ratingMin,
    ratingMax,
    puzzleCount,
    repetitions,
    mode,
  };
};

const validateAttempt = (body: unknown, rounds: number): AttemptInput | { error: string } => {
  if (typeof body !== 'object' || body === null) return { error: 'Expected an object' };
  const b = body as Record<string, unknown>;
  if (typeof b.puzzleId !== 'string' || !b.puzzleId) return { error: 'puzzleId is required' };
  const round = toInt(b.round, 0);
  if (round === undefined || round < 1 || round > rounds) return { error: 'Invalid round' };
  const durationMs = toInt(b.durationMs, 0);
  if (durationMs === undefined || durationMs < 0 || durationMs > MAX_ATTEMPT_MS)
    return { error: 'Invalid duration' };
  if (b.result !== 'solved' && b.result !== 'failed') return { error: 'result must be solved or failed' };
  const movesPlayed = toInt(b.movesPlayed, 0);
  if (movesPlayed === undefined || movesPlayed < 0) return { error: 'Invalid movesPlayed' };
  const failedAtMove = b.failedAtMove === undefined ? undefined : toInt(b.failedAtMove, 0);
  const moves = parsePlayedMoves(b.moves);
  if (moves === undefined) return { error: 'moves must be a list of UCI moves' };
  return {
    puzzleId: b.puzzleId,
    round,
    durationMs,
    result: b.result,
    movesPlayed,
    failedAtMove,
    moves,
  };
};
