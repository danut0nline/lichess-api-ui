// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, pkceChallenge } from '../crypto.ts';
import { seededShuffle } from '../random.ts';
import { createTestDb } from './helpers/testDb.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

describe('token encryption', () => {
  it('round-trips', () => {
    const secret = 'oauth-access-token';
    const encrypted = encrypt(secret, KEY);
    expect(encrypted).not.toContain(secret);
    expect(decrypt(encrypted, KEY)).toBe(secret);
  });
  it('uses a fresh IV per call', () => {
    expect(encrypt('x', KEY)).not.toBe(encrypt('x', KEY));
  });
  it('fails with the wrong key', () => {
    const encrypted = encrypt('x', KEY);
    expect(() => decrypt(encrypted, 'b3RoZXIta2V5')).toThrow();
  });
});

describe('pkce', () => {
  it('is deterministic and base64url', () => {
    const challenge = pkceChallenge('verifier');
    expect(challenge).toBe(pkceChallenge('verifier'));
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('seededShuffle', () => {
  it('is deterministic for a seed and differs across seeds', () => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f'];
    expect(seededShuffle(items, 'run:1')).toEqual(seededShuffle(items, 'run:1'));
    expect(seededShuffle(items, 'run:1')).not.toEqual(seededShuffle(items, 'run:2'));
    expect(seededShuffle(items, 'run:1').sort()).toEqual(items);
  });
});

describe('migrations', () => {
  it('creates the sets table with normal default mode', async () => {
    const db = await createTestDb();
    await db.execute({
      sql: `INSERT INTO sets (id, user_id, name, themes, rating_min, rating_max, puzzle_count, repetitions, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ['set-1', 'user-1', 'Legacy set', '[]', 1000, 2000, 20, 4, 1],
    });

    const row = await db.execute({ sql: 'SELECT mode FROM sets WHERE id = ?', args: ['set-1'] });
    expect(row.rows[0].mode).toBe('normal');
  });
});
