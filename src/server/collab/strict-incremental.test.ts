// Strict y-tiptap-equivalent incremental validation: the shadow trial must
// refuse exactly what the official projection and the store would refuse,
// and never re-convert the whole document on the per-update path.
import { expect, test } from "vitest"
import * as Y from "yjs"
import { collabShadow, inspectShadowUpdate } from "./budget"
import {
  collabFragmentIsValid,
  collabStateToMarkdown,
  markdownToCollabState,
} from "./content"

interface Room {
  live: Y.Doc
  shadow: Y.Doc
}

// The hub's shadow contract: the shadow mirrors the live document, a trial
// is validated with inspectShadowUpdate, an allowed update reaches the live
// document (and the mirror picks it up), and a refusal rebuilds the shadow
// from the live state.
function room(markdown = "base"): Room {
  const seed = markdownToCollabState(markdown)
  if (!seed.ok) throw new Error("seed")
  const live = new Y.Doc()
  Y.applyUpdate(live, seed.update)
  live.getMap("cinzel").set("generation", "g1")
  const r: Room = { live, shadow: collabShadow(live) }
  live.on("update", (update: Uint8Array) => Y.applyUpdate(r.shadow, update))
  return r
}

// Applies the update on the trial shadow (the shadow keeps the post-update
// state, as the hub's does) and measures the full validation of that exact
// state afterwards.
function trial(r: Room, update: Uint8Array) {
  const verdict = inspectShadowUpdate(r.shadow, update)
  const full = collabFragmentIsValid(r.shadow)
  const store: "ok" | string = (() => {
    try {
      collabStateToMarkdown(Y.encodeStateAsUpdate(r.shadow))
      return "ok"
    } catch (e) {
      return `throws:${String((e as Error).message).slice(0, 70)}`
    }
  })()
  const mentions = [...(verdict.mentions ?? new Map<string, number>())]
  const allowed = verdict.allowed
  if (!allowed) {
    // The hub's refusal path: rebuild the shadow from the live state.
    const old = r.shadow
    r.shadow = collabShadow(r.live)
    old.destroy()
  }
  return { verdict, allowed, full, store, mentions }
}

function change(r: Room, mutate: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(r.live))
  const vector = Y.encodeStateVector(doc)
  mutate(doc)
  return Y.encodeStateAsUpdate(doc, vector)
}

const frag = (doc: Y.Doc) => doc.getXmlFragment("default")
const firstParagraph = (doc: Y.Doc): Y.XmlElement => {
  const node = frag(doc).get(0)
  if (!(node instanceof Y.XmlElement)) throw new Error("missing paragraph")
  return node
}
const firstText = (doc: Y.Doc): Y.XmlText => {
  const node = firstParagraph(doc).get(0)
  if (!(node instanceof Y.XmlText)) throw new Error("missing text")
  return node
}

test("code block text formatting agrees with full validation", () => {
  const r = room("```\ncode\n```")
  const update = change(r, (doc) => {
    const block = frag(doc).get(0)
    if (!(block instanceof Y.XmlElement)) throw new Error("missing block")
    const text = block.get(0) as Y.XmlText
    text.format(0, 4, { bold: {} })
  })
  const result = trial(r, update)
  // The store throws `Invalid content for node codeBlock` on this state;
  // the incremental path must refuse it too, not only the full check.
  expect(result.allowed).toBe(false)
  expect(result.full).toBe(false)
  expect(result.mentions).toEqual([])
  expect(result.verdict).toMatchObject({ allowed: false, reason: "invalid" })
  expect(result.store).not.toBe("ok")
})

test("an embed inside a text node is refused; honest edits keep working", () => {
  const r = room("base")
  const attack = change(r, (doc) => firstText(doc).insertEmbed(1, { evil: 1 }))
  const first = trial(r, attack)
  expect(first.allowed).toBe(false)
  expect(first.full).toBe(false)
  expect(first.store).not.toBe("ok")
  // The shadow was rebuilt from the live state: the same attack replayed
  // from a fresh client integrates against the live clocks and is refused
  // again, and an honest edit is allowed.
  const replay = trial(
    r,
    change(r, (doc) => firstText(doc).insertEmbed(1, { evil: 1 })),
  )
  expect(replay.allowed).toBe(false)
  const honestUpdate = change(r, (doc) => {
    firstText(doc).insert(firstText(doc).length, " honest")
  })
  const honest = trial(r, honestUpdate)
  expect(honest).toMatchObject({ allowed: true, full: true, store: "ok" })
  Y.applyUpdate(r.live, honestUpdate, "client")
  expect(frag(r.live).toString()).toContain("base honest")
})

test("a duplicated mark through a hashed attribute name is refused", () => {
  const r = room("base text")
  const result = trial(
    r,
    change(r, (doc) => {
      firstText(doc).format(0, 4, { bold: {}, "bold--AAAAAAAA": {} })
    }),
  )
  expect(result.allowed).toBe(false)
  expect(result.full).toBe(false)
  expect(result.store).not.toBe("ok")
})

test("an empty text placed in a list is visible only once filled", () => {
  // Step 1 places an empty text node in the list. The projection maps an
  // empty text to nothing, so the state is valid and the step is allowed.
  const r = room("- item")
  const step1 = trial(
    r,
    change(r, (doc) => {
      const list = frag(doc).get(0)
      if (!(list instanceof Y.XmlElement)) throw new Error("missing list")
      list.insert(1, [new Y.XmlText()])
    }),
  )
  expect(step1).toMatchObject({ allowed: true, full: true, store: "ok" })
  Y.applyUpdate(
    r.live,
    change(r, (doc) => {
      const list = frag(doc).get(0)
      if (!(list instanceof Y.XmlElement)) throw new Error("missing list")
      list.insert(1, [new Y.XmlText()])
    }),
  )
  // Step 2 fills the empty text: now the list carries a bare text node and
  // neither the projection nor the store can represent it.
  const step2 = trial(
    r,
    change(r, (doc) => {
      const list = frag(doc).get(0)
      if (!(list instanceof Y.XmlElement)) throw new Error("missing list")
      const text = list.get(1) as Y.XmlText
      text.insert(0, "evil")
    }),
  )
  expect(step2.allowed).toBe(false)
  expect(step2.full).toBe(false)
  expect(step2.store).not.toBe("ok")
  expect(frag(r.live).toString()).not.toContain("evil")
  // Control: the same in one update is refused too.
  const r2 = room("- item")
  const one = trial(
    r2,
    change(r2, (doc) => {
      const list = frag(doc).get(0)
      if (!(list instanceof Y.XmlElement)) throw new Error("missing list")
      const text = new Y.XmlText()
      list.insert(1, [text])
      text.insert(0, "evil")
    }),
  )
  expect(one.allowed).toBe(false)
  expect(one.full).toBe(false)
})

test("hooks and foreign content are refused wherever they land", () => {
  // A hook inside an existing paragraph.
  const r = room("base")
  const hook = trial(
    r,
    change(r, (doc) => {
      firstParagraph(doc).insert(1, [new Y.XmlHook("evil") as never])
    }),
  )
  expect(hook.allowed).toBe(false)
  expect(hook.full).toBe(false)
  expect(hook.store).not.toBe("ok")
  // A JSON primitive (foreign content) in the same place.
  const r2 = room("base")
  const any = trial(
    r2,
    change(r2, (doc) => {
      firstParagraph(doc).insert(1, ["evil-any" as never])
    }),
  )
  expect(any.allowed).toBe(false)
  expect(any.full).toBe(false)
  expect(any.store).not.toBe("ok")
  // A hook inside a freshly inserted block.
  const r3 = room("base")
  const inserted = trial(
    r3,
    change(r3, (doc) => {
      const p = new Y.XmlElement("paragraph")
      p.insert(0, [new Y.XmlText("x"), new Y.XmlHook("h") as never])
      frag(doc).insert(1, [p])
    }),
  )
  expect(inserted.allowed).toBe(false)
  expect(inserted.full).toBe(false)
  expect(inserted.store).not.toBe("ok")
})

test("the incremental path keeps the refusals it always had", () => {
  // Deleting the only paragraph of a list item empties the item.
  const r = room("- item")
  const empty = trial(
    r,
    change(r, (doc) => {
      const list = frag(doc).get(0)
      if (!(list instanceof Y.XmlElement)) throw new Error("missing list")
      const item = list.get(0) as Y.XmlElement
      item.delete(0, 1)
    }),
  )
  expect(empty.allowed).toBe(false)
  expect(empty.full).toBe(false)

  // A heading level set to a string is refused by the hub's attribute
  // value table (F2): the projection and the schema carry the attribute
  // through, so the full check still passes, and the store even serializes
  // it (an out-of-range string counts as zero hashes); the table refuses
  // the value before it can reach the store, where the numeric -1 and
  // Infinity levels would make the serializer throw.
  const r2 = room("# title")
  const level = trial(
    r2,
    change(r2, (doc) => {
      firstParagraph(doc).setAttribute("level", "evil" as never)
    }),
  )
  expect(level.allowed).toBe(false)
  expect(level.full).toBe(true)
  expect(level.store).toBe("ok")

  // An unknown attribute is dropped by the projection, so both paths allow
  // it.
  const r3 = room("base")
  const attr = trial(
    r3,
    change(r3, (doc) => {
      firstParagraph(doc).setAttribute("bogus", "1")
    }),
  )
  expect(attr.allowed).toBe(true)
  expect(attr.full).toBe(true)

  // An unknown mark type is refused by both paths.
  const r4 = room("base")
  const mark = trial(
    r4,
    change(r4, (doc) => {
      firstText(doc).format(0, 2, { nosuchmark: {} })
    }),
  )
  expect(mark.allowed).toBe(false)
  expect(mark.full).toBe(false)

  // A text node at the top level is refused by both paths.
  const r5 = room("base")
  const top = trial(
    r5,
    change(r5, (doc) => {
      frag(doc).insert(1, [new Y.XmlText("top")])
    }),
  )
  expect(top.allowed).toBe(false)
  expect(top.full).toBe(false)

  // Emptying the fragment is refused by both paths.
  const r6 = room("base")
  const all = trial(
    r6,
    change(r6, (doc) => {
      frag(doc).delete(0, 1)
    }),
  )
  expect(all.allowed).toBe(false)
  expect(all.full).toBe(false)
})

// The differential contract the hub relies on: a verdict of `allowed`
// implies the full validation of the trial state. A seeded stream of
// formatting, embeds, hooks and nested insertions and deletions keeps the
// test deterministic while exercising the paths together.
test("allowed implies full validation over a seeded mixed update stream", () => {
  const seed = 20261030
  let state = seed
  const random = () => {
    state = (state * 48271) % 2147483647
    return state / 2147483647
  }
  const r = room(
    [
      "# Title",
      "Intro [@A](mention:u1) and **bold** words.",
      "- first",
      "- second",
      "```",
      "fence",
      "```",
      "Tail",
    ].join("\n\n"),
  )
  const marks = ["bold", "italic", "strikethrough", "underline", "code"]
  let allowed = 0
  let refused = 0
  const summary: Record<string, string> = {}
  for (let i = 0; i < 64; i += 1) {
    const kind = Math.floor(random() * 7)
    let name = ""
    let update: Uint8Array
    try {
      update = change(r, (doc) => {
        const fragment = frag(doc)
        const blocks = fragment
          .toArray()
          .filter((node): node is Y.XmlElement => node instanceof Y.XmlElement)
        const pick = <T>(list: T[]): T =>
          list[Math.floor(random() * list.length)]
        if (blocks.length === 0) throw new Error("empty document")
        switch (kind) {
          case 0: {
            // Formatting a random span with a legal mark.
            const text = pick(blocks).get(0)
            if (!(text instanceof Y.XmlText) || text.length === 0)
              throw new Error("no text")
            const at = Math.floor(random() * text.length)
            text.format(
              at,
              Math.min(at + 1 + Math.floor(random() * 3), text.length),
              {
                [pick(marks)]: {},
              },
            )
            name = "format"
            break
          }
          case 1: {
            // A duplicated mark through a hashed attribute name.
            const text = pick(blocks).get(0)
            if (!(text instanceof Y.XmlText) || text.length < 2)
              throw new Error("no text")
            text.format(0, 2, { bold: {}, "bold--AAAAAAAA": {} })
            name = "duplicate-mark"
            break
          }
          case 2: {
            // An embed inside a text node.
            const text = pick(blocks).get(0)
            if (!(text instanceof Y.XmlText)) throw new Error("no text")
            text.insertEmbed(Math.floor(random() * text.length), { evil: 1 })
            name = "embed"
            break
          }
          case 3: {
            // A hook or foreign JSON content in a random element or the
            // fragment.
            const target = random() < 0.5 ? pick(blocks) : fragment
            if (random() < 0.5)
              target.insert(target.length, [new Y.XmlHook("evil") as never])
            else target.insert(target.length, ["evil-any" as never])
            name = "hook-or-foreign"
            break
          }
          case 4: {
            // A new top-level paragraph, sometimes carrying a hook.
            const p = new Y.XmlElement("paragraph")
            p.insert(0, [new Y.XmlText(`n${i}`)])
            if (random() < 0.3) p.insert(1, [new Y.XmlHook("h") as never])
            fragment.insert(fragment.length, [p])
            name = "insert-block"
            break
          }
          case 5: {
            // A deletion: a span of text, or a nested element.
            if (random() < 0.5) {
              const text = pick(blocks).get(0)
              if (!(text instanceof Y.XmlText) || text.length === 0)
                throw new Error("no text")
              const at = Math.floor(random() * text.length)
              text.delete(
                at,
                1 + Math.floor(random() * Math.max(0, text.length - at - 1)),
              )
            } else {
              const element = pick(blocks)
              const children = element
                .toArray()
                .filter(
                  (node): node is Y.XmlElement =>
                    node instanceof Y.XmlElement && node.nodeName !== "mention",
                )
              if (children.length === 0) throw new Error("no children")
              element.delete(element.toArray().indexOf(pick(children)), 1)
            }
            name = "delete"
            break
          }
          default: {
            // An honest keystroke.
            const text = pick(blocks).get(0)
            if (!(text instanceof Y.XmlText)) throw new Error("no text")
            text.insert(text.length, " ")
            name = "keystroke"
          }
        }
      })
    } catch {
      // The random pick missed on this state; the next iteration covers it.
      continue
    }
    const verdict = inspectShadowUpdate(r.shadow, update)
    if (verdict.allowed) {
      // The contract: the full validation of the trial state must agree.
      expect(
        collabFragmentIsValid(r.shadow),
        `update ${i} (${name}) allowed but the full validation rejects it`,
      ).toBe(true)
      Y.applyUpdate(r.live, update, "client")
      allowed += 1
      summary[name] = (summary[name] ?? "") + "."
    } else {
      const old = r.shadow
      r.shadow = collabShadow(r.live)
      old.destroy()
      refused += 1
      summary[name] = (summary[name] ?? "") + "x"
    }
  }
  expect(allowed + refused).toBeGreaterThan(0)
  console.log(
    `strict differential: seed=${seed} allowed=${allowed} refused=${refused} ${JSON.stringify(summary)}`,
  )
})
