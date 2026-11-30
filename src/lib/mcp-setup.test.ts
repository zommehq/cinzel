import { describe, expect, test } from "vitest"
import {
  MCP_CLIENTS,
  MCP_CREDENTIAL_MARKER,
  type McpClientKind,
  mcpClientSnippet,
  mcpEndpointUrl,
  normalizeInstanceOrigin,
} from "./mcp-setup"
import {
  MCP_TOOLSET_NAMES,
  parseToolsets,
  toolIdsForToolsets,
} from "./mcp-toolsets"

const origin = "https://cinzel.example.test"
const clientKinds = MCP_CLIENTS.map((client) => client.kind)
/** The marker reference as a client reads it; the marker itself is pinned below. */
const markerRef = `Bearer \${${MCP_CREDENTIAL_MARKER}}`

/** A snippet the builder refused is a test failure, not a `JSON.parse(null)`. */
function buildSnippet(
  kind: McpClientKind,
  instance: string,
  selection: readonly string[],
): string {
  const snippet = mcpClientSnippet(kind, instance, selection)
  if (snippet === null)
    throw new Error(`builder rejected kind=${kind} origin=${instance}`)
  return snippet
}

describe("client configuration formats", () => {
  test("every client snippet parses the way the client consumes it", () => {
    const url = "https://cinzel.example.test/mcp?toolsets=issues,documents"
    expect(
      JSON.parse(buildSnippet("claude-code", origin, ["issues", "documents"])),
    ).toEqual({
      mcpServers: {
        cinzel: {
          type: "http",
          url,
          headers: { Authorization: markerRef },
        },
      },
    })
    expect(
      JSON.parse(buildSnippet("pi", origin, ["issues", "documents"])),
    ).toEqual({
      mcpServers: {
        cinzel: {
          url,
          headers: { Authorization: markerRef },
        },
      },
    })
    expect(buildSnippet("codex", origin, ["issues", "documents"])).toBe(
      [
        "[mcp_servers.cinzel]",
        `url = "${url}"`,
        'bearer_token_env_var = "CINZEL_SESSION_TOKEN"',
      ].join("\n"),
    )
  })

  test("the guide covers exactly the client formats Cinzel documents", () => {
    expect(MCP_CLIENTS.map((client) => client.kind)).toEqual([
      "claude-code",
      "codex",
      "pi",
    ])
    expect(MCP_CLIENTS.map((client) => client.file)).toEqual([
      ".mcp.json",
      ".codex/config.toml",
      ".pi/mcp.json",
    ])
  })
})

describe("the instance the guide points at", () => {
  test("the snippets carry the instance origin, never the hosted instance", () => {
    // Mutation captured: pinning the hosted origin in the builder.
    const own = "https://cinzel.internal:8443"
    for (const kind of clientKinds) {
      const snippet = buildSnippet(kind, own, ["issues"])
      expect(snippet).toContain("https://cinzel.internal:8443/mcp")
      expect(snippet).not.toContain("cinzel.app")
    }
  })

  test("a plain http(s) origin is accepted and normalized", () => {
    expect(normalizeInstanceOrigin("https://cinzel.app")).toBe(
      "https://cinzel.app",
    )
    expect(normalizeInstanceOrigin("https://CINZEL.APP:443")).toBe(
      "https://cinzel.app",
    )
    expect(normalizeInstanceOrigin("http://localhost:3000")).toBe(
      "http://localhost:3000",
    )
    expect(normalizeInstanceOrigin("https://x.test/")).toBe("https://x.test")
    // WHATWG fixes the missing slashes of a special scheme to the real origin.
    expect(normalizeInstanceOrigin("https:/x.test")).toBe("https://x.test")
  })

  test.each([
    "",
    "null",
    "x.test",
    "https://",
    "https://[",
    "//evil.test",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:pass@x.test",
    "https://x.test/a/b",
    "https://x.test?next=evil",
    "https://x.test#frag",
    "https://x.test:99999",
  ])("rejects the unusable origin %j", (raw) => {
    expect(normalizeInstanceOrigin(raw)).toBeNull()
  })

  test.each([undefined, null, 42, {}, ["https://x.test"]])(
    "rejects the non-string origin %j",
    (raw) => {
      expect(normalizeInstanceOrigin(raw)).toBeNull()
    },
  )

  test("an unusable origin yields no snippet for any client", () => {
    for (const kind of clientKinds) {
      expect(mcpClientSnippet(kind, "//evil.test", [])).toBeNull()
      expect(mcpEndpointUrl("javascript:alert(1)", [])).toBeNull()
    }
  })
})

describe("the toolset selection", () => {
  test("an empty selection keeps the parameter-less endpoint: the full catalog contract", () => {
    // Mutation captured: dropping the empty-selection branch would emit
    // `?toolsets=` (a 400) or force a selection the user never made.
    const url = mcpEndpointUrl(origin, [])
    expect(url).toBe("https://cinzel.example.test/mcp")
    if (url)
      expect(parseToolsets(new URL(url).searchParams)).toEqual({
        toolsets: undefined,
      })
    for (const kind of clientKinds) {
      const snippet = buildSnippet(kind, origin, [])
      expect(snippet).not.toContain("toolsets=")
    }
  })

  test("the selection reaches the URL in catalog order, deduplicated", () => {
    // Mutation captured: emitting the selection in click order (or keeping
    // duplicates) changes the URL the same choice produces twice.
    const url = mcpEndpointUrl(origin, [
      "documents",
      "issues",
      "core",
      "issues",
    ])
    expect(url).toBe(
      "https://cinzel.example.test/mcp?toolsets=core,issues,documents",
    )
    expect(mcpEndpointUrl(origin, ["issues", "core", "documents"])).toBe(url)
  })

  test("the URL the guide emits round-trips through the server parser", () => {
    const url = mcpEndpointUrl(origin, ["documents", "issues", "core"])
    expect(url).not.toBeNull()
    if (url)
      expect(parseToolsets(new URL(url).searchParams)).toEqual({
        toolsets: ["core", "issues", "documents"],
      })
  })

  test("the emitted selection keeps the core group and nothing else's tools", () => {
    const url = mcpEndpointUrl(origin, ["documents"])
    if (!url) throw new Error("missing url")
    const parsed = parseToolsets(new URL(url).searchParams)
    if ("error" in parsed) throw new Error("server rejected the emitted url")
    const ids = toolIdsForToolsets(parsed.toolsets ?? [])
    expect(ids.has("get_workspace")).toBe(true)
    expect(ids.has("list_artifacts")).toBe(true)
    expect(ids.has("create_project")).toBe(false)
  })

  test.each([
    ["Issues"],
    ["CORE"],
    ["core", "unknown"],
    [""],
    [" issues"],
    ["issues\t"],
    ["core,workspace"],
    ["core&toolsets=workspace"],
    ["core%2Cworkspace"],
    ["issues;workspace"],
    ["*/**"],
  ])(
    "emits nothing for a selection the server answers with 400: %j",
    (...names) => {
      // Mutation captured: echoing an unchecked selection into the URL.
      expect(mcpEndpointUrl(origin, names)).toBeNull()
      for (const kind of clientKinds)
        expect(mcpClientSnippet(kind, origin, names)).toBeNull()
    },
  )

  test("the selectable names are exactly the set the server accepts", () => {
    expect(MCP_TOOLSET_NAMES).toContain("core")
    expect(MCP_TOOLSET_NAMES).toContain("issues")
    expect(mcpEndpointUrl(origin, [...MCP_TOOLSET_NAMES])).toBe(
      `https://cinzel.example.test/mcp?toolsets=${MCP_TOOLSET_NAMES.join(",")}`,
    )
  })
})

describe("the credential marker", () => {
  test("each snippet references the documented marker exactly once and carries no credential", () => {
    expect(MCP_CREDENTIAL_MARKER).toBe("CINZEL_SESSION_TOKEN")
    for (const kind of clientKinds) {
      const snippet = buildSnippet(kind, origin, ["issues"])
      expect(snippet.split(MCP_CREDENTIAL_MARKER).length - 1).toBe(1)
      expect(snippet).not.toMatch(/sk-[A-Za-z0-9_-]/)
    }
    const json = JSON.parse(buildSnippet("pi", origin, ["issues"]))
    expect(json.mcpServers.cinzel.headers.Authorization).toBe(markerRef)
    expect(buildSnippet("codex", origin, ["issues"])).toContain(
      'bearer_token_env_var = "CINZEL_SESSION_TOKEN"',
    )
  })
})
