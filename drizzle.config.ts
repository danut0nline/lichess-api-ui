import { defineConfig } from 'drizzle-kit';

const url = process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim();
if (!url) throw new Error('DATABASE_URL (or DATABASE_URL_UNPOOLED) is required for drizzle-kit');

export default defineConfig({
  dialect: 'postgresql',
  schema: './server/schema.ts',
  out: './server/drizzle',
  dbCredentials: { url },
  strict: true,
});
