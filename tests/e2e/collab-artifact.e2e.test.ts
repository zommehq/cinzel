// DJA-515 S4 · acceptance: two accounts editing one collaborative Markdown
// document (room `artifact:<id>`, shared `Y.Text` under root `markdown`).
//
// Oracles this spec owns (each names the regression it kills):
// - S5  checkpoint text oracle: typed markers must reach `artifact.bodyMarkdown`
//   during the session. Killed by: a checkpoint that loses text or stays in
//   memory only (the body never changes before the room closes).
// - S5  version-stability oracle: the version count stays at the creation
//   version while checkpoints land. Killed by: history written per keystroke
//   or per checkpoint (count grows before the session ends).
// - S5  untouched-syntax oracle: the seeded CRLF pair between the two context
//   lines, the heading and the footer survive both overlaid edits byte-intact.
//   Killed by: a first edit that replaces the whole body from the LF-normalized
//   textarea draft (the untouched `\r\n` and the untouched lines get rewritten).
// - S4  live-merge oracle: each marker shows in the other account's textarea
//   with no reload. Killed by: the second session receiving its own document.
// - S7/S8 single-version oracle: closing the room bumps `currentVersion` by
//   exactly one, with one human-authored `artifact_version` whose snapshot is
//   byte-equal to the canonical body. Killed by: finalize duplicating the
//   version, or stamping it with a non-human actor.
import { type Client, createClient } from "@libsql/client"
import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"
import { chooseOption } from "./helpers/select"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { exact: true, name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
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
}

async function createWorkspace(page: Page, name: string) {
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/[^/]+\/issues$/)
}

async function inviteMember(page: Page, email: string) {
  await gotoHydrated(page, "/settings/members")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(email)
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
}

/**
 * The signed app→hub bridge only exists with the pair `scripts/e2e.ts` mints
 * in live-RPC mode; outside it this scenario has no bridge to prove and skips
 * (the ordinary scenario below keeps running on any collaboration run).
 */
function requireLiveRpcMode() {
  test.skip(
    process.env.E2E_COLLAB_LIVE_RPC !== "1",
    "run this scenario through scripts/e2e.ts with E2E_COLLAB_LIVE_RPC=1",
  )
}

async function issueArtifactKey(page: Page) {
  await gotoHydrated(page, "/settings/api-keys")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  await panel.getByRole("textbox", { name: "Nome" }).fill("Colaboração E2E")
  await panel.getByRole("checkbox", { name: "Ler documentos" }).check()
  await panel
    .getByRole("checkbox", { name: "Criar e editar documentos" })
    .check()
  await chooseOption(
    panel.getByRole("combobox", { name: "Expira em" }),
    "30 dias",
  )
  await panel.getByRole("button", { name: "Criar chave" }).click()
  const secret = page.getByTestId("api-key-secret")
  await expect(secret).toBeVisible()
  return secret.inputValue()
}

async function callArtifactTool(
  page: Page,
  key: string,
  name: string,
  args: Record<string, unknown>,
) {
  const origin = new URL(page.url()).origin
  const response = await page.request.post(`${origin}/mcp`, {
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
      origin,
    },
  })
  expect(response.status()).toBe(200)
  const text = await response.text()
  const frame = text.split("\n").find((line) => line.startsWith("data:"))
  const { result, error } = JSON.parse(frame ? frame.slice(5) : text)
  expect(error).toBeUndefined()
  return result
}

async function createDocument(page: Page, title: string): Promise<string> {
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const dialog = page.getByRole("dialog", { name: "Novo documento" })
  await dialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  await dialog.getByRole("textbox", { name: "Título" }).fill(title)
  await dialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  return new URL(page.url()).pathname
}

function editor(page: Page) {
  return page.getByTestId("artifact-body")
}

function collabBody(page: Page) {
  return page.getByTestId("collab-artifact-body")
}

function collabStatus(page: Page) {
  return page.getByTestId("collab-status")
}

/** Enters live editing and waits for the room to be ready and offer no manual save. */
async function startLive(client: Page) {
  await client
    .getByTestId("artifact-editor")
    .getByRole("button", { name: "Editar", exact: true })
    .click()
  await expect(collabBody(client)).toBeVisible()
  await expect(collabStatus(client)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })
  // Live mode offers no manual save (the hub owns persistence).
  await expect(
    client
      .getByTestId("artifact-editor")
      .getByRole("button", { name: "Salvar", exact: true }),
  ).toHaveCount(0)
}

/** The live textarea's real value (a textarea's textContent is not its value). */
async function editorValue(page: Page) {
  return editor(page).evaluate(
    (element) => (element as HTMLTextAreaElement).value,
  )
}

/** Puts the caret at one end through the DOM, never through pixel clicks. */
async function focusCaret(target: Locator, position: "start" | "end") {
  await target.evaluate((element, at) => {
    const textarea = element as HTMLTextAreaElement
    textarea.focus()
    const index = at === "start" ? 0 : textarea.value.length
    textarea.setSelectionRange(index, index)
  }, position)
}

interface MemberRow {
  role: string
  userId: string
  workspaceId: string
}

async function memberRow(client: Client, email: string): Promise<MemberRow> {
  const rows = await client.execute({
    sql: "SELECT userId, workspaceId, role FROM workspace_membership WHERE email = ?",
    args: [email],
  })
  const row = rows.rows[0]
  if (
    !row ||
    typeof row.userId !== "string" ||
    typeof row.workspaceId !== "string" ||
    typeof row.role !== "string"
  )
    throw new Error(`Membership missing for ${email.split("@")[0]}`)
  return { role: row.role, userId: row.userId, workspaceId: row.workspaceId }
}

/** Seeds the canonical body byte-exact (CRLF included) before any browser opens the room. */
async function seedBody(
  client: Client,
  artifactId: string,
  workspaceId: string,
  body: string,
) {
  const updated = await client.execute({
    sql: "UPDATE artifact SET bodyMarkdown = ? WHERE id = ? AND workspaceId = ?",
    args: [body, artifactId, workspaceId],
  })
  expect(updated.rowsAffected).toBe(1)
  const persisted = await client.execute({
    sql: "SELECT bodyMarkdown FROM artifact WHERE id = ?",
    args: [artifactId],
  })
  expect(persisted.rows[0]?.bodyMarkdown).toBe(body)
}

async function artifactRow(client: Client, artifactId: string) {
  const rows = await client.execute({
    sql: "SELECT bodyMarkdown, currentVersion FROM artifact WHERE id = ?",
    args: [artifactId],
  })
  const row = rows.rows[0]
  if (
    !row ||
    typeof row.bodyMarkdown !== "string" ||
    typeof row.currentVersion !== "number"
  )
    throw new Error("Artifact row missing or unreadable")
  return row
}

async function versionRows(client: Client, artifactId: string) {
  const rows = await client.execute({
    sql: `SELECT version, actorKind, actorUserId, bodyMarkdown
      FROM artifact_version WHERE artifactId = ? ORDER BY version`,
    args: [artifactId],
  })
  return rows.rows.map((row) => ({
    version: Number(row.version),
    actorKind: String(row.actorKind),
    actorUserId: String(row.actorUserId ?? ""),
    bodyMarkdown: String(row.bodyMarkdown),
  }))
}

function requireCollaboration() {
  test.skip(
    process.env.COLLAB_ENABLED !== "true",
    "run this scenario with COLLAB_ENABLED=true",
  )
}

test("dono e membro sobrepõem edições no corpo do documento e a sala fecha com uma versão humana", async ({
  browser,
  page,
}) => {
  requireCollaboration()
  test.setTimeout(180_000)
  const suffix = crypto.randomUUID()
  const memberEmail = uniqueEmail("bia-artifact")
  const anaEmail = uniqueEmail("ana-artifact")
  let memberContext: BrowserContext | undefined
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    // The app and hub can be using this file during fixture setup.
    await db.execute("PRAGMA busy_timeout = 10000")
    await activateAccount(page, "Ana", anaEmail)
    await createWorkspace(page, `Collab artifact ${suffix}`)
    await inviteMember(page, memberEmail)

    memberContext = await browser.newContext({ locale: "pt-BR" })
    const member = await memberContext.newPage()
    await activateAccount(member, "Bia", memberEmail)
    await expect(member).toHaveURL(/\/issues$/)

    const docPath = await createDocument(page, `Spec colab ${suffix}`)
    const artifactId = docPath.split("/").at(-1)
    if (!artifactId) throw new Error("Document path has no artifact id")

    // The second account is a real member, and the first the workspace owner.
    const ana = await memberRow(db, anaEmail)
    const bia = await memberRow(db, memberEmail)
    expect([ana.role, bia.role]).toEqual(["owner", "member"])
    expect(bia.workspaceId).toBe(ana.workspaceId)

    // Synthetic canonical body with one untouched CRLF pair, seeded directly
    // (the composer normalizes newlines, so only the fixture can plant it).
    const seeded =
      "# Guarda\n\nLinha A de contexto.\r\nLinha B de contexto.\n\nRodapé intocado."
    await seedBody(db, artifactId, ana.workspaceId, seeded)

    // S1 · the normal path shows the canonical Markdown on both accounts.
    await gotoHydrated(page, docPath)
    await gotoHydrated(member, docPath)
    for (const client of [page, member]) {
      await expect(
        client
          .getByTestId("artifact-editor")
          .getByRole("heading", { name: "Guarda" }),
      ).toBeVisible()
      await expect(
        client.getByText("Rodapé intocado.", { exact: true }),
      ).toBeVisible()
    }

    // S2 · both sessions mount the live room and report it synchronized.
    for (const client of [page, member]) {
      await startLive(client)
    }
    // The preview surface keeps working over the live draft.
    await page.getByRole("tab", { name: "Prévia" }).click()
    const preview = page.getByRole("tabpanel", { name: "Prévia", exact: true })
    await expect(
      preview.getByText("Linha A de contexto. Linha B de contexto.", {
        exact: true,
      }),
    ).toBeVisible()
    await page.getByRole("tab", { name: "Editar" }).click()
    await expect(editor(page)).toBeVisible()
    await expect(collabStatus(page)).toHaveText("Sincronizado")

    // S3 · overlaid typing in distinct regions (head vs tail), simultaneously.
    const markerAna = `MARCA-ANA-${suffix.slice(0, 8)}`
    const markerBia = `MARCA-BIA-${suffix.slice(0, 8)}`
    await Promise.all([
      focusCaret(editor(page), "start").then(() =>
        editor(page).pressSequentially(`${markerAna}\n\n`, { delay: 20 }),
      ),
      focusCaret(editor(member), "end").then(() =>
        editor(member).pressSequentially(`\n\n${markerBia}`, { delay: 20 }),
      ),
    ])

    // S4 · the merge reaches both textareas without any reload.
    await expect
      .poll(() => editorValue(page), { timeout: 15_000 })
      .toContain(markerBia)
    await expect
      .poll(() => editorValue(member), { timeout: 15_000 })
      .toContain(markerAna)

    // S5 · checkpoints land in the canonical body while the version count
    // stays at the creation version, and untouched syntax keeps its bytes.
    await expect
      .poll(async () => (await artifactRow(db, artifactId)).bodyMarkdown, {
        timeout: 20_000,
      })
      .toContain(markerAna)
    expect(await versionRows(db, artifactId)).toHaveLength(1)
    expect((await artifactRow(db, artifactId)).currentVersion).toBe(1)
    await expect
      .poll(async () => (await artifactRow(db, artifactId)).bodyMarkdown, {
        timeout: 20_000,
      })
      .toContain(markerBia)
    expect(await versionRows(db, artifactId)).toHaveLength(1)
    expect((await artifactRow(db, artifactId)).currentVersion).toBe(1)
    const canonical = (await artifactRow(db, artifactId)).bodyMarkdown
    // Untouched bytes: the seeded CRLF pair, the heading and the footer.
    expect(canonical).toContain("Linha A de contexto.\r\nLinha B de contexto.")
    expect(canonical).toContain("# Guarda")
    expect(canonical).toContain("Rodapé intocado.")

    // S6 · both clients reload after persistence and stay on the same text.
    // Strictly one at a time, re-entering live editing before the other
    // reloads: the room is never empty, so it cannot finalize early here.
    await gotoHydrated(page, docPath)
    await startLive(page)
    await gotoHydrated(member, docPath)
    await startLive(member)
    for (const client of [page, member]) {
      const value = await editorValue(client)
      expect(value).toContain(markerAna)
      expect(value).toContain(markerBia)
    }

    // S7 · the room ends from both sides; the read view shows the final text.
    await page.getByRole("button", { name: "Concluir edição" }).click()
    await member.getByRole("button", { name: "Concluir edição" }).click()
    await expect(collabBody(page)).toHaveCount(0)
    await expect(collabBody(member)).toHaveCount(0)
    for (const client of [page, member]) {
      await expect(
        client
          .getByTestId("artifact-editor")
          .getByRole("heading", { name: "Guarda" }),
      ).toBeVisible()
      await expect(client.getByText(markerAna, { exact: true })).toBeVisible()
      await expect(client.getByText(markerBia, { exact: true })).toBeVisible()
    }

    // The empty room finalizes once: exactly one new human version, and the
    // room's pending state drains.
    await expect
      .poll(async () => (await versionRows(db, artifactId)).length, {
        timeout: 30_000,
      })
      .toBe(2)
    expect((await artifactRow(db, artifactId)).currentVersion).toBe(2)
    await expect
      .poll(
        async () => {
          const rows = await db.execute({
            sql: "SELECT pending FROM collab_document WHERE targetId = ?",
            args: [artifactId],
          })
          return rows.rows.map((row) => String(row.pending)).join("|")
        },
        { timeout: 30_000 },
      )
      .toContain('"contributors":[]')
    await expect
      .poll(
        async () => {
          const rows = await db.execute({
            sql: "SELECT COUNT(*) AS n FROM activity_event WHERE targetId = ? AND type = ? AND actorKind = 'human'",
            args: [artifactId, "artifact.updated"],
          })
          return Number(rows.rows[0]?.n)
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(1)

    // S8 · the published version is a human snapshot equal to the canonical.
    const versions = await versionRows(db, artifactId)
    expect(versions.map((row) => row.version)).toEqual([1, 2])
    const published = versions[1]
    expect(published.actorKind).toBe("human")
    expect([ana.userId, bia.userId]).toContain(published.actorUserId)
    expect(published.bodyMarkdown).toBe(
      (await artifactRow(db, artifactId)).bodyMarkdown,
    )

    // The published history is readable through the normal UI.
    await gotoHydrated(page, docPath)
    await page.getByRole("tab", { name: "Histórico" }).click()
    const history = page.getByTestId("artifact-history")
    await expect(history.getByText(/^v2 por (Ana|Bia)$/)).toBeVisible()
    await history.getByRole("button", { name: "De", exact: true }).click()
    await page.getByRole("option", { name: "v1", exact: true }).click()
    // The first popup animates out before the second opens (see documents.e2e).
    await expect(
      page.getByRole("option", { name: "v1", exact: true }),
    ).toHaveCount(0)
    await history.getByRole("button", { name: "Para", exact: true }).click()
    await page.getByRole("option", { name: "v2", exact: true }).click()
    await history.getByRole("button", { name: "Comparar" }).click()
    await expect(history).toContainText(markerAna)
    await expect(history).toContainText(markerBia)
    await gotoHydrated(page, "/activity")
    await expect(
      page.getByText("editou o documento", { exact: true }).first(),
    ).toBeVisible()

    // S9 · nothing re-finalized afterwards: still exactly two versions.
    expect(await versionRows(db, artifactId)).toHaveLength(2)
    expect((await artifactRow(db, artifactId)).currentVersion).toBe(2)
  } finally {
    await memberContext?.close()
    db.close()
  }
})

// CIN-89 F1 · the signed app→hub bridge over a Markdown document, before any
// checkpoint lands. Regression hypotheses this proof kills, each named by the
// assertion that says it:
// - the bridge is bypassed and get_artifact answers from the stale database:
//   the room marker never shows in the MCP read while the seeded body still
//   sits in SQLite byte-exact, CRLF pair included;
// - the bridge accepts a wrong base or writes on its own: a missing or stale
//   bodyMarkdownHash must conflict with the body, the title and the version
//   history untouched;
// - the accepted room write duplicates the unsaved edit, rewrites the CRLF
//   the room carried, or authors the new version as somebody else: the marker
//   sits exactly once in each live textarea, the canonical keeps the seeded
//   CRLF while the textareas show its LF rendering, and the new
//   artifact_version is authored by the agent acting for the key owner.
// The live-RPC runner mode holds the hub checkpoint for this window (through
// `CINZEL_E2E_COLLAB_STORE_HOLD_MS`), so "SQLite does not see it yet" is a
// real assertion, not a race against the ordinary debounce.
test("ponte MCP ao vivo lê e escreve o corpo de um documento pela sala", async ({
  browser,
  page,
}) => {
  requireCollaboration()
  requireLiveRpcMode()
  test.setTimeout(180_000)
  const suffix = crypto.randomUUID()
  const memberEmail = uniqueEmail("bia-live-rpc")
  const anaEmail = uniqueEmail("ana-live-rpc")
  let memberContext: BrowserContext | undefined
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    await db.execute("PRAGMA busy_timeout = 10000")
    await activateAccount(page, "Ana", anaEmail)
    await createWorkspace(page, `Live RPC artifact ${suffix}`)
    await inviteMember(page, memberEmail)
    memberContext = await browser.newContext({ locale: "pt-BR" })
    const member = await memberContext.newPage()
    await activateAccount(member, "Bia", memberEmail)
    await expect(member).toHaveURL(/\/issues$/)

    const docPath = await createDocument(page, `Spec colab ${suffix}`)
    const artifactId = docPath.split("/").at(-1)
    if (!artifactId) throw new Error("Document path has no artifact id")
    const ana = await memberRow(db, anaEmail)
    expect(ana.role).toBe("owner")

    // The canonical body starts byte-exact with one CRLF pair: the room read
    // must carry it and the room write must not rewrite it.
    const seeded =
      "# Guarda\n\nLinha A de contexto.\r\nLinha B de contexto.\n\nRodapé intocado."
    await seedBody(db, artifactId, ana.workspaceId, seeded)

    await gotoHydrated(page, docPath)
    await gotoHydrated(member, docPath)
    for (const client of [page, member]) {
      await startLive(client)
    }

    const keys = await page.context().newPage()
    try {
      const key = await issueArtifactKey(keys)
      const before = await callArtifactTool(keys, key, "get_artifact", {
        artifactId,
      })
      expect(before.isError).not.toBe(true)
      const base = before.structuredContent as {
        bodyMarkdown: string
        bodyMarkdownHash: string
        currentVersion: number
        title: string
      }
      expect(base.bodyMarkdown).toBe(seeded)
      expect(base.title).toBe(`Spec colab ${suffix}`)

      // The room moves ahead of the database: the other account sees the
      // marker live while the held checkpoint keeps it out of SQLite.
      const marker = `AntesDoCheckpoint${suffix.slice(0, 8)}`
      await focusCaret(editor(page), "end")
      await editor(page).pressSequentially(marker)
      await expect
        .poll(() => editorValue(member), { timeout: 15_000 })
        .toContain(marker)
      expect((await artifactRow(db, artifactId)).bodyMarkdown).toBe(seeded)

      const fresh = await callArtifactTool(keys, key, "get_artifact", {
        artifactId,
      })
      expect(fresh.isError).not.toBe(true)
      const detail = fresh.structuredContent as typeof base
      expect(detail.bodyMarkdown).toBe(seeded + marker)
      // The CRLF pair crossed the room read byte-intact.
      expect(detail.bodyMarkdown).toContain(
        "Linha A de contexto.\r\nLinha B de contexto.",
      )
      expect(detail.bodyMarkdownHash).not.toBe(base.bodyMarkdownHash)
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(detail.bodyMarkdown),
      )
      expect(detail.bodyMarkdownHash).toBe(Buffer.from(digest).toString("hex"))
      expect(detail.currentVersion).toBe(base.currentVersion)
      expect((await artifactRow(db, artifactId)).bodyMarkdown).toBe(seeded)
      // The hold is part of the fixture: past the hub's ordinary 2 s debounce
      // the canonical still carries only the seeded bytes, so the room read
      // above cannot be a checkpoint that already landed. Without the
      // runner's hold this check is where the scenario goes red.
      await new Promise((resolveWait) => setTimeout(resolveWait, 5_000))
      expect((await artifactRow(db, artifactId)).bodyMarkdown).toBe(seeded)
      console.log(
        "live-rpc-read",
        JSON.stringify({
          beforeCheckpoint: true,
          exactHash: true,
          readFromRoom: true,
          surface: "artifact",
          untouchedCrlf: true,
        }),
      )

      // A room write must carry the live base: the missing and the stale
      // bases conflict without touching body, title or version history. The
      // 200-character title rides on every attempt to prove the metadata
      // stays put on a refusal and lands with the accepted write.
      const title = `Título da prova ponte MCP ${suffix}`.padEnd(200, "x")
      for (const expectedBodyMarkdownHash of [
        undefined,
        base.bodyMarkdownHash,
      ]) {
        const stale = await callArtifactTool(keys, key, "update_artifact", {
          artifactId,
          bodyMarkdown: "Sobrescrita que deve ser recusada",
          expectedBodyMarkdownHash,
          expectedVersion: base.currentVersion,
          title,
        })
        expect(stale.isError).toBe(true)
        expect(stale.structuredContent).toMatchObject({
          code: "CONFLICT",
          key: "errors.artifact.versionConflict",
        })
        expect((await artifactRow(db, artifactId)).bodyMarkdown).toBe(seeded)
        expect(await versionRows(db, artifactId)).toHaveLength(
          base.currentVersion,
        )
        await expect.poll(() => editorValue(page)).toContain(marker)
        await expect.poll(() => editorValue(member)).toContain(marker)
        const unchanged = await callArtifactTool(keys, key, "get_artifact", {
          artifactId,
        })
        expect(unchanged.structuredContent).toMatchObject({
          bodyMarkdownHash: detail.bodyMarkdownHash,
          title: base.title,
        })
      }

      // The live base is accepted in one write: body and title land together
      // as a version authored by the agent, each live textarea holds the room
      // text with the marker exactly once and shows the LF rendering of the
      // canonical, which keeps the seeded CRLF byte-exact.
      const agent = `Agente${suffix.slice(0, 8)}`
      const bodyMarkdown = `${detail.bodyMarkdown}\n\n${agent}`
      const updated = await callArtifactTool(keys, key, "update_artifact", {
        artifactId,
        bodyMarkdown,
        expectedBodyMarkdownHash: detail.bodyMarkdownHash,
        expectedVersion: detail.currentVersion,
        title,
      })
      expect(updated.isError).not.toBe(true)
      expect(updated.structuredContent).toMatchObject({
        bodyMarkdown,
        currentVersion: detail.currentVersion + 1,
        title,
      })
      const expectedInEditor = bodyMarkdown.split("\r\n").join("\n")
      for (const client of [page, member]) {
        await expect
          .poll(() => editorValue(client), { timeout: 15_000 })
          .toBe(expectedInEditor)
        const value = await editorValue(client)
        expect(value.split(marker)).toHaveLength(2)
        expect(value.split(agent)).toHaveLength(2)
      }
      expect((await artifactRow(db, artifactId)).bodyMarkdown).toBe(
        bodyMarkdown,
      )
      const versions = await versionRows(db, artifactId)
      expect(versions).toHaveLength(base.currentVersion + 1)
      expect(versions.at(-1)).toMatchObject({
        actorKind: "ai_agent",
        actorUserId: ana.userId,
        bodyMarkdown,
      })
      console.log(
        "live-rpc-write",
        JSON.stringify({
          agentAuthoredVersion: true,
          metadataApplied: true,
          staleAndMissingRefused: true,
          surface: "artifact",
          validAppliedLive: true,
        }),
      )
    } finally {
      await keys.close()
    }
  } finally {
    await memberContext?.close()
    db.close()
  }
})
