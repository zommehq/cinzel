import { createClient } from "@libsql/client"
import { expect, type Page, test } from "@playwright/test"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

/**
 * The editor's Mod-Enter binding resolves through the ProseMirror keymap,
 * which maps `Mod` to `Meta` on a Mac browser and `Control` elsewhere —
 * decided from `navigator.platform`, not from the host OS the test runner
 * sees. Headless Chromium here reports `Win32`, so Mod resolves to Control.
 */
async function modKey(page: Page) {
  return page.evaluate(() =>
    /Mac|iP(hone|[oa]d)/.test(navigator.platform) ? "Meta" : "Control",
  )
}

async function signUpWithWorkspace(page: Page, workspace: string) {
  const suffix = uniqueSuffix()
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Teste Cinzel")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`rich-${suffix}@example.com`)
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

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/**
 * Select the current line with a keyboard gesture. The selection is applied
 * by the browser and adopted into the editor state, so this is used only in
 * a position where the next action tolerates the selection (a bubble-menu
 * click, which re-checks the live selection) — never immediately before a
 * raw `Enter`, which would delete a still-pending non-empty selection.
 */
test("rich editor: description with bubble+slash, comment with Mod+Enter", async ({
  page,
}) => {
  test.setTimeout(120_000)
  // Hydration problems surface in the console, not the dev log: fail the run
  // if Solid reports a key miss or a page error anywhere in this journey.
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Rich ${suffix}`)
  await createIssue(page, `Issue rich ${suffix}`)

  // --- Description (document variant) ---------------------------------
  // The box starts as the static Markdown view; after hydration the editor
  // mounts into the same box, exposing the contenteditable host.
  const description = page.locator("#issue-detail-description")
  await expect(description).toBeVisible({ timeout: 15_000 })
  // The editor host only becomes visible once the async tiptap import
  // resolves; a click during the static-view window never lands in a
  // contenteditable, so wait for the mounted host first.
  await description.waitFor({ state: "visible" })
  await description.click()
  await page.keyboard.type("Plano do projeto")

  // New line: the selection is collapsed here, so the raw Enter only opens a
  // paragraph — it never deletes content.
  await page.keyboard.press("Enter")

  // The `/` slash menu on the new line: "lista" matches the bullet list
  // first. The commit Enter is intercepted by the Suggestion plugin (its
  // `onKeyDown` returns `true`), so the default newline is suppressed and
  // the trigger range is replaced by the block.
  await page.keyboard.type("/lista")
  const slash = page.locator('[data-slot="rich-editor-slash"]')
  await expect(slash).toBeVisible()
  const firstSlashItem = slash
    .locator('[data-slot="rich-editor-slash-item"]')
    .first()
  await expect(firstSlashItem).toHaveText("Lista")
  await page.keyboard.press("Enter")
  await expect(slash).toBeHidden()
  await page.keyboard.type("primeiro item")
  await expect(description.locator("ul li")).toHaveText("primeiro item")

  // Bold the first line from the bubble menu: move up to it, select the
  // line, and apply the mark. This is the last editor gesture before saving,
  // so the (browser-applied) line selection is never followed by a raw Enter.
  // A triple click selects the paragraph through ProseMirror's own mouse
  // handling; synthetic Home/Shift+End can leave its selection anchored at
  // the previous caret (the list item) and bold both lines.
  await description.locator("p").first().click({ clickCount: 3 })
  const bubble = page.locator('[data-slot="rich-editor-bubble"]')
  await expect(bubble).toBeVisible()
  await bubble.getByLabel("Negrito").click()
  await expect(description.locator("strong")).toHaveText("Plano do projeto")
  // The first line survived the slash flow intact.
  await expect(description.locator("ul li")).toHaveText("primeiro item")

  // Save through the existing dirty-state button, then reload: the read view
  // renders exactly what the editor produced.
  const saveDescription = page.getByRole("button", {
    name: "Salvar descrição",
  })
  await saveDescription.click()
  // The button only shows while the description is dirty: gone means saved.
  await expect(saveDescription).toBeHidden()
  await gotoHydrated(page, page.url())
  await expect(description).toBeVisible({ timeout: 15_000 })
  await expect(description.locator("strong")).toHaveText("Plano do projeto")
  await expect(description.locator("ul li")).toHaveText("primeiro item")

  // --- Comment (compact variant): bold button + Mod+Enter --------------
  const composer = page.locator("#issue-detail-comment")
  await expect(composer).toBeVisible()
  const composerWrapper = page
    .locator('[data-slot="rich-editor"]')
    .filter({ has: composer })
  // `.fill()` is unreliable on a ProseMirror contenteditable (it bypasses
  // the input pipeline and inherits surrounding marks), so type through the
  // keyboard instead — every character goes through ProseMirror's beforeinput.
  await composer.click()
  await page.keyboard.type("Comentário em destaque")
  // Select the line and bold it from the compact toolbar (the toolbar is
  // static, not the floating bubble). The submit below does not depend on
  // the selection — `onSubmit` reads the editor's Markdown, not the range.
  await composer.locator("p").first().click({ clickCount: 3 })
  await composerWrapper.getByLabel("Negrito").click()
  // A click re-acquires DOM focus on the editor before the keyboard submit;
  // the ProseMirror keymap only fires on the focused contenteditable.
  await composer.click()
  await page.keyboard.press(`${await modKey(page)}+Enter`)

  const commentBody = page
    .getByTestId(/comment-body-/)
    .filter({ hasText: "Comentário em destaque" })
  await expect(commentBody).toBeVisible()
  await expect(commentBody.locator("strong")).toHaveText(
    "Comentário em destaque",
  )
  // The composer clears after submit.
  await expect(composer).not.toHaveText("Comentário em destaque")

  // --- Edit that comment: inline rich editor, save, reload -------------
  await page.getByRole("button", { name: "Ações do comentário" }).click()
  await page.getByRole("menuitem", { name: "Editar" }).click()
  const editBox = page.getByRole("textbox", { name: "Editar" })
  await expect(editBox).toBeVisible()
  // Type the replacement through the keyboard. The markdown-bold round trip
  // is already covered by the description and composer steps above; here the
  // focus is that the inline editor writes through and the row is tagged
  // «(editado)».
  await editBox.click()
  await page.keyboard.type("texto editado")
  await page.getByRole("button", { name: "Salvar", exact: true }).click()

  const edited = page
    .getByTestId(/comment-body-/)
    .filter({ hasText: "texto editado" })
  await expect(edited).toBeVisible()
  await expect(page.getByText("(editado)")).toBeVisible()

  // The edit survives a reload: it is saved server-side, not local.
  await gotoHydrated(page, page.url())
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: "texto editado" }),
  ).toBeVisible()

  expect(consoleErrors.filter((text) => /hydration/i.test(text))).toEqual([])
})

/**
 * The editor/renderer fidelity gates added after the first review:
 * tables survive load/save (P1), pasted links obey the http(s) rule (P2),
 * typed literal punctuation renders literally after save (P2), and quotes
 * hold paragraphs only (P2). A fresh issue is seeded with a table through
 * a direct SQL update so the survival proof is about the round trip, not
 * about how the table was created.
 */
test("rich editor: tables, link paste rule, escapes and quote restriction", async ({
  page,
}) => {
  test.setTimeout(180_000)
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Rich2 ${suffix}`)
  await createIssue(page, `Issue rich2 ${suffix}`)

  const description = page.locator("#issue-detail-description")
  await expect(description).toBeVisible({ timeout: 15_000 })

  /**
   * Place the caret at the end of the document deterministically: a
   * programmatic collapsed `Range` at the end of the last text node,
   * applied through the Selection API and adopted by ProseMirror's
   * `selectionchange` tracking. No synthetic click (whose hit point is not
   * a reliable caret position in a fresh host) and no key sweep (a
   * dropped synthetic key under load left the caret where the click put
   * it — the flake this step had). The DOM check runs once and throws on
   * failure: a deterministic guard, not a retry.
   */
  const focusEndOfDoc = async () => {
    await description.waitFor({ state: "visible" })
    const atEnd = await page.evaluate(() => {
      // `#issue-detail-description` is the contenteditable host itself (the
      // wrapper hides it until the editor is ready, so visibility is the
      // readiness gate).
      const host = document.querySelector<HTMLElement>(
        "#issue-detail-description",
      )
      if (!host) return false
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
      let last: Text | null = null
      let node = walker.nextNode()
      while (node) {
        last = node as Text
        node = walker.nextNode()
      }
      if (!last) return false
      const range = document.createRange()
      range.setStart(last, last.length)
      range.collapse(true)
      const sel = window.getSelection()
      if (!sel) return false
      sel.removeAllRanges()
      sel.addRange(range)
      host.focus()
      const live = window.getSelection()
      return (
        live !== null &&
        live.rangeCount === 1 &&
        live.anchorNode === last &&
        live.anchorOffset === last.length
      )
    })
    if (!atEnd) {
      throw new Error("caret could not be placed at the end of the description")
    }
  }

  // --- Table survival (P1) ---------------------------------------------
  // Seed the saved description with a table around plain paragraphs: an
  // escaped pipe in a cell and an inline code mark exercise both the import
  // side (editor loads it) and the serializer side (save keeps it).
  const issueId = page.url().split("/").filter(Boolean).pop()
  if (!issueId) throw new Error("issue id not found in the url")
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  await db.execute({
    sql: "UPDATE issue SET description = ? WHERE id = ?",
    args: [
      "Antes da tabela.\n\n| Chave | Valor |\n| --- | --- |\n| A | `a\\|b` |\n\nDepois da tabela.",
      issueId,
    ],
  })

  await gotoHydrated(page, page.url())
  await expect(description).toBeVisible({ timeout: 15_000 })
  // Read view: the renderer parsed the table.
  await expect(description.locator("table")).toBeVisible()
  await expect(description.locator("th")).toHaveText(["Chave", "Valor"])
  await expect(description.locator("td code")).toHaveText("a|b")

  // Editor: mounting must keep the table in the document (the P1 loss).
  await description.waitFor({ state: "visible" })
  await description.click()
  const editorTable = description.locator("table")
  await expect(editorTable).toBeVisible({ timeout: 15_000 })
  await expect(editorTable.locator("th")).toHaveText(["Chave", "Valor"])
  await expect(editorTable.locator("td code")).toHaveText("a|b")
  const rowCount = () => editorTable.locator("tr").count()
  expect(await rowCount()).toBe(2)

  // Enter inside a cell must not split it: the cell contract is one
  // paragraph, and a second line would serialize to a literal `<br>`.
  await editorTable.locator("td").first().click()
  await page.keyboard.press("Enter")
  expect(await rowCount()).toBe(2)
  await expect(editorTable.locator("br")).toHaveCount(0)
  // The cell still accepts text.
  await page.keyboard.type("Zz")
  await expect(editorTable.locator("td").first()).toContainText("Zz")
  await expect(editorTable.locator("td").first()).toContainText("A")

  // Save and reload: the table must survive the editor's serializer.
  const saveDescription = page.getByRole("button", {
    name: "Salvar descrição",
  })
  await saveDescription.click()
  await expect(saveDescription).toBeHidden()
  await gotoHydrated(page, page.url())
  await expect(description).toBeVisible({ timeout: 15_000 })
  await expect(description.locator("table")).toBeVisible()
  await expect(description.locator("th")).toHaveText(["Chave", "Valor"])
  await expect(description.locator("td code")).toHaveText("a|b")
  await expect(description.locator("td").first()).toContainText("Zz")

  // --- Paste link rule (P2): ftp stays plain, https is kept --------------
  // Each phase below starts from a known single-paragraph description so
  // the caret position after `click` is deterministic: `End` puts it at
  // the end of the line, and `Enter` opens a fresh paragraph after it.
  const setDescription = (markdown: string) =>
    db
      .execute({
        sql: "UPDATE issue SET description = ? WHERE id = ?",
        args: [markdown, issueId],
      })
      .then(() => gotoHydrated(page, page.url()))

  await setDescription("Base.")
  await expect(description).toBeVisible({ timeout: 15_000 })
  await focusEndOfDoc()
  await page.keyboard.press("Enter")
  await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>(
      "#issue-detail-description",
    )
    if (!host) return
    const data = new DataTransfer()
    data.setData(
      "text/html",
      '<p><a href="ftp://exemplo.com">ftp</a> e <a href="https://ok.com">ok</a></p>',
    )
    data.setData("text/plain", "ftp e ok")
    host.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    )
  })
  // Editor: exactly one link — the https one; the ftp href is plain text.
  const links = description.locator("a")
  await expect(links).toHaveCount(1)
  await expect(links.first()).toHaveAttribute("href", "https://ok.com")
  await page.getByRole("button", { name: "Salvar descrição" }).click()
  await expect(
    page.getByRole("button", { name: "Salvar descrição" }),
  ).toBeHidden()
  await gotoHydrated(page, page.url())
  await expect(description).toBeVisible({ timeout: 15_000 })
  // Read view agrees: one https link and the ftp characters as text.
  await expect(description.locator("a")).toHaveCount(1)
  await expect(description.locator("a").first()).toHaveAttribute(
    "href",
    "https://ok.com",
  )
  await expect(description).toContainText("ftp")

  // --- Escapes (P2): typed literal asterisks render literally -----------
  await setDescription("Base.")
  await expect(description).toBeVisible({ timeout: 15_000 })
  await focusEndOfDoc()
  await page.keyboard.press("Enter")
  await page.keyboard.type("2 * 3 = 6")
  await page.getByRole("button", { name: "Salvar descrição" }).click()
  await expect(
    page.getByRole("button", { name: "Salvar descrição" }),
  ).toBeHidden()
  await gotoHydrated(page, page.url())
  await expect(description).toBeVisible({ timeout: 15_000 })
  await expect(description).toContainText("2 * 3 = 6")
  await expect(description).not.toContainText("\\*")

  // --- Quote restriction (P2): paragraphs only inside a quote -----------
  await setDescription("Base.")
  await expect(description).toBeVisible({ timeout: 15_000 })
  await focusEndOfDoc()
  await page.keyboard.press("Enter")
  // Create the quote from the slash menu (still available outside).
  await page.keyboard.type("/cita")
  const slash = page.locator('[data-slot="rich-editor-slash"]')
  await expect(slash).toBeVisible()
  await page.keyboard.press("Enter")
  await expect(slash).toBeHidden()
  await page.keyboard.type("citado")
  await expect(description.locator("blockquote p")).toHaveText("citado")
  // Inside the quote, a slash trigger must not open the menu.
  await page.keyboard.type("/tit")
  await page.waitForTimeout(500)
  await expect(slash).not.toBeVisible()
  // The bubble's heading toggles are disabled while selecting in the quote.
  await description.locator("blockquote p").first().click({ clickCount: 3 })
  const bubble = page.locator('[data-slot="rich-editor-bubble"]')
  await expect(bubble).toBeVisible()
  await expect(bubble.getByLabel("Título 1")).toBeDisabled()

  expect(consoleErrors.filter((text) => /hydration/i.test(text))).toEqual([])
})

test("rich editor: trashed while the bundle loads ends read-only", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `RichTrash ${suffix}`)
  // Hold the dynamic editor bundle at the route level so its import stays
  // pending while the issue is trashed: the editor must mount with the
  // *current* `disabled` value, not the setup-time snapshot. One shared
  // gate releases every matching request at once.
  let releaseBundle: (() => void) | undefined
  const bundleGate = new Promise<void>((resolve) => {
    releaseBundle = resolve
  })
  await page.route("**/rich-editor/tiptap.ts*", async (route) => {
    await bundleGate
    await route.continue()
  })
  await createIssue(page, `Issue lixo carga ${suffix}`)
  const issueId = page.url().split("/").pop()
  // Trash the issue while the detail's editor import is held. The confirm
  // leaves the detail back to the list.
  await page.getByTestId("issue-trash-start").click()
  await expect(page.getByTestId("issue-trash-panel")).toBeVisible()
  await page.getByTestId("issue-trash-confirm").click()
  await expect(page).toHaveURL(/\/issues$/)
  // Re-open the trashed detail while the bundle is still held: the editor
  // box stays in its static view until the import resolves.
  await gotoHydrated(page, `/issues/${issueId}`)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
  // Resolve the bundle: the editor mounts with the current (trashed)
  // state, so the ProseMirror host renders contenteditable="false".
  releaseBundle?.()
  const editorHost = page
    .getByTestId("issue-description")
    .locator("[contenteditable]")
  await expect(editorHost).toBeVisible({ timeout: 20_000 })
  await expect(editorHost).toHaveAttribute("contenteditable", "false")
  expect(consoleErrors.filter((text) => /hydration/i.test(text))).toEqual([])
})

test("rich editor: save in flight while the bundle loads disables the mount", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
    if (message.text().includes("mount-disabled-probe")) {
      console.log("[page-console]", message.text())
    }
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `RichSaving ${suffix}`)
  // Create the project before any route holds: the create form's own
  // editor must mount normally.
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page
    .getByRole("textbox", { name: "Nome" })
    .fill(`Projeto carga ${suffix}`)
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page.locator("#create-project-description").fill("Descrição inicial")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  const detailUrl = page.url()
  // Hold both the dynamic editor bundle and the in-flight save (the
  // server-function POST to the detail URL): while the save is pending,
  // `saving()` is the *current* `disabled` value and the editor must
  // mount with it, not with the setup-time snapshot (false). Each
  // concern gets its own gate so the window is deterministic.
  let releaseBundle: (() => void) | undefined
  const bundleGate = new Promise<void>((resolve) => {
    releaseBundle = resolve
  })
  let releaseSave: (() => void) | undefined
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve
  })
  await page.route("**/rich-editor/tiptap.ts*", async (route) => {
    await bundleGate
    await route.continue()
  })
  // TanStack Start server functions POST to /_serverFn/<id> (not the page
  // URL): holding that route keeps the save pending, so saving() stays the
  // live `disabled` value.
  await page.route("**/_serverFn/**", async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    await saveGate
    return route.continue()
  })
  // Fresh detail load: the editor import fires and is held.
  await gotoHydrated(page, detailUrl)
  // Start a save (name change, Enter blurs and submits) and hold its
  // response: the detail container exposes the live flag as data-saving.
  await page.locator("#project-name").fill(`Projeto carga ${suffix} B`)
  await page.locator("#project-name").press("Enter")
  await expect(page.locator("[data-project-detail]")).toHaveAttribute(
    "data-saving",
    "true",
  )
  const editorHost = page
    .getByTestId("project-description")
    .locator("[contenteditable]")
  // The held import keeps the editor unmounted: the wrapper carries no
  // data-ready flag (the host div renders hidden with a static-view
  // contenteditable attribute, so its presence is not the signal). A
  // short window — the module fetch takes well under it on this machine
  // — proves the gate still holds; without it the editor would already
  // have mounted and the scenario below would not hold.
  await page.waitForTimeout(1_500)
  await expect(
    page.getByTestId("project-description").locator("[data-ready]"),
  ).toHaveCount(0)
  // Resolve the bundle: the description editor mounts disabled.
  releaseBundle?.()
  await expect(editorHost).toBeVisible({ timeout: 20_000 })
  await expect(editorHost).toHaveAttribute("contenteditable", "false")
  // Let the held save finish: saving() clears and the post-mount effect
  // re-enables the editor.
  releaseSave?.()
  await expect(page.locator("[data-project-detail]")).toHaveAttribute(
    "data-saving",
    "false",
  )
  await expect(editorHost).toHaveAttribute("contenteditable", "true")
  expect(consoleErrors.filter((text) => /hydration/i.test(text))).toEqual([])
})
