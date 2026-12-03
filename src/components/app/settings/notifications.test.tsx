import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test, vi } from "vitest"
import { I18nProvider } from "@/lib/i18n/context"
import {
  defaultNotificationPreferences,
  defaultTelegramNotificationPreferences,
} from "@/lib/notification-fields"
import { NotificationForm, TelegramConnectionBlock } from "./notifications"

/**
 * Static states of the Telegram block (CIN-76). The section talks to the
 * server functions only through `./notifications`, which stays mocked here;
 * the flows (start, polling, disconnect) are proven in `fns.test.ts` and
 * the click-through lands in the integrated E2E candidate.
 */
vi.mock("@/server/fns", () => ({
  disconnectTelegramConnectionFn: vi.fn(),
  getNotificationPreferencesFn: vi.fn(),
  getTelegramNotificationsFn: vi.fn(),
  setNotificationPreferenceFn: vi.fn(),
  startTelegramConnectionFn: vi.fn(),
}))
vi.mock("@/components/app/settings-nav", () => ({
  SettingsCard: ({ children }: { children?: ReactNode }) => (
    <section>{children}</section>
  ),
  useSettingsShell: () => ({}),
}))
vi.mock("./use-settings-data", () => ({
  useSettingsData: () => ({ status: "pending" }),
}))

function render(node: ReactNode, locale: "en" | "pt-BR" = "pt-BR"): string {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>{node}</I18nProvider>,
  )
}

const offPreferences = defaultTelegramNotificationPreferences()

describe("TelegramConnectionBlock states", () => {
  test("an unconfigured bot reads unavailable, with no controls to press", () => {
    const markup = render(
      <TelegramConnectionBlock
        initial={{
          available: false,
          expiresAt: null,
          generation: null,
          preferences: offPreferences,
          state: "disconnected",
        }}
      />,
    )
    expect(markup).toContain(
      "O bot do Telegram não está configurado neste servidor.",
    )
    expect(markup).not.toContain("Conectar ao Telegram")
    expect(markup).not.toContain("Desconectar")
    // No visible message keys: everything translated.
    expect(markup).not.toMatch(/settings\.notifications\.\w+/)
  })

  test("a configured, unlinked account offers the connect action", () => {
    const markup = render(
      <TelegramConnectionBlock
        initial={{
          available: true,
          expiresAt: null,
          generation: null,
          preferences: offPreferences,
          state: "disconnected",
        }}
      />,
    )
    expect(markup).toContain("Conectar ao Telegram")
    expect(markup).toContain("Cada evento exige opt-in próprio")
  })

  test("a pending link shows the one-shot fixed-origin anchor with new-tab protection", () => {
    const markup = render(
      <TelegramConnectionBlock
        initial={{
          available: true,
          expiresAt: new Date("2026-12-02T12:10:00Z"),
          generation: "gen-fixture-0001",
          preferences: offPreferences,
          state: "pending",
        }}
        initialUrl="https://t.me/cinzel_demo_bot?start=AbC_-9x"
      />,
    )
    expect(markup).toContain("Abra o Telegram para confirmar o vínculo.")
    expect(markup).toContain(
      'href="https://t.me/cinzel_demo_bot?start=AbC_-9x"',
    )
    expect(markup).toContain('target="_blank"')
    expect(markup).toContain('rel="noopener noreferrer"')
    expect(markup).toContain("Abrir o Telegram")
    // The link came from this mount only: no code or internal id painted.
    expect(markup).not.toMatch(/connectionId|cipher|chatId/i)
  })

  test("a pending link lost to a reload offers regenerating, not a dead anchor", () => {
    const markup = render(
      <TelegramConnectionBlock
        initial={{
          available: true,
          expiresAt: new Date("2026-12-02T12:10:00Z"),
          generation: "gen-fixture-0001",
          preferences: offPreferences,
          state: "pending",
        }}
      />,
    )
    expect(markup).toContain("já foi exibido")
    expect(markup).toContain("Gerar novo link")
    expect(markup).not.toContain("<a")
  })

  test("a connected account keeps the disconnect action even when the bot went unconfigured", () => {
    const markup = render(
      <TelegramConnectionBlock
        initial={{
          available: false,
          expiresAt: null,
          generation: null,
          preferences: offPreferences,
          state: "connected",
        }}
      />,
    )
    expect(markup).toContain("Conta conectada.")
    expect(markup).toContain("Desconectar")
  })
})

describe("per-channel notification switches", () => {
  test("the two channels keep distinct ids and accessible names", () => {
    const inbox = render(
      <NotificationForm
        channel="inbox"
        preferences={defaultNotificationPreferences()}
      />,
    )
    const telegram = render(
      <NotificationForm channel="telegram" preferences={offPreferences} />,
      "en",
    )
    expect(inbox).toContain('id="inbox-notification-assigned"')
    expect(telegram).toContain('id="telegram-notification-assigned"')
    expect(telegram).toContain('aria-label="Assignment (Telegram)"')
    // The inbox switch keeps the bare event name.
    expect(inbox).toContain('aria-label="Atribui')
    expect(inbox).not.toContain("(Telegram)")
  })
})
