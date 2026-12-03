import { createServerFn } from "@tanstack/react-start"
import { z } from "zod"
import { type IssueReleaseGithubView, releaseGithubView } from "@/lib/github-pr"
import { issueQuerySchema } from "@/lib/issue-query"
import { loadGithubPrLinksBatch } from "@/server/commands/github-pr"
import { listIssues } from "@/server/commands/issue"
import {
  type IssuePendingDecision,
  listPendingDecisionsForIssues,
} from "@/server/commands/pending-decisions"
import { getView } from "@/server/commands/view"
import { getDb } from "@/server/db-provider"
import { getEnv } from "@/server/env"
import { githubPrContext } from "@/server/github-pr-fns"
import { requireWorkspaceMember } from "@/server/session"

type ReleaseRow = {
  decisions: Omit<IssuePendingDecision, "issueId">[]
  github: IssueReleaseGithubView
}

export const getViewPageFn = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        override: issueQuerySchema.optional(),
        viewId: z.string(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const db = getDb(env)
    const view = await getView(db, { actor, viewId: data.viewId })
    const query = data.override ?? view.query
    const issues = await listIssues(db, actor, query)
    if (query.layout === "board") return { issues, release: null, view }

    // The authorized query selects the page. The browser supplies filters
    // but never the issue IDs for the GitHub and decision projections.
    const issueIds = issues.map(({ id }) => id)
    const { readGrant } = githubPrContext(env, actor.workspaceId)
    const [links, decisions] = await Promise.all([
      loadGithubPrLinksBatch(db, { actor, issueIds, readGrant }),
      listPendingDecisionsForIssues(db, actor, { issueIds }),
    ])
    const release = new Map<string, ReleaseRow>(
      links.map(({ issueId, projection }) => [
        issueId,
        { decisions: [], github: releaseGithubView(projection) },
      ]),
    )
    for (const { issueId, ...decision } of decisions) {
      const row = release.get(issueId) ?? { decisions: [], github: null }
      row.decisions.push(decision)
      release.set(issueId, row)
    }
    return { issues, release: Object.fromEntries(release), view }
  })
