import { renderToStaticMarkup } from "react-dom/server"
import { expect, test, vi } from "vitest"
import { I18nProvider } from "@/lib/i18n/context"
import { ApiKeysSettings } from "./api-keys-settings"

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ invalidate: vi.fn() }),
}))
vi.mock("@/server/fns", () => ({
  createApiKeyFn: vi.fn(),
  listApiKeyAuditEventsFn: vi.fn(),
  revokeApiKeyFn: vi.fn(),
}))

test.each([
  {
    locale: "pt-BR",
    left: "Workspace do qual você saiu",
    revoked: "Revogada",
    active: "Ativa",
  },
  {
    locale: "en",
    left: "Workspace you left",
    revoked: "Revoked",
    active: "Active",
  },
] as const)(
  "orphan keys display the translated workspace and revoked state in $locale",
  ({ locale, left, revoked, active }) => {
    const markup = renderToStaticMarkup(
      <I18nProvider locale={locale}>
        <ApiKeysSettings
          audit={{ error: null, items: [], nextCursor: null }}
          keys={{
            error: null,
            scopes: ["issues:read"],
            items: [
              {
                expiresAt: null,
                id: "orphan",
                lastRequest: null,
                name: "Orphan key",
                scopes: ["issues:read"],
                start: "fixture",
                status: "active",
                workspaceId: "left",
              },
              {
                expiresAt: null,
                id: "current",
                lastRequest: null,
                name: "Current key",
                scopes: ["issues:read"],
                start: "fixture",
                status: "active",
                workspaceId: "current",
              },
            ],
          }}
          workspaceId="current"
          workspaces={[{ id: "current", name: "Current workspace" }]}
        />
      </I18nProvider>,
    )
    const rows = [
      ...markup.matchAll(
        /<li[^>]*data-testid="api-key-row"[^>]*>([\s\S]*?)<\/li>/g,
      ),
    ].map((match) => match[1])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain(left)
    expect(rows[0]).toContain(`>${revoked}</span>`)
    expect(rows[0]).not.toContain(`>${active}</span>`)
    expect(rows[1]).toContain("Current workspace")
    expect(rows[1]).toContain(`>${active}</span>`)
  },
)
