// DJA-515 S2 — the hub validation's limits (security findings F1, F2, F6).
// These tests pin the contract the hub must hold:
// - F1: an update touching every text of one parent costs one sequence scan
//   of that parent, and touching one text in each of 20,000 paragraphs
//   stays linear (the ceilings are the umbrella);
// - F2: a declared attribute value the hub's table (content.ts) does not
//   admit is refused at every entry point (inserted subtree, existing
//   element, touched text's marks); the live state is untouched and every
//   accepted state still stores;
// - F6: nesting deeper than 64 elements is refused — built one level per
//   update or inserted whole — and a seed deeper than the limit stays in
//   normal mode.
import { getSchema, type JSONContent } from "@tiptap/core"
import { ContentMatch } from "@tiptap/pm/model"
import {
  updateYFragment,
  yDocToProsemirrorJSON,
  yXmlFragmentToProseMirrorRootNode,
} from "@tiptap/y-tiptap"
import { expect, test } from "vitest"
import * as Y from "yjs"
import { richEditorContentExtensions } from "@/components/ui/rich-editor/content-extensions"
import { wallClockBudget } from "@/server/test/wall-clock"
import { collabShadow, inspectShadowUpdate } from "./budget"
import {
  collabFragmentIsValid,
  collabStateToMarkdown,
  markdownToCollabState,
  maxDocDepth,
} from "./content"

// Must stay in sync with COLLAB_MAX_DEPTH in content.ts.
const MAX_DEPTH = 64

interface Room {
  live: Y.Doc
  shadow: Y.Doc
}

// The hub's shadow contract: the shadow mirrors the live document, a trial
// is validated with inspectShadowUpdate, and a refusal rebuilds the shadow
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
// state, as the hub's does) and measures the full validation and the store
// of that exact state afterwards.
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
  const allowed = verdict.allowed
  if (!allowed) {
    // The hub's refusal path: rebuild the shadow from the live state.
    const old = r.shadow
    r.shadow = collabShadow(r.live)
    old.destroy()
  }
  return { verdict, allowed, full, store }
}

function change(r: Room, mutate: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(r.live))
  const vector = Y.encodeStateVector(doc)
  mutate(doc)
  const update = Y.encodeStateAsUpdate(doc, vector)
  doc.destroy()
  return update
}

const frag = (doc: Y.Doc): Y.XmlFragment => doc.getXmlFragment("default")

// yjs types attribute values as strings; the hostile cases set values
// deliberately outside that band, so the element type is widened.
type AttrElement = Y.XmlElement<Record<string, any>>

const block = (doc: Y.Doc, i = 0): AttrElement => {
  const node = frag(doc).get(i)
  if (!(node instanceof Y.XmlElement)) throw new Error("missing element")
  return node
}

function firstTextAnywhere(doc: Y.Doc): Y.XmlText {
  const stack: unknown[] = [...frag(doc).toArray()]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node instanceof Y.XmlText) return node
    if (node instanceof Y.XmlElement)
      for (const child of node.toArray()) stack.push(child)
  }
  throw new Error("no text")
}

function firstElementOfType(doc: Y.Doc, name: string): AttrElement | null {
  const stack: unknown[] = [...frag(doc).toArray()]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (!(node instanceof Y.XmlElement)) continue
    if (node.nodeName === name) return node
    for (const child of node.toArray())
      if (child instanceof Y.XmlElement) stack.push(child)
  }
  return null
}

function liveStores(doc: Y.Doc): boolean {
  try {
    collabStateToMarkdown(Y.encodeStateAsUpdate(doc))
    return true
  } catch {
    return false
  }
}

const TABLE = "base\n\n| h1 | h2 |\n| --- | --- |\n| a | b |"
const MENTION = "base\n\nx [@Dj](mention:12345678-1234-1234-1234-123456789abc)"

// The table's Yjs shape is table > tableRow > tableCell (row 0 is the
// header row: tableHeader cells; row 1 holds tableCell).
const cellOf = (doc: Y.Doc, row: number, col: number): AttrElement => {
  const r = block(doc, 1).get(row)
  if (!(r instanceof Y.XmlElement)) throw new Error("missing row")
  const c = r.get(col)
  if (!(c instanceof Y.XmlElement)) throw new Error("missing cell")
  return c
}

const taskOf = (doc: Y.Doc): AttrElement => {
  const t = block(doc, 1).get(0)
  if (!(t instanceof Y.XmlElement)) throw new Error("missing task")
  return t
}

const mentionOf = (doc: Y.Doc): AttrElement => {
  const m = firstElementOfType(doc, "mention")
  if (!m) throw new Error("missing mention")
  return m
}

// ---------------------------------------------------------------------------
// F1 — the per-update cost is linear in the touched texts.

// Reads of `YEvent.path` during `run`. A deep observer that walks every
// earlier sibling per event (the F1 regression) reads it once per event,
// ~32,000 times here; today's check reads it none. It is the CI proof of
// that half of F1, where the wall-clock bounds are five times larger.
function countEventPathReads<T>(run: () => T): { result: T; reads: number } {
  const descriptor = Object.getOwnPropertyDescriptor(Y.YEvent.prototype, "path")
  const get = descriptor?.get
  if (!descriptor || !get) throw new Error("YEvent.path getter not found")
  let reads = 0
  Object.defineProperty(Y.YEvent.prototype, "path", {
    ...descriptor,
    get(this: Y.YEvent<Y.AbstractType<unknown>>) {
      reads += 1
      return get.call(this)
    },
  })
  try {
    const result = run()
    return { result, reads }
  } finally {
    Object.defineProperty(Y.YEvent.prototype, "path", descriptor)
  }
}

test("touching every text of one 16,000-text parent costs one sequence scan (F1)", () => {
  const live = new Y.Doc()
  const paragraph = new Y.XmlElement("paragraph")
  for (let i = 0; i < 16_000; i++)
    paragraph.insert(paragraph.length, [new Y.XmlText("a")])
  frag(live).insert(0, [paragraph])
  live.getMap("cinzel").set("generation", "g1")

  const client = new Y.Doc()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(live))
  for (const child of (frag(client).get(0) as Y.XmlElement).toArray())
    (child as Y.XmlText).insert(1, "b")
  const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(live))

  // Children scanned by the content-expression matcher: one pass over
  // the paragraph is 16,000 matchType calls; one pass per touched text
  // would be 16,000 x 16,000.
  const original = ContentMatch.prototype.matchType
  let scanned = 0
  ContentMatch.prototype.matchType = function (
    this: ContentMatch,
    ...args: Parameters<typeof original>
  ) {
    scanned += 1
    return original.apply(this, args)
  }
  const shadow = collabShadow(live)
  try {
    const startedAt = performance.now()
    const { result: verdict, reads } = countEventPathReads(() =>
      inspectShadowUpdate(shadow, update),
    )
    const elapsedMs = performance.now() - startedAt
    expect(verdict).toMatchObject({ allowed: true })
    expect(scanned).toBeLessThanOrEqual(16_000 + 10_000)
    expect(reads).toBe(0)
    expect(elapsedMs).toBeLessThan(wallClockBudget(200))
  } finally {
    ContentMatch.prototype.matchType = original
    shadow.destroy()
    client.destroy()
    live.destroy()
  }
})

// The per-event deep observer this guards against took ~1 s on a laptop
// (today's check: 50–100 ms) and reads `YEvent.path` once per event; the
// read count is the CI proof, where the time bound is 1.5 s.
test("touching one text in each of 20,000 paragraphs reads no event path and stays under 300 ms, 1.5 s on CI (F1)", () => {
  const live = new Y.Doc()
  const fragment = frag(live)
  for (let i = 0; i < 20_000; i++) {
    const p = new Y.XmlElement("paragraph")
    p.insert(0, [new Y.XmlText(`line ${i}`)])
    fragment.insert(fragment.length, [p])
  }
  live.getMap("cinzel").set("generation", "g1")

  const client = new Y.Doc()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(live))
  for (const el of frag(client).toArray()) {
    if (!(el instanceof Y.XmlElement)) continue
    const text = el.get(0)
    if (!(text instanceof Y.XmlText)) continue
    text.insert(text.length, "x")
  }
  const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(live))

  const shadow = collabShadow(live)
  try {
    const startedAt = performance.now()
    const { result: verdict, reads } = countEventPathReads(() =>
      inspectShadowUpdate(shadow, update),
    )
    const elapsedMs = performance.now() - startedAt
    expect(verdict).toMatchObject({ allowed: true })
    expect(reads).toBe(0)
    expect(elapsedMs).toBeLessThan(wallClockBudget(300))
  } finally {
    shadow.destroy()
    client.destroy()
    live.destroy()
  }
}, 60_000)

// ---------------------------------------------------------------------------
// F2 — the hub's table of declared attribute values.

const hostileElementChanges: Array<{
  name: string
  seed: string
  apply: (doc: Y.Doc) => void
}> = [
  {
    name: "heading.level=-1",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", -1),
  },
  {
    name: "heading.level=Infinity",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", Number.POSITIVE_INFINITY),
  },
  {
    name: "heading.level=1e8",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", 1e8),
  },
  {
    name: "heading.level=abc",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", "abc"),
  },
  {
    name: "heading.level=4",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", 4),
  },
  {
    name: "orderedList.start=object",
    seed: "base\n\n1. one",
    apply: (d) => block(d, 1).setAttribute("start", { evil: 1 }),
  },
  {
    name: "orderedList.start=-5",
    seed: "base\n\n1. one",
    apply: (d) => block(d, 1).setAttribute("start", -5),
  },
  {
    name: "orderedList.type=33",
    seed: "base\n\n1. one",
    apply: (d) => block(d, 1).setAttribute("type", "z".repeat(33)),
  },
  {
    name: "codeBlock.language=fence",
    seed: "base\n\n```plain\ncode\n```",
    apply: (d) => block(d, 1).setAttribute("language", "```\nx"),
  },
  {
    name: "codeBlock.language=backtick",
    seed: "base\n\n```plain\ncode\n```",
    apply: (d) => block(d, 1).setAttribute("language", "c`sharp"),
  },
  {
    name: "taskItem.checked=string",
    seed: "base\n\n- [x] done",
    apply: (d) => taskOf(d).setAttribute("checked", "yes"),
  },
  {
    name: "tableCell.colspan=5e6",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("colspan", 5_000_000),
  },
  {
    name: "tableCell.rowspan=0",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("rowspan", 0),
  },
  {
    name: "tableCell.align=up",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("align", "up"),
  },
  {
    name: "tableCell.colwidth=string",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("colwidth", "wide"),
  },
  {
    name: "mention.id=65",
    seed: MENTION,
    apply: (d) => mentionOf(d).setAttribute("id", "y".repeat(65)),
  },
  {
    name: "mention.id=object",
    seed: MENTION,
    apply: (d) => mentionOf(d).setAttribute("id", { evil: 1 }),
  },
  {
    name: "mention.label=201",
    seed: MENTION,
    apply: (d) => mentionOf(d).setAttribute("label", "y".repeat(201)),
  },
]

const hostileInserts: Array<{
  name: string
  seed: string
  apply: (doc: Y.Doc) => void
}> = [
  {
    name: "insert heading.level=-1",
    seed: "base",
    apply: (d) => {
      const h = new Y.XmlElement("heading")
      h.setAttribute("level", -1 as never)
      h.insert(0, [new Y.XmlText("h")])
      frag(d).insert(1, [h])
    },
  },
  {
    name: "insert codeBlock.language=fence",
    seed: "base",
    apply: (d) => {
      const c = new Y.XmlElement("codeBlock")
      c.setAttribute("language", "```\nx")
      c.insert(0, [new Y.XmlText("x")])
      frag(d).insert(1, [c])
    },
  },
  {
    name: "insert orderedList.start=1e12",
    seed: "base",
    apply: (d) => {
      const ol = new Y.XmlElement("orderedList")
      ol.setAttribute("start", 1e12 as never)
      const li = new Y.XmlElement("listItem")
      const p = new Y.XmlElement("paragraph")
      p.insert(0, [new Y.XmlText("one")])
      li.insert(0, [p])
      ol.insert(0, [li])
      frag(d).insert(1, [ol])
    },
  },
  {
    name: "insert text with hostile link mark",
    seed: "base",
    apply: (d) => {
      const p = new Y.XmlElement("paragraph")
      const t = new Y.XmlText("hello")
      t.format(0, 5, { link: { href: "javascript:alert(1)" } })
      p.insert(0, [t])
      frag(d).insert(1, [p])
    },
  },
]

const hostileMarks: Array<{ name: string; apply: (doc: Y.Doc) => void }> = [
  {
    name: "link.href=newline",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/\n\nx" },
      }),
  },
  {
    name: "link.href=javascript",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "javascript:alert(1)" },
      }),
  },
  {
    name: "link.href=space",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example /x" },
      }),
  },
  {
    name: "link.href=trailing-space",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/x " },
      }),
  },
  {
    name: "link.target=201",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/x", target: "z".repeat(201) },
      }),
  },
  {
    name: "link.rel=control",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/x", rel: "no\u0000pener" },
      }),
  },
]

test("hostile declared attribute values are refused at every entry (F2)", () => {
  for (const c of hostileElementChanges) {
    const r = room(c.seed)
    const t = trial(r, change(r, c.apply))
    expect(t.verdict, c.name).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    expect(liveStores(r.live), c.name).toBe(true)
    // The refusal rebuilt the shadow from the live state: an honest edit
    // still works against it.
    const honest = trial(
      r,
      change(r, (d) => {
        const text = firstTextAnywhere(d)
        text.insert(text.length, " y")
      }),
    )
    expect(honest.allowed, `${c.name}: rebuilt shadow`).toBe(true)
    r.live.destroy()
    r.shadow.destroy()
  }
  for (const c of hostileInserts) {
    const r = room(c.seed)
    const t = trial(r, change(r, c.apply))
    expect(t.verdict, c.name).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    expect(liveStores(r.live), c.name).toBe(true)
    r.live.destroy()
    r.shadow.destroy()
  }
  for (const c of hostileMarks) {
    const r = room("hello world")
    const t = trial(r, change(r, c.apply))
    expect(t.verdict, c.name).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    expect(liveStores(r.live), c.name).toBe(true)
    r.live.destroy()
    r.shadow.destroy()
  }
})

const legalElementChanges: Array<{
  name: string
  seed: string
  apply: (doc: Y.Doc) => void
}> = [
  {
    name: "heading.level=2",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", 2),
  },
  {
    name: "heading.level=3",
    seed: "# title",
    apply: (d) => block(d, 0).setAttribute("level", 3),
  },
  {
    name: "orderedList.start=0",
    seed: "base\n\n1. one",
    apply: (d) => block(d, 1).setAttribute("start", 0),
  },
  {
    name: "orderedList.start=999999999",
    seed: "base\n\n1. one",
    apply: (d) => block(d, 1).setAttribute("start", 999_999_999),
  },
  {
    name: "orderedList.type=i",
    seed: "base\n\n1. one",
    apply: (d) => block(d, 1).setAttribute("type", "i"),
  },
  {
    name: "codeBlock.language=c++",
    seed: "base\n\n```plain\ncode\n```",
    apply: (d) => block(d, 1).setAttribute("language", "c++"),
  },
  {
    name: "codeBlock.language=space (as the import keeps it)",
    seed: "base\n\n```plain\ncode\n```",
    apply: (d) => block(d, 1).setAttribute("language", "c sharp"),
  },
  {
    name: "codeBlock.language=objective-c",
    seed: "base\n\n```plain\ncode\n```",
    apply: (d) => block(d, 1).setAttribute("language", "objective-c"),
  },
  {
    name: "codeBlock.language=delete",
    seed: "base\n\n```plain\ncode\n```",
    apply: (d) => block(d, 1).removeAttribute("language"),
  },
  {
    name: "taskItem.checked=false",
    seed: "base\n\n- [x] done",
    apply: (d) => taskOf(d).setAttribute("checked", false),
  },
  {
    name: "tableCell.colspan=2",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("colspan", 2),
  },
  {
    name: "tableCell.align=center",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("align", "center"),
  },
  {
    name: "tableCell.colwidth=[0,10000]",
    seed: TABLE,
    apply: (d) => cellOf(d, 1, 0).setAttribute("colwidth", [0, 10_000]),
  },
  {
    name: "mention.id=uuid",
    seed: MENTION,
    apply: (d) =>
      mentionOf(d).setAttribute("id", "ffffffff-ffff-ffff-ffff-ffffffffffff"),
  },
  {
    name: "mention.label=200",
    seed: MENTION,
    apply: (d) => mentionOf(d).setAttribute("label", "x".repeat(200)),
  },
]

const legalMarks: Array<{ name: string; apply: (doc: Y.Doc) => void }> = [
  {
    name: "link.href=balanced parentheses (serialized as %29)",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://en.wikipedia.org/wiki/Function_(mathematics)" },
      }),
  },
  {
    name: "link.href=https",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/y" },
      }),
  },
  {
    name: "link.target=new",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/y", target: "new" },
      }),
  },
  {
    name: "link.rel=noreferrer",
    apply: (d) =>
      firstTextAnywhere(d).format(0, 4, {
        link: { href: "https://a.example/y", rel: "noreferrer" },
      }),
  },
]

test("values the table admits keep working (F2 control)", () => {
  for (const c of legalElementChanges) {
    const r = room(c.seed)
    const t = trial(r, change(r, c.apply))
    expect(t.allowed, c.name).toBe(true)
    expect(t.full, c.name).toBe(true)
    expect(t.store, c.name).toBe("ok")
    r.live.destroy()
    r.shadow.destroy()
  }
  for (const c of legalMarks) {
    const r = room("hello world")
    const t = trial(r, change(r, c.apply))
    expect(t.allowed, c.name).toBe(true)
    expect(t.full, c.name).toBe(true)
    expect(t.store, c.name).toBe("ok")
    r.live.destroy()
    r.shadow.destroy()
  }
})

test("every accepted state stores without exception (F2, fixed seed)", () => {
  // A deterministic stream over a document that carries every node kind
  // with declared attributes: honest keystrokes, legal attribute writes,
  // hostile attribute writes (cycled so every hostile value is hit) and
  // hostile link marks. Contract: every accepted state passes
  // collabStateToMarkdown without exception and full validation; every
  // refusal leaves the live state intact.
  let s = 20_261_101
  const random = () => {
    s = (s * 48_271) % 214_748_364_7
    return s / 214_748_364_7
  }
  const r = room(
    "# Title\n\nIntro **bold** [link](https://a.example/x)\n\nx [@Dj](mention:12345678-1234-1234-1234-123456789abc)\n\n- item\n- [x] done\n\n1. one\n2. two\n\n```plain\ncode\n```\n\n| h1 | h2 |\n| --- | --- |\n| a | b |",
  )
  const hostileByTarget: Array<(doc: Y.Doc, i: number) => () => void> = [
    (d, i) => {
      const el = firstElementOfType(d, "heading")
      if (!el) throw new Error("missing heading")
      const value = [-1, 4, 1e8, "abc"][i % 4]
      return () => el.setAttribute("level", value)
    },
    (d, i) => {
      const el = firstElementOfType(d, "orderedList")
      if (!el) throw new Error("missing orderedList")
      const value = [{ evil: 1 }, -5, 1e12, "abc"][i % 4]
      return () => el.setAttribute("start", value)
    },
    (d, i) => {
      const el = firstElementOfType(d, "codeBlock")
      if (!el) throw new Error("missing codeBlock")
      const value = ["```\nx", "c++ extra", "y".repeat(80), "``"][i % 4]
      return () => el.setAttribute("language", value)
    },
    (d) => {
      const el = firstElementOfType(d, "taskItem")
      if (!el) throw new Error("missing taskItem")
      return () => el.setAttribute("checked", "yes")
    },
    (d, i) => {
      const el = firstElementOfType(d, "tableCell")
      if (!el) throw new Error("missing tableCell")
      const value = [0, 5_000_000, "wide", [1e5]][i % 4]
      const key = ["colspan", "rowspan", "colwidth", "align"][i % 4]
      return () => el.setAttribute(key, value)
    },
    (d) => {
      const el = firstElementOfType(d, "mention")
      if (!el) throw new Error("missing mention")
      return () => el.setAttribute("id", "y".repeat(65))
    },
  ]
  const legalByTarget: Array<(doc: Y.Doc, i: number) => () => void> = [
    (d, i) => {
      const el = firstElementOfType(d, "heading")
      if (!el) throw new Error("missing heading")
      const value = [2, 3][i % 2]
      return () => el.setAttribute("level", value)
    },
    (d, i) => {
      const el = firstElementOfType(d, "orderedList")
      if (!el) throw new Error("missing orderedList")
      const value = [1, 7][i % 2]
      return () => el.setAttribute("start", value)
    },
    (d) => {
      const el = firstElementOfType(d, "codeBlock")
      if (!el) throw new Error("missing codeBlock")
      return () => el.setAttribute("language", "cpp")
    },
    (d) => {
      const el = firstElementOfType(d, "taskItem")
      if (!el) throw new Error("missing taskItem")
      return () => el.setAttribute("checked", true)
    },
    (d) => {
      const el = firstElementOfType(d, "tableCell")
      if (!el) throw new Error("missing tableCell")
      return () => el.setAttribute("colspan", 1)
    },
  ]
  const hostileHrefs = [
    "https://a.example/\n\nx",
    "javascript:alert(1)",
    "https://a.example /x",
  ]
  let accepted = 0
  let refused = 0
  for (let i = 0; i < 128; i++) {
    const kind = Math.floor(random() * 4)
    const build =
      kind === 0
        ? (doc: Y.Doc) => {
            const text = firstTextAnywhere(doc)
            const at = Math.floor(random() * (text.length + 1))
            text.insert(at, ["a", " b", "c "][i % 3])
          }
        : kind === 1
          ? (doc: Y.Doc) => {
              legalByTarget[i % legalByTarget.length](doc, i)()
            }
          : kind === 2
            ? (doc: Y.Doc) => {
                hostileByTarget[i % hostileByTarget.length](doc, i)()
              }
            : (doc: Y.Doc) => {
                const text = firstTextAnywhere(doc)
                text.format(0, Math.max(1, Math.min(text.length, 3)), {
                  link: { href: hostileHrefs[i % hostileHrefs.length] },
                })
              }
    const update = change(r, build)
    const t = trial(r, update)
    if (t.allowed) {
      accepted += 1
      expect(t.full, `step ${i} (kind ${kind})`).toBe(true)
      expect(t.store, `step ${i} (kind ${kind})`).toBe("ok")
      Y.applyUpdate(r.live, update, "client")
    } else {
      refused += 1
      expect(t.verdict, `step ${i} (kind ${kind})`).toMatchObject({
        allowed: false,
        reason: "invalid",
      })
      expect(liveStores(r.live), `step ${i} (kind ${kind})`).toBe(true)
    }
  }
  expect(accepted).toBeGreaterThan(0)
  expect(refused).toBeGreaterThan(0)
  r.live.destroy()
  r.shadow.destroy()
})

// ---------------------------------------------------------------------------
// F6 — the depth limit.

test("level-by-level nesting is refused at the depth limit (F6)", () => {
  const r = room("base")
  const w = new Y.Doc()
  Y.applyUpdate(w, Y.encodeStateAsUpdate(r.live))
  // bulletList(1) > listItem(2) > paragraph(3); the loop adds
  // bulletList > listItem > paragraph one level per update, so after
  // level d the maximum depth is 2d+3.
  const top = new Y.XmlElement("bulletList")
  const li0 = new Y.XmlElement("listItem")
  const p0 = new Y.XmlElement("paragraph")
  p0.insert(0, [new Y.XmlText("d0")])
  li0.insert(0, [p0])
  top.insert(0, [li0])
  w.getXmlFragment("default").insert(1, [top])
  let update = Y.encodeStateAsUpdate(w, Y.encodeStateVector(r.live))
  const first = trial(r, update)
  expect(first.allowed).toBe(true)
  Y.applyUpdate(r.live, update, "client")
  let current = li0
  let refusedAt = -1
  for (let d = 1; d <= 40; d++) {
    const list = new Y.XmlElement("bulletList")
    const li = new Y.XmlElement("listItem")
    const p = new Y.XmlElement("paragraph")
    p.insert(0, [new Y.XmlText(`d${d}`)])
    li.insert(0, [p])
    list.insert(0, [li])
    current.insert(current.length, [list])
    update = Y.encodeStateAsUpdate(w, Y.encodeStateVector(r.live))
    const verdict = inspectShadowUpdate(r.shadow, update)
    if (!verdict.allowed) {
      refusedAt = d
      break
    }
    Y.applyUpdate(r.live, update, "client")
    current = li
    // Every accepted state still passes full validation and stores.
    if (d % 10 === 0) {
      expect(collabFragmentIsValid(r.live), `depth ${2 * d + 3}`).toBe(true)
      expect(liveStores(r.live), `depth ${2 * d + 3}`).toBe(true)
    }
  }
  // The first depth past MAX_DEPTH (2d+3 > 64) is d=31; the level below
  // (63 elements) is accepted.
  expect(refusedAt).toBe(31)
  expect(liveStores(r.live)).toBe(true)
  r.live.destroy()
  r.shadow.destroy()
  w.destroy()
})

function nestedList(levels: number, doc: Y.Doc): void {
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

test("a deep inserted subtree is refused whole (F6)", () => {
  // levels n insert a subtree whose maximum depth is 2n+1: n=31 (63)
  // stays inside MAX_DEPTH, n=32 (65) does not.
  const r = room("base")
  const t = trial(
    r,
    change(r, (d) => nestedList(32, d)),
  )
  expect(t.verdict).toMatchObject({ allowed: false, reason: "invalid" })
  expect(liveStores(r.live)).toBe(true)
  const r2 = room("base")
  const ok = trial(
    r2,
    change(r2, (d) => nestedList(31, d)),
  )
  expect(ok.allowed).toBe(true)
  expect(ok.full).toBe(true)
  expect(ok.store).toBe("ok")
  r.live.destroy()
  r.shadow.destroy()
  r2.live.destroy()
  r2.shadow.destroy()
})

test("a seed deeper than the limit stays in normal mode (F6)", () => {
  // The depth gate is the predicate markdownToCollabState applies right
  // after the normalized doc is built: a doc deeper than MAX_DEPTH
  // answers `unrepresentable`, so the hub keeps the text in normal mode
  // (ADR 0006, decision 6). The renderer's parser flattens deep nested
  // lists and blockquotes (a 40-level list imports at depth 3), so today
  // no markdown reaches the gate; the predicate is pinned against the
  // real schema, and the deepest markdown the renderer still produces
  // stays admitted.
  const deepList = (lists: number): JSONContent => {
    let node: JSONContent = {
      type: "paragraph",
      content: [{ type: "text", text: "x" }],
    }
    for (let i = 0; i < lists; i++) {
      node = { type: "listItem", content: [node] }
      if (i < lists - 1) node = { type: "bulletList", content: [node] }
    }
    return { type: "bulletList", content: [node] }
  }
  const docSchema = getSchema(richEditorContentExtensions())
  // lists n: 2n+1 elements below the doc root.
  expect(
    maxDocDepth(
      docSchema.nodeFromJSON({ type: "doc", content: [deepList(31)] }),
    ),
  ).toBe(63)
  expect(
    maxDocDepth(
      docSchema.nodeFromJSON({ type: "doc", content: [deepList(32)] }),
    ),
  ).toBe(65)
  expect(
    maxDocDepth(
      docSchema.nodeFromJSON({ type: "doc", content: [deepList(32)] }),
    ) > MAX_DEPTH,
  ).toBe(true)
  const nested = (n: number) =>
    Array.from({ length: n }, (_, i) => "  ".repeat(i) + `- d${i}`).join("\n")
  const seed = markdownToCollabState(nested(40))
  expect(seed.ok).toBe(true)
  if (seed.ok) expect(() => collabStateToMarkdown(seed.update)).not.toThrow()
  expect(MAX_DEPTH).toBe(64)
})

// ---------------------------------------------------------------------------
// G1 — the "__proto__" key. It sets the prototype of the object Yjs builds
// for `getAttributes` (element attributes) and `toDelta` (text formats)
// instead of creating an own property, so the hub's own-property reads never
// meet it, while the projection and the client read inherited ones. The
// trial refuses the update before the attribute table, at every entry: an
// element attribute (the item's parentSub) and a text format (a ContentFormat
// struct's key — y-xml's class is bundled into yjs, so it is matched by
// shape, not instanceof).

const protoCases: Array<{
  name: string
  seed: string
  apply: (doc: Y.Doc) => void
}> = [
  {
    name: "insert heading with __proto__.level=2e7",
    seed: "base",
    apply: (d) => {
      const h = new Y.XmlElement("heading")
      h.setAttribute("x", 1 as never)
      h.setAttribute("__proto__", { level: 20_000_000 } as never)
      h.insert(0, [new Y.XmlText("h")])
      frag(d).insert(1, [h])
    },
  },
  {
    name: "insert heading with __proto__.level=-1",
    seed: "base",
    apply: (d) => {
      const h = new Y.XmlElement("heading")
      h.setAttribute("x", 1 as never)
      h.setAttribute("__proto__", { level: -1 } as never)
      h.insert(0, [new Y.XmlText("h")])
      frag(d).insert(1, [h])
    },
  },
  {
    name: "codeBlock text with format __proto__",
    seed: "```\ncode here\n```",
    apply: (d) => {
      firstTextAnywhere(d).format(0, 4, JSON.parse('{"__proto__":{"bold":{}}}'))
    },
  },
  {
    name: "link text with format __proto__",
    seed: "base text",
    apply: (d) => {
      firstTextAnywhere(d).format(
        0,
        4,
        JSON.parse('{"__proto__":{"link":{"href":"https://a.example/x"}}}'),
      )
    },
  },
]

test("a __proto__ key is refused at every entry and the live state still opens (G1)", () => {
  const docSchema = getSchema(richEditorContentExtensions())
  for (const c of protoCases) {
    const r = room(c.seed)
    const t = trial(r, change(r, c.apply))
    expect(t.verdict, c.name).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    // The refusal leaves the live state intact: the client's y-tiptap
    // projection opens it without exception and it still stores.
    expect(
      () => yXmlFragmentToProseMirrorRootNode(frag(r.live), docSchema),
      c.name,
    ).not.toThrow()
    expect(liveStores(r.live), c.name).toBe(true)
    const honest = trial(
      r,
      change(r, (d) => {
        const text = firstTextAnywhere(d)
        text.insert(text.length, " ok")
      }),
    )
    expect(honest.allowed, `${c.name}: honest edit after the refusal`).toBe(
      true,
    )
    r.live.destroy()
    r.shadow.destroy()
  }
  // The attribute-change entry: an existing heading loses `level` (allowed,
  // it has a default) and gains `__proto__` in the next update.
  const r = room("# title")
  const remove = trial(
    r,
    change(r, (d) => block(d, 0).removeAttribute("level")),
  )
  expect(remove.allowed, "remove level").toBe(true)
  const proto = trial(
    r,
    change(r, (d) => {
      block(d, 0).setAttribute("x", 1 as never)
      block(d, 0).setAttribute("__proto__", { level: -1 } as never)
    }),
  )
  expect(proto.verdict, "set __proto__").toMatchObject({
    allowed: false,
    reason: "invalid",
  })
  expect(
    () => yXmlFragmentToProseMirrorRootNode(frag(r.live), docSchema),
    "live state after the refusal",
  ).not.toThrow()
  expect(liveStores(r.live), "store after the refusal").toBe(true)
  r.live.destroy()
  r.shadow.destroy()
})

// ---------------------------------------------------------------------------
// G5 — the honest editor's values. The hub's table admits what the import
// and the paste can produce (spans up to 1,000, the table's own limit), and
// a value outside the table still refuses.

test("the table admits the honest editor's spans (G5)", () => {
  const legal = [
    {
      name: "tableCell.colspan=1000",
      apply: (d: Y.Doc) => cellOf(d, 1, 0).setAttribute("colspan", 1000),
    },
    {
      name: "tableCell.rowspan=1000",
      apply: (d: Y.Doc) => cellOf(d, 1, 0).setAttribute("rowspan", 1000),
    },
    {
      name: "tableHeader.colspan=1000",
      apply: (d: Y.Doc) => cellOf(d, 0, 0).setAttribute("colspan", 1000),
    },
    {
      name: "tableHeader.rowspan=1000",
      apply: (d: Y.Doc) => cellOf(d, 0, 0).setAttribute("rowspan", 1000),
    },
    {
      name: "orderedList.start=999999999",
      apply: (d: Y.Doc) => block(d, 1).setAttribute("start", 999_999_999),
    },
    {
      name: "tableCell.colwidth=1000 items",
      apply: (d: Y.Doc) =>
        cellOf(d, 1, 0).setAttribute(
          "colwidth",
          Array.from({ length: 1000 }, () => 5),
        ),
    },
    {
      name: "tableHeader.colwidth=1000 items",
      apply: (d: Y.Doc) =>
        cellOf(d, 0, 0).setAttribute(
          "colwidth",
          Array.from({ length: 1000 }, () => 5),
        ),
    },
  ]
  for (const c of legal) {
    const r = room(TABLE)
    const t = trial(r, change(r, c.apply))
    expect(t.verdict, c.name).toMatchObject({ allowed: true })
    expect(t.full, c.name).toBe(true)
    expect(t.store, c.name).toBe("ok")
    r.live.destroy()
    r.shadow.destroy()
  }
  const hostile = [
    {
      name: "tableCell.colspan=1001",
      apply: (d: Y.Doc) => cellOf(d, 1, 0).setAttribute("colspan", 1001),
    },
    {
      name: "tableCell.rowspan=1001",
      apply: (d: Y.Doc) => cellOf(d, 1, 0).setAttribute("rowspan", 1001),
    },
    {
      name: "tableHeader.colspan=0",
      apply: (d: Y.Doc) => cellOf(d, 0, 0).setAttribute("colspan", 0),
    },
    {
      name: "tableCell.colwidth=1001 items",
      apply: (d: Y.Doc) =>
        cellOf(d, 1, 0).setAttribute(
          "colwidth",
          Array.from({ length: 1001 }, () => 5),
        ),
    },
  ]
  for (const c of hostile) {
    const r = room(TABLE)
    const t = trial(r, change(r, c.apply))
    expect(t.verdict, c.name).toMatchObject({
      allowed: false,
      reason: "invalid",
    })
    expect(liveStores(r.live), c.name).toBe(true)
    r.live.destroy()
    r.shadow.destroy()
  }
})

// A table with more columns than the table node's span limit imports as an
// irregular table whose cell spans the whole width: the seed must stay
// collaborative, and the honest client rebuild of the block (the same update
// the editor sends on a type change) must be admitted.
const wideTable = (columns: number): string =>
  `| ${Array.from({ length: columns }, (_, i) => `h${i}`).join(" | ")} |\n| ${Array.from({ length: columns }, () => "---").join(" | ")} |\n| only |`

test("a wide irregular table opens collaborative and its honest edit is admitted (G5)", () => {
  const seed = markdownToCollabState(wideTable(120))
  expect(seed.ok).toBe(true)
  if (!seed.ok) return
  const seeded = new Y.Doc()
  Y.applyUpdate(seeded, seed.update)
  const schema = getSchema(richEditorContentExtensions())
  const doc = schema.nodeFromJSON(yDocToProsemirrorJSON(seeded, "default"))
  const r = room("base")
  const t = trial(
    r,
    change(r, (d) =>
      updateYFragment(d, frag(d), doc, {
        mapping: new Map(),
        isOMark: new Map(),
      } as never),
    ),
  )
  expect(t.verdict, "honest rebuild of the 120-column table").toMatchObject({
    allowed: true,
  })
  expect(t.full, "full validation").toBe(true)
  expect(t.store, "store").toBe("ok")
  r.live.destroy()
  r.shadow.destroy()
  seeded.destroy()
})

test("a table wider than the table's span limit stays in normal mode (G5)", () => {
  // 1002 columns: the import builds a cell with colspan 1002, outside the
  // table's own limit, so the seed answers unrepresentable and the hub keeps
  // the text in normal mode (base and CONFLICT, ADR 0006 decision 6).
  const seed = markdownToCollabState(wideTable(1002))
  expect(seed).toEqual({ ok: false, reason: "unrepresentable" })
})
