// Imports the Lichess puzzle database into Postgres.
//   pnpm import-puzzles                        # full official dump from database.lichess.org
//   pnpm import-puzzles --file sample.csv       # local CSV
//   pnpm import-puzzles --limit 1000            # cap rows
//   pnpm import-puzzles --db postgres://...     # override DATABASE_URL
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';
import { loadConfig } from '../server/config.ts';
import { closeDb, createDb, migrate } from '../server/db.ts';
import { importPuzzles } from '../server/puzzleImport.ts';
import { stripZstdSkippableFrames } from '../server/zstd.ts';

const DEFAULT_URL = 'https://database.lichess.org/lichess_db_puzzle.csv.zst';

const arg = (name: string): string | undefined => {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
};

const config = loadConfig();
const databaseUrl = arg('db') ?? config.databaseUrl;
const limit = Number(arg('limit') ?? 0);
const file = arg('file');
const url = arg('url') ?? DEFAULT_URL;

const db = createDb(databaseUrl);
await migrate(db);

let source: Readable;
if (file) {
  console.log(`Reading ${file}`);
  source = createReadStream(file);
} else {
  console.log(`Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  source = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
    .pipe(stripZstdSkippableFrames())
    .pipe(createZstdDecompress());
}

const lines = createInterface({ input: source, crlfDelay: Infinity });
let last = 0;
const { rows, themes } = await importPuzzles(db, lines, {
  limit: limit || undefined,
  onProgress: n => {
    if (n - last >= 50_000) {
      last = n;
      console.log(`${n.toLocaleString()} puzzles...`);
    }
  },
});
// With --limit, stop the stream so the rest of the download is aborted.
lines.close();
source.destroy();
console.log(`Imported ${rows.toLocaleString()} puzzle rows (${themes.length} themes) into ${databaseUrl}`);
await closeDb(db);
