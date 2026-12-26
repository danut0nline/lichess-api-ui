// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import { attackedExerciseFromFen } from '../attackedPiecesExercises.ts';
import type {
  AttackedClickResult,
  AttackedGiveUpResult,
  AttackedOverview,
  AttackedStartResult,
} from '../../shared/attackedPieces.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

const authed = (cookie: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set('Cookie', cookie);
  headers.set('X-Requested-With', 'fetch');
  return { ...init, headers };
};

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

const getJson = async <T>(app: ReturnType<typeof createApp>, cookie: string, path: string): Promise<T> =>
  jsonOf<T>(await app.request(`http://localhost${path}`, authed(cookie)));

const setup = async (fen: string) => {
  const db = await createTestDb();
  // Seed many copies so generation always finds a usable position.
  for (let i = 0; i < 40; i++) {
    await db.execute({
      sql: 'INSERT INTO puzzles (id, fen, moves, rating) VALUES (?, ?, ?, ?)',
      args: [`p${i + 1}`, fen, '', 1500],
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

// White to move: c3 is attacked once (c8 rook). f3 is attacked twice (g4 pawn, h3 rook).
const FEN = '2r3k1/8/8/8/6p1/2R2P1r/6P1/6K1 w - - 0 1';

describe('attacked pieces API', () => {
  it('starts a run and serves an exercise with level progress', async () => {
    const { app, cookie } = await setup(FEN);
    const res = await postJson(app, cookie, '/api/attacked-pieces/runs', { mode: 'untimed' });
    expect(res.status).toBe(201);
    const body = await jsonOf<AttackedStartResult>(res);
    expect(body.run.mode).toBe('untimed');
    expect(body.exercise.orientation).toBe('white');
    expect(body.progress.level).toBe(1);
    expect(body.progress.targetCount).toBeGreaterThan(0);
  });

  it('progresses through levels and completes the exercise', async () => {
    const expected = attackedExerciseFromFen(FEN)!;
    const { app, cookie } = await setup(FEN);
    const start = await jsonOf<AttackedStartResult>(
      await postJson(app, cookie, '/api/attacked-pieces/runs', { mode: 'untimed' }),
    );

    let runId = start.run.id;
    let exerciseId = start.exercise.id;
    let last: AttackedClickResult | undefined;

    // walk solution levels in order
    for (const level of expected.solution) {
      for (let i = 0; i < level.squares.length; i++) {
        const res = await postJson(app, cookie, `/api/attacked-pieces/runs/${runId}/click`, {
          exerciseId,
          square: level.squares[i],
        });
        expect(res.status).toBe(200);
        last = await jsonOf<AttackedClickResult>(res);
        expect(last.correct).toBe(true);
        expect(last.level).toBe(level.level);
        const isLastSquare = i === level.squares.length - 1;
        expect(last.levelComplete).toBe(isLastSquare);
      }
    }

    expect(last?.exerciseComplete).toBe(true);
    expect(last?.run.solved).toBe(1);
    expect(last?.run.score).toBe(10); // no wrong clicks
    // next exercise served (pool still has positions)
    expect(last?.nextExercise?.id).toBeTruthy();
    expect(last?.nextProgress?.level).toBeGreaterThan(0);
  });

  it('records wrong clicks without corrupting progress', async () => {
    const expected = attackedExerciseFromFen(FEN)!;
    const { app, cookie } = await setup(FEN);
    const start = await jsonOf<AttackedStartResult>(
      await postJson(app, cookie, '/api/attacked-pieces/runs', { mode: 'untimed' }),
    );
    const runId = start.run.id;
    const exerciseId = start.exercise.id;
    const firstLevel = expected.solution[0];

    // wrong click (empty square not in targets)
    const wrong = await jsonOf<AttackedClickResult>(
      await postJson(app, cookie, `/api/attacked-pieces/runs/${runId}/click`, { exerciseId, square: 'a1' }),
    );
    expect(wrong.correct).toBe(false);
    expect(wrong.progress?.found).toEqual([]);
    expect(wrong.run.wrong).toBe(1);

    // correct click still works
    const ok = await jsonOf<AttackedClickResult>(
      await postJson(app, cookie, `/api/attacked-pieces/runs/${runId}/click`, {
        exerciseId,
        square: firstLevel.squares[0],
      }),
    );
    expect(ok.correct).toBe(true);
    expect(ok.levelComplete).toBe(true);
    // advanced to next level (this FEN has 2 levels)
    expect(ok.exerciseComplete).toBe(false);
    expect(ok.progress?.level).toBe(expected.solution[1].level);
  });

  it('give up reveals solution and serves next exercise', async () => {
    const { app, cookie } = await setup(FEN);
    const start = await jsonOf<AttackedStartResult>(
      await postJson(app, cookie, '/api/attacked-pieces/runs', { mode: 'untimed' }),
    );
    const res = await postJson(app, cookie, `/api/attacked-pieces/runs/${start.run.id}/give-up`, {
      exerciseId: start.exercise.id,
    });
    expect(res.status).toBe(200);
    const body = await jsonOf<AttackedGiveUpResult>(res);
    expect(body.solution.length).toBeGreaterThan(0);
    expect(body.solution[0].squares.length).toBeGreaterThan(0);
    expect(body.run.solved).toBe(0);
    expect(body.nextExercise?.id).toBeTruthy();
  });

  it('requires auth and scopes runs to user', async () => {
    const { app, cookie, db } = await setup(FEN);
    const start = await jsonOf<AttackedStartResult>(
      await postJson(app, cookie, '/api/attacked-pieces/runs', { mode: 'untimed' }),
    );
    // other user
    const now = Date.now();
    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', now, now],
    });
    const bob = `liu_session=${await createSession(db, 'bob', 60_000)}`;
    const res = await app.request(`http://localhost/api/attacked-pieces/runs/${start.run.id}`, authed(bob));
    expect(res.status).toBe(404);

    const noAuth = await app.request(`http://localhost/api/attacked-pieces/runs/${start.run.id}`);
    expect(noAuth.status).toBe(401);
  });

  it('returns overview', async () => {
    const { app, cookie } = await setup(FEN);
    await postJson(app, cookie, '/api/attacked-pieces/runs', { mode: 'untimed' });
    const overview = await getJson<AttackedOverview>(app, cookie, '/api/attacked-pieces/runs');
    expect(overview.recent.length).toBe(1);
  });
});
