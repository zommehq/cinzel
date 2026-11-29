import { writeFileSync } from "node:fs"
import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

/**
 * Documented tolerance for the empty-state centering check: the brief fixes
 * a small documented tolerance of <= 4px on each axis. CSS layout rounds
 * sub-pixel positions, and `boundingBox` reports the painted border box, so
 * the expected deviation is sub-pixel; 4px keeps the assertion tight without
 * accepting a visible offset.
 */
const TOLERANCE_PX = 4

type Box = { height: number; width: number; x: number; y: number }

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

/**
 * Sets the theme preference the app reads on mount (`cinzel.theme`), the
 * same mechanism the settings page uses. The caller then reloads the page so
 * `ThemeRoot` applies it; the value is set per case, never through an
 * accumulating `addInitScript`.
 */
async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate(
    (preferred) => window.localStorage.setItem("cinzel.theme", preferred),
    theme,
  )
}

/** Asserts the theme actually resolved on the HTML element. */
async function assertResolvedTheme(page: Page, theme: "light" | "dark") {
  const resolvedDark = await page.evaluate(() =>
    document.documentElement.classList.contains("dark"),
  )
  expect(
    resolvedDark,
    `resolved theme is ${resolvedDark ? "dark" : "light"}, expected ${theme}`,
  ).toBe(theme === "dark")
}

/**
 * Waits until the app's Noto Sans variable font (family "Noto Sans
 * Variable", `@fontsource-variable/noto-sans`, the preset's font) is really loaded before measuring or
 * screenshotting: fallback metrics change the painted block width.
 */
async function awaitAppFont(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.load('400 16px "Noto Sans Variable"')
    await document.fonts.ready
  })
  const faces = await page.evaluate(() =>
    [...document.fonts]
      .filter((face) =>
        face.family.replace(/\s+/g, "").toLowerCase().includes("notosans"),
      )
      .map((face) => `${face.status} ${face.family}`),
  )
  if (!faces.some((face) => face.startsWith("loaded "))) {
    throw new Error(`Noto Sans Variable font not loaded (faces: ${faces})`)
  }
  return faces
}

async function signUpWithWorkspace(page: Page, workspace: string) {
  const suffix = uniqueSuffix()
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Hyd Regress")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`hyd-${suffix}@example.com`)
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

/**
 * The visible empty-state block: the union of the painted boxes of its
 * illustration, title, description and action (the "block" the pin asks to
 * center). The `EmptyState` root is full width, so its own box would make the
 * horizontal check trivial; the inner slots are what is visible on screen.
 */
async function emptyBlockBox(page: Page): Promise<Box> {
  const selectors = [
    '[data-slot="empty-state-illustration"]',
    '[data-slot="empty-state-title"]',
    '[data-slot="empty-state-description"]',
    '[data-slot="empty-state-action"]',
  ]
  let max: Box | null = null
  for (const selector of selectors) {
    const locator = page.locator(selector)
    const count = await locator.count()
    for (let i = 0; i < count; i += 1) {
      const element = locator.nth(i)
      if (!(await element.isVisible())) continue
      const box = await element.boundingBox()
      if (!box) continue
      if (!max) {
        max = {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
        }
        continue
      }
      const right = Math.max(max.x + max.width, box.x + box.width)
      const bottom = Math.max(max.y + max.height, box.y + box.height)
      max = {
        x: Math.min(max.x, box.x),
        y: Math.min(max.y, box.y),
        width: right - Math.min(max.x, box.x),
        height: bottom - Math.min(max.y, box.y),
      }
    }
  }
  if (!max) throw new Error("Empty-state block was not found on the page")
  return max
}

/**
 * The area available below the page header: from the header's painted bottom
 * to the bottom of the panel (the `main` ancestor of the header), which is
 * the visible region of the page's scroll container.
 */
async function areaBelowHeader(page: Page) {
  const header = page.locator('[data-slot="page-header"]')
  const panel = header.locator("xpath=ancestor::main[1]")
  const [headerBox, panelBox] = await Promise.all([
    header.boundingBox(),
    panel.boundingBox(),
  ])
  if (!headerBox || !panelBox) throw new Error("Header or panel box missing")
  return {
    centerX: panelBox.x + panelBox.width / 2,
    centerY:
      (headerBox.y + headerBox.height + panelBox.y + panelBox.height) / 2,
    headerBox,
    panelBox,
  }
}

/** Horizontal overflow on the document and on the page's scroll container. */
async function horizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const documentOverflow = document.scrollingElement
      ? document.scrollingElement.scrollWidth >
        document.scrollingElement.clientWidth
      : false
    const anchor = document.querySelector('[data-slot="page-header"]')
    let scrollerOverflow = false
    let element = anchor?.parentElement
    while (element && element !== document.body) {
      const style = getComputedStyle(element)
      if (
        style.overflowX === "auto" ||
        style.overflowX === "scroll" ||
        style.overflow === "auto"
      ) {
        scrollerOverflow = element.scrollWidth > element.clientWidth
        break
      }
      element = element.parentElement
    }
    return { documentOverflow, scrollerOverflow }
  })
}

/** Presses Tab until the empty-state action is focused, or fails. */
async function tabUntil(page: Page) {
  const isFocused = () =>
    page.evaluate(() =>
      document.activeElement
        ? document.activeElement.closest('[data-slot="empty-state-action"]') !==
          null
        : false,
    )
  for (let stop = 0; stop < 80; stop += 1) {
    if (await isFocused()) return stop
    await page.keyboard.press("Tab")
  }
  throw new Error("Tab focus did not reach the target within 80 stops")
}

/**
 * Regression: the cycles empty-state `+` button (a `<Button>` with a
 * `PlusIcon`) used to miss hydration on a full page load of `/cycles`.
 *
 * Root cause: `EmptyState` read its `action`/`description` JSX props once in
 * `Show when={…}` and again in the body, so the child was built twice. On a
 * full page load (SSR + hydration) the second build's hydration keys did not
 * match the server-rendered keys, so the client created a detached subtree —
 * the button rendered without a working handler and Solid logged
 * `Hydration key miss`. `EmptyState` now resolves those props once through
 * `children()`, so server and client render the same first tree.
 *
 * This spec drives the failing full-page sequence (a fresh sign-up, then a
 * full `page.goto` to `/cycles`, which SSRs the empty state and hydrates it),
 * asserts that no hydration key miss was logged, and proves the button works
 * by clicking it and confirming it creates the cycle and opens its page.
 */
test("cycles empty-state + button hydrates on a full page load and works", async ({
  page,
}) => {
  const hydrationMisses: string[] = []
  page.on("console", (message) => {
    if (
      message.type() === "warning" &&
      /Hydration key miss/i.test(message.text())
    ) {
      hydrationMisses.push(message.text())
    }
  })

  await signUpWithWorkspace(page, `HydWS ${uniqueSuffix()}`)

  // The failing full page load: SSR renders the empty state, then the client
  // hydrates it. A key miss here detaches the `+` button subtree.
  await gotoHydrated(page, "/cycles")

  // The empty state is visible with its action button.
  await expect(page.getByText("Nenhum ciclo ainda")).toBeVisible()
  const emptyAction = page
    .locator('[data-slot="empty-state-action"]')
    .getByRole("button")
  await expect(emptyAction).toBeVisible()

  // The button is interactive (not a detached node): clicking it creates the
  // first cycle with the server-suggested dates and opens its page.
  await emptyAction.click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+\?team=/)
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible()
  // The created cycle's range is rendered on the detail page.
  await expect(page.getByTestId("cycle-range")).toBeVisible()
  // Checked last: the console events of the hydration have flushed by now.
  expect(hydrationMisses).toEqual([])
})

/**
 * Visual pin (capture 232243e4 / pin cefca822): the empty-state block
 * (illustration, copy, CTA) must be centered horizontally and vertically in
 * the space below the page header, in light and dark themes and at desktop
 * (1440x900) and mobile (390x844) sizes, without horizontal scroll. The CTA
 * must stay fully visible on a short viewport.
 */
test("cycles empty-state block is centered in the area below the header", async ({
  page,
}, testInfo) => {
  await signUpWithWorkspace(page, `PinWS ${uniqueSuffix()}`)

  const viewports = [
    { height: 900, label: "1440x900", width: 1440 },
    { height: 844, label: "390x844", width: 390 },
  ]
  const themes: ("light" | "dark")[] = ["light", "dark"]
  const lines: string[] = []
  for (const viewport of viewports) {
    await page.setViewportSize({
      height: viewport.height,
      width: viewport.width,
    })
    for (const theme of themes) {
      // Explicit theme per case: set the preference, then a full page load
      // applies it (`ThemeRoot` reads it on mount). No `addInitScript`
      // accumulation: the previous case's script cannot leak into this one.
      await setTheme(page, theme)
      // Full page load per theme/width: SSR renders the empty state and the
      // client hydrates it, so the measured geometry is the painted one.
      await gotoHydrated(page, "/cycles")
      await assertResolvedTheme(page, theme)
      await expect(page.getByText("Nenhum ciclo ainda")).toBeVisible()
      const fonts = await awaitAppFont(page)

      const block = await emptyBlockBox(page)
      const area = await areaBelowHeader(page)
      const dx = block.x + block.width / 2 - area.centerX
      const dy = block.y + block.height / 2 - area.centerY
      lines.push(
        `${viewport.label} ${theme}: dx=${dx.toFixed(2)} dy=${dy.toFixed(2)} ` +
          `block=${Math.round(block.width)}x${Math.round(block.height)} ` +
          `area=(${(area.headerBox.y + area.headerBox.height).toFixed(1)}..${(area.panelBox.y + area.panelBox.height).toFixed(1)}) ` +
          `fonts=[${fonts.join(", ")}]`,
      )
      expect(
        Math.abs(dx),
        `${viewport.label} ${theme}: block is ${dx.toFixed(2)}px off the ` +
          `horizontal center of the area below the header`,
      ).toBeLessThanOrEqual(TOLERANCE_PX)
      expect(
        Math.abs(dy),
        `${viewport.label} ${theme}: block is ${dy.toFixed(2)}px off the ` +
          `vertical center of the area below the header`,
      ).toBeLessThanOrEqual(TOLERANCE_PX)

      const overflow = await horizontalOverflow(page)
      expect(
        overflow.documentOverflow,
        "document has horizontal overflow",
      ).toBe(false)
      expect(
        overflow.scrollerOverflow,
        "the page scroll container has horizontal overflow",
      ).toBe(false)

      // The whole block fits the viewport horizontally (no cut CTA/copy at
      // mobile width).
      expect(block.x).toBeGreaterThanOrEqual(0)
      expect(block.x + block.width).toBeLessThanOrEqual(viewport.width)

      const shotPath = testInfo.outputPath(
        `cycles-empty-${viewport.label}-${theme}.png`,
      )
      await page.screenshot({ path: shotPath })
      await testInfo.attach(`screenshot-${viewport.label}-${theme}`, {
        contentType: "image/png",
        path: shotPath,
      })
    }
  }

  // Short viewport, explicitly light: the CTA stays fully visible and is
  // not clipped.
  await setTheme(page, "light")
  await page.setViewportSize({ height: 420, width: 1440 })
  await gotoHydrated(page, "/cycles")
  await assertResolvedTheme(page, "light")
  await awaitAppFont(page)
  const cta = page
    .locator('[data-slot="empty-state-action"]')
    .getByRole("button")
  await expect(cta).toBeVisible()
  const ctaBox = await cta.boundingBox()
  expect(ctaBox, "CTA box missing on the short viewport").not.toBeNull()
  if (ctaBox) {
    lines.push(
      `1440x420 light: cta top=${ctaBox.y.toFixed(2)} bottom=${(ctaBox.y + ctaBox.height).toFixed(2)} viewport=420`,
    )
    expect(ctaBox.y, "CTA is above the short viewport").toBeGreaterThanOrEqual(
      0,
    )
    expect(
      ctaBox.y + ctaBox.height,
      "CTA is clipped below the short viewport",
    ).toBeLessThanOrEqual(420)
    const shotPath = testInfo.outputPath("cycles-empty-1440x420-light.png")
    await page.screenshot({ path: shotPath })
    await testInfo.attach("screenshot-1440x420-light", {
      contentType: "image/png",
      path: shotPath,
    })
  }

  // Written once, in this test's own output dir: never overwrites evidence
  // from other runs/workers, and does not depend on a pre-created dir.
  const measurements = `${lines.join("\n")}\n`
  writeFileSync(testInfo.outputPath("measurements.txt"), measurements)
  await testInfo.attach("measurements", {
    body: measurements,
    contentType: "text/plain",
  })
})

/**
 * Keyboard path: from a full page load the empty-state CTA is reachable with
 * Tab (it is not a detached node) and Enter activates it, creating the cycle;
 * returning to `/cycles` shows the normal list with the created cycle.
 */
test("cycles empty-state CTA is reachable by keyboard and the list returns", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ height: 900, width: 1440 })
  await signUpWithWorkspace(page, `KbdWS ${uniqueSuffix()}`)
  await gotoHydrated(page, "/cycles")
  await expect(page.getByText("Nenhum ciclo ainda")).toBeVisible()

  await tabUntil(page)
  const focused = await page.evaluate(() => {
    const element = document.activeElement
    if (!element) return null
    const button = element.closest('[data-slot="empty-state-action"]')
    return {
      tag: element.tagName,
      inAction: Boolean(button),
    }
  })
  expect(focused?.inAction, "Tab did not focus the empty-state action").toBe(
    true,
  )

  // Enter on the focused button creates the cycle with the suggested dates.
  await page.keyboard.press("Enter")
  await page.waitForURL(/\/cycles\/[0-9a-f-]+\?team=/)
  const url = page.url()
  expect(url).toMatch(/\/cycles\/[0-9a-f-]+\?team=/)
  const cycleId = url.match(/\/cycles\/([0-9a-f-]+)/)?.[1]
  expect(cycleId, "created cycle id missing from the URL").toBeTruthy()
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible()

  // Returning to the index shows the normal list with the created cycle.
  await gotoHydrated(page, "/cycles")
  await expect(page.getByTestId("cycle-timeline")).toBeVisible()
  await expect(page.locator(`[data-cycle-row="${cycleId}"]`)).toBeVisible()
  await expect(page.getByText("Nenhum ciclo ainda")).toHaveCount(0)

  // List state: no horizontal cut/overflow.
  const listOverflow = await horizontalOverflow(page)
  expect(listOverflow.documentOverflow, "list: document overflow").toBe(false)
  expect(listOverflow.scrollerOverflow, "list: scroller overflow").toBe(false)
  const listShot = testInfo.outputPath("cycles-list-after-keyboard.png")
  await page.screenshot({ path: listShot })
  await testInfo.attach("screenshot-cycles-list-after-keyboard", {
    contentType: "image/png",
    path: listShot,
  })

  // Open create form over the list: no horizontal cut/overflow.
  await page.getByRole("button", { name: "Novo ciclo" }).click()
  const createForm = page.getByTestId("cycle-create-form")
  await expect(createForm).toBeVisible()
  await expect(
    createForm.getByRole("button", { name: "Cancelar" }),
  ).toBeVisible()
  const formOverflow = await horizontalOverflow(page)
  expect(formOverflow.documentOverflow, "form: document overflow").toBe(false)
  expect(formOverflow.scrollerOverflow, "form: scroller overflow").toBe(false)
  const formShot = testInfo.outputPath("cycles-form-over-list.png")
  await page.screenshot({ path: formShot })
  await testInfo.attach("screenshot-cycles-form-over-list", {
    contentType: "image/png",
    path: formShot,
  })
})
