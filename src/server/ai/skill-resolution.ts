import { and, asc, eq, isNull, sql } from "drizzle-orm"
import type { AgentContextType, SkillScope } from "@/lib/agent-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { AppDatabase } from "@/server/commands/types"
import { issue, project, skill, skillVersion } from "@/server/db/schema"

const RESOLVED_SKILLS_MAX_CHARS = 12000

export interface SkillRunContext {
  contextId: string | null
  contextType: AgentContextType
}

export interface ResolvedSkill {
  body: string
  name: string
  scope: SkillScope
  skillId: string
  version: number
  versionId: string
}

interface SkillVersionRow {
  bodyMarkdown: string
  currentVersion: number
  id: string
  name: string
  scope: SkillScope
  versionId: string
}

function isSkillScope(value: string): value is SkillScope {
  return value === "workspace" || value === "team" || value === "personal"
}

async function contextTeamId(
  db: AppDatabase,
  actor: WorkspaceActor,
  context: SkillRunContext,
) {
  if (!context.contextId) return null
  if (context.contextType === "issue") {
    // A trashed context issue is omitted (team null) rather than resolved:
    // the new-run ingress refuses it, and skill scoping never reads a trashed
    // row as if it were live.
    const contextIssue = await db.query.issue.findFirst({
      columns: { teamId: true },
      where: and(
        eq(issue.id, context.contextId),
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
      ),
    })
    return contextIssue?.teamId ?? null
  }
  if (context.contextType === "project") {
    const contextProject = await db.query.project.findFirst({
      columns: { primaryTeamId: true },
      where: and(
        eq(project.id, context.contextId),
        eq(project.workspaceId, actor.workspaceId),
        isNull(project.deletedAt),
      ),
    })
    return contextProject?.primaryTeamId ?? null
  }
  return null
}

async function loadActiveSkills(
  db: AppDatabase,
  actor: WorkspaceActor,
  scope: SkillScope,
  teamId: string | null,
) {
  let filter = and(
    eq(skill.workspaceId, actor.workspaceId),
    eq(skill.scope, scope),
    eq(skill.status, "active"),
  )
  if (scope === "team") {
    if (!teamId) return []
    filter = and(filter, eq(skill.teamId, teamId))
  } else if (scope === "personal") {
    filter = and(filter, eq(skill.ownerUserId, actor.userId))
  }
  const rows = await db
    .select({
      bodyMarkdown: skillVersion.bodyMarkdown,
      currentVersion: skillVersion.version,
      id: skill.id,
      name: skill.name,
      scope: skill.scope,
      versionId: skillVersion.id,
    })
    .from(skill)
    .innerJoin(
      skillVersion,
      and(
        eq(skillVersion.skillId, skill.id),
        eq(skillVersion.workspaceId, actor.workspaceId),
        eq(skillVersion.version, skill.currentVersion),
      ),
    )
    .where(filter)
    .orderBy(asc(sql`lower(${skill.name})`), asc(skill.id))
  return rows.filter((row): row is typeof row & { scope: SkillScope } =>
    isSkillScope(row.scope),
  )
}

export async function resolveSkillsForRun(
  db: AppDatabase,
  actor: WorkspaceActor,
  context: SkillRunContext,
): Promise<ResolvedSkill[]> {
  const teamId = await contextTeamId(db, actor, context)
  const orderedRows: SkillVersionRow[] = [
    ...(await loadActiveSkills(db, actor, "workspace", null)),
    ...(await loadActiveSkills(db, actor, "team", teamId)),
    ...(await loadActiveSkills(db, actor, "personal", null)),
  ]
  const resolved: ResolvedSkill[] = []
  let totalChars = 0
  for (const row of orderedRows) {
    if (totalChars + row.bodyMarkdown.length > RESOLVED_SKILLS_MAX_CHARS) break
    totalChars += row.bodyMarkdown.length
    resolved.push({
      body: row.bodyMarkdown,
      name: row.name,
      scope: row.scope,
      skillId: row.id,
      version: row.currentVersion,
      versionId: row.versionId,
    })
  }
  return resolved
}
