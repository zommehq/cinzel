/**
 * DJA-640 item 9: after a team move, the id routes of the old workspace
 * redirect to the record's new home. The loaders are driven directly with
 * the server functions mocked, so no e2e is needed for the redirect
 * decision (the e2e of the page itself stays in phase B).
 */
import { isRedirect } from "@tanstack/react-router"
import { beforeEach, expect, test, vi } from "vitest"
import {
  getArtifactFn,
  getIssueFn,
  getProjectFn,
  locateRecordInOtherWorkspacesFn,
} from "@/server/fns"
import { getIssueGithubPrFn } from "@/server/github-pr-fns"

vi.mock("@/lib/collab-config", () => ({
  loadCollabEnabled: vi.fn(async () => false),
}))

vi.mock("@/server/fns", () => ({
  getArtifactFn: vi.fn(),
  getIssueFn: vi.fn(),
  getLiveCursorFn: vi.fn(async () => ({ cursor: "1.0" })),
  getProjectFn: vi.fn(),
  listMembersFn: vi.fn(async () => []),
  listMilestonesFn: vi.fn(async () => []),
  listProjectsFn: vi.fn(async () => []),
  locateRecordInOtherWorkspacesFn: vi.fn(),
}))

vi.mock("@/server/github-pr-fns", () => ({
  getIssueGithubPrFn: vi.fn(async () => ({ enabled: false, link: null })),
  linkIssueGithubPrFn: vi.fn(),
  removeIssueGithubPrFn: vi.fn(),
}))

// Imported after the mocks so the bindings are the mock functions.
const { Route: IssueRoute } = await import("./issues.$issueId")
const { Route: ProjectRoute } = await import("./projects.$projectId")
const { Route: DocumentRoute } = await import("./documents.$artifactId")

// The route types allow an undefined loader; these routes all define one.
type RouteLoader = (ctx: never) => Promise<unknown>
const issueLoader = IssueRoute.options.loader as RouteLoader
const projectLoader = ProjectRoute.options.loader as RouteLoader
const documentLoader = DocumentRoute.options.loader as RouteLoader

beforeEach(() => {
  vi.clearAllMocks()
})

async function load(loader: RouteLoader, params: Record<string, string>) {
  try {
    const value = await loader({ params } as never)
    return { value, error: null as unknown }
  } catch (error) {
    return { value: null, error }
  }
}

test("an issue id that moved with its team redirects to the new workspace", async () => {
  vi.mocked(getIssueFn).mockRejectedValueOnce(
    new Error("errors.issue.notFound"),
  )
  vi.mocked(locateRecordInOtherWorkspacesFn).mockResolvedValueOnce({
    slug: "target-slug",
  })
  const { error } = await load(issueLoader, {
    issueId: "moved-id",
  })
  expect(isRedirect(error)).toBe(true)
  expect((error as { status: number }).status).toBe(307)
  expect((error as { options: { href: string } }).options.href).toBe(
    "/target-slug/issues/moved-id",
  )
  expect(getIssueGithubPrFn).not.toHaveBeenCalled()
})

test("a project id that moved redirects to the new workspace", async () => {
  vi.mocked(getProjectFn).mockRejectedValueOnce(
    new Error("errors.project.notFound"),
  )
  vi.mocked(locateRecordInOtherWorkspacesFn).mockResolvedValueOnce({
    slug: "target-slug",
  })
  const { error } = await load(projectLoader, {
    projectId: "moved-project",
  })
  expect(isRedirect(error)).toBe(true)
  expect((error as { options: { href: string } }).options.href).toBe(
    "/target-slug/projects/moved-project",
  )
  expect(vi.mocked(locateRecordInOtherWorkspacesFn)).toHaveBeenCalledWith({
    data: { id: "moved-project", recordType: "project" },
  })
})

test("a document id that moved redirects to the new workspace", async () => {
  vi.mocked(getArtifactFn).mockRejectedValueOnce(
    new Error("errors.artifact.notFound"),
  )
  vi.mocked(locateRecordInOtherWorkspacesFn).mockResolvedValueOnce({
    slug: "target-slug",
  })
  const { error } = await load(documentLoader, {
    artifactId: "moved-doc",
  })
  expect(isRedirect(error)).toBe(true)
  expect((error as { options: { href: string } }).options.href).toBe(
    "/target-slug/documents/moved-doc",
  )
  expect(vi.mocked(locateRecordInOtherWorkspacesFn)).toHaveBeenCalledWith({
    data: { id: "moved-doc", recordType: "artifact" },
  })
})

test("a non-member of the destination keeps today's not-found error", async () => {
  const notFound = new Error("errors.issue.notFound")
  vi.mocked(getIssueFn).mockRejectedValueOnce(notFound)
  vi.mocked(locateRecordInOtherWorkspacesFn).mockResolvedValueOnce(null)
  const { error } = await load(issueLoader, {
    issueId: "hidden-id",
  })
  expect(error).toBe(notFound)
  expect(isRedirect(error)).toBe(false)
  // The lookup is scoped to the caller's workspaces and found nothing, so
  // the refusal leaks nothing: the same error as before the move existed.
  expect(vi.mocked(locateRecordInOtherWorkspacesFn)).toHaveBeenCalledWith({
    data: { id: "hidden-id", recordType: "issue" },
  })
  expect(getIssueGithubPrFn).not.toHaveBeenCalled()
})

test("any other read refusal is re-thrown without a lookup", async () => {
  const forbidden = new Error("errors.workspace.forbidden")
  vi.mocked(getIssueFn).mockRejectedValueOnce(forbidden)
  const { error } = await load(issueLoader, {
    issueId: "denied-id",
  })
  expect(error).toBe(forbidden)
  expect(vi.mocked(locateRecordInOtherWorkspacesFn)).not.toHaveBeenCalled()
  expect(getIssueGithubPrFn).not.toHaveBeenCalled()
})

test("a readable issue in the current workspace does not redirect", async () => {
  const githubPr = {
    enabled: true,
    link: { availability: "unavailable" as const, linkId: "github-link" },
  }
  vi.mocked(getIssueFn).mockResolvedValueOnce({
    issue: { id: "here-id", projectId: null },
  } as never)
  vi.mocked(getIssueGithubPrFn).mockResolvedValueOnce(githubPr)
  const { value, error } = await load(issueLoader, {
    issueId: "requested-id",
  })
  expect(error).toBeNull()
  expect((value as { issue: { id: string } }).issue.id).toBe("here-id")
  expect(getIssueGithubPrFn).toHaveBeenCalledExactlyOnceWith({
    data: { issueId: "here-id" },
  })
  expect(value).toHaveProperty("githubPr", githubPr)
  expect(vi.mocked(locateRecordInOtherWorkspacesFn)).not.toHaveBeenCalled()
})
