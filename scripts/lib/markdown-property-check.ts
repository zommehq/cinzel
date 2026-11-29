import { strict as assert } from "node:assert"
import { writeSync } from "node:fs"
import fc from "fast-check"
import {
  isSafeHttpUrl,
  type MarkdownBlock,
  parseMarkdown,
} from "../../src/lib/markdown"

const GROUPS = ["termination", "window", "links"] as const
type Group = (typeof GROUPS)[number]

/** Fixed seed per group: a failure replays with the same command. */
const SEED: Record<Group, number> = {
  termination: 20261106,
  window: 20261107,
  links: 20261108,
}

/** Generated cases per group; the literal cases are extra, below. */
const NUM_RUNS: Record<Group, number> = {
  termination: 100,
  window: 40,
  links: 100,
}

const KNOWN_BLOCK_TYPES = new Set([
  "code",
  "heading",
  "hr",
  "ol",
  "paragraph",
  "quote",
  "table",
  "ul",
])

let group: Group
let seed: number
let path: string | undefined
let generatedChecks = 0
let literalChecks = 0

function options() {
  return {
    numRuns: NUM_RUNS[group],
    seed,
    ...(path === undefined ? {} : { path }),
  }
}

function checkedParse(source: string, limit?: number): MarkdownBlock[] {
  emit("parse-start", {
    function: "parseMarkdown",
    sourceLength: source.length,
    generatedChecks,
    literalChecks,
    ...(literalChecks > 0 && source.length <= 3 ? { literal: source } : {}),
  })
  const result = parseMarkdown(source, limit)
  emit("parse-end")
  return result
}

function checkedSafe(href: string): boolean {
  emit("parse-start", { function: "isSafeHttpUrl" })
  const result = isSafeHttpUrl(href)
  emit("parse-end")
  return result
}

function emit(
  marker: "start" | "parse-start" | "parse-end" | "result",
  extra: Record<string, unknown> = {},
): void {
  writeSync(1, `${JSON.stringify({ marker, group, ...extra })}\n`)
}

/**
 * Reports a property failure with the fast-check report (the seed and path
 * lines) and the reduced counterexample, then exits 1.
 */
function fail(property: string, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  const replay = /seed: (-?\d+), path: "([\d:]*)"/.exec(message)
  emit("result", {
    result: "FAIL",
    property,
    seed: replay ? Number(replay[1]) : seed,
    path: replay?.[2],
    numRuns: NUM_RUNS[group],
    generatedChecks,
    literalChecks,
    report: message,
  })
  process.exit(1)
}

/**
 * Termination invariants for hostile input: `parseMarkdown` returns
 * without throwing, yields at most one block per line of the normalized
 * input, and only known block types.
 */
function terminationOracle(source: string): void {
  const blocks = checkedParse(source)
  const lines = source.replace(/\r\n?/g, "\n").split("\n").length
  assert.ok(blocks.length <= lines, `blocks ${blocks.length} > lines ${lines}`)
  for (const block of blocks) {
    assert.ok(
      KNOWN_BLOCK_TYPES.has(block.type),
      `unknown block type ${block.type}`,
    )
  }
}

/**
 * Group 1 — termination: a hostile mix of tokens (`*`, `[`, backtick, `#`,
 * `&`, `1.`, `-`, `>`, `|`, `a` and line breaks), at most 20000 characters,
 * 100 generated cases plus the permanent literal cases (the DJA-586
 * regression `- ` and `1. `, blank/CRLF lines, a 20000-character input).
 * No new wall-clock bound: the existing scale test stays the only one.
 */
function termination(): void {
  const tokens = [
    "*",
    "[",
    "`",
    "#",
    "&",
    "1.",
    "-",
    ">",
    "|",
    "a",
    "\n",
    "\r",
  ] as const
  // Hostile mix at most 20000 characters: token array joined and cut.
  const hostile = fc
    .array(fc.constantFrom(...tokens), { maxLength: 20_000 })
    .map((parts) => parts.join("").slice(0, 20_000))
  fc.assert(
    fc.property(hostile, (source) => {
      generatedChecks += 1
      terminationOracle(source)
    }),
    options(),
  )
  // A deterministic hostile cycle of exactly 20000 characters.
  let cycle = ""
  while (cycle.length < 20_000) cycle += tokens.join("")
  cycle = cycle.slice(0, 20_000)
  const literals = ["- ", "1. ", "\r\n", "\n\n\r\n", "- \r\n", cycle]
  for (const source of literals) {
    literalChecks += 1
    terminationOracle(source)
  }
  // The permanent DJA-586 regression: a marker with no text is a
  // paragraph, never an endless loop.
  literalChecks += 1
  assert.deepEqual(checkedParse("- "), [
    { type: "paragraph", children: [{ type: "text", text: "-" }] },
  ])
  literalChecks += 1
  assert.deepEqual(checkedParse("1. "), [
    { type: "paragraph", children: [{ type: "text", text: "1." }] },
  ])
}

/**
 * Independent window oracle: a non-finite or default argument answers
 * 20000 (checked before the <= 0 rule, so it never counts as non-positive);
 * a finite non-positive one answers 0; anything else is bounded by the
 * 200000 expanded ceiling.
 */
function windowOracle(maxLength: number | undefined): number {
  if (maxLength === undefined || !Number.isFinite(maxLength)) return 20_000
  if (maxLength <= 0) return 0
  return Math.min(maxLength, 200_000)
}

/**
 * Window oracle on the exact AST: a syntax-free single ASCII paragraph of
 * 200001 to 200200 characters cut at the oracle's window is one paragraph
 * holding exactly that prefix (a plain prefix cut, never an aligned one),
 * or `[]` when the window is 0. The parser is never compared with itself.
 *
 * The paragraph text is the trimmed line (the pinned line model: the
 * DJA-586 case `- ` parses to the text `-`), so for these single-line
 * sources the expected text is the capped prefix with its cut-edge space
 * dropped when the cut lands exactly on one.
 */
function windowOracleAssert(source: string, limit: number | undefined): void {
  const window = windowOracle(limit)
  const expected: MarkdownBlock[] =
    window === 0
      ? []
      : [
          {
            type: "paragraph",
            children: [{ type: "text", text: source.slice(0, window).trim() }],
          },
        ]
  assert.deepEqual(checkedParse(source, limit), expected)
}

/**
 * Group 2 — window: a syntax-free single ASCII paragraph of 200001 to
 * 200200 characters (it really passes the cap) against finite negative,
 * zero, 1, 19999, 20000, 200000, 200001, 210000 and NaN/±Infinity/default
 * limits, plus a wide integer range past the ceiling; 40 generated cases
 * plus 14 edge literals. No string <= 600 characters is ever used, so the
 * cap is really exercised.
 */
function window(): void {
  const sourceLength = fc.integer({ min: 200_001, max: 200_200 })
  const limit = fc.oneof(
    fc.constantFrom(
      -5,
      -1,
      0,
      1,
      19_999,
      20_000,
      200_000,
      200_001,
      210_000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ),
    fc.constant(undefined),
    // This range includes values past the 200000 ceiling.
    fc.integer({ min: 0, max: 300_000 }),
  )
  fc.assert(
    fc.property(fc.tuple(sourceLength, limit), ([length, value]) => {
      generatedChecks += 1
      windowOracleAssert("a".repeat(length), value)
    }),
    options(),
  )
  const edgeLimits: Array<number | undefined> = [
    0,
    -5,
    1,
    19_999,
    20_000,
    200_000,
    200_001,
    210_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    undefined,
  ]
  const long = "a".repeat(200_001)
  for (const value of edgeLimits) {
    literalChecks += 1
    windowOracleAssert(long, value)
  }
  // The cut is a plain prefix: a mid-word limit stays mid-word.
  const wordy = "word ".repeat(40_040)
  literalChecks += 1
  windowOracleAssert(wordy, 19_999)
  literalChecks += 1
  windowOracleAssert(wordy, 200_000)
}

/**
 * Link oracle on the exact AST: a safe destination is the only link node,
 * with its trimmed href and the label as text; a refused destination with
 * simple syntax (no entities, no escapes) keeps the whole source as text.
 * The real `isSafeHttpUrl` is asserted as a result, never used as the
 * parser's oracle.
 */
function linkOracleAssert({
  source,
  href,
  label,
  expectedAccepted,
}: LinkCase): void {
  assert.equal(
    checkedSafe(href),
    expectedAccepted,
    `href ${JSON.stringify(href)}`,
  )
  const expected: MarkdownBlock[] = expectedAccepted
    ? [
        {
          type: "paragraph",
          children: [
            {
              type: "link",
              href: href.trim(),
              children: [{ type: "text", text: label }],
            },
          ],
        },
      ]
    : [{ type: "paragraph", children: [{ type: "text", text: source }] }]
  assert.deepEqual(checkedParse(source), expected)
}

interface LinkCase {
  expectedAccepted: boolean
  href: string
  label: string
  source: string
}

/**
 * Group 3 — links: 100 generated cases — NUL/1/31 inserted in the middle
 * of an http(s) href, javascript/data/mailto/vbscript destinations, and
 * simple positive http(s) links — plus 10 edge literals. The payload
 * alphabet never carries entities, escapes or brackets, so a refused
 * destination keeps its whole source as text.
 */
function links(): void {
  const wordChar = fc.constantFrom(
    "a",
    "b",
    "c",
    "d",
    "0",
    "1",
    "-",
    ".",
    "@",
    ":",
    "/",
  )
  const word = fc
    .array(wordChar, { minLength: 1, maxLength: 8 })
    .map((parts) => parts.join(""))
  const withControl = fc
    .tuple(
      fc.constantFrom("http://", "https://"),
      word,
      fc.constantFrom("\u0000", "\u0001", "\u001f"),
      word,
    )
    .map(([scheme, prefix, control, suffix]) => {
      const href = `${scheme}example.com/${prefix}${control}${suffix}`
      return {
        href,
        label: "label",
        source: `[label](${href})`,
        expectedAccepted: false,
      }
    })
  const refusedScheme = fc
    .tuple(
      fc.constantFrom("javascript:", "data:", "mailto:", "vbscript:"),
      word,
    )
    .map(([scheme, payload]) => {
      const href = `${scheme}${payload}`
      return {
        href,
        label: "label",
        source: `[label](${href})`,
        expectedAccepted: false,
      }
    })
  const positive = fc
    .tuple(fc.constantFrom("http://", "https://"), word)
    .map(([scheme, path]) => {
      const href = `${scheme}example.com/${path}`
      return {
        href,
        label: "label",
        source: `[label](${href})`,
        expectedAccepted: true,
      }
    })
  fc.assert(
    fc.property(
      fc.oneof(withControl, refusedScheme, positive),
      (link: LinkCase) => {
        generatedChecks += 1
        linkOracleAssert(link)
      },
    ),
    options(),
  )
  for (const code of [0, 1, 31]) {
    const href = `https://example.com/a${String.fromCharCode(code)}b`
    literalChecks += 1
    linkOracleAssert({
      source: `[label](${href})`,
      href,
      label: "label",
      expectedAccepted: false,
    })
  }
  for (const href of [
    "javascript:alert(1)",
    "data:text/html,abc",
    "mailto:a@b.c",
    "vbscript:msgbox(1)",
  ]) {
    literalChecks += 1
    linkOracleAssert({
      source: `[label](${href})`,
      href,
      label: "label",
      expectedAccepted: false,
    })
  }
  const accepted: LinkCase[] = [
    {
      source: "[label](https://example.com/ab)",
      href: "https://example.com/ab",
      label: "label",
      expectedAccepted: true,
    },
    {
      source: "[plano](<https://linear.app/a/doc>)",
      href: "https://linear.app/a/doc",
      label: "plano",
      expectedAccepted: true,
    },
    {
      source: "[label]( https://example.com/ab )",
      href: "https://example.com/ab",
      label: "label",
      expectedAccepted: true,
    },
  ]
  for (const link of accepted) {
    literalChecks += 1
    linkOracleAssert(link)
  }
}

function main(): void {
  const [arg, ...args] = process.argv.slice(2)
  if (!GROUPS.includes(arg as Group))
    throw new Error("unknown or missing group")
  group = arg as Group
  seed = SEED[group]
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    const value = args[i + 1]
    if (
      (flag !== "--seed" && flag !== "--path") ||
      seen.has(flag) ||
      value === undefined
    )
      throw new Error("unknown, duplicate or missing option")
    seen.add(flag)
    if (flag === "--seed") {
      if (
        !/^-?\d+$/.test(value) ||
        !Number.isSafeInteger(Number(value)) ||
        Number(value) < -2147483648 ||
        Number(value) > 2147483647
      )
        throw new Error("seed must be int32")
      seed = Number(value)
    } else {
      if (!/^\d+(?::\d+)*$/.test(value)) throw new Error("invalid path")
      path = value
    }
  }
  if (path !== undefined && !seen.has("--seed"))
    throw new Error("path requires seed")
  emit("start", { seed, path, numRuns: NUM_RUNS[group] })
  try {
    if (group === "termination") termination()
    else if (group === "window") window()
    else links()
  } catch (error) {
    fail(group, error)
  }
  emit("result", {
    result: "PASS",
    seed,
    path,
    numRuns: NUM_RUNS[group],
    generatedChecks,
    literalChecks,
  })
}

main()
