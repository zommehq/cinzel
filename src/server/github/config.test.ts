import { describe, expect, it } from "vitest"
import {
  findGithubBinding,
  type GithubAppConfigInput,
  parseGithubAppConfig,
} from "./config"

/**
 * Pure parser tests: no fetch, no clock, no storage. The fixture PEM is a
 * shape marker only (this parser checks the PKCS#8 envelope, the import in
 * `app-auth.ts` proves the bytes). Hostile values use harmless placeholders
 * so any leak into a message is greppable.
 */

const PEM = "-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----"
const WORKSPACE = "0f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"
const WORKSPACE_B = "1f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"

function bindingEntry(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    workspaceId: WORKSPACE,
    installationId: 777,
    repositories: [{ id: 101, fullName: "acme/widget" }],
    ...overrides,
  }
}

function parse(bindings: unknown, env?: Partial<GithubAppConfigInput>) {
  return parseGithubAppConfig({
    GITHUB_APP_ID: "42",
    GITHUB_APP_PRIVATE_KEY: PEM,
    GITHUB_APP_BINDINGS:
      typeof bindings === "string" ? bindings : JSON.stringify(bindings),
    ...env,
  })
}

describe("parseGithubAppConfig", () => {
  it("parses a valid configuration and normalizes ids to decimal strings", () => {
    const config = parse([bindingEntry()])
    expect(config).not.toBeNull()
    expect(config?.appId).toBe("42")
    expect(config?.privateKey).toBe(PEM)
    expect(config?.bindings).toEqual([
      {
        workspaceId: WORKSPACE,
        installationId: "777",
        repositories: [{ id: "101", fullName: "acme/widget" }],
      },
    ])
  })

  it("accepts decimal-string ids and trims the outer values", () => {
    const config = parse([
      bindingEntry({
        installationId: "777",
        repositories: [{ id: "9007199254740991", fullName: "acme/widget" }],
      }),
    ])
    expect(config?.bindings[0]?.repositories[0]?.id).toBe("9007199254740991")
    const padded = parse([bindingEntry()], {
      GITHUB_APP_ID: " 42 ",
      GITHUB_APP_PRIVATE_KEY: `  ${PEM}\n`,
    })
    expect(padded?.appId).toBe("42")
    expect(padded?.privateKey).toBe(PEM)
  })

  it.each([
    ["missing app id", { GITHUB_APP_ID: undefined }],
    ["blank app id", { GITHUB_APP_ID: "  " }],
    ["missing key", { GITHUB_APP_PRIVATE_KEY: undefined }],
    ["missing bindings", { GITHUB_APP_BINDINGS: undefined }],
  ])("returns null for %s without consulting anything else", (_label, env) => {
    expect(parse([bindingEntry()], env)).toBeNull()
  })

  it("returns null for an app id that is not a positive safe decimal", () => {
    for (const id of [
      "0",
      "007",
      "-3",
      "1.5",
      "1e3",
      "abc",
      "9007199254740992",
    ]) {
      expect(parse([bindingEntry()], { GITHUB_APP_ID: id })).toBeNull()
    }
  })

  it("returns null for a private key without the PKCS#8 envelope", () => {
    for (const key of [
      "not a pem",
      "-----BEGIN PUBLIC KEY-----\nQUJD\n-----END PUBLIC KEY-----",
      "-----BEGIN PRIVATE KEY-----\nQUJD\n",
    ]) {
      expect(
        parse([bindingEntry()], { GITHUB_APP_PRIVATE_KEY: key }),
      ).toBeNull()
    }
  })

  it("accepts an empty binding list (integration on, nothing bound)", () => {
    const config = parse([])
    expect(config?.bindings).toEqual([])
  })

  it("returns null for bindings that are not a JSON array", () => {
    expect(parse("{not json")).toBeNull()
    expect(parse('{"workspaceId": "x"}')).toBeNull()
    expect(parse("null")).toBeNull()
    expect(parse('["0f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"]')).toBeNull()
  })

  it("returns null for an entry with missing, unknown or mistyped keys", () => {
    expect(parse([{ workspaceId: WORKSPACE, installationId: 1 }])).toBeNull()
    expect(parse([bindingEntry({ repositories: [], extras: true })])).toBeNull()
    expect(parse([{ ...bindingEntry(), extras: true }])).toBeNull()
    expect(parse([bindingEntry({ workspaceId: 5 })])).toBeNull()
    expect(
      parse([
        bindingEntry({ repositories: [{ id: 1, fullName: "a/b", x: 1 }] }),
      ]),
    ).toBeNull()
  })

  it("returns null for a workspace id that is not a canonical uuid", () => {
    for (const workspaceId of [
      "",
      "main",
      WORKSPACE.toUpperCase(),
      `${WORKSPACE} extra`,
    ]) {
      expect(parse([bindingEntry({ workspaceId })])).toBeNull()
    }
  })

  it.each([
    ["zero", 0],
    ["leading zero", "0777"],
    ["negative", -777],
    ["float", 7.5],
    ["exponent", "7e2"],
    ["space inside", "7 7"],
    ["unsafe", "9007199254740992"],
    ["text", "seventy-seven"],
  ])("returns null for an installation id %s", (_label, installationId) => {
    expect(parse([bindingEntry({ installationId })])).toBeNull()
  })

  it("returns null for a repository list without at least one repository", () => {
    expect(parse([bindingEntry({ repositories: [] })])).toBeNull()
    expect(parse([bindingEntry({ repositories: {} })])).toBeNull()
  })

  it("normalizes the fullName to its lowercase canonical form (F5)", () => {
    const config = parse([
      bindingEntry({
        repositories: [{ id: 101, fullName: "Acme/Schema.Tools_v2" }],
      }),
    ])
    expect(config?.bindings[0]?.repositories[0]?.fullName).toBe(
      "acme/schema.tools_v2",
    )
  })

  it("refuses two grants of one workspace that differ only by case (F5)", () => {
    expect(
      parse([
        bindingEntry({
          repositories: [
            { id: 101, fullName: "acme/widget" },
            { id: 202, fullName: "Acme/Widget" },
          ],
        }),
      ]),
    ).toBeNull()
  })

  it("allows the same repository pair in two workspaces regardless of case", () => {
    const config = parse([
      bindingEntry(),
      bindingEntry({
        workspaceId: WORKSPACE_B,
        installationId: 888,
        repositories: [{ id: 101, fullName: "ACME/WIDGET" }],
      }),
    ])
    expect(config?.bindings[1]?.repositories[0]?.fullName).toBe("acme/widget")
  })

  it("refuses an owner segment that is not a GitHub login (F5)", () => {
    for (const fullName of ["a.b/widget", "a_b/widget", "-acme/widget"]) {
      expect(
        parse([bindingEntry({ repositories: [{ id: 1, fullName }] })]),
      ).toBeNull()
    }
  })

  it("returns null for a fullName that is not a canonical owner/repo pair", () => {
    for (const fullName of [
      "",
      "nowhere",
      "a/b/c",
      "Bad Name/repo",
      "owner/re po",
      "owner/",
      "/repo",
      "./repo",
      "../repo",
      "owner/.",
      " owner/repo",
      "owner/repo ",
    ]) {
      expect(
        parse([bindingEntry({ repositories: [{ id: 1, fullName }] })]),
      ).toBeNull()
    }
  })

  it("returns null for duplicated repository ids or full names in one workspace", () => {
    expect(
      parse([
        bindingEntry({
          repositories: [
            { id: 101, fullName: "acme/one" },
            { id: 101, fullName: "acme/two" },
          ],
        }),
      ]),
    ).toBeNull()
    expect(
      parse([
        bindingEntry({
          repositories: [
            { id: 101, fullName: "acme/two" },
            { id: 202, fullName: "acme/two" },
          ],
        }),
      ]),
    ).toBeNull()
  })

  it("returns null for a workspace bound twice", () => {
    expect(
      parse([bindingEntry(), bindingEntry({ installationId: 888 })]),
    ).toBeNull()
  })

  it("returns null when one installation is shared across workspaces", () => {
    expect(
      parse([bindingEntry(), bindingEntry({ workspaceId: WORKSPACE_B })]),
    ).toBeNull()
  })

  it("keeps two workspaces with separate installations", () => {
    const config = parse([
      bindingEntry(),
      bindingEntry({
        workspaceId: WORKSPACE_B,
        installationId: 888,
        repositories: [{ id: 202, fullName: "globex/gadget" }],
      }),
    ])
    expect(config?.bindings).toHaveLength(2)
  })
})

describe("findGithubBinding", () => {
  const config = parse([
    bindingEntry(),
    bindingEntry({
      workspaceId: WORKSPACE_B,
      installationId: 888,
      repositories: [{ id: 202, fullName: "globex/gadget" }],
    }),
  ])!

  it("pairs workspace, installation and allowed repository", () => {
    expect(findGithubBinding(config, WORKSPACE, "101")).toEqual({
      installationId: "777",
      repositoryId: "101",
      fullName: "acme/widget",
    })
    expect(findGithubBinding(config, WORKSPACE_B, "202")).toEqual({
      installationId: "888",
      repositoryId: "202",
      fullName: "globex/gadget",
    })
  })

  it("refuses a repository bound to the other workspace and unknown ids", () => {
    // No wildcard concession: a repo allowed for one workspace is not
    // allowed for the other, and a repo id never borrows its pair.
    expect(findGithubBinding(config, WORKSPACE, "202")).toBeUndefined()
    expect(findGithubBinding(config, WORKSPACE_B, "101")).toBeUndefined()
    expect(
      findGithubBinding(config, "9f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d", "101"),
    ).toBeUndefined()
    expect(findGithubBinding(config, WORKSPACE, "999")).toBeUndefined()
    expect(findGithubBinding(config, WORKSPACE, "0101")).toBeUndefined()
    expect(findGithubBinding(config, "not-a-uuid", "101")).toBeUndefined()
  })
})
