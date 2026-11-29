import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

/** The fake provider's deterministic transcript (`src/server/ai/fake-fetch.ts`). */
const FAKE_TRANSCRIPT = "Ditado de teste pronto para revisão."

// Chromium's fake capture device grants `getUserMedia` without a prompt and
// feeds MediaRecorder in headless runs, so the spec runs in the shared suite.
test.use({
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
  },
  locale: "pt-BR",
})

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-dictation-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

function watchHydration(page: Page) {
  const misses: string[] = []
  page.on("console", (message) => {
    if (/hydration key miss/i.test(message.text())) misses.push(message.text())
  })
  return {
    expectZero: () => expect(misses, "hydration key misses").toHaveLength(0),
  }
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora IA")
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail())
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()

  await expect(page).toHaveURL(/\/verify-email$/)
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Workspace IA E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Opens the floating panel from the issues page header. */
async function openPanelViaHeader(page: Page) {
  await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
  await expect(
    page.getByRole("dialog", { name: "Assistente de IA" }),
  ).toBeVisible()
}

test("ditado: grava, transcreve e insere no composer sem enviar", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const hydration = watchHydration(page)
  await signUpWithWorkspace(page)
  await openPanelViaHeader(page)

  const prompt = page.getByRole("textbox", { name: "O que você precisa?" })
  const mic = page.getByTestId("assistant-dictate")
  const voiceBar = page.getByTestId("assistant-voice-bar")
  const clock = page.getByTestId("assistant-voice-clock")

  await mic.click()
  await expect(voiceBar).toBeVisible()
  // The clock runs against the 1:00 limit (M:SS / 1:00).
  await expect(clock).toContainText(/1:00/)
  await expect(page.getByTestId("assistant-voice-wave")).toBeVisible()

  // Give the (silent) fake stream a couple of recorded frames.
  await page.waitForTimeout(1_800)
  await page.getByTestId("assistant-voice-insert").click()

  // The upload resolves with the fake transcript, inserted in the composer.
  await expect(voiceBar).not.toBeVisible()
  await expect(prompt).toHaveValue(FAKE_TRANSCRIPT)

  // Insert never auto-sends: there is no run yet.
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).not.toBeVisible()

  hydration.expectZero()
})

test("ditado: inserir e enviar cria a execução com a transcrição", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const hydration = watchHydration(page)
  await signUpWithWorkspace(page)
  await openPanelViaHeader(page)

  const mic = page.getByTestId("assistant-dictate")
  const voiceBar = page.getByTestId("assistant-voice-bar")

  await mic.click()
  await expect(voiceBar).toBeVisible()
  await page.waitForTimeout(1_500)
  await page.getByTestId("assistant-voice-insert-send").click()

  // The transcript goes straight to a run: the fake answer and its draft.
  await expect(voiceBar).not.toBeVisible()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  await expect(page.getByTestId("assistant-draft").first()).toBeVisible()

  hydration.expectZero()
})

test("ditado: cancelar com X e com Esc descarta a gravação", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const hydration = watchHydration(page)
  await signUpWithWorkspace(page)
  await openPanelViaHeader(page)

  const prompt = page.getByRole("textbox", { name: "O que você precisa?" })
  const mic = page.getByTestId("assistant-dictate")
  const voiceBar = page.getByTestId("assistant-voice-bar")

  // Cancel with the X button.
  await mic.click()
  await expect(voiceBar).toBeVisible()
  await page.waitForTimeout(400)
  await page.getByTestId("assistant-voice-cancel").click()
  await expect(voiceBar).not.toBeVisible()
  await expect(prompt).toHaveValue("")

  // Cancel with Escape (the mic button keeps focus; the composer owns the
  // keydown and the panel stays open).
  await mic.click()
  await expect(voiceBar).toBeVisible()
  await page.waitForTimeout(400)
  await page.keyboard.press("Escape")
  await expect(voiceBar).not.toBeVisible()
  await expect(prompt).toHaveValue("")
  await expect(
    page.getByRole("dialog", { name: "Assistente de IA" }),
  ).toBeVisible()

  hydration.expectZero()
})

test("ditado: a gravação para sozinha no limite de 1 minuto e insere", async ({
  page,
}) => {
  test.setTimeout(180_000)
  const hydration = watchHydration(page)
  await signUpWithWorkspace(page)
  await openPanelViaHeader(page)

  const prompt = page.getByRole("textbox", { name: "O que você precisa?" })
  const mic = page.getByTestId("assistant-dictate")
  const voiceBar = page.getByTestId("assistant-voice-bar")
  const clock = page.getByTestId("assistant-voice-clock")

  await mic.click()
  await expect(voiceBar).toBeVisible()
  // The clock approaches 1:00; the controller auto-stops at the limit and
  // transcribes what was captured.
  await expect(clock).toContainText("0:5", { timeout: 70_000 })
  await expect(voiceBar).not.toBeVisible({ timeout: 60_000 })
  await expect(prompt).toHaveValue(FAKE_TRANSCRIPT)

  hydration.expectZero()
})
