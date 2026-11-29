import { createRequire } from "node:module"
import { e2eDatabasePath } from "./helpers/local-database"

const require = createRequire(import.meta.url)
const Database = require("better-sqlite3") as typeof import("better-sqlite3")

import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from "@playwright/test"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

interface ToolResult {
  id: string
  members?: Array<{ id: string; kind: string; name: string }>
}

async function callTool({
  args = {},
  key,
  name,
  origin,
  request,
}: {
  args?: Record<string, unknown>
  key: string
  name: string
  origin: string
  request: APIRequestContext
}): Promise<ToolResult> {
  const response = await request.post("/mcp", {
    data: {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: args, name },
    },
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      origin,
    },
  })
  expect(response.status(), `${name} HTTP status`).toBe(200)
  const body = await response.text()
  const event = body.split("\n").find((line) => line.startsWith("data:"))
  const payload = JSON.parse(event ? event.slice(5).trim() : body)
  expect(payload.error, `${name} JSON-RPC error`).toBeUndefined()
  expect(payload.result?.isError, `${name} tool error`).not.toBe(true)
  const result = payload.result?.structuredContent
  if (!result || typeof result !== "object")
    throw new Error(`${name} returned no structured content`)
  return result
}

test("owner cria agente e chave; MCP comenta e atualiza prioridade com autoria e inbox próprias", async ({
  page,
  request,
  baseURL,
}) => {
  // Account activation, agent/key management and two MCP-to-inbox round trips.
  test.setTimeout(150_000)
  if (!baseURL) throw new Error("Missing local baseURL")
  const origin = new URL(baseURL).origin
  await gotoHydrated(page, "/sign-up")
  await page
    .getByRole("textbox", { name: "Nome", exact: true })
    .fill("Operador Agentes")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(
      `agent-owner-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`,
    )
  await page.getByRole("textbox", { name: "Senha" }).fill("Cinzel#2026!")
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const text = await page.locator("[data-dev-verification-code]").textContent()
  const code = text?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Missing development verification code")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Agentes E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page
    .getByRole("textbox", { name: "Título" })
    .fill("Card observado pelo operador")
  await page.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const issuePath = new URL(page.url()).pathname
  const issueId = issuePath.split("/").at(-1)
  if (!issueId) throw new Error("Missing issue id")
  await gotoHydrated(page, `${issuePath}?settings=agents`)
  const settings = page.getByTestId("settings-dialog")
  await settings
    .getByRole("textbox", { name: "Nome do agente" })
    .fill("Revisor Robô")
  await settings
    .getByRole("button", { name: "Criar agente", exact: true })
    .click()
  const agent = settings.locator("[data-agent-id]", { hasText: "Revisor Robô" })
  await expect(agent.locator('[data-slot="agent-badge"]')).toHaveText("Agente")
  await agent
    .getByRole("button", { name: "Chaves do agente", exact: true })
    .click()
  const keys = agent.getByTestId("agent-keys")
  await keys.getByRole("textbox", { name: "Nome da chave" }).fill("MCP Revisor")
  await keys.getByRole("checkbox", { name: "Ler workspace e projetos" }).check()
  await keys.getByRole("checkbox", { name: "Ler issues", exact: true }).check()
  await keys.getByRole("checkbox", { name: "Criar e editar issues" }).check()
  for (const label of [
    "Criar e editar projetos",
    "Criar e editar iniciativas",
    "Criar e editar documentos",
    "Criar e editar views",
  ]) {
    await keys.getByRole("checkbox", { name: label, exact: true }).check()
  }
  await keys.getByRole("spinbutton", { name: "Expiração (dias)" }).fill("30")
  await keys.getByRole("button", { name: "Criar chave", exact: true }).click()
  const secret = keys.getByTestId("agent-created-key")
  await expect(secret).toBeVisible()
  const key = await secret.getByRole("textbox").inputValue()
  const workspace = await callTool({
    key,
    name: "get_workspace",
    origin,
    request,
  })
  const owner = workspace.members?.find(
    (member) => member.name === "Operador Agentes",
  )
  if (!owner) throw new Error("Owner missing from workspace members")
  const bot = workspace.members?.find(
    (member) => member.kind === "agent" && member.name === "Revisor Robô",
  )
  if (!bot) throw new Error("Agent missing from workspace members")
  await secret.getByRole("button", { name: "Já guardei a chave" }).click()
  await expect(keys.getByTestId("agent-created-key")).toHaveCount(0)
  await callTool({
    args: {
      body: `Olá [@Operador Agentes](mention:${owner.id}), sou [@Revisor Robô](mention:${bot.id})`,
      issueId,
    },
    key,
    name: "add_comment",
    origin,
    request,
  })
  await callTool({
    args: { issueId, priority: "high" },
    key,
    name: "update_issue_priority",
    origin,
    request,
  })
  await gotoHydrated(page, issuePath)
  const comment = page.locator('[data-testid^="comment-row-"]', {
    hasText: "Revisor Robô",
  })
  await expect(comment.locator('[data-slot="agent-badge"]')).toHaveCount(2)
  const agentChip = comment.locator(
    `[data-slot="mention"][data-user-id="${bot.id}"]`,
  )
  await expect(agentChip.locator('[data-slot="agent-badge"]')).toHaveText(
    "Agente",
  )
  await expect(agentChip.locator("svg")).toBeVisible()
  await expect(
    comment.locator(
      `[data-slot="mention"][data-user-id="${owner.id}"] [data-slot="agent-badge"]`,
    ),
  ).toHaveCount(0)
  await gotoHydrated(page, "/inbox")
  const mention = page
    .getByTestId("notification-row")
    .filter({ hasText: "mencionou você" })
  await expect(mention).toContainText("Revisor Robô")
  await expect(mention.locator('[data-slot="agent-badge"]')).toHaveText(
    "Agente",
  )
  const priority = page
    .getByTestId("notification-row")
    .filter({ hasText: "alterou a prioridade" })
  await expect(priority).toContainText("Revisor Robô")
  await expect(priority.locator('[data-slot="agent-badge"]')).toHaveText(
    "Agente",
  )

  const project = await callTool({
    args: { name: "Agent-led project" },
    key,
    name: "create_project",
    origin,
    request,
  })
  await callTool({
    args: { projectId: project.id, leadUserId: bot.id },
    key,
    name: "update_project",
    origin,
    request,
  })
  const initiative = await callTool({
    args: { name: "Agent-owned initiative", ownerUserId: bot.id },
    key,
    name: "create_initiative",
    origin,
    request,
  })
  const document = await callTool({
    args: { title: "Agent-owned document", kind: "doc", ownerUserId: bot.id },
    key,
    name: "create_artifact",
    origin,
    request,
  })
  await callTool({
    args: { name: "Agent-owned view", query: {}, visibility: "workspace" },
    key,
    name: "create_view",
    origin,
    request,
  })
  const workspacePath = `/${issuePath.split("/")[1]}`
  const projectPath = `${workspacePath}/projects/${project.id}`
  await gotoHydrated(page, projectPath)
  await expect
    .soft(
      page
        .getByTestId("project-lead-chip")
        .locator('[data-slot="agent-badge"]'),
    )
    .toHaveText("Agente")
  await expect
    .soft(page.getByTestId("project-lead-chip").locator("svg"))
    .toBeVisible()
  for (const [path, row] of [
    ["projects", "[data-project-row]"],
    ["initiatives", '[data-testid="initiative-row"]'],
    ["documents", '[data-testid="artifact-row"]'],
    ["views", '[data-testid="views-index-row"]'],
  ]) {
    await gotoHydrated(page, `${workspacePath}/${path}`)
    const summary = page.locator(row).filter({
      hasText:
        path === "projects"
          ? "Agent-led project"
          : `Agent-owned ${path === "initiatives" ? "initiative" : path === "documents" ? "document" : "view"}`,
    })
    await expect
      .soft(summary.locator('[data-slot="agent-badge"]'))
      .toHaveText("Agente")
  }
  await gotoHydrated(page, `${projectPath}?settings=members`)
  const agentMember = settings.locator("li").filter({ hasText: "Revisor Robô" })
  await expect(agentMember).toBeVisible()
  await expect
    .soft(agentMember.getByRole("button", { name: "Remover", exact: true }))
    .toHaveCount(0)
  await gotoHydrated(page, `${projectPath}?settings=agents`)
  const refreshedAgent = page.locator("[data-agent-id]", {
    hasText: "Revisor Robô",
  })
  await refreshedAgent
    .getByRole("button", { name: "Desativar", exact: true })
    .click()
  await expect(
    refreshedAgent.getByText("Desativado", { exact: true }),
  ).toBeVisible()
  await settings.getByRole("button", { name: "Fechar", exact: true }).click()
  for (const [path, selector] of [
    [projectPath, '[data-testid="project-lead"]'],
    [
      `${workspacePath}/initiatives/${initiative.id}`,
      '[data-testid="initiative-detail-owner"]',
    ],
    [`${workspacePath}/documents/${document.id}`, "#artifact-owner"],
  ]) {
    await gotoHydrated(page, path)
    const selected = page.locator(selector)
    await expect.soft(selected).toContainText("Revisor Robô")
    await expect
      .soft(selected.locator('[data-slot="agent-badge"]'))
      .toHaveText("Agente")
    await expect.soft(selected.locator("svg")).toBeVisible()
    await selected.click()
    await expect
      .soft(page.getByRole("option", { name: /Revisor Robô/ }))
      .toHaveCount(0)
    await page.keyboard.press("Escape")
  }
  await gotoHydrated(page, issuePath)
  await page.getByTestId("picker-assignee").click()
  await expect(page.getByRole("option", { name: "Revisor Robô" })).toHaveCount(
    0,
  )
  await page.keyboard.press("Escape")
  // The real creator DELETE/key/history boundary is covered by the server
  // regression; this local fixture isolates its resulting UI state.
  const db = new Database(e2eDatabasePath())
  try {
    db.prepare(
      "update user set agentOwnerUserId = null, banned = 0 where id = ?",
    ).run(bot.id)
    await gotoHydrated(page, `${issuePath}?settings=agents`)
    const orphan = page.locator("[data-agent-id]", { hasText: "Revisor Robô" })
    await expect(orphan.getByText("Desativado", { exact: true })).toBeVisible()
    await expect(orphan).toContainText("Sem dono")
    const denied = await request.post("/mcp", {
      headers: { authorization: `Bearer ${key}`, origin },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    })
    expect(denied.status()).toBe(401)
    await orphan.getByRole("button", { name: "Reativar", exact: true }).click()
    await expect(orphan.getByText("Desativado", { exact: true })).toHaveCount(0)
    await expect(orphan).toContainText("Dono: Operador Agentes")
    expect(
      db.prepare("select agentOwnerUserId from user where id = ?").get(bot.id),
    ).toEqual({ agentOwnerUserId: owner.id })
    await callTool({ key, name: "get_workspace", origin, request })
    await gotoHydrated(page, issuePath)
    await expect(
      page.locator('[data-testid^="comment-row-"]', {
        hasText: "Revisor Robô",
      }),
    ).toBeVisible()
  } finally {
    db.prepare(
      "update user set agentOwnerUserId = ?, banned = 1 where id = ?",
    ).run(owner.id, bot.id)
    db.close()
  }
})
