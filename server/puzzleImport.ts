import type { Db } from './db.ts';

export interface PuzzleCsvRow {
  id: string;
  fen: string;
  moves: string;
  rating: number;
  ratingDeviation: number;
  popularity: number;
  plays: number;
  themes: string[];
  gameUrl: string;
  openingTags: string;
}

export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

// Columns: PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags
export function mapPuzzleRow(fields: string[]): PuzzleCsvRow | undefined {
  if (fields.length < 9) return undefined;
  const [id, fen, moves, rating, ratingDeviation, popularity, plays, themes, gameUrl, openingTags = ''] =
    fields;
  const n = Number(rating);
  if (!id || !fen || !moves || !Number.isFinite(n)) return undefined;
  return {
    id,
    fen,
    moves,
    rating: n,
    ratingDeviation: Number(ratingDeviation) || 0,
    popularity: Number(popularity) || 0,
    plays: Number(plays) || 0,
    themes: themes.split(' ').filter(Boolean),
    gameUrl,
    openingTags,
  };
}

export interface ImportOptions {
  batchSize?: number;
  limit?: number;
  onProgress?: (rows: number) => void;
}

export interface ImportResult {
  rows: number;
  themes: string[];
}

// Consumes decompressed CSV lines. Idempotent: re-running skips existing puzzles.
export async function importPuzzles(
  db: Db,
  lines: AsyncIterable<string>,
  opts: ImportOptions = {},
): Promise<ImportResult> {
  const batchSize = opts.batchSize ?? 5000;
  const themes = new Set<string>();
  let rows = 0;
  let pending: { sql: string; args: (string | number | null)[] }[] = [];

  const flush = async () => {
    if (!pending.length) return;
    await db.batch(pending, 'write');
    pending = [];
  };

  for await (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (!line || line.startsWith('PuzzleId,')) continue;
    const row = mapPuzzleRow(parseCsvLine(line));
    if (!row) continue;
    rows++;
    for (const theme of row.themes) themes.add(theme);
    pending.push({
      sql: `INSERT INTO puzzles (id, fen, moves, rating, rating_deviation, popularity, plays, game_url, opening_tags)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO NOTHING`,
      args: [
        row.id,
        row.fen,
        row.moves,
        row.rating,
        row.ratingDeviation,
        row.popularity,
        row.plays,
        row.gameUrl,
        row.openingTags,
      ],
    });
    pending.push({
      sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?) ON CONFLICT (puzzle_id, theme) DO NOTHING',
      args: [row.id, row.themes.length ? row.themes[0] : ''],
    });
    // Remaining themes for this puzzle.
    for (const theme of row.themes.slice(1))
      pending.push({
        sql: 'INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?) ON CONFLICT (puzzle_id, theme) DO NOTHING',
        args: [row.id, theme],
      });
    if (pending.length >= batchSize) {
      await flush();
      opts.onProgress?.(rows);
    }
    if (opts.limit && rows >= opts.limit) break;
  }
  await flush();

  const count = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM puzzles' });
  const existingThemes = await db.execute({ sql: `SELECT value FROM meta WHERE key = 'themes'` });
  const mergedThemes = new Set<string>(themes);
  if (existingThemes.rows[0])
    for (const t of JSON.parse(String(existingThemes.rows[0].value)) as string[]) mergedThemes.add(t);
  const now = Date.now();
  await db.batch(
    [
      {
        sql: `INSERT INTO meta (key, value) VALUES ('puzzle_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [String(count.rows[0]?.n ?? 0)],
      },
      {
        sql: `INSERT INTO meta (key, value) VALUES ('themes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [JSON.stringify([...mergedThemes].sort())],
      },
      {
        sql: `INSERT INTO meta (key, value) VALUES ('imported_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [String(now)],
      },
    ],
    'write',
  );
  return { rows, themes: [...mergedThemes].sort() };
}
