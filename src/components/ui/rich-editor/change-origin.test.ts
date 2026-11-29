import { Schema } from "@tiptap/pm/model"
import { EditorState, Transaction } from "@tiptap/pm/state"
import { ySyncPluginKey } from "@tiptap/y-tiptap"
import { expect, test } from "vitest"
import { collabChangeOrigin } from "./tiptap-collab"
import { neverChangeOrigin } from "./change-origin"

const schema = new Schema({
  marks: {},
  nodes: {
    doc: { content: "paragraph*", group: "block" },
    paragraph: { content: "text*", group: "block" },
    text: { group: "inline" },
  },
})

test("the default check never flags a transaction", () => {
  expect(
    neverChangeOrigin(new Transaction(EditorState.create({ schema }).doc)),
  ).toBe(false)
})

test("the collaborative check reads the meta the y-tiptap sync plugin writes", () => {
  const tr = new Transaction(EditorState.create({ schema }).doc).setMeta(
    ySyncPluginKey,
    { isChangeOrigin: true },
  )
  expect(collabChangeOrigin(tr)).toBe(true)
})

test("the collaborative check ignores ordinary transactions", () => {
  expect(
    collabChangeOrigin(new Transaction(EditorState.create({ schema }).doc)),
  ).toBe(false)
})
