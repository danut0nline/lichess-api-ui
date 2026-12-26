import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { Row } from './db.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { requireUser, requireFetchHeader, type Env } from './middleware.ts';
import { readJsonBody, toInt, topWeakThemes } from './internal.ts';
import { fetchPuzzleActivity, fetchPuzzleRating, ReconnectError } from './lichess.ts';
import { pickPuzzlesExcludingReviewCards, puzzlesByIds, themesForPuzzles } from './puzzles.ts';
import { parsePlayedMoves, validatePlayedMoves } from './puzzleValidation.ts';
import { queueFailedPuzzleStatement, type SqlStatement } from './review.ts';
import { flushPendingSubmissions, submissionSummary } from './submissions.ts';
import { ratingEventKey, ratingEventStatements, skillTypeForSolveKind } from './rating.ts';
import { fetchLichessGamePgn } from './lichessGame.ts';
import {
  SOLVE_BAND,
  parseSolveMode,
  parseSolveSelection,
  solveKindForPosition,
  type SolveCounts,
  type SolveCreateInput,
  type SolveItem,
  type SolveKind,
  type SolveNext,
  type SolveOverview,
  type SolvePuzzleGame,
  type SolveResult,
  type SolveSectionCount,
  type SolveSession,
  type SolveSessionSummary,
  type SolveAttemptInput,
} from '../shared/solve.ts';

const MAX_ATTEMPT_MS = 60 * 60 * 1000;
const MAX_RATING = 4000;

interface PickedBand {
  ids: string[];
  ratingMin: number;
  ratingMax: number;
}

interface PendingSolveItem {
  position: number;
  kind: SolveKind;
  puzzleId: string;
}

export function solveRoutes(deps: { db: Db; config: Config; fetch: typeof fetch }): Hono<Env> {
  const { db, config, fetch: fetchImpl } = deps;
  const app = new Hono<Env>();
  app.use('*', requireUser(db));

  const getSessionRow = async (userId: string, sessionId: string): Promise<Row | undefined> => {
    const res = await db.execute({
      sql: 'SELECT * FROM solve_sessions WHERE id = ? AND user_id = ?',
      args: [sessionId, userId],
    });
    return res.rows[0];
  };

  const pickBand = async (
    userId: string,
    rating: number,
    count: number,
    opts: { themes?: string[]; excludeIds?: string[] } = {},
  ): Promise<PickedBand> => {
    const center = Math.min(MAX_RATING, Math.max(0, rating));
    let picked: PickedBand = {
      ids: [],
      ratingMin: Math.max(0, center - SOLVE_BAND),
      ratingMax: Math.min(MAX_RATING, center + SOLVE_BAND),
    };
    for (let radius = SOLVE_BAND; ; radius += SOLVE_BAND) {
      const ratingMin = Math.max(0, center - radius);
      const ratingMax = Math.min(MAX_RATING, center + radius);
      const ids = await pickPuzzlesExcludingReviewCards(db, {
        ratingMin,
        ratingMax,
        count,
        userId,
        ...opts,
      });
      picked = { ids, ratingMin, ratingMax };
      if (ids.length >= count || (ratingMin === 0 && ratingMax === MAX_RATING)) return picked;
    }
  };

  const itemOf = (row: Row, themes: Map<string, string[]>): SolveItem => {
    const puzzleId = String(row.puzzle_id);
    return {
      position: Number(row.position),
      kind: parseKind(row.kind),
      puzzleId,
      rating: row.rating == null ? 0 : Number(row.rating),
      themes: themes.get(puzzleId) ?? [],
      completed: row.completed_at != null,
      ...(row.result == null ? {} : { result: parseResult(row.result) }),
      ...(row.completed_at == null ? {} : { completedAt: Number(row.completed_at) }),
    };
  };

  // Counts come from one aggregate query so summaries never materialize every
  // item (and its themes) of a session just to count them.
  const countsForSession = async (sessionId: string): Promise<SolveCounts> => {
    const res = await db.execute({
      sql: `SELECT kind, result,
                   COUNT(*) AS total,
                   SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed
            FROM solve_session_items
            WHERE session_id = ?
            GROUP BY kind, result`,
      args: [sessionId],
    });
    const counts: SolveCounts = {
      total: 0,
      completed: 0,
      solved: 0,
      failed: 0,
      normal: emptySectionCount(),
      calculation: emptySectionCount(),
    };
    for (const row of res.rows) {
      const total = Number(row.total ?? 0);
      const completed = Number(row.completed ?? 0);
      const solved = row.result === 'solved' ? total : 0;
      const failed = row.result === 'failed' ? total : 0;
      const section = parseKind(row.kind) === 'calculation' ? counts.calculation : counts.normal;
      counts.total += total;
      counts.completed += completed;
      counts.solved += solved;
      counts.failed += failed;
      section.total += total;
      section.completed += completed;
      section.solved += solved;
      section.failed += failed;
    }
    return counts;
  };

  // Loads the items (and their themes) for many sessions with one items query
  // and one themes query instead of two queries per session.
  const sessionItemsFor = async (sessionIds: string[]): Promise<Map<string, SolveItem[]>> => {
    const bySession = new Map<string, SolveItem[]>();
    if (!sessionIds.length) return bySession;
    const res = await db.execute({
      sql: `SELECT i.session_id, i.position, i.kind, i.puzzle_id, i.completed_at, i.result, p.rating
            FROM solve_session_items i LEFT JOIN puzzles p ON p.id = i.puzzle_id
            WHERE i.session_id IN (${sessionIds.map(() => '?').join(', ')})
            ORDER BY i.session_id, i.position`,
      args: sessionIds,
    });
    const themes = await themesForPuzzles(
      db,
      res.rows.map(row => String(row.puzzle_id)),
    );
    for (const row of res.rows) {
      const sessionId = String(row.session_id);
      const item = itemOf(row, themes);
      const items = bySession.get(sessionId);
      if (items) items.push(item);
      else bySession.set(sessionId, [item]);
    }
    return bySession;
  };

  const sessionItems = async (sessionId: string): Promise<SolveItem[]> =>
    (await sessionItemsFor([sessionId])).get(sessionId) ?? [];

  const summaryFromRow = (
    row: Row,
    items: SolveItem[],
    counts: SolveCounts = countItems(items),
  ): SolveSessionSummary => {
    const focusThemes = parseFocusThemes(row.focus_themes);
    return {
      id: String(row.id),
      selection: parseSolveSelection(row.selection),
      mode: parseSolveMode(row.mode),
      ...(focusThemes.length ? { focusThemes } : {}),
      ...(row.puzzle_rating == null ? {} : { puzzleRating: Number(row.puzzle_rating) }),
      ...(row.rating_min == null ? {} : { ratingMin: Number(row.rating_min) }),
      ...(row.rating_max == null ? {} : { ratingMax: Number(row.rating_max) }),
      createdAt: Number(row.created_at),
      ...(row.finished_at == null ? {} : { finishedAt: Number(row.finished_at) }),
      counts,
    };
  };

  const summaryOfRow = async (row: Row, counts?: SolveCounts): Promise<SolveSessionSummary> =>
    summaryFromRow(row, [], counts ?? (await countsForSession(String(row.id))));

  const loadSession = async (userId: string, sessionId: string): Promise<SolveSession | undefined> => {
    const row = await getSessionRow(userId, sessionId);
    if (!row) return undefined;
    const items = await sessionItems(sessionId);
    return { ...summaryFromRow(row, items), items };
  };

  app.get('/overview', async c => {
    try {
      const rating = await fetchPuzzleRating(db, config, c.get('user').id, fetchImpl);
      if (rating === undefined)
        return c.json({
          needsReconnect: true,
          error:
            'Your Lichess account has no puzzle rating yet. Solve a rated puzzle to unlock puzzle solving.',
        } satisfies SolveOverview);
      return c.json({
        puzzleRating: rating,
        ratingMin: Math.max(0, rating - SOLVE_BAND),
        ratingMax: Math.min(MAX_RATING, rating + SOLVE_BAND),
        needsReconnect: false,
      } satisfies SolveOverview);
    } catch (err) {
      console.error('Failed to load the solve overview', err);
      return c.json({
        needsReconnect: true,
        error: 'Failed to load your Lichess puzzle rating',
      } satisfies SolveOverview);
    }
  });

  app.get('/sessions', async c => {
    const res = await db.execute({
      sql: 'SELECT * FROM solve_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20',
      args: [c.get('user').id],
    });
    const itemsBySession = await sessionItemsFor(res.rows.map(row => String(row.id)));
    const summaries = res.rows.map(row => summaryFromRow(row, itemsBySession.get(String(row.id)) ?? []));
    return c.json(summaries);
  });

  app.post('/sessions', async c => {
    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const parsed = validateCreate(json.body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 422);

    const userId = c.get('user').id;
    let rating: number | undefined;
    try {
      rating = await fetchPuzzleRating(db, config, userId, fetchImpl);
    } catch (err) {
      console.error('Failed to load the Lichess rating for a solve session', err);
      return c.json({ error: 'Failed to load your Lichess puzzle rating', needsReconnect: true }, 409);
    }
    if (rating === undefined)
      return c.json(
        {
          error:
            'Your Lichess account has no puzzle rating yet. Solve a rated puzzle to unlock puzzle solving.',
          needsReconnect: true,
        },
        409,
      );

    const focusThemes = parsed.selection === 'weakness' ? await topWeakThemes(db, userId) : [];
    const ratingMin = Math.max(0, rating - SOLVE_BAND);
    const ratingMax = Math.min(MAX_RATING, rating + SOLVE_BAND);

    const id = randomUUID();
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO solve_sessions
              (id, user_id, selection, mode, puzzle_rating, rating_min, rating_max, focus_themes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        userId,
        parsed.selection,
        parsed.mode,
        rating,
        ratingMin,
        ratingMax,
        JSON.stringify(focusThemes),
        now,
      ],
    });
    const row = await getSessionRow(userId, id);
    if (!row) {
      console.error('Solve session row missing right after insert', id);
      return c.json({ error: 'Failed to create the solve session' }, 500);
    }
    return c.json(await summaryOfRow(row), 201);
  });

  app.get('/sessions/:id', async c => {
    const session = await loadSession(c.get('user').id, c.req.param('id'));
    if (!session) return c.json({ error: 'Not found' }, 404);
    return c.json(session);
  });

  app.get('/sessions/:id/puzzles/:puzzleId/game', async c => {
    const userId = c.get('user').id;
    const sessionId = c.req.param('id');
    const puzzleId = c.req.param('puzzleId');
    if (!(await getSessionRow(userId, sessionId))) return c.json({ error: 'Not found' }, 404);

    const result = await db.execute({
      sql: `SELECT p.game_url FROM solve_session_items i
            JOIN puzzles p ON p.id = i.puzzle_id
            WHERE i.session_id = ? AND i.puzzle_id = ?`,
      args: [sessionId, puzzleId],
    });
    if (!result.rows[0]) return c.json({ error: 'Puzzle does not belong to this session' }, 404);
    const game = await fetchLichessGamePgn(result.rows[0].game_url, config, fetchImpl);
    if ('error' in game) return c.json({ error: game.error }, game.status);
    return c.json(game satisfies SolvePuzzleGame);
  });

  app.delete('/sessions/:id', async c => {
    const row = await getSessionRow(c.get('user').id, c.req.param('id'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    await db.batch(
      [
        { sql: 'DELETE FROM solve_attempts WHERE session_id = ?', args: [String(row.id)] },
        { sql: 'DELETE FROM solve_session_items WHERE session_id = ?', args: [String(row.id)] },
        {
          sql: 'DELETE FROM solve_sessions WHERE id = ? AND user_id = ?',
          args: [String(row.id), c.get('user').id],
        },
      ],
      'write',
    );
    return c.json({ ok: true });
  });

  app.get('/sessions/:id/next', async c => {
    const guard = requireFetchHeader(c);
    if (guard) return guard;
    const userId = c.get('user').id;
    const row = await getSessionRow(userId, c.req.param('id'));
    if (!row) return c.json({ error: 'Not found' }, 404);

    const sessionId = String(row.id);
    if (row.finished_at != null) {
      const summary = await summaryOfRow(row);
      return c.json({ done: true, session: summary } satisfies SolveNext);
    }

    // Materialize the items (with their themes) once: they drive the pending
    // puzzle, the summary counts and the served puzzle payload below.
    const items = await sessionItems(sessionId);
    const pending = items.find(entry => !entry.completed);
    let item: PendingSolveItem | undefined = pending
      ? { position: pending.position, kind: pending.kind, puzzleId: pending.puzzleId }
      : undefined;
    let themes: string[] | undefined = pending?.themes;

    if (!item) {
      const position = items.length;
      const mode = parseSolveMode(row.mode);
      const kind = solveKindForPosition(mode, position);
      const focusThemes = parseFocusThemes(row.focus_themes);
      const rating = row.puzzle_rating == null ? 1500 : Number(row.puzzle_rating);
      const excludeIds = items.map(entry => entry.puzzleId);

      let picked = await pickBand(userId, rating, 1, {
        excludeIds,
        ...(focusThemes.length ? { themes: focusThemes } : {}),
      });
      if (!picked.ids.length && focusThemes.length) {
        picked = await pickBand(userId, rating, 1, { excludeIds });
      }
      const puzzleId = picked.ids[0];
      if (!puzzleId) return c.json({ error: 'No more puzzles available for this session.' }, 422);

      await db.execute({
        sql: `INSERT INTO solve_session_items (session_id, position, kind, puzzle_id)
              VALUES (?, ?, ?, ?)`,
        args: [sessionId, position, kind, puzzleId],
      });
      item = { position, kind, puzzleId };
      const newThemes = (await themesForPuzzles(db, [puzzleId])).get(puzzleId) ?? [];
      themes = newThemes;
      // Keep the in-memory view in sync so the counts include the new item.
      items.push({ position, kind, puzzleId, rating: 0, themes: newThemes, completed: false });
    }

    const summary = await summaryOfRow(row, countItems(items));
    const puzzleId = item.puzzleId;
    const [puzzle] = await puzzlesByIds(db, [puzzleId]);
    if (!puzzle) return c.json({ error: 'Puzzle missing from library' }, 500);
    const kind = item.kind;
    const position = item.position;
    const total = Math.max(summary.counts.total, position + 1);
    return c.json({
      done: false,
      session: { ...summary, counts: { ...summary.counts, total } },
      puzzle: {
        ...puzzle,
        themes: themes ?? [],
        kind,
        mode: kind === 'calculation' ? 'completeCalculation' : 'normal',
        position,
        index: position + 1,
        total,
      },
    } satisfies SolveNext);
  });

  app.post('/sessions/:id/attempts', async c => {
    const row = await getSessionRow(c.get('user').id, c.req.param('id'));
    if (!row) return c.json({ error: 'Not found' }, 404);

    const json = await readJsonBody(c);
    if ('response' in json) return json.response;
    const parsed = validateAttempt(json.body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 422);

    const userId = c.get('user').id;
    const sessionId = String(row.id);
    const itemRes = await db.execute({
      sql: 'SELECT kind, completed_at FROM solve_session_items WHERE session_id = ? AND puzzle_id = ?',
      args: [sessionId, parsed.puzzleId],
    });
    const item = itemRes.rows[0];
    if (!item) return c.json({ error: 'Puzzle does not belong to this session' }, 422);
    if (item.completed_at != null) return c.json({ error: 'Puzzle already completed' }, 409);
    const skillType = skillTypeForSolveKind(String(item.kind));
    if (!skillType) return c.json({ error: 'Unsupported solve item type' }, 500);

    // SEC-16: verify the played moves match the puzzle solution.
    const [puzzle] = await puzzlesByIds(db, [parsed.puzzleId]);
    if (!puzzle) return c.json({ error: 'Puzzle missing from library' }, 500);
    const moveError = validatePlayedMoves(puzzle.moves, parsed.result, parsed.moves, parsed.failedAtMove);
    if (moveError) return c.json({ error: moveError }, 422);

    const now = Date.now();
    const attemptId = randomUUID();
    const statements: SqlStatement[] = [
      {
        sql: `INSERT INTO solve_attempts
                (id, session_id, user_id, puzzle_id, started_at, duration_ms, result, moves_played, failed_at_move)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          attemptId,
          sessionId,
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
        sql: `INSERT INTO lichess_submissions (attempt_id, user_id, run_id, puzzle_id, status, updated_at)
              VALUES (?, ?, '', ?, 'pending', ?)`,
        args: [attemptId, userId, parsed.puzzleId, now],
      },
      ...(await ratingEventStatements(
        db,
        attemptId,
        userId,
        'solve',
        skillType,
        ratingEventKey('solve', userId, `${sessionId}:${parsed.puzzleId}`),
        puzzle.rating,
        puzzle.ratingDeviation,
        parsed.result === 'solved',
        now,
      )),
      {
        sql: `UPDATE solve_session_items SET completed_at = ?, result = ?
              WHERE session_id = ? AND puzzle_id = ? AND completed_at IS NULL`,
        args: [now, parsed.result, sessionId, parsed.puzzleId],
      },
    ];
    if (parsed.result === 'failed') statements.push(queueFailedPuzzleStatement(userId, parsed.puzzleId, now));
    await db.batch(statements, 'write');

    // Infinite sessions are finished explicitly by the user.

    // Best-effort sync: the local attempt has already been recorded.
    try {
      await flushPendingSubmissions(db, config, fetchImpl, userId);
    } catch (err) {
      console.warn('Failed to sync puzzle result to Lichess', err);
    }

    const updated = await getSessionRow(userId, sessionId);
    if (!updated) return c.json({ error: 'Not found' }, 404);
    return c.json(await summaryOfRow(updated));
  });

  app.get('/history', async c => {
    try {
      const max = toInt(c.req.query('max'), 1) ?? 30;
      const items = await fetchPuzzleActivity(db, config, c.get('user').id, fetchImpl, Math.min(max, 200));
      return c.json(items);
    } catch (err) {
      console.error('Failed to load the puzzle history', err);
      const needsReconnect = err instanceof ReconnectError;
      const error = needsReconnect ? err.message : 'Failed to load the puzzle history';
      return c.json({ error, needsReconnect }, needsReconnect ? 401 : 502);
    }
  });

  app.post('/sessions/:id/finish', async c => {
    const row = await getSessionRow(c.get('user').id, c.req.param('id'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    const sessionId = String(row.id);
    if (row.finished_at == null) {
      await db.batch(
        [
          {
            sql: 'DELETE FROM solve_session_items WHERE session_id = ? AND completed_at IS NULL',
            args: [sessionId],
          },
          {
            sql: 'UPDATE solve_sessions SET finished_at = ? WHERE id = ? AND user_id = ?',
            args: [Date.now(), sessionId, c.get('user').id],
          },
        ],
        'write',
      );
    }
    const updated = await getSessionRow(c.get('user').id, sessionId);
    if (!updated) return c.json({ error: 'Not found' }, 404);
    return c.json(await summaryOfRow(updated));
  });

  app.get('/submissions', async c => c.json(await submissionSummary(db, c.get('user').id)));

  app.post('/submissions/retry', async c =>
    c.json(await flushPendingSubmissions(db, config, fetchImpl, c.get('user').id)),
  );

  return app;
}

const parseKind = (value: unknown): SolveKind => (value === 'calculation' ? 'calculation' : 'normal');

const parseResult = (value: unknown): SolveResult => (value === 'solved' ? 'solved' : 'failed');

const parseFocusThemes = (value: unknown): string[] => {
  if (value == null) return [];
  try {
    const parsed: unknown = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.filter((theme): theme is string => typeof theme === 'string') : [];
  } catch {
    return [];
  }
};

const emptySectionCount = (): SolveSectionCount => ({
  total: 0,
  completed: 0,
  solved: 0,
  failed: 0,
});

const sectionCount = (items: SolveItem[], kind: SolveKind): SolveSectionCount => {
  const matching = items.filter(item => item.kind === kind);
  return {
    total: matching.length,
    completed: matching.filter(item => item.completed).length,
    solved: matching.filter(item => item.result === 'solved').length,
    failed: matching.filter(item => item.result === 'failed').length,
  };
};

const countItems = (items: SolveItem[]): SolveCounts => ({
  total: items.length,
  completed: items.filter(item => item.completed).length,
  solved: items.filter(item => item.result === 'solved').length,
  failed: items.filter(item => item.result === 'failed').length,
  normal: sectionCount(items, 'normal'),
  calculation: sectionCount(items, 'calculation'),
});

const validateCreate = (body: unknown): SolveCreateInput | { error: string } => {
  if (typeof body !== 'object' || body === null) return { error: 'Expected an object' };
  const b = body as Record<string, unknown>;
  return {
    selection: parseSolveSelection(b.selection),
    mode: parseSolveMode(b.mode),
  };
};

const validateAttempt = (body: unknown): SolveAttemptInput | { error: string } => {
  if (typeof body !== 'object' || body === null) return { error: 'Expected an object' };
  const b = body as Record<string, unknown>;
  if (typeof b.puzzleId !== 'string' || !b.puzzleId) return { error: 'puzzleId is required' };
  const durationMs = toInt(b.durationMs, 0);
  if (durationMs === undefined || durationMs > MAX_ATTEMPT_MS) return { error: 'Invalid duration' };
  if (b.result !== 'solved' && b.result !== 'failed') return { error: 'result must be solved or failed' };
  const movesPlayed = toInt(b.movesPlayed, 0);
  if (movesPlayed === undefined) return { error: 'Invalid movesPlayed' };
  let failedAtMove: number | undefined;
  if (b.failedAtMove !== undefined) {
    failedAtMove = toInt(b.failedAtMove, 0);
    if (failedAtMove === undefined) return { error: 'Invalid failedAtMove' };
  }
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
