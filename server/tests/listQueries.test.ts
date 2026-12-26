// @vitest-environment node
// Regression tests for the list endpoints that used to run a query per row
// (PERF-03). Each endpoint is called with many parent rows and again with one,
// and the number of db.execute calls must be identical and small.
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import type { HangingOverview } from '../../shared/hanging.ts';
import type { SolveSessionSummary } from '../../shared/solve.ts';
import type { Run, WoodpeckerSet } from '../../shared/woodpecker.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const jsonOf = <T>(res: Response): Promise<T> => res.json() as Promise<T>;

// Wraps a client so tests can count db.execute calls. All other methods are
// delegated to the original client.
const countingDb = (db: Db) => {
  let count = 0;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === 'execute') {
        return (...args: Parameters<Db['execute']>) => {
          count++;
          return target.execute(...args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    db: wrapped,
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
};

const setup = async () => {
  const db = await createTestDb();
  const counted = countingDb(db);
  const config = loadConfig({
    APP_URL: 'http://localhost:8080',
    TOKEN_ENCRYPTION_KEY: KEY,
    COOKIE_SECURE: 'false',
  });
  const app = createApp({ db: counted.db, config });
  const now = Date.now();
  await db.execute({
    sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
    args: ['alice', 'Alice', now, now],
  });
  const cookie = `liu_session=${await createSession(db, 'alice', 60_000)}`;
  return { app, db, counted, cookie };
};

const getJson = async <T>(app: ReturnType<typeof createApp>, cookie: string, path: string): Promise<T> =>
  jsonOf<T>(await app.request(`http://localhost${path}`, { headers: { Cookie: cookie } }));

const seed = async (db: Db): Promise<void> => {
  const now = Date.now();
  for (let i = 1; i <= 4; i++) {
    await db.execute({
      sql: 'INSERT INTO puzzles (id, fen, moves, rating) VALUES (?, ?, ?, ?)',
      args: [`p${i}`, 'rk6/8/8/8/8/8/8/6K1 w - - 0 1', 'a1a2 a8a7', 1500],
    });
    await db.execute({
      sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?)',
      args: [`p${i}`, i % 2 ? 'fork' : 'pin'],
    });
  }

  // Woodpecker: one set with four runs, each with attempts in two rounds.
  await db.execute({
    sql: `INSERT INTO sets (id, user_id, name, themes, rating_min, rating_max, puzzle_count, repetitions, mode, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: ['s1', 'alice', 'Set', '["fork"]', 1000, 2000, 2, 2, 'normal', now],
  });
  for (let i = 1; i <= 2; i++)
    await db.execute({
      sql: 'INSERT INTO set_puzzles (set_id, puzzle_id, position) VALUES (?, ?, ?)',
      args: ['s1', `p${i}`, i - 1],
    });
  for (let run = 1; run <= 4; run++) {
    await db.execute({
      sql: 'INSERT INTO runs (id, set_id, user_id, seed, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
      args: [`r${run}`, 's1', 'alice', `seed${run}`, 'active', now - run],
    });
    for (let round = 1; round <= 2; round++)
      await db.execute({
        sql: `INSERT INTO attempts (id, run_id, puzzle_id, round, started_at, duration_ms, result)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          `a${run}-${round}`,
          `r${run}`,
          `p${round}`,
          round,
          now,
          1000,
          round === 1 ? 'solved' : 'failed',
        ],
      });
  }

  // Solve: six sessions with two items each.
  for (let session = 1; session <= 6; session++) {
    await db.execute({
      sql: `INSERT INTO solve_sessions (id, user_id, selection, mode, puzzle_rating, rating_min, rating_max, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [`ss${session}`, 'alice', 'random', 'mixed', 1500, 1400, 1600, now + session],
    });
    for (let position = 0; position < 2; position++)
      await db.execute({
        sql: `INSERT INTO solve_session_items (session_id, position, kind, puzzle_id, completed_at, result)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [
          `ss${session}`,
          position,
          position === 0 ? 'normal' : 'calculation',
          `p${position + 1}`,
          position === 0 ? now : null,
          position === 0 ? 'solved' : null,
        ],
      });
  }

  // Hanging: four runs with two exercises each.
  for (let run = 1; run <= 4; run++) {
    await db.execute({
      sql: `INSERT INTO hanging_runs (id, user_id, mode, status, score, started_at, finished_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [`hr${run}`, 'alice', run % 2 ? 'timed' : 'untimed', 'finished', run * 10, now - run, now],
    });
    const types = ['oneMoveBlunder', 'loosePieces'];
    for (let position = 0; position < types.length; position++)
      await db.execute({
        sql: `INSERT INTO hanging_exercises
                (id, run_id, position, type, fen, payload, answer, served_at, solved_at, wrong_attempts)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          `he${run}-${position}`,
          `hr${run}`,
          position,
          types[position],
          '8/8/8/8/8/8/8/K6k w - - 0 1',
          '{}',
          '{}',
          now,
          position === 0 ? now : null,
          position,
        ],
      });
  }
};

describe('list endpoints use set-based queries', () => {
  it('loads a woodpecker set and all of its runs in a constant number of queries', async () => {
    const { app, db, counted, cookie } = await setup();
    await seed(db);

    counted.reset();
    const populated = await getJson<{ set: WoodpeckerSet; runs: Run[] }>(
      app,
      cookie,
      '/api/woodpecker/sets/s1',
    );
    const populatedQueries = counted.queries();
    expect(populated.runs.map(run => run.id)).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(populated.runs[0].roundStats.map(stat => stat.round)).toEqual([1, 2]);
    expect(populated.runs[0].setSize).toBe(2);
    expect(populatedQueries).toBe(5);

    await db.execute(`DELETE FROM runs WHERE id != 'r1'`);
    counted.reset();
    const single = await getJson<{ set: WoodpeckerSet; runs: Run[] }>(app, cookie, '/api/woodpecker/sets/s1');
    expect(single.runs.map(run => run.id)).toEqual(['r1']);
    expect(counted.queries()).toBe(populatedQueries);
  });

  it('loads every solve session summary in a constant number of queries', async () => {
    const { app, db, counted, cookie } = await setup();
    await seed(db);

    counted.reset();
    const populated = await getJson<SolveSessionSummary[]>(app, cookie, '/api/solve/sessions');
    const populatedQueries = counted.queries();
    expect(populated.map(session => session.id)).toEqual(['ss6', 'ss5', 'ss4', 'ss3', 'ss2', 'ss1']);
    expect(populated[0].counts).toMatchObject({ total: 2, completed: 1, solved: 1 });
    expect(populatedQueries).toBe(4);

    await db.execute(`DELETE FROM solve_sessions WHERE id != 'ss6'`);
    counted.reset();
    const single = await getJson<SolveSessionSummary[]>(app, cookie, '/api/solve/sessions');
    expect(single.map(session => session.id)).toEqual(['ss6']);
    expect(counted.queries()).toBe(populatedQueries);
  });

  it('loads the hanging overview in a constant number of queries', async () => {
    const { app, db, counted, cookie } = await setup();
    await seed(db);

    counted.reset();
    const populated = await getJson<HangingOverview>(app, cookie, '/api/hanging/runs');
    const populatedQueries = counted.queries();
    expect(populated.recent.map(run => run.id)).toEqual(['hr1', 'hr2', 'hr3', 'hr4']);
    expect(populated.recent[0].byType.map(stat => stat.type)).toEqual([
      'oneMoveBlunder',
      'variationBlunder',
      'loosePieces',
    ]);
    expect(populatedQueries).toBe(4);

    await db.execute(`DELETE FROM hanging_runs WHERE id != 'hr1'`);
    counted.reset();
    const single = await getJson<HangingOverview>(app, cookie, '/api/hanging/runs');
    expect(single.recent.map(run => run.id)).toEqual(['hr1']);
    expect(counted.queries()).toBe(populatedQueries);
  });
});
