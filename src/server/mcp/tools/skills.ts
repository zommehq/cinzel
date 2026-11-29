// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { SKILL_SCOPES, SKILL_STATUSES } from "@/lib/agent-fields"
import {
  createSkill,
  createSkillVersion,
  getSkill,
  listSkills,
  setSkillStatus,
  updateSkillMeta,
} from "@/server/commands/skill"
import type { McpTool } from "../types"
import { tool } from "./shared"

// Ids the transport accepts (mirrors `fns.ts`).
const skillIdInput = z.string().min(1).max(64)

/**
 * Skills and guidance of `mcp-full-parity` M6: one tool per read/write the UI
 * already has as a server function, all of them the same commands the human
 * transport calls. Writes are open to humans and to AI agents acting through
 * an API key of their user (operator decision, 2026-10-02): the command
 * admits keyed `ai_agent` actors and records `ai_agent` in the audit. Role
 * checks stay: a workspace-scope skill needs owner or admin, and personal
 * skills belong to their owner. Versions are immutable — a write only appends
 * a new version, guarded by the `expectedVersion` optimistic lock.
 */
export const SKILLS_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the skills visible to the caller of this workspace: every workspace and team skill plus the caller's own personal skills, each with name, description, scope, status, current version, owner and team (skill ids feed get_skill and the writes). Filter by scope (workspace, team or personal; personal returns only the caller's own rows). Read-only, any workspace member.",
    id: "list_skills",
    input: z
      .object({
        scope: z
          .enum(SKILL_SCOPES)
          .optional()
          .describe(
            "Only skills of this scope: workspace (shared by the whole workspace), team (the skills of every team in the workspace) or personal (only the caller's); omitted lists every visible skill",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => listSkills(db, actor, input),
    scope: "skills:read",
    title: "List skills",
  }),
  tool({
    description:
      "Fetches one skill by id: its meta (name, description, scope, status, owner, team, current version) and its immutable version history, newest first, with each version's body, change note, author, run count and feedback up/down totals. Skill ids come from list_skills; a skill of another workspace, or a personal skill owned by someone else, is reported as not found (NOT_FOUND errors.skill.notFound). Read-only, any workspace member.",
    id: "get_skill",
    input: z
      .object({
        skillId: skillIdInput.describe(
          "Skill id from list_skills or create_skill (at most 64 characters)",
        ),
      })
      .strict(),
    run: ({ actor, db }, input) => getSkill(db, actor, input.skillId),
    scope: "skills:read",
    title: "Get skill",
  }),
  tool({
    description:
      "Creates a skill (name, description and guidance body in Markdown) at the workspace, a team or the caller's personal scope, and returns the skill row with its immutable version 1. The name is unique ignoring case within the same scope and, for a team or personal skill, the same team or owner; a team skill requires teamId (from get_workspace) and a non-team skill must not send one. A workspace-scope skill needs owner or admin; team and personal skills any writer. The caller becomes the owner of a personal skill. New skills start active; only active skills are loaded into new AI runs. Errors: CONFLICT errors.skill.nameTaken, VALIDATION errors.skill.invalid (bad field, teamId rule or unknown team), FORBIDDEN errors.skill.forbidden (role).",
    id: "create_skill",
    input: z
      .object({
        bodyMarkdown: z
          .string()
          .min(1)
          .max(12000)
          .describe(
            "Guidance text in Markdown that AI runs receive, 1 to 12,000 characters; stored as version 1",
          ),
        description: z
          .string()
          .max(280)
          .describe(
            "Short summary of what the skill is for, at most 280 characters (may be empty)",
          ),
        name: z
          .string()
          .min(1)
          .max(80)
          .describe(
            "Skill name, 1 to 80 characters, unique ignoring case within the same scope and, for team or personal skills, the same team or owner",
          ),
        scope: z
          .enum(SKILL_SCOPES)
          .describe(
            "Who the skill applies to: workspace (shared by the whole workspace), team (one team, needs teamId) or personal (only the caller)",
          ),
        teamId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Team id from get_workspace; required when scope is team and refused for the other scopes",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => createSkill(db, actor, input),
    scope: "skills:write",
    title: "Create skill",
  }),
  tool({
    description:
      "Appends a new version to a skill with its guidance body and an optional change note, and returns the new version. expectedVersion is the version the caller last saw (optimistic lock): it must equal the current version or the call is refused with a version conflict, and the previous versions are never modified. Skill ids come from list_skills; a workspace-scope skill needs owner or admin, team and personal skills any writer, and a personal skill can only be versioned by its owner. On CONFLICT errors.skill.versionConflict re-read currentVersion with get_skill and retry.",
    id: "create_skill_version",
    input: z
      .object({
        bodyMarkdown: z
          .string()
          .min(1)
          .max(12000)
          .describe(
            "Full guidance text of the new version in Markdown, 1 to 12,000 characters (replaces, not appends to, the previous body)",
          ),
        changeNote: z
          .string()
          .max(280)
          .optional()
          .describe(
            "What changed in this version and why, at most 280 characters; omitted stores none",
          ),
        expectedVersion: z
          .number()
          .int()
          .min(1)
          .describe(
            "The skill's currentVersion as read from get_skill or list_skills; the new version is expectedVersion + 1",
          ),
        skillId: skillIdInput.describe(
          "Skill id from list_skills or create_skill (at most 64 characters)",
        ),
      })
      .strict(),
    run: ({ actor, db }, input) => createSkillVersion(db, actor, input),
    scope: "skills:write",
    title: "Create skill version",
  }),
  tool({
    description:
      "Sets a skill's status to active or inactive and returns the updated row; calling it with the status the skill already has is a no-op that returns the row. Skill ids come from list_skills; a workspace-scope skill needs owner or admin, team and personal skills any writer, and a personal skill can only be toggled by its owner. Only active skills are loaded into new AI runs; inactive keeps the skill and its versions.",
    id: "set_skill_status",
    input: z
      .object({
        skillId: skillIdInput.describe(
          "Skill id from list_skills or create_skill (at most 64 characters)",
        ),
        status: z
          .enum(SKILL_STATUSES)
          .describe(
            "active (used by new AI runs) or inactive (kept but not used)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => setSkillStatus(db, actor, input),
    scope: "skills:write",
    title: "Set skill status",
  }),
  tool({
    description:
      "Updates the name and/or description of a skill (at least one is required) and returns the updated row; sending only unchanged values is a no-op that writes no event, and the name stays unique ignoring case within the skill's scope and, for a team or personal skill, its team or owner. Skill ids come from list_skills; a workspace-scope skill needs owner or admin, team and personal skills any writer, and a personal skill can only be edited by its owner. A name already used in that same scope (and team or owner) is CONFLICT errors.skill.nameTaken. The guidance body changes only through create_skill_version.",
    id: "update_skill_meta",
    input: z
      .object({
        description: z
          .string()
          .max(280)
          .optional()
          .describe(
            "New summary, at most 280 characters; omitted keeps the current one",
          ),
        name: z
          .string()
          .min(1)
          .max(80)
          .optional()
          .describe(
            "New name, 1 to 80 characters, unique ignoring case within the skill's scope and, for team or personal skills, its team or owner; omitted keeps it",
          ),
        skillId: skillIdInput.describe(
          "Skill id from list_skills or create_skill (at most 64 characters)",
        ),
      })
      .strict()
      .refine(
        (data) => data.name !== undefined || data.description !== undefined,
      ),
    run: ({ actor, db }, input) => updateSkillMeta(db, actor, input),
    scope: "skills:write",
    title: "Update skill meta",
  }),
]
