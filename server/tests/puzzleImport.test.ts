// @vitest-environment node
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createTestDb } from './helpers/testDb.ts';
import { importPuzzles, mapPuzzleRow, parseCsvLine } from '../puzzleImport.ts';

const line = (id: string, themes: string) =>
  `${id},rk1/8/8/8/8/8/8/K7 w - - 0 1,a1a2 a8a7,1500,80,90,1000,${themes},https://lichess.org/${id},opening1`;

describe('parseCsvLine', () => {
  it('splits plain fields', () => {
    expect(parseCsvLine('a,b,c')).toEqual(['a', 'b', 'c']);
  });
  it('handles quoted commas and escaped quotes', () => {
    expect(parseCsvLine('a,"b,c","d""e"')).toEqual(['a', 'b,c', 'd"e']);
  });
});

describe('mapPuzzleRow', () => {
  it('maps a data row', () => {
    const row = mapPuzzleRow(parseCsvLine(line('p1', 'fork pin')))!;
    expect(row.id).toBe('p1');
    expect(row.rating).toBe(1500);
    expect(row.themes).toEqual(['fork', 'pin']);
    expect(row.gameUrl).toBe('https://lichess.org/p1');
  });
  it('rejects short and invalid rows', () => {
    expect(mapPuzzleRow(['a'])).toBeUndefined();
    expect(mapPuzzleRow(['p1', 'fen', '', 'nope'])).toBeUndefined();
  });
});

describe('importPuzzles', () => {
  it('imports rows, themes and metadata idempotently', async () => {
    const db = await createTestDb();
    const csv = ['PuzzleId,FEN,Moves', line('p1', 'fork pin'), line('p2', 'fork')];
    const result = await importPuzzles(db, Readable.from(csv));
    expect(result.rows).toBe(2);
    expect(result.themes).toEqual(['fork', 'pin']);

    const puzzles = await db.execute('SELECT COUNT(*) AS n FROM puzzles');
    expect(Number(puzzles.rows[0].n)).toBe(2);
    const themes = await db.execute('SELECT COUNT(*) AS n FROM puzzle_themes');
    expect(Number(themes.rows[0].n)).toBe(3);

    const meta = await db.execute(`SELECT key, value FROM meta ORDER BY key`);
    expect(meta.rows.map(r => r.key)).toEqual(['imported_at', 'puzzle_count', 'themes']);
    expect(String(meta.rows.find(r => r.key === 'puzzle_count')?.value)).toBe('2');

    // Re-run: no duplicates.
    await importPuzzles(db, Readable.from(csv));
    const again = await db.execute('SELECT COUNT(*) AS n FROM puzzles');
    expect(Number(again.rows[0].n)).toBe(2);
  });

  it('respects the row limit', async () => {
    const db = await createTestDb();
    const csv = [line('p1', 'fork'), line('p2', 'fork'), line('p3', 'fork')];
    const result = await importPuzzles(db, Readable.from(csv), { limit: 2 });
    expect(result.rows).toBe(2);
  });
});
