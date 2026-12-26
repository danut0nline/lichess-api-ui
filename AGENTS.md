# AGENTS.md

## Request-to-Issue Workflow

- Create a GitHub issue for every user request, framed as a user story where applicable, with context and acceptance criteria. Check for an existing issue first to avoid duplicates. If issue creation is blocked by missing access or tooling, explain the blocker and wait rather than silently proceeding.
- If requirements are unclear, use the `grill-me` skill to clarify them before proceeding. If that skill is unavailable, ask focused clarifying questions directly.
- After creating the issue, assess its size and scope. If it is too large or contains independently deliverable work, split it into linked sub-issues with clear scope and acceptance criteria before implementation.
- Complete and present an implementation plan, including dependencies and verification, then ask the user to confirm before starting implementation.
- After confirmation, use the `parallel-issue-fanout` skill to implement the planned issue or sub-issues, following its documented prerequisites and merge gates. If its prerequisites do not fit the work, ask before choosing another execution approach.

## Commands

Uses `pnpm` (`pnpm@10.17.1`, Node 24 in CI; run via `corepack pnpm` if `pnpm` is not on `PATH`).

CI runs all four checks in `.github/workflows/ci.yml`:

- `pnpm tsc` — typecheck the frontend (`tsc --noEmit`) **and** the server (`tsc --noEmit -p tsconfig.server.json`)
- `pnpm check-format` — `prettier --check .` across the **entire repo** (only `/pnpm-lock.yaml` is ignored, so Markdown, HTML, SCSS, JSON, and TS are all checked; fix with `pnpm format`)
- `pnpm test` — run Vitest once (`vitest run`; frontend tests in `jsdom`, server tests declare `// @vitest-environment node`)
- `pnpm build` — `tsc && vite build`

Dev and data scripts:

- `pnpm dev` — Hono + Vite UI and API on `localhost:8080` (Node 24 runs the TypeScript directly)
- `pnpm start` — serve the built UI and API together from `dist/`
- `pnpm migrate` — apply Drizzle migrations to `DATABASE_URL` (local Postgres / Neon)
- `pnpm import-puzzles` — import the Lichess puzzle dump (supports `--file`, `--limit`, `--db`)

Focused test runs (always run from the repository root):

- Single file: `pnpm test src/page/tests/woodpeckerRun.test.ts`
- Single test by name: `pnpm test -t "promotion"`

## Architecture & Conventions

- **Snabbdom VDOM modules (`src/main.ts`)**:
  - `init()` loads **only** `attributesModule`, `eventListenersModule`, and `classModule` (`propsModule` and `styleModule` are **not** loaded).
  - Put DOM attributes and inline styles under `attrs: { ... }` (including `value`, `checked`, `type`, `readonly`, `required`, and `style`), static classes in the selector (`h('div.card.mb-5', ...)`), and dynamic classes in `class: { ... }`. Passing `props` or `style` keys on VNode data silently does nothing.
  - Pages in `src/page/` are stateful classes with `render()` and `redraw = () => this.app.redraw(this.render())`, wrapped in `layout(this.app, ...)` (`src/view/layout.ts`, which patches `<body>`). Clean up active streams, timers or polling loops in a Snabbdom `hook: { destroy: () => ... }` (see `src/page/woodpeckerRun.ts`).
  - Third-party widgets that own their DOM (chessground in `src/page/woodpeckerRun.ts`) must live in a VNode with no children; initialize in `hook.insert` and destroy in `hook.destroy`.
- **Routing & base path (`src/routing.ts`, `src/util.ts`)**:
  - `BASE_PATH` comes from `location.pathname`; `page` is configured with `page.base(BASE_PATH)` and `hashbang: true`.
  - Build internal `<a>` links with `href('/path')` or `url('/path')` from `src/view/util.ts` so `BASE_PATH` is preserved; navigate programmatically with `page('/path')`.
  - New endpoint UIs must be registered in both `src/endpoints.ts` (populates the home page and navbar dropdown) and `src/routing.ts` (wrap with `withAuth(me => ...)` if OAuth is required).
- **TypeScript constraints (`tsconfig.json`)**:
  - `erasableSyntaxOnly: true` forbids `enum`, `namespace`, and constructor parameter properties (`constructor(readonly app: App)` fails `tsc`—declare class fields explicitly).
  - `verbatimModuleSyntax: true`, `noUnusedLocals: true`, and `noUnusedParameters: true` are enabled; use `import type` for type-only imports and prefix unused callback parameters with `_`.
  - Frontend imports are extensionless (`./util`). Server/scripts are executed by Node directly, so they must keep the `.ts` extension in relative imports (`./db.ts`).
- **Selective Bootstrap 5 bundle (`scss/_bootstrap.scss`, `src/main.ts`)**:
  - Only selected Bootstrap SCSS partials are imported in `scss/_bootstrap.scss`, and only `dropdown.js` and `collapse.js` are loaded in `src/main.ts`. Using other Bootstrap components (modals, tooltips, tabs, toasts) requires explicitly importing their SCSS partial and JS plugin.

## Backend, Auth & Data

- **Server (`server/`, `api/index.ts`)**:
  - Hono API app assembled in `server/app.ts`; `server/index.ts` serves the UI and API together in Node (Vite middleware in dev, `dist/` in production), while `api/index.ts` adapts Vercel's Node request/response with `@hono/node-server`.
  - Database is PostgreSQL via Drizzle ORM + `pg`: local Postgres in dev (Docker Compose), Neon in production (`DATABASE_URL`, optional `DATABASE_URL_UNPOOLED` for migrations). Schema lives in `server/schema.ts`; Drizzle SQL migrations live in `server/drizzle/` and are applied with `pnpm migrate`.
  - DTOs shared by server and frontend live in `shared/`.
  - Feature modules: the Woodpecker trainer (`server/woodpecker.ts` API, `server/puzzles.ts` set selection, `server/evaluation.ts` theme weakness report, `src/page/woodpecker*.ts`) and puzzle review (`server/review.ts` SM-2 scheduling API, `src/page/review*.ts`), with Lichess submission helpers shared in `server/submissions.ts`.
- **Auth (`server/auth.ts`, `src/auth.ts`)**:
  - OAuth PKCE runs **server-side**; tokens are AES-GCM encrypted in the `users` table (`TOKEN_ENCRYPTION_KEY`) and never sent to the browser. The browser gets an HttpOnly session cookie (`liu_session`).
  - Mutating API requests must carry `X-Requested-With: fetch` (CSRF guard). `apiFetch` in `src/auth.ts` sets it.
  - Every user-owned query must be scoped by the session user id; never trust a client-supplied user id.
- **Content-Security-Policy (`shared/csp.ts`)**: the policy is defined once in `shared/csp.ts` (`CSP_HEADER` for HTTP headers, `CSP_META` for the `index.html` meta tag, which cannot express `frame-ancestors`). `server/app.ts` imports it, and `server/tests/csp.test.ts` fails if the copies in `index.html` or `vercel.json` drift. Any new fetch origin must be added there or browser requests will fail.
- **Puzzle import (`scripts/import-puzzles.ts`, `server/puzzleImport.ts`)**: the official dump starts with a zstd skippable frame that Node's decompressor ignores, hence `server/zstd.ts`.
