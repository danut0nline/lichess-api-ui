// Lazy plan generation: review snapshot, weakness-themed puzzle bands, blind
// tactics and hanging-piece exercises.

import { randomUUID } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { fetchPuzzleRating } from '../lichess.ts';
import { shuffle, topWeakThemes } from '../internal.ts';
import { pickPuzzlesExcludingReviewCards } from '../puzzles.ts';
import type { SqlStatement } from '../review.ts';
import { generateExercise } from '../hangingExercises.ts';
import { createSyzygyClient } from '../syzygy.ts';
import { DAILY_PLAN_BAND } from '../../shared/dailyPlan.ts';
import { HANG_PATTERN, type HangingExerciseType } from '../../shared/hanging.ts';
import { getPlan, getSettings } from './store.ts';
import { ensureDailyPlanEndgame } from './endgame.ts';
import type { EnsureOutcome, PickedBand, PlanError } from './types.ts';

const MAX_RATING = 4000;

const randomizeHangingPositions = async (db: Db, userId: string, planDate: string) => {
  const res = await db.execute({
    sql: `SELECT position, kind, puzzle_id FROM daily_plan_items
          WHERE user_id = ? AND plan_date = ? ORDER BY position`,
    args: [userId, planDate],
  });
  const reviews = res.rows.filter(row => row.kind === 'review');
  const regular = res.rows.filter(row => row.kind !== 'review' && row.kind !== 'hanging');
  const hanging = shuffle(res.rows.filter(row => row.kind === 'hanging'));
  if (!hanging.length) return;

  const total = regular.length + hanging.length;
  const hangingPositions = new Set(
    shuffle(Array.from({ length: total }, (_, index) => index)).slice(0, hanging.length),
  );
  const mixed: typeof res.rows = [];
  let regularIndex = 0;
  let hangingIndex = 0;
  for (let position = 0; position < total; position++) {
    mixed.push(hangingPositions.has(position) ? hanging[hangingIndex++] : regular[regularIndex++]);
  }

  const orderedIds = [...reviews, ...mixed].map(row => String(row.puzzle_id));
  // (user_id, plan_date, position) is the primary key, so a permutation has to
  // move every row out of the way first. After that single shift, one CASE
  // statement assigns all final positions; the targets (0..N-1) are all free
  // because every row is temporarily negative.
  const cases = orderedIds.map(() => 'WHEN ? THEN ?').join(' ');
  await db.batch(
    [
      {
        sql: `UPDATE daily_plan_items SET position = -position - 1
              WHERE user_id = ? AND plan_date = ?`,
        args: [userId, planDate],
      },
      {
        sql: `UPDATE daily_plan_items SET position = CASE puzzle_id ${cases} ELSE position END
              WHERE user_id = ? AND plan_date = ?`,
        args: [...orderedIds.flatMap((id, position) => [id, position]), userId, planDate],
      },
    ],
    'write',
  );
};

const ensureHangingExercises = async (
  db: Db,
  userId: string,
  planDate: string,
  count: number,
  themes: () => Promise<string[]>,
): Promise<EnsureOutcome> => {
  const claimed = await db.execute({
    sql: `UPDATE daily_plans SET hanging_ready = -1
          WHERE user_id = ? AND plan_date = ? AND hanging_ready = 0`,
    args: [userId, planDate],
  });
  if (!claimed.rowsAffected) return { changed: false };

  try {
    // Ranking is expensive, so it only runs after the claim proves this
    // section actually needs generating.
    const themeList = count > 0 ? await themes() : [];
    if (count > 0 && !themeList.length) {
      await db.execute({
        sql: `UPDATE daily_plans SET hanging_ready = 0 WHERE user_id = ? AND plan_date = ? AND hanging_ready = -1`,
        args: [userId, planDate],
      });
      return {
        error: 'Complete at least three puzzles in a theme to build weakness-based hanging-piece exercises.',
        changed: false,
      };
    }
    const typeOrder = shuffle(
      Array.from({ length: count }, (_, index) => HANG_PATTERN[index % HANG_PATTERN.length]),
    );
    const generated: {
      id: string;
      type: HangingExerciseType;
      exercise: NonNullable<Awaited<ReturnType<typeof generateExercise>>>;
    }[] = [];
    const usedFens = new Set<string>();
    for (const type of typeOrder) {
      let exercise: (typeof generated)[number]['exercise'] | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const candidate = await generateExercise(db, type, undefined, themeList);
        if (!candidate) break;
        if (!usedFens.has(candidate.fen)) {
          exercise = candidate;
          break;
        }
      }
      if (!exercise) throw new Error('Not enough suitable puzzles to build the hanging-piece section.');
      usedFens.add(exercise.fen);
      generated.push({ id: randomUUID(), type, exercise });
    }

    const itemCount = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM daily_plan_items WHERE user_id = ? AND plan_date = ?`,
      args: [userId, planDate],
    });
    const startPosition = Number(itemCount.rows[0]?.n ?? 0);
    const statements: SqlStatement[] = [];
    for (const [index, item] of generated.entries()) {
      statements.push(
        {
          sql: `INSERT INTO daily_plan_hanging_exercises
                (id, user_id, plan_date, type, fen, payload, answer, puzzle_rating, puzzle_deviation)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            item.id,
            userId,
            planDate,
            item.type,
            item.exercise.fen,
            JSON.stringify(item.exercise.payload),
            JSON.stringify(item.exercise.answer),
            item.exercise.puzzleRating ?? 1500,
            item.exercise.puzzleDeviation ?? 0,
          ],
        },
        {
          sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
                VALUES (?, ?, ?, 'hanging', ?)`,
          args: [userId, planDate, startPosition + index, item.id],
        },
      );
    }
    statements.push({
      sql: `UPDATE daily_plans SET hanging_ready = 1, updated_at = ?
            WHERE user_id = ? AND plan_date = ? AND hanging_ready = -1`,
      args: [Date.now(), userId, planDate],
    });
    await db.batch(statements, 'write');
    return { changed: true };
  } catch (err) {
    await db.execute({
      sql: `UPDATE daily_plans SET hanging_ready = 0 WHERE user_id = ? AND plan_date = ? AND hanging_ready = -1`,
      args: [userId, planDate],
    });
    console.warn('Failed to build daily hanging-piece exercises', err);
    return {
      error: err instanceof Error ? err.message : 'Failed to build hanging-piece exercises',
      changed: false,
    };
  }
};

const pickBand = async (
  db: Db,
  userId: string,
  rating: number,
  count: number,
  themes: string[],
  options: { excludeIds?: string[]; requireGameUrl?: boolean } = {},
): Promise<PickedBand> => {
  const center = Math.min(MAX_RATING, Math.max(0, rating));
  let picked: PickedBand = {
    ids: [],
    ratingMin: Math.max(0, center - DAILY_PLAN_BAND),
    ratingMax: Math.min(MAX_RATING, center + DAILY_PLAN_BAND),
  };
  for (let radius = DAILY_PLAN_BAND; ; radius += DAILY_PLAN_BAND) {
    const ratingMin = Math.max(0, center - radius);
    const ratingMax = Math.min(MAX_RATING, center + radius);
    const ids = await pickPuzzlesExcludingReviewCards(db, {
      ratingMin,
      ratingMax,
      count,
      userId,
      themes,
      ...options,
    });
    picked = { ids, ratingMin, ratingMax };
    if (ids.length >= count || (ratingMin === 0 && ratingMax === MAX_RATING)) return picked;
  }
};

const ensureBlindPuzzles = async (
  db: Db,
  userId: string,
  planDate: string,
  themes: () => Promise<string[]>,
): Promise<EnsureOutcome> => {
  const plan = await getPlan(db, userId, planDate);
  if (!plan) return { changed: false };
  const settings = await getSettings(db, userId);
  if (settings.blind === 0) {
    await db.execute({
      sql: `UPDATE daily_plans SET blind_ready = 1 WHERE user_id = ? AND plan_date = ? AND blind_ready = 0`,
      args: [userId, planDate],
    });
    return { changed: false };
  }
  if (plan.puzzle_rating == null) return { changed: false };
  const claimed = await db.execute({
    sql: `UPDATE daily_plans SET blind_ready = -1
          WHERE user_id = ? AND plan_date = ? AND blind_ready = 0`,
    args: [userId, planDate],
  });
  if (!claimed.rowsAffected) return { changed: false };

  try {
    const existing = await db.execute({
      sql: `SELECT puzzle_id FROM daily_plan_items WHERE user_id = ? AND plan_date = ?`,
      args: [userId, planDate],
    });
    const excludeIds = existing.rows.map(row => String(row.puzzle_id));
    const center = Math.min(MAX_RATING, Math.max(0, Number(plan.puzzle_rating)));
    // Ranking is expensive, so it only runs after the claim proves this
    // section actually needs generating.
    const themeList = await themes();
    if (!themeList.length) {
      await db.execute({
        sql: `UPDATE daily_plans SET blind_ready = 0 WHERE user_id = ? AND plan_date = ? AND blind_ready = -1`,
        args: [userId, planDate],
      });
      return {
        error: 'Complete at least three puzzles in a theme to build weakness-based blind tactics.',
        changed: false,
      };
    }
    const picked = await pickBand(db, userId, center, settings.blind, themeList, {
      excludeIds,
      requireGameUrl: true,
    });
    if (picked.ids.length < settings.blind) {
      await db.execute({
        sql: `UPDATE daily_plans SET blind_ready = 0 WHERE user_id = ? AND plan_date = ? AND blind_ready = -1`,
        args: [userId, planDate],
      });
      return {
        error: `Not enough weakness-list Lichess game-backed puzzles to build the blind-tactics section (found ${picked.ids.length}, need ${settings.blind}).`,
        changed: false,
      };
    }

    const count = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM daily_plan_items WHERE user_id = ? AND plan_date = ?`,
      args: [userId, planDate],
    });
    const startPosition = Number(count.rows[0]?.n ?? 0);
    await db.batch(
      [
        ...picked.ids.map((puzzleId, index) => ({
          sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
                VALUES (?, ?, ?, 'blind', ?)`,
          args: [userId, planDate, startPosition + index, puzzleId],
        })),
        {
          sql: `UPDATE daily_plans
                SET blind_ready = 1, rating_min = LEAST(rating_min, ?), rating_max = GREATEST(rating_max, ?),
                    updated_at = ?
                WHERE user_id = ? AND plan_date = ? AND blind_ready = -1`,
          args: [picked.ratingMin, picked.ratingMax, Date.now(), userId, planDate],
        },
      ],
      'write',
    );
    return { changed: true };
  } catch (err) {
    await db.execute({
      sql: `UPDATE daily_plans SET blind_ready = 0 WHERE user_id = ? AND plan_date = ? AND blind_ready = -1`,
      args: [userId, planDate],
    });
    console.warn('Failed to build daily blind-tactics puzzles', err);
    return {
      error: err instanceof Error ? err.message : 'Failed to build blind-tactics puzzles',
      changed: false,
    };
  }
};

export const ensurePlan = async (
  db: Db,
  config: Config,
  fetchImpl: typeof fetch,
  userId: string,
  planDate: string,
): Promise<PlanError> => {
  let changed = false;
  let endgameError: string | undefined;
  const result = await (async (): Promise<PlanError> => {
    const now = Date.now();
    const settings = await getSettings(db, userId);
    const querySyzygy = createSyzygyClient(fetchImpl);
    // Memoized lazily: most requests find the plan already generated, so the
    // expensive weakness ranking only runs when a section actually needs it.
    let cachedThemes: string[] | undefined;
    const themes = async (): Promise<string[]> => {
      if (cachedThemes === undefined) {
        cachedThemes =
          settings.rating + settings.calculation + settings.blind + settings.hanging > 0
            ? await topWeakThemes(db, userId)
            : [];
      }
      return cachedThemes;
    };
    const existing = await getPlan(db, userId, planDate);
    if (!existing) {
      const due = await db.execute({
        sql: `SELECT c.puzzle_id
              FROM review_cards c JOIN puzzles p ON p.id = c.puzzle_id
              WHERE c.user_id = ? AND c.due_at <= ?
              ORDER BY c.due_at, c.puzzle_id LIMIT ?`,
        args: [userId, now, settings.review],
      });
      const inserted = await db.execute({
        sql: `INSERT INTO daily_plans (user_id, plan_date, created_at, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT (user_id, plan_date) DO NOTHING`,
        args: [userId, planDate, now, now],
      });
      if (inserted.rowsAffected > 0) {
        const dueIds = due.rows.map(row => String(row.puzzle_id));
        if (dueIds.length)
          await db.batch(
            dueIds.map((puzzleId, position) => ({
              sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
                    VALUES (?, ?, ?, 'review', ?)
                    ON CONFLICT DO NOTHING`,
              args: [userId, planDate, position, puzzleId],
            })),
            'write',
          );
      }
    }

    const plan = await getPlan(db, userId, planDate);
    if (!plan) return { needsReconnect: false, randomError: 'Failed to create the daily plan' };
    const endgame = await ensureDailyPlanEndgame(db, userId, planDate, settings, querySyzygy);
    changed = endgame.changed || changed;
    endgameError = endgame.error;
    if (plan.puzzle_rating != null) {
      const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
      changed = hanging.changed || changed;
      const blind = await ensureBlindPuzzles(db, userId, planDate, themes);
      changed = blind.changed || changed;
      const errors = [hanging.error, blind.error].filter(Boolean);
      return { needsReconnect: false, ...(errors.length ? { randomError: errors.join(' ') } : {}) };
    }

    const randomTotal = settings.rating + settings.calculation + settings.blind;
    if (!randomTotal) {
      const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
      changed = hanging.changed || changed;
      return { needsReconnect: false, ...(hanging.error ? { randomError: hanging.error } : {}) };
    }

    if (!(await themes()).length) {
      const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
      changed = hanging.changed || changed;
      return {
        needsReconnect: false,
        randomError: [
          'No weakness themes are available yet. Complete at least three puzzles in a theme to build the daily plan.',
          hanging.error,
        ]
          .filter(Boolean)
          .join(' '),
      };
    }

    let rating: number | undefined;
    try {
      rating = await fetchPuzzleRating(db, config, userId, fetchImpl);
    } catch (err) {
      console.error('Failed to fetch the Lichess rating for the daily plan', err);
      const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
      changed = hanging.changed || changed;
      return {
        needsReconnect: true,
        randomError: hanging.error
          ? `Failed to load your Lichess puzzle rating. ${hanging.error}`
          : 'Failed to load your Lichess puzzle rating',
      };
    }
    if (rating === undefined) {
      const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
      changed = hanging.changed || changed;
      return {
        needsReconnect: true,
        randomError: hanging.error
          ? `Your Lichess account has no puzzle rating yet. ${hanging.error}`
          : 'Your Lichess account has no puzzle rating yet. Solve a rated puzzle to unlock the random sections.',
      };
    }

    const regularTotal = settings.rating + settings.calculation;
    let picked: PickedBand = {
      ids: [],
      ratingMin: Math.max(0, rating - DAILY_PLAN_BAND),
      ratingMax: Math.min(MAX_RATING, rating + DAILY_PLAN_BAND),
    };
    if (regularTotal) {
      picked = await pickBand(db, userId, rating, regularTotal, await themes());
      if (picked.ids.length < regularTotal) {
        const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
        changed = hanging.changed || changed;
        return {
          needsReconnect: false,
          randomError: [
            `Not enough puzzles in your weakness themes to build the daily plan (found ${picked.ids.length}, need ${regularTotal}).`,
            hanging.error,
          ]
            .filter(Boolean)
            .join(' '),
        };
      }
    }

    const countRes = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM daily_plan_items WHERE user_id = ? AND plan_date = ?',
      args: [userId, planDate],
    });
    const startPosition = Number(countRes.rows[0]?.n ?? 0);
    const statements: SqlStatement[] = picked.ids.map((puzzleId, i) => ({
      sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT DO NOTHING`,
      args: [userId, planDate, startPosition + i, i < settings.rating ? 'rating' : 'calculation', puzzleId],
    }));
    statements.push({
      sql: `UPDATE daily_plans
            SET puzzle_rating = ?, rating_min = ?, rating_max = ?, updated_at = ?
            WHERE user_id = ? AND plan_date = ? AND puzzle_rating IS NULL`,
      args: [rating, picked.ratingMin, picked.ratingMax, Date.now(), userId, planDate],
    });
    await db.batch(statements, 'write');
    if (picked.ids.length) changed = true;
    const hanging = await ensureHangingExercises(db, userId, planDate, settings.hanging, themes);
    changed = hanging.changed || changed;
    const blind = await ensureBlindPuzzles(db, userId, planDate, themes);
    changed = blind.changed || changed;
    const errors = [hanging.error, blind.error].filter(Boolean);
    return { needsReconnect: false, ...(errors.length ? { randomError: errors.join(' ') } : {}) };
  })();
  if (endgameError) {
    result.randomError = [result.randomError, endgameError].filter(Boolean).join(' ');
  }
  // Reordering only matters when item rows changed; otherwise the persisted
  // order is already final, so repeated loads stay stable.
  if (changed) await randomizeHangingPositions(db, userId, planDate);
  return result;
};
