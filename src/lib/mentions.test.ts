import { describe, expect, test } from "vitest"
import { parseMarkdown } from "./markdown"
import {
  extractMentionUserIds,
  formatMention,
  isMentionUserId,
  mentionUserIdsMax,
} from "./mentions"

const ana = "4f6c2a1e-8b9d-4c3e-a1f2-0123456789ab"
const bia = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY"

describe("isMentionUserId", () => {
  test("accepts UUIDs and Better Auth's alphanumeric ids", () => {
    expect(isMentionUserId(ana)).toBe(true)
    expect(isMentionUserId(bia)).toBe(true)
  })

  test("refuses other characters, too short and too long", () => {
    for (const value of [
      "",
      "short",
      "has space-1234567",
      "slash/1234567890",
      "a".repeat(65),
      `${ana})`,
      "ação-1234567890",
    ]) {
      expect(isMentionUserId(value)).toBe(false)
    }
  })
})

describe("formatMention", () => {
  test("writes [@Name](mention:<id>)", () => {
    expect(formatMention({ name: "Ana Lima", userId: ana })).toBe(
      `[@Ana Lima](mention:${ana})`,
    )
  })

  test("escapes brackets and backslashes and turns line breaks into spaces", () => {
    const markdown = formatMention({ name: "A[b]\\c\r\nd\ne", userId: ana })
    expect(markdown).toBe(`[@A\\[b\\]\\\\c d e](mention:${ana})`)
    expect(parseMarkdown(markdown)).toEqual([
      {
        type: "paragraph",
        children: [{ type: "mention", label: "A[b]\\c d e", userId: ana }],
      },
    ])
  })

  test("an invalid id is refused", () => {
    expect(() => formatMention({ name: "Ana", userId: "bad id" })).toThrow()
  })
})

describe("extractMentionUserIds", () => {
  test("returns the unique ids in order of first appearance", () => {
    const source = [
      `# Hi [@Bia](mention:${bia})`,
      "",
      `- [@Ana](mention:${ana}) and **[@Bia](mention:${bia})**`,
      "",
      `> [@Ana](mention:${ana})`,
      "",
      "| a | b |",
      "| --- | --- |",
      `| [@Ana](mention:${ana}) | x |`,
    ].join("\n")
    expect(extractMentionUserIds(source)).toEqual([bia, ana])
  })

  test("ignores mentions inside code and invalid ids", () => {
    const source = [
      `\`[@Ana](mention:${ana})\``,
      "",
      "```",
      `[@Bia](mention:${bia})`,
      "```",
      "",
      "[@X](mention:not valid)",
    ].join("\n")
    expect(extractMentionUserIds(source)).toEqual([])
  })

  test("ignores a mention inside a span of two backticks holding a literal one", () => {
    expect(
      extractMentionUserIds(`\`\` literal \` [@Ana](mention:${ana}) \`\``),
    ).toEqual([])
  })

  test(`keeps at most ${mentionUserIdsMax} ids`, () => {
    const ids = Array.from(
      { length: mentionUserIdsMax + 5 },
      (_, index) => `user-${String(index).padStart(8, "0")}`,
    )
    const source = ids
      .map((userId) => formatMention({ name: "U", userId }))
      .join(" ")
    expect(extractMentionUserIds(source)).toEqual(
      ids.slice(0, mentionUserIdsMax),
    )
  })
})
