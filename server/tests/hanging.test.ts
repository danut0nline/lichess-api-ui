// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Chess, type Square } from 'chess.js';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import { generateExercise, seeCapture, type GeneratedExercise } from '../hangingExercises.ts';
import { HANG_POINTS, HANG_TIME_LIMIT_MS, HANG_WRONG_LIMIT } from '../../shared/hanging.ts';
import type {
  HangingAnswer,
  HangingAnswerResult,
  HangingOverview,
  HangingRun,
  HangingRunState,
  HangingStartResult,
} from '../../shared/hanging.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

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

interface SeedPuzzle {
  fen: string;
  moves: string;
}

const setup = async (puzzles: SeedPuzzle[] = []) => {
  const db = await createTestDb();
  for (let i = 0; i < puzzles.length; i++) {
    await db.execute({
      sql: 'INSERT INTO puzzles (id, fen, moves, rating) VALUES (?, ?, ?, ?)',
      args: [`p${i + 1}`, puzzles[i].fen, puzzles[i].moves, 1000 + i],
    });
  }
  const config = loadConfig({
    APP_URL: 'http://localhost:8080',
    TOKEN_ENCRYPTION_KEY: KEY,
    COOKIE_SECURE: 'false',
  });
  const app = createApp({ db, config });
  const now = Date.now();
  await db.execute({
    sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
    args: ['alice', 'Alice', now, now],
  });
  const cookie = `liu_session=${await createSession(db, 'alice', 60_000)}`;
  return { app, db, cookie };
};

// Crafted positions used by both the generation invariants and the API flow.
// T1: the pawn on a5 blocks the black rook; axb6 (or a6) unblocks Rxa4.
const T1_FEN = 'r7/4k3/1n6/P7/Q7/8/8/4K3 w - - 0 1';
// T2: Lichess move lists start with the opponent's setup move and end with the
// solver's move. Black brings the knight out, White centralizes the queen, and
// after ...Ne4 the queen wins the knight: 2... Ne4 3. Qxe4.
const T2_FEN = '6k1/7n/8/8/8/8/8/Q6K b - - 0 1';
const T2_MOVES = 'h7f6 a1d4 f6e4 d4e4';
// T3: the rook on a1 is undefended, the knight on b1 is defended by it.
const T3_FEN = '4k3/8/8/8/8/8/8/RN2K3 w - - 0 1';

const uciMove = (uci: string): { from: Square; to: Square; promotion?: string } => ({
  from: uci.slice(0, 2) as Square,
  to: uci.slice(2, 4) as Square,
  ...(uci.length > 4 ? { promotion: uci[4] } : {}),
});

const stripMoveNumber = (san: string): string => san.replace(/^\d+\.(\.\.)?\s*/, '');

const checkOneMoveBlunder = (ex: GeneratedExercise) => {
  expect(ex.payload.kind).toBe('oneMoveBlunder');
  if (ex.answer.kind !== 'moves') throw new Error('oneMoveBlunder answers with moves');
  expect(ex.answer.moves).toHaveLength(2);
  const game = new Chess(ex.fen);
  game.move(uciMove(ex.answer.moves[0]));
  const refutation = uciMove(ex.answer.moves[1]);
  expect(seeCapture(game, refutation.from, refutation.to)).toBeGreaterThanOrEqual(1);
  const capture = game.move(refutation);
  expect(capture.captured).toBeDefined();
};

const checkVariationBlunder = (ex: GeneratedExercise) => {
  expect(ex.payload.kind).toBe('variationBlunder');
  if (ex.payload.kind !== 'variationBlunder') return;
  if (ex.answer.kind !== 'squares') throw new Error('variationBlunder answers with squares');
  const game = new Chess(ex.fen);
  for (const token of ex.payload.lineSan) game.move(stripMoveNumber(token));
  expect(ex.payload.winningColor).toBe(game.turn() === 'w' ? 'white' : 'black');
  const [from, to] = ex.answer.squares as [Square, Square];
  const legal = game.moves({ verbose: true }).filter(move => move.from === from && move.to === to);
  expect(legal.length).toBeGreaterThan(0);
  const see = legal[0].captured !== undefined ? seeCapture(game, from, to) : 0;
  game.move({ from, to, ...(legal[0].promotion ? { promotion: legal[0].promotion } : {}) });
  expect(game.isCheckmate() || see > 0).toBe(true);
};

const checkLoosePieces = (ex: GeneratedExercise) => {
  expect(ex.payload.kind).toBe('loosePieces');
  if (ex.payload.kind !== 'loosePieces') return;
  if (ex.answer.kind !== 'squares') throw new Error('loosePieces answers with squares');
  const side = ex.payload.color === 'white' ? 'w' : 'b';
  const game = new Chess(ex.fen);
  const marked = ex.answer.squares as Square[];
  expect(marked.length).toBeGreaterThanOrEqual(1);
  expect(marked.length).toBeLessThanOrEqual(5);
  for (const square of marked) {
    const piece = game.get(square);
    expect(piece).toBeDefined();
    expect(piece?.color).toBe(side);
    expect(piece?.type).not.toBe('p');
    expect(piece?.type).not.toBe('k');
    expect(game.attackers(square, side)).toHaveLength(0);
  }
  const others: Square[] = [];
  for (const rank of game.board()) {
    for (const entry of rank) {
      if (!entry || entry.color !== side || entry.type === 'p' || entry.type === 'k') continue;
      if (!marked.includes(entry.square)) others.push(entry.square);
    }
  }
  for (const square of others) expect(game.attackers(square, side).length).toBeGreaterThan(0);
};

const checkExercise = (ex: GeneratedExercise) => {
  expect(() => new Chess(ex.fen)).not.toThrow();
  if (ex.type === 'oneMoveBlunder') checkOneMoveBlunder(ex);
  else if (ex.type === 'variationBlunder') checkVariationBlunder(ex);
  else checkLoosePieces(ex);
};

// 40 positions: many copies of the crafted ones plus varied positions from
// short legal games, so candidate selection has something to chew on.
const seedPositions = (): SeedPuzzle[] => {
  const rows: SeedPuzzle[] = [];
  for (let i = 0; i < 8; i++) rows.push({ fen: T1_FEN, moves: '' });
  for (let i = 0; i < 8; i++) rows.push({ fen: T2_FEN, moves: T2_MOVES });
  for (let i = 0; i < 8; i++) rows.push({ fen: T3_FEN, moves: '' });
  const lines = [
    ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'],
    ['d4', 'd5', 'c4', 'e6', 'Nc3', 'Nf6'],
    ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4'],
    ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'],
  ];
  for (let i = 0; i < 16; i++) {
    const game = new Chess();
    const line = lines[i % lines.length];
    for (const san of line.slice(0, 2 + (i % (line.length - 1)))) game.move(san);
    rows.push({ fen: game.fen(), moves: '' });
  }
  return rows;
};

describe('seeCapture', () => {
  it('values a free capture and restores the position', () => {
    const game = new Chess('4k3/8/8/4p3/4R3/8/8/4K3 w - - 0 1');
    const before = game.fen();
    expect(seeCapture(game, 'e4', 'e5')).toBe(1);
    expect(game.fen()).toBe(before);
  });

  it('subtracts the opponent best recapture', () => {
    const game = new Chess('4k3/8/3p4/4p3/4R3/8/8/4K3 w - - 0 1');
    expect(seeCapture(game, 'e4', 'e5')).toBe(-4);
  });
});

describe('exercise generation', () => {
  it('produces exercises of every type that satisfy the invariants', async () => {
    const { db } = await setup(seedPositions());
    const types = ['oneMoveBlunder', 'variationBlunder', 'loosePieces'] as const;
    for (const type of types) {
      let produced = 0;
      for (let i = 0; i < 12; i++) {
        const exercise = await generateExercise(db, type, 2);
        if (!exercise) continue;
        produced++;
        expect(exercise.type).toBe(type);
        checkExercise(exercise);
      }
      expect(produced).toBeGreaterThan(0);
    }
  }, 60_000);

  it('returns undefined when the puzzle library is empty', async () => {
    const { db } = await setup();
    expect(await generateExercise(db, 'oneMoveBlunder')).toBeUndefined();
  });
});

describe('hanging api', { timeout: 30_000 }, () => {
  it('requires a session', async () => {
    const { app } = await setup();
    const res = await app.request('http://localhost/api/hanging/runs');
    expect(res.status).toBe(401);
  });

  it('serves exercises without answers, scores them, finishes and lists the run', async () => {
    const { app, db, cookie } = await setup([
      { fen: T1_FEN, moves: '' },
      { fen: T2_FEN, moves: T2_MOVES },
      { fen: T3_FEN, moves: '' },
    ]);

    const created = await postJson(app, cookie, '/api/hanging/runs', { mode: 'timed' });
    expect(created.status).toBe(201);
    const start = await jsonOf<HangingStartResult>(created);
    expect(start.run.mode).toBe('timed');
    expect(start.run.status).toBe('active');
    expect(start.run.score).toBe(0);
    expect(start.run.solved).toBe(0);
    expect(start.run.byType.map(stat => stat.type)).toEqual([
      'oneMoveBlunder',
      'variationBlunder',
      'loosePieces',
    ]);
    expect(start.exercise.position).toBe(1);
    expect(start.exercise.type).toBe('oneMoveBlunder');
    expect(start.exercise).not.toHaveProperty('answer');
    expect(start.exercise.orientation).toBe(start.exercise.fen.split(' ')[1] === 'b' ? 'black' : 'white');

    const loaded = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    expect(loaded.run.id).toBe(start.run.id);
    expect(loaded.exercise?.id).toBe(start.exercise.id);

    const wrong = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: { kind: 'moves', moves: ['a1a2', 'a1a2'] },
    });
    expect(wrong.status).toBe(200);
    const wrongResult = await jsonOf<HangingAnswerResult>(wrong);
    expect(wrongResult.correct).toBe(false);
    expect(wrongResult.run.score).toBe(0);
    expect(wrongResult.run.byType.find(stat => stat.type === 'oneMoveBlunder')?.wrong).toBe(1);

    const stored = await db.execute({
      sql: 'SELECT answer FROM hanging_exercises WHERE id = ?',
      args: [start.exercise.id],
    });
    const answer = JSON.parse(String(stored.rows[0].answer)) as HangingAnswer;
    const correct = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer,
    });
    expect(correct.status).toBe(200);
    const correctResult = await jsonOf<HangingAnswerResult>(correct);
    expect(correctResult.correct).toBe(true);
    expect(correctResult.run.score).toBe(HANG_POINTS.oneMoveBlunder);
    expect(correctResult.run.solved).toBe(1);
    const appRating = await getJson<{ games: number; wins: number; losses: number }>(
      app,
      cookie,
      '/api/rating/overview',
    );
    expect(appRating).toMatchObject({ games: 1, wins: 0, losses: 1 });
    expect(correctResult.nextExercise?.position).toBe(2);
    expect(correctResult.nextExercise?.type).toBe('variationBlunder');

    const duplicate = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer,
    });
    expect(duplicate.status).toBe(409);

    const finishedRes = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/finish`, {});
    expect(finishedRes.status).toBe(200);
    const finished = await jsonOf<HangingRun>(finishedRes);
    expect(finished.status).toBe('finished');
    expect(finished.finishedAt).toBeDefined();

    const overview = await getJson<HangingOverview>(app, cookie, '/api/hanging/runs');
    expect(overview.recent.map(run => run.id)).toContain(start.run.id);
    expect(overview.best).toHaveLength(1);
    expect(overview.best[0].runId).toBe(start.run.id);
    expect(overview.best[0].score).toBe(HANG_POINTS.oneMoveBlunder);
    expect(overview.best[0].solved).toBe(1);
  });

  it('scores a concurrently answered exercise only once', async () => {
    const { app, db, cookie } = await setup([{ fen: T1_FEN, moves: '' }]);
    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'untimed' }),
    );
    const stored = await db.execute({
      sql: 'SELECT answer FROM hanging_exercises WHERE id = ?',
      args: [start.exercise.id],
    });
    const answer = JSON.parse(String(stored.rows[0].answer)) as HangingAnswer;
    const submit = () =>
      postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
        exerciseId: start.exercise.id,
        answer,
      });

    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map(res => res.status).sort()).toEqual([200, 409]);

    const state = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    expect(state.run.score).toBe(HANG_POINTS.oneMoveBlunder);
    expect(state.run.solved).toBe(1);
  });

  it('reveals the solution after three wrong attempts and moves on with zero points', async () => {
    const { app, db, cookie } = await setup([
      { fen: T1_FEN, moves: '' },
      { fen: T2_FEN, moves: T2_MOVES },
    ]);

    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'untimed' }),
    );
    expect(start.exercise.wrongAttempts).toBe(0);

    const wrongAnswer = { kind: 'moves' as const, moves: ['a1a2', 'a1a2'] };
    for (let attempt = 1; attempt < HANG_WRONG_LIMIT; attempt++) {
      const res = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
        exerciseId: start.exercise.id,
        answer: wrongAnswer,
      });
      expect(res.status).toBe(200);
      const body = await jsonOf<HangingAnswerResult>(res);
      expect(body.correct).toBe(false);
      expect(body.reveal).not.toBe(true);
      expect(body.wrongAttempts).toBe(attempt);
      expect(body.run.score).toBe(0);
    }

    const third = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: wrongAnswer,
    });
    expect(third.status).toBe(200);
    const revealed = await jsonOf<HangingAnswerResult>(third);
    expect(revealed.correct).toBe(false);
    expect(revealed.reveal).toBe(true);
    expect(revealed.wrongAttempts).toBe(HANG_WRONG_LIMIT);
    expect(revealed.answer?.kind).toBe('moves');
    expect(revealed.run.score).toBe(0);
    expect(revealed.run.solved).toBe(0);
    expect(revealed.nextExercise?.position).toBe(2);

    const stored = await db.execute({
      sql: 'SELECT solved_at, gave_up_at, wrong_attempts FROM hanging_exercises WHERE id = ?',
      args: [start.exercise.id],
    });
    expect(stored.rows[0]?.solved_at).toBeNull();
    expect(Number(stored.rows[0]?.gave_up_at)).toBeGreaterThan(0);
    expect(Number(stored.rows[0]?.wrong_attempts)).toBe(HANG_WRONG_LIMIT);

    const after = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: wrongAnswer,
    });
    expect(after.status).toBe(409);
  });

  it('rejects an invalid mode and malformed answers', async () => {
    const { app, cookie } = await setup([{ fen: T1_FEN, moves: '' }]);
    const invalidMode = await postJson(app, cookie, '/api/hanging/runs', { mode: 'blitz' });
    expect(invalidMode.status).toBe(422);

    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'untimed' }),
    );
    const oneMove = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: { kind: 'moves', moves: ['e2e4'] },
    });
    expect(oneMove.status).toBe(422);
    const badSquare = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: { kind: 'squares', squares: ['z9'] },
    });
    expect(badSquare.status).toBe(422);
    const duplicateSquares = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: { kind: 'squares', squares: ['a1', 'a1'] },
    });
    expect(duplicateSquares.status).toBe(422);
  });

  it('returns 503 when no exercise can be generated', async () => {
    const { app, cookie } = await setup();
    const res = await postJson(app, cookie, '/api/hanging/runs', { mode: 'timed' });
    expect(res.status).toBe(503);
    const overview = await getJson<HangingOverview>(app, cookie, '/api/hanging/runs');
    expect(overview.recent).toHaveLength(0);
  });

  it('auto-finishes an expired timed run and refuses further answers', async () => {
    const { app, db, cookie } = await setup([{ fen: T1_FEN, moves: '' }]);
    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'timed' }),
    );
    await db.execute({
      sql: 'UPDATE hanging_runs SET started_at = ? WHERE id = ?',
      args: [Date.now() - HANG_TIME_LIMIT_MS - 1, start.run.id],
    });
    const state = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    expect(state.run.status).toBe('finished');
    expect(state.run.finishedAt).toBeDefined();
    expect(state.exercise).toBeUndefined();
    const answer = await postJson(app, cookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: { kind: 'moves', moves: ['a1a2', 'a1a2'] },
    });
    expect(answer.status).toBe(409);
  });

  it('does not create an exercise on GET when none is pending', async () => {
    const { app, db, cookie } = await setup([{ fen: T1_FEN, moves: '' }]);
    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'untimed' }),
    );
    await db.execute({ sql: 'DELETE FROM hanging_exercises WHERE run_id = ?', args: [start.run.id] });

    const state = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    expect(state.run.id).toBe(start.run.id);
    expect(state.exercise).toBeUndefined();
    const count = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM hanging_exercises WHERE run_id = ?',
      args: [start.run.id],
    });
    expect(Number(count.rows[0]?.n ?? 0)).toBe(0);
  });

  it('re-serves the pending exercise on repeated GETs without inserting more', async () => {
    const { app, db, cookie } = await setup([{ fen: T1_FEN, moves: '' }]);
    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'untimed' }),
    );
    const first = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    const second = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    expect(first.exercise?.id).toBe(start.exercise.id);
    expect(second.exercise?.id).toBe(start.exercise.id);
    const count = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM hanging_exercises WHERE run_id = ?',
      args: [start.run.id],
    });
    expect(Number(count.rows[0]?.n ?? 0)).toBe(1);
  });

  it('does not expose or modify another user run', async () => {
    const { app, db, cookie } = await setup([{ fen: T1_FEN, moves: '' }]);
    const start = await jsonOf<HangingStartResult>(
      await postJson(app, cookie, '/api/hanging/runs', { mode: 'untimed' }),
    );
    const now = Date.now();
    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', now, now],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;
    const seen = await app.request(`http://localhost/api/hanging/runs/${start.run.id}`, authed(bobCookie));
    expect(seen.status).toBe(404);
    const answered = await postJson(app, bobCookie, `/api/hanging/runs/${start.run.id}/answers`, {
      exerciseId: start.exercise.id,
      answer: { kind: 'moves', moves: ['a1a2', 'a1a2'] },
    });
    expect(answered.status).toBe(404);
    const finished = await postJson(app, bobCookie, `/api/hanging/runs/${start.run.id}/finish`, {});
    expect(finished.status).toBe(404);

    const owned = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM hanging_exercises WHERE run_id = ?',
      args: [start.run.id],
    });
    expect(Number(owned.rows[0]?.n ?? 0)).toBe(1);
    const aliceRun = await getJson<HangingRunState>(app, cookie, `/api/hanging/runs/${start.run.id}`);
    expect(aliceRun.run.status).toBe('active');
    expect(aliceRun.exercise?.id).toBe(start.exercise.id);

    const unknown = await app.request('http://localhost/api/hanging/runs/nope', authed(cookie));
    expect(unknown.status).toBe(404);
  });
});
