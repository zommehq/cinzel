# AGENTS.md

`AGENTS.md` is the single instruction file of this repository; `CLAUDE.md` is a symlink to it, so every assistant reads the same rules. Keep it to durable product and engineering rules. Maintainer operations (production, releases, secrets, planning) are documented privately and never go into this file.

## Product

Cinzel is a project management system for software teams, in the spirit of Linear, strongly assisted by AI. Users mostly monitor, review, approve and correct exceptions, while AI and humans create and evolve the same records: intakes, initiatives, projects, milestones, issues, documents, updates, comments and activity.

AI must not have a privileged write path. Any action available to AI must also be available to a human user with equivalent permissions, through the same commands, validation, permissions and audit.

## Domain

- `Intake` is not `Initiative`. An intake is the entry and triage object (close to Linear Triage plus Asks); an initiative is an accepted, prioritized strategic objective at workspace level that groups projects.
- `Project` is the delivery unit: outcome, lead, status, target date, milestones, documents, issues, updates, health and dependencies.
- `Issue` is the operational unit of work. Use `kind` (story, task, bug, chore, spike) instead of parallel core entities.
- An epic is a planning document or a project milestone, never an entity competing with `Project` or `Milestone`.
- A roadmap is a timeline view over initiatives and projects, not a core entity.
- Views are a persisted query engine: scope, filters, sorting, grouping, display mode, favorites and ownership.
- Updates and health are the main surface for monitoring progress.
- Skills and guidance are versioned, scoped, auditable product concepts.

```text
Workspace
  Team
    Intake
    Issue
  Initiative
    Project
      Milestone
      Issue
        Sub-issue
  Artifact (document)
  Skill / Guidance
  Agent run
  Activity event
```

Out of scope unless re-scoped: billing, SSO/SAML/SCIM, an advanced custom permission engine, native mobile apps, advanced analytics, a template marketplace, full Linear import, and broad CRDT use. Collaborative editing (Yjs) covers only issue, project and initiative descriptions and documents, with Markdown kept canonical (ADR 0006); comments stay out.

## Stack

- TanStack Start on React 19 (`@tanstack/react-start`, `@tanstack/react-router`). Providers are chosen at build time by Vite aliases (`@/server/env-provider`, `@/server/db-provider`): `vite.config.node.ts` (default: `process.env` and `@libsql/client`; `server/index.ts` on Bun; `Dockerfile`) and `vite.config.edger.ts` (HTTP libSQL client, minified server chunks, `dist/edger` plus manifest and zip for [EdgeR](https://github.com/djalmajr/edger)). Domain commands never import a driver.
- The server entry is `src/server.ts`. Vite `dedupe` includes `react` and `react-dom`.
- The database is SQLite through libSQL (a file, or `sqld`/Turso over HTTP). Drizzle uses the SQLite dialect. `bun run db:migrate:libsql` applies `drizzle/*.sql` in journal order (`__migrations`; `--baseline` for a database already at the final schema).
- Domain commands live in `src/server/commands` and take `db + actor`; HTTP adapters live in `src/server/fns.ts`. Command tests use in-memory SQLite loaded from `drizzle/*.sql` (`src/server/test/memory-db.ts`).
- TanStack AI is the AI integration layer. Electric Sync, TanStack DB collections, Postgres, PGlite and Nitro are not part of the runtime (ADR 0002); do not reintroduce them without a new ADR.
- Vite dev on the node provider renders SSR with external dependencies (`bundleDependencies === false` in `vite.config.node.ts`) because React is CommonJS; the build keeps `ssr.noExternal`. `libsql`/`@libsql/client` and `partial-json` stay external in every mode.

## Design system and UI

- The UI uses the shadcn preset `b1tNnAT7w` in full (`base-mira`, mist, cyan, Tabler icons, Noto Sans, radius small) on Base UI, with Tailwind v4 CSS-first. Use the preset's components and defaults as they ship, with no override they do not need (Mira sizes: 28px default controls, 12px control text). `bunx shadcn@latest preset resolve` must answer `b1tNnAT7w`. Tokens live in `DESIGN.md`, which must describe the preset.
- One exception: every Tabler icon renders at exactly 16px, inside controls too. `icon-plugin-options.ts` sets it; call sites pass the icon unsized or at `size-4`.
- Components live in `src/components/ui/`. Source order: shadcn (`bunx shadcn@latest add <name>`), then diceui (`bunx shadcn@latest add "https://diceui.com/r/<name>"`), then a hand-written component; the assistant uses the shadcn AI components (`message`, `message-scroller`, `trace`, `bubble`, `code-block`). Keep a generated component as the preset ships it and record its sizes in `DESIGN.md` instead of wrapping it. Do not run `shadcn init` again; add any CSS variable a component needs to `DESIGN.md` and `src/styles.css` together. Third-party material is listed in `THIRD-PARTY-NOTICES.md`.
- Icons come only through `unplugin-icons` and the Tabler collection: `import XIcon from "~icons/tabler/x"`, or `~icons/tabler/<name>?raw` for imperative DOM. Never `lucide-react`, `@tabler/icons-react`, vendored icon components or a sprite.
- The shell is shadcn sidebar-07: `Sidebar collapsible="icon"` in the default variant, collapsing to a 48px icon rail; the header is the workspace switcher with search and new issue, the footer the user menu. Every page header starts with `SidebarTrigger` and a vertical separator before the breadcrumb. A fixed 40px app footer (`data-testid="app-footer"`) holds the assistant button. Long lists render through `VirtualList` (`src/components/app/virtual-list.tsx`); lists of up to 50 rows render every row.
- URLs: logged-in screens live at the root (`/issues`, `/projects`, `/<slug>/issues/<id>`) under the pathless layout `src/routes/_app.tsx`. Settings is a modal over the current page (`?settings=<section>`); `/settings/<section>` redirects there. Only the sections in `APP_SECTIONS` (`src/lib/chrome.ts`) count as a returnable app route; a new top-level section is added there and must not collide with `/auth/*`, `/mcp` or the `_auth` pages.
- Quality gates: Biome and `bun run lint:design` (`scripts/lint-design.ts`), which checks `DESIGN.md` against the spec, its tokens against `src/styles.css`, and `src/**` against the tokens (no hex or arbitrary colors, font sizes, control sizes or radii outside the scale, no icon size other than 16px). Other rules take a one-line `design-lint: allow <rule> — <reason>` comment. `bun run design:diff [ref]` prints the token-level diff of `DESIGN.md`.
- UI work follows the `cinzel-ui` and `cinzel-visual-qa` skills when they are available locally.

## React rules

1. After a write followed by navigation, `await router.invalidate({ sync: true })`; without `sync` the revalidation runs in the background and `defaultStaleTime` (30 s) serves the old list.
2. React does not replay clicks and keys that arrive before hydration: navigate through the router after a write, never a full reload; e2e waits for `html[data-hydrated]` (set in `src/routes/__root.tsx`) after every goto or reload; auth forms stay disabled until `useHydrated()`.
3. Instants (`formatDateTime` of a timestamp, "today") render only after `useHydrated()`; no `Date.now`/`Math.random` in render.
4. Base UI popovers and dialogs render in a portal under `<body>`: scope selectors to the open popup; React events such as `submit` bubble through the portal to the parent form (forms with a DatePicker ignore a `submit` whose `submitter` is inside `[data-slot='popover-content']`).
5. Async effects read current values through a ref or a request counter, not the render closure, and a continuation after `await` checks the component is still mounted (see `assistant-chat.tsx`).
6. Server-function errors reach the client as a rejection (the `x-tss-serialized` envelope); a forged 500 without the envelope resolves `undefined`, so specs that inject errors with `page.route` do not prove the real error path.

## i18n

- The product is fully internationalized: UI copy, domain error messages, and date and number formatting. Locales live in `src/lib/i18n/messages/<locale>.ts`; `pt-BR` defines the key shape and `en` is type-checked against it.
- Locale precedence is explicit cookie choice (`cinzel_locale`), then `Accept-Language`, then `pt-BR`, resolved on the server (`src/server/locale.ts`) so SSR emits translated HTML. Language names are endonyms and are never translated.
- Domain code throws i18n keys, never prose: `AppError` carries `key`, and `message` is the key. The UI translates through `translateError(error, t)`. Field labels are keys too (`src/lib/issue-fields.ts`).
- No hardcoded UI string in components, including `aria-label`, `placeholder` and `title`.

## Data, auth and security

- SQLite is the system of record. Reads and writes go through server functions and domain commands. Session-local optimistic UI is allowed; a persistent offline queue is out of scope.
- Append-only records for comments, activity, updates and logs; explicit rejection for invalid writes; manual resolution only for real conflicts.
- Better Auth with the Drizzle adapter (`provider: "sqlite"`), mounted at `/auth/*`. Construct `createAuth(env)` per request; never keep a process-global database client. Trusted origins in local use the wildcards of `src/lib/trusted-origins.ts`, never outside local.
- The backend is authoritative for writes, permissions, workspace isolation, validation and secrets. Record whether each action came from a human or an AI actor, and the skill or template version used to generate an artifact (`artifact_versions`, `activity_events`).
- Agent API keys are per user, bound to one workspace at issuance, and require an expiry. The Better Auth api-key plugin HTTP endpoints (`/auth/api-key/*`) are blocked.
- `AUTH_SIGNUP` is `open` or `invite` (default `open` with `ENV=local`, `invite` elsewhere); in `invite` mode user creation passes only with a pending, unexpired, unrevoked workspace invite (`src/server/auth/signup-policy.ts`).
- Password reset is OTP-based and never enumerates accounts. Every public OTP send goes through a server function with a per-e-mail budget (`src/server/auth/otp-send-throttle.ts`); the Better Auth routes that send OTPs directly answer 404 in `src/server/auth-http.ts`, matched on a normalized path. Outside `ENV=local`, `/auth/*` is rate-limited per client IP (`src/server/auth/rate-limit.ts`), with the IP read from the headers in `AUTH_IP_HEADERS`.
- The break-glass route `POST /auth/root-token/sign-in` exists only with a `CINZEL_ROOT_TOKEN` of 32+ characters and is refused on any request carrying a forwarding header; root goes through the same permissions as any user (`src/server/auth/root-token.ts`).
- `AI_PROVIDER=fake` and a missing AI key are allowed only with `ENV=local` or in tests (`src/server/ai/fake-fetch.ts`); outside local, without a key, AI is disabled.
- Never commit, log or copy a secret into the repository: local values live in `.env` (documented in `.env.example`), deployed values in the host's secret store; `edger/manifest.yaml` lists names only.

## AI

- Chat, embeddings and transcription run on the Vercel AI Gateway when `AI_GATEWAY_API_KEY` is set (`AI_CHAT_MODELS` fallback chain, `src/server/ai/fallback.ts`); a generic OpenAI-compatible path (`AI_BASE_URL` with `AI_API_KEY`) remains for self-hosting.
- AI generates complete artifacts and records, not short suggestions, and its drafts go through approval, rejection and apply flows.
- Agent runs are auditable: input, context, provider and model, tool calls, linked records, outputs, approval state, errors and timestamps.

## MCP server

- Every tool of the Cinzel MCP (`src/server/mcp/tools/*.ts`) documents what it returns, when to use it, where its input ids come from and the errors it returns; every input property, at any depth, carries a `.describe()` with its format, source, default and limits. Every claim must match the command in `src/server/commands/*`. `src/server/mcp-catalog.test.ts` enforces it on the published `tools/list`, and `SERVER_INSTRUCTIONS` in `src/server/mcp-server.ts` holds what applies to every tool.
- A new tool is mapped to exactly one toolset in `src/server/mcp/toolsets.ts` and in `docs/developers/09-mcp-toolsets.adoc`, and added to the fixed lists in `tests/e2e/mcp-smoke.e2e.test.ts`, `tests/e2e/edger-smoke.e2e.test.ts` and the `mcp-http`, `mcp-server` and `mcp-tools` unit tests.
- The versioned `.mcp.json` lists only public development servers (`playwright`, `cloudflare-docs`, `bun`). Never put a token in an MCP config file; interpolate an environment variable.

## Engineering method

- Pragmatic XP: define behavior and acceptance criteria, write a failing test, implement the smallest passing code, refactor with tests green, integrate early. Bug fixes start with a failing reproduction test.
- Frontend tests prove behavior and integration value (validation before writes, recoverable error states, optimistic persistence, permissions, AI approval with audit, conflicts), not static text, button existence or broad snapshots.
- Tests never read git history (CI checkouts are shallow); pin the clock (`vi.useFakeTimers({ toFake: ["Date"] })`) when a fixture adds days to a fixed `NOW`.
- Browser tests need a Playwright Chromium; set `PLAYWRIGHT_BROWSERS_PATH` if yours lives outside the default cache.
- `bun run test:e2e` runs through `scripts/e2e.ts` on the node provider: it takes an exclusive lock, migrates `file:.data/cinzel-e2e.db`, and reuses the Vite dev server on :3000 only when it is this checkout's. Run a suite per port with `E2E_PORT=<p> bun run test:e2e -- --output=/tmp/<dir> <specs>`, keeping the output outside the checkout (Vite's watcher ignores only a folder named exactly `test-results`). Run e2e on a tree nobody is editing: Vite HMR re-runs `hydrateRoot` and a spec sees the app shell twice. `bun run test:e2e:edger` runs the EdgeR smoke against `bun run edger:dev`.
- Local development: `bun run dev` uses `DATABASE_URL=file:.data/cinzel-dev.db`; `CINZEL_ENABLE_DEV_AUTH_SEED=true bun run db:seed-dev` seeds fixture accounts; `bun run edger:dev` serves `http://cinzel.localhost:19080/`.
- Worker versions are semver, and `edger:install` requires `--version`. The Docker image is the app plus SQLite, nothing else.
- Do not add AI or tool attribution trailers to commits or pull requests.

Maintainer operations are documented privately.
