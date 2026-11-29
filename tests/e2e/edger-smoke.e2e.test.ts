import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from "@playwright/test"
import { chooseOption } from "./helpers/select"

/**
 * Short EdgeR smoke. Assumes `baseURL` is the vhost (Playwright config),
 * not a product-specific path prefix. The API key stays in the test process.
 */
const password = "Cinzel#2026!"
const workspaceName = "EdgeR Pilot"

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
  return `edger-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function activateAccount(page: Page, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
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
  await expect(page).toHaveURL(/\/onboarding$/)
}

async function createWorkspace(page: Page, name: string) {
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function issueApiKey(page: Page) {
  await gotoHydrated(page, "/settings/api-keys")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  await panel.getByRole("textbox", { name: "Nome" }).fill("Smoke EdgeR")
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
  result?: {
    isError?: boolean
    protocolVersion?: string
    serverInfo?: { name?: string }
    structuredContent?: {
      items?: Array<{ id?: string; title?: string }>
    }
    tools?: Array<{ name: string }>
  }
}

function isPayload(value: unknown): value is JsonRpcPayload {
  return typeof value === "object" && value !== null
}

let rpcId = 0

async function rpc(
  request: APIRequestContext,
  origin: string,
  input: { key?: string; method: string; params?: unknown },
) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    origin,
  }
  if (input.key) headers.authorization = `Bearer ${input.key}`
  rpcId += 1
  const response = await request.post("/mcp", {
    data: {
      id: rpcId,
      jsonrpc: "2.0",
      method: input.method,
      params: input.params ?? {},
    },
    headers,
  })
  const text = await response.text()
  const line = text.split("\n").find((row) => row.startsWith("data:"))
  const parsed: unknown = JSON.parse(
    line ? line.slice("data:".length).trim() : text,
  )
  if (!isPayload(parsed)) throw new Error("MCP response is not JSON-RPC")
  return { payload: parsed, status: response.status() }
}

test("cadastro, issue persistida e MCP no vhost do EdgeR", async ({
  baseURL,
  page,
  request,
}) => {
  if (!baseURL) throw new Error("baseURL is required")
  const origin = new URL(baseURL).origin
  const title = `Persistida no EdgeR ${Date.now()}`

  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, workspaceName)

  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const issueId = page.url().split("/").at(-1) ?? ""
  expect(issueId).toMatch(/^[0-9a-f-]+$/)

  await gotoHydrated(page, "/issues")
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByRole("link", { name: title })).toBeVisible()

  const key = await issueApiKey(page)

  // Without a credential the transport refuses before any protocol traffic.
  const unauthenticated = await rpc(request, origin, { method: "initialize" })
  expect(unauthenticated.status).toBe(401)
  expect(unauthenticated.payload).toEqual({
    code: "UNAUTHORIZED",
    key: "errors.common.unauthorized",
  })

  const initialized = await rpc(request, origin, {
    key,
    method: "initialize",
    params: {
      capabilities: {},
      clientInfo: { name: "cinzel-edger-smoke", version: "0.0.0" },
      protocolVersion: "2025-06-18",
    },
  })
  expect(initialized.status).toBe(200)
  expect(initialized.payload.error).toBeUndefined()
  expect(typeof initialized.payload.result?.protocolVersion).toBe("string")
  expect(initialized.payload.result?.serverInfo?.name).toBe("cinzel")

  const listed = await rpc(request, origin, { key, method: "tools/list" })
  expect(listed.status).toBe(200)
  const names = (listed.payload.result?.tools ?? [])
    .map((tool) => tool.name)
    .sort()
  expect(names).toEqual(mcpToolNames)

  const listedIssues = await rpc(request, origin, {
    key,
    method: "tools/call",
    params: { arguments: {}, name: "list_issues" },
  })
  expect(listedIssues.status).toBe(200)
  expect(listedIssues.payload.error).toBeUndefined()
  expect(listedIssues.payload.result?.isError).toBeUndefined()
  expect(listedIssues.payload.result?.structuredContent?.items ?? []).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: issueId, title })]),
  )
})
