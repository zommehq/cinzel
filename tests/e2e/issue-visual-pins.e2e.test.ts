import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

/**
 * Operator visual pins (2026-10-04) for the issue detail route:
 *
 * 1. Editor checklist: the checkbox sits on the first text line, without a
 *    duplicated bullet or extra indent, and long items wrap; checked/
 *    unchecked states, inline code and links survive save + reload in the
 *    mounted editor; "Cancelar" discards the pending change.
 * 2. The content and properties columns keep a uniform 16px padding at
 *    every breakpoint, without horizontal overflow.
 *
 * The fixture creates the issue through the composer's Markdown
 * `Descrição` textarea (the bubble/slash mark flows are already covered by
 * `rich-editor.e2e.test.ts`). Assertions read computed layout (boxes, CSS
 * values), never class strings. Screenshots go through
 * `test.info().outputPath` so the versioned test never hardcodes /tmp.
 */

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page, workspace: string) {
  const suffix = uniqueSuffix()
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Teste Cinzel")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`pins-${suffix}@example.com`)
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
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(workspace)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/, { timeout: 15_000 })
}

const LINK_URL = "https://httpwg.org/specs/rfc9110.html"

/**
 * The fixture description: a long wrapping paragraph, an inline code span
 * plus a link, and a task list with one open and one done item. Written as
 * plain Markdown in the composer's `Descrição` textarea.
 */
const DESCRIPTION = [
  "Assets fingerprintados são imutáveis por versão, comprimir uma vez, no nível máximo, em vez de a cada request, e servir a variante certa com os headers de codificação",
  "",
  "Ver o `deploy` e a [referência](https://httpwg.org/specs/rfc9110.html) do protocolo",
  "",
  "- [ ] Gerar .br (q11) e .gz (q9) no deploy para assets fingerprintados, comprimir uma vez no build e reaproveitar a variante nos caminhos de pacote e de disco",
  "- [x] Reaproveitar .br / .gz já produzidos pelo build do framework em vez de recalcular no edge a cada request",
].join("\n")

async function createIssueWithDescription(
  page: Page,
  title: string,
  description: string,
) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const dialog = page.getByRole("dialog", { name: "Nova issue" })
  await dialog.getByRole("textbox", { name: "Título" }).fill(title)
  await dialog.getByRole("textbox", { name: "Descrição" }).fill(description)
  await dialog.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** The editor description host once Tiptap has mounted into it. */
function editorHost(page: Page) {
  return page
    .getByTestId("issue-description")
    .locator('[contenteditable="true"]')
}

/** Waits for the page to hydrate and the description editor to mount. */
async function waitEditor(page: Page) {
  await page.locator("html[data-hydrated]").waitFor()
  await editorHost(page).waitFor({ state: "visible", timeout: 15_000 })
}

test("issue pins: checklist aligned and wrapped, states persisted, outline cancel", async ({
  page,
}) => {
  test.setTimeout(240_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))

  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Pins ${suffix}`)
  await createIssueWithDescription(page, `Pins visuais ${suffix}`, DESCRIPTION)

  const editor = editorHost(page)
  await waitEditor(page)

  await test.step("editor: checkbox on the first line, no bullet, wrapped", async () => {
    const list = editor.locator("ul").first()
    await expect(list.locator("li")).toHaveCount(2)
    const li1 = list.locator("li").first()
    const li2 = list.locator("li").nth(1)
    // The item is a flex row (checkbox + text block), not a list item with
    // its own marker: a marker here would be the duplicated bullet.
    await expect(li1).toHaveCSS("display", "flex")
    await expect(li1).toHaveCSS("list-style-type", "none")
    // No extra indent: the task list itself carries no padding-left.
    await expect(list).toHaveCSS("padding-left", "0px")

    // The saved Markdown comes back with its states in the mounted editor.
    const cb1 = li1.locator('input[type="checkbox"]')
    const cb2 = li2.locator('input[type="checkbox"]')
    await expect(cb1).not.toBeChecked()
    await expect(cb2).toBeChecked()
    await expect(li1).toContainText("Gerar .br (q11)")
    await expect(li2).toContainText("Reaproveitar .br")

    // The 16px checkbox centers on the first ~20px line: tops differ by at
    // most a few px, and the 8px flex gap separates the text.
    const cbBox = await cb1.boundingBox()
    const p1Box = await li1.locator("p").first().boundingBox()
    if (!cbBox || !p1Box)
      throw new Error("task item checkbox or text box not measurable")
    expect(Math.abs(cbBox.y - p1Box.y)).toBeLessThanOrEqual(5)
    expect(p1Box.x - (cbBox.x + cbBox.width)).toBeGreaterThanOrEqual(6)
    expect(p1Box.x - (cbBox.x + cbBox.width)).toBeLessThanOrEqual(10)

    // The long items wrap inside the column instead of overflowing.
    const p1Line = await li1.locator("p").first().boundingBox()
    const p2Line = await li2.locator("p").first().boundingBox()
    if (!p1Line || !p2Line) throw new Error("task item text box not measurable")
    const lineHeight = 14 * 1.45 // text-sm working size; leading at least 1.45
    expect(p1Line.height).toBeGreaterThanOrEqual(2 * lineHeight - 2)
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)

    // The inline code span and the http(s) link survived the round trip.
    await expect(editor).toContainText("Assets fingerprintados são imutáveis")
    await expect(editor.locator("code").first()).toContainText("deploy")
    await expect(editor.locator(`a[href="${LINK_URL}"]`)).toContainText(
      "referência",
    )
  })

  await test.step("screenshots (light and dark, 1440x900)", async () => {
    await page.screenshot({
      path: test.info().outputPath("tasklist-light-1440.png"),
    })
    await page.evaluate(() => document.documentElement.classList.add("dark"))
    await page.screenshot({
      path: test.info().outputPath("tasklist-dark-1440.png"),
    })
    await page.evaluate(() => document.documentElement.classList.remove("dark"))
  })

  const save = page.getByRole("button", { name: "Salvar descrição" })

  await test.step("keyboard check + save + reload: editor keeps both states", async () => {
    const list = editor.locator("ul").first()
    const cb1 = list.locator("li").first().locator('input[type="checkbox"]')
    await cb1.focus()
    await page.keyboard.press("Space")
    await expect(cb1).toBeChecked()
    await save.click()
    await expect(save).toBeHidden()
    await page.goto(page.url())
    await waitEditor(page)
    const list2 = editor.locator("ul").first()
    await expect(
      list2.locator("li").first().locator('input[type="checkbox"]'),
    ).toBeChecked()
    await expect(
      list2.locator("li").nth(1).locator('input[type="checkbox"]'),
    ).toBeChecked()
    await expect(editor).toContainText("Gerar .br (q11)")
    await expect(editor.locator("code").first()).toContainText("deploy")
    await expect(editor.locator(`a[href="${LINK_URL}"]`)).toBeVisible()
  })

  await test.step("keyboard uncheck: the checked/unchecked mix survives", async () => {
    const list = editor.locator("ul").first()
    const cb1 = list.locator("li").first().locator('input[type="checkbox"]')
    await cb1.focus()
    await page.keyboard.press("Space")
    await expect(cb1).not.toBeChecked()
    await save.click()
    await expect(save).toBeHidden()
    await page.goto(page.url())
    await waitEditor(page)
    const list2 = editor.locator("ul").first()
    await expect(
      list2.locator("li").first().locator('input[type="checkbox"]'),
    ).not.toBeChecked()
    await expect(
      list2.locator("li").nth(1).locator('input[type="checkbox"]'),
    ).toBeChecked()
  })

  await test.step("cancel discards the pending edit and is outlined", async () => {
    const lastItem = editor.locator("ul").first().locator("li").nth(1)
    await lastItem.locator("p").click()
    await page.keyboard.press("End")
    await page.keyboard.type(" mudança extra")
    const cancel = page.getByRole("button", { name: "Cancelar", exact: true })
    await expect(cancel).toBeVisible()
    // Outline, not ghost: a real 1px border color, not the transparent one
    // the button base carries for borderless variants.
    const border = await cancel.evaluate((el) => {
      const style = getComputedStyle(el)
      return { color: style.borderTopColor, width: style.borderTopWidth }
    })
    expect(border.width).toBe("1px")
    expect(border.color).not.toBe("rgba(0, 0, 0, 0)")
    await cancel.click()
    await expect(cancel).toBeHidden()
    await expect(editor).not.toContainText("mudança extra")
    await expect(editor).toContainText("Gerar .br (q11)")
  })

  const failures = consoleErrors.filter((text) =>
    /hydration|key miss|Uncaught/i.test(text),
  )
  expect(failures).toEqual([])
})

test("issue pins: 16px padding on the content and properties columns", async ({
  page,
}) => {
  test.setTimeout(240_000)
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Pins pad ${suffix}`)
  await createIssueWithDescription(
    page,
    `Pins de padding ${suffix}`,
    DESCRIPTION,
  )
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByTestId("issue-properties")).toBeVisible()
  await expect(page.locator("#issue-detail-title")).toBeVisible()

  const paddings = () =>
    page.evaluate(() => {
      const pick = (el: Element | null) => {
        if (!el) return null
        const style = getComputedStyle(el)
        return [
          style.paddingTop,
          style.paddingRight,
          style.paddingBottom,
          style.paddingLeft,
        ] as [string, string, string, string]
      }
      return {
        aside: pick(
          document.querySelector("[data-testid='issue-properties']")
            ?.parentElement ?? null,
        ),
        content: pick(
          document.getElementById("issue-detail-title")?.parentElement ?? null,
        ),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })

  const combinations = [
    { dark: false, height: 900, name: "light-1440", width: 1440 },
    { dark: false, height: 844, name: "light-390", width: 390 },
    { dark: true, height: 900, name: "dark-1440", width: 1440 },
    { dark: true, height: 844, name: "dark-390", width: 390 },
  ]
  for (const combination of combinations) {
    await test.step(`${combination.name}`, async () => {
      await page.setViewportSize({
        height: combination.height,
        width: combination.width,
      })
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        combination.dark,
      )
      const r = await paddings()
      expect(r.aside).toEqual(["16px", "16px", "16px", "16px"])
      expect(r.content).toEqual(["16px", "16px", "16px", "16px"])
      expect(r.overflow).toBeLessThanOrEqual(0)
      await page.screenshot({
        path: test.info().outputPath(`padding-${combination.name}.png`),
      })
    })
  }
})
