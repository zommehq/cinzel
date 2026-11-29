import { expect, test, vi } from "vitest"
import * as Y from "yjs"
import {
  COLLAB_MAX_STATE_BYTES,
  collabShadow,
  inspectShadowUpdate,
  validCollabCache,
} from "./budget"
import * as collabContent from "./content"

function seededLive(): Y.Doc {
  const live = new Y.Doc()
  const paragraph = new Y.XmlElement("paragraph")
  paragraph.insert(0, [new Y.XmlText("base")])
  live.getXmlFragment("default").insert(0, [paragraph])
  live.getMap("cinzel").set("generation", "lineage")
  return live
}

// Builds the diff a client holding `live`'s state would send after `mutate`.
function diffFrom(live: Y.Doc, mutate: (client: Y.Doc) => void): Uint8Array {
  const client = new Y.Doc()
  try {
    Y.applyUpdate(client, Y.encodeStateAsUpdate(live))
    const vector = Y.encodeStateVector(client)
    mutate(client)
    return Y.encodeStateAsUpdate(client, vector)
  } finally {
    client.destroy()
  }
}

test("the shadow validates client updates without changing the live document", () => {
  const live = seededLive()
  try {
    const state = Y.encodeStateAsUpdate(live)
    expect(validCollabCache(state, "lineage")).toBe(true)
    expect(validCollabCache(state, "wrong-lineage")).toBe(false)
    expect(
      validCollabCache(new Uint8Array(COLLAB_MAX_STATE_BYTES + 1), "lineage"),
    ).toBe(false)

    // Metadata deletions are refused.
    expect(
      inspectShadowUpdate(
        collabShadow(live),
        diffFrom(live, (client) =>
          client.getMap("cinzel").delete("generation"),
        ),
      ),
    ).toEqual({ allowed: false, reason: "metadata" })

    // A foreign root is refused.
    expect(
      inspectShadowUpdate(
        collabShadow(live),
        diffFrom(live, (client) =>
          client.getMap("foreign").set("bytes", "x".repeat(524288)),
        ),
      ),
    ).toEqual({ allowed: false, reason: "root" })

    // An update that resolves only against a missing history is refused.
    const missing = new Y.Doc()
    try {
      missing.getText("default").insert(0, "first")
      const unknown = Y.encodeStateVector(missing)
      missing.getText("default").insert(5, "later")
      expect(
        inspectShadowUpdate(
          collabShadow(live),
          Y.encodeStateAsUpdate(missing, unknown),
        ),
      ).toEqual({ allowed: false, reason: "pending" })
    } finally {
      missing.destroy()
    }

    // A paragraph nested in a paragraph violates the schema.
    expect(
      inspectShadowUpdate(
        collabShadow(live),
        diffFrom(live, (client) => {
          const paragraph = client.getXmlFragment("default").get(0)
          if (!(paragraph instanceof Y.XmlElement))
            throw new Error("missing paragraph")
          const nested = new Y.XmlElement("paragraph")
          nested.insert(0, [new Y.XmlText("nested")])
          paragraph.insert(0, [nested])
        }),
      ),
    ).toMatchObject({ allowed: false, reason: "invalid" })

    // An honest edit is accepted and kept in the shadow.
    const shadow = collabShadow(live)
    expect(
      inspectShadowUpdate(
        shadow,
        diffFrom(live, (client) => {
          const paragraph = client.getXmlFragment("default").get(0)
          if (!(paragraph instanceof Y.XmlElement))
            throw new Error("missing paragraph")
          paragraph.insert(paragraph.length, [new Y.XmlText(" more")])
        }),
      ),
    ).toMatchObject({ allowed: true })
    expect(shadow.getXmlFragment("default").toString()).toContain("base more")
    shadow.destroy()

    // The live document never changed.
    expect(Y.encodeStateAsUpdate(live)).toEqual(state)
  } finally {
    live.destroy()
  }
})

interface Trial {
  live: Y.Doc
  shadow: Y.Doc
}

// The hub's shadow contract: the shadow mirrors the live document, a trial
// is validated with inspectShadowUpdate, an allowed update reaches the live
// document (and the mirror picks it up), and a refusal rebuilds the shadow
// from the live state.
function trialRoom(): Trial {
  const live = seededLive()
  const trial: Trial = { live, shadow: collabShadow(live) }
  live.on("update", (update: Uint8Array) => {
    Y.applyUpdate(trial.shadow, update)
  })
  return trial
}

function send(trial: Trial, update: Uint8Array) {
  const verdict = inspectShadowUpdate(trial.shadow, update)
  if (verdict.allowed) {
    Y.applyUpdate(trial.live, update, "client")
  } else {
    const fresh = collabShadow(trial.live)
    trial.shadow.destroy()
    trial.shadow = fresh
  }
  return verdict
}

function fragmentText(document: Y.Doc): string {
  return document.getXmlFragment("default").toString()
}

function nestedUpdate(live: Y.Doc, text = "nested"): Uint8Array {
  return diffFrom(live, (client) => {
    const paragraph = client.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("missing paragraph")
    const nested = new Y.XmlElement("paragraph")
    nested.insert(0, [new Y.XmlText(text)])
    paragraph.insert(0, [nested])
  })
}

test("a refused update does not poison the room: honest writers keep working", () => {
  const trial = trialRoom()
  try {
    const attack = nestedUpdate(trial.live)
    expect(send(trial, attack)).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    // The shadow after the rebuild is the live state again: the same attack
    // replayed from a new connection integrates against the live clocks and
    // is refused again, and honest edits are allowed.
    expect(send(trial, attack)).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    const honest = diffFrom(trial.live, (client) => {
      const paragraph = client.getXmlFragment("default").get(0)
      if (!(paragraph instanceof Y.XmlElement))
        throw new Error("missing paragraph")
      paragraph.insert(paragraph.length, [new Y.XmlText(" honest")])
    })
    expect(send(trial, honest)).toMatchObject({ allowed: true })
    expect(fragmentText(trial.live)).toContain("base honest")
    const honest2 = diffFrom(trial.live, (client) => {
      const paragraph = client.getXmlFragment("default").get(0)
      if (!(paragraph instanceof Y.XmlElement))
        throw new Error("missing paragraph")
      paragraph.insert(paragraph.length, [new Y.XmlText(" again")])
    })
    expect(send(trial, honest2)).toMatchObject({ allowed: true })
    expect(fragmentText(trial.live)).toContain("base honest again")
    // The live document holds no nested paragraph.
    expect(trial.live.getXmlFragment("default").length).toBe(1)
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("a refused metadata update is refused again when replayed", () => {
  const trial = trialRoom()
  try {
    const evil = diffFrom(trial.live, (client) => {
      client.getMap("cinzel").set("generation", "evil")
    })
    expect(send(trial, evil)).toEqual({ allowed: false, reason: "metadata" })
    expect(send(trial, evil)).toEqual({ allowed: false, reason: "metadata" })
    expect(trial.live.getMap("cinzel").get("generation")).toBe("lineage")
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("an update that builds on a refused insertion is refused as pending", () => {
  const trial = trialRoom()
  try {
    // The offending client inserts a carrier paragraph that holds a nested
    // paragraph: the whole update is refused and the carrier never reaches
    // the live document. A later update of the carrier's text (built on the
    // client's own state) resolves against missing history.
    const offending = diffFrom(trial.live, (client) => {
      const fragment = client.getXmlFragment("default")
      const carrier = new Y.XmlElement("paragraph")
      carrier.insert(0, [new Y.XmlText("carrier")])
      const nested = new Y.XmlElement("paragraph")
      nested.insert(0, [new Y.XmlText("nested")])
      carrier.insert(0, [nested])
      fragment.insert(fragment.length, [carrier])
    })
    expect(send(trial, offending)).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    // The offending client's later update references the refused carrier by
    // id (the carrier is in its base vector, not in the update bytes): the
    // trial resolves against missing history.
    const client = new Y.Doc()
    try {
      Y.applyUpdate(client, Y.encodeStateAsUpdate(trial.live))
      const fragment = client.getXmlFragment("default")
      const carrier = new Y.XmlElement("paragraph")
      carrier.insert(0, [new Y.XmlText("carrier")])
      fragment.insert(fragment.length, [carrier])
      const vector = Y.encodeStateVector(client)
      const text = carrier.get(0) as Y.XmlText
      text.insert(text.length, " inside")
      const inside = Y.encodeStateAsUpdate(client, vector)
      expect(send(trial, inside)).toEqual({ allowed: false, reason: "pending" })
    } finally {
      client.destroy()
    }
    expect(fragmentText(trial.live)).not.toContain("carrier")
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("refusals keep the shadow at the live state size (60 cycles of 400KB)", () => {
  const trial = trialRoom()
  try {
    const liveSize0 = Y.encodeStateAsUpdate(trial.live).byteLength
    // Sixty refusal cycles: each attempt inserts a 400KB paragraph nested
    // in a paragraph. Every attempt is refused and the shadow is rebuilt.
    for (let cycle = 0; cycle < 60; cycle++) {
      const attack = diffFrom(trial.live, (client) => {
        const paragraph = client.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        const nested = new Y.XmlElement("paragraph")
        nested.insert(0, [new Y.XmlText("b".repeat(400_000))])
        paragraph.insert(0, [nested])
      })
      expect(send(trial, attack)).toMatchObject({
        allowed: false,
        reason: "invalid",
      })
    }
    expect(fragmentText(trial.live)).toBe("<paragraph>base</paragraph>")
    // And sixty accepted insert/delete cycles of the same payload: the
    // shadow mirrors the live document and garbage collection frees the
    // deleted bytes, so neither document grows.
    for (let cycle = 0; cycle < 60; cycle++) {
      const insert = diffFrom(trial.live, (client) => {
        const paragraph = client.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        paragraph.insert(paragraph.length, [new Y.XmlText("z".repeat(400_000))])
      })
      expect(send(trial, insert)).toMatchObject({ allowed: true })
      const remove = diffFrom(trial.live, (client) => {
        const paragraph = client.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        const text = paragraph.get(paragraph.length - 1) as Y.XmlText
        if (text.toString().length === 400_000) text.delete(0, 400_000)
      })
      expect(send(trial, remove)).toMatchObject({ allowed: true })
    }
    const liveSize = Y.encodeStateAsUpdate(trial.live).byteLength
    const shadowSize = Y.encodeStateAsUpdate(trial.shadow).byteLength
    // Deleting a text span leaves an empty text item behind (Yjs semantics),
    // so the live state may hold a few dozen small empty items; it never
    // holds the deleted payload.
    expect(liveSize).toBeLessThanOrEqual(liveSize0 + 10_000)
    // The old design retained the trial bytes behind an undo manager
    // (megabytes per cycle); the rebuilt shadow stays at the live size.
    expect(shadowSize).toBeLessThanOrEqual(liveSize + 10_000)
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

function manyParagraphLive(count: number): Y.Doc {
  const live = new Y.Doc()
  const fragment = live.getXmlFragment("default")
  fragment.insert(
    0,
    Array.from({ length: count }, (_, i) => {
      const paragraph = new Y.XmlElement("paragraph")
      paragraph.insert(0, [new Y.XmlText(`p${i % 10}`)])
      return paragraph
    }),
  )
  live.getMap("cinzel").set("generation", "lineage")
  return live
}

test("tiny updates on a 20k-paragraph document check only the touched nodes", () => {
  const live = manyParagraphLive(20_000)
  const fullChecks = vi.spyOn(collabContent, "collabFragmentIsValid")
  // A keystroke must not copy the 20k top-level entries either: the new
  // top-level items come from the fragment's own event.
  const listCopies = vi.spyOn(Y.XmlFragment.prototype, "toArray")
  try {
    const shadow = collabShadow(live)
    const shadowFragment = shadow.getXmlFragment("default")
    listCopies.mockClear()
    // Only the checks are timed: each diffFrom encodes the whole document.
    let elapsedMs = 0
    for (let i = 0; i < 30; i++) {
      const update = diffFrom(live, (client) => {
        const paragraph = client.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        const text = paragraph.get(0) as Y.XmlText
        text.insert(text.length, "k")
      })
      const startedAt = performance.now()
      const verdict = inspectShadowUpdate(shadow, update)
      elapsedMs += performance.now() - startedAt
      expect(verdict).toMatchObject({ allowed: true })
      // The hub applies the accepted update to the live document and the
      // mirror carries it to the shadow; the shadow stays equal to live.
      Y.applyUpdate(live, update, "client")
      Y.applyUpdate(shadow, update)
    }
    expect(elapsedMs).toBeLessThan(10_000)
    expect(fullChecks).not.toHaveBeenCalled()
    expect(
      listCopies.mock.contexts.filter((self) => self === shadowFragment),
    ).toHaveLength(0)
    shadow.destroy()
  } finally {
    live.destroy()
    fullChecks.mockRestore()
    listCopies.mockRestore()
  }
}, 60_000)

test("a large structural update stays incremental: no full check runs", () => {
  const live = manyParagraphLive(100)
  const fullChecks = vi.spyOn(collabContent, "collabFragmentIsValid")
  try {
    const shadow = collabShadow(live)
    // 250 top-level insertions in one update: the touched count is well
    // above the old 200-node ceiling, and the check still costs the touched
    // nodes only — the fragment is never re-converted.
    const update = diffFrom(live, (client) => {
      const fragment = client.getXmlFragment("default")
      fragment.insert(
        fragment.length,
        Array.from({ length: 250 }, (_, i) => {
          const paragraph = new Y.XmlElement("paragraph")
          paragraph.insert(0, [new Y.XmlText(`n${i}`)])
          return paragraph
        }),
      )
    })
    expect(inspectShadowUpdate(shadow, update)).toMatchObject({ allowed: true })
    expect(fullChecks).not.toHaveBeenCalled()
    shadow.destroy()
  } finally {
    live.destroy()
    fullChecks.mockRestore()
  }
})

// A bulletList > listItem > paragraph chain per level: levels n give a
// maximum depth of 2n+1 (n=31 → 63 stays inside COLLAB_MAX_DEPTH, n=32 → 65
// does not), the same shape the incremental depth gate (F6) refuses.
function deepList(levels: number, doc: Y.Doc): void {
  const top = new Y.XmlElement("bulletList")
  let list = top
  for (let d = 0; d < levels; d++) {
    const li = new Y.XmlElement("listItem")
    const p = new Y.XmlElement("paragraph")
    p.insert(0, [new Y.XmlText(`d${d}`)])
    li.insert(0, [p])
    list.insert(0, [li])
    if (d < levels - 1) {
      const next = new Y.XmlElement("bulletList")
      li.insert(1, [next])
      list = next
    }
  }
  doc.getXmlFragment("default").insert(1, [top])
}

// Encodes a full cached state holding the seeded base paragraph plus the
// poison of one case. The cache gate (validCollabCache) admits a state
// whole, without the per-update trial, so a state that decodes and applies
// fine but is invalid as a state must be refused here — each case below
// isolates one rule the whole-state check enforces.
test("a cached state that is invalid as a state is refused whole", () => {
  const poisonState = (mutate: (doc: Y.Doc) => void): Uint8Array => {
    const doc = new Y.Doc()
    try {
      const paragraph = new Y.XmlElement("paragraph")
      paragraph.insert(0, [new Y.XmlText("base")])
      doc.getXmlFragment("default").insert(0, [paragraph])
      doc.getMap("cinzel").set("generation", "lineage")
      mutate(doc)
      return Y.encodeStateAsUpdate(doc)
    } finally {
      doc.destroy()
    }
  }

  const cases: [string, Uint8Array][] = [
    [
      "a __proto__ element attribute",
      poisonState((doc) => {
        const paragraph = doc.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        paragraph.setAttribute("__proto__", "evil")
      }),
    ],
    [
      "a __proto__ text format",
      poisonState((doc) => {
        const paragraph = doc.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        const text = paragraph.get(0) as Y.XmlText
        // An object literal cannot create a "__proto__" own key (the
        // literal syntax is the prototype setter), so the attribute is
        // defined the way a decoded ContentFormat struct carries it.
        const attrs: Record<string, unknown> = {}
        Object.defineProperty(attrs, "__proto__", {
          value: "evil",
          enumerable: true,
        })
        text.format(0, text.length, attrs)
      }),
    ],
    ["a depth-65 list chain", poisonState((doc) => deepList(32, doc))],
    [
      "a table-refused attribute value (heading level 2^27)",
      poisonState((doc) => {
        const heading = new Y.XmlElement("heading")
        // A string level is not a value the incremental path admits for the
        // heading's level attribute (a number in the table), so the
        // whole-state check refuses the state.
        heading.setAttribute("level", String(2 ** 27))
        heading.insert(0, [new Y.XmlText("deep")])
        doc.getXmlFragment("default").insert(1, [heading])
      }),
    ],
    [
      "a foreign share root",
      poisonState((doc) => {
        doc.getMap("evil").set("x", "y")
      }),
    ],
    [
      "an out-of-schema node type",
      poisonState((doc) => {
        doc
          .getXmlFragment("default")
          .insert(1, [new Y.XmlElement("notARealNode")])
      }),
    ],
    [
      "extra metadata beyond the generation",
      poisonState((doc) => {
        doc.getMap("cinzel").set("extra", "x")
      }),
    ],
    [
      "a wrong generation",
      poisonState((doc) => {
        doc.getMap("cinzel").set("generation", "other")
      }),
    ],
    [
      "a state that needs missing history (pending structs)",
      (() => {
        const doc = new Y.Doc()
        try {
          const fragment = doc.getXmlFragment("default")
          const first = new Y.XmlElement("paragraph")
          first.insert(0, [new Y.XmlText("first")])
          fragment.insert(0, [first])
          doc.getMap("cinzel").set("generation", "lineage")
          // The first paragraph stays in the base vector, so the encoded
          // update names it only through the pending leftStart of the
          // second paragraph.
          const vector = Y.encodeStateVector(doc)
          const second = new Y.XmlElement("paragraph")
          second.insert(0, [new Y.XmlText("later")])
          fragment.insert(1, [second])
          return Y.encodeStateAsUpdate(doc, vector)
        } finally {
          doc.destroy()
        }
      })(),
    ],
  ]
  for (const [name, state] of cases) {
    expect(validCollabCache(state, "lineage"), name).toBe(false)
  }
  // A table-refused value on a document that is otherwise fine stays
  // refused: the whole-state check walks every element, not only the ones
  // the projection touched.
  const boundary = poisonState((doc) => deepList(31, doc))
  expect(validCollabCache(boundary, "lineage")).toBe(true)
})

test("mention deltas follow the live counts through deletions, moves and id changes", () => {
  const userA = "11111111-1111-4111-8111-111111111111"
  const userB = "22222222-2222-4222-8222-222222222222"
  const seed = collabContent.markdownToCollabState(
    `base [@User](mention:${userA})\n\nTail`,
  )
  if (!seed.ok) throw new Error("seed")
  const live = new Y.Doc()
  Y.applyUpdate(live, seed.update)
  const first = (doc: Y.Doc) =>
    doc.getXmlFragment("default").get(0) as Y.XmlElement
  const newMention = (id: string) => {
    const element = new Y.XmlElement("mention")
    element.setAttribute("id", id)
    element.setAttribute("label", "User")
    return element
  }
  const mentionAt = (paragraph: Y.XmlElement) =>
    paragraph
      .toArray()
      .findIndex(
        (child) =>
          child instanceof Y.XmlElement && child.nodeName === "mention",
      )
  const positive = (counts: Map<string, number>) =>
    [...counts].filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b))
  const counts = collabContent.collabMentionCounts(live)
  const step = (name: string, mutate: (doc: Y.Doc) => void) => {
    const update = diffFrom(live, (client) =>
      client.transact(() => mutate(client)),
    )
    const shadow = collabShadow(live)
    try {
      const verdict = inspectShadowUpdate(shadow, update)
      expect(verdict.allowed, name).toBe(true)
      for (const [id, n] of verdict.mentions ?? [])
        counts.set(id, (counts.get(id) ?? 0) + n)
      Y.applyUpdate(live, update)
      expect(positive(counts), name).toEqual(
        positive(collabContent.collabMentionCounts(live)),
      )
    } finally {
      shadow.destroy()
    }
  }
  try {
    step("label only", (doc) => {
      const paragraph = first(doc)
      ;(paragraph.get(mentionAt(paragraph)) as Y.XmlElement).setAttribute(
        "label",
        "Renamed",
      )
    })
    step("id change", (doc) => {
      const paragraph = first(doc)
      ;(paragraph.get(mentionAt(paragraph)) as Y.XmlElement).setAttribute(
        "id",
        userB,
      )
    })
    // A deleted paragraph's children and attributes are already marked
    // deleted when the trial observes it: the delta reads the pre-state.
    step("delete the paragraph holding the mention", (doc) =>
      doc.getXmlFragment("default").delete(0, 1),
    )
    step("add two mentions", (doc) =>
      first(doc).insert(first(doc).length, [
        newMention(userA),
        newMention(userA),
      ]),
    )
    step("move by clone and delete", (doc) => {
      const paragraph = first(doc)
      const at = mentionAt(paragraph)
      const clone = (paragraph.get(at) as Y.XmlElement).clone()
      paragraph.delete(at, 1)
      paragraph.insert(paragraph.length, [clone])
    })
    step("id change then delete", (doc) => {
      const paragraph = first(doc)
      const at = mentionAt(paragraph)
      ;(paragraph.get(at) as Y.XmlElement).setAttribute("id", userB)
      paragraph.delete(at, 1)
    })
    step("insert then delete in one transaction", (doc) => {
      const paragraph = first(doc)
      paragraph.insert(paragraph.length, [newMention(userB)])
      paragraph.delete(paragraph.length - 1, 1)
    })
    step(
      "replace the first paragraph with a new one holding a mention",
      (doc) => {
        const block = new Y.XmlElement("paragraph")
        block.insert(0, [new Y.XmlText("fresh "), newMention(userB)])
        doc.getXmlFragment("default").insert(1, [block])
        doc.getXmlFragment("default").delete(0, 1)
      },
    )
  } finally {
    live.destroy()
  }
})

test("an undecodable cached state answers false instead of throwing a decode error", () => {
  // A truncated cache (a single byte) cannot be decoded: the gate's
  // "__proto__" scan decodes the state, so the scan runs inside the same try
  // that catches the decode failure. The gate answers false (the room
  // reseeds from the Markdown) instead of letting the error escape as a
  // refusal of the open itself.
  expect(validCollabCache(new Uint8Array([255]), "lineage")).toBe(false)
})
