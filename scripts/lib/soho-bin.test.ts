import { delimiter } from "node:path"
import { describe, expect, it } from "vitest"
import { resolveSohoBin } from "./soho-bin"

const PATH_ENV = ["/usr/bin", "/opt/homebrew/bin", "/opt/local/bin"].join(
  delimiter,
)

describe("resolveSohoBin", () => {
  it("returns an env path as-is", () => {
    expect(resolveSohoBin("/usr/local/bin/soho", PATH_ENV, () => false)).toBe(
      "/usr/local/bin/soho",
    )
  })

  it("returns an env bare name as-is", () => {
    expect(resolveSohoBin("soho", PATH_ENV, () => false)).toBe("soho")
  })

  it("falls back to the first soho on PATH", () => {
    expect(resolveSohoBin(undefined, PATH_ENV, () => true)).toBe(
      "/usr/bin/soho",
    )
    expect(
      resolveSohoBin(undefined, PATH_ENV, (candidate) =>
        candidate.endsWith("/opt/homebrew/bin/soho"),
      ),
    ).toBe("/opt/homebrew/bin/soho")
  })

  it("treats an empty and a blank env as unset", () => {
    expect(resolveSohoBin("", PATH_ENV, () => true)).toBe("/usr/bin/soho")
    expect(resolveSohoBin("   ", PATH_ENV, () => true)).toBe("/usr/bin/soho")
  })

  it("returns undefined when no soho is on PATH", () => {
    expect(resolveSohoBin(undefined, PATH_ENV, () => false)).toBeUndefined()
    expect(resolveSohoBin(undefined, "", () => true)).toBeUndefined()
    expect(resolveSohoBin(undefined, undefined, () => true)).toBeUndefined()
  })

  it("skips empty PATH segments", () => {
    expect(
      resolveSohoBin(
        undefined,
        ["", "/usr/bin", ""].join(delimiter),
        (candidate) => candidate === "/usr/bin/soho",
      ),
    ).toBe("/usr/bin/soho")
  })

  it("gives the env priority over PATH", () => {
    expect(resolveSohoBin("/env/bin/soho", PATH_ENV, () => true)).toBe(
      "/env/bin/soho",
    )
    expect(resolveSohoBin("soho", PATH_ENV, () => true)).toBe("soho")
  })
})
