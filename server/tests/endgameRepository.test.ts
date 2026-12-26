// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { validateEndgameChallenge } from '../../shared/endgame.ts';
import { createTestDb } from './helpers/testDb.ts';
import { migrate } from '../db.ts';
import {
  MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER,
  getEndgameAttemptReceipt,
  getEndgameChallenge,
  getEndgameOptimalMoveCount,
  getEndgameOverview,
  getEndgameProgress,
  listEndgameAttempts,
  recordEndgameAttempt,
  saveEndgameChallenge,
  setEndgameOptimalMoveCount,
  type EndgameAttemptInput,
} from '../endgameRepository.ts';

const validChallenge = () => {
  const result = validateEndgameChallenge({
    materialFamily: 'KPvK',
    fen: '7k/8/5K2/8/4P3/8/8/8 w - - 0 1',
    objective: 'win',
    sideToTrain: 'white',
    tablebase: { source: 'syzygy', wdl: 2, dtz: 1 },
  });
  if (!result.ok) throw new Error('Invalid challenge fixture.');
  return result.value;
};

const makeChallenge = (
  materialFamily: string,
  fen: string,
  objective: 'win' | 'draw',
  wdl: -2 | -1 | 0 | 1 | 2,
) => {
  const result = validateEndgameChallenge({
    materialFamily,
    fen,
    objective,
    sideToTrain: 'white',
    tablebase: { source: 'syzygy', wdl, dtz: 1 },
  });
  if (!result.ok) throw new Error('Invalid challenge fixture.');
  return result.value;
};

describe('endgame persistence', () => {
  it('migrates repeatedly and persists canonical challenge data idempotently', async () => {
    const db = await createTestDb();
    await migrate(db);
    const challenge = validChallenge();

    await saveEndgameChallenge(db, challenge, 100);
    await saveEndgameChallenge(db, challenge, 200);

    expect(await getEndgameChallenge(db, challenge.challengeId)).toEqual(challenge);
    const stored = await db.execute('SELECT created_at FROM endgame_challenges WHERE challenge_id = ?', [
      challenge.challengeId,
    ]);
    expect(Number(stored.rows[0].created_at)).toBe(100);
  });

  it('stores the Syzygy optimal reference once and never overwrites it', async () => {
    const db = await createTestDb();
    const challenge = validChallenge();

    await saveEndgameChallenge(db, challenge, 100, 7);
    expect(await getEndgameOptimalMoveCount(db, challenge.challengeId)).toBe(7);

    await saveEndgameChallenge(db, challenge, 200, 9);
    expect(await getEndgameOptimalMoveCount(db, challenge.challengeId)).toBe(7);

    await setEndgameOptimalMoveCount(db, challenge.challengeId, 11);
    expect(await getEndgameOptimalMoveCount(db, challenge.challengeId)).toBe(7);
  });

  it('backfills durable receipts and move storage for databases with legacy attempt rows', async () => {
    const db = await createTestDb();
    await db.execute('DROP TABLE IF EXISTS endgame_attempt_receipts');
    await db.execute('DROP TABLE IF EXISTS endgame_attempts');
    await db.execute('DROP TABLE IF EXISTS endgame_progress');
    await db.execute('DROP TABLE IF EXISTS endgame_challenges');
    await db.execute(`CREATE TABLE endgame_challenges (
      challenge_id TEXT PRIMARY KEY,
      material_family TEXT NOT NULL,
      normalized_fen TEXT NOT NULL,
      objective TEXT NOT NULL,
      side_to_train TEXT NOT NULL,
      wdl INTEGER NOT NULL,
      dtz INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    await db.execute(`CREATE TABLE endgame_attempts (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      challenge_id TEXT NOT NULL,
      result TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    )`);
    await db.execute(`CREATE TABLE endgame_attempt_receipts (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      challenge_id TEXT NOT NULL,
      result TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    )`);
    await db.execute({
      sql: `INSERT INTO endgame_attempts
            (id, user_id, challenge_id, result, started_at, duration_ms)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: ['legacy-attempt', 'alice', 'eg1:legacy', 'failed', 1_000, 500],
    });

    await migrate(db);

    const receipt = await db.execute({
      sql: 'SELECT request_hash, result, training_move_count, optimal FROM endgame_attempt_receipts WHERE user_id = ? AND id = ?',
      args: ['alice', 'legacy-attempt'],
    });
    expect(receipt.rows[0]).toEqual({
      request_hash: '',
      result: 'failed',
      training_move_count: 0,
      optimal: 0,
    });
    const attempt = await db.execute({
      sql: 'SELECT moves_json FROM endgame_attempts WHERE user_id = ? AND id = ?',
      args: ['alice', 'legacy-attempt'],
    });
    expect(attempt.rows[0]?.moves_json).toBe('[]');
    const challengeColumns = await db.execute(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'endgame_challenges'`,
    );
    expect(challengeColumns.rows.some(row => String(row.column_name) === 'optimal_move_count')).toBe(true);
  });

  it('backfills durable trainee move counts from retained attempt histories', async () => {
    const db = await createTestDb();
    await db.execute('DROP TABLE IF EXISTS endgame_attempt_receipts');
    await db.execute('DROP TABLE IF EXISTS endgame_attempts');
    await db.execute('DROP TABLE IF EXISTS endgame_progress');
    await db.execute(`CREATE TABLE endgame_attempts (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      challenge_id TEXT NOT NULL,
      result TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      moves_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (user_id, id)
    )`);
    await db.execute(`CREATE TABLE endgame_attempt_receipts (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      challenge_id TEXT NOT NULL,
      result TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    )`);
    await db.execute({
      sql: `INSERT INTO endgame_attempts
            (id, user_id, challenge_id, result, started_at, duration_ms, moves_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ['legacy-count', 'alice', 'eg1:legacy', 'solved', 1_000, 500, '["e4e5","e5e6","e6e7"]'],
    });

    await migrate(db);

    const receipt = await db.execute({
      sql: 'SELECT training_move_count FROM endgame_attempt_receipts WHERE user_id = ? AND id = ?',
      args: ['alice', 'legacy-count'],
    });
    expect(Number(receipt.rows[0]?.training_move_count)).toBe(2);
    await db.execute({
      sql: 'UPDATE endgame_attempt_receipts SET training_move_count = ? WHERE user_id = ? AND id = ?',
      args: [5, 'alice', 'legacy-count'],
    });
    await migrate(db);
    const migratedAgain = await db.execute({
      sql: 'SELECT training_move_count FROM endgame_attempt_receipts WHERE user_id = ? AND id = ?',
      args: ['alice', 'legacy-count'],
    });
    expect(Number(migratedAgain.rows[0]?.training_move_count)).toBe(5);
  });

  it('scopes progress and attempts by user and counts duplicate attempt IDs once', async () => {
    const db = await createTestDb();
    const challenge = validChallenge();
    await saveEndgameChallenge(db, challenge);

    const first: EndgameAttemptInput = {
      id: 'attempt-alice-1',
      userId: 'alice',
      challengeId: challenge.challengeId,
      result: 'solved',
      startedAt: 1_000,
      durationMs: 8_000,
      moves: ['e4e5'],
    };
    const record = (attempt: EndgameAttemptInput) =>
      recordEndgameAttempt(db, {
        ...attempt,
        optimal: attempt.result === 'solved',
        submission: {
          id: attempt.id,
          challengeId: attempt.challengeId,
          moves: attempt.moves,
          durationMs: attempt.durationMs,
          abandoned: false,
        },
      });
    expect(await record(first)).toEqual({ kind: 'recorded' });
    expect(await record({ ...first, result: 'failed', startedAt: 2_000 })).toEqual({
      kind: 'duplicate',
      result: 'solved',
      optimal: true,
    });
    expect(
      await record({
        ...first,
        id: 'attempt-alice-2',
        result: 'failed',
        startedAt: 500,
        moves: [],
      }),
    ).toEqual({ kind: 'recorded' });
    expect(
      await record({
        ...first,
        userId: 'bob',
        result: 'failed',
        startedAt: 1_500,
      }),
    ).toEqual({ kind: 'recorded' });

    expect(await getEndgameProgress(db, 'alice', challenge.challengeId)).toEqual({
      challengeId: challenge.challengeId,
      attempts: 2,
      solved: 1,
      firstAttemptedAt: 500,
      lastAttemptedAt: 1_000,
      lastResult: 'solved',
    });
    expect(await getEndgameProgress(db, 'bob', challenge.challengeId)).toMatchObject({
      attempts: 1,
      solved: 0,
      lastResult: 'failed',
    });
    expect(await getEndgameProgress(db, 'mallory', challenge.challengeId)).toBeUndefined();
    const storedReference = await db.execute({
      sql: 'SELECT optimal_move_count FROM endgame_challenges WHERE challenge_id = ?',
      args: [challenge.challengeId],
    });
    expect(Number(storedReference.rows[0]?.optimal_move_count)).toBe(1);
    expect(await listEndgameAttempts(db, 'alice', challenge.challengeId)).toEqual([
      first,
      {
        ...first,
        id: 'attempt-alice-2',
        result: 'failed',
        startedAt: 500,
        moves: [],
      },
    ]);
    expect(await listEndgameAttempts(db, 'bob', challenge.challengeId)).toHaveLength(1);
    expect((await getEndgameOverview(db, 'alice')).recentAttempts[0]?.trainingMoveCount).toBe(1);
    expect((await getEndgameOverview(db, 'alice')).recentAttempts[0]?.optimalMoveCount).toBe(1);
  });

  it('aggregates progress by family and objective using only the authenticated user attempts', async () => {
    const db = await createTestDb();
    const winChallenge = validChallenge();
    const drawChallenge = makeChallenge('KPvK', '7k/8/5K2/8/4P3/8/8/8 w - - 0 1', 'draw', 0);
    const queenChallenge = makeChallenge('KQvK', '7k/8/5KQ1/8/8/8/8/8 w - - 0 1', 'win', 2);
    await saveEndgameChallenge(db, winChallenge, 100, 2);
    await saveEndgameChallenge(db, drawChallenge, 100);
    await saveEndgameChallenge(db, queenChallenge, 100);

    const record = (
      userId: string,
      id: string,
      challengeId: string,
      result: EndgameAttemptInput['result'],
      startedAt: number,
      durationMs: number,
      moves: string[],
    ) =>
      recordEndgameAttempt(db, {
        id,
        userId,
        challengeId,
        result,
        startedAt,
        durationMs,
        moves,
        optimal: false,
        submission: {
          id,
          challengeId,
          moves,
          durationMs,
          abandoned: result === 'abandoned',
        },
      });

    await record('alice', 'win-solved-1', winChallenge.challengeId, 'solved', 1_000, 1_000, ['e4e5']);
    await record('alice', 'win-solved-2', winChallenge.challengeId, 'solved', 2_000, 3_000, [
      'e4e5',
      'h8h7',
      'e5e6',
    ]);
    await record('alice', 'win-abandoned', winChallenge.challengeId, 'abandoned', 3_000, 7_000, ['e4e5']);
    await record('alice', 'win-failed', winChallenge.challengeId, 'failed', 4_000, 8_000, []);
    await record('alice', 'draw-failed', drawChallenge.challengeId, 'failed', 5_000, 2_000, []);
    await record('alice', 'queen-solved', queenChallenge.challengeId, 'solved', 6_000, 4_000, ['e4e5']);
    await record('bob', 'bob-win', winChallenge.challengeId, 'solved', 7_000, 500, ['e4e5']);

    const overview = await getEndgameOverview(db, 'alice');
    expect(overview.families).toEqual([
      { materialFamily: 'KPvK', positionsAttempted: 2, positionsSolved: 1, attempts: 5, solved: 2 },
      { materialFamily: 'KQvK', positionsAttempted: 1, positionsSolved: 1, attempts: 1, solved: 1 },
    ]);
    const win = overview.breakdowns.find(
      breakdown => breakdown.materialFamily === 'KPvK' && breakdown.objective === 'win',
    );
    expect(win).toMatchObject({
      positionsAttempted: 1,
      positionsSolved: 1,
      attempts: 4,
      solved: 2,
      solveRate: 0.5,
      retainedAttempts: 4,
      abandoned: 1,
      abandonRate: 0.25,
      medianSolvedDurationMs: 2_000,
      solvedDurationSampleSize: 2,
      medianSolvedTrainingMoveCount: 1.5,
      medianSolvedOptimalMoveCount: 2,
      moveComparisonSampleSize: 2,
    });

    const draw = overview.breakdowns.find(
      breakdown => breakdown.materialFamily === 'KPvK' && breakdown.objective === 'draw',
    );
    expect(draw).toMatchObject({
      attempts: 1,
      solved: 0,
      solveRate: 0,
      retainedAttempts: 1,
      abandoned: 0,
      solvedDurationSampleSize: 0,
      moveComparisonSampleSize: 0,
    });
    expect(draw).not.toHaveProperty('medianSolvedDurationMs');
    expect(draw).not.toHaveProperty('medianSolvedOptimalMoveCount');

    const queenWin = overview.breakdowns.find(
      breakdown => breakdown.materialFamily === 'KQvK' && breakdown.objective === 'win',
    );
    expect(queenWin).toMatchObject({ attempts: 1, solved: 1, positionsSolved: 1 });
    expect(overview.recentAttempts.every(attempt => attempt.id !== 'bob-win')).toBe(true);

    const bobOverview = await getEndgameOverview(db, 'bob');
    expect(bobOverview.breakdowns).toHaveLength(1);
    expect(bobOverview.breakdowns[0]).toMatchObject({
      materialFamily: 'KPvK',
      objective: 'win',
      attempts: 1,
      solved: 1,
      medianSolvedDurationMs: 500,
    });
    expect(bobOverview.positions).toHaveLength(1);
  });

  it('does not record attempts for unknown challenge identities', async () => {
    const db = await createTestDb();

    await expect(
      recordEndgameAttempt(db, {
        id: 'attempt-unknown',
        userId: 'alice',
        challengeId: 'eg1:missing',
        result: 'failed',
        startedAt: 1_000,
        durationMs: 1,
        moves: [],
        optimal: false,
        submission: {
          id: 'attempt-unknown',
          challengeId: 'eg1:missing',
          moves: [],
          durationMs: 1,
          abandoned: false,
        },
      }),
    ).resolves.toEqual({ kind: 'missing-challenge' });
    expect(await listEndgameAttempts(db, 'alice', 'eg1:missing')).toEqual([]);
  });

  it('retains a bounded recent attempt history per user', async () => {
    const db = await createTestDb();
    const challenge = validChallenge();
    await saveEndgameChallenge(db, challenge);
    const statements = Array.from({ length: MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER + 1 }, (_, index) => ({
      sql: `INSERT INTO endgame_attempts (id, user_id, challenge_id, result, started_at, duration_ms)
            VALUES (?, 'alice', ?, 'failed', ?, 1)`,
      args: [`old-${index}`, challenge.challengeId, index],
    }));
    await db.batch(statements, 'write');
    await db.execute({
      sql: `INSERT INTO endgame_attempt_receipts
            (user_id, id, challenge_id, result, request_hash, started_at, training_move_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ['alice', 'old-0', challenge.challengeId, 'failed', '', 0, 4],
    });

    await recordEndgameAttempt(db, {
      id: 'latest',
      userId: 'alice',
      challengeId: challenge.challengeId,
      result: 'solved',
      optimal: true,
      startedAt: MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER + 1,
      durationMs: 1,
      moves: ['e4e5', 'h8h7', 'e5e6'],
      submission: {
        id: 'latest',
        challengeId: challenge.challengeId,
        moves: ['e4e5', 'h8h7', 'e5e6'],
        durationMs: 1,
        abandoned: false,
      },
    });

    const count = await db.execute({
      sql: 'SELECT COUNT(*) AS count FROM endgame_attempts WHERE user_id = ?',
      args: ['alice'],
    });
    expect(Number(count.rows[0].count)).toBe(MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER);
    const prunedAttempt = await db.execute({
      sql: 'SELECT id FROM endgame_attempts WHERE user_id = ? AND id = ?',
      args: ['alice', 'old-0'],
    });
    expect(prunedAttempt.rows).toHaveLength(0);
    const durableMoveCount = await db.execute({
      sql: 'SELECT training_move_count FROM endgame_attempt_receipts WHERE user_id = ? AND id = ?',
      args: ['alice', 'old-0'],
    });
    expect(Number(durableMoveCount.rows[0]?.training_move_count)).toBe(4);
    expect(await listEndgameAttempts(db, 'alice', challenge.challengeId, 1)).toMatchObject([
      { id: 'latest', result: 'solved' },
    ]);
    expect(
      await getEndgameAttemptReceipt(db, 'alice', {
        id: 'latest',
        challengeId: challenge.challengeId,
        moves: ['e4e5', 'h8h7', 'e5e6'],
        durationMs: 1,
        abandoned: false,
      }),
    ).toEqual({ kind: 'duplicate', result: 'solved', optimal: true });
    const receipt = await db.execute({
      sql: 'SELECT training_move_count FROM endgame_attempt_receipts WHERE user_id = ? AND id = ?',
      args: ['alice', 'latest'],
    });
    expect(Number(receipt.rows[0]?.training_move_count)).toBe(2);
    const overview = await getEndgameOverview(db, 'alice');
    expect(overview.families).toEqual([
      { materialFamily: 'KPvK', positionsAttempted: 1, positionsSolved: 1, attempts: 1, solved: 1 },
    ]);
    expect(overview.recentAttempts[0]).toMatchObject({
      id: 'latest',
      result: 'solved',
      trainingMoveCount: 2,
      moves: ['e4e5', 'h8h7', 'e5e6'],
    });
  });
});
