# ADR 0003: SolidJS 2 UI lane + full i18n

- **Date:** 2026-08-29
- **Status:** Accepted
- **Amends:** [0002-cloudflare-d1-command-path](./0002-cloudflare-d1-command-path.md) (runtime and data decisions stay; only the UI lane changes)

## Context

The React slice shipped and was exercised in the browser (commit
`6820df1`): auth, issues list/detail/board, inbox, settings. Two operator
requirements landed after it:

1. Move the UI lane to **SolidJS 2 + TanStack Start (Solid) + TanStack
   Router (Solid) + Solid UI** (Kobalte-based catalog).
2. Make the product **fully internationalized**, with the locale coming
   from the browser by default and an explicit user override.

Ecosystem state at decision time (verified on the npm registry):

| Package | Stable | Solid 2 lane |
|---|---|---|
| `solid-js` | `1.9.15` | `2.0.0-rc.4` (`next`) |
| `@tanstack/solid-start` | `1.168.47` | `2.0.0-rc.4` (`rc`) |
| `@tanstack/solid-router` | `1.170.30` | `2.0.0-rc.4` (`rc`) |
| `@solidjs/web` | — | `2.0.0-rc.4` |
| `@kobalte/core` | `0.13.13` (Solid 1) | `2.0.0-alpha.0` |
| `@solid-primitives/i18n` | `2.2.1` (Solid 1) | `3.0.0-next.4` |
| JSX plugin | `vite-plugin-solid@2.11.14` (Solid 1) | `@solidjs/vite-plugin@3.0.0-next.36` |

Solid UI (solid-ui.com) is a copy-in catalog (like shadcn) built on Kobalte
plus Tailwind **v3**; this repo is Tailwind **v4** CSS-first. Its component
files are adapted on copy, not consumed as a dependency.

A desk-research pass recommended the conservative Solid 1.9 lane, because
Kobalte `2.0.0-alpha.0` pins `solid-js 2.0.0-rc.0` in its peer range while
Start RC needs `rc.4`. A throwaway spike (`/tmp/solid-spike`) tested the
risky lane directly instead of trusting the version matrix.

## Spike evidence (Solid 2 lane)

- `bun install` resolves the lane; Kobalte emits
  `warn: incorrect peer dependency "solid-js@2.0.0-rc.4"` and still works.
- `vite build` produces client and server bundles.
- SSR inside the Worker renders loader data from a real D1 binding
  (`select 1` → `d1=1` in the streamed HTML).
- `createServerFn({ method }).validator(zod).handler()` is the **same API**
  as the React lane — it is re-exported from `@tanstack/start-client-core`.
- Hydration attaches: a `createSignal` counter reacts to clicks.
- Kobalte `dropdown-menu` server-renders, hydrates, opens (a11y tree shows
  `menu` + `menuitem`) and its `onSelect` updates a signal.

Two traps the spike surfaced, both mandatory for the port:

1. `@solidjs/vite-plugin` **requires `{ ssr: true }`** when TanStack Start
   owns the entries. Without it the server bundle receives client-only
   APIs and every request 500s with *"Client-only API called on the server
   side"*.
2. **`Suspense` no longer exists** in Solid 2. The official Start-Solid
   root-document recipe is written for Solid 1 and must be adapted.

## Decision

1. **UI lane:** SolidJS `2.0.0-rc.4`, `@tanstack/solid-start` and
   `@tanstack/solid-router` `2.0.0-rc.4`, JSX via `@solidjs/vite-plugin`
   with `ssr: true`, registered **after** `tanstackStart()`.
2. **Peer pinning:** `overrides` pin `solid-js` and `@solidjs/web` to
   `2.0.0-rc.4` so Kobalte's `rc.0` pin cannot fork the runtime.
3. **Primitives:** `@kobalte/core@2.0.0-alpha.0`. Solid UI files are
   adapted on copy to Tailwind v4 and to the Linear density scale already
   in the repo (`h-7`, `text-[13px]`, `icon-xs`), not pasted as-is.
4. **Unchanged by this ADR:** Workers + D1 + Drizzle sqlite, Better Auth,
   `src/server/commands/*`, `src/server/db/*`, migrations, and the command
   test harness. `src/server/fns.ts` only swaps its import to
   `@tanstack/solid-start`.
5. **Auth client:** `better-auth` ships `./solid` and
   `./tanstack-start/solid`; the React client in `src/lib/auth-client.ts`
   is replaced, the server side is untouched.
6. **i18n scope:** UI copy, domain error messages, and date/number
   formatting. Supported locales: `pt-BR` and `en`.
7. **Locale resolution order:** explicit cookie choice → `Accept-Language`
   from the request → `pt-BR` as last-resort fallback. Resolution happens
   on the server so SSR emits already-translated HTML with no flash.
8. **Explicit choice:** persisted in a cookie (not `localStorage`, which
   SSR cannot read). Settings exposes `Sistema` (clear the cookie, follow
   the browser), `Português (Brasil)`, and `English`, mirroring the theme
   control.
9. **Domain errors:** `AppError` already carries `code`. Commands stop
   carrying human strings; the UI maps `code` → message key. No pt-BR text
   in `src/server/**`.
10. **Formatting:** `Intl.DateTimeFormat` / `Intl.NumberFormat` per active
    locale, replacing the fixed UTC stamp helper.

## Consequences

- React, `@base-ui/react`, `@vitejs/plugin-react`, and the shadcn preset
  `b1D0eCA4` leave the dependency tree. The preset was a React/shadcn
  decision and is superseded for this project; `DESIGN.md` tokens survive
  because they are CSS variables.
- The lane is pre-1.0 (Solid RC, Kobalte alpha). Upstream breaking changes
  are expected; the spike traps above are the first two.
- `Route.useLoaderData()` returns an `Accessor` in Solid — every route
  component reads `data()`, not `data`.
- E2E tests can no longer match hardcoded pt-BR copy loosely: the suite
  pins a locale (cookie) and prefers role/aria selectors.
- Reverting to the React lane means reverting to commit `6820df1`, not a
  silent downgrade.

## Verification

- Spike proved SSR + D1 + hydration + Kobalte before any repo file changed.
- The port keeps the existing gates: `tsc --noEmit`, `biome lint`,
  `vitest` (command tests unchanged), `playwright`.
- Every ported surface is re-exercised in the browser at 1440×900 and
  390×844, in both locales, before the slice is called done.


## Amendment (same day): Kobalte alpha is not usable for our primitives

Verified in the spike by A/B rendering the same children under different
wrappers on one page:

| Wrapper | Children | Hydration |
|---|---|---|
| native `<button>` | `svg` + `span` | clean |
| `Dynamic component="button"` (literal) | `svg` + `span` | clean |
| `Dynamic component={expr}` (computed) | `svg` + `span` | **keys diverge** |
| `@kobalte/core/button` | text only | clean |
| `@kobalte/core/button` | `svg` + `span` | **keys diverge** |
| `@kobalte/core/button` wrapping a child component | `svg` + `span` | **keys diverge** |

"Keys diverge" means the client rebuilds that subtree detached: the server
markup stays visible but inert, so anything inside it never becomes reactive.

Consequences applied to the code:

1. `button.tsx` and `badge.tsx` render native elements and only take the
   `Dynamic` path when a call site passes `as`.
2. `dropdown-menu.tsx` is hand-written (open state, Escape, outside pointer
   down, `role="menu"`/`menuitem`, arrow keys, focus return). Kobalte's menu
   only server-renders its trigger, and our trigger carries an icon, so the
   alpha broke exactly the part that needs hydration.
3. Kobalte stays only where children are text or absent: `text-field`,
   `separator`, `image`, `tooltip`.
4. `disabled` must be bound explicitly on our `Button`; forwarded through the
   `omit()` spread it stopped tracking and gated buttons never re-enabled.
5. Solid 2's `onSettled` callback must **return** its cleanup. Calling
   `onCleanup` inside it lands in a forbidden scope
   (`CLEANUP_IN_FORBIDDEN_SCOPE`) and never runs.

## Resolved: components after a `For` lose their hydration keys

Bisected in the spike, one variable at a time, on a route that mirrors the
issue-detail markup (loader array -> `<li>` list, sibling list, form after it):

| Case | Reactive after hydration? |
|---|---|
| plain `<button>` in the parent's own template, after the lists | yes |
| component-rendered button **before** the lists | yes |
| component-rendered button **after** the lists | **no** |
| same, with each `For` wrapped in its own component | **no** |
| same, with `keyed` removed from `For` | **no** |
| same, with `Intl` dates in the list items | irrelevant (text diffs are tolerated) |

So the trigger is not `Show`, not `keyed`, not `Intl`, not the `<form>`, and not
Kobalte: a component rendered as a **later sibling of a `For`** gets a key the
server never emitted, so the client rebuilds it detached. The visible element
stays the server's, which is inert — that is why the comment button was stuck
`disabled` while its markup looked correct.

Rules now followed in this repo:

1. Interactive controls positioned after a list render as native elements with
   `buttonVariants()` classes, not as `<Button>`. See the comment form in
   `src/routes/app/issues.$issueId.tsx`.
2. Panels that only exist for desktop convenience after a list are gated on
   `useHydrated()` so the server never emits them (inbox preview).
3. Reactive props are bound explicitly on our primitives; a value forwarded
   through an `omit()` spread stopped tracking.

Related regression fixed while verifying: seeding the detail signals from the
loader on every change wiped a field the user was typing when an unrelated save
reloaded the route. Realignment is now per field and only when that field's
server value moved.

## Hydration: zero console warnings

The activity feed on the issue-detail route kept logging `Hydration key miss`
for its `<li>`s after every other candidate was ruled out (`Show` with an empty
`when`, JSX child comments, `keyed` on `For`, splitting the two lists, `Intl`
text, list length). The feed is authenticated content with no SEO value, so it
now renders behind `useHydrated()`: the server never emits it, there is nothing
to mismatch, and the client owns the subtree. Console is clean on
`/app/issues`, `/app/issues?mine=true`, `/app/board`, `/app/inbox`,
`/app/issues/$issueId` and `/app/settings`, in both locales, on load and after
mutations.

Also closed while verifying:

- Form controls carry `id` and `name` (Chrome's autofill/a11y hint is gone).
- `src/server/session.ts` imports `commands/workspace` statically; the dynamic
  import was ineffective and tripped a build warning.
- `test:workers` was a dead script (no matching files, stale React stub alias).
  It now runs two real tests on workerd with a D1 binding, applying the same
  `drizzle/*.sql` migrations `wrangler` uses, inlined with `?raw` because the
  sandbox has no filesystem.

## Verification status

- `bunx tsc --noEmit`: 0 errors.
- `bun run lint`: clean.
- `bunx vitest run`: 28 tests.
- `bun run test:workers`: 2 tests (workerd + D1).
- `bun run build`: clean, no warnings.
- `CI= bunx playwright test`: 11 tests.
- Browser sweep: zero console warnings on six routes, pt-BR and en.
