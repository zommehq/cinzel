// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { AGENT_CONTEXT_TYPES } from "@/lib/agent-fields"
import {
  applyDraft,
  rejectAgentRun,
  rejectDraft,
} from "@/server/commands/agent-draft"
import {
  getAgentRun,
  listAgentRuns,
  listPendingAgentDraftRuns,
  setAgentRunFeedback,
} from "@/server/commands/agent-run"
import type { McpTool } from "../types"
import { tool } from "./shared"

/**
 * The agent area: the workspace's AI runs and the drafts waiting for a
 * decision. Reads are the whole-workspace runs; decisions and feedback are
 * accountable writes — the command records `decidedBy` as the key's user and
 * keeps the `ai_agent` kind in the audit trail.
 */
export const AGENT_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the workspace's AI runs, newest first, with the optional context, cursor and limit filters (limit 1..50, default 20). Returns { items, nextCursor }; each item is the run row (id, status running/completed/failed/cancelled, reviewStatus pending/reviewed, prompt, contextType, contextId, contexts (ordered { type, id } list, up to five; legacy runs fall back to their primary context), provider/model, feedback, timestamps). Pass nextCursor back to page. The runs of other workspaces never appear. Use list_pending_agent_runs to find runs with drafts waiting for a decision, and get_agent_run for events and drafts. A malformed or non-canonical cursor fails with VALIDATION errors.common.unknown; pass only the nextCursor this tool returned.",
    id: "list_agent_runs",
    input: z
      .object({
        contextId: z
          .string()
          .max(64)
          .optional()
          .describe(
            "Only runs started on this record id (the issue, project, artifact or initiative id, not a key); pair it with contextType, since ids are not unique across types",
          ),
        contextType: z
          .enum(AGENT_CONTEXT_TYPES)
          .optional()
          .describe(
            "Only runs started with this context: none (no record), project, issue, artifact (document) or initiative; omitted lists every context",
          ),
        cursor: z
          .string()
          .max(256)
          .optional()
          .describe(
            "nextCursor from the previous list_agent_runs page; omit for the first page",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Page size, 1 to 50; default 20"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      listAgentRuns(db, actor, {
        contextId: input.contextId,
        contextType: input.contextType,
        cursor: input.cursor,
        limit: input.limit,
      }),
    scope: "agent:read",
    title: "List agent runs",
  }),
  tool({
    description:
      "Lists the workspace's runs that still have pending AI drafts, newest first, grouped by run: [{ runId, draftCount, prompt, startedAt }] (up to 6 runs, default 6; no paging). Use it to find runs waiting for a decision, then call get_agent_run to read the drafts and apply_agent_draft or reject_agent_draft each one, or reject_agent_run to reject them all.",
    id: "list_pending_agent_runs",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(6)
          .optional()
          .describe("How many runs to return, 1 to 6; default 6"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      listPendingAgentDraftRuns(db, actor, { limit: input.limit }),
    scope: "agent:read",
    title: "List pending agent runs",
  }),
  tool({
    description:
      "Returns one AI run with contexts (ordered { type, id } list, up to five; legacy runs fall back to their primary context, or [] for none), its events (tool_call, tool_result, text, model_fallback, error, in order; model_fallback reports attempt_failed for a failed model or turn_budget if the deadline prevents another attempt, without asserting that a next request started. Both include model, category and HTTP status when available. The terminal error includes a key and, for a model failure, model, category and HTTP status when available), drafts (id, kind artifact.create/artifact.update/intake.create/issue.create/project.update, status pending/applying/applied/rejected, payload, decision fields) and the skill versions it used. Pending drafts are decided with apply_agent_draft or reject_agent_draft. runId comes from list_agent_runs or list_pending_agent_runs; an unknown run or one of another workspace is NOT_FOUND errors.agentRun.notFound.",
    id: "get_agent_run",
    input: z
      .object({
        runId: z
          .string()
          .min(1)
          .max(64)
          .describe(
            "Run id from list_agent_runs or list_pending_agent_runs (runId)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => getAgentRun(db, actor, input.runId),
    scope: "agent:read",
    title: "Get agent run",
  }),
  tool({
    description:
      "Applies a pending AI draft as the decision of the key's user and returns the decided draft (status applied, decidedByUserId, appliedRecordId). By kind it creates a draft document (artifact.create), updates the document's title/body (artifact.update), creates an issue (issue.create, put in the run's project when the run had one), creates an intake (intake.create), or publishes a weekly update to the run's project (project.update). Optional edits follow the draft's own payload; a second decision on the same draft is a conflict (the decision is CAS-guarded): CONFLICT errors.draft.alreadyDecided; an unknown draftId or one of another workspace is NOT_FOUND errors.draft.notFound. CONFLICT errors.draft.stale: the document changed since the draft was made, so reject it. VALIDATION errors.draft.invalidPayload: edits with keys the kind does not allow. VALIDATION errors.projectUpdate.projectClosed: the weekly draft targets a closed project. When the apply write fails, the decision is not recorded. draftId comes from get_agent_run's drafts.",
    id: "apply_agent_draft",
    input: z
      .object({
        draftId: z
          .string()
          .min(1)
          .max(64)
          .describe("Id of a pending draft, from get_agent_run drafts[].id"),
        edits: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Changes merged over the draft payload before applying, only these keys: title and bodyMarkdown (artifact.create, artifact.update); title and description (issue.create); title, context, expectedOutcome and teamId (intake.create); body and health (project.update, health is on_track, at_risk or off_track). The merged payload is validated again. Omitted or {} applies the draft as proposed",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      applyDraft(db, actor, { draftId: input.draftId, edits: input.edits }),
    scope: "agent:write",
    title: "Apply agent draft",
  }),
  tool({
    description:
      "Rejects a pending AI draft with an optional reason (kept for the audit, redacted) and returns the decided draft (status rejected, decidedByUserId). No proposed record is created: the draft is rejected, an agent_draft.rejected activity is recorded and the run's reviewStatus is recomputed (reviewed once no draft of the run is pending or being applied). A second decision on the same draft is a conflict (CONFLICT errors.draft.alreadyDecided); an unknown draftId is NOT_FOUND errors.draft.notFound. To reject every pending draft of a run at once use reject_agent_run. draftId comes from get_agent_run's drafts.",
    id: "reject_agent_draft",
    input: z
      .object({
        draftId: z
          .string()
          .min(1)
          .max(64)
          .describe("Id of a pending draft, from get_agent_run drafts[].id"),
        reason: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Why the draft was rejected, at most 500 characters; secrets are redacted before it is stored. Omitted stores no reason",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      rejectDraft(db, actor, { draftId: input.draftId, reason: input.reason }),
    scope: "agent:write",
    title: "Reject agent draft",
  }),
  tool({
    description:
      "Rejects every pending draft of a run in one call with an optional reason and returns the run; a run without pending drafts is a no-op that returns the run. Use reject_agent_draft to reject a single draft. runId comes from list_agent_runs or list_pending_agent_runs; an unknown run is NOT_FOUND errors.agentRun.notFound.",
    id: "reject_agent_run",
    input: z
      .object({
        reason: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Why the drafts were rejected, stored on each one, at most 500 characters and redacted; omitted stores no reason",
          ),
        runId: z
          .string()
          .min(1)
          .max(64)
          .describe(
            "Run id from list_agent_runs or list_pending_agent_runs (runId)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      rejectAgentRun(db, actor, { reason: input.reason, runId: input.runId }),
    scope: "agent:write",
    title: "Reject agent run",
  }),
  tool({
    description:
      "Records an up/down vote and an optional note (up to 2000 characters, redacted for the audit) on an AI run and returns the updated run. This is the skill-improvement feedback the product learns from. A new call replaces the previous vote and note. runId comes from list_agent_runs; an unknown run is NOT_FOUND errors.agentRun.notFound.",
    id: "set_agent_run_feedback",
    input: z
      .object({
        feedback: z
          .enum(["up", "down"])
          .describe(
            "Vote on the run's result: up (useful) or down (not useful)",
          ),
        note: z
          .string()
          .max(2000)
          .optional()
          .describe(
            "Free-text comment on the run, at most 2000 characters, redacted before storage; omitted clears any previous note",
          ),
        runId: z
          .string()
          .min(1)
          .max(64)
          .describe("Run id from list_agent_runs"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setAgentRunFeedback(db, actor, {
        feedback: input.feedback,
        note: input.note,
        runId: input.runId,
      }),
    scope: "agent:write",
    title: "Set agent run feedback",
  }),
]
