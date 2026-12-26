import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as drizzleMigrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as schema from './schema.ts';

const { Pool } = pg;

export type Row = Record<string, any>;

export interface CompatResult<T = Row> {
  rows: T[];
  rowsAffected: number;
  /** Compat alias; Postgres does not expose SQLite's lastInsertRowid. */
  lastInsertRowid: undefined;
}

type DrizzleDb = NodePgDatabase<typeof schema>;

export type Tx = {
  execute<T = Row>(
    stmt: { sql: string; args?: unknown[] } | string,
    args?: unknown[],
  ): Promise<CompatResult<T>>;
  batch(
    statements: Array<{ sql: string; args?: unknown[] }>,
    mode?: 'write' | 'read',
  ): Promise<CompatResult[]>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): void;
};

export type Db = Omit<DrizzleDb, 'execute' | 'transaction'> & {
  $client: pg.Pool;
  /** Transitional compat for legacy libsql-style calls. Prefer Drizzle/typed SQL. */
  execute<T = Row>(
    stmt: { sql: string; args?: unknown[] } | string,
    args?: unknown[],
  ): Promise<CompatResult<T>>;
  batch(
    statements: Array<{ sql: string; args?: unknown[] }>,
    mode?: 'write' | 'read',
  ): Promise<CompatResult[]>;
  transaction(mode: string): Promise<Tx>;
  transaction<T>(mode: string, fn: (tx: Tx & Db) => Promise<T>): Promise<T>;
  transaction<T>(fn: (tx: Tx & Db) => Promise<T>, config?: unknown): Promise<T>;
};

const toPgPlaceholders = (sqlText: string): string => {
  let i = 0;
  return sqlText.replace(/\?/g, () => `$${++i}`);
};

const makeExecutor = (queryable: Pick<pg.Pool, 'query'> | pg.PoolClient) => {
  const execute = async <T = Row>(
    stmt: { sql: string; args?: unknown[] } | string,
    argsMaybe?: unknown[],
  ) => {
    const sqlText = typeof stmt === 'string' ? stmt : stmt.sql;
    const args = typeof stmt === 'string' ? (argsMaybe ?? []) : (stmt.args ?? argsMaybe ?? []);
    const res = await queryable.query(toPgPlaceholders(sqlText), args as any[]);
    return { rows: res.rows as T[], rowsAffected: res.rowCount ?? 0, lastInsertRowid: undefined };
  };
  return execute;
};

const makeBatch =
  (pool: pg.Pool) =>
  async (statements: Array<{ sql: string; args?: unknown[] }>, _mode?: 'write' | 'read') => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const results: CompatResult[] = [];
      for (const stmt of statements) {
        const res = await client.query(toPgPlaceholders(stmt.sql), (stmt.args ?? []) as any[]);
        results.push({ rows: res.rows, rowsAffected: res.rowCount ?? 0, lastInsertRowid: undefined });
      }
      await client.query('COMMIT');
      return results;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  };

export function createDb(url: string, _authToken?: string): Db {
  const pool = new Pool({
    connectionString: url,
    // Neon/Vercel serverless: keep pool small; pooled Neon endpoint handles fan-in.
    max: process.env.VERCEL ? 1 : 10,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  const db = drizzle(pool, { schema }) as unknown as Db;
  (db as any).$client = pool;
  (db as any).execute = makeExecutor(pool);
  (db as any).batch = makeBatch(pool);
  (db as any).transaction = async (modeOrFn: any, fnMaybe?: any) => {
    const fn = typeof modeOrFn === 'function' ? modeOrFn : fnMaybe;
    // Interactive transaction (libsql style): const tx = await db.transaction('write'); ... tx.commit()/rollback()
    if (typeof fn !== 'function') {
      const client = await pool.connect();
      await client.query('BEGIN');
      let closed = false;
      const release = () => {
        if (!closed) {
          closed = true;
          client.release();
        }
      };
      const tx: any = {
        execute: makeExecutor(client),
        batch: async (statements: Array<{ sql: string; args?: unknown[] }>) => {
          const results: CompatResult[] = [];
          for (const stmt of statements) {
            const res = await client.query(toPgPlaceholders(stmt.sql), (stmt.args ?? []) as any[]);
            results.push({ rows: res.rows, rowsAffected: res.rowCount ?? 0, lastInsertRowid: undefined });
          }
          return results;
        },
        commit: async () => {
          try {
            await client.query('COMMIT');
          } finally {
            release();
          }
        },
        rollback: async () => {
          try {
            await client.query('ROLLBACK');
          } finally {
            release();
          }
        },
        close: release,
      };
      return tx;
    }
    // Callback transaction
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tx: any = {
        execute: makeExecutor(client),
        batch: async (statements: Array<{ sql: string; args?: unknown[] }>) => {
          const results: CompatResult[] = [];
          for (const stmt of statements) {
            const res = await client.query(toPgPlaceholders(stmt.sql), (stmt.args ?? []) as any[]);
            results.push({ rows: res.rows, rowsAffected: res.rowCount ?? 0, lastInsertRowid: undefined });
          }
          return results;
        },
      };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  };
  return db;
}

// Safe to log: identifies the database without exposing credentials.
export function databaseLabel(url: string): string {
  try {
    const u = new URL(url);
    const db = u.pathname.replace(/^\//, '') || 'postgres';
    return u.host ? `${u.host}/${db}` : db;
  } catch {
    return 'postgres database';
  }
}

function trainingMoveCountFromJson(value: unknown): number {
  try {
    const moves: unknown = JSON.parse(String(value));
    return Array.isArray(moves) && moves.every(move => typeof move === 'string')
      ? Math.ceil(moves.length / 2)
      : 0;
  } catch {
    return 0;
  }
}

const hasColumn = async (db: Db, table: string, column: string): Promise<boolean> => {
  const res = await (db as any).$client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2 LIMIT 1`,
    [table, column],
  );
  return (res.rowCount ?? 0) > 0;
};

const backfillRatingSkillTypes = async (db: Db): Promise<void> => {
  await db.execute({
    sql: `UPDATE app_rating_events
          SET skill_type = CASE
            WHEN (SELECT kind FROM daily_plan_attempts a
                  WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id) = 'rating'
              THEN 'normalTactics'
            WHEN (SELECT kind FROM daily_plan_attempts a
                  WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id) = 'review'
              THEN 'normalTactics'
            WHEN EXISTS (SELECT 1 FROM review_attempts a
                         WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id)
              THEN 'normalTactics'
            WHEN (SELECT kind FROM daily_plan_attempts a
                  WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id) = 'calculation'
              THEN 'fullCalculation'
            WHEN (SELECT kind FROM daily_plan_attempts a
                  WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id) = 'blind'
              THEN 'blindTactics'
            WHEN (SELECT type FROM daily_plan_hanging_exercises h
                  WHERE h.id = app_rating_events.id AND h.user_id = app_rating_events.user_id) = 'oneMoveBlunder'
              THEN 'hangingAfterMove'
            WHEN (SELECT type FROM daily_plan_hanging_exercises h
                  WHERE h.id = app_rating_events.id AND h.user_id = app_rating_events.user_id) = 'variationBlunder'
              THEN 'hangingAfterVariation'
            WHEN (SELECT type FROM daily_plan_hanging_exercises h
                  WHERE h.id = app_rating_events.id AND h.user_id = app_rating_events.user_id) = 'loosePieces'
              THEN 'undefendedPieces'
            ELSE skill_type
          END
          WHERE module = 'dailyPlan' AND skill_type = 'unclassified'
            AND (
              EXISTS (SELECT 1 FROM daily_plan_attempts a
                      WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id
                        AND a.kind IN ('rating', 'review', 'calculation', 'blind'))
              OR EXISTS (SELECT 1 FROM review_attempts a
                         WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id)
              OR EXISTS (SELECT 1 FROM daily_plan_hanging_exercises h
                         WHERE h.id = app_rating_events.id AND h.user_id = app_rating_events.user_id
                           AND h.type IN ('oneMoveBlunder', 'variationBlunder', 'loosePieces'))
            )`,
  });
  await db.execute({
    sql: `UPDATE app_rating_events
          SET skill_type = CASE (
            SELECT i.kind FROM solve_attempts a
            JOIN solve_sessions s ON s.id = a.session_id AND s.user_id = app_rating_events.user_id
            JOIN solve_session_items i
              ON i.session_id = a.session_id AND i.puzzle_id = a.puzzle_id
            WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id
          )
            WHEN 'normal' THEN 'normalTactics'
            WHEN 'calculation' THEN 'fullCalculation'
            ELSE skill_type
          END
          WHERE module = 'solve' AND skill_type = 'unclassified'
            AND EXISTS (
              SELECT 1 FROM solve_attempts a
              JOIN solve_sessions s ON s.id = a.session_id AND s.user_id = app_rating_events.user_id
              JOIN solve_session_items i
                ON i.session_id = a.session_id AND i.puzzle_id = a.puzzle_id
              WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id
                AND i.kind IN ('normal', 'calculation')
            )`,
  });
  await db.execute({
    sql: `UPDATE app_rating_events
          SET skill_type = CASE (
            SELECT s.mode FROM attempts a
            JOIN runs r ON r.id = a.run_id AND r.user_id = app_rating_events.user_id
            JOIN sets s ON s.id = r.set_id AND s.user_id = app_rating_events.user_id
            WHERE a.id = app_rating_events.id
          )
            WHEN 'normal' THEN 'normalTactics'
            WHEN 'completeCalculation' THEN 'fullCalculation'
            ELSE skill_type
          END
          WHERE module = 'woodpecker' AND skill_type = 'unclassified'
            AND EXISTS (
              SELECT 1 FROM attempts a
              JOIN runs r ON r.id = a.run_id AND r.user_id = app_rating_events.user_id
              JOIN sets s ON s.id = r.set_id AND s.user_id = app_rating_events.user_id
              WHERE a.id = app_rating_events.id AND s.mode IN ('normal', 'completeCalculation')
            )`,
  });
  await db.execute({
    sql: `UPDATE app_rating_events SET skill_type = 'normalTactics'
          WHERE module = 'review' AND skill_type = 'unclassified'
            AND EXISTS (
              SELECT 1 FROM review_attempts a
              WHERE a.id = app_rating_events.id AND a.user_id = app_rating_events.user_id
            )`,
  });
  await db.execute({
    sql: `UPDATE app_rating_events
          SET skill_type = CASE (
            SELECT e.type FROM hanging_exercises e
            JOIN hanging_runs r ON r.id = e.run_id AND r.user_id = app_rating_events.user_id
            WHERE e.id = app_rating_events.id
          )
            WHEN 'oneMoveBlunder' THEN 'hangingAfterMove'
            WHEN 'variationBlunder' THEN 'hangingAfterVariation'
            WHEN 'loosePieces' THEN 'undefendedPieces'
            ELSE skill_type
          END
          WHERE module = 'hanging' AND skill_type = 'unclassified'
            AND EXISTS (
              SELECT 1 FROM hanging_exercises e
              JOIN hanging_runs r ON r.id = e.run_id AND r.user_id = app_rating_events.user_id
              WHERE e.id = app_rating_events.id
                AND e.type IN ('oneMoveBlunder', 'variationBlunder', 'loosePieces')
            )`,
  });
};

export async function migrate(db: Db): Promise<void> {
  await drizzleMigrate(db as unknown as DrizzleDb, {
    migrationsFolder: fileURLToPath(new URL('./drizzle', import.meta.url)),
  });

  // Defensive backfills for legacy/migrated data (and legacy-shaped test fixtures).
  if (await hasColumn(db, 'app_rating_events', 'id')) {
    if (!(await hasColumn(db, 'app_rating_events', 'dedupe_key'))) {
      await db.execute(`ALTER TABLE app_rating_events ADD COLUMN dedupe_key TEXT`);
    }
    if (!(await hasColumn(db, 'app_rating_events', 'skill_type'))) {
      await db.execute(
        `ALTER TABLE app_rating_events ADD COLUMN skill_type TEXT NOT NULL DEFAULT 'unclassified'`,
      );
    }
    await db.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_app_rating_events_dedupe ON app_rating_events(dedupe_key)`,
    );
    await backfillRatingSkillTypes(db);
  }

  if (await hasColumn(db, 'endgame_challenges', 'challenge_id')) {
    if (!(await hasColumn(db, 'endgame_challenges', 'optimal_move_count'))) {
      await db.execute(`ALTER TABLE endgame_challenges ADD COLUMN optimal_move_count INTEGER`);
    }
  }
  if (await hasColumn(db, 'endgame_attempts', 'id')) {
    if (!(await hasColumn(db, 'endgame_attempts', 'moves_json'))) {
      await db.execute(`ALTER TABLE endgame_attempts ADD COLUMN moves_json TEXT NOT NULL DEFAULT '[]'`);
    }
  }
  if (await hasColumn(db, 'endgame_attempt_receipts', 'id')) {
    if (!(await hasColumn(db, 'endgame_attempt_receipts', 'request_hash'))) {
      await db.execute(
        `ALTER TABLE endgame_attempt_receipts ADD COLUMN request_hash TEXT NOT NULL DEFAULT ''`,
      );
    }
    if (!(await hasColumn(db, 'endgame_attempt_receipts', 'training_move_count'))) {
      await db.execute(
        `ALTER TABLE endgame_attempt_receipts ADD COLUMN training_move_count INTEGER NOT NULL DEFAULT 0`,
      );
    }
    if (!(await hasColumn(db, 'endgame_attempt_receipts', 'optimal'))) {
      await db.execute(`ALTER TABLE endgame_attempt_receipts ADD COLUMN optimal INTEGER NOT NULL DEFAULT 0`);
    }
    // Seed receipts from legacy attempts (idempotent).
    if (await hasColumn(db, 'endgame_attempts', 'id')) {
      await db.execute(
        `INSERT INTO endgame_attempt_receipts (user_id, id, challenge_id, result, request_hash, started_at)
         SELECT user_id, id, challenge_id, result, '', started_at FROM endgame_attempts
         ON CONFLICT (user_id, id) DO NOTHING`,
      );
      if (await hasColumn(db, 'endgame_attempts', 'moves_json')) {
        const legacyAttempts = await db.execute('SELECT user_id, id, moves_json FROM endgame_attempts');
        for (const row of legacyAttempts.rows) {
          await db.execute({
            sql: `UPDATE endgame_attempt_receipts SET training_move_count = ? WHERE user_id = ? AND id = ? AND training_move_count = 0`,
            args: [trainingMoveCountFromJson((row as any).moves_json), (row as any).user_id, (row as any).id],
          });
        }
      }
    }
  }
}

export async function closeDb(db: Db): Promise<void> {
  await (db as any).$client.end();
}

export { schema };
