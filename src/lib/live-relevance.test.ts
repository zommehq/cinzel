import { expect, test } from "vitest"
import type { LiveEvent } from "./live-fields"
import {
  boardRelevance,
  issuePageRelevance,
  projectPageRelevance,
} from "./live-relevance"

const event = (fields: Partial<LiveEvent> = {}): LiveEvent => ({
  type: "issue.status_changed",
  issueId: null,
  issueParentId: null,
  issueTeamId: null,
  issueProjectId: null,
  refs: [],
  targetType: "issue",
  targetId: "other",
  ...fields,
})
const issue = issuePageRelevance({
  issueId: "i",
  parentId: "parent",
  childIds: ["child"],
  relatedIssueIds: ["related"],
  projectId: "p",
  cycleId: "c",
})
const project = projectPageRelevance({
  projectId: "p",
  issueIds: ["old"],
  artifactIds: ["doc"],
})
test.each(["i", "parent", "child", "related"])(
  "issue depende da issue %s",
  (issueId) => {
    expect(issue(event({ issueId }))).toBe(true)
    expect(issue(event({ issueId: "foreign" }))).toBe(false)
  },
)
test("relação inversa usa refs e filha que saiu usa snapshot", () => {
  expect(
    issue(
      event({ issueId: "another", refs: ["i"], type: "issue.relation_added" }),
    ),
  ).toBe(true)
  expect(issue(event({ issueId: "another", refs: ["else"] }))).toBe(false)
  expect(
    issue(
      event({
        issueId: "child",
        refs: ["new-parent"],
        type: "issue.parent_changed",
      }),
    ),
  ).toBe(true)
})
test.each([
  ["project", "p"],
  ["cycle", "c"],
])("issue depende de %s por id", (targetType, targetId) => {
  expect(issue(event({ targetType, targetId }))).toBe(true)
  expect(issue(event({ targetType, targetId: "else" }))).toBe(false)
})
test.each(["label", "member", "team", "workspace"])(
  "metadado %s afeta todas as páginas",
  (targetType) => {
    for (const predicate of [
      issue,
      project,
      boardRelevance({ teamId: "t", issueIds: [] }),
    ]) {
      expect(predicate(event({ targetType }))).toBe(true)
      expect(predicate(event({ targetType: "skill" }))).toBe(false)
    }
  },
)
test.each(["artifact.linked", "artifact.unlinked"])(
  "vínculo %s invalida conservadoramente",
  (type) => {
    expect(issue(event({ type, targetType: "artifact" }))).toBe(true)
    expect(project(event({ type, targetType: "artifact" }))).toBe(true)
    expect(
      issue(event({ type: "artifact.updated", targetType: "artifact" })),
    ).toBe(false)
    expect(
      project(event({ type: "artifact.updated", targetType: "artifact" })),
    ).toBe(false)
  },
)
test("board aceita time atual, snapshot de saída e workspace sem time", () => {
  const board = boardRelevance({ teamId: "t", issueIds: ["old"] })
  expect(board(event({ issueId: "new", issueTeamId: "t" }))).toBe(true)
  expect(board(event({ issueId: "old", issueTeamId: "other" }))).toBe(true)
  expect(board(event({ issueId: "new", issueTeamId: "other" }))).toBe(false)
  const all = boardRelevance({ teamId: null, issueIds: [] })
  expect(all(event({ issueId: "any" }))).toBe(true)
  expect(all(event())).toBe(false)
})
test.each(["project", "cycle"])("board invalida metadado %s", (targetType) => {
  const board = boardRelevance({ teamId: "t", issueIds: [] })
  expect(board(event({ targetType }))).toBe(true)
  expect(board(event({ targetType: "artifact" }))).toBe(false)
})
test("projeto aceita issue atual, saída, refs, alvo e documento conhecido", () => {
  for (const fields of [
    { issueProjectId: "p" },
    { issueId: "old", issueProjectId: "new" },
    { refs: ["p"] },
    { targetType: "project", targetId: "p" },
    { targetType: "artifact", targetId: "doc" },
  ])
    expect(project(event(fields))).toBe(true)
  for (const fields of [
    { issueProjectId: "new" },
    { issueId: "other" },
    { refs: ["other"] },
    { targetType: "project", targetId: "other" },
    { targetType: "artifact", targetId: "other" },
  ])
    expect(project(event(fields))).toBe(false)
})

test("filha criada depois do snapshot é relevante pelo pai atual", () => {
  expect(
    issue(
      event({
        type: "issue.created",
        issueId: "new-child",
        issueParentId: "i",
      }),
    ),
  ).toBe(true)
  expect(
    issue(
      event({
        type: "issue.created",
        issueId: "new-child",
        issueParentId: "other",
      }),
    ),
  ).toBe(false)
  expect(
    issue(
      event({
        type: "issue.created",
        issueId: "new-child",
        issueParentId: null,
      }),
    ),
  ).toBe(false)
})
