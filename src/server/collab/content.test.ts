import { expect, test } from "vitest"
import { richEditorContentExtensions } from "@/components/ui/rich-editor/content-extensions"
import {
  collabStateToMarkdown,
  markdownToCollabState,
  mentionUserIds,
  sameRendererAst,
} from "./content"

test("converte conteúdo sem instalar DOM global", () => {
  expect(typeof document).toBe("undefined")
  expect(
    richEditorContentExtensions().some(
      (extension) => extension.name === "rendererImport",
    ),
  ).toBe(true)
  const source = "# Title\n\n- alpha\n- [x] beta\n\n[@User](mention:user-one)"
  const result = markdownToCollabState(source)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error("seed refused")
  expect(sameRendererAst(source, collabStateToMarkdown(result.update))).toBe(
    true,
  )
  expect(mentionUserIds(result.update)).toEqual(new Set(["user-one"]))
  expect(typeof document).toBe("undefined")
})

test.each([
  "",
  "- plain\n- [x] done\n- **`code`**",
  "**`bold`** and *`italic`*",
  "| a | b | c |\n| --- | --- | --- |\n| `x\\|y` |\n| one | two | three |",
  "<span>literal</span>\n\n![alpha](https://example.test/x)",
  "# Title\n\n[link](https://example.test)\n\n> quote\n\n---\n\nline  \nbreak",
])("preserva a AST completa: %s", (source) => {
  const result = markdownToCollabState(source)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error("seed refused")
  expect(sameRendererAst(source, collabStateToMarkdown(result.update))).toBe(
    true,
  )
})

test("coleta menções em parágrafo, lista e célula sem interpretar código", () => {
  const source = [
    "[@One](mention:user-one)",
    "- [@Two](mention:user-two)\n- [@One](mention:user-one)",
    "| h |\n| --- |\n| [@Three](mention:user-three) |",
    "`[@Code](mention:user-code)`",
    "```\n[@Fence](mention:user-fence)\n```",
  ].join("\n\n")
  const result = markdownToCollabState(source)
  if (!result.ok) throw new Error("seed refused")
  expect(mentionUserIds(result.update)).toEqual(
    new Set(["user-one", "user-two", "user-three"]),
  )
  expect(
    sameRendererAst(source, source.replace("user-two", "other-user")),
  ).toBe(false)
})
