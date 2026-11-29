# ADR 0001: Read local-first, write by command path

> Registro legado: esta decisão foi escrita sob a marca Planner. Os nomes e variáveis abaixo descrevem o estado daquele corte.

- **Date:** 2026-05-01
- **Status:** Superseded by [0002-cloudflare-d1-command-path](./0002-cloudflare-d1-command-path.md)
- **Scope:** MVP foundation for sync, offline writes, auth and audit (Electric/Postgres era).

## Context

Planner must feel local-first while keeping the backend authoritative for permissions, workspace isolation, validation, secret handling and audit. Electric Sync is a read-path technology: it streams Postgres Shapes to the client, but it is not the write authority for this product.

The first implementation slice needs a real vertical flow that proves:

- UI can read workspace issues from the shared read model.
- A user action changes an issue through an authenticated API command.
- The backend records the command in `offline_mutation`.
- Rejections are explicit and visible in the sync queue.
- Browser-side failed commands can be kept in a persistent local queue for later replay.
- Compose can seed a dev/pilot account when explicitly enabled.

## Decision

Use this initial architecture:

1. **Read path:** TanStack DB collections consume authenticated Shape proxy routes when `ELECTRIC_URL` is configured; otherwise routes use server fallback data.
2. **Write path:** UI sends commands to authenticated API routes. Commands never write directly through Electric.
3. **Authority:** backend validates session, workspace membership, entity scope and command payload before applying a write to Postgres.
4. **Command audit:** every accepted or rejected issue status command writes an `offline_mutation` row with action, workspace, entity, payload, status, error and timestamps.
5. **Local offline queue:** when the browser cannot reach the API, it stores the command envelope in `localStorage` as a pending mutation. Replay worker remains a follow-up.
6. **Dev/pilot seed:** Compose runs `scripts/seed-dev.ts` during app boot only when `PLANNER_ENABLE_DEV_AUTH_SEED=true`.

## Consequences

- The app has a real, testable write slice without weakening the Electric read model.
- Rejection handling is not just UI copy: invalid commands create persisted rejected rows.
- Sync queue can now read persisted command rows instead of mock data.
- Full offline replay, retry backoff and conflict-resolution UX are still follow-up work.
- Production deployments must keep `PLANNER_ENABLE_DEV_AUTH_SEED=false`.

## Verification

- Unit tests cover command status parsing, mutation draft shape and browser queue persistence.
- E2E covers auth, workspace selection, board status update, rejected command and sync queue visibility.
