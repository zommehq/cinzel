// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  INTAKE_CLARIFICATION_TEXT_MAX,
  INTAKE_DECLINE_REASON_MAX,
  INTAKE_MARKDOWN_MAX,
  INTAKE_PROMOTION_TARGET_TYPES,
  INTAKE_TITLE_MAX,
} from "@/lib/intake-fields"
import {
  createIntake,
  declineIntake,
  getIntake,
  listIntakes,
  markIntakeDuplicate,
  promoteIntake,
  requestIntakeClarification,
  respondToIntakeClarification,
  resumeIntake,
  snoozeIntake,
} from "@/server/commands/intake"
import type { McpTool } from "../types"
import { tool } from "./shared"

// Since the operator decision 2026-10-02 ("Liberar tudo"), API-key agents
// may capture intakes: createIntake/applyIntakeDraft accept accountable
// actors (human, or ai_agent with a credentialId — commands/actor.ts).

/** Tools of the `intakes` (triage) area. */
export const INTAKE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Captures a new intake (triage item) for a team: title is required (trimmed, up to 200 chars), context and expectedOutcome are optional markdown (up to 200000 chars each). teamId comes from get_workspace. The intake starts open and appears in list_intakes; use the other intake tools to triage it. Records the acting API key as the author. Returns the intake detail. Errors: VALIDATION errors.issue.titleRequired, errors.issue.titleTooLong, errors.intake.textTooLong; NOT_FOUND errors.common.notFound for a team outside the workspace.",
    id: "create_intake",
    input: z
      .object({
        context: z
          .string()
          .max(INTAKE_MARKDOWN_MAX)
          .optional()
          .describe(
            "Markdown background: the problem, who asked and why, at most 200,000 characters; omitted leaves it empty",
          ),
        expectedOutcome: z
          .string()
          .max(INTAKE_MARKDOWN_MAX)
          .optional()
          .describe(
            "Markdown description of the result the requester expects, at most 200,000 characters; omitted leaves it empty",
          ),
        teamId: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Id of the team whose triage queue receives it, from get_workspace",
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(INTAKE_TITLE_MAX)
          .describe(
            "Short summary of the request, 1 to 200 characters after trimming",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => createIntake(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Create intake",
  }),
  tool({
    description:
      "Lists the intake (triage) items of one team, newest first, with their status, origin, team and snooze state. teamId comes from get_workspace. Statuses: open (to triage), needs_info (waiting for an answer), snoozed, declined, duplicate, promoted. Returns { items } with every intake of the team (no paging); snoozed items stay listed with snoozeExpired true once their time has passed. Use get_intake for one item with its clarifications and promotion.",
    id: "list_intakes",
    input: z
      .object({
        teamId: z
          .string()
          .min(1)
          .describe("Id of the team whose intakes to list, from get_workspace"),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listIntakes(db, { actor, teamId: input.teamId }),
    }),
    scope: "intakes:read",
    title: "List intakes",
  }),
  tool({
    description:
      "Reads one intake with its clarifications (questions and responses), promotion target with navigation path, and whether a snooze expired. `origin` is the source (ai_agent only for an intake created from an applied AI draft); `capturedBy.kind` is who performed the creation (the human or API-key agent that captured it, or the human who applied the draft). Intake ids come from list_intakes. An unknown id is NOT_FOUND errors.common.notFound.",
    id: "get_intake",
    input: z
      .object({
        intakeId: z
          .string()
          .min(1)
          .describe("Intake id from list_intakes or create_intake"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      getIntake(db, { actor, intakeId: input.intakeId }),
    scope: "intakes:read",
    title: "Get intake",
  }),
  tool({
    description:
      "Asks the intake creator for more information and moves the intake from open to needs_info. question is required (trimmed, up to 200000 chars). Only an open intake accepts a clarification. Returns the updated intake detail. The answer comes back through respond_intake_clarification. Unknown intake: NOT_FOUND errors.common.notFound; wrong status: CONFLICT errors.common.conflict (re-read with get_intake).",
    id: "request_intake_clarification",
    input: z
      .object({
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe("Id of an open intake, from list_intakes or get_intake"),
        question: z
          .string()
          .trim()
          .min(1)
          .max(INTAKE_CLARIFICATION_TEXT_MAX)
          .describe(
            "What the triager needs to know, 1 to 200,000 characters after trimming",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      requestIntakeClarification(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Request intake clarification",
  }),
  tool({
    description:
      "Answers the newest unanswered clarification of a needs_info intake and moves it back to open. clarificationId and intakeId come from get_intake; answering an older or already answered question fails with CONFLICT. Returns the updated intake detail. Unknown intake: NOT_FOUND errors.common.notFound; wrong status: CONFLICT errors.common.conflict (re-read with get_intake).",
    id: "respond_intake_clarification",
    input: z
      .object({
        clarificationId: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Id of the newest unanswered clarification, from get_intake clarifications",
          ),
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Id of the needs_info intake, from list_intakes or get_intake",
          ),
        response: z
          .string()
          .trim()
          .min(1)
          .max(INTAKE_CLARIFICATION_TEXT_MAX)
          .describe(
            "Answer to the question, 1 to 200,000 characters after trimming",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      respondToIntakeClarification(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Respond to intake clarification",
  }),
  tool({
    description:
      "Snoozes an open intake until snoozedUntil (an ISO-8601 date-time strictly in the future); the queue hides it until the snooze expires. Returns the updated intake detail; resume_intake brings it back. The status stays snoozed after the time passes (get_intake and list_intakes then show snoozeExpired true) until resume_intake. A time not in the future is VALIDATION errors.intake.snoozeMustBeFuture. Unknown intake: NOT_FOUND errors.common.notFound; wrong status: CONFLICT errors.common.conflict (re-read with get_intake).",
    id: "snooze_intake",
    input: z
      .object({
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe("Id of an open intake, from list_intakes or get_intake"),
        snoozedUntil: z.iso
          .datetime({ offset: true })
          .describe(
            "When the intake should come back, an ISO-8601 date-time with Z or an offset (2026-11-01T09:00:00Z), strictly in the future",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      snoozeIntake(db, {
        actor,
        intakeId: input.intakeId,
        snoozedUntil: new Date(input.snoozedUntil),
      }),
    scope: "intakes:write",
    title: "Snooze intake",
  }),
  tool({
    description:
      "Moves a snoozed intake back to open and clears the snooze time. Only works while the intake is snoozed (expired or not); anything else fails with CONFLICT (errors.common.conflict). Returns the updated intake detail.",
    id: "resume_intake",
    input: z
      .object({
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe("Id of a snoozed intake, from list_intakes or get_intake"),
      })
      .strict(),
    run: ({ actor, db }, input) => resumeIntake(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Resume intake",
  }),
  tool({
    description:
      "Declines an open or needs_info intake with a reason (trimmed, up to 200000 chars) so it is kept but never triaged again. Returns the updated intake detail; a declined intake cannot be snoozed, resumed or promoted. Unknown intake: NOT_FOUND errors.common.notFound; wrong status: CONFLICT errors.common.conflict (re-read with get_intake).",
    id: "decline_intake",
    input: z
      .object({
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Id of an open or needs_info intake, from list_intakes or get_intake",
          ),
        reason: z
          .string()
          .trim()
          .min(1)
          .max(INTAKE_DECLINE_REASON_MAX)
          .describe(
            "Why the request will not be done, 1 to 200,000 characters after trimming; kept on the intake",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => declineIntake(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Decline intake",
  }),
  tool({
    description:
      "Marks an open intake as a duplicate of another intake in the same team (duplicateOfIntakeId). The target must exist in the same team and workspace and must not already be a duplicate; self-duplication is a validation error (errors.intake.duplicateSelf). A target that is itself a duplicate, or an intake that is not open, is CONFLICT errors.common.conflict; an unknown target is NOT_FOUND errors.common.notFound. Returns the updated intake detail.",
    id: "mark_intake_duplicate",
    input: z
      .object({
        duplicateOfIntakeId: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Id of the original intake in the same team (from list_intakes) that this one repeats",
          ),
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Id of the open intake to mark as the duplicate, from list_intakes",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => markIntakeDuplicate(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Mark intake duplicate",
  }),
  tool({
    description:
      "Promotes an open intake into a real record in one transaction; targetType is initiative, project, milestone or issue. name names the new record for initiative/project/milestone, title for issue (default: the intake title); description overrides the intake context/outcome; milestone requires projectId (an existing project id). The intake becomes promoted and get_intake reports the target and its navigationPath. Only an intake without a promotion can be promoted. Created as: initiative owned by the caller; project with the intake's team as primary team, status planned; milestone appended to the project; issue in the intake's team, status todo. Returns { targetType, targetId, navigationPath }. An explicit name over 80 characters is VALIDATION errors.common.nameTooLong; without name, an intake title over 80 characters is cut to fit (at the last space within the final 20 characters when there is one) and ends in an ellipsis (…). For a milestone, a missing projectId is VALIDATION errors.milestone.projectRequired and an unknown projectId or one from another workspace is NOT_FOUND errors.project.notFound (nothing is written); an intake not open, or a project removed while the promotion runs, is CONFLICT errors.common.conflict.",
    id: "promote_intake",
    input: z
      .object({
        description: z
          .string()
          .optional()
          .describe(
            "Description of the new record, at most 20,000 characters after trimming; omitted joins the intake context and expectedOutcome",
          ),
        intakeId: z
          .string()
          .trim()
          .min(1)
          .describe("Id of an open intake, from list_intakes or get_intake"),
        name: z
          .string()
          .optional()
          .describe(
            "Name of the new initiative, project or milestone, 1 to 80 characters after trimming (longer is refused); omitted uses the intake title, cut to 80 characters ending in an ellipsis (…) when longer. Ignored for issue",
          ),
        projectId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Project id from list_projects, in the key's workspace, that receives the milestone; required for targetType milestone (missing is VALIDATION errors.milestone.projectRequired, unknown is NOT_FOUND errors.project.notFound), ignored otherwise",
          ),
        targetType: z
          .enum(INTAKE_PROMOTION_TARGET_TYPES)
          .describe(
            "What to create: initiative (strategic objective), project (delivery unit), milestone (phase of an existing project) or issue (unit of work)",
          ),
        title: z
          .string()
          .optional()
          .describe(
            "Title of the new issue, at most 200 characters after trimming; omitted uses the intake title. Only for targetType issue",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => promoteIntake(db, { actor, ...input }),
    scope: "intakes:write",
    title: "Promote intake",
  }),
]
