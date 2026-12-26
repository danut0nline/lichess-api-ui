/**
 * Manual one-off data migration: Turso/libSQL (source) -> Postgres (target).
 *
 * Usage:
 *   pnpm migrate:data
 *   pnpm migrate:data -- --dry-run
 *   pnpm migrate:data -- --truncate            # clear target tables before copy
 *   pnpm migrate:data -- --only users,sessions  # copy selected tables only
 *   pnpm migrate:data -- --batch-size 500
 *
 * Env (source):
 *   TURSO_DATABASE_URL / SOURCE_TURSO_DATABASE_URL  (required)
 *   TURSO_AUTH_TOKEN   / SOURCE_TURSO_AUTH_TOKEN    (optional, for hosted Turso)
 *
 * Env (target):
 *   DATABASE_URL / DATABASE_URL_UNPOOLED / TARGET_DATABASE_URL (required)
 *
 * Safety / rerun behavior:
 * - No secrets or token values are logged (URLs are redacted to host/db).
 * - Tables are copied in FK/logical dependency order.
 * - By default this runs WITHOUT truncation. Rows are inserted with
 *   ON CONFLICT DO NOTHING, so reruns are idempotent but will not overwrite
 *   rows that already exist in target. If a previous run partially copied a
 *   table, rerun after inspecting counts or use --truncate for a clean reload.
 * - --truncate deletes rows from selected target tables in reverse dependency
 *   order inside a single transaction before copying. Use only when you intend
 *   to replace target data.
 * - Copy is performed table-by-table. Each table's batches are committed in
 *   their own transaction (or a single transaction when --truncate is used for
 *   the truncate+copy of that table) so progress is visible; a failure stops
 *   the run with a non-zero exit code.
 * - Verification prints per-table source/target counts and fails on mismatch.
 *
 * Not wired into CI/deploy. Run manually against the intended databases.
 */
import { createClient, type Client } from '@libsql/client';
import pg from 'pg';

const { Pool } = pg;

const args = process.argv.slice(2);
const hasFlag = (name: string) => args.includes(`--${name}`);
const arg = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const DRY_RUN = hasFlag('dry-run');
const TRUNCATE = hasFlag('truncate');
const ONLY = arg('only')
  ?.split(',')
  .map(s => s.trim())
  .filter(Boolean);
const BATCH_SIZE = Math.max(1, Number(arg('batch-size') ?? 1000));

// FK/logical dependency order (parents before children). Keep in sync with server/schema.ts.
const TABLES_IN_ORDER = [
  'users',
  'sessions',
  'oauth_states',
  'puzzles',
  'puzzle_themes',
  'meta',
  'sets',
  'set_puzzles',
  'runs',
  'attempts',
  'lichess_submissions',
  'lichess_dashboard',
  'lichess_puzzle_rating',
  'review_cards',
  'review_attempts',
  'daily_plans',
  'daily_plan_settings',
  'daily_plan_weekly_endgame',
  'daily_plan_items',
  'daily_plan_hanging_exercises',
  'daily_plan_attempts',
  'solve_sessions',
  'solve_session_items',
  'solve_attempts',
  'hanging_runs',
  'hanging_exercises',
  'hanging_attempts',
  'attacked_runs',
  'attacked_exercises',
  'app_rating_events',
  'app_rating_state',
  'app_rating_skill_state',
  'app_rating_performance_cache',
  'app_rating_performance_locks',
  'app_rating_overview_rate_limits',
  'endgame_challenges',
  'endgame_attempts',
  'endgame_attempt_receipts',
  'endgame_progress',
] as const;

type TableName = (typeof TABLES_IN_ORDER)[number];

const tableSet = new Set<string>(TABLES_IN_ORDER);
const selectedTables: TableName[] = (ONLY ?? [...TABLES_IN_ORDER]).filter((t): t is TableName => {
  if (!tableSet.has(t)) throw new Error(`Unknown table in --only: ${t}`);
  return true;
}) as TableName[];

if (selectedTables.length === 0) throw new Error('No tables selected');

const redactUrl = (value: string): string => {
  try {
    const u = new URL(value);
    const db = u.pathname.replace(/^\//, '') || '(default)';
    return u.host ? `${u.protocol}//${u.host}/${db}` : `${u.protocol}${db}`;
  } catch {
    return '(unparseable url)';
  }
};

const sourceUrl = process.env.SOURCE_TURSO_DATABASE_URL || process.env.TURSO_DATABASE_URL;
const sourceToken = process.env.SOURCE_TURSO_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN;
const targetUrl =
  process.env.TARGET_DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;

if (!sourceUrl) {
  throw new Error('Missing source URL: set TURSO_DATABASE_URL or SOURCE_TURSO_DATABASE_URL');
}
if (!targetUrl) {
  throw new Error('Missing target URL: set DATABASE_URL / DATABASE_URL_UNPOOLED / TARGET_DATABASE_URL');
}

const quoteIdent = (id: string): string => '"' + id.replace(/"/g, '""') + '"';

const normalizeValue = (v: unknown): unknown => {
  if (typeof v === 'bigint') {
    const n = Number(v);
    if (!Number.isSafeInteger(n) && v !== BigInt(n)) return v.toString();
    return n;
  }
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return v;
};

async function tableExistsSqlite(client: Client, table: string): Promise<boolean> {
  const res = await client.execute({
    sql: `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`,
    args: [table],
  });
  return res.rows.length > 0;
}

async function tableExistsPg(pool: pg.Pool, table: string): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return (res.rowCount ?? 0) > 0;
}

async function getSqliteColumns(client: Client, table: string): Promise<string[]> {
  const res = await client.execute(`PRAGMA table_info(${quoteIdent(table)})`);
  const cols = res.rows.map(r => String((r as any).name));
  if (cols.length === 0) throw new Error(`No columns found for source table ${table}`);
  return cols;
}

async function getPgColumns(pool: pg.Pool, table: string): Promise<string[]> {
  const res = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  const cols = res.rows.map(r => String(r.column_name));
  if (cols.length === 0) throw new Error(`No columns found for target table ${table}`);
  return cols;
}

async function countSqlite(client: Client, table: string): Promise<number> {
  const res = await client.execute(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`);
  return Number((res.rows[0] as any).n ?? 0);
}

async function countPg(pool: pg.Pool, table: string): Promise<number> {
  const res = await pool.query(`SELECT COUNT(*)::bigint AS n FROM ${quoteIdent(table)}`);
  return Number(res.rows[0]?.n ?? 0);
}

async function hasRowid(client: Client, table: string): Promise<boolean> {
  try {
    await client.execute(`SELECT rowid FROM ${quoteIdent(table)} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

type TableReport = {
  table: string;
  sourceCount: number;
  targetCountBefore: number;
  copied: number;
  targetCountAfter: number;
  skipped: boolean;
  note?: string;
};

async function copyTable(
  source: Client,
  target: pg.Pool,
  table: TableName,
  batchSize: number,
): Promise<TableReport> {
  const sourceExists = await tableExistsSqlite(source, table);
  if (!sourceExists) {
    return {
      table,
      sourceCount: 0,
      targetCountBefore: 0,
      copied: 0,
      targetCountAfter: 0,
      skipped: true,
      note: 'missing in source (skipped)',
    };
  }
  const targetExists = await tableExistsPg(target, table);
  if (!targetExists) {
    throw new Error(`Target table missing: ${table}. Run schema migrations first.`);
  }

  const sourceCols = await getSqliteColumns(source, table);
  const targetCols = new Set(await getPgColumns(target, table));
  const cols = sourceCols.filter(c => targetCols.has(c));
  const missingInTarget = sourceCols.filter(c => !targetCols.has(c));
  if (cols.length === 0) throw new Error(`No matching columns for table ${table}`);
  if (missingInTarget.length > 0) {
    console.warn(`  [${table}] columns missing in target (ignored): ${missingInTarget.join(', ')}`);
  }

  const sourceCount = await countSqlite(source, table);
  const targetCountBefore = await countPg(target, table);

  if (DRY_RUN) {
    return {
      table,
      sourceCount,
      targetCountBefore,
      copied: 0,
      targetCountAfter: targetCountBefore,
      skipped: false,
      note: 'dry-run',
    };
  }

  const colSql = cols.map(quoteIdent).join(', ');
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const insertSql = `INSERT INTO ${quoteIdent(table)} (${colSql}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

  let copied = 0;
  const rowidMode = await hasRowid(source, table);
  const client = await target.connect();
  try {
    await client.query('BEGIN');
    if (rowidMode) {
      let lastRowid = -1;
      while (true) {
        const res = await source.execute({
          sql: `SELECT rowid AS __rowid, ${cols.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          args: [lastRowid, batchSize],
        });
        if (res.rows.length === 0) break;
        for (const row of res.rows as any[]) {
          const rowid = Number(row.__rowid);
          if (Number.isFinite(rowid)) lastRowid = rowid;
          const values = cols.map(c => normalizeValue(row[c]));
          await client.query(insertSql, values);
          copied++;
        }
        if (res.rows.length < batchSize) break;
      }
    } else {
      let offset = 0;
      while (true) {
        const res = await source.execute({
          sql: `SELECT ${cols.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} LIMIT ? OFFSET ?`,
          args: [batchSize, offset],
        });
        if (res.rows.length === 0) break;
        for (const row of res.rows as any[]) {
          const values = cols.map(c => normalizeValue(row[c]));
          await client.query(insertSql, values);
          copied++;
        }
        offset += res.rows.length;
        if (res.rows.length < batchSize) break;
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  const targetCountAfter = await countPg(target, table);
  return { table, sourceCount, targetCountBefore, copied, targetCountAfter, skipped: false };
}

async function main() {
  console.log('Turso -> Postgres data migration');
  console.log(`  source: ${redactUrl(sourceUrl!)}`);
  console.log(`  target: ${redactUrl(targetUrl!)}`);
  console.log(`  dry-run: ${DRY_RUN}`);
  console.log(`  truncate: ${TRUNCATE}`);
  console.log(`  batch-size: ${BATCH_SIZE}`);
  console.log(`  tables: ${selectedTables.join(', ')}`);
  if (!DRY_RUN) {
    console.log('');
    console.log('NOTE: This is a manual data migration. Back up target before running against production.');
    console.log('      Reruns without --truncate use ON CONFLICT DO NOTHING (idempotent, no overwrites).');
  }

  const source = createClient({ url: sourceUrl!, authToken: sourceToken || undefined });
  const target = new Pool({
    connectionString: targetUrl!,
    max: 2,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });

  const reports: TableReport[] = [];
  let failed = false;

  try {
    // Connectivity checks (no secrets printed).
    await source.execute('SELECT 1');
    await target.query('SELECT 1');
    console.log('\nConnectivity: OK');

    if (TRUNCATE && !DRY_RUN) {
      console.log('\nTruncating selected target tables (reverse dependency order)...');
      const client = await target.connect();
      try {
        await client.query('BEGIN');
        for (const table of [...selectedTables].reverse()) {
          const exists = await tableExistsPg(target, table);
          if (!exists) {
            console.log(`  skip truncate ${table} (missing in target)`);
            continue;
          }
          await client.query(`DELETE FROM ${quoteIdent(table)}`);
          console.log(`  truncated ${table}`);
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } else if (TRUNCATE && DRY_RUN) {
      console.log('\n[dry-run] would truncate selected target tables in reverse dependency order');
    }

    console.log('\nCopying tables...');
    for (const table of selectedTables) {
      const started = Date.now();
      console.log(`\n[${table}]`);
      const report = await copyTable(source, target, table, BATCH_SIZE);
      reports.push(report);
      const ms = Date.now() - started;
      const details = [
        `source=${report.sourceCount}`,
        `target_before=${report.targetCountBefore}`,
        `copied=${report.copied}`,
        `target_after=${report.targetCountAfter}`,
      ];
      if (report.note) details.push(report.note);
      details.push(`${ms}ms`);
      console.log(`  ${details.join(' ')}`);
    }

    // Verification / integrity report
    console.log('\n=== Verification report ===');
    console.log('table\tsource\ttarget_before\tcopied\ttarget_after\tstatus');
    for (const r of reports) {
      let status = 'OK';
      if (r.skipped) {
        status = r.note ?? 'SKIPPED';
      } else if (DRY_RUN) {
        status = 'DRY_RUN';
      } else if (r.targetCountAfter < r.sourceCount) {
        status = 'MISMATCH';
        failed = true;
      } else if (TRUNCATE && r.targetCountAfter !== r.sourceCount) {
        // After truncate+copy, counts should match exactly (ON CONFLICT DO NOTHING
        // is harmless since table was emptied, but duplicates in source would differ).
        status = 'MISMATCH';
        failed = true;
      } else if (!TRUNCATE && r.targetCountAfter > r.sourceCount) {
        // Target had extra rows; not necessarily an error, but flag for review.
        status = 'TARGET_HAS_EXTRA_ROWS';
      } else if (!TRUNCATE && r.targetCountAfter === r.sourceCount) {
        status = 'OK';
      } else {
        status = 'OK';
      }
      console.log(
        `${r.table}\t${r.sourceCount}\t${r.targetCountBefore}\t${r.copied}\t${r.targetCountAfter}\t${status}`,
      );
    }

    // Key integrity checks (counts only; no secret values).
    console.log('\n=== Key integrity checks ===');
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
    const reportBy = new Map(reports.map(r => [r.table, r]));
    const mustMatch = ['users', 'sessions', 'puzzles', 'puzzle_themes', 'attempts', 'review_cards', 'runs'];
    for (const name of mustMatch) {
      const r = reportBy.get(name);
      if (!r) {
        checks.push({ name: `${name} present`, ok: true, detail: 'not selected' });
        continue;
      }
      if (r.skipped) {
        checks.push({ name: `${name} present`, ok: true, detail: r.note ?? 'skipped' });
        continue;
      }
      const ok = DRY_RUN ? true : r.targetCountAfter >= r.sourceCount;
      checks.push({
        name: `${name} count`,
        ok,
        detail: `source=${r.sourceCount} target=${r.targetCountAfter}`,
      });
    }

    // Orphan sanity checks on target when both sides copied/available.
    if (!DRY_RUN) {
      const orphanChecks: Array<{ name: string; sql: string }> = [
        {
          name: 'sessions without user',
          sql: `SELECT COUNT(*)::bigint AS n FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE u.id IS NULL`,
        },
        {
          name: 'runs without user',
          sql: `SELECT COUNT(*)::bigint AS n FROM runs r LEFT JOIN users u ON u.id = r.user_id WHERE u.id IS NULL`,
        },
        {
          name: 'attempts without run',
          sql: `SELECT COUNT(*)::bigint AS n FROM attempts a LEFT JOIN runs r ON r.id = a.run_id WHERE r.id IS NULL`,
        },
        {
          name: 'puzzle_themes without puzzle',
          sql: `SELECT COUNT(*)::bigint AS n FROM puzzle_themes pt LEFT JOIN puzzles p ON p.id = pt.puzzle_id WHERE p.id IS NULL`,
        },
      ];
      for (const check of orphanChecks) {
        // Only run when referenced tables exist in target.
        try {
          const res = await target.query(check.sql);
          const n = Number(res.rows[0]?.n ?? 0);
          checks.push({ name: check.name, ok: n === 0, detail: String(n) });
        } catch (e) {
          checks.push({ name: check.name, ok: false, detail: `check failed: ${(e as Error).message}` });
        }
      }
    }

    for (const c of checks) {
      console.log(`${c.ok ? 'PASS' : 'FAIL'}\t${c.name}\t${c.detail}`);
      if (!c.ok) failed = true;
    }

    if (failed) {
      console.error('\nMigration finished with verification failures.');
      process.exitCode = 1;
    } else {
      console.log('\nMigration finished successfully.');
    }
  } finally {
    source.close();
    await target.end();
  }
}

main().catch(err => {
  console.error('Migration failed:', (err as Error).message);
  process.exit(1);
});
