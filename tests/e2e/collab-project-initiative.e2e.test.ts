/**
 * CIN-89 S3: collaborative editing of project and initiative descriptions,
 * driven through the ordinary routes with two independent accounts.
 *
 * The contract this spec protects, per surface (project detail, initiative
 * detail): a workspace owner and a plain member open the same description,
 * each writes one marker at the same time, and both markers survive in both
 * sessions without a reload, reach SQLite, come back for both readers after a
 * reload, and finalize with activity attributed to each contributor when the
 * sessions close.
 *
 * Named mutations this spec must kill:
 * - the hub hands the second session its own document instead of the shared
 *   room (second session "disconnected"): the member's marker never reaches
 *   the owner's live editor, so step S3 fails;
 * - the hub keeps the merged state in memory and never checkpoints the
 *   description column (checkpoint stuck in memory): step S4 reads the
 *   `project` / `initiative` row directly and fails, and the reload in S5
 *   would show the pre-edit text for both readers.
 *
 * Run with the collaboration hub on, the same way
 * `collab-description.e2e.test.ts` runs (`COLLAB_ENABLED=true`). The last
 * test is the flag-off control and runs with `COLLAB_ENABLED=false`.
 */
import { type Client, createClient } from "@libsql/client"
import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"
import { chooseOption } from "./helpers/select"

test.setTimeout(120_000)

const password = "Cinzel#2026!"
const EMPTY_PENDING = '{"contributors":[],"mentions":[]}'

/** The tables the two surfaces write, which are also `activity_event.targetType`. */
type Surface = "initiative" | "project"

function uniqueEmail(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}@example.com`
}

function requireCollaboration() {
  test.skip(
    process.env.COLLAB_ENABLED !== "true",
    "run this scenario with COLLAB_ENABLED=true",
  )
}

/**
 * The signed app→hub bridge only exists with the pair `scripts/e2e.ts` mints
 * in live-RPC mode; outside it these scenarios have no bridge to prove and
 * skip (the ordinary scenarios above keep running on any collaboration run).
 */
function requireLiveRpcMode() {
  test.skip(
    process.env.E2E_COLLAB_LIVE_RPC !== "1",
    "run this scenario through scripts/e2e.ts with E2E_COLLAB_LIVE_RPC=1",
  )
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
  await page.locator("html[data-hydrated]").waitFor()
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

async function issueDescriptionKey(page: Page, surface: Surface) {
  await gotoHydrated(page, "/settings/api-keys")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  await panel.getByRole("textbox", { name: "Nome" }).fill("Colaboração E2E")
  await panel
    .getByRole("checkbox", { name: "Ler workspace e projetos" })
    .check()
  await panel
    .getByRole("checkbox", {
      name:
        surface === "project"
          ? "Criar e editar projetos"
          : "Criar e editar iniciativas",
    })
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

async function callDescriptionTool(
  page: Page,
  key: string,
  name: string,
  args: Record<string, string>,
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

/** The ordinary create path of the projects vertical. */
async function createProject(page: Page, name: string): Promise<string> {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.locator("#create-project-name").fill(name)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  return page.url()
}

/** The ordinary create path of the initiatives vertical. */
async function createInitiative(page: Page, name: string): Promise<string> {
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill(name)
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  return page.url()
}

function editor(page: Page, testId: string) {
  return page.getByTestId(testId).locator("[contenteditable=true]")
}

/**
 * The mounted contenteditable. The rich editor mounts asynchronously, so a
 * cold dev server needs longer than the default action timeout before the
 * host takes a click.
 */
async function mountedEditor(page: Page, testId: string) {
  const locator = editor(page, testId)
  await locator.waitFor({ state: "visible", timeout: 15_000 })
  return locator
}

async function placeCaretAtEnd(editor: Locator, paragraph: string) {
  await editor.evaluate((surface, value) => {
    const target = Array.from(surface.querySelectorAll("p")).find(
      (node) => node.textContent === value,
    )
    const selection = window.getSelection()
    if (!(surface instanceof HTMLElement) || !target || !selection)
      throw new Error("Expected the shared paragraph in the live editor")
    surface.focus()
    const range = document.createRange()
    range.selectNodeContents(target)
    range.collapse(false)
    selection.removeAllRanges()
    selection.addRange(range)
  }, paragraph)
}

function collabStatus(page: Page) {
  return page.getByTestId("collab-status")
}

/** The manual save affordance the surfaces keep only outside live mode. */
function saveButton(page: Page) {
  return page.getByRole("button", { exact: true, name: "Salvar alterações" })
}

function idFrom(url: string): string {
  const id = new URL(url).pathname.split("/").at(-1)
  if (!id) throw new Error(`Detail URL carries no id: ${url}`)
  return id
}

async function readDescription(
  db: Client,
  table: Surface,
  id: string,
): Promise<string> {
  const rows = await db.execute({
    sql: `SELECT description FROM ${table} WHERE id = ?`,
    args: [id],
  })
  return String(rows.rows[0]?.description ?? "")
}

/**
 * E-mails of accounts the activity log credits with a description change on
 * this record. The type is not pinned: a surface may record the change as its
 * `<surface>.updated` with the `description` field or as a dedicated
 * `<surface>.description_changed`, and both are the same audit fact.
 */
async function descriptionAuthors(
  db: Client,
  table: Surface,
  id: string,
): Promise<Set<string>> {
  const rows = await db.execute({
    sql: `SELECT DISTINCT u.email AS email
      FROM activity_event a
      JOIN user u ON u.id = a.actorUserId
      WHERE a.targetType = ? AND a.targetId = ?
        AND a.actorKind = 'human'
        AND (a.type LIKE '%description%' OR a.payload LIKE '%description%')`,
    args: [table, id],
  })
  return new Set(rows.rows.map((row) => String(row.email)))
}

async function collabPending(
  db: Client,
  table: Surface,
  id: string,
): Promise<string> {
  const rows = await db.execute({
    sql: "SELECT pending FROM collab_document WHERE targetType = ? AND targetId = ?",
    args: [table, id],
  })
  return rows.rows.map((row) => String(row.pending)).join("|")
}

async function membershipRole(
  db: Client,
  email: string,
  workspaceName: string,
): Promise<string> {
  const rows = await db.execute({
    sql: `SELECT m.role AS role FROM workspace_membership m
      JOIN workspace w ON w.id = m.workspaceId
      WHERE m.email = ? AND w.name = ?`,
    args: [email, workspaceName],
  })
  return String(rows.rows[0]?.role ?? "")
}

interface Seeds {
  member: Page
  memberContext: BrowserContext
  memberEmail: string
  owner: Page
  ownerContext: BrowserContext
  ownerEmail: string
  workspaceName: string
}

/**
 * One synthetic workspace per test: an owner that created it and an invited
 * account that accepted by activating. Both browser contexts are registered
 * in `open` so the caller closes them whatever happens.
 */
async function seedWorkspace(
  browser: Browser,
  open: BrowserContext[],
  prefix: string,
): Promise<Seeds> {
  const workspaceName = `Collab ${prefix} ${crypto.randomUUID()}`
  const ownerEmail = uniqueEmail(`${prefix}-owner`)
  const memberEmail = uniqueEmail(`${prefix}-member`)

  const ownerContext = await browser.newContext({ locale: "pt-BR" })
  open.push(ownerContext)
  const owner = await ownerContext.newPage()
  await activateAccount(owner, "Ana", ownerEmail)
  await createWorkspace(owner, workspaceName)
  await inviteMember(owner, memberEmail)

  const memberContext = await browser.newContext({ locale: "pt-BR" })
  open.push(memberContext)
  const member = await memberContext.newPage()
  await activateAccount(member, "Bia", memberEmail)
  await expect(member).toHaveURL(/\/issues$/)

  return {
    member,
    memberContext,
    memberEmail,
    owner,
    ownerContext,
    ownerEmail,
    workspaceName,
  }
}

/**
 * The shared acceptance protocol, run once per surface against the record the
 * test created through the ordinary route.
 */
async function overlayTwoEdits(input: {
  db: Client
  member: Page
  seeds: Seeds
  surface: Surface
  targetId: string
  targetPath: string
  testId: string
}) {
  const { db, member, seeds, surface, targetId, targetPath, testId } = input
  const ownerEditor = await mountedEditor(seeds.owner, testId)
  const memberEditor = await mountedEditor(member, testId)

  // S1 both sessions hold the shared document and report it synchronized.
  await expect(collabStatus(seeds.owner)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })
  await expect(collabStatus(member)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })
  // Live mode offers no manual save on either surface.
  await expect(saveButton(seeds.owner)).toHaveCount(0)
  await expect(saveButton(member)).toHaveCount(0)

  const ownerMarker = `DONO-${crypto.randomUUID().slice(0, 8)}`
  const memberMarker = `MEMB-${crypto.randomUUID().slice(0, 8)}`

  // Use two positions in the same document. Per-keystroke updates at the
  // very same cursor can legitimately interleave the characters of both words.
  const ownerParagraph = "Paragrafo da primeira sessao"
  const memberParagraph = "Paragrafo da segunda sessao"
  await ownerEditor.click()
  await ownerEditor.pressSequentially(ownerParagraph)
  await ownerEditor.press("Enter")
  await ownerEditor.pressSequentially(memberParagraph)
  await expect(memberEditor.locator("p")).toHaveText([
    ownerParagraph,
    memberParagraph,
  ])
  await Promise.all([
    placeCaretAtEnd(ownerEditor, ownerParagraph),
    placeCaretAtEnd(memberEditor, memberParagraph),
  ])
  await Promise.all([
    ownerEditor.pressSequentially(` ${ownerMarker}`, { delay: 20 }),
    memberEditor.pressSequentially(` ${memberMarker}`, { delay: 20 }),
  ])

  // S3 live: each session shows its own marker and the other's, with no
  // reload and no manual save in between.
  await expect(ownerEditor).toContainText(ownerMarker, { timeout: 15_000 })
  await expect(ownerEditor).toContainText(memberMarker, { timeout: 15_000 })
  await expect(memberEditor).toContainText(ownerMarker, { timeout: 15_000 })
  await expect(memberEditor).toContainText(memberMarker, { timeout: 15_000 })
  await expect(saveButton(seeds.owner)).toHaveCount(0)
  await expect(saveButton(member)).toHaveCount(0)

  // S4 the system of record: the description column, not the hub's memory.
  await expect
    .poll(() => readDescription(db, surface, targetId), { timeout: 20_000 })
    .toContain(ownerMarker)
  await expect
    .poll(() => readDescription(db, surface, targetId), { timeout: 20_000 })
    .toContain(memberMarker)

  // Exercise the same command through the real MCP endpoint without
  // navigating either live editor away from its room.
  const keys = await seeds.ownerContext.newPage()
  let mcpMarker: string
  try {
    const key = await issueDescriptionKey(keys, surface)
    const id = { [`${surface}Id`]: targetId }
    const read = await callDescriptionTool(keys, key, `get_${surface}`, id)
    expect(read.isError).not.toBe(true)
    const base = read.structuredContent[surface] as {
      description: string
      descriptionHash: string
    }
    expect(base.description).toContain(ownerMarker)
    expect(base.description).toContain(memberMarker)
    expect(base.descriptionHash).toMatch(/^[0-9a-f]{64}$/)
    mcpMarker = `Agente${crypto.randomUUID().slice(0, 8)}`
    const updated = await callDescriptionTool(keys, key, `update_${surface}`, {
      ...id,
      description: `${base.description}\n\n${mcpMarker}`,
      expectedDescriptionHash: base.descriptionHash,
    })
    expect(updated.isError).not.toBe(true)
    await expect(ownerEditor).toContainText(mcpMarker, { timeout: 15_000 })
    await expect(memberEditor).toContainText(mcpMarker, { timeout: 15_000 })

    const stale = await callDescriptionTool(keys, key, `update_${surface}`, {
      ...id,
      description: "Sobrescrita com base vencida",
      expectedDescriptionHash: base.descriptionHash,
    })
    expect(stale.isError).toBe(true)
    expect(stale.structuredContent).toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
    })
    await expect
      .poll(() => readDescription(db, surface, targetId))
      .toContain(mcpMarker)
  } finally {
    await keys.close()
  }

  // S5 both readers reload and still hold both markers: the text they see came
  // from the server, not from their own local editing state.
  await gotoHydrated(seeds.owner, targetPath)
  await expect(editor(seeds.owner, testId)).toContainText(ownerMarker, {
    timeout: 15_000,
  })
  await expect(editor(seeds.owner, testId)).toContainText(memberMarker, {
    timeout: 15_000,
  })
  await expect(editor(seeds.owner, testId)).toContainText(mcpMarker)
  await expect(collabStatus(seeds.owner)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })
  await gotoHydrated(member, targetPath)
  await expect(editor(member, testId)).toContainText(ownerMarker, {
    timeout: 15_000,
  })
  await expect(editor(member, testId)).toContainText(memberMarker, {
    timeout: 15_000,
  })
  await expect(editor(member, testId)).toContainText(mcpMarker)
  await expect(collabStatus(member)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })

  // S6 the sessions close: the room finalizes and the audit credits each
  // contributor, not just whoever happened to write last.
  await seeds.owner.close()
  await member.close()
  await expect
    .poll(
      async () => {
        const authors = await descriptionAuthors(db, surface, targetId)
        return authors.has(seeds.ownerEmail) && authors.has(seeds.memberEmail)
      },
      { timeout: 20_000 },
    )
    .toBe(true)
  await expect
    .poll(() => collabPending(db, surface, targetId), { timeout: 20_000 })
    .toBe(EMPTY_PENDING)
  console.log(
    "collab-surface",
    JSON.stringify({
      memberMarker,
      ownerMarker,
      persisted: true,
      surface,
      targetId,
    }),
  )
}

/**
 * CIN-89 F1 · the signed app→hub bridge under real traffic, before any
 * checkpoint lands. Regression hypotheses this proof kills, each named by the
 * assertion that says it:
 * - the bridge is bypassed and get_* answers from the stale database: the
 *   room marker typed below never shows in the MCP read while SQLite still
 *   misses it (a bridge answering from the database fails `readFromRoom`);
 * - the bridge mixes identities, states or fields and update_* accepts a
 *   wrong base: the missing and the stale bases must come back CONFLICT with
 *   the room text and the metadata untouched;
 * - the accepted room write duplicates the unsaved edit or loses the
 *   metadata: the marker must sit exactly once in each live tab and the new
 *   name must come back with the write.
 * The live-RPC runner mode holds the hub checkpoint for this window (through
 * `CINZEL_E2E_COLLAB_STORE_HOLD_MS`), so "SQLite does not see it yet" is a
 * real assertion, not a race against the ordinary debounce.
 */
async function liveRpcBridgeProof(input: {
  db: Client
  member: Page
  seeds: Seeds
  surface: Surface
  targetId: string
  testId: string
}) {
  const { db, member, seeds, surface, targetId, testId } = input
  requireCollaboration()
  requireLiveRpcMode()
  const ownerEditor = await mountedEditor(seeds.owner, testId)
  const memberEditor = await mountedEditor(member, testId)
  await expect(collabStatus(seeds.owner)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })
  await expect(collabStatus(member)).toHaveText("Sincronizado", {
    timeout: 15_000,
  })

  const keys = await seeds.ownerContext.newPage()
  try {
    const key = await issueDescriptionKey(keys, surface)
    const id = { [`${surface}Id`]: targetId }
    const before = await callDescriptionTool(keys, key, `get_${surface}`, id)
    expect(before.isError).not.toBe(true)
    const base = before.structuredContent[surface] as {
      description: string
      descriptionHash: string
      name: string
    }
    expect(base.descriptionHash).toMatch(/^[0-9a-f]{64}$/)

    // The room moves ahead of the database: the other account sees the marker
    // live while the held checkpoint keeps it out of SQLite.
    const marker = `AntesDoCheckpoint${crypto.randomUUID().slice(0, 8)}`
    await ownerEditor.click()
    await ownerEditor.pressSequentially(marker)
    await expect(memberEditor).toContainText(marker, { timeout: 15_000 })
    expect(await readDescription(db, surface, targetId)).not.toContain(marker)

    const fresh = await callDescriptionTool(keys, key, `get_${surface}`, id)
    expect(fresh.isError).not.toBe(true)
    const detail = fresh.structuredContent[surface] as {
      description: string
      descriptionHash: string
    }
    expect(detail.description).toContain(marker)
    expect(detail.descriptionHash).not.toBe(base.descriptionHash)
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(detail.description),
    )
    expect(detail.descriptionHash).toBe(Buffer.from(digest).toString("hex"))
    expect(await readDescription(db, surface, targetId)).not.toContain(marker)
    // The hold is part of the fixture: past the hub's ordinary 2 s debounce
    // the room still owns the text, so the room reads above cannot be reads
    // of a checkpoint that already landed. Without the runner's hold this
    // check is where the scenario goes red.
    await new Promise((resolveWait) => setTimeout(resolveWait, 5_000))
    expect(await readDescription(db, surface, targetId)).not.toContain(marker)
    console.log(
      "live-rpc-read",
      JSON.stringify({
        beforeCheckpoint: true,
        exactHash: true,
        readFromRoom: true,
        surface,
      }),
    )

    // A room write must carry the live base: the missing and the stale bases
    // conflict without touching the room text, the metadata or the database.
    const proposedName = `Fixture ${crypto.randomUUID().slice(0, 8)}`
    for (const expectedDescriptionHash of [undefined, base.descriptionHash]) {
      const stale = await callDescriptionTool(keys, key, `update_${surface}`, {
        ...id,
        description: "Substituição que deve ser recusada",
        ...(expectedDescriptionHash ? { expectedDescriptionHash } : {}),
        name: proposedName,
      })
      expect(stale.isError).toBe(true)
      expect(stale.structuredContent).toMatchObject({
        code: "CONFLICT",
        key: "errors.common.staleContent",
      })
      await expect(ownerEditor).toContainText(marker)
      await expect(memberEditor).toContainText(marker)
      expect(await readDescription(db, surface, targetId)).not.toContain(marker)
      const unchanged = await callDescriptionTool(
        keys,
        key,
        `get_${surface}`,
        id,
      )
      expect(unchanged.structuredContent[surface]).toMatchObject({
        descriptionHash: detail.descriptionHash,
        name: base.name,
      })
    }

    // The live base is accepted in one write: description and name land
    // together, each live tab holds the room text with the marker exactly
    // once, and the write is the system of record from here on.
    const agent = `Agente${crypto.randomUUID().slice(0, 8)}`
    const updated = await callDescriptionTool(keys, key, `update_${surface}`, {
      ...id,
      description: `${detail.description}\n\n${agent}`,
      expectedDescriptionHash: detail.descriptionHash,
      name: proposedName,
    })
    expect(updated.isError).not.toBe(true)
    expect(updated.structuredContent).toMatchObject({ name: proposedName })
    await expect(ownerEditor).toContainText(agent, { timeout: 15_000 })
    await expect(memberEditor).toContainText(agent, { timeout: 15_000 })
    for (const liveEditor of [ownerEditor, memberEditor]) {
      const text = await liveEditor.innerText()
      expect(text.split(marker)).toHaveLength(2)
      expect(text.split(agent)).toHaveLength(2)
    }
    expect(await readDescription(db, surface, targetId)).toBe(
      `${detail.description}\n\n${agent}`,
    )
    console.log(
      "live-rpc-write",
      JSON.stringify({
        metadataApplied: true,
        staleAndMissingRefused: true,
        surface,
        validAppliedLive: true,
      }),
    )
  } finally {
    await keys.close()
  }
}

test("dono e membro sobrepõem edições na descrição de um projeto ao vivo", async ({
  browser,
}) => {
  requireCollaboration()
  test.setTimeout(120_000)
  const open: BrowserContext[] = []
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    const seeds = await seedWorkspace(browser, open, "project")
    // The second account must really be a member: an owner would prove
    // nothing about the write path of a plain member.
    expect(
      await membershipRole(db, seeds.ownerEmail, seeds.workspaceName),
    ).toBe("owner")
    expect(
      await membershipRole(db, seeds.memberEmail, seeds.workspaceName),
    ).toBe("member")

    const projectUrl = await createProject(
      seeds.owner,
      `Projeto colaborativo ${crypto.randomUUID()}`,
    )
    const projectPath = new URL(projectUrl).pathname
    await gotoHydrated(seeds.member, projectPath)
    await overlayTwoEdits({
      db,
      member: seeds.member,
      seeds,
      surface: "project",
      targetId: idFrom(projectUrl),
      targetPath: projectPath,
      testId: "project-description",
    })
  } finally {
    for (const context of open) await context.close()
    db.close()
  }
})

test("dono e membro sobrepõem edições na descrição de uma iniciativa ao vivo", async ({
  browser,
}) => {
  requireCollaboration()
  test.setTimeout(120_000)
  const open: BrowserContext[] = []
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    const seeds = await seedWorkspace(browser, open, "initiative")
    expect(
      await membershipRole(db, seeds.memberEmail, seeds.workspaceName),
    ).toBe("member")

    const initiativeUrl = await createInitiative(
      seeds.owner,
      `Iniciativa colaborativa ${crypto.randomUUID()}`,
    )
    const initiativePath = new URL(initiativeUrl).pathname
    await gotoHydrated(seeds.member, initiativePath)
    await overlayTwoEdits({
      db,
      member: seeds.member,
      seeds,
      surface: "initiative",
      targetId: idFrom(initiativeUrl),
      targetPath: initiativePath,
      testId: "initiative-description",
    })
  } finally {
    for (const context of open) await context.close()
    db.close()
  }
})

test("ponte MCP ao vivo lê e escreve a descrição de um projeto pela sala", async ({
  browser,
}) => {
  requireCollaboration()
  requireLiveRpcMode()
  test.setTimeout(120_000)
  const open: BrowserContext[] = []
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    const seeds = await seedWorkspace(browser, open, "live-rpc-project")
    expect(
      await membershipRole(db, seeds.memberEmail, seeds.workspaceName),
    ).toBe("member")

    const projectUrl = await createProject(
      seeds.owner,
      `Projeto ponte MCP ${crypto.randomUUID()}`,
    )
    const projectPath = new URL(projectUrl).pathname
    await gotoHydrated(seeds.member, projectPath)
    await liveRpcBridgeProof({
      db,
      member: seeds.member,
      seeds,
      surface: "project",
      targetId: idFrom(projectUrl),
      testId: "project-description",
    })
  } finally {
    for (const context of open) await context.close()
    db.close()
  }
})

test("ponte MCP ao vivo lê e escreve a descrição de uma iniciativa pela sala", async ({
  browser,
}) => {
  requireCollaboration()
  requireLiveRpcMode()
  test.setTimeout(120_000)
  const open: BrowserContext[] = []
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    const seeds = await seedWorkspace(browser, open, "live-rpc-initiative")
    expect(
      await membershipRole(db, seeds.memberEmail, seeds.workspaceName),
    ).toBe("member")

    const initiativeUrl = await createInitiative(
      seeds.owner,
      `Iniciativa ponte MCP ${crypto.randomUUID()}`,
    )
    const initiativePath = new URL(initiativeUrl).pathname
    await gotoHydrated(seeds.member, initiativePath)
    await liveRpcBridgeProof({
      db,
      member: seeds.member,
      seeds,
      surface: "initiative",
      targetId: idFrom(initiativeUrl),
      testId: "initiative-description",
    })
  } finally {
    for (const context of open) await context.close()
    db.close()
  }
})

test("flag desligada mantém o salvamento normal em projeto e iniciativa", async ({
  browser,
}) => {
  test.skip(
    process.env.COLLAB_ENABLED !== "false",
    "run this control with COLLAB_ENABLED=false",
  )
  test.setTimeout(90_000)
  const open: BrowserContext[] = []
  try {
    const seeds = await seedWorkspace(browser, open, "flag-off")
    const marker = `SEM-COLLAB-${crypto.randomUUID().slice(0, 8)}`

    const projectUrl = await createProject(
      seeds.owner,
      `Projeto sem colaboração ${crypto.randomUUID()}`,
    )
    await expect(collabStatus(seeds.owner)).toHaveCount(0)
    await (await mountedEditor(seeds.owner, "project-description")).click()
    await seeds.owner.keyboard.type(marker)
    await expect(saveButton(seeds.owner)).toBeVisible()
    await saveButton(seeds.owner).click()
    await expect(saveButton(seeds.owner)).toHaveCount(0)
    await gotoHydrated(seeds.owner, projectUrl)
    await expect(editor(seeds.owner, "project-description")).toContainText(
      marker,
      { timeout: 15_000 },
    )

    const initiativeUrl = await createInitiative(
      seeds.owner,
      `Iniciativa sem colaboração ${crypto.randomUUID()}`,
    )
    await expect(collabStatus(seeds.owner)).toHaveCount(0)
    await (await mountedEditor(seeds.owner, "initiative-description")).click()
    await seeds.owner.keyboard.type(marker)
    await expect(saveButton(seeds.owner)).toBeVisible()
    await saveButton(seeds.owner).click()
    await expect(saveButton(seeds.owner)).toHaveCount(0)
    await gotoHydrated(seeds.owner, initiativeUrl)
    await expect(editor(seeds.owner, "initiative-description")).toContainText(
      marker,
      { timeout: 15_000 },
    )
  } finally {
    for (const context of open) await context.close()
  }
})
