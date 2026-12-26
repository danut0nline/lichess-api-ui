// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createTestDb } from './helpers/testDb.ts';
import type { Db } from '../db.ts';
import { RECENT_ATTEMPT_LIMIT, rankUserWeaknesses } from '../weaknesses.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

const insertAttempts = async (
  db: Db,
  prefix: string,
  puzzleId: string,
  count: number,
  startedAt: (index: number) => number,
  result: 'solved' | 'failed',
) =>
  db.batch(
    Array.from({ length: count }, (_, index) => ({
      sql: `INSERT INTO daily_plan_attempts
            (id, user_id, plan_date, puzzle_id, kind, started_at, duration_ms, result)
            VALUES (?, 'alice', '2026-12-19', ?, 'rating', ?, 1000, ?)`,
      args: [`${prefix}-${index}`, puzzleId, startedAt(index), result],
    })),
    'write',
  );

describe('rankUserWeaknesses', () => {
  it('only ranks themes from the most recent attempts', async () => {
    const db = await createTestDb();
    const now = Date.now();

    // A short, old history in the `pin` theme sits outside the window...
    await insertAttempts(db, 'old', 'old-puzzle', 3, index => now - 400 * DAY_MS - index, 'failed');
    // ...while a full window of recent `fork` attempts fills it up.
    await insertAttempts(db, 'recent', 'recent-puzzle', RECENT_ATTEMPT_LIMIT, index => now - index, 'solved');
    await db.batch(
      [
        { sql: `INSERT INTO puzzle_themes (puzzle_id, theme) VALUES ('old-puzzle', 'pin')`, args: [] },
        {
          sql: `INSERT INTO puzzle_themes (puzzle_id, theme) VALUES ('recent-puzzle', 'fork')`,
          args: [],
        },
      ],
      'write',
    );

    const weaknesses = await rankUserWeaknesses(db, 'alice');
    expect(weaknesses.map(weakness => weakness.theme)).toEqual(['fork']);
  });
});
