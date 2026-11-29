import { describe, expect, test } from "vitest"
import {
  applyOverlay,
  begin,
  type ColumnMove,
  columnOf,
  confirm,
  createDragColumn,
  type DraggableIssue,
  emptyOverlay,
  isBoardGrouping,
  noProjectColumn,
  patchOf,
  planColumnMove,
  reconcile,
  revert,
  unassignedColumn,
} from "./use-drag-column"

const issue: DraggableIssue = {
  assigneeUserId: null,
  id: "i1",
  priority: "medium",
  projectId: "p1",
  status: "todo",
}

describe("columnOf", () => {
  test("maps each grouping to the issue's own value, with sentinels for null", () => {
    expect(columnOf(issue, "status")).toBe("todo")
    expect(columnOf(issue, "priority")).toBe("medium")
    expect(columnOf(issue, "assignee")).toBe(unassignedColumn)
    expect(columnOf(issue, "project")).toBe("p1")
    expect(columnOf({ ...issue, projectId: null }, "project")).toBe(
      noProjectColumn,
    )
    expect(columnOf({ ...issue, assigneeUserId: "u1" }, "assignee")).toBe("u1")
  })

  test("board groupings exclude label and none", () => {
    expect(isBoardGrouping("status")).toBe(true)
    expect(isBoardGrouping("project")).toBe(true)
    expect(isBoardGrouping("label")).toBe(false)
    expect(isBoardGrouping("none")).toBe(false)
    expect(isBoardGrouping(undefined)).toBe(false)
  })
})

describe("planColumnMove", () => {
  test("a drop on the same column is a no-op", () => {
    expect(planColumnMove("status", issue, "todo")).toBeNull()
    expect(planColumnMove("assignee", issue, unassignedColumn)).toBeNull()
    expect(planColumnMove("project", issue, "p1")).toBeNull()
  })

  test("status and priority only accept catalog values", () => {
    expect(planColumnMove("status", issue, "done")).toEqual({
      issueId: "i1",
      kind: "status",
      status: "done",
    })
    expect(planColumnMove("status", issue, "archived")).toBeNull()
    expect(planColumnMove("priority", issue, "urgent")).toEqual({
      issueId: "i1",
      kind: "priority",
      priority: "urgent",
    })
    expect(planColumnMove("priority", issue, "p0")).toBeNull()
  })

  test("assignee and project translate the sentinel columns to null", () => {
    expect(planColumnMove("assignee", issue, "u2")).toEqual({
      assigneeUserId: "u2",
      issueId: "i1",
      kind: "assignee",
    })
    expect(
      planColumnMove(
        "assignee",
        { ...issue, assigneeUserId: "u2" },
        unassignedColumn,
      ),
    ).toEqual({ assigneeUserId: null, issueId: "i1", kind: "assignee" })
    expect(planColumnMove("project", issue, noProjectColumn)).toEqual({
      issueId: "i1",
      kind: "project",
      projectId: null,
    })
  })

  test("each move kind patches exactly its own field", () => {
    const moves: ColumnMove[] = [
      { issueId: "i1", kind: "status", status: "done" },
      { issueId: "i1", kind: "priority", priority: "low" },
      { assigneeUserId: "u1", issueId: "i1", kind: "assignee" },
      { issueId: "i1", kind: "project", projectId: null },
    ]
    expect(moves.map(patchOf)).toEqual([
      { status: "done" },
      { priority: "low" },
      { assigneeUserId: "u1" },
      { projectId: null },
    ])
  })
})

describe("overlay state machine", () => {
  const rows = [issue, { ...issue, id: "i2" }]
  const done = { status: "done" } as const

  test("begin → confirm → reconcile", () => {
    const pending = begin(emptyOverlay, "i1", done)
    expect(pending.pending.get("i1")).toBe(done)
    expect(applyOverlay(rows, pending)[0]?.status).toBe("done")
    const confirmed = confirm(pending, "i1", done)
    expect(confirmed.pending.has("i1")).toBe(false)
    expect(confirmed.confirmed.get("i1")).toEqual(done)
    expect(applyOverlay(rows, confirmed)[0]?.status).toBe("done")
    // Untouched rows keep their identity.
    expect(applyOverlay(rows, confirmed)[1]).toBe(rows[1])
    const reconciled = reconcile(confirmed, confirmed.confirmed)
    expect(reconciled.confirmed.size).toBe(0)
  })

  test("revert drops only the card's pending patch, keeping what was confirmed", () => {
    const other = begin(confirm(emptyOverlay, "i2", done), "i2", {
      priority: "low",
    })
    const state = begin(confirm(other, "i1", done), "i1", { status: "todo" })
    const reverted = revert(state, "i1")
    expect(reverted.pending.has("i1")).toBe(false)
    expect(reverted.confirmed.get("i1")).toEqual(done)
    expect(reverted.pending.get("i2")).toEqual({ priority: "low" })
    expect(reverted.confirmed.get("i2")).toEqual(done)
    expect(applyOverlay(rows, reverted)[0]?.status).toBe("done")
  })

  test("confirm merges into what the server already confirmed", () => {
    const first = confirm(emptyOverlay, "i1", { assigneeUserId: "u1" })
    const second = confirm(first, "i1", done)
    expect(second.confirmed.get("i1")).toEqual({
      assigneeUserId: "u1",
      status: "done",
    })
  })

  test("reconcile compares generations by identity, not by id", () => {
    const first = confirm(emptyOverlay, "i1", done)
    const seen = new Map(first.confirmed)
    // A newer confirmation of the same card arrives before the reload ends.
    const second = confirm(first, "i1", { priority: "low" })
    const after = reconcile(second, seen)
    expect(after.confirmed.get("i1")).toEqual({
      priority: "low",
      status: "done",
    })
    // And a reload that saw the current generation clears it.
    expect(reconcile(after, after.confirmed).confirmed.size).toBe(0)
  })
})

describe("createDragColumn", () => {
  /** A promise whose settlement the test controls. */
  function deferred() {
    let resolve: () => void = () => {}
    let reject: (error: unknown) => void = () => {}
    const promise = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, reject, resolve }
  }

  function setup(
    commit: (move: ColumnMove) => Promise<void>,
    refresh: () => Promise<void> = async () => {},
  ) {
    let rows: DraggableIssue[] = [issue, { ...issue, id: "i2" }]
    const errors: string[] = []
    const refreshErrors: string[] = []
    let refreshes = 0
    const drag = createDragColumn({
      commit,
      grouping: () => "status",
      issues: () => rows,
      onError: (_error, issueId) => errors.push(issueId),
      onRefreshError: (_error, issueId) => refreshErrors.push(issueId),
      refresh: () => {
        refreshes += 1
        return refresh()
      },
    })
    return {
      drag,
      errors,
      refreshErrors,
      refreshes: () => refreshes,
      setRows: (next: DraggableIssue[]) => {
        rows = next
      },
    }
  }

  const statusOf = (drag: ReturnType<typeof setup>["drag"], id: string) =>
    drag.issues().find((row) => row.id === id)?.status

  test("drop ok: optimistic at once, busy until the ack, overlay until the reload", async () => {
    const commit = deferred()
    const refresh = deferred()
    const committed: ColumnMove[] = []
    const { drag, setRows } = setup(
      (move) => {
        committed.push(move)
        return commit.promise
      },
      () => refresh.promise,
    )
    drag.start("i1")
    expect(drag.dragging()).toBe("i1")
    drag.enter("done")
    expect(drag.over()).toBe("done")
    const dropped = drag.drop("done")
    expect(drag.dragging()).toBeNull()
    expect(drag.over()).toBeNull()
    expect(drag.isPending("i1")).toBe(true)
    expect(statusOf(drag, "i1")).toBe("done")
    expect(committed).toEqual([
      { issueId: "i1", kind: "status", status: "done" },
    ])
    commit.resolve()
    await Promise.resolve()
    // Acked: free again, still overlaid while the rows reload.
    expect(drag.isPending("i1")).toBe(false)
    expect(statusOf(drag, "i1")).toBe("done")
    setRows([
      { ...issue, status: "done" },
      { ...issue, id: "i2" },
    ])
    refresh.resolve()
    await dropped
    expect(statusOf(drag, "i1")).toBe("done")
  })

  test("drop fails: overlay gone, error reported, rows reloaded", async () => {
    const { drag, errors, refreshes } = setup(() =>
      Promise.reject(new Error("errors.common.unknown")),
    )
    drag.start("i1")
    await drag.drop("done")
    expect(errors).toEqual(["i1"])
    expect(drag.isPending("i1")).toBe(false)
    expect(statusOf(drag, "i1")).toBe("todo")
    expect(refreshes()).toBe(1)
  })

  test("a second gesture on a busy card is ignored; after the ack it plans from the overlay", async () => {
    const commit = deferred()
    const committed: ColumnMove[] = []
    const { drag } = setup((move) => {
      committed.push(move)
      return move === committed[0] ? commit.promise : Promise.resolve()
    })
    drag.start("i1")
    const first = drag.drop("done")
    drag.start("i1")
    expect(drag.dragging()).toBeNull()
    await drag.drop("backlog")
    expect(committed).toHaveLength(1)
    // Another card is free meanwhile.
    drag.start("i2")
    expect(drag.dragging()).toBe("i2")
    drag.end()
    commit.resolve()
    await first
    // The rows still say "todo"; the overlay says "done": done → backlog.
    drag.start("i1")
    await drag.drop("backlog")
    expect(committed[1]).toEqual({
      issueId: "i1",
      kind: "status",
      status: "backlog",
    })
  })

  test("refresh fails: the confirmed overlay stays until a reload shows it", async () => {
    let fail = true
    const { drag, refreshErrors, errors, setRows } = setup(
      async () => {},
      async () => {
        if (fail) throw new Error("errors.common.pageFailed")
      },
    )
    drag.start("i1")
    await drag.drop("done")
    expect(errors).toEqual([])
    expect(refreshErrors).toEqual(["i1"])
    expect(statusOf(drag, "i1")).toBe("done")
    // The next reload (here: another card's) carries the move and clears it.
    fail = false
    setRows([
      { ...issue, status: "done" },
      { ...issue, id: "i2", status: "backlog" },
    ])
    drag.start("i2")
    await drag.drop("backlog")
    expect(drag.issues().map((row) => row.status)).toEqual(["done", "backlog"])
  })

  test("refresh fails, then the status icon cycles: the newer write wins", async () => {
    let fail = true
    const { drag, setRows } = setup(
      async () => {},
      async () => {
        if (fail) throw new Error("errors.common.pageFailed")
      },
    )
    drag.start("i1")
    await drag.drop("done")
    expect(statusOf(drag, "i1")).toBe("done")
    fail = false
    const cycled = drag.mutate("i1", { status: "todo" }, async () => {
      setRows([
        { ...issue, status: "todo" },
        { ...issue, id: "i2" },
      ])
    })
    expect(statusOf(drag, "i1")).toBe("todo")
    await cycled
    expect(statusOf(drag, "i1")).toBe("todo")
  })

  test("begin → confirm(A) → begin(B) → B fails: the card shows A until a reload shows it", async () => {
    let fail = true
    const { drag, errors, refreshes, setRows } = setup(
      async () => {},
      async () => {
        if (fail) throw new Error("errors.common.pageFailed")
      },
    )
    // A: todo → done, confirmed; its reload fails.
    drag.start("i1")
    await drag.drop("done")
    expect(statusOf(drag, "i1")).toBe("done")
    // B: done → todo fails, and so does the reload after it.
    await drag.mutate("i1", { status: "todo" }, () =>
      Promise.reject(new Error("errors.common.unknown")),
    )
    expect(errors).toEqual(["i1"])
    expect(refreshes()).toBe(2)
    expect(drag.isPending("i1")).toBe(false)
    // Not the loader's stale "todo": the last confirmed state, A.
    expect(statusOf(drag, "i1")).toBe("done")
    // A reload that finally succeeds carries A and reconciles it.
    fail = false
    setRows([
      { ...issue, status: "done" },
      { ...issue, id: "i2", status: "backlog" },
    ])
    drag.start("i2")
    await drag.drop("backlog")
    expect(drag.issues().map((row) => row.status)).toEqual(["done", "backlog"])
    // Reconciled: nothing confirmed is left, the rows alone say "done".
    expect(statusOf(drag, "i1")).toBe("done")
  })

  test("two mutations of one card with reloads ending out of order keep the newer overlay", async () => {
    const reloads: Array<ReturnType<typeof deferred>> = []
    const { drag, setRows } = setup(
      async () => {},
      () => {
        const gate = deferred()
        reloads.push(gate)
        return gate.promise
      },
    )
    drag.start("i1")
    const first = drag.drop("done")
    await Promise.resolve()
    // Acked; its reload is still running when the card moves again.
    drag.start("i1")
    const second = drag.drop("backlog")
    await Promise.resolve()
    expect(reloads).toHaveLength(2)
    // The second reload lands first with the final row.
    setRows([
      { ...issue, status: "backlog" },
      { ...issue, id: "i2" },
    ])
    reloads[1]?.resolve()
    await second
    expect(statusOf(drag, "i1")).toBe("backlog")
    // The stale first reload ends: it saw an older generation and clears
    // nothing that matters.
    reloads[0]?.resolve()
    await first
    expect(statusOf(drag, "i1")).toBe("backlog")
  })

  test("drops without a card in flight or on the same column do nothing", async () => {
    const committed: ColumnMove[] = []
    const { drag, refreshes } = setup(async (move) => {
      committed.push(move)
    })
    await drag.drop("done")
    drag.start("i1")
    await drag.drop("todo")
    drag.start("missing")
    await drag.drop("done")
    expect(committed).toEqual([])
    expect(refreshes()).toBe(0)
    expect(drag.dragging()).toBeNull()
  })

  test("enter is ignored without a drag and leave only clears its own column", () => {
    const { drag } = setup(async () => {})
    drag.enter("done")
    expect(drag.over()).toBeNull()
    drag.start("i1")
    drag.enter("done")
    drag.leave("todo")
    expect(drag.over()).toBe("done")
    drag.leave("done")
    expect(drag.over()).toBeNull()
    drag.end()
    expect(drag.dragging()).toBeNull()
  })
})
