import { mkdirSync } from "node:fs"
import { expect, type Locator, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `favorites-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function reloadHydrated(page: Page) {
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page, pinAssistant = true) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora Favoritos")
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
    .fill("Workspace Favoritos")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(chips(page)).toHaveCount(0)
  if (pinAssistant) {
    await gotoHydrated(page, "/assistant")
    await page.getByTestId("favorite-toggle").click()
    await expect(page.getByTestId("favorite-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await gotoHydrated(page, "/issues")
  }
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

async function createProject(page: Page, name: string) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
}

async function createDocument(page: Page, title: string) {
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const dialog = page.getByRole("dialog", { name: "Novo documento" })
  await dialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  await dialog.getByRole("textbox", { name: "Título" }).fill(title)
  await dialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
}

function bar(page: Page) {
  return page.getByTestId("favorites-bar")
}

function chips(page: Page) {
  return bar(page).getByTestId("favorite-chip")
}

/** The chips' text, left to right. */
async function chipTexts(page: Page) {
  return (await chips(page).allInnerTexts()).map((text) => text.trim())
}

async function removeFromChip(chip: Locator) {
  await chip.click({ button: "right" })
  await chip.page().getByTestId("favorite-remove").click()
}

test("pins do assistente: chip escolhido é o primeiro favorito e navega sem abrir o painel", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const footer = page.getByTestId("app-footer")
  await expect(footer).toHaveCSS("height", "40px")
  await expect(chips(page)).toHaveCount(1)
  const assistant = bar(page).getByRole("link", {
    exact: true,
    name: "Assistente",
  })
  await expect(chips(page).first()).toHaveAttribute(
    "data-target-id",
    "assistant",
  )
  await expect(assistant).toBeVisible()
  await expect(assistant).toHaveAttribute("href", /\/assistant$/)
  const footerBox = await footer.boundingBox()
  const chipBox = await assistant.boundingBox()
  if (!footerBox || !chipBox) throw new Error("no bounding box")
  expect(chipBox.x - footerBox.x).toBeLessThan(16)

  await assistant.click()
  await expect(page).toHaveURL(/\/assistant$/)
  await expect(page.getByTestId("assistant-prompt")).toBeVisible()
  await expect(
    page.getByRole("dialog", { name: "Assistente de IA" }),
  ).not.toBeAttached()
  await expect(
    page
      .locator('[data-slot="page-header"]')
      .getByRole("button", { name: "Pedir à IA" }),
  ).toHaveCount(0)
})

test("favoritar um projeto pelo cabeçalho cria o chip; o menu de contexto o remove e a remoção sobrevive ao reload", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Estrela")
  const projectUrl = page.url()

  const toggle = page.getByTestId("favorite-toggle")
  await expect(toggle).toHaveAttribute("aria-pressed", "false")
  await expect(toggle).toHaveAccessibleName("Adicionar aos favoritos")
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-pressed", "true")
  await expect(toggle).toHaveAccessibleName("Remover dos favoritos")
  const chip = bar(page).getByRole("link", { name: "Projeto Estrela" })
  await expect(chip).toBeVisible()
  await expect(chips(page)).toHaveCount(2)

  // The chip survives a reload (SSR renders it) and opens the project.
  await reloadHydrated(page)
  await expect(chip).toBeVisible()
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await chip.click()
  await expect(page).toHaveURL(projectUrl)

  // Remove from the chip's context menu.
  await removeFromChip(chips(page).filter({ hasText: "Projeto Estrela" }))
  await expect(chips(page)).toHaveCount(1)
  await expect(page.getByTestId("favorite-toggle")).toHaveAttribute(
    "aria-pressed",
    "false",
  )
  await reloadHydrated(page)
  await expect(chips(page)).toHaveCount(1)
  await expect(
    bar(page).getByRole("link", { name: "Projeto Estrela" }),
  ).toHaveCount(0)
})

test("a tecla de menu de contexto abre o menu do chip", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Teclado")
  await page.getByTestId("favorite-toggle").click()
  const chip = bar(page).getByRole("link", { name: "Projeto Teclado" })
  await expect(chip).toBeVisible()
  await chip.focus()
  await page.keyboard.press("ContextMenu")
  const item = page.getByTestId("favorite-remove")
  await expect(item).toBeVisible()
  await expect(item).toHaveText("Remover dos favoritos")
  await page.keyboard.press("Enter")
  await expect(chip).toHaveCount(0)
})

test("uma issue e um documento favoritados viram chips com a chave e o título", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const issueTitle = `Issue fav ${Date.now()}`
  await createIssue(page, issueTitle)
  await page.getByTestId("favorite-toggle").click()
  const issueChip = bar(page).getByRole("link", { name: /PLA-1/ })
  await expect(issueChip).toBeVisible()
  await expect(issueChip).toContainText("PLA-1")
  await expect(issueChip).toContainText(issueTitle)

  const docTitle = `Spec fav ${Date.now()}`
  await createDocument(page, docTitle)
  await page.getByTestId("favorite-toggle").click()
  const docChip = bar(page).getByRole("link", { name: docTitle })
  await expect(docChip).toBeVisible()

  await reloadHydrated(page)
  await expect(chips(page)).toHaveCount(3)
  await issueChip.click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
})

test("reordenar por arrastar e soltar e pelo teclado persiste após o reload", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Ordem")
  await page.getByTestId("favorite-toggle").click()
  await createIssue(page, "Issue Ordem")
  await page.getByTestId("favorite-toggle").click()
  await expect(chips(page)).toHaveCount(3)
  expect(await chipTexts(page)).toEqual([
    "Assistente",
    "Projeto Ordem",
    expect.stringContaining("Issue Ordem"),
  ])

  // A drag must not be a navigation: the page keeps its document.
  await page.evaluate(() => {
    ;(window as unknown as { __noReload: boolean }).__noReload = true
  })
  // Pointer: drag the issue chip before the assistant chip.
  const first = chips(page).nth(0)
  const last = chips(page).nth(2)
  const firstBox = await first.boundingBox()
  const lastBox = await last.boundingBox()
  if (!firstBox || !lastBox) throw new Error("no chip boxes")
  await page.mouse.move(lastBox.x + 12, lastBox.y + lastBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(lastBox.x - 20, lastBox.y + lastBox.height / 2, {
    steps: 6,
  })
  await page.mouse.move(firstBox.x + 6, firstBox.y + firstBox.height / 2, {
    steps: 12,
  })
  await page.mouse.up()
  await expect
    .poll(async () => (await chipTexts(page))[0])
    .toContain("Issue Ordem")
  expect((await chipTexts(page)).slice(1)).toEqual([
    "Assistente",
    "Projeto Ordem",
  ])
  expect(
    await page.evaluate(
      () => (window as unknown as { __noReload?: boolean }).__noReload,
    ),
  ).toBe(true)
  await reloadHydrated(page)
  expect((await chipTexts(page))[0]).toContain("Issue Ordem")
  expect((await chipTexts(page)).slice(1)).toEqual([
    "Assistente",
    "Projeto Ordem",
  ])

  // A plain click still activates the chip (the drag needs real travel).
  await chips(page).nth(0).getByRole("link").click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)

  // Keyboard: Space picks the project chip up, ArrowLeft moves it, Space
  // drops it; the move is announced in the translated live region.
  const project = bar(page).getByRole("link", { name: "Projeto Ordem" })
  await project.focus()
  await page.keyboard.press("Space")
  await expect(page.locator("[id^=DndLiveRegion]")).toContainText(
    /Projeto Ordem (pego, posição|movido para a posição) 3 de 3/,
  )
  await expect(page.locator("[id^=DndLiveRegion]")).toContainText(
    "Projeto Ordem",
  )
  // The sensor listens for the arrows a tick after it starts.
  await page.waitForTimeout(250)
  await page.keyboard.press("ArrowLeft")
  await expect(page.locator("[id^=DndLiveRegion]")).toContainText(
    "Projeto Ordem movido para a posição 2 de 3",
  )
  await page.keyboard.press("Space")
  await expect(page.locator("[id^=DndLiveRegion]")).toContainText(
    "Projeto Ordem solto na posição 2 de 3",
  )
  await expect
    .poll(async () => (await chipTexts(page)).indexOf("Projeto Ordem"))
    .toBe(1)
  // Space on the held chip never opened the assistant or navigated away.
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await reloadHydrated(page)
  expect((await chipTexts(page))[1]).toBe("Projeto Ordem")

  // Space picks up the assistant link; Escape cancels the move and Enter
  // follows it to the full assistant page without opening the panel.
  const assistant = bar(page).getByRole("link", {
    exact: true,
    name: "Assistente",
  })
  await assistant.focus()
  await page.keyboard.press("Space")
  await expect(page.locator("[id^=DndLiveRegion]")).toContainText("Assistente")
  await page.waitForTimeout(250)
  await page.keyboard.press("Escape")
  await expect(page.locator("[id^=DndLiveRegion]")).toContainText(
    "Movimento cancelado",
  )
  await expect(
    page.getByRole("dialog", { name: "Assistente de IA" }),
  ).not.toBeAttached()
  await assistant.press("Enter")
  await expect(page).toHaveURL(/\/assistant$/)
  await expect(
    page.getByRole("dialog", { name: "Assistente de IA" }),
  ).not.toBeAttached()
})

test("uma issue favoritada que vai para a lixeira sai da barra e reordenar o resto persiste após o reload", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Lixeira")
  await page.getByTestId("favorite-toggle").click()
  await createIssue(page, "Issue Perdida")
  await page.getByTestId("favorite-toggle").click()
  await createIssue(page, "Issue Restante")
  await page.getByTestId("favorite-toggle").click()
  await expect(chips(page)).toHaveCount(4)

  // Trash the middle issue through the app's own confirm panel.
  await bar(page)
    .getByRole("link", { name: /Issue Perdida/ })
    .click()
  // The previous page was another issue, so the URL pattern alone matches
  // before the navigation settles: wait for the target issue itself.
  await expect(page.locator("#issue-detail-title")).toHaveValue("Issue Perdida")
  await page.getByTestId("issue-trash-start").click()
  await page.getByTestId("issue-trash-confirm").click()
  // The action leaves the detail back to the list.
  await expect(page).toHaveURL(/\/issues$/)
  await expect(chips(page)).toHaveCount(3)
  expect(await chipTexts(page)).toEqual([
    "Assistente",
    "Projeto Lixeira",
    expect.stringContaining("Issue Restante"),
  ])

  // The trashed issue's pointer is hidden, not gone: reordering the visible
  // chips still saves (the server keeps the hidden pointer after them).
  const first = chips(page).nth(0)
  const last = chips(page).nth(2)
  const firstBox = await first.boundingBox()
  const lastBox = await last.boundingBox()
  if (!firstBox || !lastBox) throw new Error("no chip boxes")
  await page.mouse.move(lastBox.x + 12, lastBox.y + lastBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(lastBox.x - 20, lastBox.y + lastBox.height / 2, {
    steps: 6,
  })
  await page.mouse.move(firstBox.x + 6, firstBox.y + firstBox.height / 2, {
    steps: 12,
  })
  await page.mouse.up()
  await expect
    .poll(async () => (await chipTexts(page))[0])
    .toContain("Issue Restante")
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0)
  await reloadHydrated(page)
  expect(await chipTexts(page)).toEqual([
    expect.stringContaining("Issue Restante"),
    "Assistente",
    "Projeto Lixeira",
  ])
})

test.describe("toque", () => {
  test.use({ hasTouch: true })

  test("DJA-427: recusa o menu durante o toque pendente e ativo e libera após aborto e soltura", async ({
    page,
  }) => {
    await signUpWithWorkspace(page)
    const chip = chips(page).first().locator("a")
    const menu = page.getByTestId("favorite-remove")
    await chip.click({ button: "right" })
    await expect(menu).toBeVisible()
    await page.keyboard.press("Escape")
    await chip.focus()
    await page.keyboard.press("ContextMenu")
    await expect(menu).toBeVisible()
    await page.keyboard.press("Escape")

    // Freeze browser timers so the keyboard request stays before the 250ms
    // TouchSensor delay, even on a slow runner.
    await expect(menu).toHaveCount(0)
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    const box = await chip.boundingBox()
    if (!box) throw new Error("no chip box")
    const touchStart = () =>
      chip.evaluate((target, box) => {
        const touch = new Touch({
          clientX: box.x + 12,
          clientY: box.y + box.height / 2,
          identifier: 1,
          target,
        })
        target.dispatchEvent(
          new TouchEvent("touchstart", {
            bubbles: true,
            changedTouches: [touch],
            touches: [touch],
          }),
        )
      }, box)
    const touchEnd = (type: "touchcancel" | "touchend") =>
      chip.dispatchEvent(type, { changedTouches: [], touches: [] })
    try {
      await touchStart()
      await chip.focus()
      await page.keyboard.press("ContextMenu")
      await page.clock.runFor(1)
      await expect(page.locator("[id^=DndLiveRegion]")).not.toContainText(
        "pego",
      )
      // Regression: the old active-only guard opens this menu while pending.
      await expect(menu).toHaveCount(0)
      await touchEnd("touchcancel")
      await chip.focus()
      await page.keyboard.press("ContextMenu")
      await page.clock.runFor(1)
      await expect(menu).toBeVisible()

      // An already open menu also closes as soon as this chip is pending.
      await touchStart()
      await page.clock.runFor(101)
      await expect(menu).toHaveCount(0)
      await page.clock.runFor(150)
      await expect(page.locator("[id^=DndLiveRegion]")).toContainText(
        /Assistente (pego|movido)/,
      )
      await page.keyboard.press("ContextMenu")
      await expect(menu).toHaveCount(0)
      await touchEnd("touchend")
      await chip.focus()
      await page.keyboard.press("ContextMenu")
      await expect(menu).toBeVisible()
    } finally {
      await page.clock.resume()
      await touchEnd("touchcancel")
    }
  })

  test("segurar e arrastar um chip reordena sem abrir o menu de contexto", async ({
    page,
  }) => {
    test.setTimeout(120_000)
    await signUpWithWorkspace(page)
    await createProject(page, "Projeto Toque")
    await page.getByTestId("favorite-toggle").click()
    await expect(chips(page)).toHaveCount(2)
    expect(await chipTexts(page)).toEqual(["Assistente", "Projeto Toque"])

    const first = await chips(page).nth(0).boundingBox()
    const last = await chips(page).nth(1).boundingBox()
    if (!first || !last) throw new Error("no chip boxes")
    const y = last.y + last.height / 2
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: "touchEnd" | "touchMove" | "touchStart", x?: number) =>
      cdp.send("Input.dispatchTouchEvent", {
        touchPoints: x === undefined ? [] : [{ x, y }],
        type,
      })
    // Hold still past the drag delay (250ms) and the context menu's long
    // press (500ms), then move onto the first chip and let go.
    await touch("touchStart", last.x + 12)
    await page.waitForTimeout(700)
    for (let step = 1; step <= 12; step += 1) {
      await touch(
        "touchMove",
        last.x + 12 + ((first.x + 6 - last.x - 12) * step) / 12,
      )
    }
    await touch("touchEnd")

    await expect
      .poll(async () => (await chipTexts(page))[0])
      .toContain("Projeto Toque")
    await expect(
      page.locator('[data-slot="context-menu-content"]'),
    ).toHaveCount(0)
    await reloadHydrated(page)
    expect(await chipTexts(page)).toEqual(["Projeto Toque", "Assistente"])
  })
})

test("uma página favoritada pelo menu de contexto da sidebar vira chip", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const row = page.getByTestId("sidebar-page-projects")
  await row.click({ button: "right" })
  const item = page.getByTestId("sidebar-page-favorite")
  await expect(item).toHaveText("Adicionar aos favoritos")
  await item.click()
  const chip = bar(page).getByRole("link", { name: "Projetos" })
  await expect(chip).toBeVisible()
  await chip.click()
  await expect(page).toHaveURL(/\/projects$/)

  await row.click({ button: "right" })
  await expect(page.getByTestId("sidebar-page-favorite")).toHaveText(
    "Remover dos favoritos",
  )
  await page.getByTestId("sidebar-page-favorite").click()
  await expect(chip).toHaveCount(0)
})

test("pins do assistente: sem favorito, ✨ do header continua abrindo o painel dentro da tela", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Issue sem favorito")
  await removeFromChip(chips(page).first())
  await expect(chips(page)).toHaveCount(0)
  await expect(
    bar(page).getByRole("link", { exact: true, name: "Assistente" }),
  ).toHaveCount(0)

  const askAi = page.getByRole("button", { exact: true, name: "Pedir à IA" })
  await expect(askAi).toBeVisible()
  await askAi.click()
  const dialog = page.getByRole("dialog", { name: "Assistente de IA" })
  await expect(dialog).toBeVisible()
  const box = await page.getByTestId("assistant-panel").boundingBox()
  const footerBox = await page.getByTestId("app-footer").boundingBox()
  const viewport = page.viewportSize()
  if (!box || !footerBox || !viewport) throw new Error("no boxes")
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBe(viewport.width - 16)
  expect(box.y + box.height).toBeLessThanOrEqual(footerBox.y)

  // It comes back from the sidebar's page menu (the open panel is closed
  // first).
  await page.getByTestId("assistant-panel").focus()
  await page.keyboard.press("Escape")
  await expect(dialog).not.toBeAttached()
  await expect(askAi).toBeFocused()
  await page.getByTestId("sidebar-page-assistant").click({ button: "right" })
  await page.getByTestId("sidebar-page-favorite").click()
  await expect(chips(page)).toHaveCount(1)
  await expect(chips(page).first()).toHaveAttribute(
    "data-target-id",
    "assistant",
  )
})

test("chips demais rolam a barra na horizontal e o rodapé continua com 40px", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await page.setViewportSize({ height: 844, width: 390 })
  await createIssue(
    page,
    "Issue com um título bem longo para forçar o corte do chip",
  )
  await page.getByTestId("favorite-toggle").click()
  await createProject(
    page,
    "Projeto com um nome igualmente longo para o rodapé",
  )
  await page.getByTestId("favorite-toggle").click()
  await createDocument(page, "Documento com um título também muito longo")
  await page.getByTestId("favorite-toggle").click()
  await expect(chips(page)).toHaveCount(4)

  const metrics = await bar(page).evaluate((element) => ({
    clientWidth: element.clientWidth,
    footerHeight: (
      document.querySelector("[data-testid=app-footer]") as HTMLElement
    ).offsetHeight,
    scrollWidth: element.scrollWidth,
    wraps: new Set(
      Array.from(element.querySelectorAll("[data-testid=favorite-chip]")).map(
        (chip) => Math.round(chip.getBoundingClientRect().top),
      ),
    ).size,
  }))
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth)
  expect(metrics.footerHeight).toBe(40)
  expect(metrics.wraps).toBe(1)
  // A long label is cut, with the full text in the tooltip.
  const issueChip = bar(page).getByRole("link", { name: /Issue com um título/ })
  expect(
    await issueChip
      .locator("span")
      .first()
      .evaluate((span) => span.scrollWidth > span.clientWidth),
  ).toBe(true)
  await issueChip.hover()
  await expect(
    page.locator("[data-slot=tooltip-content][data-open]"),
  ).toContainText("Issue com um título bem longo para forçar o corte do chip")
})

test("capturas do rodapé: claro e escuro, 1440 e 390", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000)
  const dir = process.env.FAVORITES_SHOTS_DIR ?? testInfo.outputPath("shots")
  mkdirSync(dir, { recursive: true })
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Mobile")
  await page.getByTestId("favorite-toggle").click()
  await createIssue(page, "Corrigir login")
  await page.getByTestId("favorite-toggle").click()
  await createDocument(page, "Especificação de favoritos")
  await page.getByTestId("favorite-toggle").click()
  await page.getByTestId("sidebar-page-roadmap").click({ button: "right" })
  await page.getByTestId("sidebar-page-favorite").click()
  await expect(chips(page)).toHaveCount(5)

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const viewport of [
      { height: 900, width: 1440 },
      { height: 844, width: 390 },
    ]) {
      await page.setViewportSize(viewport)
      await expect(page.getByTestId("app-footer")).toBeVisible()
      await page.screenshot({
        path: `${dir}/footer-${scheme}-${viewport.width}.png`,
      })
    }
  }
})

test("DJA-457: header utilities, page favorites, keyboard and document order", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page, false)
  const header = page.locator('[data-slot="page-header"]')
  async function expectOrder(withAi: boolean) {
    await expect
      .poll(async () => {
        const names = await header
          .getByRole("button")
          .evaluateAll((buttons) =>
            buttons
              .map((button) => button.getAttribute("aria-label"))
              .filter(Boolean),
          )
        return names.slice(1, withAi ? 5 : 4)
      })
      .toEqual(
        withAi
          ? ["Buscar", "Nova issue", "Adicionar aos favoritos", "Pedir à IA"]
          : ["Buscar", "Nova issue", "Adicionar aos favoritos"],
      )
  }

  const sidebar = page.locator('[data-slot="sidebar"]').first()
  async function expectNoSidebarUtilities() {
    await expect(
      sidebar.getByRole("button", { name: "Buscar", exact: true }),
    ).toHaveCount(0)
    await expect(
      sidebar.getByRole("button", { name: "Nova issue", exact: true }),
    ).toHaveCount(0)
  }
  await expectNoSidebarUtilities()
  const switcher = page.getByTestId("workspace-switcher")
  await expect(switcher).toContainText("Owner")
  await expect(switcher).not.toContainText(
    new URL(page.url()).pathname.split("/")[1] ?? "missing-slug",
  )
  await switcher.click()
  await expect(
    page.getByRole("menuitem").filter({ hasText: "Workspace Favoritos" }),
  ).toContainText("Owner")
  await page.keyboard.press("Escape")
  await expectOrder(true)
  const sidebarToggle = page.getByTestId("sidebar-collapse-toggle")
  await expect(sidebarToggle.locator("svg")).toHaveCSS("width", "16px")
  await header.getByTestId("favorite-toggle").focus()
  await page.keyboard.press("Enter")
  await expect(header.getByTestId("favorite-toggle")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await expect(chips(page)).toHaveCount(1)
  await expect(chips(page).first()).toHaveAttribute("data-target-id", "issues")
  await header.getByTestId("favorite-toggle").press("Space")
  await expect(chips(page)).toHaveCount(0)
  await header.getByTestId("header-search").click()
  await expect(page.getByRole("combobox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.keyboard.press("Control+k")
  await expect(page.getByRole("combobox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.keyboard.press("c")
  await expect(page.getByRole("textbox", { name: "Título" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await sidebarToggle.click()
  await expect(page.getByTestId("header-new-issue")).toBeVisible()
  await expectNoSidebarUtilities()
  await createDocument(page, "Ordem do header DJA-457")
  await expectOrder(true)
  await page.screenshot({ path: testInfo.outputPath("document-header.png") })
  await gotoHydrated(page, "/assistant")
  await expectOrder(false)
  const toggle = header.getByTestId("favorite-toggle")
  await toggle.focus()
  await page.keyboard.press("Enter")
  await expect(
    bar(page).getByRole("link", { name: "Assistente", exact: true }),
  ).toBeVisible()
  await expect(toggle).toHaveAccessibleName("Remover dos favoritos")
  await toggle.press("Space")
  await expect(
    bar(page).getByRole("link", { name: "Assistente", exact: true }),
  ).toHaveCount(0)
  await expect(toggle).toHaveAttribute("aria-pressed", "false")
  await page.screenshot({ path: testInfo.outputPath("assistant-header.png") })
  await page.setViewportSize({ height: 844, width: 390 })
  await page.getByTestId("mobile-nav-toggle").click()
  await expectNoSidebarUtilities()
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("mobile-nav-toggle")).toHaveAttribute(
    "aria-label",
    "Abrir navegação",
  )
})

test("DJA-457 F1: mobile inbox detail keeps global utilities available", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await signUpWithWorkspace(page, false)
  await createIssue(page, "Mobile inbox global utilities")
  const issueId = new URL(page.url()).pathname.split("/").at(-1)
  if (!issueId) throw new Error("No issue id")
  await gotoHydrated(page, "/inbox")
  await expect(page.getByTestId("header-search")).toBeVisible()
  await expect(page.getByTestId("header-new-issue")).toBeVisible()
  await gotoHydrated(page, `/inbox?issue=${issueId}`)
  await expect(page.getByTestId("inbox-detail")).toBeVisible()
  await expect(page.getByTestId("inbox-list")).toBeHidden()
  await expect(page.getByTestId("header-search")).toBeVisible()
  await expect(page.getByTestId("header-new-issue")).toBeVisible()
  await expect(page.locator('[data-slot="page-header"]')).toHaveCount(1)
  await page.getByTestId("header-search").click()
  await expect(page.getByRole("combobox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.getByTestId("header-new-issue").click()
  await expect(page.getByRole("dialog", { name: "Nova issue" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
})

test("DJA-457 F2: board icons precede text actions", async ({ page }) => {
  await signUpWithWorkspace(page, false)
  await gotoHydrated(page, "/board")
  const header = page.locator('[data-slot="page-header-actions"]')
  const display = header.getByTestId("issue-display-trigger")
  const list = header.locator('[aria-label="Lista"]')
  await expect(display).toBeVisible()
  await expect(list).toBeVisible()
  const listBox = await list.boundingBox()
  const displayBox = await display.boundingBox()
  if (!listBox || !displayBox) throw new Error("Missing action boxes")
  expect(listBox.x + listBox.width).toBeLessThanOrEqual(displayBox.x)
})
