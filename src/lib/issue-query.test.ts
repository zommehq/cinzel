import { describe, expect, test } from "vitest"
import {
  boardViewSearch,
  cycleCurrent,
  cycleNone,
  isNegated,
  issueGroupings,
  issueQueryIdsMax,
  issueQueryListMax,
  issueQueryRawMax,
  issueQuerySchema,
  menuPathname,
  negatableDimensions,
  parseIssueQuery,
  parseViewQuery,
  serializeIssueQuery,
  serializeViewQuery,
  toggleNegation,
} from "./issue-query"

const ids = (count: number, prefix = "id") =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`)

describe("issue query", () => {
  test("parses repeated and comma-separated params into arrays", () => {
    // Mutation captured: reading only the first value would drop the second status.
    const params = new URLSearchParams(
      "status=todo,in_progress&label=a&label=b&assignee=me&team=t1&order=priority&showSubIssues=false",
    )
    expect(parseIssueQuery(params)).toEqual({
      assignee: ["me"],
      label: ["a", "b"],
      order: "priority",
      showSubIssues: false,
      status: ["todo", "in_progress"],
      team: "t1",
    })
  })

  test("createdBy and subscribed accept me and count toward the id budget", () => {
    const parsed = parseIssueQuery("createdBy=me,u1&subscribed=me")
    expect(parsed).toEqual({ createdBy: ["me", "u1"], subscribed: ["me"] })
    expect(serializeIssueQuery(parsed)).toEqual({
      createdBy: "me,u1",
      subscribed: "me",
    })
    expect(
      issueQuerySchema.safeParse({
        createdBy: ids(20),
        subscribed: ids(11, "s"),
      }).success,
    ).toBe(false)
    expect(
      issueQuerySchema.safeParse({ createdBy: ["me"], subscribed: ["me"] })
        .success,
    ).toBe(true)
    expect(
      parseViewQuery(
        serializeViewQuery({ createdBy: ["me"], subscribed: ["u1"] }) ?? "",
      ),
    ).toEqual({ createdBy: ["me"], subscribed: ["u1"] })
  })

  test("keeps the cycle sentinels beside ids and counts them in the budget", () => {
    // Mutation captured: treating `current`/`none` as enums would drop them
    // from the id budget and let a URL exceed the bind cap.
    const parsed = parseIssueQuery(`cycle=${cycleCurrent},${cycleNone},c1`)
    expect(parsed).toEqual({ cycle: ["current", "none", "c1"] })
    expect(serializeIssueQuery(parsed)).toEqual({ cycle: "current,none,c1" })
    expect(
      issueQuerySchema.safeParse({
        cycle: [cycleCurrent],
        label: ids(issueQueryIdsMax),
      }).success,
    ).toBe(false)
  })

  test("drops unknown enum values instead of throwing", () => {
    // Mutation captured: a hand-edited URL must not crash the list route.
    const parsed = parseIssueQuery({
      group: "color",
      layout: "board",
      order: "random",
      priority: ["urgent", "blocker"],
      status: "shipped",
    })
    expect(parsed).toEqual({ layout: "board", priority: ["urgent"] })
  })

  test("serialize omits empty values and round-trips through parse", () => {
    // Mutation captured: emitting `status=` would parse back as an empty array.
    const query = {
      assignee: ["unassigned", "u1"],
      group: "status" as const,
      label: [],
      order: "dueDate" as const,
      priority: ["high" as const],
      project: ["p1"],
      showSubIssues: true,
      status: ["todo" as const],
    }
    const serialized = serializeIssueQuery(query)
    expect(serialized).toEqual({
      assignee: "unassigned,u1",
      group: "status",
      order: "dueDate",
      priority: "high",
      project: "p1",
      showSubIssues: "true",
      status: "todo",
    })
    expect(parseIssueQuery(serialized)).toEqual({
      assignee: ["unassigned", "u1"],
      group: "status",
      order: "dueDate",
      priority: ["high"],
      project: ["p1"],
      showSubIssues: true,
      status: ["todo"],
    })
  })

  test("schema refuses arbitrary order and group columns", () => {
    // Mutation captured: a free string here would reach ORDER BY.
    expect(issueQuerySchema.safeParse({ order: "title; drop" }).success).toBe(
      false,
    )
    expect(issueQuerySchema.safeParse({ group: "workspaceId" }).success).toBe(
      false,
    )
    expect(issueQuerySchema.safeParse({ status: ["todo"] }).success).toBe(true)
  })

  test("milestone is an id filter: URL, saved view, negation and the shared id budget", () => {
    // Mutation captured: leaving milestone out of the id lists would drop it
    // from the URL and let 20 milestones + 20 labels through the schema.
    const parsed = parseIssueQuery(
      "milestone=m1,m2&status=todo&not=status,milestone",
    )
    expect(parsed).toEqual({
      milestone: ["m1", "m2"],
      not: ["milestone", "status"],
      status: ["todo"],
    })
    expect(serializeIssueQuery(parsed)).toEqual({
      milestone: "m1,m2",
      not: "milestone,status",
      status: "todo",
    })
    expect(parseIssueQuery(serializeIssueQuery(parsed))).toEqual(parsed)
    expect(parseIssueQuery("not=milestone")).toEqual({})
    expect(
      parseViewQuery(
        serializeViewQuery({
          milestone: ["m1", "m1"],
          not: ["milestone", "project"],
        }) ?? "",
      ),
    ).toEqual({ milestone: ["m1"], not: ["milestone"] })
    const within = parseIssueQuery({
      milestone: ids(issueQueryListMax + 5, "m"),
      project: ids(issueQueryIdsMax, "p"),
    })
    expect(within.milestone).toEqual(ids(issueQueryListMax, "m"))
    expect(within.project).toEqual(
      ids(issueQueryIdsMax - issueQueryListMax, "p"),
    )
    expect(
      issueQuerySchema.safeParse({
        milestone: ids(issueQueryListMax),
        project: ids(issueQueryIdsMax - issueQueryListMax, "p"),
      }).success,
    ).toBe(true)
    expect(
      issueQuerySchema.safeParse({
        milestone: ids(issueQueryListMax),
        project: ids(issueQueryIdsMax - issueQueryListMax + 1, "p"),
      }).success,
    ).toBe(false)
  })

  test("schema caps each id filter and the ids across filters (D1 bound-parameter budget)", () => {
    // Mutation captured: without the caps a URL with hundreds of label ids
    // would reach `IN (...)` and fail on D1's 100-parameter limit.
    expect(
      issueQuerySchema.safeParse({ label: ids(issueQueryListMax) }).success,
    ).toBe(true)
    expect(
      issueQuerySchema.safeParse({ label: ids(issueQueryListMax + 1) }).success,
    ).toBe(false)
    const spread = {
      assignee: ids(10, "u"),
      label: ids(10, "l"),
      project: ids(issueQueryIdsMax - 20, "p"),
    }
    expect(issueQuerySchema.safeParse(spread).success).toBe(true)
    expect(
      issueQuerySchema.safeParse({ ...spread, cycle: ["c0"] }).success,
    ).toBe(false)
    expect(
      issueQuerySchema.safeParse({ label: ["x".repeat(65)] }).success,
    ).toBe(false)
  })

  test("parser keeps the first values within the caps instead of throwing", () => {
    const parsed = parseIssueQuery({
      assignee: ids(issueQueryListMax + 5, "u"),
      label: ids(issueQueryListMax, "l"),
      project: ids(5, "p"),
    })
    expect(parsed.assignee).toEqual(ids(issueQueryListMax, "u"))
    expect(parsed.label).toEqual(ids(issueQueryIdsMax - issueQueryListMax, "l"))
    expect(parsed.project).toBeUndefined()
    expect(issueQuerySchema.safeParse(parsed).success).toBe(true)
  })

  test("enum and id lists are deduplicated so repeats never inflate the binds", () => {
    // Mutation captured: 100 × `status=todo` used to pass the schema and bind
    // 100 parameters.
    const repeated = Array.from({ length: issueQueryRawMax }, () => "todo")
    const parsed = issueQuerySchema.safeParse({
      label: Array.from({ length: issueQueryRawMax }, () => "l1"),
      priority: ["high", "high", "low"],
      status: repeated,
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data).toEqual({
      label: ["l1"],
      priority: ["high", "low"],
      status: ["todo"],
    })
    expect(
      issueQuerySchema.safeParse({ status: [...repeated, "todo"] }).success,
    ).toBe(false)
    expect(
      parseIssueQuery({ priority: ["urgent", "urgent"], status: "todo,todo" }),
    ).toEqual({ priority: ["urgent"], status: ["todo"] })
  })

  test("view JSON round-trips through the schema and tolerates stale rows", () => {
    // Mutation captured: storing the raw input would keep duplicates and
    // empty lists; skipping validation on read would let a stale row reach
    // `listIssues` with a value the schema refuses.
    const json = serializeViewQuery({
      assignee: ["me", "me"],
      label: [],
      layout: "board",
      showSubIssues: false,
      status: ["todo", "todo"],
    })
    expect(json).toBe(
      JSON.stringify({
        assignee: ["me"],
        status: ["todo"],
        layout: "board",
        showSubIssues: false,
      }),
    )
    expect(parseViewQuery(json ?? "")).toEqual({
      assignee: ["me"],
      layout: "board",
      showSubIssues: false,
      status: ["todo"],
    })
    expect(serializeViewQuery({ order: "title" })).toBeNull()
    expect(serializeViewQuery({ label: ids(issueQueryIdsMax + 1) })).toBeNull()
    expect(parseViewQuery("not json")).toEqual({})
    expect(parseViewQuery(JSON.stringify({ status: ["archived"] }))).toEqual({})
    expect(parseViewQuery("{}")).toEqual({})
  })

  test("cycle is a grouping the URL, the schema and a saved view all accept", () => {
    // Mutation captured: dropping "cycle" from the closed enum would make
    // the list silently fall back to the default grouping.
    expect(issueGroupings).toContain("cycle")
    expect(parseIssueQuery("group=cycle")).toEqual({ group: "cycle" })
    expect(serializeIssueQuery({ group: "cycle" })).toEqual({ group: "cycle" })
    expect(issueQuerySchema.safeParse({ group: "cycle" }).success).toBe(true)
    expect(
      parseViewQuery(serializeViewQuery({ group: "cycle" }) ?? ""),
    ).toEqual({ group: "cycle" })
  })

  describe("negation (BR-PAR-051)", () => {
    test("`not` lists the dimensions whose values are excluded and round-trips", () => {
      // URL: `?status=done,canceled&not=status,assignee&assignee=me` reads as
      // "status is not any of done/canceled AND assignee is not me".
      const parsed = parseIssueQuery(
        "status=done,canceled&not=status,assignee&assignee=me",
      )
      expect(parsed).toEqual({
        assignee: ["me"],
        not: ["assignee", "status"],
        status: ["done", "canceled"],
      })
      expect(serializeIssueQuery(parsed)).toEqual({
        assignee: "me",
        not: "assignee,status",
        status: "done,canceled",
      })
      expect(parseIssueQuery(serializeIssueQuery(parsed))).toEqual(parsed)
    })

    test("old URLs without `not` keep meaning inclusion", () => {
      // Mutation captured: defaulting `not` to every dimension, or reading
      // an absent param as negated, would flip every saved link.
      expect(parseIssueQuery("status=done")).toEqual({ status: ["done"] })
      expect(serializeIssueQuery({ status: ["done"] })).toEqual({
        status: "done",
      })
      expect(serializeIssueQuery({ not: [], status: ["done"] })).toEqual({
        status: "done",
      })
    })

    test("a negation without values, an unknown dimension or a repeat is dropped", () => {
      // Mutation captured: keeping `not=label` with no label filter would
      // negate nothing now and surprise later; `not=title` is not a filter.
      expect(parseIssueQuery("not=status")).toEqual({})
      expect(parseIssueQuery("status=todo&not=status,status,title")).toEqual({
        not: ["status"],
        status: ["todo"],
      })
      expect(negatableDimensions).toEqual([
        "assignee",
        "cycle",
        "label",
        "milestone",
        "priority",
        "project",
        "status",
      ])
    })

    test("`assignee=me` negated is not the 'my issues' preset (BR-PAR-035)", () => {
      // The sidebar preset is `assignee` exactly `["me"]` with the verb "is";
      // `?assignee=me&not=assignee` is its complement and must read as
      // negated so no consumer marks "My issues" active for it.
      const mine = parseIssueQuery("assignee=me")
      expect(isNegated(mine, "assignee")).toBe(false)
      const notMine = parseIssueQuery("assignee=me&not=assignee")
      expect(notMine).toEqual({ assignee: ["me"], not: ["assignee"] })
      expect(isNegated(notMine, "assignee")).toBe(true)
      expect(isNegated(notMine, "status")).toBe(false)
      // Flipping the verb is the only way in and out; it never touches values.
      expect(toggleNegation(mine, "assignee")).toEqual(notMine)
      expect(toggleNegation(notMine, "assignee")).toEqual(mine)
      // A negation for a dimension without values is refused by the toggle.
      expect(toggleNegation(mine, "status")).toEqual(mine)
    })

    test("saved views persist the negation and the schema refuses junk", () => {
      const json = serializeViewQuery({
        label: ["l1"],
        not: ["label", "label", "project"],
        status: ["todo"],
      })
      expect(json).toBe(
        JSON.stringify({ label: ["l1"], status: ["todo"], not: ["label"] }),
      )
      expect(parseViewQuery(json ?? "")).toEqual({
        label: ["l1"],
        not: ["label"],
        status: ["todo"],
      })
      expect(
        serializeViewQuery({ not: ["title"], status: ["todo"] }),
      ).toBeNull()
      expect(issueQuerySchema.safeParse({ not: "status" }).success).toBe(false)
    })
  })
})

describe("board reached from a list", () => {
  test("keeps the query, marks the layout and leaves the trash behind", () => {
    expect(
      boardViewSearch({ deleted: true, priority: ["high"], team: "t1" }),
    ).toEqual({ layout: "board", priority: "high", team: "t1" })
  })

  test("the menu reads it as the list, and only with the marker", () => {
    expect(menuPathname("/board", { layout: "board" })).toBe("/issues")
    expect(menuPathname("/board", {})).toBe("/board")
    expect(menuPathname("/board", { layout: "list" })).toBe("/board")
    expect(menuPathname("/issues", { layout: "board" })).toBe("/issues")
    expect(menuPathname("/views/v1", { layout: "board" })).toBe("/views/v1")
  })
})
