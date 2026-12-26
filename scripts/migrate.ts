// Runs the schema migrations against DATABASE_URL (local Postgres or Neon).
import { loadConfig } from '../server/config.ts';
import { closeDb, createDb, migrate } from '../server/db.ts';

const config = loadConfig();
const db = createDb(config.databaseUrl);
try {
  await migrate(db);
  console.log(`Migrated ${config.databaseUrl}`);
} finally {
  await closeDb(db);
}
