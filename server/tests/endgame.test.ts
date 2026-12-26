// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import { createApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createTestDb } from './helpers/testDb.ts';
import { createSession } from '../sessions.ts';
import { createSyzygyClient, mapSyzygyResponse } from '../syzygy.ts';
import { validateEndgameChallenge, type EndgameChallenge } from '../../shared/endgame.ts';
import { getEndgameChallenge, saveEndgameChallenge } from '../endgameRepository.ts';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const DAILY_DATE = '2026-12-19';
const FEN = '7k/8/5KQ1/8/8/8/8/8 w - - 0 1';
const UPSTREAM = {
  category: 'win',
  dtz: 3,
  moves: [
    { uci: 'g6g7', san: 'Qg7+', category: 'win', dtz: 3 },
    { uci: 'g6g8', san: 'Qg8', category: 'win', dtz: 5 },
  ],
};

const setup = async (fetchMock: typeof fetch = vi.fn(async () => Response.json(UPSTREAM))) => {
  const db = await createTestDb();
  await db.execute({
    sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
    args: ['alice', 'Alice', Date.now(), Date.now()],
  });
  const cookie = `liu_session=${await createSession(db, 'alice', 60_000)}`;
  const config = loadConfig({
    APP_URL: 'http://localhost:8080',
    TOKEN_ENCRYPTION_KEY: KEY,
    COOKIE_SECURE: 'false',
  });
  const app = createApp({ db, config, fetch: fetchMock });
  return { app, cookie, db };
};

const requestEvaluation = (
  app: ReturnType<typeof createApp>,
  cookie: string,
  body: unknown,
  forwardedIp?: string,
) =>
  app.request('http://localhost/api/endgame/evaluate', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'X-Requested-With': 'fetch',
      'Content-Type': 'application/json',
      ...(forwardedIp ? { 'X-Forwarded-For': forwardedIp } : {}),
    },
    body: JSON.stringify(body),
  });

const requestGeneration = (app: ReturnType<typeof createApp>, cookie: string, body: unknown) =>
  app.request('http://localhost/api/endgame/generate', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'X-Requested-With': 'fetch',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

const requestAttempt = (
  app: ReturnType<typeof createApp>,
  cookie: string,
  body: unknown,
  dailyPlanDate?: string,
) =>
  app.request(
    `http://localhost/api/endgame/attempts${dailyPlanDate ? `?dailyPlanDate=${dailyPlanDate}` : ''}`,
    {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );

const makeChallenge = (
  fen: string,
  dtz = 1,
  objective: 'win' | 'draw' = 'win',
  wdl: -2 | -1 | 0 | 1 | 2 = 2,
): EndgameChallenge => {
  const game = new Chess(fen);
  const result = validateEndgameChallenge({
    materialFamily: 'KPvK',
    fen,
    objective,
    sideToTrain: game.turn() === 'w' ? 'white' : 'black',
    tablebase: { source: 'syzygy', wdl, dtz },
  });
  if (!result.ok) throw new Error('Invalid endgame challenge fixture.');
  return result.value;
};

const evaluationResponse = (fen: string, category: string, dtz = 1): Response => {
  const game = new Chess(fen);
  const moves = game
    .moves({ verbose: true })
    .slice(0, 4)
    .map(move => ({
      uci: `${move.from}${move.to}${move.promotion ?? ''}`,
      san: move.san,
      category,
      dtz,
    }));
  return Response.json({ category, dtz, moves });
};

describe('Syzygy response mapping', () => {
  it('normalizes root and candidate WDL/DTZ values and selects the first move', () => {
    expect(mapSyzygyResponse(UPSTREAM, FEN)).toEqual({
      source: 'syzygy',
      wdl: 2,
      dtz: 3,
      bestMove: { uci: 'g6g7', san: 'Qg7#', wdl: 2, dtz: 3 },
      moves: [
        { uci: 'g6g7', san: 'Qg7#', wdl: 2, dtz: 3 },
        { uci: 'g6g8', san: 'Qg8+', wdl: 2, dtz: 5 },
      ],
    });
  });

  it('maps all five Syzygy WDL categories and rejects malformed candidate data', () => {
    const categories = [
      ['win', 2],
      ['cursed-win', 1],
      ['draw', 0],
      ['blessed-loss', -1],
      ['loss', -2],
    ] as const;
    for (const [category, wdl] of categories) {
      expect(mapSyzygyResponse({ category, dtz: -2, moves: [] }, FEN)?.wdl).toBe(wdl);
    }
    expect(
      mapSyzygyResponse({ ...UPSTREAM, moves: [{ ...UPSTREAM.moves[0], uci: 'https://evil.test' }] }, FEN),
    ).toBe(undefined);
    expect(mapSyzygyResponse({ ...UPSTREAM, dtz: 1.5 }, FEN)).toBeUndefined();
    expect(
      mapSyzygyResponse({ ...UPSTREAM, moves: [{ ...UPSTREAM.moves[0], uci: 'a1a2' }] }, FEN),
    ).toBeUndefined();
  });

  it.each(['constructor', 'toString', '__proto__'])('rejects inherited category key %s', category => {
    expect(mapSyzygyResponse({ category, dtz: 0, moves: [] }, FEN)).toBeUndefined();
  });
});

describe('bounded Syzygy client', () => {
  it('uses only the fixed tablebase endpoint and caches successful positions', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json(UPSTREAM),
    );
    const query = createSyzygyClient(fetchMock as unknown as typeof fetch);
    const first = await query(FEN);
    const second = await query(FEN);
    expect(first.kind).toBe('supported');
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    const url = new URL(String(calledUrl));
    expect(url.origin).toBe('https://tablebase.lichess.ovh');
    expect(url.pathname).toBe('/standard');
    expect(url.searchParams.get('fen')).toBe(FEN);
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps unsupported responses, network failures, invalid payloads, and timeouts safely', async () => {
    const unsupported = createSyzygyClient(async () => new Response(null, { status: 404 }));
    expect(await unsupported(FEN)).toEqual({ kind: 'unsupported' });

    const failed = createSyzygyClient(async () => new Response('unavailable', { status: 503 }));
    expect(await failed(FEN)).toEqual({ kind: 'failure' });

    const invalid = createSyzygyClient(async () => Response.json({ category: 'win', dtz: 'bad', moves: [] }));
    expect(await invalid(FEN)).toEqual({ kind: 'failure' });

    const timeout = createSyzygyClient(async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    });
    expect(await timeout(FEN)).toEqual({ kind: 'timeout' });
  });

  it('rejects oversized upstream JSON before parsing it', async () => {
    const oversized = createSyzygyClient(
      async () => new Response('{}', { headers: { 'Content-Length': '65537' } }),
    );
    expect(await oversized(FEN)).toEqual({ kind: 'failure' });
  });
});

describe('authenticated endgame API', () => {
  it('requires a session and returns normalized tablebase data to an authenticated caller', async () => {
    const fetchMock = vi.fn(async () => Response.json(UPSTREAM));
    const { app, cookie } = await setup(fetchMock as unknown as typeof fetch);

    const unauthenticated = await app.request('http://localhost/api/endgame/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ fen: FEN }),
    });
    expect(unauthenticated.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await requestEvaluation(app, cookie, { fen: FEN });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      source: 'syzygy',
      wdl: 2,
      dtz: 3,
      bestMove: { uci: 'g6g7' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed, oversized, and extra URL-like input without upstream calls', async () => {
    const fetchMock = vi.fn(async () => Response.json(UPSTREAM));
    const { app, cookie } = await setup(fetchMock as unknown as typeof fetch);

    const malformed = await requestEvaluation(app, cookie, { fen: 'not a FEN' });
    expect(malformed.status).toBe(422);
    const extraField = await requestEvaluation(app, cookie, { fen: FEN, url: 'https://evil.test' });
    expect(extraField.status).toBe(422);
    const oversizedFen = await requestEvaluation(app, cookie, { fen: 'x'.repeat(129) });
    expect(oversizedFen.status).toBe(422);
    const oversizedBody = await app.request('http://localhost/api/endgame/evaluate', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fen: FEN, padding: 'x'.repeat(3000) }),
    });
    expect(oversizedBody.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns clear unsupported and upstream-timeout responses', async () => {
    const unsupportedFetch = vi.fn(async () => new Response(null, { status: 404 }));
    const unsupported = await setup(unsupportedFetch as unknown as typeof fetch);
    const notFound = await requestEvaluation(unsupported.app, unsupported.cookie, { fen: FEN });
    expect(notFound.status).toBe(422);
    expect(await notFound.json()).toMatchObject({ error: 'unsupported-position' });

    const timeoutFetch = vi.fn(async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    });
    const timeout = await setup(timeoutFetch as unknown as typeof fetch);
    const response = await requestEvaluation(timeout.app, timeout.cookie, { fen: FEN });
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: 'tablebase-timeout' });
  });

  it('rate limits repeated evaluation requests', async () => {
    const fetchMock = vi.fn(async () => Response.json(UPSTREAM));
    const { app, cookie } = await setup(fetchMock as unknown as typeof fetch);
    let response: Response | undefined;
    for (let i = 0; i < 61; i++) {
      response = await requestEvaluation(app, cookie, { fen: FEN });
    }
    expect(response?.status).toBe(429);
  });

  it('rate limits a user even when the forwarded IP changes', async () => {
    const fetchMock = vi.fn(async () => Response.json(UPSTREAM));
    const { app, cookie } = await setup(fetchMock as unknown as typeof fetch);
    let response: Response | undefined;
    for (let i = 0; i < 61; i++) {
      response = await requestEvaluation(app, cookie, { fen: FEN }, `198.51.100.${i + 1}`);
    }
    expect(response?.status).toBe(429);
  });

  it('requires authentication, validates generation choices, and persists the server-seeded challenge', async () => {
    const fetchMock = vi.fn(async () => Response.json({ category: 'draw', dtz: 0, moves: [] }));
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    const request = { materialFamily: 'KPvK', sideToTrain: 'white', objective: 'draw' };

    const unauthorized = await app.request('http://localhost/api/endgame/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify(request),
    });
    expect(unauthorized.status).toBe(401);

    for (const invalid of [
      { ...request, seed: 'client-controlled' },
      { ...request, materialFamily: 'KXvK' },
      { ...request, sideToTrain: 'both' },
      { ...request, objective: 'mate' },
    ]) {
      const response = await requestGeneration(app, cookie, invalid);
      expect(response.status).toBe(422);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await requestGeneration(app, cookie, request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { challenge: EndgameChallenge };
    expect(body).toHaveProperty('challenge');
    expect(body).not.toHaveProperty('seed');
    expect(body.challenge).toMatchObject({
      materialFamily: 'KPvK',
      objective: 'draw',
      sideToTrain: 'white',
      tablebase: { source: 'syzygy', wdl: 0 },
    });
    expect(Object.keys(body.challenge).sort()).toEqual(
      ['challengeId', 'materialFamily', 'normalizedFen', 'objective', 'sideToTrain', 'tablebase'].sort(),
    );
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(8);

    const saved = await db.execute({
      sql: 'SELECT challenge_id FROM endgame_challenges WHERE challenge_id = ?',
      args: [body.challenge.challengeId],
    });
    expect(saved.rows).toHaveLength(1);

    const challengeUrl = `http://localhost/api/endgame/challenges/${encodeURIComponent(body.challenge.challengeId)}`;
    const loaded = await app.request(challengeUrl, { headers: { Cookie: cookie } });
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual({ challenge: body.challenge });

    const anonymous = await app.request(challengeUrl);
    expect(anonymous.status).toBe(401);

    const missing = await app.request('http://localhost/api/endgame/challenges/not-a-challenge', {
      headers: { Cookie: cookie },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: 'challenge-not-found' });
  });

  it('derives the optimal reference from the Syzygy line when a saved challenge is opened', async () => {
    const challenge = makeChallenge('k7/2P5/1K6/8/8/8/8/8 w - - 0 1');
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const fen = new URL(String(input)).searchParams.get('fen')!;
      const legalMoves = new Chess(fen).moves({ verbose: true }).map(move => ({
        uci: `${move.from}${move.to}${move.promotion ?? ''}`,
        san: move.san,
        category: 'win',
        dtz: 1,
      }));
      legalMoves.sort((left, right) => Number(right.uci === 'c7c8q') - Number(left.uci === 'c7c8q'));
      return Response.json({ category: 'win', dtz: 1, moves: legalMoves });
    });
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    await saveEndgameChallenge(db, challenge);

    const loaded = await app.request(
      `http://localhost/api/endgame/challenges/${encodeURIComponent(challenge.challengeId)}`,
      { headers: { Cookie: cookie } },
    );

    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual({ challenge });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = await db.execute({
      sql: 'SELECT optimal_move_count FROM endgame_challenges WHERE challenge_id = ?',
      args: [challenge.challengeId],
    });
    expect(Number(stored.rows[0]?.optimal_move_count)).toBe(1);
  });

  it('generates and persists a non-pawn material family', async () => {
    const fetchMock = vi.fn(async () => Response.json({ category: 'draw', dtz: 0, moves: [] }));
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    const response = await requestGeneration(app, cookie, {
      materialFamily: 'KQvK',
      sideToTrain: 'white',
      objective: 'draw',
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { challenge: EndgameChallenge };
    expect(body.challenge.materialFamily).toBe('KQvK');
    expect(await getEndgameChallenge(db, body.challenge.challengeId)).toEqual(body.challenge);
  });

  it('returns a retryable no-candidate response when no sampled position is supported', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    const { app, cookie } = await setup(fetchMock as unknown as typeof fetch);
    const response = await requestGeneration(app, cookie, {
      materialFamily: 'KvKP',
      sideToTrain: 'black',
      objective: 'win',
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: 'no-candidate',
      message: expect.stringContaining('Try again'),
    });
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it('reports Syzygy timeouts and upstream failures separately from no-candidate', async () => {
    const timeoutFetch = vi.fn(async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    });
    const timeout = await setup(timeoutFetch as unknown as typeof fetch);
    const timeoutResponse = await requestGeneration(timeout.app, timeout.cookie, {
      materialFamily: 'KPvK',
      sideToTrain: 'white',
      objective: 'win',
    });
    expect(timeoutResponse.status).toBe(504);
    expect(await timeoutResponse.json()).toMatchObject({ error: 'tablebase-timeout' });
    expect(timeoutFetch.mock.calls.length).toBeLessThanOrEqual(8);

    const failedFetch = vi.fn(async () => new Response('unavailable', { status: 503 }));
    const failure = await setup(failedFetch as unknown as typeof fetch);
    const failureResponse = await requestGeneration(failure.app, failure.cookie, {
      materialFamily: 'KPvK',
      sideToTrain: 'white',
      objective: 'win',
    });
    expect(failureResponse.status).toBe(502);
    expect(await failureResponse.json()).toMatchObject({ error: 'tablebase-unavailable' });
    expect(failedFetch.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it('replays a legal terminal win, persists it once, and survives attempt-history pruning', async () => {
    const challenge = makeChallenge('k7/2P5/1K6/8/8/8/8/8 w - - 0 1');
    const fetchMock = vi.fn(async () => evaluationResponse(challenge.normalizedFen, 'win', 1));
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    await saveEndgameChallenge(db, challenge);
    const submission = {
      id: 'terminal-win-1',
      challengeId: challenge.challengeId,
      moves: ['c7c8q'],
      durationMs: 1_500,
      abandoned: false,
    };

    const anonymous = await requestAttempt(app, '', submission);
    expect(anonymous.status).toBe(401);
    const claimed = await requestAttempt(app, cookie, { ...submission, result: 'solved' });
    expect(claimed.status).toBe(422);

    const response = await requestAttempt(app, cookie, submission);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      attemptId: submission.id,
      result: 'solved',
      optimal: false,
      duplicate: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = await db.execute({
      sql: 'SELECT result, moves_json FROM endgame_attempts WHERE user_id = ? AND id = ?',
      args: ['alice', submission.id],
    });
    expect(stored.rows[0]).toMatchObject({ result: 'solved', moves_json: '["c7c8q"]' });

    await db.execute({
      sql: 'DELETE FROM endgame_attempts WHERE user_id = ? AND id = ?',
      args: ['alice', submission.id],
    });
    const retry = await requestAttempt(app, cookie, submission);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({
      attemptId: submission.id,
      result: 'solved',
      optimal: false,
      duplicate: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const conflict = await requestAttempt(app, cookie, { ...submission, durationMs: 1_501 });
    expect(conflict.status).toBe(409);
    const progress = await app.request('http://localhost/api/endgame/progress', {
      headers: { Cookie: cookie },
    });
    expect(await progress.json()).toMatchObject({
      families: [{ materialFamily: 'KPvK', attempts: 1, solved: 1 }],
      positions: [{ challenge: { challengeId: challenge.challengeId }, attempts: 1, solved: 1 }],
    });
  });

  it('credits a daily weekly endgame after any solved line and records optimal quality separately', async () => {
    const challenge = makeChallenge('k7/2P5/1K6/8/8/8/8/8 w - - 0 1');
    const mateMove = 'c7c8q';
    const game = new Chess(challenge.normalizedFen);
    const alternateMove = game
      .moves({ verbose: true })
      .map(move => `${move.from}${move.to}${move.promotion ?? ''}`)
      .find(move => move !== mateMove)!;

    for (const [index, isOptimal] of [false, true].entries()) {
      let bestMove = isOptimal ? mateMove : alternateMove;
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const fen = new URL(String(input)).searchParams.get('fen')!;
        const legalMoves = new Chess(fen).moves({ verbose: true }).map(move => ({
          uci: `${move.from}${move.to}${move.promotion ?? ''}`,
          san: move.san,
          category: 'win',
          dtz: 1,
        }));
        legalMoves.sort((left, right) => Number(right.uci === bestMove) - Number(left.uci === bestMove));
        return Response.json({ category: 'win', dtz: 1, moves: legalMoves });
      });
      const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
      await saveEndgameChallenge(db, challenge);
      await db.execute({
        sql: `INSERT INTO daily_plans (user_id, plan_date, created_at, updated_at) VALUES ('alice', ?, 1, 1)`,
        args: [DAILY_DATE],
      });
      await db.execute({
        sql: `INSERT INTO daily_plan_weekly_endgame (user_id, challenge_id, week_key)
              VALUES ('alice', ?, '2026-12-14')`,
        args: [challenge.challengeId],
      });
      await db.execute({
        sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
              VALUES ('alice', ?, 0, 'endgame', ?)`,
        args: [DAILY_DATE, challenge.challengeId],
      });

      const submission = {
        id: `daily-terminal-${index}`,
        challengeId: challenge.challengeId,
        moves: [mateMove],
        durationMs: 1_000,
        abandoned: false,
      };
      const response = await requestAttempt(app, cookie, submission, DAILY_DATE);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        result: 'solved',
        optimal: isOptimal,
      });
      const weeklyState = await db.execute({
        sql: 'SELECT completed_at FROM daily_plan_weekly_endgame WHERE user_id = ?',
        args: ['alice'],
      });
      const item = await db.execute({
        sql: `SELECT completed_at FROM daily_plan_items
              WHERE user_id = ? AND plan_date = ? AND kind = 'endgame'`,
        args: ['alice', DAILY_DATE],
      });
      const challengeReference = await db.execute({
        sql: 'SELECT optimal_move_count FROM endgame_challenges WHERE challenge_id = ?',
        args: [challenge.challengeId],
      });
      expect(weeklyState.rows[0]?.completed_at != null).toBe(true);
      expect(item.rows[0]?.completed_at != null).toBe(true);
      expect(challengeReference.rows[0]?.optimal_move_count != null).toBe(isOptimal);
      if (isOptimal) expect(Number(challengeReference.rows[0]?.optimal_move_count)).toBe(1);
    }
  });

  it('credits the daily plan from a duplicate solved receipt even when the line was not optimal', async () => {
    const challenge = makeChallenge('k7/2P5/1K6/8/8/8/8/8 w - - 0 1');
    const mateMove = 'c7c8q';
    const game = new Chess(challenge.normalizedFen);
    const alternateMove = game
      .moves({ verbose: true })
      .map(move => `${move.from}${move.to}${move.promotion ?? ''}`)
      .find(move => move !== mateMove)!;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const fen = new URL(String(input)).searchParams.get('fen')!;
      const legalMoves = new Chess(fen).moves({ verbose: true }).map(move => ({
        uci: `${move.from}${move.to}${move.promotion ?? ''}`,
        san: move.san,
        category: 'win',
        dtz: 1,
      }));
      legalMoves.sort(
        (left, right) => Number(right.uci === alternateMove) - Number(left.uci === alternateMove),
      );
      return Response.json({ category: 'win', dtz: 1, moves: legalMoves });
    });
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    await saveEndgameChallenge(db, challenge);
    await db.execute({
      sql: `INSERT INTO daily_plans (user_id, plan_date, created_at, updated_at) VALUES ('alice', ?, 1, 1)`,
      args: [DAILY_DATE],
    });
    await db.execute({
      sql: `INSERT INTO daily_plan_weekly_endgame (user_id, challenge_id, week_key)
            VALUES ('alice', ?, '2026-12-14')`,
      args: [challenge.challengeId],
    });
    await db.execute({
      sql: `INSERT INTO daily_plan_items (user_id, plan_date, position, kind, puzzle_id)
            VALUES ('alice', ?, 0, 'endgame', ?)`,
      args: [DAILY_DATE, challenge.challengeId],
    });
    const submission = {
      id: 'daily-duplicate-1',
      challengeId: challenge.challengeId,
      moves: [mateMove],
      durationMs: 1_000,
      abandoned: false,
    };

    // Save the receipt without a plan date, so nothing is completed yet.
    const first = await requestAttempt(app, cookie, submission);
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ result: 'solved', optimal: false });

    // Retrying the same attempt with the plan date must complete it through the duplicate branch.
    const retry = await requestAttempt(app, cookie, submission, DAILY_DATE);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ result: 'solved', optimal: false, duplicate: true });

    const weeklyState = await db.execute({
      sql: 'SELECT completed_at FROM daily_plan_weekly_endgame WHERE user_id = ?',
      args: ['alice'],
    });
    const item = await db.execute({
      sql: `SELECT completed_at FROM daily_plan_items
            WHERE user_id = ? AND plan_date = ? AND kind = 'endgame'`,
      args: ['alice', DAILY_DATE],
    });
    expect(weeklyState.rows[0]?.completed_at != null).toBe(true);
    expect(item.rows[0]?.completed_at != null).toBe(true);
  });

  it('counts a checkmate win as solved for a draw-or-better objective', async () => {
    const challenge = makeChallenge('k7/2P5/1K6/8/8/8/8/8 w - - 0 1', 1, 'draw', 1);
    const fetchMock = vi.fn(async () => evaluationResponse(challenge.normalizedFen, 'cursed-win', 1));
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    await saveEndgameChallenge(db, challenge);

    const response = await requestAttempt(app, cookie, {
      id: 'draw-or-better-mate-1',
      challengeId: challenge.challengeId,
      moves: ['c7c8q'],
      durationMs: 1_000,
      abandoned: false,
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ result: 'solved', duplicate: false });
  });

  it('rejects a submitted opponent move that differs from Syzygy best play', async () => {
    const challenge = makeChallenge('7k/8/5K2/8/4P3/8/8/8 w - - 0 1');
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const fen = new URL(String(input)).searchParams.get('fen')!;
      return evaluationResponse(fen, fen === challenge.normalizedFen ? 'win' : 'loss', 1);
    });
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    await saveEndgameChallenge(db, challenge);
    const afterUserMove = new Chess(challenge.normalizedFen);
    afterUserMove.move('e5');
    const legalOpponentMoves = afterUserMove.moves({ verbose: true });
    const wrongReply = legalOpponentMoves[1]!;

    const response = await requestAttempt(app, cookie, {
      id: 'wrong-reply-1',
      challengeId: challenge.challengeId,
      moves: ['e4e5', `${wrongReply.from}${wrongReply.to}${wrongReply.promotion ?? ''}`],
      durationMs: 2_000,
      abandoned: true,
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: 'invalid-attempt' });
    const attempts = await db.execute('SELECT COUNT(*) AS count FROM endgame_attempts WHERE user_id = ?', [
      'alice',
    ]);
    expect(Number(attempts.rows[0].count)).toBe(0);
  });

  it('derives failure from Syzygy, records abandonment, and scopes progress by user', async () => {
    const challenge = makeChallenge('7k/8/5K2/8/4P3/8/8/8 w - - 0 1');
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const fen = new URL(String(input)).searchParams.get('fen')!;
      return evaluationResponse(fen, fen === challenge.normalizedFen ? 'win' : 'win', 1);
    });
    const { app, cookie, db } = await setup(fetchMock as unknown as typeof fetch);
    await saveEndgameChallenge(db, challenge);
    const submission = {
      id: 'failed-line-1',
      challengeId: challenge.challengeId,
      moves: ['e4e5'],
      durationMs: 3_000,
      abandoned: false,
    };
    const response = await requestAttempt(app, cookie, submission);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ result: 'failed', duplicate: false });

    const abandoned = await requestAttempt(app, cookie, {
      id: 'abandoned-line-1',
      challengeId: challenge.challengeId,
      moves: [],
      durationMs: 1_000,
      abandoned: true,
    });
    expect(abandoned.status).toBe(201);
    expect(await abandoned.json()).toMatchObject({ result: 'abandoned', duplicate: false });

    await db.execute({
      sql: 'INSERT INTO users (id, username, created_at, updated_at) VALUES (?, ?, ?, ?)',
      args: ['bob', 'Bob', Date.now(), Date.now()],
    });
    const bobCookie = `liu_session=${await createSession(db, 'bob', 60_000)}`;
    const bobProgress = await app.request('http://localhost/api/endgame/progress', {
      headers: { Cookie: bobCookie },
    });
    expect(await bobProgress.json()).toEqual({
      families: [],
      breakdowns: [],
      positions: [],
      recentAttempts: [],
    });
  });
});
