# ADR 0002: Cloudflare Workers + D1 command path

> Registro legado: esta decisão foi escrita sob a marca Planner. Os nomes e variáveis abaixo descrevem o estado daquele corte.

- **Date:** 2026-08-29
- **Status:** Accepted
- **Supersedes:** [0001-local-first-read-and-command-write-path](./0001-local-first-read-and-command-write-path.md)

## Context

Planner was bootstrapped on TanStack Start + Nitro + Postgres (PGlite in
dev) + Electric Sync. That stack optimized for self-hosted local-first
Shapes. The operator now wants the same product on the Yatta runtime:
TanStack Start on Cloudflare Workers, Drizzle on D1 (SQLite), Better Auth
with the sqlite adapter, and a Linear-like design system.

Electric requires Postgres logical replication. D1 is SQLite and cannot
host that read path. Keeping both runtimes would split schema, auth, and
deploy.

## Decision

1. **System of record:** Cloudflare D1 via Drizzle (`sqliteTable`).
2. **Compute:** Cloudflare Workers (`nodejs_compat`), Vite plugin
   `@cloudflare/vite-plugin`, worker entry matching Yatta
   (`src/worker-entry.ts` + `src/tanstack-server-entry.ts`).
3. **Writes:** domain commands in `src/server/commands` receive `db + actor`.
   `createServerFn` adapters live in `src/server/fns.ts`.
4. **Reads:** the same commands / queries against D1. No Electric Shapes,
   no TanStack DB collections in this slice.
5. **Auth:** Better Auth `createAuth(env)` per request, drizzle adapter
   `provider: "sqlite"`. Email and password for local/pilot.
6. **Offline:** session-local optimistic UI only. Persistent offline queue,
   Shape proxy, and `offline_mutation` are out of this slice.
7. **Deploy:** `wrangler deploy`. Docker Compose / Caddy / PGlite / VPS
   Postgres are not the pilot path.

## Consequences

- Postgres, Electric, Nitro, and PGlite leave the runtime.
- Multi-browser live sync is invalidate-after-write, not a replication stream.
- SQLite limits (single writer, no PG arrays) apply. Moving back to
  Postgres requires a new ADR, not a silent upgrade.
- Visual source of truth is the running app plus Linear Mobbin screens,
  not the HTM prototype.

## Verification

- Command tests run against in-memory SQLite loaded from `drizzle/*.sql`.
- `bun run dev` serves the app on Workers-local D1.
- Auth, create issue, and status change work without `DATABASE_URL` or
  `ELECTRIC_URL`.
