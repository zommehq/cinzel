import type { ReactElement, ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test, vi } from "vitest"
import { I18nProvider } from "@/lib/i18n/context"
import { MCP_CLIENTS, mcpClientSnippet } from "@/lib/mcp-setup"
import { MCP_TOOLSETS } from "@/lib/mcp-toolsets"
import { useHydrated } from "@/lib/use-hydrated"
import { McpClientSnippetBlock, McpSettingsSection } from "./mcp-setup"

/** The guide links through the settings router; SSR only needs the shell. */
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => (
    <a href="/settings">{children}</a>
  ),
  getRouteApi: () => ({ useRouteContext: () => ({ shell: undefined }) }),
  useNavigate: () => () => undefined,
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
}))

vi.mock("@/lib/use-hydrated", () => ({ useHydrated: vi.fn(() => false) }))

function render(node: ReactElement, locale: "en" | "pt-BR" = "pt-BR") {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>{node}</I18nProvider>,
  )
}

/** How React escapes text nodes in the static markup. */
function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

describe("MCP setup guide (server render)", () => {
  test("renders the localized steps, never raw keys", () => {
    const markup = render(<McpSettingsSection />)
    expect(markup).toContain("Emita a chave de agente")
    expect(markup).toContain("Escolha os toolsets")
    expect(markup).toContain("Confirme a conexão")
    expect(markup).not.toContain("settings.mcp.")
    expect(render(<McpSettingsSection />, "en")).toContain(
      "Issue the agent key",
    )
  })

  test("the toolset controls render from the server catalog, not a local list", () => {
    const markup = render(<McpSettingsSection />)
    // Mutation captured: a duplicated, shorter list drops a catalog name.
    for (const toolset of MCP_TOOLSETS) {
      expect(markup).toContain(`id="mcp-toolset-${toolset.name}"`)
    }
    expect(markup).toMatch(/<label[^>]*>api-keys<\/label>/)
  })

  test("no client configuration exists before the origin is known", () => {
    // The SSR snapshot is the pre-hydration state: waiting, no snippets.
    const markup = render(<McpSettingsSection />)
    expect(markup).toContain("Determinando a URL desta instância…")
    expect(markup).not.toContain("mcpServers")
    expect(markup).not.toContain("mcp_servers")
    expect(markup).not.toContain("Bearer")
  })

  test("the first hydrated render waits for the origin read before showing an error", () => {
    vi.mocked(useHydrated).mockReturnValueOnce(true)
    const markup = render(<McpSettingsSection />)
    expect(markup).toContain("Determinando a URL desta instância…")
    expect(markup).not.toContain("Não foi possível ler a URL pública")
  })

  test("the key step links to the Agents section, the permissioned path", () => {
    const markup = render(<McpSettingsSection />)
    expect(markup).toContain("Abrir Agentes")
    // The guide creates nothing itself: no key form inside this section.
    expect(markup).not.toContain("settings.apiKeys.create")
  })
})

describe("client snippet block", () => {
  test("each block shows exactly the string the contract builder produced", () => {
    for (const client of MCP_CLIENTS) {
      const snippet = mcpClientSnippet(client.kind, "https://cinzel.test", [
        "issues",
        "documents",
      ])
      if (snippet === null) throw new Error("builder rejected the input")
      const markup = render(
        <McpClientSnippetBlock client={client} snippet={snippet} />,
      )
      expect(markup).toContain(esc(snippet))
      expect(markup).toContain('aria-label="Copiar"')
    }
  })
})
