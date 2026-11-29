import type { Options } from "unplugin-icons"

/**
 * The 16px guarantee of CIN-100 (round 3, decision 1). `unplugin-icons`
 * compiles every `~icons/*` import without a size (its default is `1.2em`,
 * which follows the surrounding font size), so the plugin sets `width` and
 * `height` to `"16"` on every icon it compiles: a classless icon renders at
 * exactly 16px by construction, and an e2e no longer has to visit every
 * state to prove it.
 *
 * A `size-*` class still wins over the attribute (CSS beats presentation
 * attributes), which is why the design lint only allows the explicit
 * `size-4` (16px) on an icon and fails on any other size.
 *
 * The options live here, in one place, and are imported by
 * `vite.config.node.ts` (which `vite.config.edger.ts` reuses through
 * `createNodeProviderConfig`) and by `vitest.config.ts`, so the dev server,
 * every build (node and EdgeR) and the unit tests compile the icons the
 * same way. The editor's `/` menu imports the icons with `?raw` and drops
 * `width`/`height` itself, sizing them by CSS (`src/styles.css`).
 */
export const iconPluginOptions: Options = {
  compiler: "jsx",
  jsx: "react",
  iconCustomizer: (_collection, _icon, props) => {
    props.width = "16"
    props.height = "16"
  },
}
