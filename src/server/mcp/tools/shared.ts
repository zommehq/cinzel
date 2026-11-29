// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  type IssueQuery,
  issueQueryIdsMax,
  issueQuerySchema,
} from "@/lib/issue-query"
import {
  isProjectPlanningDate,
  isProjectTargetDate,
} from "@/lib/project-fields"
import type { ArtifactLinkInput } from "@/server/commands/artifact"
import {
  ARTIFACT_FIELD_FILTER_MAX_BYTES,
  isArtifactFieldFilterWithinLimit,
} from "@/server/commands/artifact"
import type { McpTool } from "../types"

/** Erases the input type so heterogeneous tools fit one catalog. */
export function tool<TInput>(definition: McpTool<TInput>): McpTool<unknown> {
  return definition as unknown as McpTool<unknown>
}

/**
 * `mine` / `assigneeUserId` / `teamId` are the pre-query shortcuts. The
 * canonical `assignee` and `team` win when both are present; `mine` wins
 * over `assigneeUserId` when `assignee` is absent (the previous tool).
 */
export function listIssuesQueryFromTool(input: {
  archived?: IssueQuery["archived"]
  assignee?: IssueQuery["assignee"]
  assigneeUserId?: string
  createdBy?: IssueQuery["createdBy"]
  cycle?: IssueQuery["cycle"]
  deleted?: IssueQuery["deleted"]
  group?: IssueQuery["group"]
  label?: IssueQuery["label"]
  layout?: IssueQuery["layout"]
  milestone?: IssueQuery["milestone"]
  mine?: boolean
  not?: IssueQuery["not"]
  order?: IssueQuery["order"]
  priority?: IssueQuery["priority"]
  project?: IssueQuery["project"]
  showSubIssues?: IssueQuery["showSubIssues"]
  status?: IssueQuery["status"]
  subscribed?: IssueQuery["subscribed"]
  team?: IssueQuery["team"]
  teamId?: string
}): IssueQuery {
  const { assignee, assigneeUserId, mine, team, teamId, ...rest } = input
  const resolvedAssignee =
    assignee ?? (mine ? ["me"] : assigneeUserId ? [assigneeUserId] : undefined)
  const resolvedTeam = team ?? teamId
  return {
    ...rest,
    ...(resolvedAssignee ? { assignee: [...resolvedAssignee] } : {}),
    ...(resolvedTeam ? { team: resolvedTeam } : {}),
  }
}

export const listIssuesInput = issueQuerySchema
  .extend({
    assigneeUserId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Shortcut mapped to assignee [id] when assignee is absent and mine is not true",
      ),
    mine: z
      .boolean()
      .optional()
      .describe('Shortcut mapped to assignee ["me"] when assignee is absent'),
    teamId: z
      .string()
      .min(1)
      .optional()
      .describe("Shortcut mapped to team when team is absent"),
  })
  .strict()
  .refine(
    (value) => {
      const mapped = listIssuesQueryFromTool(value)
      // Team length is not an id. The cap counts the shortcut assignee too.
      return issueQuerySchema.safeParse({
        assignee: mapped.assignee,
        createdBy: mapped.createdBy,
        cycle: mapped.cycle,
        label: mapped.label,
        milestone: mapped.milestone,
        project: mapped.project,
        subscribed: mapped.subscribed,
      }).success
    },
    { message: `at most ${issueQueryIdsMax} ids across filters` },
  )

export const artifactLinkTargetInput = z.discriminatedUnion("type", [
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of a project in this workspace, from list_projects or get_project",
        ),
      type: z
        .literal("project")
        .describe('Target kind "project": links the document to a project'),
    })
    .strict(),
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of an initiative in this workspace, from list_initiatives or get_initiative",
        ),
      type: z
        .literal("initiative")
        .describe(
          'Target kind "initiative": links the document to an initiative',
        ),
    })
    .strict(),
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of an issue in this workspace, from list_issues or get_issue (the id, not the DJA-12 key)",
        ),
      type: z
        .literal("issue")
        .describe('Target kind "issue": links the document to an issue'),
    })
    .strict(),
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of a project milestone in this workspace, from list_milestones",
        ),
      type: z
        .literal("milestone")
        .describe(
          'Target kind "milestone": links the document to a project milestone',
        ),
    })
    .strict(),
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of an intake in this workspace, from list_intakes or get_intake",
        ),
      type: z
        .literal("intake")
        .describe('Target kind "intake": links the document to an intake'),
    })
    .strict(),
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of an agent run in this workspace, from list_agent_runs or get_agent_run",
        ),
      type: z
        .literal("agent_run")
        .describe(
          'Target kind "agent_run": links the document to an agent run',
        ),
    })
    .strict(),
  z
    .object({
      id: z
        .string()
        .describe(
          "Id of an activity event in this workspace, from list_activity_link_options or list_workspace_activity",
        ),
      type: z
        .literal("activity_event")
        .describe(
          'Target kind "activity_event": links the document to an activity event',
        ),
    })
    .strict(),
  z
    .object({
      label: z
        .string()
        .optional()
        .describe(
          "Display text for the URL, at most 200 characters after trim (errors.artifact.labelTooLong); omitted or blank shows the URL itself",
        ),
      type: z
        .literal("url")
        .describe(
          'Target kind "url": links the document to an external web page',
        ),
      url: z
        .string()
        .describe(
          "Absolute http or https URL, at most 2048 characters; anything else fails with errors.artifact.urlInvalid. Query secrets are masked when the link is shown",
        ),
    })
    .strict(),
])

export const artifactLinkInput = z
  .object({
    target: artifactLinkTargetInput.describe(
      'What the document links to: { type, id } for a workspace record or { type: "url", url, label? } for an external page',
    ),
  })
  .strict()

export const artifactFieldFilterInput = z
  .object({
    key: z
      .string()
      .min(1)
      .max(ARTIFACT_FIELD_FILTER_MAX_BYTES)
      .describe(
        "Top-level key of the document's fields object to match (nested keys are not searched)",
      ),
    value: z
      .union([
        z
          .string()
          .max(ARTIFACT_FIELD_FILTER_MAX_BYTES)
          .describe("Text value that must equal the field exactly"),
        z.number().finite().describe("Number that must equal the field"),
        z.boolean().describe("Boolean that must equal the field"),
        z.null().describe("null matches a field stored as JSON null"),
      ])
      .describe(
        "Scalar the field must equal, with the same JSON type (string, number, boolean or null); key and value together must fit 16 KiB",
      ),
  })
  .strict()
  .refine(isArtifactFieldFilterWithinLimit)

export function artifactLinkInputForCommand(
  link: z.infer<typeof artifactLinkInput>,
): ArtifactLinkInput {
  if (link.target.type === "url") return { target: link.target }
  return { target: { id: link.target.id, type: link.target.type } }
}

export const issueIdShape = {
  issueId: z.string().min(1).describe("Issue id (not the PLA-12 key)"),
}

// Calendar-date input: the same `isProjectTargetDate` check the milestone and
// cycle commands apply, so the transport rejects what they would refuse.
export const isoDateInput = z.string().refine(isProjectTargetDate, {
  message: "date must be a valid calendar date YYYY-MM-DD",
})

// `update_project` dates: the same planning window the project command
// enforces (`isProjectPlanningDate`: a real civil date from 2000-01-01 up to
// the UTC day of now plus 20 years), so the transport refuses what the write
// would refuse. Start <= target stays the command's check.
export const projectPlanningDateInput = z
  .string()
  .refine((value) => isProjectPlanningDate(value), {
    message:
      "date must be a valid planning date YYYY-MM-DD (2000-01-01 up to now + 20 years)",
  })

export const emptyInput = z.object({}).strict()
