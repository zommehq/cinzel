import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, test, vi } from "vitest"
import { APP_SECTIONS } from "@/lib/chrome"
import { I18nProvider } from "@/lib/i18n/context"
import { LivePresence } from "./live-presence"
import { PageHeader } from "./page-header"

const location = vi.hoisted(() => ({ pathname: "/issues" }))

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => location,
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}))
vi.mock("./favorite-toggle", () => ({
  FavoriteToggle: ({ kind, targetId }: { kind: string; targetId: string }) => (
    <button data-testid="star" type="button">
      {kind}:{targetId}
    </button>
  ),
}))
vi.mock("./assistant-panel", () => ({
  AssistantContextTrigger: () => <button type="button">AI</button>,
}))
vi.mock("./sidebar-tree", () => ({ teamIconComponents: {} }))
vi.mock("./header-utilities", () => ({
  HeaderUtilities: () => (
    <>
      <button type="button">Search</button>
      <button type="button">New issue</button>
    </>
  ),
}))
vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: false, state: "expanded" }),
  SidebarTrigger: (props: object) => (
    <button {...props} type="button">
      Sidebar
    </button>
  ),
}))

function render(assistantContext?: false) {
  return renderToStaticMarkup(
    <I18nProvider locale="pt-BR">
      <PageHeader
        actions={<button type="button">Page icon</button>}
        assistantContext={assistantContext}
        crumbs={[{ label: "Issues" }]}
        presence={<span>Viewers</span>}
        textActions={<button type="button">Text action</button>}
      />
    </I18nProvider>,
  )
}

test("header places global utilities, current page star, AI and page icons before text actions", () => {
  location.pathname = "/issues"
  const markup = render()
  const labels = [
    "Viewers",
    "Search",
    "New issue",
    "page:issues",
    "AI",
    "Page icon",
    "Text action",
  ]
  for (const label of labels) expect(markup).toContain(label)
  expect(labels.map((label) => markup.indexOf(label))).toEqual(
    labels.map((label) => markup.indexOf(label)).sort((a, b) => a - b),
  )
})

test("assistant can omit AI without losing its other header controls", () => {
  location.pathname = "/assistant"
  const markup = render(false)
  expect(markup).not.toContain(">AI<")
  expect(markup).toContain("page:assistant")
  expect(markup).toContain("Search")
})

test.each(APP_SECTIONS)("%s has its own page favorite", (section) => {
  location.pathname = `/${section}`
  expect(render()).toContain(`page:${section}`)
})

test("record context uses the record favorite instead of a page favorite", () => {
  location.pathname = "/documents/record"
  const markup = renderToStaticMarkup(
    <I18nProvider locale="pt-BR">
      <PageHeader
        crumbs={[{ label: "Document" }]}
        favorite={{ kind: "document", targetId: "record" }}
      />
    </I18nProvider>,
  )
  expect(markup).toContain("document:record")
  expect(markup.match(/data-testid="star"/g)).toHaveLength(1)
  expect(markup).not.toContain("page:documents")
})

test("presence omits empty groups and limits visible avatars with accessible overflow", () => {
  const markup = (users: { id: string; name: string; image: null }[]) =>
    renderToStaticMarkup(
      <I18nProvider locale="pt-BR">
        <LivePresence users={users} />
      </I18nProvider>,
    )
  expect(markup([])).toBe("")
  const html = markup(
    ["Ana", "Bia", "Caio", "Dora"].map((name, index) => ({
      id: String(index),
      name,
      image: null,
    })),
  )
  expect(html).toContain('data-testid="live-presence"')
  expect(html).toContain('aria-label="Também vendo: Ana, Bia, Caio, Dora"')
  expect(html.match(/data-slot="avatar"/g)).toHaveLength(3)
  expect(html).toContain('aria-label="Mais 1"')
  expect(html).toContain("+1")
})
