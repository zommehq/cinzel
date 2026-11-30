import { toolDefinition } from "@tanstack/ai"
import { z } from "zod"
import { ARTIFACT_KINDS } from "@/lib/artifact-fields"
import { INTAKE_MARKDOWN_MAX, INTAKE_TITLE_MAX } from "@/lib/intake-fields"
import { issuePriorities, issueStatuses } from "@/lib/issue-fields"
import {
  WEEKLY_UPDATE_DRAFT_KIND,
  type WeeklyDraftSource,
  type WeeklyMissingField,
  weeklyUpdateProposalSchema,
} from "@/lib/weekly-update-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import { proposeDraft } from "@/server/commands/agent-draft"
import { appendAgentRunEvent } from "@/server/commands/agent-run"
import { getArtifact } from "@/server/commands/artifact"
import { getIssue, searchIssues } from "@/server/commands/issue"
import { getProject, listProjects } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import type { agentRun } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { ValidationError } from "@/server/errors"
import { aiSecretKeys } from "./provider"
import { redactProviderValues } from "./redact"

type RunRecord = typeof agentRun.$inferSelect

interface ToolContext {
  actor: WorkspaceActor
  db: AppDatabase
  env: AppEnv
  run: RunRecord
}

const textSchema = z.string().trim().min(1)

async function auditTool<T>(
  context: ToolContext,
  name: string,
  input: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const keys = aiSecretKeys(context.env)
  await appendAgentRunEvent(context.db, context.run.id, {
    keys,
    name,
    payload: input,
    type: "tool_call",
  })
  try {
    const result = await work()
    await appendAgentRunEvent(context.db, context.run.id, {
      keys,
      name,
      payload: result,
      type: "tool_result",
    })
    return result
  } catch (error) {
    await appendAgentRunEvent(context.db, context.run.id, {
      keys,
      name,
      payload: {
        key: error instanceof Error ? error.message : "errors.common.unknown",
      },
      type: "error",
    })
    throw error
  }
}

/**
 * The draft payload is provider-controlled (it is parsed from the provider's
 * arguments), so the exact configured keys are redacted from its string
 * values before the draft row is written — the stored draft must never carry
 * a key, even though the draft is the record a human applies later.
 */
function redactedDraftPayload(context: ToolContext, payload: unknown) {
  return redactProviderValues(payload, aiSecretKeys(context.env))
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new ValidationError("errors.ai.promptInvalid")
  return result.data
}

export function createAgentTools(context: ToolContext) {
  const searchIssuesTool = toolDefinition({
    name: "search_issues",
    description:
      "Search issues by number, key, or title text; title matching ignores accents and word order and tolerates small typos, and key-like queries (a number or team prefix plus number) match the issue key. Optionally filter returned matches by team, status, or priority. Returns at most 20 issues.",
    inputSchema: z
      .object({
        priority: z.enum(issuePriorities).optional(),
        query: textSchema,
        status: z.enum(issueStatuses).optional(),
        teamId: z.string().trim().min(1).optional(),
      })
      .strict(),
  }).server(async (rawInput) => {
    const input = parse(
      z
        .object({
          priority: z.enum(issuePriorities).optional(),
          query: textSchema,
          status: z.enum(issueStatuses).optional(),
          teamId: z.string().trim().min(1).optional(),
        })
        .strict(),
      rawInput,
    )
    return auditTool(context, "search_issues", input, async () => {
      const matches = await searchIssues(
        context.db,
        context.env,
        context.actor,
        input.query,
        20,
      )
      return matches
        .filter(
          (item) =>
            (input.teamId === undefined || item.teamId === input.teamId) &&
            (input.status === undefined || item.status === input.status) &&
            (input.priority === undefined || item.priority === input.priority),
        )
        .slice(0, 20)
    })
  })

  const getIssueTool = toolDefinition({
    name: "get_issue",
    description: "Read one issue in the current workspace by its exact id.",
    inputSchema: z.object({ issueId: textSchema }).strict(),
  }).server(async (rawInput) => {
    const input = parse(z.object({ issueId: textSchema }).strict(), rawInput)
    return auditTool(context, "get_issue", input, () =>
      getIssue(context.db, { actor: context.actor, issueId: input.issueId }),
    )
  })

  const listProjectsTool = toolDefinition({
    name: "list_projects",
    description:
      "List projects in the current workspace. Optional query filters by project name. Returns at most 20 projects.",
    inputSchema: z
      .object({ query: z.string().trim().max(200).optional() })
      .strict(),
  }).server(async (rawInput) => {
    const input = parse(
      z.object({ query: z.string().trim().max(200).optional() }).strict(),
      rawInput,
    )
    return auditTool(context, "list_projects", input, async () => {
      const projects = await listProjects(context.db, context.actor)
      const query = input.query?.toLocaleLowerCase()
      return projects
        .filter(
          (project) =>
            !query || project.name.toLocaleLowerCase().includes(query),
        )
        .slice(0, 20)
    })
  })

  const getProjectTool = toolDefinition({
    name: "get_project",
    description: "Read one project in the current workspace by its exact id.",
    inputSchema: z.object({ projectId: textSchema }).strict(),
  }).server(async (rawInput) => {
    const input = parse(z.object({ projectId: textSchema }).strict(), rawInput)
    return auditTool(context, "get_project", input, () =>
      getProject(context.db, {
        actor: context.actor,
        projectId: input.projectId,
      }),
    )
  })

  const getArtifactTool = toolDefinition({
    name: "get_artifact",
    description: "Read one document in the current workspace by its exact id.",
    inputSchema: z.object({ artifactId: textSchema }).strict(),
  }).server(async (rawInput) => {
    const input = parse(z.object({ artifactId: textSchema }).strict(), rawInput)
    return auditTool(context, "get_artifact", input, () =>
      getArtifact(context.db, context.actor, input.artifactId),
    )
  })

  const proposeArtifactTool = toolDefinition({
    name: "propose_artifact",
    description:
      "Create a reviewable artifact draft. This does not create or update a product record.",
    inputSchema: z
      .object({
        bodyMarkdown: z.string().max(200_000),
        kind: z.enum(ARTIFACT_KINDS),
        title: z.string().trim().min(1).max(200),
      })
      .strict(),
  }).server(async (rawInput) => {
    const input = parse(
      z
        .object({
          bodyMarkdown: z.string().max(200_000),
          kind: z.enum(ARTIFACT_KINDS),
          title: z.string().trim().min(1).max(200),
        })
        .strict(),
      rawInput,
    )
    return auditTool(context, "propose_artifact", input, async () => {
      const draft = await proposeDraft(context.db, {
        kind: "artifact.create",
        payload: redactedDraftPayload(context, input),
        run: context.run,
      })
      return { draftId: draft.id, kind: draft.kind, status: draft.status }
    })
  })

  const proposeArtifactUpdateTool = toolDefinition({
    name: "propose_artifact_update",
    description:
      "Propose a revision of an existing document for human review. This does not update the document.",
    inputSchema: z
      .object({
        artifactId: textSchema,
        bodyMarkdown: z.string().max(200_000),
        title: z.string().trim().min(1).max(200).optional(),
      })
      .strict(),
  }).server(async (rawInput) => {
    const input = parse(
      z
        .object({
          artifactId: textSchema,
          bodyMarkdown: z.string().max(200_000),
          title: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
      rawInput,
    )
    return auditTool(context, "propose_artifact_update", input, async () => {
      const draft = await proposeDraft(context.db, {
        kind: "artifact.update",
        payload: redactedDraftPayload(context, input),
        run: context.run,
      })
      return { draftId: draft.id, kind: draft.kind, status: draft.status }
    })
  })

  const proposeIssueTool = toolDefinition({
    name: "propose_issue",
    description:
      "Propose an issue in one of the listed workspace teams for human review. This does not create the issue.",
    inputSchema: z
      .object({
        description: z.string().max(20_000).optional(),
        priority: z.enum(issuePriorities).optional(),
        teamId: textSchema,
        title: z.string().trim().min(1).max(200),
      })
      .strict(),
  }).server(async (rawInput) => {
    const input = parse(
      z
        .object({
          description: z.string().max(20_000).optional(),
          priority: z.enum(issuePriorities).optional(),
          teamId: textSchema,
          title: z.string().trim().min(1).max(200),
        })
        .strict(),
      rawInput,
    )
    return auditTool(context, "propose_issue", input, async () => {
      const draft = await proposeDraft(context.db, {
        kind: "issue.create",
        payload: redactedDraftPayload(context, input),
        run: context.run,
      })
      return { draftId: draft.id, kind: draft.kind, status: draft.status }
    })
  })

  const proposeIntakeTool = toolDefinition({
    name: "propose_intake",
    description:
      "Propose a new team Intake for human review. This creates only a pending draft; a human must approve it before an Intake exists.",
    inputSchema: z
      .object({
        context: z.string().max(INTAKE_MARKDOWN_MAX).optional(),
        expectedOutcome: z.string().max(INTAKE_MARKDOWN_MAX).optional(),
        teamId: textSchema,
        title: z.string().trim().min(1).max(INTAKE_TITLE_MAX),
      })
      .strict(),
  }).server(async (rawInput) => {
    const input = parse(
      z
        .object({
          context: z.string().max(INTAKE_MARKDOWN_MAX).optional(),
          expectedOutcome: z.string().max(INTAKE_MARKDOWN_MAX).optional(),
          teamId: textSchema,
          title: z.string().trim().min(1).max(INTAKE_TITLE_MAX),
        })
        .strict(),
      rawInput,
    )
    return auditTool(context, "propose_intake", input, async () => {
      const draft = await proposeDraft(context.db, {
        kind: "intake.create",
        payload: redactedDraftPayload(context, input),
        run: context.run,
      })
      return { draftId: draft.id, kind: draft.kind, status: draft.status }
    })
  })

  return [
    searchIssuesTool,
    getIssueTool,
    listProjectsTool,
    getProjectTool,
    getArtifactTool,
    proposeArtifactTool,
    proposeArtifactUpdateTool,
    proposeIssueTool,
    proposeIntakeTool,
  ] as const
}

/** The server-fixed context of one weekly generation. */
export interface WeeklyToolContext {
  missing: readonly WeeklyMissingField[]
  projectId: string
  sources: readonly WeeklyDraftSource[]
  windowEnd: Date
  windowStart: Date
}

/**
 * The propose tool of one weekly generation run. The model supplies only
 * the body and the suggested health: the project, the seven-day window and
 * the source references come from the server context (read through the
 * requesting actor's scoped commands), so the model can neither widen the
 * sources nor address another project. The result is a pending draft — a
 * human approval posts the update through the normal path.
 */
export function createWeeklyProjectUpdateTool(
  context: ToolContext & { weekly: WeeklyToolContext },
) {
  return toolDefinition({
    name: "propose_weekly_update",
    description:
      "Propose the weekly project update draft of the project in context for human review. The project, the seven-day window and the source records are fixed by the server; this tool only sets the body text and the suggested health. It creates a pending draft, never a project update. Call it exactly once.",
    inputSchema: weeklyUpdateProposalSchema,
  }).server(async (rawInput) => {
    const input = parse(weeklyUpdateProposalSchema, rawInput)
    return auditTool(
      context,
      "propose_weekly_update",
      { body: input.body, health: input.health },
      async () => {
        const draft = await proposeDraft(context.db, {
          kind: WEEKLY_UPDATE_DRAFT_KIND,
          payload: redactedDraftPayload(context, {
            body: input.body,
            health: input.health,
            missing: context.weekly.missing,
            projectId: context.weekly.projectId,
            sources: context.weekly.sources,
            windowEndMs: context.weekly.windowEnd.getTime(),
            windowStartMs: context.weekly.windowStart.getTime(),
          }),
          run: context.run,
        })
        return { draftId: draft.id, kind: draft.kind, status: draft.status }
      },
    )
  })
}
