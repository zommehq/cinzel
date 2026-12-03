import { createServerFn } from "@tanstack/react-start"
import { deleteCookie, setCookie } from "@tanstack/react-start/server"
import { eq } from "drizzle-orm"
import { z } from "zod"
import {
  AGENT_CONTEXT_TYPES,
  SKILL_SCOPES,
  SKILL_STATUSES,
} from "@/lib/agent-fields"
import { favoritesMax } from "@/lib/favorite-fields"
import { isLocale, legacyLocaleCookie, localeCookie } from "@/lib/i18n/locales"
import { issueLabelsMax } from "@/lib/issue-fields"
import {
  issueQuerySchema,
  issueSearchLimitMax,
  issueSearchQueryMax,
} from "@/lib/issue-query"
import { LIVE_SCOPE_TYPES, type LivePollInput } from "@/lib/live-fields"
import {
  notificationChannels,
  notificationEvents,
  type TelegramNotificationPreferences,
} from "@/lib/notification-fields"
import { projectProgressSeriesBatchMax } from "@/lib/progress-fields"
import {
  WEBHOOK_EVENT_TYPES,
  webhookDeliveriesListMax,
  webhookUrlMax,
} from "@/lib/webhook-fields"
import { resolveAiConfig } from "@/server/ai/provider"
import { generateWeeklyProjectUpdate } from "@/server/ai/weekly-generation"
import { API_SCOPES } from "@/server/api-scopes"
import { createAuth } from "@/server/auth"
import { sendInviteEmail } from "@/server/auth/invite-email"
import {
  authEmailSchema,
  sendThrottledOtp,
} from "@/server/auth/otp-send-throttle"
import { resolveSignupPolicy } from "@/server/auth/signup-policy"
import {
  applyDraft,
  rejectAgentRun,
  rejectDraft,
} from "@/server/commands/agent-draft"
import {
  createAgent,
  createAgentApiKey,
  listAgentApiKeys,
  listAgents,
  revokeAgentApiKey,
  updateAgent,
} from "@/server/commands/agent-member"
import {
  getAgentRun,
  listAgentRuns,
  listPendingAgentDraftRuns,
  setAgentRunFeedback,
} from "@/server/commands/agent-run"
import {
  createApiKeyFor,
  listApiKeyAuditEventsFor,
  listApiKeysFor,
  revokeApiKeyFor,
} from "@/server/commands/api-key"
import {
  ARTIFACT_FIELD_FILTER_MAX_BYTES,
  type ArtifactDetail,
  type ArtifactLinkInput,
  type ArtifactVersionDetail,
  createArtifact,
  getArtifact,
  getArtifactVersion,
  isArtifactFieldFilterWithinLimit,
  linkArtifact,
  listArtifacts,
  listArtifactVersions,
  restoreArtifact,
  trashArtifact,
  unlinkArtifact,
  updateArtifact,
} from "@/server/commands/artifact"
import {
  ASSISTANT_CONTEXT_TYPE_LIMIT,
  resolveAssistantContext,
  searchAssistantContext,
} from "@/server/commands/assistant-context"
import {
  completeCycle,
  createCycle,
  deleteCycle,
  getCycle,
  listCycles,
  setIssueCycle,
} from "@/server/commands/cycle"
import {
  findSimilarIssues,
  refreshWorkspaceEmbeddings,
} from "@/server/commands/embedding"
import {
  addFavorite,
  listFavorites,
  removeFavorite,
  reorderFavorites,
} from "@/server/commands/favorite"
import {
  createInitiative,
  getInitiative,
  linkInitiativeProject,
  listInitiatives,
  listInitiativeUpdates,
  postInitiativeUpdate,
  unlinkInitiativeProject,
  updateInitiative,
} from "@/server/commands/initiative"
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
import {
  type ActivityTargetType,
  addComment,
  archiveIssue,
  assignIssue,
  createIssue,
  deleteComment,
  deleteIssue,
  editComment,
  getIssue,
  listActivity,
  listComments,
  listInbox,
  listIssues,
  moveIssuesToTeam,
  restoreIssue,
  searchCommandMenu,
  searchIssues,
  setIssueMilestone,
  setIssueParent,
  unarchiveIssue,
  updateIssueContent,
  updateIssueDueDate,
  updateIssueEstimate,
  updateIssuePriority,
  updateIssueStatus,
} from "@/server/commands/issue"
import {
  getIssueSubscription,
  listIssueWatchers,
  unwatchIssue,
  watchIssue,
} from "@/server/commands/issue-subscription"
import {
  archiveLabel,
  createLabel,
  listLabels,
  setIssueLabels,
  updateLabel,
} from "@/server/commands/label"
import { liveCursor, pollLive } from "@/server/commands/live"
import {
  inviteMember,
  listInvites,
  removeMember,
  revokeInvite,
  updateMemberRole,
} from "@/server/commands/membership"
import {
  completeMilestone,
  createMilestone,
  deleteMilestone,
  listMilestones,
  reopenMilestone,
  reorderMilestones,
  updateMilestone,
} from "@/server/commands/milestone"
import { listMyActivity, myActivityLimitMax } from "@/server/commands/my-issues"
import {
  countUnread,
  deleteNotifications,
  getNotification,
  listNotifications,
  markAllRead,
  markNotificationsRead,
  markNotificationsUnread,
  notificationIdsMax,
  notificationListMax,
} from "@/server/commands/notification"
import {
  getNotificationPreferences,
  getTelegramNotificationPreferences,
  setNotificationPreference,
  setTelegramNotificationPreference,
} from "@/server/commands/notification-preference"
import {
  listPendingDecisions,
  pendingDecisionsListMax,
} from "@/server/commands/pending-decisions"
import { getPreferences, setPreference } from "@/server/commands/preference"
import {
  cycleBurnup,
  projectProgressSeries,
  projectProgressSeriesBatch,
} from "@/server/commands/progress"
import {
  archiveProject,
  createProject,
  getProject,
  listProjectIssues,
  listProjects,
  restoreProject,
  setIssueProject,
  trashProject,
  unarchiveProject,
  updateProject,
} from "@/server/commands/project"
import {
  listProjectActivity,
  projectActivityLimitMax,
} from "@/server/commands/project-activity"
import {
  listProjectUpdates,
  postProjectUpdate,
} from "@/server/commands/project-update"
import {
  addIssueRelation,
  removeIssueRelation,
} from "@/server/commands/relation"
import {
  createSkill,
  createSkillVersion,
  getSkill,
  listSkills,
  setSkillStatus,
  updateSkillMeta,
} from "@/server/commands/skill"
import {
  locateRecordInOtherWorkspaces,
  moveTeamToWorkspace,
  previewTeamWorkspaceMove,
} from "@/server/commands/team-workspace-move"
import {
  disconnectTelegramConnection,
  getTelegramConnectionStatus,
  startTelegramConnection,
  type TelegramConnectionStatus,
} from "@/server/commands/telegram-connection"
import {
  createView,
  deleteView,
  favoriteView,
  getView,
  listViews,
  unfavoriteView,
  updateView,
} from "@/server/commands/view"
import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  setWebhookDisabled,
} from "@/server/commands/webhook"
import { kickWebhookDelivery } from "@/server/commands/webhook-delivery"
import { getPendingWeeklyProjectUpdate } from "@/server/commands/weekly-project-update"
import {
  createTeam,
  createWorkspaceWithOwner,
  listTeams,
  listWorkspaceMembers,
  listWorkspacesForUser,
  updateTeam,
  updateTeamAppearance,
  updateWorkspace,
} from "@/server/commands/workspace"
import {
  listActivityEventLinkOptions,
  listWorkspaceActivity,
} from "@/server/commands/workspace-activity"
import {
  ARTIFACT_KINDS,
  ARTIFACT_STATUSES,
  workspace,
} from "@/server/db/schema"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@/server/errors"
import { resolveLocale } from "@/server/locale"
import {
  getSession,
  listWorkspacesForSessionUser,
  requireSession,
  requireWorkspaceMember,
  setActiveWorkspaceCookie,
} from "@/server/session"
import { telegramRuntimeConfig } from "@/server/telegram/config"

/** Deduplicated and capped before validation: the command never sees more than `issueLabelsMax` ids. */
const labelIdList = z
  .array(z.string().min(1).max(64))
  .max(100)
  .transform((ids) => [...new Set(ids)])
  .refine((ids) => ids.length <= issueLabelsMax, {
    message: `at most ${issueLabelsMax} labels`,
  })

const artifactLinkTargetSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string(), type: z.literal("project") }).strict(),
  z.object({ id: z.string(), type: z.literal("initiative") }).strict(),
  z.object({ id: z.string(), type: z.literal("issue") }).strict(),
  z.object({ id: z.string(), type: z.literal("milestone") }).strict(),
  z.object({ id: z.string(), type: z.literal("intake") }).strict(),
  z.object({ id: z.string(), type: z.literal("agent_run") }).strict(),
  z.object({ id: z.string(), type: z.literal("activity_event") }).strict(),
  z
    .object({
      label: z.string().optional(),
      type: z.literal("url"),
      url: z.string(),
    })
    .strict(),
])

const artifactLinkInputSchema = z
  .object({ target: artifactLinkTargetSchema })
  .strict()
const workspaceActivityTargetTypes = [
  "issue",
  "workspace",
  "member",
  "invite",
  "label",
  "cycle",
  "team",
  "initiative",
  "project",
  "milestone",
  "artifact",
  "intake",
  "skill",
  "view",
] as const satisfies readonly ActivityTargetType[]

type JsonValue =
  | boolean
  | null
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

function jsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? null : (JSON.parse(serialized) as JsonValue)
}

function artifactDetailForTransport(detail: ArtifactDetail) {
  return {
    ...detail,
    fields: jsonValue(detail.fields) as Record<string, JsonValue>,
  }
}

function artifactVersionForTransport(version: ArtifactVersionDetail) {
  return {
    ...version,
    fields: jsonValue(version.fields) as Record<string, JsonValue>,
  }
}

function toArtifactLinkInput(
  link: z.infer<typeof artifactLinkInputSchema>,
): ArtifactLinkInput {
  if (link.target.type === "url") {
    return { target: link.target }
  }
  return { target: { id: link.target.id, type: link.target.type } }
}

/**
 * Fire-and-forget webhook delivery after a write that may have queued
 * deliveries (`kickWebhookDelivery`: one run per process, errors swallowed).
 * The EdgeR cron drains whatever this misses.
 */
function kickWebhooks(db: ReturnType<typeof getDb>, env: AppEnv) {
  void kickWebhookDelivery(db, env)
}

function asAppError(error: unknown): never {
  if (error instanceof AppError) throw error
  throw error
}

export function aiStatusForTransport(
  env: Parameters<typeof resolveAiConfig>[0],
) {
  const { model, state } = resolveAiConfig(env)
  return {
    enabled: state !== "disabled",
    model,
    provider: state === "disabled" ? null : state,
  }
}

export const loadViewer = createServerFn({ method: "GET" }).handler(
  async () => {
    const session = await getSession()
    if (!session?.user) {
      return { authenticated: false as const }
    }
    const env = getEnv()
    const db = getDb(env)
    const workspaces = await listWorkspacesForSessionUser(db, session.user)
    return {
      authenticated: true as const,
      user: {
        email: session.user.email,
        id: session.user.id,
        name: session.user.name,
      },
      workspaces: workspaces.map((row) => ({ id: row.id, name: row.name })),
    }
  },
)

// POST: a GET would carry the e-mail in the request URL (access logs,
// proxies) even where the handler answers null outside ENV=local.
export const loadDevEmailVerificationCode = createServerFn({
  method: "POST",
})
  .validator(z.object({ email: authEmailSchema }))
  .handler(async ({ data }) => {
    const env = getEnv()
    if (env.ENV !== "local") return { code: null }

    const result = await createAuth(env).api.getVerificationOTP({
      query: { email: data.email, type: "email-verification" },
    })
    return { code: result.otp }
  })

/** Signup policy for the auth chrome: the sign-in hides "Criar conta" unless open. */
export const loadSignupPolicy = createServerFn({ method: "GET" }).handler(
  async () => {
    return { signup: resolveSignupPolicy(getEnv()) }
  },
)

/**
 * Starts the password reset. The answer is always `{ ok: true }`: the OTP
 * plugin itself returns success for unknown e-mails (it stores nothing and
 * sends nothing), so the response never reveals whether the account exists.
 * `sendThrottledOtp` adds the per-e-mail throttle and the response floor.
 */
export const requestPasswordResetFn = createServerFn({ method: "POST" })
  .validator(z.object({ email: authEmailSchema }))
  .handler(async ({ data }) => {
    const env = getEnv()
    return sendThrottledOtp(getDb(env), data.email, (email) =>
      createAuth(env).api.requestPasswordResetEmailOTP({ body: { email } }),
    )
  })

/**
 * Resends the email verification OTP. The answer is always `{ ok: true }`:
 * unknown e-mails and throttled attempts are swallowed so the response
 * never reveals account existence or delivery state (`sendThrottledOtp`).
 */
export const resendVerificationOtpFn = createServerFn({ method: "POST" })
  .validator(z.object({ email: authEmailSchema }))
  .handler(async ({ data }) => {
    const env = getEnv()
    return sendThrottledOtp(getDb(env), data.email, (email) =>
      createAuth(env).api.sendVerificationOTP({
        body: { email, type: "email-verification" },
      }),
    )
  })

// POST for the same reason as `loadDevEmailVerificationCode`.
export const loadDevPasswordResetCode = createServerFn({
  method: "POST",
})
  .validator(z.object({ email: authEmailSchema }))
  .handler(async ({ data }) => {
    const env = getEnv()
    if (env.ENV !== "local") return { code: null }

    const result = await createAuth(env).api.getVerificationOTP({
      query: { email: data.email, type: "forget-password" },
    })
    return { code: result.otp }
  })

export const loadAppShell = createServerFn({ method: "GET" }).handler(
  async () => {
    try {
      const { actor, user, workspace, workspaces } =
        await requireWorkspaceMember()
      const env = getEnv()
      const db = getDb(env)
      // One query each: the sidebar paints teams and restores its collapsed
      // sections from a single shell load, never per team.
      const [teams, preferences, favorites] = await Promise.all([
        listTeams(db, actor),
        getPreferences(db, actor),
        listFavorites(db, actor),
      ])
      return {
        authenticated: true as const,
        favorites,
        needsWorkspace: false as const,
        preferences,
        role: actor.role,
        teams: teams.map((row) => ({
          color: row.color,
          description: row.description,
          icon: row.icon,
          id: row.id,
          key: row.key,
          name: row.name,
        })),
        user,
        workspace,
        workspaces,
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        const session = await getSession()
        if (!session?.user) {
          return {
            authenticated: false as const,
            needsWorkspace: false as const,
          }
        }
        return {
          authenticated: true as const,
          needsWorkspace: true as const,
          user: {
            email: session.user.email,
            id: session.user.id,
            name: session.user.name,
          },
        }
      }
      asAppError(error)
    }
  },
)

export const loadLocale = createServerFn({ method: "GET" }).handler(
  async () => {
    return resolveLocale()
  },
)

export const setLocaleFn = createServerFn({ method: "POST" })
  .validator(z.object({ locale: z.string().nullable() }))
  .handler(async ({ data }) => {
    // `null` clears the explicit choice and hands control back to the browser.
    if (data.locale === null) {
      deleteCookie(localeCookie, { path: "/" })
      deleteCookie(legacyLocaleCookie, { path: "/" })
      return resolveLocale()
    }
    if (!isLocale(data.locale)) {
      throw new ValidationError("errors.common.unknown")
    }
    setCookie(localeCookie, data.locale, {
      httpOnly: false,
      maxAge: 60 * 60 * 24 * 365,
      path: "/",
      sameSite: "lax",
    })
    deleteCookie(legacyLocaleCookie, { path: "/" })
    return { explicit: true as const, locale: data.locale }
  })

export const createWorkspaceFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      teamKey: z.string().optional(),
      teamName: z.string().optional(),
      workspaceName: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { user } = await requireSession()
    const env = getEnv()
    const db = getDb(env)
    try {
      const created = await createWorkspaceWithOwner(db, {
        teamKey: data.teamKey,
        teamName: data.teamName,
        userId: user.id,
        workspaceName: data.workspaceName,
      })
      setActiveWorkspaceCookie(created.workspaceId)
      return created
    } catch (error) {
      asAppError(error)
    }
  })

export const createTeamFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      key: z.string(),
      name: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createTeam(getDb(getEnv()), {
        actor,
        description: data.description,
        key: data.key,
        name: data.name,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateTeamFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      name: z.string(),
      teamId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateTeam(getDb(getEnv()), {
        actor,
        description: data.description,
        name: data.name,
        teamId: data.teamId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateTeamAppearanceFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      color: z.string().max(16).optional(),
      icon: z.string().max(32).optional(),
      teamId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateTeamAppearance(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const getPreferencesFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return getPreferences(getDb(getEnv()), actor)
  },
)

export const setPreferenceFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      key: z.string().min(1).max(128),
      value: z.union([z.boolean(), z.number().int(), z.string().max(64)]),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setPreference(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const selectWorkspaceFn = createServerFn({ method: "POST" })
  .validator(z.object({ workspaceId: z.string() }))
  .handler(async ({ data }) => {
    const { user } = await requireSession()
    const env = getEnv()
    const db = getDb(env)
    const workspaces = await listWorkspacesForUser(db, user.id)
    if (!workspaces.some((row) => row.id === data.workspaceId)) {
      throw new ValidationError("errors.workspace.invalid")
    }
    setActiveWorkspaceCookie(data.workspaceId)
    return { workspaceId: data.workspaceId }
  })

export const listIssuesFn = createServerFn({ method: "GET" })
  .validator(
    // `mine`/`teamId` are the pre-IssueQuery shape; kept for one version so
    // the list, board and command menu keep working until they migrate to
    // `assignee: ["me"]` / `team`.
    issueQuerySchema.extend({
      mine: z.boolean().optional(),
      teamId: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const { mine, teamId, ...query } = data
    return listIssues(getDb(getEnv()), actor, {
      ...query,
      assignee: query.assignee ?? (mine ? ["me"] : undefined),
      team: query.team ?? teamId,
    })
  })

export const getIssueFn = createServerFn({ method: "GET" })
  .validator(z.object({ issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const db = getDb(getEnv())
    try {
      const detail = await getIssue(db, { actor, issueId: data.issueId })
      const [comments, activity, subscription, watchers] = await Promise.all([
        listComments(db, { actor, issueId: data.issueId }),
        listActivity(db, { actor, issueId: data.issueId }),
        getIssueSubscription(db, actor, { issueId: data.issueId }),
        listIssueWatchers(db, actor, { issueId: data.issueId }),
      ])
      return { activity, comments, issue: detail, subscription, watchers }
    } catch (error) {
      asAppError(error)
    }
  })

/** The member follows the issue (DJA-442); personal state, no activity. */
export const watchIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string().min(1).max(64) }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await watchIssue(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

/** The member silences the issue (DJA-442); personal state, no activity. */
export const unwatchIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string().min(1).max(64) }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await unwatchIssue(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const createIssueFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      dueDate: z.string().nullable().optional(),
      estimate: z.number().nullable().optional(),
      kind: z.string().optional(),
      labelIds: labelIdList.optional(),
      parentId: z.string().nullable().optional(),
      priority: z.string().optional(),
      teamId: z.string(),
      title: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    try {
      const created = await createIssue(db, { actor, ...data })
      kickWebhooks(db, env)
      // Best-effort indexing: a failure never fails the write, and a
      // semantic read refreshes what is missing anyway.
      void refreshWorkspaceEmbeddings(db, env, actor, {
        limit: 2,
      }).catch(() => undefined)
      return created
    } catch (error) {
      asAppError(error)
    }
  })

export const updateIssueStatusFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string(), status: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await updateIssueStatus(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

/**
 * Trash/archive lifecycle: one fn per field change. Idempotent on the
 * second click (the command answers from the fresh state, no event), so
 * the UI never needs a busy-guard race. Writes on a trashed issue are
 * refused server-side before the fns are reached.
 */
export const deleteIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteIssue(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const restoreIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await restoreIssue(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const archiveIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await archiveIssue(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const unarchiveIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await unarchiveIssue(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateIssueContentFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      expectedDescriptionHash: z.string().length(64).optional(),
      issueId: z.string(),
      title: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    try {
      const updated = await updateIssueContent(db, { actor, ...data })
      void refreshWorkspaceEmbeddings(db, env, actor, {
        limit: 2,
      }).catch(() => undefined)
      return updated
    } catch (error) {
      asAppError(error)
    }
  })

export const updateIssuePriorityFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string(), priority: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateIssuePriority(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const assignIssueFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      assigneeUserId: z.string().nullable(),
      issueId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await assignIssue(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const updateIssueDueDateFn = createServerFn({ method: "POST" })
  .validator(z.object({ dueDate: z.string().nullable(), issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateIssueDueDate(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateIssueEstimateFn = createServerFn({ method: "POST" })
  .validator(z.object({ estimate: z.number().nullable(), issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateIssueEstimate(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const setIssueParentFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string(), parentId: z.string().nullable() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setIssueParent(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const setIssueLabelsFn = createServerFn({ method: "POST" })
  .validator(z.object({ issueId: z.string(), labelIds: labelIdList }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await setIssueLabels(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const addIssueRelationFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      issueId: z.string(),
      relatedIssueId: z.string(),
      type: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await addIssueRelation(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const removeIssueRelationFn = createServerFn({ method: "POST" })
  .validator(z.object({ relationId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await removeIssueRelation(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listLabelsFn = createServerFn({ method: "GET" })
  .validator(z.object({ includeArchived: z.boolean().optional() }).optional())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listLabels(getDb(getEnv()), actor, {
      includeArchived: data?.includeArchived,
    })
  })

export const createLabelFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      color: z.string().optional(),
      description: z.string().optional(),
      name: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createLabel(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateLabelFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      color: z.string().optional(),
      description: z.string().optional(),
      labelId: z.string(),
      name: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateLabel(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const archiveLabelFn = createServerFn({ method: "POST" })
  .validator(z.object({ labelId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await archiveLabel(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listMembersFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return listWorkspaceMembers(getDb(getEnv()), actor)
  },
)

export const inviteMemberFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      email: z.string(),
      role: z.enum(["admin", "member"]),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    try {
      const invite = await inviteMember(db, { actor, ...data })
      // After the row is in: a delivery failure never undoes the invite,
      // it only surfaces as `emailSent: false` for the UI.
      const { emailSent } = await sendInviteEmail(db, env, {
        actor,
        invite,
        locale: resolveLocale().locale,
      })
      return { ...invite, emailSent }
    } catch (error) {
      asAppError(error)
    }
  })

export const listInvitesFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listInvites(getDb(getEnv()), actor)
    } catch (error) {
      asAppError(error)
    }
  },
)

export const revokeInviteFn = createServerFn({ method: "POST" })
  .validator(z.object({ inviteId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await revokeInvite(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateMemberRoleFn = createServerFn({ method: "POST" })
  .validator(z.object({ role: z.string(), userId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateMemberRole(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const removeMemberFn = createServerFn({ method: "POST" })
  .validator(z.object({ userId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await removeMember(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const listInboxFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return listInbox(getDb(getEnv()), actor)
  },
)

// Same cap as the command (`notificationIdsMax`): above it the request is
// refused here, and the command refuses again, never trimming the list.
const notificationIds = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(notificationIdsMax)

export const listNotificationsFn = createServerFn({ method: "GET" })
  .validator(
    z.object({
      // `nextCursor` of the previous page, verbatim.
      before: z
        .object({
          createdAt: z.number().int().nonnegative(),
          id: z.string().min(1).max(64),
        })
        .optional(),
      limit: z.number().int().min(1).max(notificationListMax).optional(),
      unreadOnly: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listNotifications(getDb(getEnv()), actor, data)
  })

export const getNotificationFn = createServerFn({ method: "GET" })
  .validator(z.object({ id: z.string().min(1).max(64) }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getNotification(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const countUnreadFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return { count: await countUnread(getDb(getEnv()), actor) }
  },
)

export const markNotificationsReadFn = createServerFn({ method: "POST" })
  .validator(z.object({ ids: notificationIds }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await markNotificationsRead(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const markNotificationsUnreadFn = createServerFn({ method: "POST" })
  .validator(z.object({ ids: notificationIds }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await markNotificationsUnread(getDb(getEnv()), {
        actor,
        ...data,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const markAllReadFn = createServerFn({ method: "POST" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return markAllRead(getDb(getEnv()), { actor })
  },
)

export const deleteNotificationsFn = createServerFn({ method: "POST" })
  .validator(z.object({ ids: notificationIds }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteNotifications(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

// POST: a GET would carry the typed search in the request URL (access
// logs, proxies); free text stays out of the query string.
export const searchIssuesFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      limit: z.number().int().min(1).max(issueSearchLimitMax).optional(),
      q: z.string().min(1).max(issueSearchQueryMax),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    return searchIssues(getDb(env), env, actor, data.q, data.limit)
  })

// The command menu's search: issue rows plus semantic document hits, as
// discriminated hits (`kind: "issue" | "document"`). Documents only ever
// arrive through the embeddings path, and that path is deadline-bounded
// best-effort inside the command, so a slow or absent provider only costs
// the menu its document rows, never the keyword hits or the response.
// POST: a GET would carry the typed search in the request URL (access
// logs, proxies); free text stays out of the query string.
export const searchCommandMenuFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      limit: z.number().int().min(1).max(issueSearchLimitMax).optional(),
      q: z.string().min(1).max(issueSearchQueryMax),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    return searchCommandMenu(getDb(env), env, actor, data.q, data.limit)
  })

// The assistant's context picker: keyword hits over projects, issues,
// documents and initiatives of the actor's workspace (empty `q` lists the
// most recently updated rows), at most `limit` per type.
// POST: a GET would carry the typed search in the request URL (access
// logs, proxies); free text stays out of the query string.
export const searchAssistantContextFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(ASSISTANT_CONTEXT_TYPE_LIMIT)
        .optional(),
      q: z.string().max(issueSearchQueryMax),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return searchAssistantContext(getDb(getEnv()), actor, data)
  })

// The label of one assistant context (from the route or a past run), or
// `null` when it is not visible in the actor's workspace. POST like the
// search: the picker calls both from the same surface.
export const resolveAssistantContextFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      id: z.string().min(1).max(256),
      type: z.enum(["artifact", "initiative", "issue", "project"]),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return resolveAssistantContext(getDb(getEnv()), actor, data)
  })

// Composer duplicate detection: up to 3 similar open issues for the text
// just typed. Non-blocking by contract — no embedding endpoint, provider
// error or capacity refusal ever answers an error to the composer, it just
// has no "Possíveis duplicadas" section.
// POST: a GET would carry the typed title draft in the request URL
// (access logs, proxies) before the issue even exists.
export const findSimilarIssuesFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      text: z.string().trim().min(1).max(issueSearchQueryMax),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    try {
      return await findSimilarIssues(getDb(env), env, actor, data.text)
    } catch {
      return []
    }
  })

// `query` stays `unknown` here: the command validates it against
// `issueQuerySchema` and answers `errors.view.queryInvalid`, so the client
// gets a translatable error instead of a validator rejection.
const viewFields = {
  description: z.string().optional(),
  name: z.string(),
  query: z.unknown(),
  teamId: z.string().nullable().optional(),
  visibility: z.string(),
}

export const listViewsFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return listViews(getDb(getEnv()), actor)
  },
)

export const getViewFn = createServerFn({ method: "GET" })
  .validator(z.object({ viewId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getView(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const createViewFn = createServerFn({ method: "POST" })
  .validator(z.object(viewFields))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createView(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateViewFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      ...viewFields,
      name: viewFields.name.optional(),
      query: viewFields.query.optional(),
      viewId: z.string(),
      visibility: viewFields.visibility.optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateView(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const deleteViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteView(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const favoriteViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await favoriteView(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const unfavoriteViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await unfavoriteView(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listFavoritesFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listFavorites(getDb(getEnv()), actor)
    } catch (error) {
      asAppError(error)
    }
  },
)

const favoriteTargetSchema = z.object({
  kind: z.string().min(1).max(32),
  targetId: z.string().min(1).max(128),
})

export const addFavoriteFn = createServerFn({ method: "POST" })
  .validator(favoriteTargetSchema)
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await addFavorite(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const removeFavoriteFn = createServerFn({ method: "POST" })
  .validator(favoriteTargetSchema)
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await removeFavorite(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const reorderFavoritesFn = createServerFn({ method: "POST" })
  .validator(
    z.object({ ids: z.array(z.string().min(1).max(64)).max(favoritesMax) }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await reorderFavorites(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const addCommentFn = createServerFn({ method: "POST" })
  .validator(z.object({ body: z.string(), issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await addComment(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const editCommentFn = createServerFn({ method: "POST" })
  .validator(z.object({ body: z.string(), commentId: z.string().min(1) }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await editComment(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const deleteCommentFn = createServerFn({ method: "POST" })
  .validator(z.object({ commentId: z.string().min(1) }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteComment(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

// `health` stays in both schemas on purpose: `z.object` strips unknown keys,
// and a stripped field could never reach the command that refuses it
// (`errors.project.healthReadOnly`). It is forwarded, never applied.
export const createProjectFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      health: z.string().optional(),
      leadUserId: z.string().nullable().optional(),
      name: z.string(),
      primaryTeamId: z.string().nullable().optional(),
      priority: z.string().optional(),
      startDate: z.string().nullable().optional(),
      status: z.string().optional(),
      targetDate: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateProjectFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      expectedDescriptionHash: z.string().length(64).optional(),
      health: z.string().optional(),
      leadUserId: z.string().nullable().optional(),
      name: z.string().optional(),
      primaryTeamId: z.string().nullable().optional(),
      priority: z.string().optional(),
      projectId: z.string(),
      startDate: z.string().nullable().optional(),
      status: z.string().optional(),
      targetDate: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listProjectsFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        includeArchived: z.boolean().optional(),
        deleted: z.boolean().optional(),
      })
      .optional(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listProjects(getDb(getEnv()), actor, data)
  })

export const getProjectFn = createServerFn({ method: "GET" })
  .validator(z.object({ projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getProject(getDb(getEnv()), {
        actor,
        projectId: data.projectId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const listProjectIssuesFn = createServerFn({ method: "GET" })
  .validator(z.object({ projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listProjectIssues(getDb(getEnv()), {
        actor,
        projectId: data.projectId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const postProjectUpdateFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      body: z.string(),
      health: z.string(),
      projectId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await postProjectUpdate(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listProjectUpdatesFn = createServerFn({ method: "GET" })
  .validator(
    z.object({
      limit: z.number().int().optional(),
      projectId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listProjectUpdates(getDb(getEnv()), { actor, ...data })
  })

/**
 * Generates this project's weekly update draft through the AI path (audited
 * agent run + pending draft; nothing is published here). A pending weekly
 * draft answers the call directly, so retrying after a failure or double
 * clicking never stacks drafts or updates.
 */
export const generateWeeklyProjectUpdateFn = createServerFn({ method: "POST" })
  .validator(z.object({ projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const result = await generateWeeklyProjectUpdate(getDb(env), actor, env, {
        locale: resolveLocale().locale,
        projectId: data.projectId,
      })
      return {
        deduped: result.deduped,
        draftId: result.draft.id,
        runId: result.runId,
      }
    } catch (error) {
      asAppError(error)
    }
  })

/** The project's pending weekly draft (id + run to deep-link), or null. */
export const pendingWeeklyProjectUpdateFn = createServerFn({ method: "GET" })
  .validator(z.object({ projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const draft = await getPendingWeeklyProjectUpdate(getDb(getEnv()), actor, {
      projectId: data.projectId,
    })
    return draft ? { draftId: draft.id, runId: draft.runId } : null
  })

export const setIssueProjectFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      issueId: z.string(),
      projectId: z.string().nullable(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setIssueProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

/**
 * Moves the selected issues into another team (DJA-639): one all-or-nothing
 * batch per call, the old keys becoming permanent aliases. The cap mirrors
 * the command's (distinct ids, 1–200).
 */
export const moveIssuesToTeamFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      issueIds: z.array(z.string().min(1).max(128)).min(1).max(200),
      teamId: z.string().min(1).max(128),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await moveIssuesToTeam(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const locateRecordInOtherWorkspacesFn = createServerFn({
  method: "POST",
})
  .validator(
    z.object({
      id: z.string().min(1).max(128),
      recordType: z.enum(["artifact", "issue", "project"]),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await locateRecordInOtherWorkspaces(getDb(getEnv()), {
        currentWorkspaceId: actor.workspaceId,
        id: data.id,
        recordType: data.recordType,
        userId: actor.userId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const previewTeamWorkspaceMoveFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      targetWorkspaceId: z.string().min(1).max(128),
      teamId: z.string().min(1).max(128),
    }),
  )
  .handler(async ({ data }) => {
    // Session only: the user comes from the session, never from the input.
    const { actor } = await requireWorkspaceMember()
    try {
      return await previewTeamWorkspaceMove(getDb(getEnv()), {
        targetWorkspaceId: data.targetWorkspaceId,
        teamId: data.teamId,
        userId: actor.userId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const moveTeamToWorkspaceFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      expectedPreviewHash: z.string().regex(/^[0-9a-f]{64}$/),
      targetWorkspaceId: z.string().min(1).max(128),
      teamId: z.string().min(1).max(128),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await moveTeamToWorkspace(db, {
        expectedPreviewHash: data.expectedPreviewHash,
        targetWorkspaceId: data.targetWorkspaceId,
        teamId: data.teamId,
        userId: actor.userId,
      })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const listCyclesFn = createServerFn({ method: "GET" })
  .validator(z.object({ teamId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listCycles(getDb(getEnv()), { actor, teamId: data.teamId })
    } catch (error) {
      asAppError(error)
    }
  })

export const getCycleFn = createServerFn({ method: "GET" })
  .validator(z.object({ cycleId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getCycle(getDb(getEnv()), { actor, cycleId: data.cycleId })
    } catch (error) {
      asAppError(error)
    }
  })

export const createCycleFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      endDate: z.string().nullable().optional(),
      name: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      teamId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createCycle(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const setIssueCycleFn = createServerFn({ method: "POST" })
  .validator(z.object({ cycleId: z.string().nullable(), issueId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await setIssueCycle(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const completeCycleFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      cycleId: z.string(),
      /** `"next"`, `"backlog"` or the id of an open cycle of the same team. */
      rollover: z.string().min(1).max(64),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await completeCycle(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const getWorkspaceFn = createServerFn({ method: "GET" }).handler(
  async () => {
    try {
      const { actor } = await requireWorkspaceMember()
      const db = getDb(getEnv())
      const rows = await db
        .select({ description: workspace.description, name: workspace.name })
        .from(workspace)
        .where(eq(workspace.id, actor.workspaceId))
        .limit(1)
      const row = rows[0]
      if (!row) throw new NotFoundError("errors.workspace.notFound")
      return { description: row.description, name: row.name }
    } catch (error) {
      asAppError(error)
    }
  },
)

export const updateWorkspaceFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().max(500).optional(),
      name: z.string().trim().min(1).max(80),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateWorkspace(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const deleteCycleFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      cycleId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteCycle(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listAgentsFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return {
      items: await listAgents(getDb(getEnv()), actor),
      scopes: [...API_SCOPES],
    }
  },
)

export const createAgentFn = createServerFn({ method: "POST" })
  .validator(z.object({ image: z.string().optional(), name: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createAgent(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateAgentFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      agentId: z.string(),
      banned: z.boolean().optional(),
      image: z.string().nullable().optional(),
      name: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateAgent(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const createAgentApiKeyFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      agentId: z.string(),
      expiresInDays: z.number(),
      name: z.string(),
      scopes: z.array(z.string()),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    try {
      return await createAgentApiKey(getDb(env), createAuth(env), {
        actor,
        ...data,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const listAgentApiKeysFn = createServerFn({ method: "GET" })
  .validator(z.object({ agentId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listAgentApiKeys(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const revokeAgentApiKeyFn = createServerFn({ method: "POST" })
  .validator(z.object({ agentId: z.string(), keyId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await revokeAgentApiKey(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const createApiKeyFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      expiresInDays: z.number(),
      name: z.string(),
      scopes: z.array(z.string()),
      workspaceId: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    // The key is bound to one workspace, the active one unless the caller
    // names another; the command re-checks the membership and the plugin
    // keeps only the hash. The clear key is returned exactly once, here.
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    try {
      return await createApiKeyFor(getDb(env), createAuth(env), {
        expiresInDays: data.expiresInDays,
        name: data.name,
        scopes: data.scopes,
        userId: actor.userId,
        workspaceId: data.workspaceId ?? actor.workspaceId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const listApiKeysFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { user } = await requireSession()
    return {
      items: await listApiKeysFor(getDb(getEnv()), user.id),
      scopes: [...API_SCOPES],
    }
  },
)

export const listApiKeyAuditEventsFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        cursor: z.string().optional(),
        limit: z.number().optional(),
      })
      .optional(),
  )
  .handler(async ({ data }) => {
    try {
      const { actor } = await requireWorkspaceMember()
      return await listApiKeyAuditEventsFor(getDb(getEnv()), actor, {
        cursor: data?.cursor,
        limit: data?.limit,
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError("errors.common.unknown", "INTERNAL", 500)
    }
  })

export const revokeApiKeyFn = createServerFn({ method: "POST" })
  .validator(z.object({ keyId: z.string() }))
  .handler(async ({ data }) => {
    const { user } = await requireSession()
    try {
      return await revokeApiKeyFor(getDb(getEnv()), {
        keyId: data.keyId,
        userId: user.id,
      })
    } catch (error) {
      asAppError(error)
    }
  })

// `health` stays on the schemas so a caller who sends it reaches the command
// that refuses it (`errors.initiative.healthReadOnly`) instead of being stripped.
export const createInitiativeFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      health: z.string().optional(),
      name: z.string(),
      ownerUserId: z.string().nullable().optional(),
      priority: z.string().optional(),
      status: z.string().optional(),
      targetDate: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createInitiative(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateInitiativeFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      expectedDescriptionHash: z.string().length(64).optional(),
      health: z.string().optional(),
      initiativeId: z.string(),
      name: z.string().optional(),
      ownerUserId: z.string().nullable().optional(),
      priority: z.string().optional(),
      status: z.string().optional(),
      targetDate: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateInitiative(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listInitiativesFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    return listInitiatives(getDb(getEnv()), actor)
  },
)

export const getInitiativeFn = createServerFn({ method: "GET" })
  .validator(z.object({ initiativeId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getInitiative(getDb(getEnv()), {
        actor,
        initiativeId: data.initiativeId,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const createIntakeFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      context: z.string().optional(),
      expectedOutcome: z.string().optional(),
      teamId: z.string().trim().min(1),
      title: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createIntake(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listIntakesFn = createServerFn({ method: "GET" })
  .validator(z.object({ teamId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listIntakes(getDb(getEnv()), { actor, ...data })
  })

export const getIntakeFn = createServerFn({ method: "GET" })
  .validator(z.object({ intakeId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getIntake(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const requestIntakeClarificationFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      intakeId: z.string().trim().min(1),
      question: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await requestIntakeClarification(getDb(getEnv()), {
        actor,
        ...data,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const respondToIntakeClarificationFn = createServerFn({
  method: "POST",
})
  .validator(
    z.object({
      clarificationId: z.string().trim().min(1),
      intakeId: z.string().trim().min(1),
      response: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await respondToIntakeClarification(getDb(getEnv()), {
        actor,
        ...data,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const snoozeIntakeFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      intakeId: z.string().trim().min(1),
      snoozedUntil: z.iso.datetime({ offset: true }),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await snoozeIntake(getDb(getEnv()), {
        actor,
        intakeId: data.intakeId,
        snoozedUntil: new Date(data.snoozedUntil),
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const resumeIntakeFn = createServerFn({ method: "POST" })
  .validator(z.object({ intakeId: z.string().trim().min(1) }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await resumeIntake(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const declineIntakeFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      intakeId: z.string().trim().min(1),
      reason: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await declineIntake(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const markIntakeDuplicateFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      duplicateOfIntakeId: z.string().trim().min(1),
      intakeId: z.string().trim().min(1),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await markIntakeDuplicate(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const promoteIntakeFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        description: z.string().optional(),
        intakeId: z.string().trim().min(1),
        name: z.string().optional(),
        projectId: z.string().trim().min(1).optional(),
        targetType: z.enum(["initiative", "project", "milestone", "issue"]),
        title: z.string().optional(),
      })
      .superRefine(({ projectId, targetType }, context) => {
        if (targetType === "milestone" && !projectId) {
          context.addIssue({
            code: "custom",
            message: "projectId is required for milestone promotion",
            path: ["projectId"],
          })
        }
      }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await promoteIntake(db, { actor, ...data })
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const linkInitiativeProjectFn = createServerFn({ method: "POST" })
  .validator(z.object({ initiativeId: z.string(), projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await linkInitiativeProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const unlinkInitiativeProjectFn = createServerFn({ method: "POST" })
  .validator(z.object({ initiativeId: z.string(), projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await unlinkInitiativeProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const postInitiativeUpdateFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      body: z.string(),
      health: z.string(),
      initiativeId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await postInitiativeUpdate(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listInitiativeUpdatesFn = createServerFn({ method: "GET" })
  .validator(
    z.object({
      initiativeId: z.string(),
      limit: z.number().int().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listInitiativeUpdates(getDb(getEnv()), { actor, ...data })
  })

export const listMilestonesFn = createServerFn({ method: "GET" })
  .validator(z.object({ projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listMilestones(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const createMilestoneFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      name: z.string(),
      projectId: z.string(),
      targetDate: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createMilestone(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const updateMilestoneFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      description: z.string().optional(),
      milestoneId: z.string(),
      name: z.string().optional(),
      targetDate: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateMilestone(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const reorderMilestonesFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      milestoneIds: z.array(z.string().min(1).max(64)).max(500),
      projectId: z.string(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await reorderMilestones(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const completeMilestoneFn = createServerFn({ method: "POST" })
  .validator(z.object({ milestoneId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await completeMilestone(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const deleteMilestoneFn = createServerFn({ method: "POST" })
  .validator(z.object({ milestoneId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteMilestone(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listMyActivityFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        limit: z.number().int().min(1).max(myActivityLimitMax).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listMyActivity(getDb(getEnv()), actor, { limit: data.limit })
  })

export const setIssueMilestoneFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      issueId: z.string(),
      milestoneId: z.string().nullable(),
    }),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setIssueMilestone(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const projectProgressSeriesFn = createServerFn({ method: "GET" })
  .validator(z.object({ projectId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await projectProgressSeries(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const cycleBurnupFn = createServerFn({ method: "GET" })
  .validator(z.object({ cycleId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await cycleBurnup(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const getNotificationPreferencesFn = createServerFn({ method: "GET" })
  .validator(z.object({}).strict())
  .handler(async () => {
    const { actor } = await requireWorkspaceMember()
    return getNotificationPreferences(getDb(getEnv()), actor)
  })

export const setNotificationPreferenceFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        // Absent is the inbox, the historical single channel.
        channel: z.enum(notificationChannels).optional(),
        enabled: z.boolean(),
        event: z.enum(notificationEvents),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const { channel = "inbox", ...input } = data
    const db = getDb(getEnv())
    try {
      return await (channel === "telegram"
        ? setTelegramNotificationPreference(db, actor, input)
        : setNotificationPreference(db, actor, input))
    } catch (error) {
      asAppError(error)
    }
  })

/**
 * Telegram link (CIN-76): the instance's bot, configured by the operator
 * with `TELEGRAM_BOT_USERNAME` and `TELEGRAM_BOT_TOKEN` (both optional).
 * The section validates the configuration through the scheduler's own check
 * (`telegramRuntimeConfig`): the installer's username rule, the exact token
 * shape the Bot API adapter format-checks (public decimal id, no leading
 * zero, base64url secret part) and the chat secret. The section and the
 * scheduler therefore agree on every input: a token half-typed at the
 * operator's terminal reads unavailable here and `off` on the tick, never
 * available-and-off, and starting a link refuses to write a challenge the
 * runtime would never confirm. Without a usable configuration the section
 * reads unavailable and starting a link refuses; disconnecting keeps
 * working (it needs no bot). The token stays server-side and never crosses
 * in a response.
 */
export interface TelegramBotConfig {
  token: string
  username: string
}

export function telegramBotConfig(
  env: Pick<
    AppEnv,
    "BETTER_AUTH_SECRET" | "TELEGRAM_BOT_TOKEN" | "TELEGRAM_BOT_USERNAME"
  >,
): TelegramBotConfig | null {
  // One validation for the settings handlers and the tick: what the
  // scheduler will run on is exactly what the section offers to link with.
  const config = telegramRuntimeConfig(env)
  if (config === null) {
    return null
  }
  return { token: config.token, username: config.username }
}

/** The official deep-link form (core.telegram.org/bots/features#deep-linking). */
export function telegramDeepLink(config: TelegramBotConfig, code: string) {
  return `https://t.me/${config.username}?start=${code}`
}

export interface TelegramNotificationsView {
  available: boolean
  expiresAt: Date | null
  /**
   * The opaque reference of the pending challenge (null outside "pending").
   * The UI ties its one-shot link to it: a read naming another generation
   * means the link was superseded, e.g. by a second tab of the same session.
   * It is a salted, truncated second hash of the stored digest — it reveals
   * no code, digest, connection id, token or chat material.
   */
  generation: string | null
  preferences: TelegramNotificationPreferences
  state: TelegramConnectionStatus["state"]
}

function telegramNotificationsView(
  available: boolean,
  preferences: TelegramNotificationPreferences,
  status: TelegramConnectionStatus,
): TelegramNotificationsView {
  // Only these fields cross the wire: the connection's identity, the chat
  // cipher and the start code never leave the server, and the status
  // command only ever discloses the expiry and the opaque generation
  // reference of a pending link.
  return {
    available,
    expiresAt: status.expiresAt,
    generation: status.generation,
    preferences,
    state: status.state,
  }
}

/** One read for the whole Telegram section: link state and channel opt-ins. */
export const getTelegramNotificationsFn = createServerFn({ method: "GET" })
  .validator(z.object({}).strict())
  .handler(async () => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    const [preferences, status] = await Promise.all([
      getTelegramNotificationPreferences(db, actor),
      getTelegramConnectionStatus(db, actor),
    ])
    return telegramNotificationsView(
      telegramBotConfig(env) !== null,
      preferences,
      status,
    )
  })

/**
 * Begins the member's own link and hands the fresh deep link back once, to
 * this response only: nothing persists it and the section shows it while it
 * mounts. The target is never client input — it is always the calling
 * human membership, asserted again by the command.
 */
export const startTelegramConnectionFn = createServerFn({ method: "POST" })
  .validator(z.object({}).strict())
  .handler(async () => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const config = telegramBotConfig(env)
    if (!config) {
      throw new ValidationError("errors.telegramConnection.botUnavailable")
    }
    try {
      const { code, expiresAt, generation } = await startTelegramConnection(
        getDb(env),
        actor,
        {},
      )
      // The plaintext code crosses only here, inside the fixed-origin link;
      // `generation` lets the mount tie the link to this challenge without
      // learning the code.
      return {
        expiresAt,
        generation,
        state: "pending" as const,
        url: telegramDeepLink(config, code),
      }
    } catch (error) {
      asAppError(error)
    }
  })

/** Drops the member's link; works even after the bot goes unconfigured. */
export const disconnectTelegramConnectionFn = createServerFn({
  method: "POST",
})
  .validator(z.object({}).strict())
  .handler(async () => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await disconnectTelegramConnection(getDb(getEnv()), actor)
    } catch (error) {
      asAppError(error)
    }
  })

export const listProjectActivityFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        limit: z.number().int().min(1).max(projectActivityLimitMax).optional(),
        projectId: z.string(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listProjectActivity(getDb(getEnv()), actor, {
      limit: data.limit,
      projectId: data.projectId,
    })
  })

// POST: a GET would carry the typed `query`/field-filter text in the
// request URL (access logs, proxies).
export const listArtifactsFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        cursor: z.string().optional(),
        deleted: z.boolean().optional(),
        agentRunId: z.string().optional(),
        field: z
          .object({
            key: z.string().min(1).max(ARTIFACT_FIELD_FILTER_MAX_BYTES),
            value: z.union([
              z.string().max(ARTIFACT_FIELD_FILTER_MAX_BYTES),
              z.number().finite(),
              z.boolean(),
              z.null(),
            ]),
          })
          .strict()
          .refine(isArtifactFieldFilterWithinLimit)
          .optional(),
        initiativeId: z.string().optional(),
        intakeId: z.string().optional(),
        issueId: z.string().optional(),
        kind: z.enum(ARTIFACT_KINDS).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        milestoneId: z.string().optional(),
        projectId: z.string().optional(),
        query: z.string().optional(),
        status: z.enum(ARTIFACT_STATUSES).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listArtifacts(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const trashArtifactFn = createServerFn({ method: "POST" })
  .validator(z.object({ artifactId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      await trashArtifact(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const restoreArtifactFn = createServerFn({ method: "POST" })
  .validator(z.object({ artifactId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      await restoreArtifact(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const getArtifactFn = createServerFn({ method: "GET" })
  .validator(z.object({ artifactId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return artifactDetailForTransport(
        await getArtifact(getDb(getEnv()), actor, data.artifactId),
      )
    } catch (error) {
      asAppError(error)
    }
  })

export const createArtifactFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        bodyMarkdown: z.string().optional(),
        fields: z.record(z.string(), z.unknown()).optional(),
        kind: z.enum(ARTIFACT_KINDS),
        links: z.array(artifactLinkInputSchema).optional(),
        ownerUserId: z.string().optional(),
        status: z.enum(ARTIFACT_STATUSES).optional(),
        title: z.string(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    try {
      const detail = await createArtifact(db, actor, {
        ...data,
        links: data.links?.map(toArtifactLinkInput),
      })
      void refreshWorkspaceEmbeddings(db, env, actor, {
        limit: 2,
      }).catch(() => undefined)
      return artifactDetailForTransport(detail)
    } catch (error) {
      asAppError(error)
    }
  })

export const updateArtifactFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        artifactId: z.string(),
        bodyMarkdown: z.string().optional(),
        expectedBodyMarkdownHash: z.string().length(64).optional(),
        expectedVersion: z.number().optional(),
        fields: z.record(z.string(), z.unknown()).optional(),
        kind: z.enum(ARTIFACT_KINDS).optional(),
        ownerUserId: z.string().nullable().optional(),
        status: z.enum(ARTIFACT_STATUSES).optional(),
        title: z.string().optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    try {
      const detail = await updateArtifact(db, actor, data)
      void refreshWorkspaceEmbeddings(db, env, actor, {
        limit: 2,
      }).catch(() => undefined)
      return artifactDetailForTransport(detail)
    } catch (error) {
      asAppError(error)
    }
  })

export const listArtifactVersionsFn = createServerFn({ method: "GET" })
  .validator(z.object({ artifactId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listArtifactVersions(getDb(getEnv()), actor, data.artifactId)
    } catch (error) {
      asAppError(error)
    }
  })

export const getArtifactVersionFn = createServerFn({ method: "GET" })
  .validator(z.object({ artifactId: z.string(), version: z.number() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return artifactVersionForTransport(
        await getArtifactVersion(
          getDb(getEnv()),
          actor,
          data.artifactId,
          data.version,
        ),
      )
    } catch (error) {
      asAppError(error)
    }
  })

export const linkArtifactFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({ artifactId: z.string(), target: artifactLinkTargetSchema })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await linkArtifact(getDb(getEnv()), actor, {
        artifactId: data.artifactId,
        target: data.target,
      })
    } catch (error) {
      asAppError(error)
    }
  })

export const unlinkArtifactFn = createServerFn({ method: "POST" })
  .validator(z.object({ artifactId: z.string(), linkId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await unlinkArtifact(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const listWorkspaceActivityFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        actorKind: z.enum(["human", "ai_agent"]).optional(),
        actorUserId: z.string().optional(),
        cursor: z.string().optional(),
        eventId: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        targetType: z.enum(workspaceActivityTargetTypes).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const result = await listWorkspaceActivity(getDb(getEnv()), actor, data)
      return {
        ...result,
        items: result.items.map((item) => ({
          ...item,
          payload: jsonValue(item.payload),
        })),
      }
    } catch (error) {
      asAppError(error)
    }
  })

export const listActivityEventLinkOptionsFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listActivityEventLinkOptions(getDb(getEnv()), actor, data)
  })

export const reopenMilestoneFn = createServerFn({ method: "POST" })
  .validator(z.object({ milestoneId: z.string() }))
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await reopenMilestone(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const projectProgressSeriesBatchFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        projectIds: z
          .array(z.string().max(64))
          .max(projectProgressSeriesBatchMax),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await projectProgressSeriesBatch(
        getDb(getEnv()),
        actor,
        data.projectIds,
      )
    } catch (error) {
      asAppError(error)
    }
  })

export const getAiStatusFn = createServerFn({ method: "GET" }).handler(
  async () => {
    await requireWorkspaceMember()
    return aiStatusForTransport(getEnv())
  },
)

export const listAgentRunsFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        actorOnly: z.boolean().optional(),
        contextId: z.string().max(64).optional(),
        contextType: z.enum(AGENT_CONTEXT_TYPES).optional(),
        cursor: z.string().max(256).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listAgentRuns(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const listPendingAgentDraftRunsFn = createServerFn({ method: "GET" })
  .validator(
    z.object({ limit: z.number().int().min(1).max(6).optional() }).strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    return listPendingAgentDraftRuns(getDb(getEnv()), actor, data)
  })

/**
 * The actor's pending decisions (CIN-133): AI drafts awaiting their
 * approval, intakes awaiting their answer, and projects they lead overdue
 * for an update. A read: it never resolves an item, and every item is
 * derived from live state, so an item a decision (or a lost access) moved
 * is simply gone from the next read.
 */
export const listPendingDecisionsFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        // `nextCursor` of the previous page, verbatim: an opaque position the
        // command re-validates (a malformed one is refused, 400).
        cursor: z.string().min(1).max(128).optional(),
        // Same cap as the command (`pendingDecisionsListMax`).
        limit: z.number().int().min(1).max(pendingDecisionsListMax).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listPendingDecisions(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const getAgentRunFn = createServerFn({ method: "GET" })
  .validator(z.object({ runId: z.string().min(1).max(64) }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getAgentRun(getDb(getEnv()), actor, data.runId)
    } catch (error) {
      asAppError(error)
    }
  })

export const applyDraftFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        draftId: z.string().min(1).max(64),
        edits: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      const env = getEnv()
      const db = getDb(env)
      const result = await applyDraft(db, actor, data)
      kickWebhooks(db, env)
      return result
    } catch (error) {
      asAppError(error)
    }
  })

export const rejectDraftFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        draftId: z.string().min(1).max(64),
        reason: z.string().max(500).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await rejectDraft(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const rejectAgentRunFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        reason: z.string().max(500).optional(),
        runId: z.string().min(1).max(64),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await rejectAgentRun(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const setAgentRunFeedbackFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        feedback: z.enum(["up", "down"]),
        note: z.string().max(2000).optional(),
        runId: z.string().min(1).max(64),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setAgentRunFeedback(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const listSkillsFn = createServerFn({ method: "GET" })
  .validator(z.object({ scope: z.enum(SKILL_SCOPES).optional() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listSkills(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const getSkillFn = createServerFn({ method: "GET" })
  .validator(z.object({ skillId: z.string().min(1).max(64) }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await getSkill(getDb(getEnv()), actor, data.skillId)
    } catch (error) {
      asAppError(error)
    }
  })

export const createSkillFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        bodyMarkdown: z.string().min(1).max(12000),
        description: z.string().max(280),
        name: z.string().min(1).max(80),
        scope: z.enum(SKILL_SCOPES),
        teamId: z.string().min(1).max(64).optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createSkill(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const createSkillVersionFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        bodyMarkdown: z.string().min(1).max(12000),
        changeNote: z.string().max(280).optional(),
        expectedVersion: z.number().int().min(1),
        skillId: z.string().min(1).max(64),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await createSkillVersion(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const setSkillStatusFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        skillId: z.string().min(1).max(64),
        status: z.enum(SKILL_STATUSES),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setSkillStatus(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const updateSkillMetaFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        description: z.string().max(280).optional(),
        name: z.string().min(1).max(80).optional(),
        skillId: z.string().min(1).max(64),
      })
      .strict()
      .refine(
        (data) => data.name !== undefined || data.description !== undefined,
      ),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await updateSkillMeta(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

/**
 * Workspace webhooks (DJA-383), owner or admin only (the commands assert
 * it). The signing secret is in the create response only; list and
 * delivery reads never carry it. The URL travels in a POST body.
 */
export const listWebhooksFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listWebhooks(getDb(getEnv()), actor)
    } catch (error) {
      asAppError(error)
    }
  },
)

export const createWebhookFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        eventTypes: z
          .array(z.enum(WEBHOOK_EVENT_TYPES))
          .min(1)
          .max(WEBHOOK_EVENT_TYPES.length)
          .nullable()
          .optional(),
        projectId: z.string().min(1).max(64).nullable().optional(),
        url: z.string().min(1).max(webhookUrlMax),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    try {
      return await createWebhook(getDb(env), { actor, env, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const setWebhookDisabledFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        disabled: z.boolean(),
        webhookId: z.string().min(1).max(64),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await setWebhookDisabled(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const deleteWebhookFn = createServerFn({ method: "POST" })
  .validator(z.object({ webhookId: z.string().min(1).max(64) }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await deleteWebhook(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const listWebhookDeliveriesFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        before: z
          .object({
            createdAt: z.number().int().nonnegative(),
            id: z.string().min(1).max(64),
          })
          .strict()
          .optional(),
        limit: z.number().int().min(1).max(webhookDeliveriesListMax).optional(),
        webhookId: z.string().min(1).max(64),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await listWebhookDeliveries(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const getLiveCursorFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { actor } = await requireWorkspaceMember()
    try {
      return { cursor: await liveCursor(getDb(getEnv()), actor) }
    } catch (error) {
      asAppError(error)
    }
  },
)

export const pollLiveFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        cursor: z.string().max(64),
        heartbeat: z.boolean(),
        scope: z
          .object({
            type: z.enum(LIVE_SCOPE_TYPES),
            id: z.string().min(1).max(128),
          })
          .strict(),
      })
      .strict() satisfies z.ZodType<LivePollInput>,
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await pollLive(getDb(getEnv()), actor, data)
    } catch (error) {
      asAppError(error)
    }
  })

export const archiveProjectFn = createServerFn({ method: "POST" })
  .validator(z.object({ projectId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await archiveProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const unarchiveProjectFn = createServerFn({ method: "POST" })
  .validator(z.object({ projectId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await unarchiveProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const trashProjectFn = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        projectId: z.string(),
        expectedIssueCount: z.number().int().nonnegative(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await trashProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })

export const restoreProjectFn = createServerFn({ method: "POST" })
  .validator(z.object({ projectId: z.string() }).strict())
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    try {
      return await restoreProject(getDb(getEnv()), { actor, ...data })
    } catch (error) {
      asAppError(error)
    }
  })
