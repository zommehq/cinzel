import { Editor, getSchema } from "@tiptap/core"
import { MarkdownManager } from "@tiptap/markdown"
import {
  type ContentMatch,
  Mark,
  type NodeType,
  type Node as ProsemirrorNode,
} from "@tiptap/pm/model"
import { EditorState } from "@tiptap/pm/state"
import {
  prosemirrorToYDoc,
  updateYFragment,
  yDocToProsemirrorJSON,
} from "@tiptap/y-tiptap"
import * as Y from "yjs"
import {
  isAllowedEditorHref,
  richEditorContentExtensions,
} from "@/components/ui/rich-editor/content-extensions"
import { parseBlocks } from "@/lib/markdown"
import { isMentionUserId } from "@/lib/mentions"

const extensions = richEditorContentExtensions()
const schema = getSchema(extensions)
const manager = new MarkdownManager({ extensions })

/**
 * The most elements below the fragment root (a top-level block is depth 1).
 * The hub never lets an update build a tree deeper than this — incrementally,
 * one level per update, or in one shot: the renderer, the projection and the
 * store all walk the tree recursively, and a state the validation admits must
 * stay representable by all of them.
 */
export const COLLAB_MAX_DEPTH = 64

const collabIntRange = (value: unknown, min: number, max: number): boolean =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= min &&
  value <= max

/**
 * No C0 control character or DEL: written out the way the codebase already
 * writes such checks (markdown.ts), because a regex with the codes escapes
 * the lint's control-character rule.
 */
const collabNoControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

const collabCleanString = (value: unknown, max: number): boolean =>
  typeof value === "string" && value.length <= max && collabNoControl(value)

/**
 * The values the hub admits for the schema's declared attributes. The
 * projection carries a declared attribute value straight into the store's
 * document, and the schema itself never validates these values (none of
 * them declares a `validate` function), so the hub validates the value
 * wherever it enters the state: every element of an inserted subtree, every
 * attribute change of an existing element ({@link checkAttrChange}) and the
 * mark attributes of a touched text ({@link checkTextMarks}). A value the
 * table does not admit is refused before it can make the store throw or
 * break the renderer's round trip. The table covers every declared
 * attribute of the content schema; anything the table does not name is
 * admitted (the schema's own rules cover the rest).
 */
export const collabAttrValues: Record<string, (value: unknown) => boolean> = {
  "heading.level": (v) => collabIntRange(v, 1, 3),
  "orderedList.start": (v) => collabIntRange(v, 0, 999_999_999),
  // The Markdown import produces no `type` at all (the attribute stays
  // null); the HTML paste path fills it from the `<ol type>` attribute or
  // the CSS `list-style-type` mapping, which yields short standard tokens
  // ("1", "a", "A", "i", "I"). Nothing downstream renders the value (the
  // renderer's list output and the store's serializer both ignore it), so
  // the bound only keeps it from carrying untrusted bloat or controls.
  "orderedList.type": (v) =>
    v === null ||
    (typeof v === "string" && v.length <= 32 && collabNoControl(v)),
  // The fence's info string. The Markdown import keeps what the source
  // wrote (spaces included) up to 70 characters, so the hub admits the same;
  // a backtick or a line break would close or break the fence.
  "codeBlock.language": (v) =>
    v === null ||
    (typeof v === "string" &&
      v.length >= 1 &&
      v.length <= 70 &&
      collabNoControl(v) &&
      !v.includes("`")),
  "taskItem.checked": (v) => typeof v === "boolean",
  // The spans match the table's own limit: the import and the paste can
  // honestly produce a cell spanning every column of a 1,000-column table,
  // and the hub must not close the socket on the first edit of that table.
  "tableCell.colspan": (v) => collabIntRange(v, 1, 1000),
  "tableCell.rowspan": (v) => collabIntRange(v, 1, 1000),
  "tableCell.align": (v) =>
    v === null || v === "left" || v === "center" || v === "right",
  "tableCell.colwidth": (v) =>
    v === null ||
    (Array.isArray(v) &&
      v.length <= 1000 &&
      v.every((n) => collabIntRange(n, 0, 10_000))),
  "tableHeader.colspan": (v) => collabIntRange(v, 1, 1000),
  "tableHeader.rowspan": (v) => collabIntRange(v, 1, 1000),
  "tableHeader.align": (v) =>
    v === null || v === "left" || v === "center" || v === "right",
  "tableHeader.colwidth": (v) =>
    v === null ||
    (Array.isArray(v) &&
      v.length <= 1000 &&
      v.every((n) => collabIntRange(n, 0, 10_000))),
  "mention.id": (v) =>
    v === null || (typeof v === "string" && isMentionUserId(v)),
  "mention.label": (v) => collabCleanString(v, 200),
  "link.href": (v) =>
    v === null ||
    (typeof v === "string" &&
      v.length > 0 &&
      collabNoControl(v) &&
      !/\s/.test(v) &&
      isAllowedEditorHref(v)),
  "link.target": (v) =>
    v === null ||
    (typeof v === "string" &&
      v.length <= 200 &&
      collabNoControl(v) &&
      !/\s/.test(v)),
  "link.rel": (v) => collabCleanString(v, 200) || v === null,
  "link.class": (v) => collabCleanString(v, 200) || v === null,
  "link.title": (v) => collabCleanString(v, 200) || v === null,
}

/**
 * The hub's table admits the value of the declared attribute `key` of the
 * element type `typeName` (or of the mark named by it). An attribute the
 * table does not name is always admitted.
 */
export function collabAttrValueValid(
  typeName: string,
  key: string,
  value: unknown,
): boolean {
  const check = collabAttrValues[`${typeName}.${key}`]
  return check ? check(value) : true
}

type CollabSeed =
  | { ok: true; update: Uint8Array }
  | { ok: false; reason: "unrepresentable" }

// Every attribute of the imported document must hold a value the hub's
// table admits: the hub checks attributes on the nodes an update touches,
// so a value outside the table would refuse the first honest edit of that
// node and close the whole socket. The text opens in normal mode instead,
// as with the depth.
function seedAttrsAdmitted(doc: ProsemirrorNode): boolean {
  let admitted = true
  doc.descendants((node) => {
    for (const [key, value] of Object.entries(node.attrs)) {
      if (!collabAttrValueValid(node.type.name, key, value)) {
        admitted = false
        return false
      }
    }
    for (const mark of node.marks) {
      for (const [key, value] of Object.entries(mark.attrs)) {
        if (!collabAttrValueValid(mark.type.name, key, value)) {
          admitted = false
          return false
        }
      }
    }
    return admitted
  })
  return admitted
}

export function sameRendererAst(a: string, b: string): boolean {
  return JSON.stringify(parseBlocks(a)) === JSON.stringify(parseBlocks(b))
}

export function markdownToCollabState(markdown: string): CollabSeed {
  // A view is unnecessary: RendererImport handles the complete source without
  // HTML parsing, and applyTransaction runs the same normalization plugins.
  const editor = new Editor({
    content: { type: "doc", content: [{ type: "paragraph" }] },
    element: null,
    enablePasteRules: false,
    extensions: richEditorContentExtensions(),
  })
  try {
    const markdownManager = editor.markdown
    if (!markdownManager) throw new Error("Markdown extension is required")
    const imported = markdownManager.parse(markdown)
    const doc = imported.content?.length
      ? editor.schema.nodeFromJSON(imported)
      : editor.schema.topNodeType.createAndFill()
    if (!doc) return { ok: false, reason: "unrepresentable" }
    const state = EditorState.create({
      doc,
      plugins: editor.extensionManager.plugins,
      schema: editor.schema,
    })
    const normalized = state.applyTransaction(state.tr).state.doc
    normalized.check()
    if (maxDocDepth(normalized) > COLLAB_MAX_DEPTH)
      return { ok: false, reason: "unrepresentable" }
    if (!seedAttrsAdmitted(normalized))
      return { ok: false, reason: "unrepresentable" }
    if (!sameRendererAst(markdown, manager.serialize(normalized.toJSON())))
      return { ok: false, reason: "unrepresentable" }
    const ydoc = prosemirrorToYDoc(normalized, "default")
    try {
      return { ok: true, update: Y.encodeStateAsUpdate(ydoc) }
    } finally {
      ydoc.destroy()
    }
  } finally {
    editor.destroy()
  }
}

function readDocument(update: Uint8Array) {
  const ydoc = new Y.Doc()
  try {
    Y.applyUpdate(ydoc, update)
    const doc = schema.nodeFromJSON(yDocToProsemirrorJSON(ydoc, "default"))
    doc.check()
    return doc
  } finally {
    ydoc.destroy()
  }
}

export function collabStateToMarkdown(update: Uint8Array): string {
  return manager.serialize(readDocument(update).toJSON())
}

function collectMentionUserIds(
  doc: ReturnType<typeof readDocument>,
): Set<string> {
  const ids = new Set<string>()
  doc.descendants((node) => {
    if (node.type.name === "codeBlock" || node.type.name === "literalMarkdown")
      return false
    if (node.type.name === "mention" && isMentionUserId(node.attrs.id ?? ""))
      ids.add(node.attrs.id)
    return true
  })
  return ids
}

export function mentionUserIds(update: Uint8Array): Set<string> {
  return collectMentionUserIds(readDocument(update))
}

/**
 * Visit every mention element in a subtree (code fences and literal blocks
 * never count, same as the read view), collecting their user ids.
 */
function visitMentionElement(
  element: Y.XmlElement,
  excluded: boolean,
  out: Set<string>,
): void {
  const skip =
    excluded ||
    element.nodeName === "codeBlock" ||
    element.nodeName === "literalMarkdown"
  if (!skip && markNameFor(element.nodeName) === "mention") {
    const id = element.getAttributes().id
    if (typeof id === "string" && isMentionUserId(id)) out.add(id)
  }
  for (const child of element.toArray())
    if (child instanceof Y.XmlElement) visitMentionElement(child, skip, out)
}

/**
 * Read the live fragment's mentions without a ProseMirror conversion: a
 * Yjs-level scan of the element tree, used for the room seed and as the
 * fallback for a transaction the shadow trial did not see.
 */
export function liveMentionUserIds(document: Y.Doc): Set<string> {
  const out = new Set<string>()
  for (const item of document.getXmlFragment("default").toArray())
    if (item instanceof Y.XmlElement) visitMentionElement(item, false, out)
  return out
}

/**
 * The `default` fragment must still be a document valid in the content
 * schema. A client update that leaves it invalid (for example a paragraph
 * nested in another paragraph) would make every store fail; the shadow
 * check refuses it before it reaches the live document.
 */
export function collabFragmentIsValid(document: Y.Doc): boolean {
  try {
    const json = yDocToProsemirrorJSON(document, "default")
    if (!json) return false
    schema.nodeFromJSON(json).check()
    return true
  } catch {
    return false
  }
}

/**
 * Whole-state validity for a cached document: the `default` fragment must
 * project to a document the content schema admits (checked recursively,
 * as the store's re-check does), whose declared attributes all hold
 * table-admitted values, and whose depth stays under {@link COLLAB_MAX_DEPTH}.
 * The cache gate uses it: a cached state that decodes and applies fine must
 * still be a state the current rules admit, or the room reseeds from the
 * canonical Markdown (nothing is lost: the store re-checks the same rules).
 * An incremental update is validated on the nodes it touches, but a cached
 * state is admitted whole, so the whole document is checked here with the
 * same table ({@link seedAttrsAdmitted}) the incremental path uses.
 */
export function collabStateIsValid(document: Y.Doc): boolean {
  try {
    const json = yDocToProsemirrorJSON(document, "default")
    if (!json) return false
    const doc = schema.nodeFromJSON(json)
    doc.check()
    if (maxDocDepth(doc) > COLLAB_MAX_DEPTH) return false
    return seedAttrsAdmitted(doc)
  } catch {
    return false
  }
}

// Mirrors @tiptap/y-tiptap's mark naming: a Yjs text attribute becomes a
// mark whose name is the attribute minus its trailing --hash suffix.
const HASHED_MARK_NAME = /(.*)(--[a-zA-Z0-9+/=]{8})$/

function markNameFor(attrName: string): string {
  const match = HASHED_MARK_NAME.exec(attrName)
  return match ? match[1] : attrName
}

/**
 * ProseMirror text nodes for one Yjs text, mirroring y-tiptap's chunk
 * mapping (one node per delta run, per-run marks, attribute values carried
 * through untouched). Strict like the official projection's consumer: a
 * non-string `insert` (a hostile embed inside the text) cannot be
 * projected, so this throws where `Node.fromJSON` would throw ("Invalid
 * text node in JSON").
 */
export function textJson(text: Y.XmlText): Array<{
  type: "text"
  text: string
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
}> {
  return text
    .toDelta()
    .map(
      (chunk: {
        insert: string
        attributes?: Record<string, Record<string, unknown>>
      }) => {
        // The protocol accepts arbitrary embed payloads inside a text; the
        // projection admits only string runs.
        if (typeof chunk.insert !== "string")
          throw new RangeError("Invalid text node in JSON")
        const node: {
          type: "text"
          text: string
          marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
        } = { type: "text", text: chunk.insert }
        const attributes = chunk.attributes
        if (attributes)
          node.marks = Object.keys(attributes).map((attrName) => ({
            type: markNameFor(attrName),
            attrs: attributes[attrName],
          }))
        return node
      },
    )
}

/**
 * ProseMirror JSON for one element subtree, mirroring y-tiptap's official
 * projection. A child that is neither a `Y.XmlText` nor a `Y.XmlElement`
 * (a hook, or any content a hostile client opened) cannot be projected, so
 * this throws where the official projection throws ("Unexpected case").
 */
export function elementJson(element: Y.XmlElement): {
  type: string
  attrs?: Record<string, unknown>
  content?: unknown[]
} {
  const out: {
    type: string
    attrs?: Record<string, unknown>
    content?: unknown[]
  } = { type: element.nodeName }
  const attrs = element.getAttributes()
  if (Object.keys(attrs).length > 0) out.attrs = attrs
  const children = element.toArray()
  if (children.length > 0)
    out.content = children.flatMap((child): unknown[] => {
      if (child instanceof Y.XmlText) return textJson(child)
      if (child instanceof Y.XmlElement) return [elementJson(child)]
      throw new Error("Unexpected case")
    })
  return out
}

/**
 * One structural deep event of the shadow trial: the container whose child
 * list changed (the fragment or an element) plus the attribute changes of
 * an element target. The item references stay valid for the rest of the
 * synchronous window, and the mention counts of the added and deleted
 * items are captured by the caller before the trial's garbage collection
 * (it runs as soon as the trial's `applyUpdate` returns).
 */
export interface CollabStructuralEvent {
  target: Y.XmlFragment | Y.XmlElement
  added: Y.Item[]
  deleted: Y.Item[]
  keys: Array<{
    key: string
    action: "add" | "update" | "delete"
    oldValue: unknown
  }>
}

/**
 * The content-expression half of a node's `validContent`, step by step:
 * the children's types must match the expression (`matchType` per child),
 * ending in `validEnd`. An empty text node is skipped exactly like the
 * projection (its delta is empty, so it contributes no content). Runs in
 * O(children) without serializing anything: checking a twenty thousand
 * item list by type sequence costs a linear scan, not a re-projection.
 */
function matchSequence(match: ContentMatch, children: XmlType[]): boolean {
  let current = match
  for (const child of children) {
    if (child instanceof Y.XmlElement) {
      const type = schema.nodes[child.nodeName]
      if (!type) return false
      const matched = current.matchType(type)
      if (!matched) return false
      current = matched
    } else if (child instanceof Y.XmlText) {
      if (child.length === 0) continue
      const matched = current.matchType(schema.nodes.text)
      if (!matched) return false
      current = matched
    } else return false
  }
  return current.validEnd
}

/**
 * The marks half for one touched text node, strict like the store's
 * `doc.check()`: every chunk must carry only marks the schema knows (the
 * mark's attribute rules run on creation), no mark twice, and the
 * immediate parent must allow the marks (a `codeBlock` admits none).
 */
function checkTextMarks(parentType: NodeType, text: Y.XmlText): boolean {
  const chunks = textJson(text) // throws where the projection throws
  for (const chunk of chunks) {
    const marks: Mark[] = []
    // `Schema.mark` creates the mark with the given attributes: an
    // unknown type throws here, as the store's conversion would later. The
    // mark's declared attribute values are checked against the hub's table
    // first: the schema never validates them, and a hostile value would
    // reach the store otherwise.
    for (const mark of chunk.marks ?? []) {
      const attrs = mark.attrs ?? {}
      for (const [key, value] of Object.entries(attrs))
        if (!collabAttrValueValid(mark.type, key, value)) return false
      marks.push(schema.mark(mark.type, attrs))
    }
    let copy = Mark.none
    for (const mark of marks) copy = mark.addToSet(copy)
    if (!Mark.sameSet(copy, marks)) return false
    if (!parentType.allowsMarks(marks)) return false
  }
  return true
}

/**
 * The attribute half for one element attribute the trial added, updated or
 * deleted, mirroring what the projection's `create` does with the
 * post-update attributes: a declared attribute's validator must accept the
 * new value, a deleted attribute needs a default, and an undeclared key is
 * dropped by the projection, never a refusal (the store's `doc.check()`
 * sees only the declared attributes).
 */
function checkAttrChange(
  nodeType: NodeType,
  element: Y.XmlElement,
  change: CollabStructuralEvent["keys"][number],
): boolean {
  // `NodeType.attrs` exists at runtime (set from the spec's `attrs` by
  // `initAttrs`, with defaults applied) but the declarations do not expose
  // it.
  const declared =
    (
      nodeType as unknown as {
        attrs?: Record<
          string,
          { hasDefault?: boolean; validate?: (value: unknown) => unknown }
        >
      }
    ).attrs ?? {}
  const attr = declared[change.key]
  if (!attr) return true
  if (change.action === "delete") return attr.hasDefault === true
  const value = element.getAttribute(change.key)
  const validate = attr.validate
  if (typeof validate === "function") {
    try {
      validate(value)
    } catch {
      return false
    }
  }
  // The schema's own rules (above) never validate a value this schema
  // declares without a `validate` function; the hub's table does.
  return collabAttrValueValid(nodeType.name, change.key, value)
}

/**
 * The most elements of a subtree rooted at `root` below it (`root` counts
 * as 1), iterative: a hostile subtree must not recurse the validation.
 */
function maxSubtreeDepth(root: Y.XmlElement): number {
  let max = 0
  const stack: Array<[Y.XmlElement, number]> = [[root, 1]]
  while (stack.length > 0) {
    const [element, depth] = stack.pop() as [Y.XmlElement, number]
    if (depth > max) max = depth
    for (const child of element.toArray())
      if (child instanceof Y.XmlElement) stack.push([child, depth + 1])
  }
  return max
}

/**
 * The depth of `element` below the fragment root (a top-level element is
 * 1), walking up the parent chain. A chain that does not reach the
 * fragment counts as over the limit.
 */
function fragmentDepthOf(
  element: Y.XmlElement,
  fragment: Y.XmlFragment,
): number {
  let depth = 0
  let cursor: Y.AbstractType<unknown> | null =
    element as Y.AbstractType<unknown>
  for (;;) {
    if (cursor === fragment) return depth
    if (!(cursor instanceof Y.XmlElement)) return COLLAB_MAX_DEPTH + 1
    depth += 1
    const item = (cursor as { _item?: Y.Item })._item
    if (!item) return COLLAB_MAX_DEPTH + 1
    cursor = item.parent as Y.AbstractType<unknown> | null
  }
}

/**
 * Every declared attribute of the inserted element subtree must hold a
 * value the hub's table admits, and every text of the subtree must carry
 * marks whose attribute values the table admits too: the projection
 * carries an inserted subtree's attributes and marks straight into the
 * store, and the schema never validates them. Iterative, like
 * {@link maxSubtreeDepth}.
 */
function insertedSubtreeAttrsValid(root: Y.XmlElement): boolean {
  const stack: Y.XmlElement[] = [root]
  while (stack.length > 0) {
    const element = stack.pop() as Y.XmlElement
    const nodeType = schema.nodes[element.nodeName]
    if (!nodeType) return false
    for (const [key, value] of Object.entries(element.getAttributes()))
      if (!collabAttrValueValid(element.nodeName, key, value)) return false
    for (const child of element.toArray()) {
      if (child instanceof Y.XmlElement) stack.push(child)
      else if (child instanceof Y.XmlText) {
        if (!checkTextMarks(nodeType, child)) return false
      }
      // A hook (or anything else) fails the projection later; `false` here
      // is the same refusal, not a different one.
      else return false
    }
  }
  return true
}

/**
 * The most elements below the document root (a top-level block is depth
 * 1), iterative. The seed's depth gate: a doc deeper than
 * {@link COLLAB_MAX_DEPTH} answers `unrepresentable`, so the text stays in
 * normal mode on open.
 */
export function maxDocDepth(doc: ProsemirrorNode): number {
  let max = 0
  const stack: Array<[ProsemirrorNode, number]> = []
  doc.content.forEach((child) => {
    if (!child.isText) stack.push([child, 1])
  })
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [ProsemirrorNode, number]
    if (depth > max) max = depth
    node.content.forEach((child) => {
      if (!child.isText) stack.push([child, depth + 1])
    })
  }
  return max
}

/**
 * Incremental counterpart of {@link collabFragmentIsValid}, strict like the
 * official y-tiptap projection: after a trial apply, checks only what the
 * transaction touched, in O(affected nodes) work. The live state is always
 * valid, so the trial is valid exactly when its touched nodes are:
 * - every top-level item the trial inserted is a block whose subtree the
 *   projection can check, whose declared attributes hold table-admitted
 *   values, and whose depth stays under {@link COLLAB_MAX_DEPTH}; the
 *   fragment itself is never re-walked — its content is `block+`, the
 *   existing children are blocks by induction, the inserted ones were just
 *   checked, so the only failure is a deletion that empties it;
 * - every element whose child list changed still matches its own content
 *   expression by the sequence of its children's types (a linear
 *   `matchType` scan, no serialization — a structural edit of a large list
 *   costs one type scan, not a re-projection), its depth stays under the
 *   limit, and every child the trial inserted is a `Y.XmlText` or a
 *   `Y.XmlElement` (the projection throws for anything else) whose
 *   subtree, as an element, the projection can check, whose attributes
 *   hold table-admitted values and whose depth, below the target, stays
 *   under the limit;
 * - every element attribute the trial changed passes the attribute rules
 *   above, values included;
 * - every touched text node projects to string runs with marks its
 *   immediate parent allows (values included), without duplicates, and the
 *   parent's children still match the parent's content expression (a text
 *   becoming non-empty, or emptied, can change the sequence); the
 *   parent's sequence is checked once per parent, not once per touched
 *   text, because the post-transaction child sequence is a property of
 *   the parent alone.
 * Untouched targets stay valid by induction. Nothing here re-serializes a
 * container the trial did not insert, so no full conversion runs on the
 * per-update path.
 */
export function collabTrialIsValid(
  fragment: Y.XmlFragment,
  inserted: readonly unknown[],
  structural: CollabStructuralEvent[],
  touchedTexts: Y.XmlText[],
): boolean {
  try {
    for (const item of inserted) {
      if (!(item instanceof Y.XmlElement)) return false
      if (1 + maxSubtreeDepth(item) > COLLAB_MAX_DEPTH) return false
      if (!insertedSubtreeAttrsValid(item)) return false
      const node = schema.nodeFromJSON(elementJson(item))
      // ProseMirror parses the spec's groups string into `type.groups`; the
      // spec itself may carry nothing.
      const groups = (node.type as unknown as { groups?: Array<string> }).groups
      if (!(groups ?? []).includes("block")) return false
      node.check()
    }
    if (
      structural.some((event) => event.target === fragment) &&
      fragment.length === 0
    )
      return false
    // The post-transaction child sequence of one parent is a property of
    // the parent alone: a parent touched by N texts (or by both a
    // structural event and a text touch) is matched exactly once.
    const sequenceByParent = new Map<Y.XmlElement, boolean>()
    const sequenceValid = (parent: Y.XmlElement): boolean => {
      const cached = sequenceByParent.get(parent)
      if (cached !== undefined) return cached
      const nodeType = schema.nodes[parent.nodeName]
      const ok = nodeType
        ? matchSequence(nodeType.contentMatch, parent.toArray())
        : false
      sequenceByParent.set(parent, ok)
      return ok
    }
    for (const event of structural) {
      const target = event.target
      if (!(target instanceof Y.XmlElement)) continue
      const nodeType = schema.nodes[target.nodeName]
      if (!nodeType || nodeType.isText) return false
      const targetDepth = fragmentDepthOf(target, fragment)
      if (targetDepth > COLLAB_MAX_DEPTH) return false
      if (event.added.length > 0 || event.deleted.length > 0) {
        if (!sequenceValid(target)) return false
        for (const item of event.added) {
          const type = (item.content as { type?: unknown } | null)?.type
          if (type instanceof Y.XmlElement) {
            if (targetDepth + maxSubtreeDepth(type) > COLLAB_MAX_DEPTH)
              return false
            if (!insertedSubtreeAttrsValid(type)) return false
            schema.nodeFromJSON(elementJson(type)).check()
          } else if (type instanceof Y.XmlText) {
            if (!checkTextMarks(nodeType, type)) return false
          } else return false
        }
      }
      for (const change of event.keys)
        if (!checkAttrChange(nodeType, target, change)) return false
    }
    for (const text of touchedTexts) {
      const parent = text.parent
      if (!(parent instanceof Y.XmlElement)) return false
      const nodeType = schema.nodes[parent.nodeName]
      if (!nodeType) return false
      if (!sequenceValid(parent)) return false
      if (!checkTextMarks(nodeType, text)) return false
    }
    return true
  } catch {
    return false
  }
}

type XmlType = Y.XmlElement | Y.XmlText | Y.XmlHook

/** The mention ids of one element's subtree, one entry per occurrence. */
export function mentionIdsInElement(element: Y.XmlElement): string[] {
  const out: string[] = []
  const visit = (el: Y.XmlElement, excluded: boolean): void => {
    const skip =
      excluded ||
      el.nodeName === "codeBlock" ||
      el.nodeName === "literalMarkdown"
    if (!skip && markNameFor(el.nodeName) === "mention") {
      const id = el.getAttribute("id")
      if (typeof id === "string" && isMentionUserId(id)) out.push(id)
    }
    for (const child of el.toArray())
      if (child instanceof Y.XmlElement) visit(child, skip)
  }
  visit(element, false)
  return out
}

/**
 * The valid mention user ids inside one item's element subtree, read at
 * the Yjs level with the read view's rules: a `mention` element with a
 * valid `id`, never inside a code fence or a literal block, one entry per
 * occurrence. Reads the post-transaction state: use it for added items.
 */
export function mentionIdsInItem(item: Y.Item): string[] {
  const type = (item.content as { type?: unknown } | null)?.type
  if (!(type instanceof Y.XmlElement)) return []
  return mentionIdsInElement(type)
}

/**
 * The mention ids an item's element subtree held before `event`'s
 * transaction, with the same rules as {@link mentionIdsInItem}. Use it for
 * deleted items: by the time observers run, a deletion has already marked
 * the subtree's children and attributes deleted, so `toArray` and
 * `getAttribute` read the post-transaction state, which is empty. The walk
 * follows the raw item lists instead (the content is garbage collected only
 * after the observers) and keeps an item when it existed before the
 * transaction: not added by it, and not deleted before it. Cost: the
 * deleted subtree's items, never the document.
 */
export function mentionIdsBeforeTransaction(
  item: Y.Item,
  event: Pick<Y.YEvent<Y.XmlElement>, "adds" | "deletes">,
): string[] {
  const existedBefore = (struct: Y.Item) =>
    !event.adds(struct) && (!struct.deleted || event.deletes(struct))
  const idBefore = (element: Y.XmlElement): unknown => {
    let entry: Y.Item | null = element._map.get("id") ?? null
    while (entry && event.adds(entry)) entry = entry.left
    if (!entry || (entry.deleted && !event.deletes(entry))) return undefined
    const values = entry.content.getContent()
    return values[values.length - 1]
  }
  const out: string[] = []
  const visit = (el: Y.XmlElement, excluded: boolean): void => {
    const skip =
      excluded ||
      el.nodeName === "codeBlock" ||
      el.nodeName === "literalMarkdown"
    if (!skip && markNameFor(el.nodeName) === "mention") {
      const id = idBefore(el)
      if (typeof id === "string" && isMentionUserId(id)) out.push(id)
    }
    for (let child = el._start; child; child = child.right) {
      if (!existedBefore(child)) continue
      const type = (child.content as { type?: unknown } | null)?.type
      if (type instanceof Y.XmlElement) visit(type, skip)
    }
  }
  const type = (item.content as { type?: unknown } | null)?.type
  if (type instanceof Y.XmlElement) visit(type, false)
  return out
}

/**
 * One `id` attribute change of a mention that survives the update: the
 * element (with its post-update attributes) and the value it had before
 * the transaction. The id is read straight off the Yjs element, no
 * ProseMirror conversion; only `id` changes ever reach the delta.
 */
export interface CollabMentionAttrChange {
  element: Y.XmlElement
  oldValue: unknown
}

/**
 * The net change in the live mention counts (per user id) produced by one
 * accepted update: the added and deleted subtrees (counted above) plus the
 * `id` attribute transitions of the mentions that survive the update.
 * An id the update both removes and re-adds (a clone-and-delete "move")
 * nets to zero. Only non-zero entries come back.
 */
export function collabMentionDelta(
  addedIds: readonly string[],
  deletedIds: readonly string[],
  attrChanges: readonly CollabMentionAttrChange[],
): Map<string, number> {
  const delta = new Map<string, number>()
  const bump = (id: string, by: number): void => {
    delta.set(id, (delta.get(id) ?? 0) + by)
  }
  for (const id of addedIds) bump(id, 1)
  for (const id of deletedIds) bump(id, -1)
  for (const change of attrChanges) {
    if (change.element.nodeName !== "mention") continue
    const oldId =
      typeof change.oldValue === "string" && isMentionUserId(change.oldValue)
        ? change.oldValue
        : undefined
    // A deleted attribute reads back as `undefined`, an added or updated
    // one as its new value: one read covers every action.
    const id = change.element.getAttribute("id")
    const newId = typeof id === "string" && isMentionUserId(id) ? id : undefined
    if (oldId) bump(oldId, -1)
    if (newId) bump(newId, 1)
  }
  for (const [id, value] of [...delta]) if (value === 0) delta.delete(id)
  return delta
}

/**
 * The live mention counts (per user id, one entry per occurrence) read at
 * the Yjs level without a ProseMirror conversion: the seed for the room's
 * count and the rescan after an external merge. O(document) — the room
 * load and the external reconcile already pay that.
 */
export function collabMentionCounts(document: Y.Doc): Map<string, number> {
  const counts = new Map<string, number>()
  for (const child of document.getXmlFragment("default").toArray())
    if (child instanceof Y.XmlElement)
      for (const id of mentionIdsInElement(child))
        counts.set(id, (counts.get(id) ?? 0) + 1)
  return counts
}

/** Reconcile an external write while preserving the live fragment's lineage. */
export function reconcileCollabMarkdown(
  document: Y.Doc,
  markdown: string,
  origin: unknown,
): boolean {
  const seed = markdownToCollabState(markdown)
  if (!seed.ok) return false
  const doc = readDocument(seed.update)
  document.transact(() => {
    updateYFragment(document, document.getXmlFragment("default"), doc, {
      mapping: new Map(),
      isOMark: new Map(),
    })
  }, origin)
  return true
}

/**
 * Apply the persisted-to-external delta to the live replica, retaining local
 * work. Returns the reconciled baseline (the persisted-to-external state) so
 * the next external write merges from it; returning false means the text is
 * unrepresentable and the document must close. Merging the second write from
 * the old checkpoint state would re-apply the first write's delta and
 * duplicate the text.
 */
export function mergeCollabMarkdown(
  document: Y.Doc,
  checkpointState: Uint8Array,
  markdown: string,
  origin: unknown,
): Uint8Array | false {
  const baseline = new Y.Doc()
  try {
    Y.applyUpdate(baseline, checkpointState)
    const vector = Y.encodeStateVector(baseline)
    if (!reconcileCollabMarkdown(baseline, markdown, origin)) return false
    Y.applyUpdate(document, Y.encodeStateAsUpdate(baseline, vector), origin)
    return Y.encodeStateAsUpdate(baseline)
  } finally {
    baseline.destroy()
  }
}
