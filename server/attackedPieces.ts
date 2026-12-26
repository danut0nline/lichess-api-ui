// API for the "Attacked pieces" drill. Exercises are served without their
// answers; the server validates every click and keeps the score.
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { Row } from './db.ts';
import type { Db } from './db.ts';
import { requireUser, type Env } from './middleware.ts';
import { readJsonBody } from './internal.ts';
import { generateAttackedExercise } from './attackedPiecesExercises.ts';
import { ratingEventKey, ratingEventStatements } from './rating.ts';
import {
  ATTACKED_SCORE,
  ATTACKED_TIME_LIMIT_MS,
  type AttackedBestEntry,
  type AttackedClickResult,
  type AttackedExercise,
  type AttackedGiveUpResult,
  type AttackedLevelSolution,
  type AttackedLevelState,
  type AttackedMode,
  type AttackedOverview,
  type AttackedRun,
  type AttackedRunState,
  type AttackedStartResult,
} from '../shared/attackedPieces.ts';

const SQUARE = /^[a-h][1-8]$/;

const parseMode = (value: unknown): AttackedMode | undefined =>
  value === 'timed' || value === 'untimed' ? value : undefined;

const parseSolution = (row: Row): AttackedLevelSolution[] =>
  JSON.parse(String(row.answer)) as AttackedLevelSolution[];

const parseFound = (row: Row): string[] => {
  try {
    const value = JSON.parse(String(row.found ?? '[]'));
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
};

const exerciseDto = (row: Row): AttackedExercise => ({
  id: String(row.id),
  position: Number(row.position),
  fen: String(row.fen),
  orientation: String(row.orientation) === 'black' ? 'black' : 'white',
});

const levelState = (
  solution: AttackedLevelSolution[],
  levelIndex: number,
  found: string[],
): AttackedLevelState => {
  const level = solution[levelIndex];
  return {
    level: level?.level ?? 0,
    found: found.slice().sort(),
    targetCount: level?.squares.length ?? 0,
  };
};

export function attackedPiecesRoutes(deps: { db: Db }): Hono<Env> {
  const { db } = deps;
  const app = new Hono<Env>();
  app.use('*', requireUser(db));

  const getRun = async (userId: string, runId: string): Promise<Row | undefined> => {
    const res = await db.execute({
      sql: 'SELECT * FROM attacked_runs WHERE id = ? AND user_id = ?',
      args: [runId, userId],
    });
    return res.rows[0];
  };

  const reloadRun = async (userId: string, runId: string): Promise<Row> => {
    const row = await getRun(userId, runId);
    if (!row) throw new Error('Attacked run not found');
    return row;
  };

  const autoFinish = async (userId: string, run: Row): Promise<Row> => {
    if (String(run.status) !== 'active' || String(run.mode) !== 'timed') return run;
    if (Date.now() - Number(run.started_at) < ATTACKED_TIME_LIMIT_MS) return run;
    await db.execute({
      sql: `UPDATE attacked_runs SET status = 'finished', finished_at = ?
            WHERE id = ? AND user_id = ? AND status = 'active'`,
      args: [Date.now(), String(run.id), userId],
    });
    return reloadRun(userId, String(run.id));
  };

  const wrongCountForRun = async (userId: string, runId: string): Promise<number> => {
    const res = await db.execute({
      sql: `SELECT COALESCE(SUM(e.wrong_clicks), 0) AS wrong
            FROM attacked_exercises e
            JOIN attacked_runs r ON r.id = e.run_id
            WHERE e.run_id = ? AND r.user_id = ?`,
      args: [runId, userId],
    });
    return Number(res.rows[0]?.wrong ?? 0);
  };

  const solvedCountForRun = async (userId: string, runId: string): Promise<number> => {
    const res = await db.execute({
      sql: `SELECT COUNT(*) AS n
            FROM attacked_exercises e
            JOIN attacked_runs r ON r.id = e.run_id
            WHERE e.run_id = ? AND r.user_id = ? AND e.solved_at IS NOT NULL`,
      args: [runId, userId],
    });
    return Number(res.rows[0]?.n ?? 0);
  };

  const mapRun = async (userId: string, row: Row): Promise<AttackedRun> => {
    const runId = String(row.id);
    return {
      id: runId,
      mode: String(row.mode) === 'timed' ? 'timed' : 'untimed',
      status: String(row.status) === 'finished' ? 'finished' : 'active',
      score: Number(row.score),
      solved: await solvedCountForRun(userId, runId),
      wrong: await wrongCountForRun(userId, runId),
      startedAt: Number(row.started_at),
      ...(row.finished_at == null ? {} : { finishedAt: Number(row.finished_at) }),
    };
  };

  const serveNext = async (
    userId: string,
    run: Row,
  ): Promise<{ exercise: AttackedExercise; progress: AttackedLevelState } | undefined> => {
    const runId = String(run.id);
    const countRes = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM attacked_exercises e
            JOIN attacked_runs r ON r.id = e.run_id
            WHERE e.run_id = ? AND r.user_id = ?`,
      args: [runId, userId],
    });
    const position = Number(countRes.rows[0]?.n ?? 0) + 1;
    const generated = await generateAttackedExercise(db);
    if (!generated) return undefined;
    const id = randomUUID();
    await db.execute({
      sql: `INSERT INTO attacked_exercises
              (id, run_id, position, fen, orientation, answer, puzzle_rating, puzzle_deviation, served_at, level_index, found)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '[]')`,
      args: [
        id,
        runId,
        position,
        generated.fen,
        generated.orientation,
        JSON.stringify(generated.solution),
        generated.puzzleRating ?? 1500,
        generated.puzzleDeviation ?? 0,
        Date.now(),
      ],
    });
    const exercise: AttackedExercise = {
      id,
      position,
      fen: generated.fen,
      orientation: generated.orientation,
    };
    return { exercise, progress: levelState(generated.solution, 0, []) };
  };

  const pendingExercise = async (
    userId: string,
    runId: string,
  ): Promise<{ row: Row; exercise: AttackedExercise; progress: AttackedLevelState } | undefined> => {
    const res = await db.execute({
      sql: `SELECT e.* FROM attacked_exercises e
            JOIN attacked_runs r ON r.id = e.run_id
            WHERE e.run_id = ? AND r.user_id = ? AND e.solved_at IS NULL AND e.gave_up_at IS NULL
            ORDER BY e.position DESC LIMIT 1`,
      args: [runId, userId],
    });
    const row = res.rows[0];
    if (!row) return undefined;
    const solution = parseSolution(row);
    return {
      row,
      exercise: exerciseDto(row),
      progress: levelState(solution, Number(row.level_index ?? 0), parseFound(row)),
    };
  };

  app.post('/runs', async c => {
    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const mode = parseMode(
      typeof json.body === 'object' && json.body !== null
        ? (json.body as Record<string, unknown>).mode
        : undefined,
    );
    if (!mode) return c.json({ error: "mode must be 'timed' or 'untimed'" }, 422);

    const userId = c.get('user').id;
    const id = randomUUID();
    await db.execute({
      sql: `INSERT INTO attacked_runs (id, user_id, mode, status, score, started_at)
            VALUES (?, ?, ?, 'active', 0, ?)`,
      args: [id, userId, mode, Date.now()],
    });
    const run = await reloadRun(userId, id);
    const next = await serveNext(userId, run);
    if (!next) {
      await db.execute({ sql: 'DELETE FROM attacked_exercises WHERE run_id = ?', args: [id] });
      await db.execute({
        sql: 'DELETE FROM attacked_runs WHERE id = ? AND user_id = ?',
        args: [id, userId],
      });
      return c.json({ error: 'No exercise could be generated. Is the puzzle library imported?' }, 503);
    }
    return c.json(
      {
        run: await mapRun(userId, run),
        exercise: next.exercise,
        progress: next.progress,
      } satisfies AttackedStartResult,
      201,
    );
  });

  app.get('/runs', async c => {
    const userId = c.get('user').id;
    const bestRes = await db.execute({
      sql: `SELECT r.id, r.score, r.finished_at,
              (SELECT COUNT(*) FROM attacked_exercises e
               WHERE e.run_id = r.id AND e.solved_at IS NOT NULL) AS solved
            FROM attacked_runs r
            WHERE r.user_id = ? AND r.mode = 'timed' AND r.status = 'finished'
            ORDER BY r.score DESC, r.finished_at ASC
            LIMIT 10`,
      args: [userId],
    });
    const best: AttackedBestEntry[] = bestRes.rows.map(row => ({
      runId: String(row.id),
      score: Number(row.score),
      solved: Number(row.solved ?? 0),
      finishedAt: Number(row.finished_at ?? 0),
    }));
    const recentRes = await db.execute({
      sql: 'SELECT * FROM attacked_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 10',
      args: [userId],
    });
    const recent: AttackedRun[] = [];
    for (const row of recentRes.rows) recent.push(await mapRun(userId, row));
    return c.json({ best, recent } satisfies AttackedOverview);
  });

  app.get('/runs/:id', async c => {
    const userId = c.get('user').id;
    const found = await getRun(userId, c.req.param('id'));
    if (!found) return c.json({ error: 'Not found' }, 404);
    const runRow = await autoFinish(userId, found);
    const run = await mapRun(userId, runRow);
    if (run.status === 'finished') return c.json({ run } satisfies AttackedRunState);
    const pending = await pendingExercise(userId, run.id);
    return c.json(
      (pending
        ? { run, exercise: pending.exercise, progress: pending.progress }
        : { run }) satisfies AttackedRunState,
    );
  });

  app.post('/runs/:id/click', async c => {
    const userId = c.get('user').id;
    const found = await getRun(userId, c.req.param('id'));
    if (!found) return c.json({ error: 'Not found' }, 404);
    const runRow = await autoFinish(userId, found);
    if (String(runRow.status) !== 'active') return c.json({ error: 'Run is finished' }, 409);

    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const body = json.body;
    if (typeof body !== 'object' || body === null) return c.json({ error: 'Expected an object' }, 422);
    const input = body as Record<string, unknown>;
    const exerciseId = typeof input.exerciseId === 'string' ? input.exerciseId : '';
    const square = typeof input.square === 'string' ? input.square : '';
    if (!exerciseId) return c.json({ error: 'exerciseId is required' }, 422);
    if (!SQUARE.test(square)) return c.json({ error: 'square must be a board square' }, 422);

    const exRes = await db.execute({
      sql: `SELECT e.* FROM attacked_exercises e
            JOIN attacked_runs r ON r.id = e.run_id
            WHERE e.id = ? AND e.run_id = ? AND r.user_id = ?`,
      args: [exerciseId, String(runRow.id), userId],
    });
    const exercise = exRes.rows[0];
    if (!exercise) return c.json({ error: 'Not found' }, 404);
    if (exercise.solved_at != null || exercise.gave_up_at != null) {
      return c.json({ error: 'Exercise already finished' }, 409);
    }

    const solution = parseSolution(exercise);
    const levelIndex = Number(exercise.level_index ?? 0);
    const current = solution[levelIndex];
    if (!current) return c.json({ error: 'Exercise state is invalid' }, 500);
    const foundSquares = parseFound(exercise);

    // Already-found squares are idempotent (no wrong click, no corruption).
    if (foundSquares.includes(square)) {
      return c.json({
        correct: true,
        level: current.level,
        levelComplete: false,
        exerciseComplete: false,
        progress: levelState(solution, levelIndex, foundSquares),
        run: await mapRun(userId, await reloadRun(userId, String(runRow.id))),
      } satisfies AttackedClickResult);
    }

    if (!current.squares.includes(square)) {
      await db.execute({
        sql: 'UPDATE attacked_exercises SET wrong_clicks = wrong_clicks + 1 WHERE id = ? AND solved_at IS NULL AND gave_up_at IS NULL',
        args: [exerciseId],
      });
      return c.json({
        correct: false,
        level: current.level,
        levelComplete: false,
        exerciseComplete: false,
        progress: levelState(solution, levelIndex, foundSquares),
        run: await mapRun(userId, await reloadRun(userId, String(runRow.id))),
      } satisfies AttackedClickResult);
    }

    const nextFound = [...foundSquares, square].sort();
    const levelComplete = nextFound.length === current.squares.length;
    if (!levelComplete) {
      await db.execute({
        sql: 'UPDATE attacked_exercises SET found = ? WHERE id = ? AND solved_at IS NULL AND gave_up_at IS NULL',
        args: [JSON.stringify(nextFound), exerciseId],
      });
      return c.json({
        correct: true,
        level: current.level,
        levelComplete: false,
        exerciseComplete: false,
        progress: levelState(solution, levelIndex, nextFound),
        run: await mapRun(userId, await reloadRun(userId, String(runRow.id))),
      } satisfies AttackedClickResult);
    }

    const nextLevelIndex = levelIndex + 1;
    const exerciseComplete = nextLevelIndex >= solution.length;
    if (!exerciseComplete) {
      await db.execute({
        sql: 'UPDATE attacked_exercises SET level_index = ?, found = ? WHERE id = ? AND solved_at IS NULL AND gave_up_at IS NULL',
        args: [nextLevelIndex, '[]', exerciseId],
      });
      return c.json({
        correct: true,
        level: current.level,
        levelComplete: true,
        exerciseComplete: false,
        progress: levelState(solution, nextLevelIndex, []),
        run: await mapRun(userId, await reloadRun(userId, String(runRow.id))),
      } satisfies AttackedClickResult);
    }

    // Complete exercise: award score once. Race-safe via solved_at IS NULL guard.
    const wrongRes = await db.execute({
      sql: 'SELECT wrong_clicks FROM attacked_exercises WHERE id = ?',
      args: [exerciseId],
    });
    const wrongClicks = Number(wrongRes.rows[0]?.wrong_clicks ?? 0);
    const points = ATTACKED_SCORE(wrongClicks);
    const now = Date.now();
    const solved = await db.execute({
      sql: `UPDATE attacked_exercises SET solved_at = ?, found = ?
            WHERE id = ? AND solved_at IS NULL AND gave_up_at IS NULL`,
      args: [now, JSON.stringify(nextFound), exerciseId],
    });
    if (solved.rowsAffected === 0) return c.json({ error: 'Exercise already finished' }, 409);

    await db.batch(
      [
        {
          sql: 'UPDATE attacked_runs SET score = score + ? WHERE id = ? AND user_id = ?',
          args: [points, String(runRow.id), userId],
        },
        ...(await ratingEventStatements(
          db,
          exerciseId,
          userId,
          'attackedPieces',
          'attackedPieces',
          ratingEventKey('attacked-pieces:solve', userId, exerciseId),
          Number(exercise.puzzle_rating),
          Number(exercise.puzzle_deviation),
          true,
          now,
        )),
      ],
      'write',
    );

    const run = await mapRun(userId, await reloadRun(userId, String(runRow.id)));
    let next: { exercise: AttackedExercise; progress: AttackedLevelState } | undefined;
    try {
      next = await serveNext(userId, await reloadRun(userId, String(runRow.id)));
    } catch (err) {
      console.warn('Failed to generate the next attacked-pieces exercise', err);
    }
    return c.json({
      correct: true,
      level: current.level,
      levelComplete: true,
      exerciseComplete: true,
      run,
      ...(next ? { nextExercise: next.exercise, nextProgress: next.progress } : {}),
    } satisfies AttackedClickResult);
  });

  app.post('/runs/:id/give-up', async c => {
    const userId = c.get('user').id;
    const found = await getRun(userId, c.req.param('id'));
    if (!found) return c.json({ error: 'Not found' }, 404);
    const runRow = await autoFinish(userId, found);
    if (String(runRow.status) !== 'active') return c.json({ error: 'Run is finished' }, 409);

    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const body = json.body;
    if (typeof body !== 'object' || body === null) return c.json({ error: 'Expected an object' }, 422);
    const input = body as Record<string, unknown>;
    const exerciseId = typeof input.exerciseId === 'string' ? input.exerciseId : '';
    if (!exerciseId) return c.json({ error: 'exerciseId is required' }, 422);

    const exRes = await db.execute({
      sql: `SELECT e.* FROM attacked_exercises e
            JOIN attacked_runs r ON r.id = e.run_id
            WHERE e.id = ? AND e.run_id = ? AND r.user_id = ?`,
      args: [exerciseId, String(runRow.id), userId],
    });
    const exercise = exRes.rows[0];
    if (!exercise) return c.json({ error: 'Not found' }, 404);
    if (exercise.solved_at != null || exercise.gave_up_at != null) {
      return c.json({ error: 'Exercise already finished' }, 409);
    }

    const now = Date.now();
    const gaveUp = await db.execute({
      sql: 'UPDATE attacked_exercises SET gave_up_at = ? WHERE id = ? AND solved_at IS NULL AND gave_up_at IS NULL',
      args: [now, exerciseId],
    });
    if (gaveUp.rowsAffected === 0) return c.json({ error: 'Exercise already finished' }, 409);

    await db.batch(
      await ratingEventStatements(
        db,
        exerciseId,
        userId,
        'attackedPieces',
        'attackedPieces',
        ratingEventKey('attacked-pieces:give-up', userId, exerciseId),
        Number(exercise.puzzle_rating),
        Number(exercise.puzzle_deviation),
        false,
        now,
      ),
      'write',
    );

    const run = await mapRun(userId, await reloadRun(userId, String(runRow.id)));
    let next: { exercise: AttackedExercise; progress: AttackedLevelState } | undefined;
    try {
      next = await serveNext(userId, await reloadRun(userId, String(runRow.id)));
    } catch (err) {
      console.warn('Failed to generate the next attacked-pieces exercise', err);
    }
    return c.json({
      run,
      solution: parseSolution(exercise),
      ...(next ? { nextExercise: next.exercise, nextProgress: next.progress } : {}),
    } satisfies AttackedGiveUpResult);
  });

  app.post('/runs/:id/finish', async c => {
    const userId = c.get('user').id;
    const found = await getRun(userId, c.req.param('id'));
    if (!found) return c.json({ error: 'Not found' }, 404);
    if (String(found.status) === 'active') {
      await db.execute({
        sql: `UPDATE attacked_runs SET status = 'finished', finished_at = ?
              WHERE id = ? AND user_id = ? AND status = 'active'`,
        args: [Date.now(), String(found.id), userId],
      });
    }
    return c.json(await mapRun(userId, await reloadRun(userId, String(found.id))));
  });

  return app;
}
