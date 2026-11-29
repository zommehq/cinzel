/**
 * The icon rules through the real script, against a throwaway tree. The unit
 * tests of `lint-design-rules.test.ts` prove the helpers; this proves the
 * script hands them each kind of file, which a helper test cannot see: the
 * `.ts` rule once passed its unit tests while the walker skipped every `.ts`.
 */
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

const REPO = process.cwd()
const SCRIPT = join(REPO, "scripts/lint-design.ts")

let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cinzel-lint-design-"))
  mkdirSync(join(root, "src"))
  copyFileSync(join(REPO, "DESIGN.md"), join(root, "DESIGN.md"))
  copyFileSync(join(REPO, "src/styles.css"), join(root, "src/styles.css"))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Runs the script on a tree holding only this fixture, besides the contract. */
function lintFixture(name: string, source: string) {
  const file = join(root, "src", name)
  writeFileSync(file, source)
  try {
    const run = spawnSync("bun", ["--no-env-file", SCRIPT], {
      cwd: root,
      encoding: "utf8",
    })
    return {
      status: run.status,
      iconErrors: run.stdout
        .split("\n")
        .filter((line) => line.includes("[icon-size]"))
        .map((line) => line.split("\t")[2]),
    }
  } finally {
    rmSync(file)
  }
}

const icon = 'import PlusIcon from "~icons/tabler/plus"'

describe("lint-design script, icon rules", () => {
  test("passes a tree with only the contract", () => {
    expect(lintFixture("empty.tsx", "export {}\n")).toEqual({
      status: 0,
      iconErrors: [],
    })
  })

  test.each([
    [
      "an import",
      'import P from "~icons/tabler/plus?width=40"\nexport { P }\n',
    ],
    ["a re-export", 'export { default } from "~icons/tabler/plus?width=40"\n'],
    [
      "a dynamic import",
      'export const p = import("~icons/tabler/plus?h=40")\n',
    ],
  ])("reads the query of %s in a .ts file", (_kind, source) => {
    expect(lintFixture("query.ts", source)).toEqual({
      status: 1,
      iconErrors: ["src/query.ts:1"],
    })
  })

  test("passes a ?raw import in a .ts file", () => {
    const source = 'import S from "~icons/tabler/slash?raw"\nexport { S }\n'
    expect(lintFixture("raw.ts", source).status).toBe(0)
  })

  test("reads an svg-scoped size in the class strings of a .ts file", () => {
    const source = 'export const c = "[&_svg]:size-5"\n'
    expect(lintFixture("variants.ts", source)).toEqual({
      status: 1,
      iconErrors: ["src/variants.ts:1"],
    })
  })

  test("keeps the other code rules out of a .ts file", () => {
    const source = 'export const color = "#ff0000"\n'
    expect(lintFixture("color.ts", source).status).toBe(0)
  })

  test("reads a size on the tag in a .tsx file", () => {
    const source = `${icon}\nexport const el = <PlusIcon style={{ "width": 40 }} />\n`
    expect(lintFixture("tag.tsx", source)).toEqual({
      status: 1,
      iconErrors: ["src/tag.tsx:2"],
    })
  })

  test("does not take a parent sized by has-[svg] for an icon size", () => {
    const source =
      'export const el = <div className="has-[svg]:size-5"><svg /></div>\n'
    expect(lintFixture("parent.tsx", source).iconErrors).toEqual([])
  })
})
