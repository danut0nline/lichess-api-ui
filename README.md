# Lichess API UI

A Woodpecker-style puzzle trainer built on the [Lichess puzzle database](https://database.lichess.org/#puzzles), with a Hono server and SQLite storage.

**Live:** https://woodpecker-chess-sets.vercel.app/

Create sets by theme and rating, solve them in repeated cycles, and get a per-theme evaluation of your weak areas after each run.

## Run it on your machine

Requirements: Node 24 and pnpm.

```bash
pnpm install
cp .env.example .env   # set TOKEN_ENCRYPTION_KEY and OAUTH_REDIRECT_URL
pnpm migrate          # create the SQLite schema
```

Run the frontend and API together on one server:

```bash
pnpm dev # Hono + Vite on http://localhost:8080
```

### Build and run the production server

```bash
pnpm build
pnpm start
```

## Woodpecker puzzle training

1. Import the puzzle library (one-time, see below).
2. Create a set: pick themes, a rating range, the number of puzzles, repetitions and a mode. **Normal** mode has no per-move limit; **Complete calculation** gives unlimited time before your first move, then 3 seconds per move.
3. Solve the set in rounds. Every puzzle is repeated in each round, and a wrong move fails it for that round (you can retry or view the solution; retries are not counted).
4. After the run, the evaluation report ranks your weakest themes and can create a follow-up set from them.

Import the official Lichess puzzle dump (311 MB compressed, ~5M puzzles) into the configured database:

```bash
pnpm import-puzzles

# Smaller options for development:
pnpm import-puzzles --file sample.csv --limit 1000
pnpm import-puzzles --limit 5000
```

The import is idempotent and resumable.

## Puzzle review

Failed puzzles are collected into a spaced-repetition queue with one card per puzzle. Scheduling is SM-2 style: a first success is due after 1 day, then 6 days, then interval × ease; a failure resets the card to 1 day and lowers its ease. The **Puzzle review** endpoint (`/endpoint/review`) lists the cards and launches a review session on the same board as Woodpecker runs. Retries are practice and are not counted.

The queue is seeded from existing failed attempts when the schema is applied, and every new failed Woodpecker attempt is added automatically. Review results are submitted to Lichess as rated puzzle results too.

## Daily plan

The **Daily plan** endpoint (`/endpoint/daily-plan`) builds one guided session per browser-local calendar date:

- every review card that was due when the plan was created,
- five random normal-mode puzzles in your Lichess puzzle rating range (±100, widened stepwise if the library is sparse),
- five random puzzles in Complete calculation mode from the same rating range, avoiding cards already in your review queue,
- five blind-tactics puzzles from full Lichess games, with the same configurable hidden-ply setting as standalone Blind tactics.
- one weekly Syzygy endgame, configurable by material family, side, and objective; an unsolved challenge carries across weeks, and the next one starts the week after you solve it.

The plan is stored for the day, so the puzzles and progress stay stable across reloads and resume where you left off. Each item is attempted once; a failed random or blind puzzle is queued for review, and results sync to Lichess like Woodpecker attempts. If your Lichess puzzle rating cannot be fetched, the review section still works and the random sections are filled into the same day's plan after reconnecting.

## Puzzle solving

The **Puzzle solving** endpoint (`/endpoint/solve`) builds standalone sessions from the Lichess puzzle database:

- puzzles stay within ±100 of your Lichess puzzle rating (the band widens only if the library is sparse),
- **Random** picks from the whole band, while **Weakness training** focuses on the themes you miss most across Woodpecker, daily-plan, review and previous solving attempts,
- choose **Mixed** (half normal, half complete calculation), **Normal**, or **Full calculation**.

Sessions are stored, so you can resume one after a reload. Attempts feed the weakness ranking, failed puzzles join the review queue, and results sync to Lichess like the other trainers. The setup page lists your recent sessions.

## Blind tactics

The **Blind tactics** endpoint (`/endpoint/blind`) uses the full Lichess game for each rated puzzle to train visualization. Choose how many plies to hide before the tactical position (the setting applies to the next puzzle), click a piece to see its legal destinations, then click a destination square. The hidden game moves, your moves and opponent replies appear in the move list while the board stays frozen. You can flip the board, give up, or reveal the final position after solving. Attempts count toward the same review queue, ratings, and Lichess sync as regular puzzle sessions.

## Don't hang your pieces drill

The **Don't hang your pieces** endpoint (`/endpoint/hanging`) is a fast-paced drill built from positions in the puzzle library. Exercises cycle through three types:

- **Hanging piece after your move** - play the shown move, then the opponent's best refutation.
- **Hanging piece after a variation** - visualize a SAN line, then click the start and end square of the move that wins material.
- **Undefended pieces** - mark every undefended non-pawn piece of one color.

Timed runs last five minutes and feed a personal-bests leaderboard (press `f` in a run); untimed runs are for practice only. Every answer is validated on the server, so the score reflects the exercises actually solved.

## Endgame training

The **Endgame training** endpoint (`/endpoint/endgame`) generates Syzygy-checked positions for every non-bare-kings material family from 3 to 7 total pieces, using queens, rooks, bishops, knights, and pawns. Choose a family, the side to train, and a win or draw objective. Positions are sampled for each session, not selected from a preset puzzle catalog.

Syzygy is the only position-evaluation and opponent-move source: the app checks each generated position against the Lichess tablebase, plays its best reply, and verifies submitted attempts on the server. There is no imported puzzle corpus or engine fallback. Draw objectives follow Syzygy's 50-move-rule interpretation; you can reveal the best move, restart, or give up. Each attempt is limited to 32 plies, and saved results appear in your per-account position progress and recent sessions. The canonical Syzygy line establishes a per-position move-count reference when the challenge is created or opened; later sessions show your trainee move count beside it.

## Lichess puzzle sync and stats

Woodpecker automatically submits the first attempt of each puzzle in a run (solved or failed) to your Lichess puzzle history as a rated puzzle result. Later repetitions are practice and are not re-sent. Failed submissions stay pending and are retried on the next attempt or with the **Retry pending** action on the run page.

The **Lichess stats** endpoint (`/endpoint/stats`) loads your [Lichess puzzle dashboard](https://lichess.org/training/dashboard/30/dashboard) aggregate for a selectable lookback period, cached per user and refreshed on demand. Lichess stats are kept separate from Woodpecker stats.

Both features require the `puzzle:read` and `puzzle:write` OAuth scopes (`OAUTH_SCOPES=puzzle:read puzzle:write`). Existing sessions need to log out and log back in once after enabling the scopes; the UI offers a **Reconnect Lichess** prompt if Lichess rejects the token.

## Configuration

All configuration lives in `.env` (see `.env.example`) and is read by the API server:

- `LICHESS_HOST` - Lichess instance (default `https://lichess.org`)
- `APP_URL`, `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URL` - OAuth (the redirect URL must be registered for the client)
- `OAUTH_SCOPES` - set to `puzzle:read puzzle:write` for the Lichess dashboard stats and puzzle result sync; re-login once after changing it
- `DATABASE_URL` - Postgres connection string (local Docker Compose in dev, Neon in production)
- `DATABASE_URL_UNPOOLED` - optional direct/unpooled Postgres URL for migrations (recommended for Neon)
- `TOKEN_ENCRYPTION_KEY` - 32-byte base64 key; Lichess tokens are AES-GCM encrypted at rest

Local Postgres (dev):

```bash
docker compose up -d
cp .env.example .env
pnpm migrate
```

OAuth runs entirely on the server: the browser only receives an HttpOnly session cookie, and the Lichess token never reaches the page.

## Deployment

The UI builds to `dist/` and the API runs as a Vercel function (`api/index.ts`) with `vercel.json` rewrites. The Vercel rewrite also serves the SPA for client-side routes. For a single Node server, `pnpm start` serves both the built UI and API. Use Neon Postgres (or another managed Postgres) on Vercel (serverless filesystems are ephemeral):

```bash
# Create a Neon database, then set in Vercel:
# DATABASE_URL=postgresql://... (pooled connection string, recommended for serverless)
# DATABASE_URL_UNPOOLED=postgresql://... (direct connection string for migrations)
```

Then set the environment variables in Vercel and deploy. Run migrations against the target database (`pnpm migrate` with `DATABASE_URL`/`DATABASE_URL_UNPOOLED` set). The OAuth redirect URL must point at the deployed domain (`https://<app>/api/auth/callback`).

To migrate existing production data from Turso/libSQL to Neon/Postgres, run the one-off script manually with source and target credentials (no secrets are logged):

```bash
pnpm migrate:data
# options: --dry-run --truncate --only users,sessions --batch-size 500
```

## Tests

Server tests run against a real Postgres database. Start the local database with Docker Compose, then run tests:

```bash
docker compose up -d
pnpm test
## or
pnpm test:watch
```

By default tests connect to `postgres://postgres:postgres@127.0.0.1:5432/postgres` and create an ephemeral database per test. Override with `TEST_DATABASE_URL` if needed.

```bash
# run prettier
pnpm format

# check typescript (frontend + server)
pnpm tsc
```

## Using a development instance of Lila

Set `LICHESS_HOST` in `.env` (for example `http://localhost:8080` or `https://lichess.dev`).
