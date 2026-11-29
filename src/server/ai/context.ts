import type { AgentContext, AgentContextType } from "@/lib/agent-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import { getArtifact } from "@/server/commands/artifact"
import { searchRelatedTargets } from "@/server/commands/embedding"
import { getInitiative } from "@/server/commands/initiative"
import { getIssue, listComments, listIssues } from "@/server/commands/issue"
import { getProject } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import type { AppEnv } from "@/server/env"
import { ValidationError } from "@/server/errors"
import { redactForAudit } from "./redact"

const CONTEXT_MAX_CHARS = 6_000
const CONTEXT_SEPARATOR = "\n\n---\n\n"
/** Related targets added by the RAG pass, on top of the context summary. */
const RELATED_MAX = 5

export interface RunContextInput {
  contextId?: string | null
  contextType: AgentContextType
  contexts?: AgentContext[]
}

function safeText(value: unknown): string {
  const redacted = redactForAudit(String(value ?? ""))
  return typeof redacted === "string" ? redacted : ""
}

function limitContext(value: string, maxChars: number) {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`
}

function legacyContext(input: RunContextInput): AgentContext[] {
  if (input.contextType === "none" || !input.contextId) return []
  return [{ id: input.contextId, type: input.contextType }]
}

function contextBudgets(count: number) {
  const separatorChars = CONTEXT_SEPARATOR.length * Math.max(0, count - 1)
  const availableChars = CONTEXT_MAX_CHARS - separatorChars
  const base = Math.floor(availableChars / count)
  const remainder = availableChars % count
  return Array.from({ length: count }, (_, index) =>
    index < remainder ? base + 1 : base,
  )
}

/**
 * Builds a compact, read-only context summary. All source reads go through
 * workspace-scoped commands, so an inaccessible context fails with the same
 * 404 as the corresponding product read.
 *
 * When embeddings are available, a related work section is appended: the top
 * related issues and documents of the context target (cosine over the
 * index, trashed targets excluded, the target itself excluded), each as
 * title, key and a short excerpt. The whole summary — related section
 * included — passes the same redaction and size limit as before; a RAG
 * failure (AI disabled, provider error) only drops the section, never the
 * run.
 */
async function loadSingleRunContext(
  db: AppDatabase,
  actor: WorkspaceActor,
  context: AgentContext,
  env: AppEnv,
): Promise<string> {
  let summary = ""
  let relatedQuery = ""
  switch (context.type) {
    case "project": {
      const [project, issues] = await Promise.all([
        getProject(db, { actor, projectId: context.id }),
        listIssues(db, actor, { project: [context.id] }, { limit: 10 }),
      ])
      summary = [
        `Project: ${project.name}`,
        `Status: ${project.status}`,
        `Health: ${project.healthState}`,
        `Description: ${project.description}`,
        "Recent issues:",
        ...issues.map(
          (item) => `- ${item.key}: ${item.title} (${item.status})`,
        ),
      ].join("\n")
      relatedQuery = `${project.name}\n${project.description}`
      break
    }
    case "issue": {
      const issue = await getIssue(db, { actor, issueId: context.id })
      // A trashed issue is out of every read except the trash and its own
      // page; a new run context is a new read, so it is refused here. The
      // audit rows of historical runs are untouched — only new context
      // builds see this refusal.
      if (issue.deletedAt !== null) {
        throw new ValidationError("errors.issue.deleted")
      }
      const comments = await listComments(db, {
        actor,
        issueId: context.id,
      })
      summary = [
        `Issue: ${issue.key} ${issue.title}`,
        `Status: ${issue.status}`,
        `Priority: ${issue.priority}`,
        `Description: ${issue.description}`,
        "Recent comments:",
        ...comments
          .slice(-5)
          .map((item) => `- ${item.authorName}: ${item.body}`),
      ].join("\n")
      relatedQuery = `${issue.key} ${issue.title}\n${issue.description}`
      break
    }
    case "artifact": {
      const artifact = await getArtifact(db, actor, context.id)
      summary = [
        `Artifact: ${artifact.title}`,
        `Kind: ${artifact.kind}`,
        `Version: ${artifact.currentVersion}`,
        `Body:\n${artifact.bodyMarkdown}`,
      ].join("\n")
      relatedQuery = `${artifact.title}\n${artifact.bodyMarkdown}`
      break
    }
    case "initiative": {
      const initiative = await getInitiative(db, {
        actor,
        initiativeId: context.id,
      })
      summary = [
        `Initiative: ${initiative.name}`,
        `Status: ${initiative.status}`,
        `Description: ${initiative.description}`,
        "Projects:",
        ...initiative.projects.map((item) => `- ${item.name} (${item.status})`),
      ].join("\n")
      relatedQuery = `${initiative.name}\n${initiative.description}`
      break
    }
  }

  try {
    const related = await searchRelatedTargets(
      db,
      env,
      actor,
      relatedQuery,
      RELATED_MAX,
      { excludeIds: [context.id] },
    )
    if (related.length > 0) {
      summary = [
        summary,
        "Related work:",
        ...related.map((item) =>
          [
            `- [${item.type}] ${item.key ?? item.id} ${item.title}`,
            ...(item.body ? [`  ${item.body.trim()}`] : []),
          ].join("\n"),
        ),
      ].join("\n")
    }
  } catch {
    // The related section is best effort; the context summary stands alone.
  }

  return safeText(summary)
}

export async function loadRunContext(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: RunContextInput,
  env: AppEnv,
): Promise<string> {
  const contexts = input.contexts ?? legacyContext(input)
  if (contexts.length === 0) return ""

  const summaries = await Promise.all(
    contexts.map((context) => loadSingleRunContext(db, actor, context, env)),
  )
  // Reserve the separators before dividing the 6,000-character budget. Each
  // item receives an equal share (the first items get one spare char when it
  // does not divide evenly), so every selected context remains represented.
  const budgets = contextBudgets(contexts.length)
  return summaries
    .map((summary, index) => limitContext(summary, budgets[index]))
    .join(CONTEXT_SEPARATOR)
}
