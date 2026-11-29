import { expect, type Locator, type Page, test } from "@playwright/test"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
  workspaceMenuItem,
} from "./helpers/user-menu"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-contexts-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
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

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return { id: new URL(page.url()).pathname.split("/").at(-1) ?? "", title }
}

function contextChips(scope: Locator) {
  return scope.getByTestId("assistant-context-chip")
}

async function chooseContext(scope: Locator, title: string) {
  const prompt = scope.getByTestId("assistant-prompt")
  await prompt.fill(`@${title}`)
  const popup = scope.getByTestId("assistant-context-popup")
  await expect(popup).toBeVisible()
  const option = popup.getByRole("option").filter({ hasText: title }).first()
  await expect(option).toBeVisible()
  await option.click()
  await expect(prompt).toHaveValue("")
  await expect(contextChips(scope).filter({ hasText: title })).toBeVisible()
}

test("DJA-458: dois contextos chegam em forwardedProps.contexts", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)
  const first = await createIssue(page, `Contexto inicial ${Date.now()}`)
  const second = await createIssue(page, `Contexto adicional ${Date.now()}`)

  await gotoHydrated(page, `/issues/${first.id}`)
  await page.getByTestId("issue-ask-ai").click()
  const dialog = page.getByRole("dialog", { name: "Assistente de IA" })
  await expect(dialog).toBeVisible()
  await expect(contextChips(dialog)).toHaveCount(1)
  await expect(contextChips(dialog)).toContainText(first.title)
  await chooseContext(dialog, second.title)
  await expect(contextChips(dialog)).toHaveCount(2)

  let postedContexts: unknown
  await page.route("**/ai/chat", async (route) => {
    postedContexts = route.request().postDataJSON()?.forwardedProps?.contexts
    const response = await route.fetch()
    await route.fulfill({ response })
  })
  try {
    await dialog.getByTestId("assistant-prompt").fill("Compare estes registros")
    await dialog.getByTestId("assistant-send").click()
    await expect
      .poll(() => postedContexts)
      .toEqual([
        { id: first.id, type: "issue" },
        { id: second.id, type: "issue" },
      ])
    await expect(
      dialog.getByText("Rascunho pronto para revisão.", { exact: true }),
    ).toBeVisible()
  } finally {
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("DJA-458: @ fecha com Escape, limita cinco chips e não corta o popup em 390px", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000)
  await signUpWithWorkspace(page)
  const records: { id: string; title: string }[] = []
  for (let index = 0; index < 6; index += 1) {
    records.push(await createIssue(page, `Contexto ${index + 1} ${Date.now()}`))
  }

  await gotoHydrated(page, `/issues/${records[0].id}`)
  await page.getByTestId("issue-ask-ai").click()
  const dialog = page.getByRole("dialog", { name: "Assistente de IA" })
  const prompt = dialog.getByTestId("assistant-prompt")
  const popup = dialog.getByTestId("assistant-context-popup")
  await expect(contextChips(dialog)).toHaveCount(1)
  await expect(contextChips(dialog)).toContainText(records[0].title)

  // Escape closes the @ popup and leaves the trigger text in the composer.
  await prompt.fill("@")
  await expect(popup).toBeVisible()
  await prompt.press("Escape")
  await expect(popup).not.toBeVisible()
  await expect(prompt).toHaveValue("@")
  await prompt.fill("")

  // One initial context plus four @ selections reaches the five-context cap.
  for (const record of records.slice(1, 5)) {
    await chooseContext(dialog, record.title)
  }
  await expect(contextChips(dialog)).toHaveCount(5)
  await expect(dialog.getByTestId("assistant-context-limit")).toHaveText(
    "Máximo de 5 contextos atingido.",
  )

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    // The panel applies its mobile placement in the resize handler.
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox()
        return box ? box.x + box.width : Number.POSITIVE_INFINITY
      })
      .toBeLessThanOrEqual(width)
    const boxes = await contextChips(dialog).evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect()
        return { x: box.x, right: box.right, y: box.y, bottom: box.bottom }
      }),
    )
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.right).toBeLessThanOrEqual(width)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.bottom).toBeLessThanOrEqual(844)
    }
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      )
      const expectedColor = await dialog.evaluate((node) =>
        getComputedStyle(node).getPropertyValue("--card-foreground").trim(),
      )
      // Wait for the existing color transition, rather than sample its first frame.
      await expect(dialog).toHaveCSS("color", expectedColor)
      await expect(prompt).toHaveCSS("color", expectedColor)
      await expect(
        dialog.getByTestId("assistant-suggestion").first(),
      ).toHaveCSS("color", expectedColor)
      await page.screenshot({
        path: testInfo.outputPath(`five-chips-${width}-${theme}.png`),
      })
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"))
  }

  // At the cap, typing @ does not open a sixth result list.
  await prompt.fill("@")
  await expect(popup).not.toBeVisible()
  await expect(contextChips(dialog)).toHaveCount(5)
  await prompt.fill("")

  // Removing one chip makes room for the sixth record.
  await contextChips(dialog).first().getByRole("button").click()
  await expect(contextChips(dialog)).toHaveCount(4)
  await chooseContext(dialog, records[5].title)
  await expect(contextChips(dialog)).toHaveCount(5)

  // Existing contexts cannot be chosen a second time.
  await contextChips(dialog).last().getByRole("button").click()
  await expect(contextChips(dialog)).toHaveCount(4)
  await prompt.fill(`@${records[1].title}`)
  await expect(popup.getByRole("listbox")).toHaveAttribute("aria-busy", "false")
  await expect(
    popup.getByRole("option").filter({ hasText: records[1].title }),
  ).toHaveCount(0)
  await prompt.press("Escape")
  await prompt.fill("")

  // Backspace removes the last chip only with an empty draft at its start.
  await prompt.press("Backspace")
  await expect(contextChips(dialog)).toHaveCount(3)
  await chooseContext(dialog, records[4].title)
  await chooseContext(dialog, records[5].title)
  await expect(contextChips(dialog)).toHaveCount(5)

  // The popup is anchored above the composer and remains inside both target
  // viewports, including the narrow desktop/mobile breakpoint.
  await contextChips(dialog).nth(1).getByRole("button").click()
  await expect(contextChips(dialog)).toHaveCount(4)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await prompt.fill(`@${records[0].title}`)
    await expect(popup).toBeVisible()
    await expect(popup.getByRole("listbox")).toHaveAttribute(
      "aria-busy",
      "false",
    )
    await expect(
      popup.getByRole("option").filter({ hasText: records[0].title }),
    ).toBeVisible()
    const popupBox = await popup.boundingBox()
    const promptBox = await prompt.boundingBox()
    if (!popupBox || !promptBox) throw new Error("context popup has no box")
    expect(popupBox.x, `${width}px popup left`).toBeGreaterThanOrEqual(0)
    expect(popupBox.y, `${width}px popup top`).toBeGreaterThanOrEqual(0)
    expect(
      popupBox.x + popupBox.width,
      `${width}px popup right`,
    ).toBeLessThanOrEqual(width)
    expect(
      popupBox.y + popupBox.height,
      `${width}px popup bottom`,
    ).toBeLessThanOrEqual(844)
    expect(
      popupBox.y + popupBox.height,
      `${width}px popup above composer`,
    ).toBeLessThanOrEqual(promptBox.y + 1)
    const uncut = await popup.evaluate((node) => {
      const box = node.getBoundingClientRect()
      const hit = document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
      )
      return hit !== null && node.contains(hit)
    })
    expect(uncut).toBe(true)
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      )
      await expect(prompt).toHaveCSS(
        "color",
        await dialog.evaluate((node) =>
          getComputedStyle(node).getPropertyValue("--card-foreground").trim(),
        ),
      )
      await page.screenshot({
        path: testInfo.outputPath(`context-popup-${width}-${theme}.png`),
      })
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"))
    await prompt.press("Escape")
    await expect(popup).not.toBeVisible()
    await prompt.fill("")
  }
})

test("DJA-458: contexto escolhido no painel não vaza após trocar de workspace", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const record = await createIssue(
    page,
    `Só no workspace original ${Date.now()}`,
  )
  await page.getByTestId("issue-ask-ai").click()
  const dialog = page.getByRole("dialog", { name: "Assistente de IA" })
  await expect(contextChips(dialog)).toContainText(record.title)
  await page.getByTestId("issue-ask-ai").click()
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Workspaces", exact: true }).click()
  const target = `Outro workspace ${Date.now()}`
  await settings
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill(target)
  await settings.getByRole("button", { name: "Criar workspace" }).click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  await closeSettings(page)
  await page.getByTestId("workspace-switcher").first().click()
  await workspaceMenuItem(page, target).click()
  // History can already show the destination while the previous issue's
  // trigger still belongs to the outgoing assistant provider.
  await expect(page).toHaveURL(/\/[^/]+\/issues$/)
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    target,
  )
  await expect(
    page.getByRole("heading", { exact: true, name: "Todas as issues" }),
  ).toBeVisible()
  await expect(page.getByTestId("issue-ask-ai")).toHaveCount(0)
  await page.getByRole("button", { name: "Pedir à IA" }).click()
  await expect(dialog).toBeVisible()
  await expect(contextChips(dialog)).toHaveCount(0)
  await dialog.getByTestId("assistant-prompt").fill(`@${record.title}`)
  const popup = dialog.getByTestId("assistant-context-popup")
  await expect(popup.getByRole("listbox")).toHaveAttribute("aria-busy", "false")
  await expect(popup.getByRole("option")).toHaveCount(0)
})
