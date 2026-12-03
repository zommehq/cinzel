import { sql } from "drizzle-orm"
import {
  type AnySQLiteColumn,
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_IDEMPOTENCY_KEY,
  ATTACHMENT_MAX_NAME,
  ATTACHMENT_STATUSES,
  ATTACHMENT_TARGET_TYPES,
} from "@/lib/attachment-fields"
import { githubCiStates, githubPrStates } from "@/lib/github-pr"
import { INTAKE_ORIGINS, INTAKE_STATUSES } from "@/lib/intake-fields"
import { ISSUE_SUBSCRIPTION_STATES } from "@/lib/issue-subscription-fields"
import {
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_EVENT_TYPES,
} from "@/lib/webhook-fields"

export const user = sqliteTable(
  "user",
  {
    agentOwnerUserId: text("agentOwnerUserId").references(
      (): AnySQLiteColumn => user.id,
      { onDelete: "set null" },
    ),
    agentWorkspaceId: text("agentWorkspaceId").references(
      (): AnySQLiteColumn => workspace.id,
      { onDelete: "cascade" },
    ),
    banned: integer("banned", { mode: "boolean" }).notNull().default(false),
    banExpires: integer("banExpires", { mode: "timestamp_ms" }),
    banReason: text("banReason"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    email: text("email").notNull().unique(),
    emailVerified: integer("emailVerified", { mode: "boolean" })
      .notNull()
      .default(false),
    id: text("id").primaryKey(),
    image: text("image"),
    kind: text("kind", { enum: ["human", "agent"] })
      .notNull()
      .default("human"),
    name: text("name").notNull(),
    role: text("role").notNull().default("user"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check("user_kind_check", sql`${table.kind} IN ('human', 'agent')`),
    index("user_agent_workspace_idx").on(table.agentWorkspaceId, table.kind),
  ],
)

export const session = sqliteTable("session", {
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
  id: text("id").primaryKey(),
  impersonatedBy: text("impersonatedBy"),
  ipAddress: text("ipAddress"),
  token: text("token").notNull().unique(),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  userAgent: text("userAgent"),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
})

export const account = sqliteTable(
  "account",
  {
    accessToken: text("accessToken"),
    accessTokenExpiresAt: integer("accessTokenExpiresAt", {
      mode: "timestamp_ms",
    }),
    accountId: text("accountId").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    idToken: text("idToken"),
    issuer: text("issuer").notNull().default("local:credential"),
    password: text("password"),
    providerId: text("providerId").notNull(),
    refreshToken: text("refreshToken"),
    refreshTokenExpiresAt: integer("refreshTokenExpiresAt", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("account_issuer_accountId_unique").on(
      table.issuer,
      table.accountId,
    ),
  ],
)

export const verification = sqliteTable("verification", {
  createdAt: integer("createdAt", { mode: "timestamp_ms" }),
  expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }),
  value: text("value").notNull(),
})

// Per-e-mail throttle for sessionless OTP sends (password reset and resending
// verification). One row per normalized e-mail: the plugin deletes the
// `verification` row for unknown e-mails (non-enumeration), so that table
// cannot throttle them and cannot hold a daily count — this one throttles
// known and unknown alike with the same `{ ok: true }` answer either way.
export const otpSendThrottle = sqliteTable("otp_send_throttle", {
  day: text("day").notNull(),
  dayCount: integer("dayCount").notNull().default(1),
  email: text("email").primaryKey(),
  lastSentAt: integer("lastSentAt").notNull(),
})

// Better Auth database rate-limit storage (`rateLimit.storage: "database"`).
// The export must be named `rateLimit` (the model name the drizzle adapter
// resolves); column names follow the core rate-limit schema, including the
// `id` every checked table carries.
export const rateLimit = sqliteTable(
  "rate_limit",
  {
    count: integer("count").notNull(),
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    lastRequest: integer("lastRequest").notNull(),
  },
  (table) => [uniqueIndex("rate_limit_key_unique").on(table.key)],
)

// Better Auth api-key plugin (@better-auth/api-key). Column names and types come
// from the plugin schema; do not rename them.
//
// `referenceId` is the key owner (a `user.id` for the `agent` configuration).
// There is no FK because the target depends on `configId`; ownership is
// validated by the guard that resolves the key into an actor.
//
// `key` stores the HASH of the key, never the clear value. `start` keeps the
// first characters (prefix included) only for display.
export const apikey = sqliteTable(
  "apikey",
  {
    configId: text("configId").notNull().default("default"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).default(true),
    expiresAt: integer("expiresAt", { mode: "timestamp_ms" }),
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    lastRefillAt: integer("lastRefillAt", { mode: "timestamp_ms" }),
    lastRequest: integer("lastRequest", { mode: "timestamp_ms" }),
    metadata: text("metadata"),
    name: text("name"),
    permissions: text("permissions"),
    prefix: text("prefix"),
    rateLimitEnabled: integer("rateLimitEnabled", { mode: "boolean" }).default(
      true,
    ),
    rateLimitMax: integer("rateLimitMax"),
    rateLimitTimeWindow: integer("rateLimitTimeWindow"),
    referenceId: text("referenceId").notNull(),
    refillAmount: integer("refillAmount"),
    refillInterval: integer("refillInterval"),
    remaining: integer("remaining"),
    requestCount: integer("requestCount").default(0),
    start: text("start"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    // Verification lookup: the incoming key is hashed and searched here.
    uniqueIndex("uniq_apikey_key").on(table.key),
    // Listing by owner inside one configuration.
    index("idx_apikey_reference").on(table.referenceId, table.configId),
    // Expired-key sweeps.
    index("idx_apikey_expires").on(table.expiresAt),
  ],
)

// Triggers in drizzle/0026_api_key_audit_event.sql write these private events
// atomically with agent-key creation and revocation. No foreign keys preserve
// the audit record if its owner or workspace is later deleted.
export const apiKeyAuditEvent = sqliteTable(
  "api_key_audit_event",
  {
    action: text("action", { enum: ["created", "revoked"] }).notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    keyId: text("keyId").notNull(),
    ownerUserId: text("ownerUserId").notNull(),
    workspaceId: text("workspaceId").notNull(),
  },
  (table) => [
    index("api_key_audit_event_owner_workspace_created_idx").on(
      table.ownerUserId,
      table.workspaceId,
      table.createdAt,
    ),
  ],
)

export const workspace = sqliteTable("workspace", {
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  description: text("description").notNull().default(""),
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /**
   * The workspace's segment in the public URL path (`/<slug>/issues/<id>`),
   * migration 0030: backfilled for existing rows, generated by
   * `createWorkspaceWithOwner` for new ones, unique
   * (`workspace_slug_unique`), never changed by a rename. Nullable in the
   * type only because the column exists before the backfill runs.
   */
  slug: text("slug"),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
})

export const workspaceMembership = sqliteTable(
  "workspace_membership",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    email: text("email").notNull(),
    id: text("id").primaryKey(),
    role: text("role").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("workspace_membership_workspace_user_unique").on(
      table.workspaceId,
      table.userId,
    ),
    index("workspace_membership_user_id_idx").on(table.userId),
  ],
)

// E-mail invite into a workspace. Accepted automatically when a user whose
// verified e-mail matches loads their session; the row is the audit trail of
// who invited, who accepted and when (or when it was revoked).
export const workspaceInvite = sqliteTable(
  "workspace_invite",
  {
    acceptedAt: integer("acceptedAt", { mode: "timestamp_ms" }),
    acceptedByUserId: text("acceptedByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    // Always stored lower-cased and trimmed.
    email: text("email").notNull(),
    expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    invitedByUserId: text("invitedByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    revokedAt: integer("revokedAt", { mode: "timestamp_ms" }),
    // "admin" or "member": ownership is never granted by invite.
    role: text("role").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    // One open invite per e-mail and workspace; accepted and revoked rows are
    // history and do not block a new invite.
    uniqueIndex("workspace_invite_pending_unique")
      .on(table.workspaceId, table.email)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    index("workspace_invite_email_idx").on(table.email),
  ],
)

export const team = sqliteTable(
  "team",
  {
    // One of the twelve `avatar-*` palette keys (`teamColors`). Commands
    // always write it (`teamColor(id)` unless chosen); the DB default '' is
    // the backfill marker of migration 0010 (not a palette color, so a resumed
    // backfill cannot mistake a chosen `gray` for it). Readers map '' to
    // `teamColor(id)` (`storedTeamColor`).
    color: text("color").notNull().default(""),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    // Last cycle number handed out, bumped in the same batch as the insert
    // (`createCycle`), the same way `issueSequence` numbers issues.
    cycleSequence: integer("cycleSequence").notNull().default(0),
    description: text("description").notNull().default(""),
    // Name of a vendored icon (`teamIcons`).
    icon: text("icon").notNull().default("users"),
    id: text("id").primaryKey(),
    issueSequence: integer("issueSequence").notNull().default(0),
    key: text("key").notNull(),
    name: text("name").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("team_workspace_key_unique").on(table.workspaceId, table.key),
    // Parent of the composite FK on `cycle`: a cycle can only name a
    // (team, workspace) pair that really exists.
    uniqueIndex("team_id_workspace_unique").on(table.id, table.workspaceId),
  ],
)

export const intake = sqliteTable(
  "intake",
  {
    context: text("context").notNull().default(""),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    declineReason: text("declineReason"),
    duplicateOfIntakeId: text("duplicateOfIntakeId").references(
      (): AnySQLiteColumn => intake.id,
      { onDelete: "no action" },
    ),
    expectedOutcome: text("expectedOutcome").notNull().default(""),
    id: text("id").primaryKey(),
    origin: text("origin", { enum: INTAKE_ORIGINS }).notNull(),
    snoozedUntil: integer("snoozedUntil", { mode: "timestamp_ms" }),
    sourceAgentDraftId: text("sourceAgentDraftId").references(
      () => agentDraft.id,
      { onDelete: "no action" },
    ),
    status: text("status", { enum: INTAKE_STATUSES }).notNull().default("open"),
    teamId: text("teamId").notNull(),
    title: text("title").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "intake_ai_source_check",
      sql`(${table.origin} = 'human' and ${table.sourceAgentDraftId} is null) or (${table.origin} = 'ai_agent' and ${table.sourceAgentDraftId} is not null)`,
    ),
    foreignKey({
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [team.id, team.workspaceId],
      name: "intake_team_workspace_fk",
    }).onDelete("cascade"),
    index("intake_workspace_team_created_idx").on(
      table.workspaceId,
      table.teamId,
      table.createdAt,
      table.id,
    ),
    uniqueIndex("intake_source_agent_draft_unique").on(
      table.sourceAgentDraftId,
    ),
  ],
)

export const intakeClarification = sqliteTable(
  "intake_clarification",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    id: text("id").primaryKey(),
    intakeId: text("intakeId")
      .notNull()
      .references(() => intake.id, { onDelete: "cascade" }),
    question: text("question").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("intake_clarification_history_idx").on(
      table.workspaceId,
      table.intakeId,
      table.createdAt,
      table.id,
    ),
  ],
)

export const intakeClarificationResponse = sqliteTable(
  "intake_clarification_response",
  {
    clarificationId: text("clarificationId")
      .notNull()
      .references(() => intakeClarification.id, { onDelete: "cascade" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    id: text("id").primaryKey(),
    response: text("response").notNull(),
  },
  (table) => [
    uniqueIndex("intake_clarification_response_question_unique").on(
      table.clarificationId,
    ),
  ],
)

export const intakePromotion = sqliteTable(
  "intake_promotion",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    intakeId: text("intakeId")
      .primaryKey()
      .references(() => intake.id, { onDelete: "cascade" }),
    targetId: text("targetId").notNull(),
    targetType: text("targetType", {
      enum: ["initiative", "project", "milestone", "issue"],
    }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("intake_promotion_target_unique").on(
      table.targetType,
      table.targetId,
    ),
    index("intake_promotion_workspace_idx").on(table.workspaceId),
  ],
)

export const project = sqliteTable(
  "project",
  {
    archivedAt: integer("archivedAt", { mode: "timestamp_ms" }),
    deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
    deletedByUserId: text("deletedByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    description: text("description").notNull().default(""),
    // Copy of the latest `project_update.health`, written in the same batch
    // as the update; `none` until the first one. Never edited directly: the
    // shown state derives from this plus `lastUpdateAt` and `status`
    // (`healthState` in `src/lib/project-fields`).
    health: text("health").notNull().default("none"),
    id: text("id").primaryKey(),
    // When the latest update was posted; null before the first one.
    lastUpdateAt: integer("lastUpdateAt", { mode: "timestamp_ms" }),
    leadUserId: text("leadUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    primaryTeamId: text("primaryTeamId").references(() => team.id, {
      onDelete: "set null",
    }),
    // Same closed set as `issue.priority` (`src/lib/issue-fields`).
    priority: text("priority").notNull().default("none"),
    // Optional civil `YYYY-MM-DD`. On or before `targetDate` when both exist.
    startDate: text("startDate"),
    status: text("status").notNull().default("planned"),
    targetDate: text("targetDate"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("project_workspace_deleted_idx").on(
      table.workspaceId,
      table.deletedAt,
    ),
    index("project_workspace_id_idx").on(table.workspaceId),
    index("project_lead_user_id_idx").on(table.leadUserId),
    index("project_primary_team_id_idx").on(table.primaryTeamId),
    // Parent of the composite FK on `milestone`: a milestone can only name a
    // (project, workspace) pair that really exists.
    uniqueIndex("project_id_workspace_unique").on(table.id, table.workspaceId),
  ],
)

// Append-only progress report on a project: one health plus a narrative,
// posted by a member. The project keeps a copy of the latest health and
// timestamp (`project.health`, `project.lastUpdateAt`) so lists derive the
// state without joining here. No edit or delete path.
export const projectUpdate = sqliteTable(
  "project_update",
  {
    authorUserId: text("authorUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    body: text("body").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    health: text("health").notNull(),
    id: text("id").primaryKey(),
    projectId: text("projectId")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("project_update_project_created_idx").on(
      table.projectId,
      table.createdAt,
    ),
    index("project_update_workspace_id_idx").on(table.workspaceId),
  ],
)

// Phase inside one project (BR-PAR-013). Not shared. `position` is the manual
// order (BR-PAR-017). `completedAt` is the only stored completion fact
// (BR-PAR-016); "current" is the first open row by position and is not stored.
// `(projectId, workspaceId)` is one composite FK, so a milestone cannot sit in
// a workspace other than its project's.
export const milestone = sqliteTable(
  "milestone",
  {
    completedAt: integer("completedAt", { mode: "timestamp_ms" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    description: text("description").notNull().default(""),
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    projectId: text("projectId").notNull(),
    targetDate: text("targetDate"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    foreignKey({
      columns: [table.projectId, table.workspaceId],
      foreignColumns: [project.id, project.workspaceId],
      name: "milestone_project_workspace_fk",
    }).onDelete("cascade"),
    uniqueIndex("milestone_project_position_unique").on(
      table.projectId,
      table.position,
    ),
    index("milestone_workspace_id_idx").on(table.workspaceId),
  ],
)

// Weekly sprint container, per team. Dates are civil `YYYY-MM-DD`; cycles of
// one team never overlap (guarded by the write batch, not by an index: SQLite
// has no range exclusion). `completedAt` closes the cycle; the other states
// (active, upcoming, past) derive from the dates (`src/lib/cycle-fields`).
// `(teamId, workspaceId)` is one composite FK to `team`, so a cycle can never
// sit in a workspace other than its team's. `issue.cycleId` stays a plain FK
// (a composite one would rebuild `issue`); the commands spell out team and
// workspace in every statement that writes it.
export const cycle = sqliteTable(
  "cycle",
  {
    completedAt: integer("completedAt", { mode: "timestamp_ms" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    endDate: text("endDate").notNull(),
    id: text("id").primaryKey(),
    name: text("name"),
    // Sequential per team, read from `team.cycleSequence` in the insert batch.
    number: integer("number").notNull(),
    startDate: text("startDate").notNull(),
    teamId: text("teamId").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    foreignKey({
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [team.id, team.workspaceId],
      name: "cycle_team_workspace_fk",
    }).onDelete("cascade"),
    uniqueIndex("cycle_team_number_unique").on(table.teamId, table.number),
    index("cycle_workspace_id_idx").on(table.workspaceId),
    index("cycle_team_dates_idx").on(
      table.teamId,
      table.startDate,
      table.endDate,
    ),
  ],
)

export const issue = sqliteTable(
  "issue",
  {
    // Hidden from the active lists but kept whole; `unarchiveIssue` clears it.
    archivedAt: integer("archivedAt", { mode: "timestamp_ms" }),
    assigneeUserId: text("assigneeUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    // Who created the issue (human or the owner of an agent key); nullable
    // because rows predate the column and because users can be deleted.
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    // Cycle of the issue's own team (`setIssueCycle` refuses another team's).
    cycleId: text("cycleId").references(() => cycle.id, {
      onDelete: "set null",
    }),
    // Trash, like `artifact.deletedAt`: restorable, absent from every read
    // except the trash itself.
    deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
    deletedByUserId: text("deletedByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    description: text("description").notNull().default(""),
    // Calendar date `YYYY-MM-DD`, same shape as `project.targetDate`.
    dueDate: text("dueDate"),
    // Integer 0–100 or null; no configurable scale in this slice.
    estimate: integer("estimate"),
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    kind: text("kind").notNull().default("task"),
    // Milestone of the issue's own project (`setIssueMilestone` refuses
    // another project's). Cleared when the project changes. Plain FK: a
    // composite one would rebuild `issue`. The command checks project and
    // workspace on every write.
    milestoneId: text("milestoneId").references(() => milestone.id, {
      onDelete: "set null",
    }),
    number: integer("number").notNull(),
    // Parent issue in the same workspace (sub-issues may cross teams). The
    // command refuses self-reference and cycles; the FK only keeps it dangling
    // free when the parent goes away.
    parentId: text("parentId").references((): AnySQLiteColumn => issue.id, {
      onDelete: "set null",
    }),
    projectId: text("projectId").references(() => project.id, {
      onDelete: "set null",
    }),
    priority: text("priority").notNull().default("none"),
    status: text("status").notNull().default("todo"),
    teamId: text("teamId")
      .notNull()
      .references(() => team.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("issue_workspace_key_unique").on(table.workspaceId, table.key),
    index("issue_workspace_status_idx").on(table.workspaceId, table.status),
    index("issue_team_id_idx").on(table.teamId),
    index("issue_project_id_idx").on(table.projectId),
    index("issue_milestone_id_idx").on(table.milestoneId),
    index("issue_parent_id_idx").on(table.parentId),
    index("issue_cycle_id_idx").on(table.cycleId),
    index("issue_workspace_deleted_archived_idx").on(
      table.workspaceId,
      table.deletedAt,
      table.archivedAt,
    ),
  ],
)

// Workspace-scoped label. Archived labels stay on the issues that carry them
// and only disappear from pickers; the name is unique per workspace ignoring case.
export const label = sqliteTable(
  "label",
  {
    archivedAt: integer("archivedAt", { mode: "timestamp_ms" }),
    // One of the eight named tokens in `labelColors` (`src/lib/issue-fields`).
    color: text("color").notNull().default("gray"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    description: text("description").notNull().default(""),
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    // Case-insensitive (SQLite `lower()`, ASCII folding) so "Bug" and "bug"
    // cannot coexist whatever the commands check first.
    uniqueIndex("label_workspace_name_unique").on(
      table.workspaceId,
      sql`lower(${table.name})`,
    ),
  ],
)

export const issueLabel = sqliteTable(
  "issue_label",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    issueId: text("issueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    labelId: text("labelId")
      .notNull()
      .references(() => label.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.labelId] }),
    index("issue_label_label_id_idx").on(table.labelId),
  ],
)

// Directed relation stored once: `issueId` blocks / is related to / is a
// duplicate of `relatedIssueId`. "Blocked by" is the inverse lookup on
// `relatedIssueId`, never a second row.
export const issueRelation = sqliteTable(
  "issue_relation",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    issueId: text("issueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    relatedIssueId: text("relatedIssueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    // "blocks" | "related" | "duplicate" (`relationTypes`).
    type: text("type").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("issue_relation_unique").on(
      table.issueId,
      table.relatedIssueId,
      table.type,
    ),
    index("issue_relation_related_issue_id_idx").on(table.relatedIssueId),
  ],
)

export const comment = sqliteTable(
  "comment",
  {
    authorUserId: text("authorUserId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    // Deleted comments keep their place in the thread with an empty body.
    deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
    id: text("id").primaryKey(),
    issueId: text("issueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    // Set by an edit; null means never edited.
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [index("comment_issue_id_idx").on(table.issueId)],
)

// Append-only guards live in drizzle/0025_activity_event_append_only.sql;
// Drizzle does not model triggers, so update its protected-column WHEN clause
// whenever a column is added here.
export const activityEvent = sqliteTable(
  "activity_event",
  {
    // Which credential produced the event when the actor is an AI agent
    // (api key id); null for humans acting through their session.
    actorCredentialId: text("actorCredentialId"),
    // "human" or "ai_agent": AI writes go through the same commands, so the
    // audit trail is the only place that tells the two apart.
    actorKind: text("actorKind").notNull().default("human"),
    actorUserId: text("actorUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    // Set only for issue events; workspace-level events (members, invites)
    // leave it null and describe their subject through `targetType`/`targetId`.
    issueId: text("issueId").references(() => issue.id, {
      onDelete: "cascade",
    }),
    payload: text("payload").notNull().default("{}"),
    // What the event is about: "issue" | "workspace" | "member" | "invite"
    // | "label" | "cycle" | "team" | "initiative" | "project" |
    // "milestone" | "artifact". Issue events carry `targetId = issueId`;
    // member events the user id, team events the team id.
    targetId: text("targetId").notNull(),
    targetType: text("targetType").notNull(),
    type: text("type").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("activity_event_workspace_idx").on(table.workspaceId),
    index("activity_event_issue_id_idx").on(table.issueId),
    index("activity_event_actor_credential_id_idx").on(table.actorCredentialId),
    index("activity_event_target_idx").on(table.targetType, table.targetId),
    // Series reads seek workspace + type. createdAt stays out: the OR across
    // types still sorts (see drizzle/0013_activity_event_workspace_type.sql).
    index("activity_event_workspace_type_idx").on(
      table.workspaceId,
      table.type,
    ),
    // My-issues activity seeks one actor's rows in time order
    // (drizzle/0016_activity_event_actor_idx.sql).
    index("activity_event_workspace_actor_created_idx").on(
      table.workspaceId,
      table.actorUserId,
      table.createdAt,
    ),
  ],
)

// Yjs is a disposable cache of the canonical Markdown, with pending session effects.
export const collabDocument = sqliteTable(
  "collab_document",
  {
    targetType: text("targetType").notNull(),
    targetId: text("targetId").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    state: blob("state", { mode: "buffer" }).notNull(),
    generation: text("generation").notNull(),
    baseMarkdownHash: text("baseMarkdownHash").notNull(),
    pending: text("pending")
      .notNull()
      .default('{"contributors":[],"mentions":[]}'),
    pendingVersion: integer("pendingVersion").notNull().default(0),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.targetType, table.targetId] }),
    index("collab_document_workspace_idx").on(table.workspaceId),
  ],
)

// One heartbeat per human member and page scope; expiry handles multiple tabs.
export const pagePresence = sqliteTable(
  "page_presence",
  {
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scopeType: text("scopeType").notNull(),
    scopeId: text("scopeId").notNull(),
    lastSeenAt: integer("lastSeenAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check(
      "page_presence_scope_type_check",
      sql`${table.scopeType} in ('issue', 'project', 'board')`,
    ),
    primaryKey({
      columns: [
        table.workspaceId,
        table.scopeType,
        table.scopeId,
        table.userId,
      ],
    }),
    index("page_presence_user_idx").on(table.userId),
  ],
)

// One inbox entry per (event, recipient), written by the same batch as the
// event (`notificationFanOut` in `commands/notification`): recipients are
// resolved in SQL from the current membership, so a user removed from the
// workspace never gets a new row, and the actor never notifies themself.
// `readAt` is the only state; "delete" removes the row (the event stays as
// the audit record), so every read is one predicate on the inbox index.
// Retention: at most `notificationsPerUserMax` rows per (workspace, user),
// pruned by the fan-out itself.
export const notification = sqliteTable(
  "notification",
  {
    activityEventId: text("activityEventId")
      .notNull()
      .references(() => activityEvent.id, { onDelete: "cascade" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    // Copy of the event's issue (null for project events) so the inbox list
    // joins the issue without going through the event.
    issueId: text("issueId").references(() => issue.id, {
      onDelete: "cascade",
    }),
    readAt: integer("readAt", { mode: "timestamp_ms" }),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    // The fan-out invariant: one row per recipient per event, whatever the
    // batch that wrote it.
    uniqueIndex("notification_event_user_unique").on(
      table.activityEventId,
      table.userId,
    ),
    // Every read (list, unread filter, badge, retention prune) scopes by
    // workspace and user first; the prefix also serves the workspace cascade.
    index("notification_inbox_idx").on(
      table.workspaceId,
      table.userId,
      table.readAt,
      table.createdAt,
    ),
    index("notification_issue_id_idx").on(table.issueId),
  ],
)

// Saved issue query (`issueQuerySchema` JSON in `query`). `visibility` decides
// who lists it: `personal` only its owner, `team` and `workspace` every
// member (teams have no membership of their own in the pilot). The owner or
// a workspace admin may edit or delete it; a deleted owner leaves shared
// views in place (`set null`), a deleted team takes its views with it.
export const view = sqliteTable(
  "view",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    description: text("description").notNull().default(""),
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    ownerUserId: text("ownerUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    query: text("query").notNull().default("{}"),
    // Set exactly when `visibility` is `team`.
    teamId: text("teamId").references(() => team.id, { onDelete: "cascade" }),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    // "personal" | "team" | "workspace" (`viewVisibilities`).
    visibility: text("visibility").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("view_workspace_visibility_idx").on(
      table.workspaceId,
      table.visibility,
    ),
    index("view_owner_user_id_idx").on(table.ownerUserId),
    index("view_team_id_idx").on(table.teamId),
  ],
)

export const viewFavorite = sqliteTable(
  "view_favorite",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    viewId: text("viewId")
      .notNull()
      .references(() => view.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.viewId] }),
    index("view_favorite_view_id_idx").on(table.viewId),
  ],
)

// The footer favorites bar: one row per pinned page or record, per user and
// workspace, in `position` order. `kind` and `targetId` come from the closed
// catalog in `lib/favorite-fields`; `targetId` is a page key or a record id
// and carries no foreign key (a record that goes away is dropped from reads,
// never deleted here). Replaces `view_favorite`, which stays for the rollback
// version and is no longer read or written.
export const favorite = sqliteTable(
  "favorite",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    position: integer("position").notNull(),
    targetId: text("targetId").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("favorite_user_workspace_target_unique").on(
      table.userId,
      table.workspaceId,
      table.kind,
      table.targetId,
    ),
    index("favorite_user_workspace_position_idx").on(
      table.userId,
      table.workspaceId,
      table.position,
    ),
  ],
)

// A member's explicit choice about one issue (DJA-442): `watching` adds them
// to the issue's audience, `ignoring` takes them out of it even when they
// are its assignee, creator or a commenter; no row keeps the implicit rule
// (`issueAudienceUserIds` in `commands/notification`). Personal state like
// the favorites, so no activity trail. One row per (issue, user).
export const issueSubscription = sqliteTable(
  "issue_subscription",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    issueId: text("issueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    state: text("state", { enum: ISSUE_SUBSCRIPTION_STATES }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.userId] }),
    check(
      "issue_subscription_state_check",
      sql`${table.state} in ('watching', 'ignoring')`,
    ),
    index("issue_subscription_user_workspace_state_idx").on(
      table.userId,
      table.workspaceId,
      table.state,
    ),
  ],
)

// Past issue keys, one row per moved issue: when an issue moves to another
// team it takes a new key from the destination team's sequence, and the
// old key stays an alias that resolves the issue forever (`resolveIssueIdByKey`,
// `searchIssues` and the assistant context all accept it). Additive on
// every move, never rewritten: the key of the move's own team is the one
// written here, and a second move adds a second row. No primary key by
// design — the unique index is the constraint (and the migration 0040
// sentinel).
export const issueKeyAlias = sqliteTable(
  "issue_key_alias",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    issueId: text("issueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("issue_key_alias_workspace_key_unique").on(
      table.workspaceId,
      table.key,
    ),
    index("issue_key_alias_issue_idx").on(table.issueId),
  ],
)

// Per-user UI state inside one workspace (sidebar sections collapsed, tab
// last chosen), keyed by the closed catalog in `lib/preference-fields`.
// Values are stored serialized (`"true"`, an enum token); the command layer
// validates them per key. Always read and written for the actor alone, never
// listed across users, so there is no activity trail.
export const userPreference = sqliteTable(
  "user_preference",
  {
    key: text("key").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    value: text("value").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.workspaceId, table.key] }),
    index("user_preference_workspace_id_idx").on(table.workspaceId),
  ],
)

// Workspace strategic objective. Projects are attached by hand
// (`initiative_project`), at most one initiative per project. Status is
// `planned | active | completed` — no `canceled` (decision matrix and Linear
// initiative docs). Priority is the issue enum. `health` / `lastUpdateAt`
// copy the latest update, the same way `project` does, so lists derive
// `healthState` without joining `initiative_update`.
export const initiative = sqliteTable(
  "initiative",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    description: text("description").notNull().default(""),
    health: text("health").notNull().default("none"),
    id: text("id").primaryKey(),
    lastUpdateAt: integer("lastUpdateAt", { mode: "timestamp_ms" }),
    name: text("name").notNull(),
    ownerUserId: text("ownerUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    // Same closed set as `issue.priority` (`src/lib/issue-fields`).
    priority: text("priority").notNull().default("none"),
    status: text("status").notNull().default("planned"),
    targetDate: text("targetDate"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("initiative_workspace_id_idx").on(table.workspaceId),
    index("initiative_owner_user_id_idx").on(table.ownerUserId),
  ],
)

// Manual initiative ↔ project link. `projectId` is unique: a project sits in
// at most one initiative (BR-PAR-005). The composite primary key is the pair.
export const initiativeProject = sqliteTable(
  "initiative_project",
  {
    initiativeId: text("initiativeId")
      .notNull()
      .references(() => initiative.id, { onDelete: "cascade" }),
    projectId: text("projectId")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.initiativeId, table.projectId] }),
    uniqueIndex("initiative_project_project_id_unique").on(table.projectId),
  ],
)

// Append-only progress report. Column order matches `insertWhen` in
// `postInitiativeUpdate`. No edit or delete path.
export const initiativeUpdate = sqliteTable(
  "initiative_update",
  {
    authorUserId: text("authorUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    body: text("body").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    health: text("health").notNull(),
    id: text("id").primaryKey(),
    initiativeId: text("initiativeId")
      .notNull()
      .references(() => initiative.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("initiative_update_initiative_created_idx").on(
      table.initiativeId,
      table.createdAt,
    ),
    index("initiative_update_workspace_id_idx").on(table.workspaceId),
  ],
)

// Document enums live in src/lib (client-safe); re-exported for server code.
export {
  ARTIFACT_KINDS,
  ARTIFACT_LINK_TARGET_TYPES,
  ARTIFACT_STATUSES,
  type ArtifactKind,
  type ArtifactLinkTargetType,
  type ArtifactStatus,
} from "../../lib/artifact-fields"

export const artifact = sqliteTable(
  "artifact",
  {
    bodyMarkdown: text("bodyMarkdown").notNull().default(""),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    currentVersion: integer("currentVersion").notNull().default(1),
    deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
    deletedByUserId: text("deletedByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    fieldsJson: text("fieldsJson").notNull().default("{}"),
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    ownerUserId: text("ownerUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    sourceTemplate: text("sourceTemplate"),
    status: text("status").notNull().default("draft"),
    templateVersion: text("templateVersion"),
    title: text("title").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("artifact_workspace_updated_idx").on(
      table.workspaceId,
      table.updatedAt,
    ),
    index("artifact_workspace_deleted_updated_idx").on(
      table.workspaceId,
      table.deletedAt,
      table.updatedAt,
    ),
    index("artifact_workspace_kind_updated_idx").on(
      table.workspaceId,
      table.kind,
      table.updatedAt,
    ),
  ],
)

// Semantic index over issues and artifacts. `vector` is the model output as
// Float32 little-endian bytes; similarity is cosine in TypeScript (portable
// across D1, libSQL and better-sqlite3 — no libSQL vector functions).
// `targetId` is the issue or artifact id; the target row itself stays the
// source of truth and the row is kept when the target is trashed (excluded
// at query time, so a restore brings it back).
export const embedding = sqliteTable(
  "embedding",
  {
    contentHash: text("contentHash").notNull(),
    dimensions: integer("dimensions").notNull(),
    id: text("id").primaryKey(),
    model: text("model").notNull(),
    targetType: text("targetType").notNull(),
    targetId: text("targetId").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    vector: blob("vector", { mode: "buffer" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("embedding_workspace_target_model_uq").on(
      table.workspaceId,
      table.targetType,
      table.targetId,
      table.model,
    ),
    index("embedding_workspace_target_idx").on(
      table.workspaceId,
      table.targetType,
    ),
  ],
)

export const artifactVersion = sqliteTable(
  "artifact_version",
  {
    actorCredentialId: text("actorCredentialId"),
    actorKind: text("actorKind").notNull().default("human"),
    actorUserId: text("actorUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    artifactId: text("artifactId")
      .notNull()
      .references(() => artifact.id, { onDelete: "cascade" }),
    bodyMarkdown: text("bodyMarkdown").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    fieldsJson: text("fieldsJson").notNull(),
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    version: integer("version").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("artifact_version_artifact_version_uq").on(
      table.artifactId,
      table.version,
    ),
  ],
)

export const artifactLink = sqliteTable(
  "artifact_link",
  {
    artifactId: text("artifactId")
      .notNull()
      .references(() => artifact.id, { onDelete: "cascade" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    id: text("id").primaryKey(),
    label: text("label"),
    targetId: text("targetId"),
    // Internal ids and masked URLs share this uniqueness key.
    targetKey: text("targetKey").notNull(),
    targetType: text("targetType").notNull(),
    // The URL is stored after masking to keep secrets out of durable records.
    url: text("url"),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("artifact_link_target_uq").on(
      table.artifactId,
      table.targetType,
      table.targetKey,
    ),
    index("artifact_link_workspace_target_idx").on(
      table.workspaceId,
      table.targetType,
      table.targetId,
    ),
  ],
)

// Agent runs, drafts and versioned skills are the audit trail for AI work.
export {
  AGENT_CONTEXT_TYPES,
  AGENT_DRAFT_KINDS,
  AGENT_DRAFT_STATUSES,
  AGENT_RUN_EVENT_TYPES,
  AGENT_RUN_REVIEW_STATUSES,
  AGENT_RUN_STATUSES,
  type AgentContextType,
  type AgentDraftKind,
  type AgentDraftStatus,
  type AgentRunEventType,
  type AgentRunReviewStatus,
  type AgentRunStatus,
  SKILL_SCOPES,
  SKILL_STATUSES,
  type SkillScope,
  type SkillStatus,
} from "../../lib/agent-fields"

// A run records its prompt, result, feedback and lifecycle.
export const agentRun = sqliteTable(
  "agent_run",
  {
    actorCredentialId: text("actorCredentialId"),
    actorUserId: text("actorUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    contextId: text("contextId"),
    contextType: text("contextType").notNull(),
    errorKey: text("errorKey"),
    feedback: text("feedback"),
    feedbackByUserId: text("feedbackByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    feedbackNote: text("feedbackNote"),
    finishedAt: integer("finishedAt", { mode: "timestamp_ms" }),
    id: text("id").primaryKey(),
    inputTokens: integer("inputTokens"),
    model: text("model").notNull(),
    outputTokens: integer("outputTokens"),
    prompt: text("prompt").notNull(),
    provider: text("provider").notNull(),
    resultText: text("resultText"),
    reviewStatus: text("reviewStatus").notNull(),
    startedAt: integer("startedAt", { mode: "timestamp_ms" }).notNull(),
    status: text("status").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("agent_run_workspace_started_idx").on(
      table.workspaceId,
      table.startedAt,
    ),
    index("agent_run_workspace_context_idx").on(
      table.workspaceId,
      table.contextType,
      table.contextId,
    ),
  ],
)

// Ordered contexts retain every item selected for a run.
export const agentRunContext = sqliteTable(
  "agent_run_context",
  {
    contextId: text("contextId").notNull(),
    contextType: text("contextType").notNull(),
    position: integer("position").notNull(),
    runId: text("runId")
      .notNull()
      .references(() => agentRun.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "agent_run_context_position_check",
      sql`${table.position} between 0 and 4`,
    ),
    primaryKey({ columns: [table.runId, table.position] }),
    index("agent_run_context_type_id_idx").on(
      table.contextType,
      table.contextId,
    ),
  ],
)

// Ordered events retain the redacted stream emitted by a run.
export const agentRunEvent = sqliteTable(
  "agent_run_event",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    name: text("name"),
    payload: text("payload").notNull().default("{}"),
    runId: text("runId")
      .notNull()
      .references(() => agentRun.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("agent_run_event_run_seq_idx").on(table.runId, table.seq),
    index("agent_run_event_workspace_idx").on(table.workspaceId),
  ],
)

// Drafts separate generated changes from human decisions.
export const agentDraft = sqliteTable(
  "agent_draft",
  {
    appliedPayload: text("appliedPayload"),
    appliedRecordId: text("appliedRecordId"),
    appliedRecordType: text("appliedRecordType"),
    baseVersion: integer("baseVersion"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    decidedAt: integer("decidedAt", { mode: "timestamp_ms" }),
    decidedByUserId: text("decidedByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    edited: integer("edited", { mode: "boolean" }).notNull().default(false),
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    payload: text("payload").notNull().default("{}"),
    rejectReason: text("rejectReason"),
    runId: text("runId")
      .notNull()
      .references(() => agentRun.id, { onDelete: "cascade" }),
    status: text("status").notNull(),
    targetId: text("targetId"),
    targetType: text("targetType"),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("agent_draft_run_idx").on(table.runId),
    index("agent_draft_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  ],
)

// Skills are workspace, team or user scoped and point at one current version.
export const skill = sqliteTable(
  "skill",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    currentVersion: integer("currentVersion").notNull(),
    description: text("description").notNull(),
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    ownerUserId: text("ownerUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    scope: text("scope").notNull(),
    status: text("status").notNull(),
    teamId: text("teamId").references(() => team.id, {
      onDelete: "cascade",
    }),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("skill_workspace_scope_team_owner_name_idx").on(
      table.workspaceId,
      table.scope,
      sql`coalesce(${table.teamId}, '')`,
      sql`coalesce(${table.ownerUserId}, '')`,
      sql`lower(${table.name})`,
    ),
  ],
)

// Skill versions are immutable snapshots selected for agent runs.
export const skillVersion = sqliteTable(
  "skill_version",
  {
    authorUserId: text("authorUserId").references(() => user.id, {
      onDelete: "set null",
    }),
    bodyMarkdown: text("bodyMarkdown").notNull(),
    changeNote: text("changeNote"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    skillId: text("skillId")
      .notNull()
      .references(() => skill.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("skill_version_skill_version_idx").on(
      table.skillId,
      table.version,
    ),
    index("skill_version_workspace_idx").on(table.workspaceId),
  ],
)

// This join records the exact skill versions and their order for each run.
export const agentRunSkill = sqliteTable(
  "agent_run_skill",
  {
    position: integer("position").notNull(),
    runId: text("runId")
      .notNull()
      .references(() => agentRun.id, { onDelete: "cascade" }),
    skillVersionId: text("skillVersionId")
      .notNull()
      .references(() => skillVersion.id, { onDelete: "restrict" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.skillVersionId] }),
    index("agent_run_skill_run_idx").on(table.runId),
    index("agent_run_skill_workspace_idx").on(table.workspaceId),
  ],
)

// Native binary attachments: one resumable metadata row per upload. `uploading`
// reserves workspace quota (the sum over uploading + ready rows) until the
// creator completes it (the stored chunks hash to the declared SHA256) or
// cancels it. The quota invariant spans rows, so it is enforced by the
// command layer's conditional insert, not here. The `idempotencyKey` is
// unique per workspace; NULL keys stay distinct (SQLite unique semantics).
export const attachment = sqliteTable(
  "attachment",
  {
    byteSize: integer("byteSize").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId")
      .notNull()
      .references(() => user.id),
    filename: text("filename").notNull(),
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotencyKey"),
    mediaType: text("mediaType").notNull(),
    sha256: text("sha256").notNull(),
    status: text("status", { enum: ATTACHMENT_STATUSES })
      .notNull()
      .default("uploading"),
    targetId: text("targetId").notNull(),
    targetType: text("targetType", { enum: ATTACHMENT_TARGET_TYPES }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "attachment_limits_check",
      sql`(${table.byteSize} between 1 and ${ATTACHMENT_MAX_BYTES}) and (length(${table.filename}) between 1 and ${ATTACHMENT_MAX_NAME}) and (length(${table.mediaType}) between 1 and 127) and (length(${table.sha256}) = 64 and not ${table.sha256} glob '*[^0-9a-f]*') and (${table.status} in ('uploading', 'ready')) and (${table.targetType} in ('issue', 'project', 'artifact', 'initiative')) and (${table.idempotencyKey} is null or length(${table.idempotencyKey}) between 1 and ${ATTACHMENT_MAX_IDEMPOTENCY_KEY})`,
    ),
    uniqueIndex("attachment_workspace_idempotency_key_uq").on(
      table.workspaceId,
      table.idempotencyKey,
    ),
    index("attachment_workspace_target_idx").on(
      table.workspaceId,
      table.targetType,
      table.targetId,
    ),
    index("attachment_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  ],
)

// One immutable block of an attachment. The primary key is the retry
// contract: a position is written once; re-sending the identical bytes is a
// no-op, different bytes are a conflict. `index` is the 0-based block
// position, never a sequence. Chunks die with the row (cancel or cascade).
export const attachmentChunk = sqliteTable(
  "attachment_chunk",
  {
    attachmentId: text("attachmentId")
      .notNull()
      .references(() => attachment.id, { onDelete: "cascade" }),
    byteSize: integer("byteSize").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
    index: integer("index").notNull(),
  },
  (table) => [
    check(
      "attachment_chunk_limits_check",
      sql`(${table.index} >= 0 and ${table.byteSize} > 0 and ${table.byteSize} = length(${table.data}))`,
    ),
    check(
      "attachment_chunk_size_check",
      sql`(${table.byteSize} <= ${ATTACHMENT_CHUNK_BYTES})`,
    ),
    primaryKey({ columns: [table.attachmentId, table.index] }),
  ],
)

/** Blob references carry no bytes; legacy chunks remain in attachment_chunk. */
export const attachmentBlobChunk = sqliteTable(
  "attachment_blob_chunk",
  {
    attachmentId: text("attachmentId")
      .notNull()
      .references(() => attachment.id, { onDelete: "cascade" }),
    chunkIndex: integer("chunkIndex").notNull(),
    byteSize: integer("byteSize").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check(
      "attachment_blob_chunk_limits_check",
      sql`${table.chunkIndex} >= 0 and ${table.byteSize} > 0 and ${table.byteSize} <= ${ATTACHMENT_CHUNK_BYTES}`,
    ),
    primaryKey({ columns: [table.attachmentId, table.chunkIndex] }),
  ],
)

// Workspace webhooks (DJA-383, drizzle/0031_webhooks.sql): an admin-registered
// HTTPS endpoint, optionally narrowed to one project (the webhook dies with
// it) and to a subset of the public events (`eventTypes`, a comma list; null
// means all). The signing secret is stored encrypted only; the plaintext
// leaves the server once, in the create response.
export const webhook = sqliteTable(
  "webhook",
  {
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    createdByUserId: text("createdByUserId")
      .notNull()
      .references(() => user.id),
    disabledAt: integer("disabledAt", { mode: "timestamp_ms" }),
    /** `manual` (the owner disabled it) or `backlog` (the worker disabled it at the pending cap); `null` while enabled. App-validated. */
    disabledReason: text("disabledReason"),
    eventTypes: text("eventTypes"),
    id: text("id").primaryKey(),
    projectId: text("projectId").references(() => project.id, {
      onDelete: "cascade",
    }),
    secretCiphertext: text("secretCiphertext").notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    url: text("url").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "webhook_limits_check",
      sql`(length(${table.url}) between 1 and 2048) and (${table.eventTypes} is null or length(${table.eventTypes}) between 1 and 200)`,
    ),
    index("webhook_workspace_idx").on(table.workspaceId),
  ],
)

// The delivery outbox: one row per (webhook, activity event), queued by the
// same batch as the event (`webhookFanOut` in `commands/webhook`) and drained
// by `deliverDueWebhooks`. `id` is the stable delivery id a receiver sees on
// every retry; `leaseUntil` is the claim that keeps two workers from sending
// the same row at once; `lastError` is a short constant code only.
export const webhookDelivery = sqliteTable(
  "webhook_delivery",
  {
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    deliveredAt: integer("deliveredAt", { mode: "timestamp_ms" }),
    eventId: text("eventId")
      .notNull()
      .references(() => activityEvent.id, { onDelete: "cascade" }),
    eventType: text("eventType", { enum: WEBHOOK_EVENT_TYPES }).notNull(),
    id: text("id").primaryKey(),
    lastAttemptAt: integer("lastAttemptAt", { mode: "timestamp_ms" }),
    lastError: text("lastError"),
    lastStatusCode: integer("lastStatusCode"),
    leaseUntil: integer("leaseUntil", { mode: "timestamp_ms" }),
    nextAttemptAt: integer("nextAttemptAt", { mode: "timestamp_ms" }).notNull(),
    status: text("status", { enum: WEBHOOK_DELIVERY_STATUSES })
      .notNull()
      .default("pending"),
    webhookId: text("webhookId")
      .notNull()
      .references(() => webhook.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "webhook_delivery_limits_check",
      sql`(${table.status} in ('pending', 'succeeded', 'failed')) and (${table.attempts} >= 0) and (${table.lastError} is null or length(${table.lastError}) between 1 and 64)`,
    ),
    uniqueIndex("webhook_delivery_webhook_event_uq").on(
      table.webhookId,
      table.eventId,
    ),
    index("webhook_delivery_webhook_created_idx").on(
      table.webhookId,
      table.createdAt,
    ),
    index("webhook_delivery_due_idx").on(table.status, table.nextAttemptAt),
    // Pending-only indexes behind the backlog cap (0039): the head claim
    // seeks each webhook's first due pending row, and the in-flight skip
    // seeks a pending row with a live lease, both bounded per webhook.
    index("webhook_delivery_pending_head_idx")
      .on(table.webhookId, table.nextAttemptAt, table.id)
      .where(sql`${table.status} = 'pending'`),
    index("webhook_delivery_pending_lease_idx")
      .on(table.webhookId, table.leaseUntil)
      .where(sql`${table.status} = 'pending'`),
  ],
)

// One private-chat link per human membership (CIN-76). `membershipId` is the
// anchor: removing the membership cascades the link away, and a later invite
// gets a fresh membership row and inherits nothing. `id` is the stable link
// identity while it lives, so a future delivery can name the link that
// authorized it; after a disconnect the next link is a new row, hence a new
// id. `chatIdCipher` is the AEAD seal of the Telegram chat id (domain key,
// AAD = this id) and never leaves the delivery path; `startCodeDigest` and
// `startCodeExpiresAt` hold the single-use `/start` code state, so an
// unconsumed link is `pending` and a consumed one carries the cipher only.
// `authVersion` is the opaque version of the delivery authorization: it is
// re-issued on every effective confirmation (so the chat can change under a
// stable id and queued rows pin the authorization that allowed them), stays
// null while no chat is active, and — with the 0045 backfill — is non-null
// exactly where `chatIdCipher` is.
export const telegramConnection = sqliteTable(
  "telegram_connection",
  {
    chatIdCipher: text("chatIdCipher"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    membershipId: text("membershipId")
      .notNull()
      .references(() => workspaceMembership.id, { onDelete: "cascade" }),
    startCodeDigest: text("startCodeDigest"),
    startCodeExpiresAt: integer("startCodeExpiresAt", {
      mode: "timestamp_ms",
    }),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // Listed last: 0045 adds it to the existing table (physical order, the
    // one positional `insertWhen` writes follow).
    authVersion: text("authVersion"),
  },
  (table) => [
    uniqueIndex("telegram_connection_user_workspace_uq").on(
      table.userId,
      table.workspaceId,
    ),
    uniqueIndex("telegram_connection_start_code_digest_uq").on(
      table.startCodeDigest,
    ),
    index("telegram_connection_workspace_id_idx").on(table.workspaceId),
  ],
)

// The Telegram delivery queue (CIN-76), the private-chat counterpart of
// `webhook_delivery`: one row per (link, activity event), queued by the
// same batch as the event (`telegramDeliveryInsert` in
// `commands/notification`) and read back by the future delivery worker
// through `resolveTelegramDelivery` in `commands/telegram-delivery`.
// `connectionId` + `authVersion` pin the row to the authorization that
// allowed it: the worker revalidates both, plus
// the live membership and the channel opt-in, in one snapshot, before it
// opens the cipher — rotating, disconnecting or losing the membership makes
// the row ineligible, and losing the membership or the link deletes the row
// outright (cascade). No chat id, token, payload or message text sits here.
// `leaseUntil` is the claim; `lastError` is a short constant code only.
export const telegramDelivery = sqliteTable(
  "telegram_delivery",
  {
    attempts: integer("attempts").notNull().default(0),
    authVersion: text("authVersion").notNull(),
    connectionId: text("connectionId")
      .notNull()
      .references(() => telegramConnection.id, { onDelete: "cascade" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    deliveredAt: integer("deliveredAt", { mode: "timestamp_ms" }),
    eventId: text("eventId")
      .notNull()
      .references(() => activityEvent.id, { onDelete: "cascade" }),
    id: text("id").primaryKey(),
    lastAttemptAt: integer("lastAttemptAt", { mode: "timestamp_ms" }),
    lastError: text("lastError"),
    leaseUntil: integer("leaseUntil", { mode: "timestamp_ms" }),
    nextAttemptAt: integer("nextAttemptAt", { mode: "timestamp_ms" }).notNull(),
    status: text("status", { enum: ["pending", "succeeded", "failed"] })
      .notNull()
      .default("pending"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "telegram_delivery_limits_check",
      sql`(${table.status} in ('pending', 'succeeded', 'failed')) and (${table.attempts} >= 0) and (${table.lastError} is null or length(${table.lastError}) between 1 and 64) and (length(${table.authVersion}) between 1 and 64)`,
    ),
    uniqueIndex("telegram_delivery_connection_event_uq").on(
      table.connectionId,
      table.eventId,
    ),
    index("telegram_delivery_due_idx").on(table.status, table.nextAttemptAt),
    // Pending-only index behind the backlog cap (0045): the fan-out counts
    // a link's backlog bounded, and the future head claim seeks each link's
    // first due pending row, both bounded per connection.
    index("telegram_delivery_pending_head_idx")
      .on(table.connectionId, table.nextAttemptAt, table.id)
      .where(sql`${table.status} = 'pending'`),
  ],
)

// The Telegram polling cursor and lease (CIN-76): one row per bot, keyed by
// the bot's public numeric identity — the token's stable decimal prefix,
// public by nature and no secret. `lastUpdateId` is the `getUpdates` position
// already safe to confirm to Telegram (0: nothing consumed yet, so the next
// read goes without an offset); `lastProgressAt` is the last instant the
// position moved, which arms the no-progress reset that accepts a fresh
// update sequence. `leaseOwner` is the opaque random token of the poll
// holding the claim and `leaseUntil` the instant its claim dies: a crashed
// holder is retaken after expiry, and every write of a holder is guarded by
// its own token, so a late holder can neither advance the cursor nor release
// another's lease. Strictly operational fields: no token, code, chat id,
// message or payload lives here. Owned by `src/server/telegram/poll-updates`.
export const telegramPollCursor = sqliteTable(
  "telegram_poll_cursor",
  {
    botId: text("botId").primaryKey(),
    lastProgressAt: integer("lastProgressAt", {
      mode: "timestamp_ms",
    }).notNull(),
    lastUpdateId: integer("lastUpdateId").notNull(),
    leaseOwner: text("leaseOwner"),
    leaseUntil: integer("leaseUntil", { mode: "timestamp_ms" }),
  },
  (table) => [
    check(
      "telegram_poll_cursor_limits_check",
      sql`${table.lastUpdateId} >= 0 and ${table.botId} not glob '*[^0-9]*' and length(${table.botId}) between 1 and 20 and substr(${table.botId}, 1, 1) <> '0' and ((${table.leaseOwner} is null and ${table.leaseUntil} is null) or (${table.leaseOwner} is not null and ${table.leaseUntil} is not null and length(${table.leaseOwner}) between 1 and 64))`,
    ),
  ],
)

// The per-bot gate of the Telegram delivery worker (CIN-76, 0047): the
// durable counterpart of the batch lease, separate from the queue and from
// the polling cursor. One row per bot, keyed by the public decimal bot id —
// the only identity kept here, no chat, cipher, payload or transport text.
// `leaseOwner` is an opaque token held by the one run whose batch may write
// the gate; every gate write checks it, so a worker whose lease expired
// cannot stamp a cooldown or a 429 deferral after another instance took
// over. `nextBatchAt` is the earliest instant a batch may claim: the cooldown
// after the batch's last send attempt and every 429 `retry_after` land on it,
// which is how a pause survives the process and holds for every instance.
export const telegramDeliveryGate = sqliteTable(
  "telegram_delivery_gate",
  {
    botId: text("botId").primaryKey(),
    leaseOwner: text("leaseOwner"),
    leaseUntil: integer("leaseUntil", { mode: "timestamp_ms" }),
    nextBatchAt: integer("nextBatchAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check(
      "telegram_delivery_gate_limits_check",
      sql`(length(${table.botId}) between 1 and 20) and (${table.leaseOwner} is null or length(${table.leaseOwner}) between 1 and 64)`,
    ),
  ],
)

// The GitHub pull-request link of an issue (CIN-139): at most one active
// link per issue (`issue_github_pr_issue_uq`), identified by the row's own
// opaque `id`. A replacement deletes the row and inserts a fresh one in the
// same batch, so every new link carries a new identity and an empty cache —
// a scheduler still reading the old row cannot revive it. `prUrl` is the
// canonical form rebuilt by `src/lib/github-pr.ts`, never the pasted input;
// `installationId` + `repositoryId` pin the link to the workspace grant
// checked at write time. `availability` turns to 'revoked' when a scheduler
// read learns access was cut; a read also re-checks the live grant and hides
// everything below it when the grant is gone. The rest is the scheduler's
// cache, empty on insert (initial transition: 'available', every cache field
// null, `nextReadAt` at the link instant, so the first read is due at once):
// PR state, head SHA, the aggregated check state, the last successful read
// and when the next one is due. Installation lease and cooldown belong to
// the scheduling slice. No token or GitHub payload field lives here.
export const issueGithubPr = sqliteTable(
  "issue_github_pr",
  {
    availability: text("availability", { enum: ["available", "revoked"] })
      .notNull()
      .default("available"),
    checkState: text("checkState", { enum: githubCiStates }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    // Consecutive failed reads of this occurrence (CIN-139 tick): a success
    // or a replacement resets it, and the authorized read turns three into
    // an `unavailable` projection while the grant itself keeps holding.
    failStreak: integer("failStreak").notNull().default(0),
    headSha: text("headSha"),
    id: text("id").primaryKey(),
    installationId: text("installationId").notNull(),
    issueId: text("issueId")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    lastReadAt: integer("lastReadAt", { mode: "timestamp_ms" }),
    nextReadAt: integer("nextReadAt", { mode: "timestamp_ms" }),
    prNumber: integer("prNumber").notNull(),
    prState: text("prState", { enum: githubPrStates }),
    prUrl: text("prUrl").notNull(),
    repositoryId: text("repositoryId").notNull(),
    workspaceId: text("workspaceId")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
  },
  (table) => [
    check(
      "issue_github_pr_limits_check",
      sql`${table.installationId} not glob '*[^0-9]*' and length(${table.installationId}) between 1 and 20 and substr(${table.installationId}, 1, 1) <> '0' and length(${table.repositoryId}) between 1 and 64 and ${table.prNumber} >= 1 and length(${table.prUrl}) between 20 and 256 and ${table.prUrl} glob 'https://github.com/*' and (${table.prState} is null or ${table.prState} in ('open', 'closed', 'merged')) and (${table.checkState} is null or ${table.checkState} in ('none', 'pending', 'failed', 'succeeded', 'neutral', 'unknown')) and ${table.availability} in ('available', 'revoked') and (${table.headSha} is null or (length(${table.headSha}) = 40 and ${table.headSha} not glob '*[^0-9a-f]*'))`,
    ),
    uniqueIndex("issue_github_pr_issue_uq").on(table.issueId),
    index("issue_github_pr_workspace_id_idx").on(table.workspaceId),
    index("issue_github_pr_due_idx").on(table.availability, table.nextReadAt),
  ],
)

/**
 * The durable scheduling state of one GitHub App installation (CIN-139).
 * `leaseToken` and `leaseExpiresAt` travel together (the check below refuses
 * a half lease): the tick claims them, concludes and releases under the
 * token, and a crashed holder is recovered by expiry alone.
 * `cooldownUntil` is the rate-limit pause shared by every link of the
 * installation, across processes: admission compares it before any fetch.
 */
export const githubPrInstallation = sqliteTable(
  "github_pr_installation",
  {
    cooldownUntil: integer("cooldownUntil", { mode: "timestamp_ms" }),
    installationId: text("installationId").primaryKey(),
    leaseExpiresAt: integer("leaseExpiresAt", { mode: "timestamp_ms" }),
    leaseToken: text("leaseToken"),
  },
  (table) => [
    check(
      "github_pr_installation_limits_check",
      sql`${table.installationId} not glob '*[^0-9]*' and length(${table.installationId}) between 1 and 20 and substr(${table.installationId}, 1, 1) <> '0' and (${table.leaseToken} is null or (length(${table.leaseToken}) = 32 and ${table.leaseToken} not glob '*[^0-9a-f]*')) and ((${table.leaseToken} is null and ${table.leaseExpiresAt} is null) or (${table.leaseToken} is not null and ${table.leaseExpiresAt} is not null))`,
    ),
  ],
)
