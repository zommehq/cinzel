// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { cycleNameMax, isCycleRange } from "@/lib/cycle-fields"
import {
  completeCycle,
  createCycle,
  deleteCycle,
  listCycles,
} from "@/server/commands/cycle"
import type { McpTool } from "../types"
import { isoDateInput, tool } from "./shared"

/** Tools of the `cycles` area. */
export const CYCLE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the cycles of one team as { items }, newest first (by start date), each with id, number, name, startDate, endDate, completedAt (null while open), scope and done issue counts (canceled excluded), totalIssues, estimateScope, estimateDone and successRate. Team ids come from get_workspace. Use the ids for set_issue_cycle, create_issue, complete_cycle and the cycle filter of list_issues.",
    id: "list_cycles",
    input: z
      .object({
        teamId: z
          .string()
          .min(1)
          .describe("Id of the team whose cycles to list (from get_workspace)"),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listCycles(db, { actor, teamId: input.teamId }),
    }),
    scope: "issues:read",
    title: "List cycles",
  }),
  tool({
    description:
      "Creates a cycle in a team with the team's next sequence number and returns { id, number, name, startDate, endDate, completedAt, teamId }. Without dates it takes the later of the current Monday-to-Sunday week and the first Monday-to-Sunday week starting after the team's last cycle ends (the current week when the team has no cycle), so after a past cycle it may pick a future week. With dates both startDate and endDate are required. errors.cycle.overlap: the dates meet an existing cycle of the team (see list_cycles); errors.cycle.tooMany: the team already has 520 cycles; errors.team.notFound: unknown team. Team ids come from get_workspace.",
    id: "create_cycle",
    input: z
      .object({
        endDate: isoDateInput
          .optional()
          .describe(
            "Last day of the cycle, YYYY-MM-DD, on or after startDate; give it together with startDate or omit both for the default week",
          ),
        name: z
          .string()
          .trim()
          .max(cycleNameMax)
          .optional()
          .describe(
            `Optional cycle name, up to ${cycleNameMax} characters; omitted or blank leaves it unnamed (shown by its number)`,
          ),
        startDate: isoDateInput
          .optional()
          .describe(
            "First day of the cycle, YYYY-MM-DD; give it together with endDate or omit both for the default week",
          ),
        teamId: z
          .string()
          .min(1)
          .describe("Id of the team that owns the cycle (from get_workspace)"),
      })
      .strict()
      .refine(
        (value) => {
          const { endDate, startDate } = value
          if (!startDate && !endDate) return true
          if (!startDate || !endDate) return false
          return isCycleRange({ endDate, startDate })
        },
        {
          message:
            "startDate and endDate must both be given, YYYY-MM-DD, with startDate on or before endDate",
        },
      ),
    run: ({ actor, db }, input) =>
      createCycle(db, {
        actor,
        endDate: input.endDate,
        name: input.name,
        startDate: input.startDate,
        teamId: input.teamId,
      }),
    scope: "projects:write",
    title: "Create cycle",
  }),
  tool({
    description:
      "Completes an open cycle and moves its open issues (not done, not canceled) according to rollover; returns { id, completedAt, rolledOver (issues moved), targetId (cycle they went to, null for backlog) }. Done and canceled issues stay in the completed cycle. errors.cycle.alreadyCompleted: the cycle or the rollover target is already completed; errors.cycle.teamMismatch: the target cycle belongs to another team. Cycle ids come from list_cycles.",
    id: "complete_cycle",
    input: z
      .object({
        cycleId: z
          .string()
          .min(1)
          .describe("Id of the open cycle to complete (from list_cycles)"),
        rollover: z
          .string()
          .min(1)
          .describe(
            "Where open issues go: 'next' (the team's next open cycle, created after its last cycle when none exists), 'backlog' (out of any cycle, status untouched) or the id of another open cycle of the same team (from list_cycles)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      completeCycle(db, {
        actor,
        cycleId: input.cycleId,
        rollover: input.rollover,
      }),
    scope: "projects:write",
    title: "Complete cycle",
  }),
  tool({
    description:
      "Deletes an open (upcoming or active) cycle, removes it from all its issues (their status is untouched) and returns { id, deleted, issuesAffected }. errors.cycle.cannotDeleteCompleted: completed cycles keep their history; use complete_cycle instead. Cycle ids come from list_cycles.",
    id: "delete_cycle",
    input: z
      .object({
        cycleId: z
          .string()
          .min(1)
          .describe("Id of the open cycle to delete (from list_cycles)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      deleteCycle(db, {
        actor,
        cycleId: input.cycleId,
      }),
    scope: "projects:write",
    title: "Delete cycle",
  }),
]
