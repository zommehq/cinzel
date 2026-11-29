import { and, desc, eq, inArray, or } from "drizzle-orm"
import {
  isUserWidePreference,
  type Preferences,
  type PreferenceValue,
  parsePreferenceValue,
  preferenceSpec,
  serializePreferenceValue,
  USER_WIDE_PREFERENCE_KEYS,
} from "@/lib/preference-fields"
import { team, userPreference } from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"

/**
 * Per-user UI state (sidebar sections collapsed, last tab) inside the actor's
 * workspace; the sidebar's width and collapsed rail follow the user across
 * workspaces (`USER_WIDE_PREFERENCE_KEYS`). Every member may write their own; nothing here reads or writes
 * another user's rows, and there is no activity trail: it is not a change to
 * the workspace, only to how one person looks at it.
 */

/**
 * Upserts one preference of the actor. The key must be in the closed catalog
 * (`preferenceSpec`) and the value must fit it; a team section only exists
 * for a team of the actor's workspace, so the key cannot name foreign ids.
 */
export async function setPreference(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    key: string
    now?: Date
    value: PreferenceValue
  },
) {
  const spec = preferenceSpec(input.key)
  if (!spec) throw new ValidationError("errors.preference.keyInvalid")
  const value =
    spec.kind === "boolean" && typeof input.value === "boolean"
      ? input.value
      : spec.kind === "enum" &&
          typeof input.value === "string" &&
          spec.values.includes(input.value)
        ? input.value
        : spec.kind === "integer" &&
            typeof input.value === "number" &&
            Number.isInteger(input.value) &&
            input.value >= spec.min &&
            input.value <= spec.max
          ? input.value
          : null
  if (value === null) {
    throw new ValidationError("errors.preference.valueInvalid")
  }
  if (spec.kind === "boolean" && spec.teamId !== undefined) {
    const owned = await db.query.team.findFirst({
      columns: { id: true },
      where: and(
        eq(team.id, spec.teamId),
        eq(team.workspaceId, input.actor.workspaceId),
      ),
    })
    if (!owned) throw new NotFoundError("errors.team.notFound")
  }

  const now = input.now ?? new Date()
  const stored = serializePreferenceValue(value)
  await db
    .insert(userPreference)
    .values({
      key: input.key,
      updatedAt: now,
      userId: input.actor.userId,
      value: stored,
      workspaceId: input.actor.workspaceId,
    })
    .onConflictDoUpdate({
      set: { updatedAt: now, value: stored },
      target: [
        userPreference.userId,
        userPreference.workspaceId,
        userPreference.key,
      ],
    })
  return { key: input.key, value }
}

/**
 * Every preference of the actor in this workspace, typed per key. The
 * user-wide keys (`USER_WIDE_PREFERENCE_KEYS`: sidebar width and collapsed
 * rail) take the actor's newest row among all of their workspaces, so a
 * workspace switch keeps the shell's size. Rows whose key or value left the
 * catalog (an old build) are dropped rather than handed to the UI as
 * strings.
 */
export async function getPreferences(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<Preferences> {
  const rows = await db
    .select({
      key: userPreference.key,
      value: userPreference.value,
      workspaceId: userPreference.workspaceId,
    })
    .from(userPreference)
    .where(
      and(
        eq(userPreference.userId, actor.userId),
        or(
          eq(userPreference.workspaceId, actor.workspaceId),
          inArray(userPreference.key, [...USER_WIDE_PREFERENCE_KEYS]),
        ),
      ),
    )
    .orderBy(desc(userPreference.updatedAt))
  const preferences: Preferences = {}
  for (const row of rows) {
    const userWide = isUserWidePreference(row.key)
    if (!userWide && row.workspaceId !== actor.workspaceId) continue
    // Newest first: the first valid row of a user-wide key wins.
    if (userWide && row.key in preferences) continue
    const value = parsePreferenceValue(row.key, row.value)
    if (value !== null) preferences[row.key] = value
  }
  return preferences
}
