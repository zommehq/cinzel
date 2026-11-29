import { expect, test } from "vitest"
import * as Y from "yjs"
import {
  collabStateToMarkdown,
  liveMentionUserIds,
  markdownToCollabState,
  mentionUserIds,
  mergeCollabMarkdown,
  reconcileCollabMarkdown,
} from "./content"

function seed(markdown: string) {
  const result = markdownToCollabState(markdown)
  if (!result.ok) throw new Error("Fixture must be representable")
  const doc = new Y.Doc()
  Y.applyUpdate(doc, result.update)
  return doc
}

test("live mention collection agrees with encoded state without reading code as mentions", () => {
  const doc = seed(
    "[@One](mention:user-one)\n\n- [@Two](mention:user-two)\n\n| h |\n| --- |\n| [@Three](mention:user-three) |\n\n`[@Code](mention:user-code)`",
  )
  try {
    const expected = new Set(["user-one", "user-two", "user-three"])
    expect(liveMentionUserIds(doc)).toEqual(expected)
    expect(mentionUserIds(Y.encodeStateAsUpdate(doc))).toEqual(expected)
  } finally {
    doc.destroy()
  }
})

test("external reconciliation keeps unchanged Yjs identities and generation, broadcasts a diff, and rejects unsupported text without mutation", () => {
  const doc = seed("alpha\n\nbeta")
  const replica = new Y.Doc()
  try {
    doc.getMap("cinzel").set("generation", "lineage")
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc))
    const unchanged = doc.getXmlFragment("default").get(0)
    const origin = Symbol("server")
    const origins: unknown[] = []
    doc.on("update", (update: Uint8Array, observedOrigin: unknown) => {
      origins.push(observedOrigin)
      Y.applyUpdate(replica, update)
    })
    expect(reconcileCollabMarkdown(doc, "alpha\n\nexternal", origin)).toBe(true)
    expect(doc.getXmlFragment("default").get(0)).toBe(unchanged)
    expect(doc.getMap("cinzel").get("generation")).toBe("lineage")
    expect(origins).toEqual([origin])
    expect(collabStateToMarkdown(Y.encodeStateAsUpdate(doc))).toBe(
      "alpha\n\nexternal",
    )
    expect(collabStateToMarkdown(Y.encodeStateAsUpdate(replica))).toBe(
      "alpha\n\nexternal",
    )
    const before = Y.encodeStateAsUpdate(doc)
    expect(reconcileCollabMarkdown(doc, "```\na\n\n", origin)).toBe(false)
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before)
  } finally {
    doc.destroy()
    replica.destroy()
  }
})

test("same-passage external and local edits converge deterministically and replay without duplication", () => {
  const baseline = seed("start")
  const local = new Y.Doc(),
    replica = new Y.Doc()
  try {
    const state = Y.encodeStateAsUpdate(baseline)
    Y.applyUpdate(local, state)
    Y.applyUpdate(replica, state)
    const vector = Y.encodeStateVector(baseline)
    const paragraph = local.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("missing paragraph")
    paragraph.insert(paragraph.length, [new Y.XmlText("-local")])
    const localUpdate = Y.encodeStateAsUpdate(local, vector)
    const origin = Symbol("external")
    const externalUpdates: Uint8Array[] = []
    local.on("update", (update: Uint8Array, observed: unknown) => {
      if (observed === origin) externalUpdates.push(update)
    })
    const merged = mergeCollabMarkdown(local, state, "external", origin)
    expect(merged).toBeInstanceOf(Uint8Array)
    expect(externalUpdates).toHaveLength(1)
    // Deliver U then L to the replica, opposite to the live document's L then U.
    for (const update of externalUpdates) Y.applyUpdate(replica, update)
    Y.applyUpdate(replica, localUpdate)
    const markdown = collabStateToMarkdown(Y.encodeStateAsUpdate(local))
    expect(collabStateToMarkdown(Y.encodeStateAsUpdate(replica))).toBe(markdown)
    expect(markdown.split("external")).toHaveLength(2)
    expect(markdown.split("-local")).toHaveLength(2)
    const before = Y.encodeStateAsUpdate(replica)
    for (const update of externalUpdates) Y.applyUpdate(replica, update)
    expect(Y.encodeStateAsUpdate(replica)).toEqual(before)
    expect(collabStateToMarkdown(Y.encodeStateAsUpdate(replica))).toBe(markdown)
    expect(mergeCollabMarkdown(local, state, "```\na\n\n", origin)).toBe(false)
  } finally {
    baseline.destroy()
    local.destroy()
    replica.destroy()
  }
})

test("a second external write merged from the reconciled state applies only the new delta", () => {
  const baseline = seed("hello")
  const live = new Y.Doc()
  try {
    // The live replica carries the checkpoint state's lineage plus local work.
    Y.applyUpdate(live, Y.encodeStateAsUpdate(baseline))
    const origin = Symbol("external")
    const first = mergeCollabMarkdown(
      live,
      Y.encodeStateAsUpdate(baseline),
      "hello A",
      origin,
    )
    if (first === false) throw new Error("first merge must succeed")
    const second = mergeCollabMarkdown(live, first, "hello A B", origin)
    if (second === false) throw new Error("second merge must succeed")
    // Before the fix the second merge merged from the old checkpoint state
    // and produced "hello A A B".
    expect(collabStateToMarkdown(Y.encodeStateAsUpdate(live))).toBe("hello A B")
  } finally {
    baseline.destroy()
    live.destroy()
  }
})
