/**
 * Kept for the import contract of the Solid version. The Solid app emitted a
 * hidden SVG sprite once and let every icon render a `<use>` instance
 * (`IconSpriteContext`); in React every icon is a `unplugin-icons` component
 * (`~icons/tabler/*`) compiled to its own inline SVG, so there is no sprite
 * to share and nothing to provide. The provider renders its children as is.
 */
export function IconSpriteProvider({
  children,
}: {
  children: React.ReactNode
}): React.JSX.Element {
  return <>{children}</>
}
