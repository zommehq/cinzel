/**
 * Contracts for the settings MCP setup guide (CIN-134). The guide shows the
 * client configuration formats Cinzel documents in
 * `docs/developers/09-mcp-toolsets.adoc`, built over the public origin of
 * the instance in use and the toolsets the user selects. The toolset names
 * come from the server's own catalog (`@/lib/mcp-toolsets`), so the guide
 * never emits a selector the server would answer with 400, and snippets
 * carry only the documented credential marker: the app never reads or
 * embeds a saved key, and key issuance stays in the Agents section, behind
 * the existing permissions.
 */
import { MCP_TOOLSET_NAMES } from "./mcp-toolsets"

/**
 * Environment variable the client reads the agent key from. Snippets
 * reference `${CINZEL_SESSION_TOKEN}`; its value is the agent key the user
 * created in the Agents section, kept outside the repository.
 */
export const MCP_CREDENTIAL_MARKER = "CINZEL_SESSION_TOKEN"

/** Path of the MCP endpoint on every Cinzel instance. */
const MCP_ENDPOINT_PATH = "/mcp"

export type McpClientKind = "claude-code" | "codex" | "pi"

export interface McpClientFormat {
  /** Stable id; the display label is the i18n copy for this client. */
  kind: McpClientKind
  /** File the client reads, as its own documentation defines it. */
  file: string
}

/** The client formats Cinzel documents, in the order the guide shows them. */
export const MCP_CLIENTS: readonly McpClientFormat[] = [
  { file: ".mcp.json", kind: "claude-code" },
  { file: ".codex/config.toml", kind: "codex" },
  { file: ".pi/mcp.json", kind: "pi" },
]

/**
 * The public origin of an instance for the snippets: an http(s) URL without
 * path, query, hash or credentials, normalized (lowercased host, default
 * port dropped). Anything else — a scheme-relative, non-http or opaque
 * value — is rejected, so no hostile input reaches a client config.
 */
export function normalizeInstanceOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (url.username !== "" || url.password !== "") return null
  if (url.pathname !== "" && url.pathname !== "/") return null
  if (url.search !== "" || url.hash !== "") return null
  if (url.hostname === "") return null
  return url.origin
}

/**
 * The selection as the URL carries it: deduplicated and in the catalog's
 * own order, so the same choice always emits the same URL. A name outside
 * the server's accepted set (case included, since the server is strict)
 * yields null instead of a URL the server would answer with 400.
 */
function canonicalToolsets(selection: readonly string[]): string[] | null {
  const wanted = new Set(selection)
  for (const name of wanted) {
    if (!MCP_TOOLSET_NAMES.includes(name)) return null
  }
  return MCP_TOOLSET_NAMES.filter((name) => wanted.has(name))
}

/**
 * The endpoint URL for an instance and a toolset selection, or null when
 * either is unusable. An empty selection keeps the selector absent, which
 * is the existing contract for the full catalog; a present selection always
 * carries `core`, added server-side, so the URL only lists what the user
 * chose.
 */
export function mcpEndpointUrl(
  origin: string,
  selection: readonly string[],
): string | null {
  const base = normalizeInstanceOrigin(origin)
  if (base === null) return null
  const names = canonicalToolsets(selection)
  if (names === null) return null
  if (names.length === 0) return `${base}${MCP_ENDPOINT_PATH}`
  return `${base}${MCP_ENDPOINT_PATH}?toolsets=${names.join(",")}`
}

/** Claude Code `.mcp.json`, as the developer docs show it. */
function claudeCodeSnippet(url: string): string {
  return `{
  "mcpServers": {
    "cinzel": {
      "type": "http",
      "url": ${JSON.stringify(url)},
      "headers": {"Authorization": "Bearer \${${MCP_CREDENTIAL_MARKER}}"}
    }
  }
}`
}

/** Codex `.codex/config.toml`, as the developer docs show it. */
function codexSnippet(url: string): string {
  return [
    "[mcp_servers.cinzel]",
    `url = ${JSON.stringify(url)}`,
    `bearer_token_env_var = ${JSON.stringify(MCP_CREDENTIAL_MARKER)}`,
  ].join("\n")
}

/** pi `.pi/mcp.json`, as the developer docs show it. */
function piSnippet(url: string): string {
  return `{
  "mcpServers": {
    "cinzel": {
      "url": ${JSON.stringify(url)},
      "headers": {"Authorization": "Bearer \${${MCP_CREDENTIAL_MARKER}}"}
    }
  }
}`
}

const clientSnippetBuilders: Record<McpClientKind, (url: string) => string> = {
  "claude-code": claudeCodeSnippet,
  codex: codexSnippet,
  pi: piSnippet,
}

/**
 * The copyable configuration for one client, or null when the origin or the
 * selection is unusable (the guide then offers no snippet to copy). The
 * builder takes no credential: the snippet references the environment
 * variable by name, never a value.
 */
export function mcpClientSnippet(
  kind: McpClientKind,
  origin: string,
  selection: readonly string[],
): string | null {
  const url = mcpEndpointUrl(origin, selection)
  if (url === null) return null
  return clientSnippetBuilders[kind](url)
}
