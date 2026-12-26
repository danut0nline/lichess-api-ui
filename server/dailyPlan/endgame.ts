// Weekly endgame lifecycle and the daily-plan item that points to it.

import { randomUUID } from 'node:crypto';
import type { DailyPlanSettings } from '../../shared/dailyPlan.ts';
import type { EndgameChallenge } from '../../shared/endgame.ts';
import type { Db } from '../db.ts';
import { generateEndgameChallenge, type EndgameProbe } from '../endgameGenerator.ts';
import { optimalTraineeMoveCount } from '../endgameLine.ts';
import { getEndgameChallenge, saveEndgameChallenge } from '../endgameRepository.ts';

function weekKey(planDate: string): string {
  const date = new Date(`${planDate}T00:00:00.000Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - mondayOffset);
  return date.toISOString().slice(0, 10);
}

async function activeWeeklyChallenge(
  db: Db,
  userId: string,
  planDate: string,
  settings: DailyPlanSettings,
  probe: EndgameProbe,
): Promise<{ challenge?: EndgameChallenge; error?: string }> {
  if (!settings.endgameEnabled) return {};
  const currentWeek = weekKey(planDate);
  const stateResult = await db.execute({
    sql: 'SELECT challenge_id, week_key, completed_at FROM daily_plan_weekly_endgame WHERE user_id = ?',
    args: [userId],
  });
  const state = stateResult.rows[0];
  if (state && state.completed_at == null) {
    const challenge = await getEndgameChallenge(db, String(state.challenge_id));
    return challenge
      ? { challenge }
      : { error: 'The current weekly endgame challenge is missing. Please contact support.' };
  }
  if (state && String(state.week_key) === currentWeek) return {};

  const generation = await generateEndgameChallenge(
    {
      materialFamily: settings.endgameMaterialFamily,
      objective: settings.endgameObjective,
      sideToTrain: settings.endgameSide,
      seed: randomUUID(),
    },
    probe,
  );
  if (generation.kind !== 'found') {
    return {
      error:
        generation.kind === 'upstream-error'
          ? 'The weekly endgame could not reach the Syzygy tablebases. Try refreshing shortly.'
          : 'No suitable Syzygy endgame was found in the bounded search. Try refreshing.',
    };
  }
  const optimalMoveCount = await optimalTraineeMoveCount(generation.challenge, probe);
  await saveEndgameChallenge(db, generation.challenge, Date.now(), optimalMoveCount);

  if (!state) {
    await db.execute({
      sql: `INSERT INTO daily_plan_weekly_endgame (user_id, challenge_id, week_key, completed_at)
            VALUES (?, ?, ?, NULL)
            ON CONFLICT (user_id) DO NOTHING`,
      args: [userId, generation.challenge.challengeId, currentWeek],
    });
  } else {
    await db.execute({
      sql: `UPDATE daily_plan_weekly_endgame
            SET challenge_id = ?, week_key = ?, completed_at = NULL
            WHERE user_id = ? AND completed_at IS NOT NULL AND week_key <> ?`,
      args: [generation.challenge.challengeId, currentWeek, userId, currentWeek],
    });
  }

  // Another request may have won the race to create the weekly challenge.
  const winner = await db.execute({
    sql: 'SELECT challenge_id FROM daily_plan_weekly_endgame WHERE user_id = ?',
    args: [userId],
  });
  const challengeId = String(winner.rows[0]?.challenge_id ?? generation.challenge.challengeId);
  const challenge = await getEndgameChallenge(db, challengeId);
  return challenge
    ? { challenge }
    : { error: 'The weekly endgame challenge could not be loaded. Please try again.' };
}

export async function ensureDailyPlanEndgame(
  db: Db,
  userId: string,
  planDate: string,
  settings: DailyPlanSettings,
  probe: EndgameProbe,
): Promise<{ changed: boolean; error?: string }> {
  const plan = await db.execute({
    sql: 'SELECT settings_applied FROM daily_plans WHERE user_id = ? AND plan_date = ?',
    args: [userId, planDate],
  });
  if (Number(plan.rows[0]?.settings_applied ?? 1) === 0) {
    const existing = await db.execute({
      sql: `SELECT 1 FROM daily_plan_items
            WHERE user_id = ? AND plan_date = ? AND kind = 'endgame' LIMIT 1`,
      args: [userId, planDate],
    });
    if (!existing.rows.length) return { changed: false };
  }
  const active = await activeWeeklyChallenge(db, userId, planDate, settings, probe);
  if (active.error) return { changed: false, error: active.error };
  if (!active.challenge) return { changed: false };

  const tx = await db.transaction('write');
  try {
    const existing = await tx.execute({
      sql: `SELECT 1 FROM daily_plan_items
            WHERE user_id = ? AND plan_date = ? AND kind = 'endgame' AND puzzle_id = ?`,
      args: [userId, planDate, active.challenge.challengeId],
    });
    if (existing.rows.length) {
      await tx.commit();
      return { changed: false };
    }
    const position = await tx.execute({
      sql: `SELECT COALESCE(MAX(position), -1) + 1 AS next_position
            FROM daily_plan_items WHERE user_id = ? AND plan_date = ?`,
      args: [userId, planDate],
    });
    await tx.execute({
      sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
            VALUES (?, ?, ?, 'endgame', ?)
            ON CONFLICT DO NOTHING`,
      args: [userId, planDate, Number(position.rows[0]?.next_position ?? 0), active.challenge.challengeId],
    });
    await tx.commit();
    return { changed: true };
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}

/** Complete only the active challenge, and only if it was in this user's plan for the supplied date. */
export async function completeWeeklyEndgame(
  db: Db,
  userId: string,
  planDate: string,
  challengeId: string,
  completedAt: number,
): Promise<boolean> {
  const tx = await db.transaction('write');
  try {
    const item = await tx.execute({
      sql: `SELECT 1 FROM daily_plan_items
            WHERE user_id = ? AND plan_date = ? AND kind = 'endgame' AND puzzle_id = ?`,
      args: [userId, planDate, challengeId],
    });
    if (!item.rows.length) {
      await tx.rollback();
      return false;
    }
    const state = await tx.execute({
      sql: `UPDATE daily_plan_weekly_endgame
            SET completed_at = COALESCE(completed_at, ?),
                week_key = CASE WHEN completed_at IS NULL THEN ? ELSE week_key END
            WHERE user_id = ? AND challenge_id = ?`,
      args: [completedAt, weekKey(new Date(completedAt).toISOString().slice(0, 10)), userId, challengeId],
    });
    if (!state.rowsAffected) {
      await tx.rollback();
      return false;
    }
    await tx.execute({
      sql: `UPDATE daily_plan_items SET completed_at = COALESCE(completed_at, ?), result = 'solved'
            WHERE user_id = ? AND kind = 'endgame' AND puzzle_id = ?`,
      args: [completedAt, userId, challengeId],
    });
    await tx.commit();
    return true;
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}

/** Rebuild a not-yet-attempted challenge when setup changes before today's plan starts. */
export async function resetUnattemptedWeeklyEndgame(
  db: Db,
  userId: string,
  settings: DailyPlanSettings,
): Promise<void> {
  const tx = await db.transaction('write');
  try {
    const active = await tx.execute({
      sql: `SELECT s.challenge_id, c.material_family, c.side_to_train, c.objective
            FROM daily_plan_weekly_endgame s
            JOIN endgame_challenges c ON c.challenge_id = s.challenge_id
            WHERE s.user_id = ? AND s.completed_at IS NULL`,
      args: [userId],
    });
    const row = active.rows[0];
    if (!row) {
      await tx.commit();
      return;
    }
    if (
      row.material_family === settings.endgameMaterialFamily &&
      row.side_to_train === settings.endgameSide &&
      row.objective === settings.endgameObjective
    ) {
      await tx.commit();
      return;
    }
    const attempts = await tx.execute({
      sql: 'SELECT 1 FROM endgame_progress WHERE user_id = ? AND challenge_id = ? LIMIT 1',
      args: [userId, row.challenge_id],
    });
    if (attempts.rows.length) {
      await tx.commit();
      return;
    }
    await tx.execute({
      sql: `DELETE FROM daily_plan_items
            WHERE user_id = ? AND kind = 'endgame' AND puzzle_id = ? AND completed_at IS NULL`,
      args: [userId, row.challenge_id],
    });
    await tx.execute({
      sql: `DELETE FROM daily_plan_weekly_endgame
            WHERE user_id = ? AND challenge_id = ? AND completed_at IS NULL`,
      args: [userId, row.challenge_id],
    });
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}
