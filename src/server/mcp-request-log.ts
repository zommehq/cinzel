/**
 * One log line per authenticated MCP request, so an operator can tell which
 * agent sent what: the key id and name (never its value), the JSON-RPC
 * method, the tool for `tools/call`, and the client the caller declares. On
 * 2026-10-10 two `subscriptions/listen` streams held both production slots
 * and nothing recorded which key had opened them.
 *
 * Every caller-controlled value is cut and JSON-quoted, so a name or
 * user agent with a newline cannot forge another log line. Inputs and
 * arguments are never logged.
 */

/** Bodies up to this size are parsed for the method and client; larger ones
 * (attachment chunks) are left to the SDK and logged from headers only. */
export const MCP_LOG_MAX_BODY_BYTES = 64 * 1024

const MAX_FIELD = 80
const MAX_METHODS = 5
const CLIENT_INFO_META = "io.modelcontextprotocol/clientInfo"

export interface McpRequestLogInput {
  body: unknown
  credentialId: string
  credentialName?: string | null
  headers: Headers
  requestId?: string
  toolsets?: readonly string[]
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function quoted(value: string | undefined): string {
  return value === undefined ? "-" : JSON.stringify(value.slice(0, MAX_FIELD))
}

function clientOf(message: JsonObject): string | undefined {
  const params = isObject(message.params) ? message.params : undefined
  if (!params) return undefined
  const meta = isObject(params._meta) ? params._meta : undefined
  // Protocol 2026-07-28 repeats the client on every request; 2025 sends it
  // only in `initialize`.
  const info = isObject(meta?.[CLIENT_INFO_META])
    ? meta[CLIENT_INFO_META]
    : isObject(params.clientInfo)
      ? params.clientInfo
      : undefined
  if (!isObject(info)) return undefined
  const name = text(info.name)
  if (!name) return undefined
  const version = text(info.version)
  return version ? `${name} ${version}` : name
}

function describeMessages(body: unknown) {
  const messages = (Array.isArray(body) ? body : [body]).filter(isObject)
  const methods: string[] = []
  const tools: string[] = []
  let client: string | undefined
  for (const message of messages.slice(0, MAX_METHODS)) {
    const method = text(message.method)
    if (!method) continue
    methods.push(method)
    const params = isObject(message.params) ? message.params : undefined
    const tool = method === "tools/call" ? text(params?.name) : undefined
    if (tool) tools.push(tool)
    client ??= clientOf(message)
  }
  return { client, methods, tools }
}

export function describeMcpRequest(input: McpRequestLogInput): string {
  const parsed = describeMessages(input.body)
  const headerMethod = text(input.headers.get("mcp-method"))
  const method =
    parsed.methods.length > 0 ? parsed.methods.join(",") : headerMethod
  return [
    "mcp request",
    ...(input.toolsets === undefined
      ? []
      : [`toolsets=${input.toolsets.join(",")}`]),
    `method=${quoted(method)}`,
    `tool=${quoted(parsed.tools.length > 0 ? parsed.tools.join(",") : undefined)}`,
    `key=${quoted(input.credentialId)}`,
    `name=${quoted(text(input.credentialName))}`,
    `client=${quoted(parsed.client)}`,
    `ua=${quoted(text(input.headers.get("user-agent")))}`,
    `protocol=${quoted(text(input.headers.get("mcp-protocol-version")))}`,
    `request=${quoted(text(input.requestId))}`,
  ].join(" ")
}

/**
 * Reads the JSON-RPC body from a clone, leaving `request` untouched for the
 * SDK. The clone is read at most `MCP_LOG_MAX_BODY_BYTES` deep and then
 * cancelled (a declared larger length is not read at all); a body over the
 * limit or that is not JSON yields `undefined` and the line falls back to
 * the headers.
 */
export async function peekMcpBody(request: Request): Promise<unknown> {
  if (request.method !== "POST" || !request.body) return undefined
  const declared = Number(request.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > MCP_LOG_MAX_BODY_BYTES) {
    return undefined
  }
  const reader = request.clone().body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MCP_LOG_MAX_BODY_BYTES) {
        // Not awaited: a tee branch's cancel settles only once the other
        // branch is cancelled too, and the SDK still has to read that one.
        reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
}
