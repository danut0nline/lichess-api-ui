import { createHash } from 'node:crypto';
import {
  ENDGAME_MAX_ATTEMPT_MOVES,
  isGeneratedMaterialFamily,
  type EndgameChallenge,
  type EndgameObjective,
  type EndgameSide,
  type SyzygyWdl,
} from '../shared/endgame.ts';
import type {
  EndgameAttemptSubmission,
  EndgameProgressBreakdown,
  EndgameFamilyProgress,
  EndgamePositionProgress,
  EndgameProgressResponse,
  EndgameRecentAttempt,
} from '../shared/endgame.ts';
import { validateEndgameChallenge } from '../shared/endgame.ts';
import type { Db } from './db.ts';

export type EndgameAttemptResult = 'solved' | 'failed' | 'abandoned';

export interface EndgameAttemptInput {
  id: string;
  userId: string;
  challengeId: string;
  result: EndgameAttemptResult;
  startedAt: number;
  durationMs: number;
  moves: string[];
}

export interface EndgameProgress {
  challengeId: string;
  attempts: number;
  solved: number;
  firstAttemptedAt: number;
  lastAttemptedAt: number;
  lastResult: EndgameAttemptResult;
}

const MAX_ID_LENGTH = 512;
export const MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER = 1_000;
export const MAX_ENDGAME_ATTEMPT_MOVES = ENDGAME_MAX_ATTEMPT_MOVES;

function trainingMoveCount(moves: string[]): number {
  // Attempts start on the trainee's turn and alternate with Syzygy replies.
  return Math.ceil(moves.length / 2);
}

export type RecordEndgameAttemptResult =
  | { kind: 'recorded' }
  | { kind: 'duplicate'; result: EndgameAttemptResult; optimal: boolean }
  | { kind: 'conflict' }
  | { kind: 'missing-challenge' };

function validId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isAttemptResult(value: unknown): value is EndgameAttemptResult {
  return value === 'solved' || value === 'failed' || value === 'abandoned';
}

function isGeneratedMaterialPosition(family: unknown, fen: unknown, side: unknown): boolean {
  if (
    !isGeneratedMaterialFamily(family) ||
    typeof fen !== 'string' ||
    (side !== 'white' && side !== 'black')
  ) {
    return false;
  }
  const fields = fen.split(' ');
  return (
    fields.length === 6 && fields[2] === '-' && fields[3] === '-' && fields[4] === '0' && fields[5] === '1'
  );
}

function challengeFromRow(row: Record<string, unknown>): EndgameChallenge | undefined {
  const objective = row.objective;
  const sideToTrain = row.side_to_train;
  const wdl = Number(row.wdl);
  const dtz = Number(row.dtz);
  if (
    typeof row.material_family !== 'string' ||
    typeof row.normalized_fen !== 'string' ||
    (objective !== 'win' && objective !== 'draw') ||
    (sideToTrain !== 'white' && sideToTrain !== 'black') ||
    !Number.isSafeInteger(wdl) ||
    !Number.isSafeInteger(dtz)
  ) {
    return undefined;
  }
  if (!isGeneratedMaterialPosition(row.material_family, row.normalized_fen, sideToTrain)) return undefined;
  const result = validateEndgameChallenge({
    materialFamily: row.material_family,
    fen: row.normalized_fen,
    objective: objective as EndgameObjective,
    sideToTrain: sideToTrain as EndgameSide,
    tablebase: { source: 'syzygy', wdl: wdl as SyzygyWdl, dtz },
  });
  if (!result.ok || result.value.challengeId !== row.challenge_id) return undefined;
  return result.value;
}

export async function saveEndgameChallenge(
  db: Db,
  challenge: EndgameChallenge,
  createdAt = Date.now(),
  optimalMoveCount?: number,
): Promise<void> {
  if (
    !validId(challenge.challengeId) ||
    !Number.isSafeInteger(createdAt) ||
    (optimalMoveCount !== undefined && (!Number.isSafeInteger(optimalMoveCount) || optimalMoveCount < 0))
  ) {
    throw new Error('Invalid endgame challenge.');
  }
  if (
    !isGeneratedMaterialPosition(challenge.materialFamily, challenge.normalizedFen, challenge.sideToTrain)
  ) {
    throw new Error('Invalid endgame challenge.');
  }
  const validated = validateEndgameChallenge({
    materialFamily: challenge.materialFamily,
    fen: challenge.normalizedFen,
    objective: challenge.objective,
    sideToTrain: challenge.sideToTrain,
    tablebase: challenge.tablebase,
  });
  if (!validated.ok || validated.value.challengeId !== challenge.challengeId) {
    throw new Error('Invalid endgame challenge.');
  }

  await db.execute({
    sql: `INSERT INTO endgame_challenges
          (challenge_id, material_family, normalized_fen, objective, side_to_train, wdl, dtz, optimal_move_count, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(challenge_id) DO UPDATE SET
            optimal_move_count = COALESCE(endgame_challenges.optimal_move_count, excluded.optimal_move_count)`,
    args: [
      validated.value.challengeId,
      validated.value.materialFamily,
      validated.value.normalizedFen,
      validated.value.objective,
      validated.value.sideToTrain,
      validated.value.tablebase.wdl,
      validated.value.tablebase.dtz,
      optimalMoveCount ?? null,
      createdAt,
    ],
  });
}

/** Read the canonical Syzygy line length, when one has been established. */
export async function getEndgameOptimalMoveCount(db: Db, challengeId: string): Promise<number | undefined> {
  if (!validId(challengeId)) return undefined;
  const result = await db.execute({
    sql: 'SELECT optimal_move_count FROM endgame_challenges WHERE challenge_id = ?',
    args: [challengeId],
  });
  const value = result.rows[0]?.optimal_move_count;
  if (value == null) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

/** Store the canonical Syzygy line length without overwriting an existing one. */
export async function setEndgameOptimalMoveCount(
  db: Db,
  challengeId: string,
  optimalMoveCount: number,
): Promise<void> {
  if (!validId(challengeId) || !Number.isSafeInteger(optimalMoveCount) || optimalMoveCount < 0) {
    throw new Error('Invalid endgame optimal move count.');
  }
  await db.execute({
    sql: `UPDATE endgame_challenges
          SET optimal_move_count = COALESCE(optimal_move_count, ?)
          WHERE challenge_id = ?`,
    args: [optimalMoveCount, challengeId],
  });
}

export async function getEndgameChallenge(
  db: Db,
  challengeId: string,
): Promise<EndgameChallenge | undefined> {
  if (!validId(challengeId)) return undefined;
  const result = await db.execute({
    sql: 'SELECT * FROM endgame_challenges WHERE challenge_id = ?',
    args: [challengeId],
  });
  const row = result.rows[0];
  return row ? challengeFromRow(row as Record<string, unknown>) : undefined;
}

function attemptRequestHash(submission: EndgameAttemptSubmission): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: submission.id,
        challengeId: submission.challengeId,
        moves: submission.moves,
        durationMs: submission.durationMs,
        abandoned: submission.abandoned,
      }),
    )
    .digest('hex');
}

/** Checks a durable idempotency receipt before replaying or querying Syzygy. */
export async function getEndgameAttemptReceipt(
  db: Db,
  userId: string,
  submission: EndgameAttemptSubmission,
): Promise<
  | { kind: 'absent' }
  | { kind: 'duplicate'; result: EndgameAttemptResult; optimal: boolean }
  | { kind: 'conflict' }
> {
  if (!validId(userId) || !validId(submission.id)) return { kind: 'conflict' };
  const receipt = await db.execute({
    sql: `SELECT request_hash, result, optimal FROM endgame_attempt_receipts
          WHERE user_id = ? AND id = ?`,
    args: [userId, submission.id],
  });
  const row = receipt.rows[0];
  if (!row) return { kind: 'absent' };
  if (row.request_hash !== attemptRequestHash(submission) || !isAttemptResult(row.result)) {
    return { kind: 'conflict' };
  }
  return { kind: 'duplicate', result: row.result, optimal: Number(row.optimal) !== 0 };
}

/**
 * Records an attempt and updates only that user's aggregate row. Repeated
 * retained attempt IDs are idempotent; progress aggregates are kept for life
 * while only the most recent bounded attempt history is retained. The caller
 * must source userId from the authenticated server session.
 */
export async function recordEndgameAttempt(
  db: Db,
  input: Omit<EndgameAttemptInput, 'moves'> & {
    moves: string[];
    submission: EndgameAttemptSubmission;
    optimal: boolean;
  },
): Promise<RecordEndgameAttemptResult> {
  if (
    !validId(input.id) ||
    !validId(input.userId) ||
    !validId(input.challengeId) ||
    !isAttemptResult(input.result) ||
    !Number.isSafeInteger(input.startedAt) ||
    !Number.isSafeInteger(input.durationMs) ||
    input.durationMs < 0 ||
    !Array.isArray(input.moves) ||
    input.moves.length > MAX_ENDGAME_ATTEMPT_MOVES ||
    input.moves.some(move => typeof move !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) ||
    input.submission.id !== input.id ||
    input.submission.challengeId !== input.challengeId ||
    input.submission.durationMs !== input.durationMs ||
    (input.submission.abandoned !== true && input.submission.abandoned !== false) ||
    typeof input.optimal !== 'boolean' ||
    JSON.stringify(input.submission.moves) !== JSON.stringify(input.moves) ||
    (input.result === 'abandoned' && !input.submission.abandoned)
  ) {
    throw new Error('Invalid endgame attempt.');
  }

  const requestHash = attemptRequestHash(input.submission);
  const tx = await db.transaction('write');
  try {
    const receipt = await tx.execute({
      sql: `INSERT INTO endgame_attempt_receipts
          (user_id, id, challenge_id, result, request_hash, started_at, training_move_count, optimal)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id, id) DO NOTHING`,
      args: [
        input.userId,
        input.id,
        input.challengeId,
        input.result,
        requestHash,
        input.startedAt,
        trainingMoveCount(input.moves),
        input.optimal ? 1 : 0,
      ],
    });
    if (Number(receipt.rowsAffected) === 0) {
      const previous = await tx.execute({
        sql: `SELECT request_hash, result, optimal FROM endgame_attempt_receipts
              WHERE user_id = ? AND id = ?`,
        args: [input.userId, input.id],
      });
      await tx.commit();
      return previous.rows[0]?.request_hash === requestHash && isAttemptResult(previous.rows[0]?.result)
        ? {
            kind: 'duplicate',
            result: previous.rows[0].result,
            optimal: Number(previous.rows[0]?.optimal) !== 0,
          }
        : { kind: 'conflict' };
    }

    const challenge = await tx.execute({
      sql: 'SELECT challenge_id FROM endgame_challenges WHERE challenge_id = ?',
      args: [input.challengeId],
    });
    if (challenge.rows.length === 0) {
      await tx.rollback();
      return { kind: 'missing-challenge' };
    }

    const inserted = await tx.execute({
      sql: `INSERT INTO endgame_attempts
            (id, user_id, challenge_id, result, started_at, duration_ms, moves_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, id) DO NOTHING`,
      args: [
        input.id,
        input.userId,
        input.challengeId,
        input.result,
        input.startedAt,
        input.durationMs,
        JSON.stringify(input.moves),
      ],
    });
    if (Number(inserted.rowsAffected) === 0) {
      throw new Error('Endgame attempt receipt is inconsistent.');
    }

    await tx.execute({
      sql: `INSERT INTO endgame_progress
            (user_id, challenge_id, attempts, solved, first_attempted_at, last_attempted_at, last_result)
            VALUES (?, ?, 1, ?, ?, ?, ?)
            ON CONFLICT(user_id, challenge_id) DO UPDATE SET
              attempts = endgame_progress.attempts + 1,
              solved = endgame_progress.solved + excluded.solved,
              first_attempted_at = LEAST(endgame_progress.first_attempted_at, excluded.first_attempted_at),
              last_attempted_at = GREATEST(endgame_progress.last_attempted_at, excluded.last_attempted_at),
              last_result = CASE
                WHEN excluded.last_attempted_at >= endgame_progress.last_attempted_at
                THEN excluded.last_result
                ELSE endgame_progress.last_result
              END`,
      args: [
        input.userId,
        input.challengeId,
        input.result === 'solved' ? 1 : 0,
        input.startedAt,
        input.startedAt,
        input.result,
      ],
    });
    // The first fully replayed optimal solve follows the canonical Syzygy line
    // and establishes its trainee-move count for this shared challenge.
    if (input.result === 'solved' && input.optimal) {
      await tx.execute({
        sql: `UPDATE endgame_challenges
              SET optimal_move_count = COALESCE(optimal_move_count, ?)
              WHERE challenge_id = ?`,
        args: [trainingMoveCount(input.moves), input.challengeId],
      });
    }
    await tx.execute({
      sql: `DELETE FROM endgame_attempts
            WHERE user_id = ? AND id IN (
              SELECT id FROM endgame_attempts
              WHERE user_id = ?
              ORDER BY started_at DESC, id DESC
              OFFSET ?
            )`,
      args: [input.userId, input.userId, MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER],
    });
    await tx.commit();
    return { kind: 'recorded' };
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}

/** `userId` must be sourced from the authenticated server session. */
export async function getEndgameProgress(
  db: Db,
  userId: string,
  challengeId: string,
): Promise<EndgameProgress | undefined> {
  if (!validId(userId) || !validId(challengeId)) return undefined;
  const result = await db.execute({
    sql: `SELECT challenge_id, attempts, solved, first_attempted_at, last_attempted_at, last_result
          FROM endgame_progress WHERE user_id = ? AND challenge_id = ?`,
    args: [userId, challengeId],
  });
  const row = result.rows[0];
  if (!row || !isAttemptResult(row.last_result)) return undefined;
  return {
    challengeId: String(row.challenge_id),
    attempts: Number(row.attempts),
    solved: Number(row.solved),
    firstAttemptedAt: Number(row.first_attempted_at),
    lastAttemptedAt: Number(row.last_attempted_at),
    lastResult: row.last_result,
  };
}

/** `userId` must be sourced from the authenticated server session. */
export async function listEndgameAttempts(
  db: Db,
  userId: string,
  challengeId: string,
  limit = 50,
): Promise<EndgameAttemptInput[]> {
  if (!validId(userId) || !validId(challengeId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return [];
  }
  const result = await db.execute({
    sql: `SELECT id, user_id, challenge_id, result, started_at, duration_ms, moves_json
          FROM endgame_attempts
          WHERE user_id = ? AND challenge_id = ?
          ORDER BY started_at DESC, id DESC
          LIMIT ?`,
    args: [userId, challengeId, limit],
  });
  return result.rows.flatMap(row => {
    const moves = parseMoves(row.moves_json);
    return isAttemptResult(row.result) && moves
      ? [
          {
            id: String(row.id),
            userId: String(row.user_id),
            challengeId: String(row.challenge_id),
            result: row.result,
            startedAt: Number(row.started_at),
            durationMs: Number(row.duration_ms),
            moves,
          },
        ]
      : [];
  });
}

function parseMoves(value: unknown): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(String(value));
    return Array.isArray(parsed) &&
      parsed.length <= MAX_ENDGAME_ATTEMPT_MOVES &&
      parsed.every(move => typeof move === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move))
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** `userId` must be sourced from the authenticated server session. */
export async function getEndgameOverview(db: Db, userId: string): Promise<EndgameProgressResponse> {
  if (!validId(userId)) return { families: [], breakdowns: [], positions: [], recentAttempts: [] };

  const [familyRows, breakdownRows, positionRows, attemptRows] = await Promise.all([
    db.execute({
      sql: `SELECT c.material_family,
                   SUM(p.attempts) AS attempts,
                   SUM(p.solved) AS solved,
                   COUNT(*) AS positions_attempted,
                   SUM(CASE WHEN p.solved > 0 THEN 1 ELSE 0 END) AS positions_solved
            FROM endgame_progress p
            JOIN endgame_challenges c ON c.challenge_id = p.challenge_id
            WHERE p.user_id = ?
            GROUP BY c.material_family`,
      args: [userId],
    }),
    db.execute({
      sql: `SELECT c.material_family, c.objective,
                   SUM(p.attempts) AS attempts,
                   SUM(p.solved) AS solved,
                   COUNT(*) AS positions_attempted,
                   SUM(CASE WHEN p.solved > 0 THEN 1 ELSE 0 END) AS positions_solved
            FROM endgame_progress p
            JOIN endgame_challenges c ON c.challenge_id = p.challenge_id
            WHERE p.user_id = ?
            GROUP BY c.material_family, c.objective
            ORDER BY c.material_family, c.objective`,
      args: [userId],
    }),
    db.execute({
      sql: `SELECT c.*, p.attempts, p.solved, p.first_attempted_at,
                   p.last_attempted_at, p.last_result
            FROM endgame_progress p
            JOIN endgame_challenges c ON c.challenge_id = p.challenge_id
            WHERE p.user_id = ?
            ORDER BY p.last_attempted_at DESC, p.challenge_id DESC
            LIMIT 100`,
      args: [userId],
    }),
    db.execute({
      sql: `SELECT a.id, a.challenge_id, a.result, a.started_at, a.duration_ms,
                    a.moves_json, r.training_move_count, c.material_family, c.normalized_fen, c.objective,
                    c.side_to_train, c.wdl, c.dtz, c.optimal_move_count
            FROM endgame_attempts a
            JOIN endgame_attempt_receipts r ON r.user_id = a.user_id AND r.id = a.id
            JOIN endgame_challenges c ON c.challenge_id = a.challenge_id
            WHERE a.user_id = ?
            ORDER BY a.started_at DESC, a.id DESC
            LIMIT ?`,
      args: [userId, MAX_RETAINED_ENDGAME_ATTEMPTS_PER_USER],
    }),
  ]);

  const families: EndgameFamilyProgress[] = familyRows.rows.flatMap(row => {
    if (!isGeneratedMaterialFamily(row.material_family)) return [];
    return [
      {
        materialFamily: row.material_family,
        positionsAttempted: Number(row.positions_attempted),
        positionsSolved: Number(row.positions_solved),
        attempts: Number(row.attempts),
        solved: Number(row.solved),
      },
    ];
  });

  type BreakdownWithSamples = EndgameProgressBreakdown & {
    durations: number[];
    trainingMoveCounts: number[];
    optimalMoveCounts: number[];
  };
  const breakdownsByGroup = new Map<string, BreakdownWithSamples>();
  for (const row of breakdownRows.rows) {
    if (
      !isGeneratedMaterialFamily(row.material_family) ||
      (row.objective !== 'win' && row.objective !== 'draw')
    ) {
      continue;
    }
    const materialFamily = row.material_family;
    const objective = row.objective;
    breakdownsByGroup.set(JSON.stringify([materialFamily, objective]), {
      materialFamily,
      objective,
      positionsAttempted: Number(row.positions_attempted),
      positionsSolved: Number(row.positions_solved),
      attempts: Number(row.attempts),
      solved: Number(row.solved),
      solveRate: Number(row.attempts) > 0 ? Number(row.solved) / Number(row.attempts) : 0,
      retainedAttempts: 0,
      abandoned: 0,
      solvedDurationSampleSize: 0,
      moveComparisonSampleSize: 0,
      durations: [],
      trainingMoveCounts: [],
      optimalMoveCounts: [],
    });
  }

  const median = (values: number[]): number | undefined => {
    if (values.length === 0) return undefined;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  };
  const recentAttempts: EndgameRecentAttempt[] = [];
  for (const row of attemptRows.rows) {
    const challenge = challengeFromRow(row as Record<string, unknown>);
    const moves = parseMoves(row.moves_json);
    const durationMs = Number(row.duration_ms);
    if (
      !challenge ||
      !moves ||
      !isAttemptResult(row.result) ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 0
    ) {
      continue;
    }

    const group = breakdownsByGroup.get(JSON.stringify([challenge.materialFamily, challenge.objective]));
    if (group) {
      group.retainedAttempts++;
      if (row.result === 'abandoned') group.abandoned++;
      if (row.result === 'solved') {
        group.durations.push(durationMs);
        group.solvedDurationSampleSize++;
        const rawOptimalMoveCount =
          row.optimal_move_count == null ? undefined : Number(row.optimal_move_count);
        if (
          rawOptimalMoveCount !== undefined &&
          Number.isSafeInteger(rawOptimalMoveCount) &&
          rawOptimalMoveCount >= 0
        ) {
          group.trainingMoveCounts.push(trainingMoveCount(moves));
          group.optimalMoveCounts.push(rawOptimalMoveCount);
          group.moveComparisonSampleSize++;
        }
      }
    }

    if (recentAttempts.length < 20) {
      const rawOptimalMoveCount = row.optimal_move_count == null ? undefined : Number(row.optimal_move_count);
      recentAttempts.push({
        id: String(row.id),
        challenge,
        result: row.result,
        startedAt: Number(row.started_at),
        durationMs,
        trainingMoveCount: trainingMoveCount(moves),
        ...(rawOptimalMoveCount !== undefined &&
        Number.isSafeInteger(rawOptimalMoveCount) &&
        rawOptimalMoveCount >= 0
          ? { optimalMoveCount: rawOptimalMoveCount }
          : {}),
        moves,
      });
    }
  }

  const breakdowns: EndgameProgressBreakdown[] = [...breakdownsByGroup.values()].map(group => {
    const { durations, trainingMoveCounts, optimalMoveCounts, ...breakdown } = group;
    const medianSolvedDurationMs = median(durations);
    const medianSolvedTrainingMoveCount = median(trainingMoveCounts);
    const medianSolvedOptimalMoveCount = median(optimalMoveCounts);
    return {
      ...breakdown,
      ...(group.retainedAttempts > 0 ? { abandonRate: group.abandoned / group.retainedAttempts } : {}),
      ...(medianSolvedDurationMs === undefined ? {} : { medianSolvedDurationMs }),
      ...(medianSolvedTrainingMoveCount === undefined ? {} : { medianSolvedTrainingMoveCount }),
      ...(medianSolvedOptimalMoveCount === undefined ? {} : { medianSolvedOptimalMoveCount }),
    };
  });

  const positions: EndgamePositionProgress[] = positionRows.rows.flatMap(row => {
    const challenge = challengeFromRow(row as Record<string, unknown>);
    if (!challenge || !isAttemptResult(row.last_result)) return [];
    return [
      {
        challenge,
        attempts: Number(row.attempts),
        solved: Number(row.solved),
        firstAttemptedAt: Number(row.first_attempted_at),
        lastAttemptedAt: Number(row.last_attempted_at),
        lastResult: row.last_result,
      },
    ];
  });

  return { families, breakdowns, positions, recentAttempts };
}
