// Server functions of the issue card's GitHub pull-request link (CIN-139).
// The card names an issue and, when linking, pastes a URL: workspace,
// installation, repository ids, role and endpoint never travel in the
// request — they come from the session and from the server configuration.
// The configuration is re-read from the AppEnv on every call (no global
// permission cache): a valid trio decides `enabled`, an absent or malformed
// one keeps the feature off with no network call anywhere in this file, and
// a read never starts an inspection. What crosses the response boundary is
// the domain projection only: nothing from the environment, the upstream
// answer, the App JWT or the installation token reaches a result or an error
// — provider failures are folded into the domain i18n keys or into the
// sanitized retry/timeout errors below.

import { createServerFn } from "@tanstack/react-start"
import { z } from "zod"
import {
  type GithubPrGrantReader,
  type GithubPrLinkView,
  type GithubPrProjection,
  type GithubPrVerifier,
  linkGithubPr,
  loadGithubPrLink,
  removeGithubPrLink,
} from "@/server/commands/github-pr"
import { getDb } from "@/server/db-provider"
import { getEnv } from "@/server/env"
import { RateLimitedError, TimeoutError } from "@/server/errors"
import {
  createGithubAppAdapter,
  type GithubAppAdapter,
  type GithubAppAdapterDeps,
  GithubError,
} from "@/server/github/api"
import {
  type GithubAppConfigInput,
  parseGithubAppConfig,
} from "@/server/github/config"
import { requireWorkspaceMember } from "@/server/session"

/**
 * Length bound shared by every opaque id this surface takes (issue ids and
 * link ids are uuids issued by `generateId`; the bound is a host-input cap,
 * not a format claim — the database answers for existence).
 */
const githubPrId = z.string().min(1).max(64)

/** The card's read: the feature state plus the link as the domain projects it. */
export interface IssueGithubPrView {
  enabled: boolean
  link: GithubPrProjection
}

/**
 * Everything the three handlers run on for one authenticated workspace,
 * built fresh from the environment on each call. `enabled` is the
 * concession's own rule: the workspace appears in a valid configuration, and
 * the parser guarantees a listed workspace carries at least one repository.
 * `readGrant` answers only from the configuration — it never fetches — and
 * `verifier` is the one path that calls the provider, reached only by a link.
 */
export interface GithubPrContext {
  enabled: boolean
  readGrant: GithubPrGrantReader
  verifier: GithubPrVerifier
}

export function githubPrContext(
  env: GithubAppConfigInput,
  workspaceId: string,
  deps: GithubAppAdapterDeps = {},
): GithubPrContext {
  const config = parseGithubAppConfig(env)
  const adapter: GithubAppAdapter | null =
    config === null ? null : createGithubAppAdapter(config, deps)
  const enabled =
    config?.bindings.some((binding) => binding.workspaceId === workspaceId) ??
    false
  // The concession is the configuration's, compared explicitly against the
  // session's workspace and the canonical (already-lowercased) halves of the
  // parsed ref. GitHub treats owner/repo names case-insensitively, so the
  // stored full name is compared case-folded; nothing else matches — no
  // wildcard, no fallback grant.
  const readGrant: GithubPrGrantReader = async (input) => {
    if (config === null) return null
    const wanted = `${input.owner}/${input.repo}`
    for (const binding of config.bindings) {
      if (binding.workspaceId !== input.workspaceId) continue
      for (const repository of binding.repositories) {
        if (repository.fullName.toLowerCase() === wanted) {
          return {
            installationId: binding.installationId,
            repositoryId: repository.id,
          }
        }
      }
      // One installation per workspace (the parser enforces it): the
      // workspace's binding is the only place its repositories live.
      return null
    }
    return null
  }
  // The verifier repins the pair the domain defined: the session's
  // workspace, the grant's repository id and the parsed PR number — the
  // provider's own answer about the rest comes back reduced to
  // {prNumber, repositoryId}, so a response about another repository or
  // another pull request is the command's refMismatch, never a write.
  const verifier: GithubPrVerifier = async ({ grant, ref }) => {
    // Unreachable in practice (the command verifies only after a grant, and
    // a grant means a parsed configuration); kept as the closed guard.
    if (adapter === null) return null
    try {
      const inspection = await adapter.inspectPullRequest({
        workspaceId,
        repositoryId: grant.repositoryId,
        pullRequestNumber: ref.number,
      })
      // Checks are the scheduler's cache material and may legitimately be
      // `unknown` beside an accessible PR: the link verdict does not depend
      // on them, and unknown checks never block a link.
      return {
        prNumber: inspection.pullRequestNumber,
        repositoryId: inspection.repositoryId,
      }
    } catch (error) {
      if (error instanceof GithubError) {
        // A refusal of access reads as "no such pull request" (the command
        // turns the null into the domain's notFound): Cinzel never tells the
        // card that the repository exists but is hidden from it.
        if (error.code === "access_denied") return null
        if (error.code === "rate_limited") {
          // The retry instant travels as the 429's `Retry-After` semantics;
          // the origin behind the failure stays server-side.
          throw new RateLimitedError(githubRetryAfterSeconds(error.retryAtMs))
        }
        // temporary and invalid_response: a recoverable failure of the read,
        // sanitized to the existing retry-with-timeout key, no upstream text.
        throw new TimeoutError()
      }
      // Anything the adapter contract does not describe is sanitized the same
      // way: an unexpected message could carry anything.
      throw new TimeoutError()
    }
  }
  return { enabled, readGrant, verifier }
}

function githubRetryAfterSeconds(retryAtMs: number | undefined): number {
  if (retryAtMs === undefined) return 60
  const delta = Math.ceil((retryAtMs - Date.now()) / 1000)
  return delta < 1 ? 1 : delta
}

/**
 * One read for the card: whether the integration serves this workspace and
 * the link as the domain projects it. The read runs the real authorization
 * even with the feature off (an issue of another workspace stays hidden and
 * a revoked link still surfaces its opaque marker for removal), reads the
 * scheduler's cache as it stands, and never starts a GitHub call.
 */
export const getIssueGithubPrFn = createServerFn({ method: "GET" })
  .validator(z.object({ issueId: githubPrId }).strict())
  .handler(async ({ data }): Promise<IssueGithubPrView> => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const context = githubPrContext(env, actor.workspaceId)
    const link = await loadGithubPrLink(getDb(env), {
      actor,
      issueId: data.issueId,
      readGrant: context.readGrant,
    })
    return { enabled: context.enabled, link }
  })

/** The browser names the issue and the pasted URL and nothing else. */
export const linkIssueGithubPrInput = z
  .object({
    issueId: githubPrId,
    // The canonicalizing parser is the real gate (and the length cap); the
    // bound only keeps an oversized body off it.
    url: z.string().min(1).max(2_048),
  })
  .strict()

/**
 * Links (or re-links) the card's issue to the pull request the URL names.
 * Provider refusals and mismatches land as the domain's sanitized keys and
 * write nothing: no row, no event. A repeated canonical link is idempotent.
 */
export const linkIssueGithubPrFn = createServerFn({ method: "POST" })
  .validator(linkIssueGithubPrInput)
  .handler(async ({ data }): Promise<GithubPrLinkView> => {
    const { actor } = await requireWorkspaceMember()
    const env = getEnv()
    const context = githubPrContext(env, actor.workspaceId)
    return linkGithubPr(getDb(env), {
      actor,
      issueId: data.issueId,
      readGrant: context.readGrant,
      url: data.url,
      verify: context.verifier,
    })
  })

/** The removal names the exact link occurrence: an issue-only action could
 * delete a different PR another member linked in the meantime. `linkId` is
 * the opaque id of the projection, available or unavailable alike. */
export const removeIssueGithubPrInput = z
  .object({
    issueId: githubPrId,
    linkId: githubPrId,
  })
  .strict()

/**
 * Removes that link occurrence, if it is still there; works on an
 * `unavailable` link too and needs no configuration or network. Removing
 * nothing is a no-op: no event, no error.
 */
export const removeIssueGithubPrFn = createServerFn({ method: "POST" })
  .validator(removeIssueGithubPrInput)
  .handler(async ({ data }): Promise<void> => {
    const { actor } = await requireWorkspaceMember()
    await removeGithubPrLink(getDb(getEnv()), { actor, ...data })
  })
