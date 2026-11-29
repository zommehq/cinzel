import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { MCP_TOOLS } from "../mcp-tools"
import { MCP_TOOLSETS, parseToolsets } from "./toolsets"

describe("MCP toolsets", () => {
  test("every catalog tool belongs to exactly one toolset, with no stale ids", () => {
    const ids = MCP_TOOLSETS.flatMap((item) => [...item.tools])
    expect(ids.sort()).toEqual(MCP_TOOLS.map((item) => item.id).sort())
    expect(new Set(ids).size).toBe(ids.length)
    expect(MCP_TOOLSETS.find((item) => item.name === "core")?.tools).toEqual([
      "get_workspace",
      "search_issues",
    ])
  })

  test("absent means all; whitespace and duplicates normalize without adding core", () => {
    expect(parseToolsets(new URLSearchParams())).toEqual({
      toolsets: undefined,
    })
    expect(
      parseToolsets(
        new URLSearchParams("toolsets= issues ,documents,issues,core "),
      ),
    ).toEqual({
      toolsets: ["issues", "documents", "core"],
    })
  })

  test.each([
    "",
    " ",
    "unknown",
    "Issues",
    "issues,",
    ",issues",
    "issues,,documents",
    "__proto__",
    "constructor",
    "issues%0Aforged",
    "issues&toolsets=documents",
  ])("rejects malformed selection %s", (value) => {
    expect(parseToolsets(new URLSearchParams(`toolsets=${value}`))).toEqual({
      error: true,
    })
  })

  test("developer table lists exactly the public catalog mapping", () => {
    const doc = readFileSync(
      new URL("../../../docs/developers/09-mcp-toolsets.adoc", import.meta.url),
      "utf8",
    )
    const rows = doc.split("\n").filter((line) => line.startsWith("|`"))
    expect(rows).toEqual(
      MCP_TOOLSETS.map(
        (item) =>
          `|\`${item.name}\` |${item.description} |${item.tools.map((id) => `\`${id}\``).join(", ")}`,
      ),
    )
  })
})
