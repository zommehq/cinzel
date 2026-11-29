import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from "@playwright/test"
import { chooseOption } from "./helpers/select"

/**
 * Smoke of the MCP server end to end: an account created in the browser
 * issues an api key in Settings, an agent uses that key over `/mcp`, and the
 * two sides see each other's writes. The key never leaves the test
 * process. The `Origin` header derives from the Playwright baseURL
 * fixture, so the spec runs against whatever local server the config
 * points at — no hardcoded origin.
 */
const password = "Cinzel#2026!"
const workspaceName = "Acme MCP Workspace"

const mcpToolNames = [
  "add_comment",
  "add_issue_relation",
  "archive_issue",
  "archive_label",
  "archive_project",
  "assign_issue",
  "complete_cycle",
  "complete_milestone",
  "count_unread_notifications",
  "create_cycle",
  "create_initiative",
  "create_issue",
  "create_label",
  "create_milestone",
  "create_project",
  "cycle_burnup",
  "delete_comment",
  "delete_cycle",
  "delete_issue",
  "delete_milestone",
  "get_ai_status",
  "get_comment",
  "get_cycle",
  "get_initiative",
  "get_issue",
  "get_notification",
  "get_notification_preferences",
  "get_preferences",
  "get_project",
  "get_view",
  "get_workspace",
  "link_initiative_project",
  "list_activity_link_options",
  "list_agents",
  "list_cycles",
  "list_favorites",
  "list_inbox",
  "list_initiative_updates",
  "list_initiatives",
  "list_issue_relations",
  "list_issues",
  "list_labels",
  "list_milestones",
  "list_my_activity",
  "list_notifications",
  "list_project_activity",
  "list_project_updates",
  "list_projects",
  "list_views",
  "list_workspace_activity",
  "move_issues_to_team",
  "post_initiative_update",
  "post_project_update",
  "project_progress_series",
  "project_progress_series_batch",
  "remove_issue_relation",
  "reopen_milestone",
  "reorder_milestones",
  "restore_issue",
  "restore_project",
  "search_issues",
  "set_issue_cycle",
  "set_issue_labels",
  "set_issue_milestone",
  "set_issue_parent",
  "set_issue_project",
  "trash_project",
  "unarchive_issue",
  "unarchive_project",
  "unlink_initiative_project",
  "update_comment",
  "update_initiative",
  "update_issue_content",
  "update_issue_due_date",
  "update_issue_estimate",
  "update_issue_priority",
  "update_issue_status",
  "update_label",
  "update_milestone",
  "update_project",
]

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `mcp-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function submitSignUp(page: Page, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
}

async function developmentCode(page: Page) {
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  return code
}

async function enterCode(page: Page, code: string) {
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
}

async function activateAccount(page: Page, email: string) {
  await submitSignUp(page, email)
  await enterCode(page, await developmentCode(page))
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
}

async function createWorkspace(page: Page, name: string) {
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Issues a key with the five scopes and returns the once-shown secret. */
async function issueApiKey(page: Page) {
  await gotoHydrated(page, "/settings/api-keys")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  await panel.getByRole("textbox", { name: "Nome" }).fill("Smoke MCP")
  await panel
    .getByRole("checkbox", { name: "Ler workspace e projetos" })
    .check()
  await panel.getByRole("checkbox", { name: "Ler issues" }).check()
  await panel.getByRole("checkbox", { name: "Criar e editar issues" }).check()
  await panel.getByRole("checkbox", { name: "Criar e editar projetos" }).check()
  await panel
    .getByRole("checkbox", { name: "Criar e editar iniciativas" })
    .check()
  await chooseOption(
    panel.getByRole("combobox", { name: "Expira em" }),
    "30 dias",
  )
  await panel.getByRole("button", { name: "Criar chave" }).click()

  const secret = page.getByTestId("api-key-secret")
  await expect(secret).toBeVisible()
  const key = await secret.inputValue()
  expect(key.startsWith("cnz_agent_")).toBe(true)
  return key
}

interface JsonRpcPayload {
  error?: { code: number; message: string }
  id?: number
  result?: {
    isError?: boolean
    protocolVersion?: string
    serverInfo?: { name: string }
    structuredContent?: Record<string, unknown>
    tools?: Array<{ name: string }>
  }
}

let rpcId = 0

/**
 * One JSON-RPC round trip over Streamable HTTP. The server may answer as SSE,
 * so the JSON-RPC payload is read from the first `data:` line when present.
 */
async function rpc(
  request: APIRequestContext,
  input: { key?: string; method: string; params?: unknown; toolsets?: string },
  origin: string,
) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    origin,
  }
  if (input.key) headers.authorization = `Bearer ${input.key}`
  rpcId += 1
  const response = await request.post(
    input.toolsets === undefined ? "/mcp" : `/mcp?toolsets=${input.toolsets}`,
    {
      data: {
        id: rpcId,
        jsonrpc: "2.0",
        method: input.method,
        params: input.params ?? {},
      },
      headers,
    },
  )
  const text = await response.text()
  const line = text.split("\n").find((row) => row.startsWith("data:"))
  const payload = JSON.parse(
    line ? line.slice("data:".length).trim() : text,
  ) as JsonRpcPayload
  return { payload, status: response.status() }
}

/** Calls a tool and returns its `structuredContent`, failing on any error. */
async function callTool<T extends Record<string, unknown>>(
  request: APIRequestContext,
  key: string,
  name: string,
  args: Record<string, unknown> = {},
  origin: string,
) {
  const { payload, status } = await rpc(
    request,
    {
      key,
      method: "tools/call",
      params: { arguments: args, name },
    },
    origin,
  )
  expect(status, `${name} status`).toBe(200)
  expect(payload.error, `${name} rpc error`).toBeUndefined()
  expect(payload.result?.isError, `${name} tool error`).toBeUndefined()
  return payload.result?.structuredContent as T
}

interface WorkspacePayload extends Record<string, unknown> {
  members: Array<{ userId: string }>
  role: string
  teams: Array<{ id: string; key: string; name: string }>
  workspace: { id: string; name: string }
}

interface IssueSummary {
  id: string
  key: string
  status: string
  title: string
}

test("agente com chave de API e navegador veem as mesmas issues", async ({
  baseURL,
  page,
  request,
}) => {
  const appOrigin = new URL(baseURL ?? "").origin
  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, workspaceName)
  const key = await issueApiKey(page)

  // 1. Without a credential the transport refuses before any protocol traffic;
  //    with the key and the app Origin the handshake completes.
  const unauthenticated = await rpc(
    request,
    { method: "initialize" },
    appOrigin,
  )
  expect(unauthenticated.status).toBe(401)
  expect(unauthenticated.payload).toEqual({
    code: "UNAUTHORIZED",
    key: "errors.common.unauthorized",
  })

  const initialized = await rpc(
    request,
    {
      key,
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "cinzel-smoke", version: "0.0.0" },
        protocolVersion: "2025-06-18",
      },
    },
    appOrigin,
  )
  expect(initialized.status).toBe(200)
  expect(initialized.payload.error).toBeUndefined()
  expect(initialized.payload.result?.protocolVersion).toEqual(
    expect.any(String),
  )
  expect(initialized.payload.result?.serverInfo?.name).toBe("cinzel")

  // 2. The five scopes expose exactly the tools they enable; the other
  //    scopes are asserted by the unit scope-visibility tests instead.
  const listed = await rpc(request, { key, method: "tools/list" }, appOrigin)
  expect(listed.status).toBe(200)
  const names = (listed.payload.result?.tools ?? [])
    .map((tool) => tool.name)
    .sort()
  expect(names).toEqual(mcpToolNames)
  expect(names).toHaveLength(mcpToolNames.length)

  // 3. The key is bound to the workspace created in onboarding.
  const workspace = await callTool<WorkspacePayload>(
    request,
    key,
    "get_workspace",
    {},
    appOrigin,
  )
  expect(workspace.workspace.name).toBe(workspaceName)
  expect(workspace.role).toBe("owner")
  expect(workspace.teams).toHaveLength(1)
  const team = workspace.teams[0]
  if (!team) throw new Error("Onboarding team not found")
  expect(team.key).toBe("PLA")
  expect(workspace.members).toHaveLength(1)

  // 4. An issue created by the agent shows up in the browser after a reload,
  //    with its creation recorded in the activity feed.
  await gotoHydrated(page, "/issues")
  const agentIssue = await callTool<{ id: string; key: string }>(
    request,
    key,
    "create_issue",
    { kind: "bug", teamId: team.id, title: "Criada pelo agente MCP" },
    appOrigin,
  )
  expect(agentIssue.key).toBe(`${team.key}-1`)

  await page.reload({ waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
  const agentRow = page.getByRole("link", { name: "Criada pelo agente MCP" })
  await expect(agentRow).toBeVisible()
  await agentRow.click()
  await expect(page).toHaveURL(new RegExp(`/issues/${agentIssue.id}$`))
  // The lower section is tabbed: activity sits behind the default
  // "Comentários" tab, so switch to it before asserting on the feed.
  await page.getByRole("tab", { name: "Atividade" }).click()
  const activity = page.locator("section", {
    has: page.getByRole("tab", { name: "Atividade" }),
  })
  await expect(activity.getByRole("listitem").first()).toContainText(
    "criou a issue",
  )

  // 5. An issue created through the composer is visible to the agent, by
  //    listing and by its human-facing key.
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page
    .getByRole("textbox", { name: "Título" })
    .fill("Criada pelo navegador")
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const browserIssueId = page.url().split("/").at(-1) ?? ""
  expect(browserIssueId).not.toBe("")

  const listedIssues = await callTool<{ items: IssueSummary[] }>(
    request,
    key,
    "list_issues",
    { teamId: team.id },
    appOrigin,
  )
  const browserIssue = listedIssues.items.find(
    (row) => row.id === browserIssueId,
  )
  expect(browserIssue).toMatchObject({
    key: `${team.key}-2`,
    title: "Criada pelo navegador",
  })
  expect(listedIssues.items.map((row) => row.id)).toContain(agentIssue.id)

  const fetched = await callTool<{
    activity: Array<{ type: string }>
    issue: IssueSummary & { subscription: unknown }
  }>(request, key, "get_issue", { key: `${team.key}-2` }, appOrigin)
  expect(fetched.issue).toMatchObject({
    id: browserIssueId,
    title: "Criada pelo navegador",
  })
  // The key's user created it in the browser: implicit follower (DJA-442).
  expect(fetched.issue.subscription).toEqual({
    effective: true,
    implicit: true,
    state: null,
  })
  expect(fetched.activity.map((event) => event.type)).toContain("issue.created")

  // 6. A status change by the agent moves the card on the board.
  const moved = await callTool<{ status: string }>(
    request,
    key,
    "update_issue_status",
    { issueId: agentIssue.id, status: "in_progress" },
    appOrigin,
  )
  expect(moved.status).toBe("in_progress")

  // Client-side navigation: a full SSR GET of `/board` never answers in
  // the dev server (see the report), and the sidebar is the real entry point.
  await page.getByRole("link", { name: "Quadro" }).first().click()
  await expect(page).toHaveURL(/\/board/)
  const inProgressColumn = page.locator(
    '[data-slot="board-column"][data-column-id="in_progress"]',
  )
  await expect(inProgressColumn).toHaveCount(1)
  await expect(
    inProgressColumn.getByRole("link", { name: "Criada pelo agente MCP" }),
  ).toBeVisible()
  await expect(inProgressColumn).toContainText(agentIssue.key)
  const todoColumn = page.locator(
    '[data-slot="board-column"][data-column-id="todo"]',
  )
  await expect(
    todoColumn.getByRole("link", { name: "Criada pelo agente MCP" }),
  ).toHaveCount(0)
  await expect(
    todoColumn.getByRole("link", { name: "Criada pelo navegador" }),
  ).toBeVisible()
})

test("toolset issues limita o catálogo a core e issues", async ({
  baseURL,
  page,
  request,
}) => {
  const origin = new URL(baseURL ?? "").origin
  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, "Toolsets MCP")
  const key = await issueApiKey(page)
  const listed = await rpc(
    request,
    { key, method: "tools/list", toolsets: "issues" },
    origin,
  )
  expect(listed.status).toBe(200)
  expect(listed.payload.error).toBeUndefined()
  expect(
    (listed.payload.result?.tools ?? []).map((item) => item.name).sort(),
  ).toEqual([
    "add_comment",
    "add_issue_relation",
    "archive_issue",
    "assign_issue",
    "create_issue",
    "delete_comment",
    "delete_issue",
    "get_comment",
    "get_issue",
    "get_workspace",
    "list_issue_relations",
    "list_issues",
    "move_issues_to_team",
    "remove_issue_relation",
    "restore_issue",
    "search_issues",
    "set_issue_cycle",
    "set_issue_milestone",
    "set_issue_parent",
    "set_issue_project",
    "unarchive_issue",
    "update_comment",
    "update_issue_content",
    "update_issue_due_date",
    "update_issue_estimate",
    "update_issue_priority",
    "update_issue_status",
  ])
})
