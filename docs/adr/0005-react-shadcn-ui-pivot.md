# ADR 0005: React 19 + shadcn (Base UI) UI lane on TanStack Start

- **Date:** 2026-10-14
- **Status:** Accepted
- **Supersedes:** the UI-lane part of [0003-solid-ui-pivot-and-i18n](./0003-solid-ui-pivot-and-i18n.md) (SolidJS 2, Solid TanStack lanes, Kobalte, Solid-specific build rules). The i18n part of 0003 (locales, resolution order, cookie, domain error keys, `Intl` formatting) stays in force.
- **Relates to:** [0002-cloudflare-d1-command-path](./0002-cloudflare-d1-command-path.md) (runtime, data and command path are unchanged)

## Context

ADR 0003 moved the UI to SolidJS 2 RC with Kobalte alpha. The lane stayed
pre-1.0 and needed local patches, `overrides`, a hand-written icon sprite and
copy-adapted primitives. The operator decided to move the UI back to React for
the **ecosystem**: shadcn on Base UI, diceui and the wider React component and
tooling base, while keeping TanStack Start, the server, the database, MCP, auth
and the i18n catalogs as they are.

## Decision

1. **UI lane:** TanStack Start React: `@tanstack/react-start` `1.169.2` and
   `@tanstack/react-router` `1.170.44`, `react` / `react-dom` `19.3.1`, JSX via
   `@vitejs/plugin-react`. `Route.useLoaderData()` returns the data directly.
2. **Primitives:** shadcn on Base UI (`@base-ui/react` `1.9.0`, style
   `base-mira` in `components.json`, Tailwind v4 CSS-first). The project was
   originally bootstrapped with the shadcn preset `b1D0eCA4`;
   `components.json` records the resulting style.
3. **Component sourcing order:** shadcn first (`bunx shadcn@latest add <name>`),
   then diceui (`bunx shadcn@latest add "https://diceui.com/r/<name>"`), and only
   then a component written here. Generated components are adjusted to the
   `DESIGN.md` size table instead of wrapped.
4. **App shell:** the shadcn `sidebar-08` block layout (`variant="inset"`) with
   the `sidebar-07` workspace switcher.
5. **Icons:** only through `unplugin-icons` with the Lucide collection:
   `import XIcon from "~icons/lucide/x"`. For imperative DOM (the editor's "/"
   menu) use the `?raw` form (`~icons/lucide/<name>?raw`). No `lucide-react`, no
   vendored icon components, no icon sprite.
6. **Rich editor:** Tiptap mounted on `@tiptap/core` (not `@tiptap/react`).
7. **Design contract kept:** `DESIGN.md` stays the source of tokens and
   `bun run lint:design` keeps its three passes. Variables that shadcn needs are
   added to `DESIGN.md` and `src/styles.css` together.
8. **Unchanged:** Workers/EdgeR/node providers, libSQL/D1, Drizzle, Better Auth,
   `src/server/commands/*`, `src/server/fns.ts` (only its TanStack import path
   changes), migrations, MCP, and the i18n catalogs.

## Consequences

- Left the tree: `solid-js`, `@solidjs/web`, `@solidjs/vite-plugin`,
  `@tanstack/solid-start`, `@tanstack/solid-router`, `@kobalte/core`, the Solid
  `overrides` and Vite `dedupe` entries, the local Solid/router SSR patches,
  `src/components/icons.tsx` and the icon sprite.
- React does not replay clicks and keys that arrive before hydration (Solid
  did). Writes are followed by router navigation, never a full reload; e2e
  waits for `html[data-hydrated]`; auth forms stay disabled until
  `useHydrated()`.
- Base UI popovers and dialogs render in a portal under `<body>`; React events
  such as `submit` bubble through the portal to the parent form.
- React is CommonJS: Vite dev (node provider) renders SSR with external
  dependencies (`bundleDependencies === false`); the build keeps `noExternal`.
- Local e2e runs per port (`E2E_PORT`), with its own database, lock and log.
- Tests that asserted Solid-only diagnostics (`STRICT_READ_UNTRACKED`) or Kobalte
  markup are adapted or dropped.

## Verification

- `bunx tsc --noEmit`, `bun run lint:design`, `bunx biome check` and the unit
  suites per migrated slice; Playwright per slice on its own port.
