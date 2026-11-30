import { z } from "zod"
import {
  type ProjectUpdateHealth,
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"

/**
 * Draft kind of a weekly project update (CIN-132). The draft is decided in
 * the normal draft-review flow; only approval posts the update through the
 * same domain as `postProjectUpdate`.
 */
export const WEEKLY_UPDATE_DRAFT_KIND = "project.update" as const

/** The project cadence: a weekly draft summarizes the last seven days. */
export const weeklyUpdateWindowDays = 7

/** Upper bound of source references one weekly draft may carry. */
export const weeklyUpdateSourcesMax = 50

/** Records of one source section the generation prompt presents to the model. */
export const weeklyUpdatePromptItemsMax = 20

/** The source kinds a weekly draft points at, all read through scoped commands. */
export const weeklySourceTypes = [
  "issue",
  "milestone",
  "project",
  "update",
] as const
export type WeeklySourceType = (typeof weeklySourceTypes)[number]

/**
 * One authorized source reference: id and display fields were read by the
 * server through the requesting actor's scoped commands. The model never
 * authors these — the payload merges what the server collected.
 */
export const weeklyDraftSourceSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    ref: z.string().trim().max(120),
    title: z.string().trim().max(300),
    type: z.enum(weeklySourceTypes),
  })
  .strict()
export type WeeklyDraftSource = z.infer<typeof weeklyDraftSourceSchema>

/** Data classes the draft flags when the window had nothing to summarize. */
export const weeklyMissingFields = [
  "issues",
  "activity",
  "milestones",
  "updates",
] as const
export type WeeklyMissingField = (typeof weeklyMissingFields)[number]

/** What the model itself proposes: the body and the health it suggests. */
export const weeklyUpdateProposalSchema = z
  .object({
    body: z.string().trim().min(1).max(projectUpdateBodyMax),
    health: z.enum(projectUpdateHealths),
  })
  .strict()
export type WeeklyUpdateProposal = z.infer<typeof weeklyUpdateProposalSchema>

/**
 * The stored draft payload. `projectId` and `sources` are server-fixed (the
 * run's authorized project and the records its collection read); a human
 * edit may only change `body` and `health`, so the sources stay the trail of
 * what the draft was written from.
 */
export const weeklyProjectUpdateDraftSchema = z
  .object({
    body: z.string().trim().min(1).max(projectUpdateBodyMax),
    health: z.enum(projectUpdateHealths),
    missing: z.array(z.enum(weeklyMissingFields)).max(4),
    projectId: z.string().trim().min(1).max(64),
    sources: z.array(weeklyDraftSourceSchema).max(weeklyUpdateSourcesMax),
    windowEndMs: z.number().int().nonnegative(),
    windowStartMs: z.number().int().nonnegative(),
  })
  .strict()
export type WeeklyProjectUpdateDraftPayload = z.infer<
  typeof weeklyProjectUpdateDraftSchema
>

/** Start of the seven-day window ending at `now`, kept out of the draft. */
export function weeklyWindowStart(
  now: Date,
  days: number = weeklyUpdateWindowDays,
): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
}

/**
 * Lenient read-side parse of a stored weekly draft: the server validated the
 * payload on proposal, but a viewer of an unrelated draft gets `null` and
 * the generic review surface instead of throwing.
 */
export function parseWeeklyProjectUpdateDraft(
  value: string,
): WeeklyProjectUpdateDraftPayload | null {
  try {
    return weeklyProjectUpdateDraftSchema.parse(JSON.parse(value) as unknown)
  } catch {
    return null
  }
}

/**
 * Apply request of the review flow. Without edits it sends only the draft id,
 * so the server applies the proposed payload. An edit carries exactly the
 * two fields the reviewer may change — the body and the health the update
 * will post with. The project, the window and the sources are server-fixed
 * and never ride in the edits.
 */
export function weeklyApplyRequest(
  draftId: string,
  edited: boolean,
  fields: { body: string; health: ProjectUpdateHealth },
): { draftId: string; edits?: Record<string, unknown> } | undefined {
  if (!edited) return { draftId }
  const body = fields.body.trim()
  if (!body || body.length > projectUpdateBodyMax) return undefined
  return { draftId, edits: { body, health: fields.health } }
}
