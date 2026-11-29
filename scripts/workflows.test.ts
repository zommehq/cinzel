// Contrato público dos workflows do repositório (uma camada antes do CI
// rodar): runner com fallback ubuntu-24.04, actions fixadas por SHA,
// nenhuma gatilho de PR com escrita na org, nenhuma expressão de evento
// direto num run:, permissões explícitas no topo.
// Sem rede: lê os arquivos e falha se o conteúdo deles mude sem a decisão.

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { parseAllDocuments } from "yaml"

const ROOT = join(__dirname, "..")
const WF_DIR = join(ROOT, ".github", "workflows")
// biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
const EXPECTED_RUNNER = "${{ vars.CI_RUNNER || 'ubuntu-24.04' }}"

// biome-ignore lint/suspicious/noExplicitAny: YAML parseado sem schema; os testes acessam chaves aninhadas
type Workflow = Record<string, any> & { jobs?: Record<string, any> }

function workflowFiles(): string[] {
  return readdirSync(WF_DIR)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort()
}

function parse(name: string): { text: string; workflow: Workflow } {
  const text = readFileSync(join(WF_DIR, name), "utf8")
  const [document] = parseAllDocuments(text)
  if (!document) throw new Error(`${name}: vazio`)
  return { text, workflow: document.toJSON() as Workflow }
}

function stepsOf(
  workflow: Workflow,
): { name?: string; uses?: string; run?: string }[] {
  const steps: { name?: string; uses?: string; run?: string }[] = []
  for (const job of Object.values(workflow.jobs ?? {})) {
    for (const step of job?.steps ?? []) steps.push(step)
  }
  return steps
}

test("todo workflow tem runs-on com fallback ubuntu-24.04", () => {
  for (const name of workflowFiles()) {
    const { workflow } = parse(name)
    const jobs = workflow.jobs ?? {}
    expect(Object.keys(jobs).length, name).toBeGreaterThan(0)
    for (const [jobName, job] of Object.entries(jobs)) {
      expect(job?.["runs-on"], `${name}/${jobName}`).toBe(EXPECTED_RUNNER)
    }
  }
})

test("toda action está fixada num SHA de 40 caracteres", () => {
  for (const name of workflowFiles()) {
    const { workflow } = parse(name)
    const uses = stepsOf(workflow).flatMap((step) =>
      step.uses ? [step.uses] : [],
    )
    expect(uses.length, name).toBeGreaterThan(0)
    for (const pin of uses) {
      expect(pin, `${name}: ${pin}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
    }
  }
})

test("nenhum workflow usa pull_request_target, workflow_run ou issue_comment", () => {
  for (const name of workflowFiles()) {
    const { text } = parse(name)
    expect(text, name).not.toContain("pull_request_target")
    expect(text, name).not.toContain("workflow_run")
    expect(text, name).not.toContain("issue_comment")
  }
})

test("todo workflow tem permissions: no topo", () => {
  for (const name of workflowFiles()) {
    const { workflow } = parse(name)
    expect(workflow?.permissions, name).toBeDefined()
    expect(typeof workflow.permissions, name).toBe("object")
    expect(workflow.permissions.contents, name).toBe("read")
  }
})

test("nenhum run: usa github. direto", () => {
  for (const name of workflowFiles()) {
    const { workflow } = parse(name)
    for (const step of stepsOf(workflow)) {
      // os valores do contexto chegam por env:, nunca direto no run:
      expect(step.run ?? "", `${name}: ${step.name ?? "<step>"}`).not.toContain(
        "${{ github.",
      )
    }
  }
})

// Num repositório público, um PR de fork roda o código do fork. Todo passo
// de um workflow disparado por pull_request que toca um segredo ou escreve
// no PR (actions/github-script) só roda num push ou num PR do próprio
// repositório. O GitHub já não entrega segredos a forks; esta guarda impede
// que uma edição futura tire a segunda barreira com o CI verde.
const SAME_REPOSITORY_GATE =
  "(github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository)"

function triggeredByPullRequest(workflow: Workflow): boolean {
  const on = workflow.on ?? workflow.true
  if (typeof on === "string") return on === "pull_request"
  if (Array.isArray(on)) return on.includes("pull_request")
  return Boolean(on && typeof on === "object" && "pull_request" in on)
}

test("em workflow de PR, passo com segredo ou que escreve no PR só roda no próprio repositório", () => {
  let guarded = 0
  for (const name of workflowFiles()) {
    const { workflow } = parse(name)
    if (!triggeredByPullRequest(workflow)) continue
    for (const step of stepsOf(workflow) as Record<string, unknown>[]) {
      const touchesSecret = JSON.stringify({
        env: step.env,
        with: step.with,
      }).includes("secrets.")
      const writesToPullRequest = String(step.uses ?? "").startsWith(
        "actions/github-script@",
      )
      if (!touchesSecret && !writesToPullRequest) continue
      guarded++
      expect(
        String(step.if ?? ""),
        `${name}: ${step.name ?? "<step>"}`,
      ).toContain(SAME_REPOSITORY_GATE)
    }
  }
  // ci.yml tem quatro uploads com segredo e design.yml um comentário no PR
  expect(guarded).toBeGreaterThanOrEqual(5)
})

// Mutation captured: release flow (rule of 2026-11-29, draft amendment). Issue
// pull requests target a release/** branch and still run CI; the e2e jobs run on
// the release pull request into main only when it is not a draft (ready_for_review
// starts them), and on the push to main. Dropping release/** or ready_for_review
// from the trigger, the draft or base_ref condition, the push branch, or the
// per-shard concurrency group must fail.
test("o CI roda em PR para release/** e os jobs e2e só fora do draft com base main, ou no push na main", () => {
  const { workflow } = parse("ci.yml")
  const on = (workflow.on ?? workflow.true) as Record<
    string,
    { branches?: string[]; types?: string[] }
  >
  expect(on.pull_request?.branches).toEqual(["main", "release/**"])
  expect(on.pull_request?.types).toEqual([
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
  ])
  expect(on.push?.branches).toEqual(["main"])
  const jobs = workflow.jobs as Record<
    string,
    {
      if?: string
      concurrency?: { group?: string; "cancel-in-progress"?: boolean }
    }
  >
  for (const name of ["e2e", "edger-smoke"]) {
    expect(jobs[name]?.if, name).toBe(
      "github.event_name == 'push' || (github.event.pull_request.draft == false && github.base_ref == 'main')",
    )
    expect(jobs[name]?.concurrency?.["cancel-in-progress"], name).toBe(true)
  }
  // Each group is per pull request (or ref on push), so a new commit cancels
  // the stale run of the same pull request; the four e2e shards must not share
  // one group, or they cancel each other.
  expect(jobs.e2e?.concurrency?.group).toBe(
    "e2e-${{ github.event.pull_request.number || github.ref }}-${{ matrix.shard }}",
  )
  expect(jobs["edger-smoke"]?.concurrency?.group).toBe(
    "edger-smoke-${{ github.event.pull_request.number || github.ref }}",
  )
})
