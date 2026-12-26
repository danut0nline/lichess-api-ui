import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { onTestFinished } from 'vitest';
import { closeDb, createDb, migrate, type Db } from '../../db.ts';

const { Client } = pg;

const adminUrl = (): string =>
  process.env.TEST_DATABASE_URL?.trim() || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const quoteIdent = (id: string): string => '"' + id.replace(/"/g, '""') + '"';

export async function createTestDb(): Promise<Db> {
  const admin = adminUrl();
  const name = `t_${randomUUID().replace(/-/g, '')}`;
  const client = new Client({ connectionString: admin });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE ${quoteIdent(name)}`);
  } finally {
    await client.end();
  }

  const url = new URL(admin);
  url.pathname = `/${name}`;
  const db = createDb(url.toString());
  (db as any).__testDbName = name;
  try {
    await migrate(db);
  } catch (err) {
    await destroyTestDb(db).catch(() => {});
    throw err;
  }

  try {
    onTestFinished(async () => {
      await destroyTestDb(db);
    });
  } catch {
    // Not in a vitest test context; caller is responsible for cleanup.
  }

  return db;
}

export async function destroyTestDb(db: Db): Promise<void> {
  const name = (db as any).__testDbName as string | undefined;
  if ((db as any).__testDbDestroyed) return;
  (db as any).__testDbDestroyed = true;
  await closeDb(db).catch(() => {});
  if (name) await dropTestDb(name);
}

async function dropTestDb(name: string): Promise<void> {
  const client = new Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`);
  } finally {
    await client.end();
  }
}
