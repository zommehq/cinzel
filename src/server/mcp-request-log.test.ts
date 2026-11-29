import { describe, expect, test } from "vitest"
import {
  describeMcpRequest,
  MCP_LOG_MAX_BODY_BYTES,
  peekMcpBody,
} from "./mcp-request-log"

const MODERN_META = {
  "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "3.1" },
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
}

function post(body: string, headers: Record<string, string> = {}) {
  return new Request("http://localhost/mcp", {
    body,
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
  })
}

describe("describeMcpRequest", () => {
  test("records requested toolsets and omits the field when absent", () => {
    const input = {
      body: { method: "tools/list" },
      credentialId: "key_id",
      headers: new Headers({ authorization: "Bearer never logged" }),
    }
    expect(describeMcpRequest(input)).not.toContain("toolsets=")
    const selected = describeMcpRequest({
      ...input,
      toolsets: ["issues", "documents"],
    })
    expect(selected).toContain("toolsets=issues,documents ")
    expect(selected).not.toContain("never logged")
  })

  test("names the key, method and declared client of a modern listen", () => {
    const line = describeMcpRequest({
      body: {
        id: 1,
        jsonrpc: "2.0",
        method: "subscriptions/listen",
        params: { _meta: MODERN_META },
      },
      credentialId: "key_1",
      credentialName: "[DJA] Cinzel",
      headers: new Headers({
        "mcp-protocol-version": "2026-07-28",
        "user-agent": "claude-code/3.1",
      }),
      requestId: "r-9",
    })
    expect(line).toBe(
      'mcp request method="subscriptions/listen" tool=- key="key_1" name="[DJA] Cinzel" client="claude-code 3.1" ua="claude-code/3.1" protocol="2026-07-28" request="r-9"',
    )
  })

  test("records the tool of tools/call and the 2025 initialize client", () => {
    const call = describeMcpRequest({
      body: [
        {
          id: 1,
          jsonrpc: "2.0",
          method: "initialize",
          params: { clientInfo: { name: "codex" } },
        },
        {
          id: 2,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            arguments: { secret: "never logged" },
            name: "list_issues",
          },
        },
      ],
      credentialId: "key_2",
      headers: new Headers(),
    })
    expect(call).toContain('method="initialize,tools/call"')
    expect(call).toContain('tool="list_issues"')
    expect(call).toContain('client="codex"')
    expect(call).toContain("name=- ")
    expect(call).not.toContain("never logged")
  })

  test("falls back to the mcp-method header when the body was not read", () => {
    const line = describeMcpRequest({
      body: undefined,
      credentialId: "key_3",
      headers: new Headers({ "mcp-method": "tools/list" }),
    })
    expect(line).toContain('method="tools/list"')
    expect(line).toContain("client=-")
  })

  test("a caller-controlled newline cannot forge another log line", () => {
    const line = describeMcpRequest({
      body: { jsonrpc: "2.0", method: "tools/list\nmcp request key=forged" },
      credentialId: "key_4",
      credentialName: `x\nmcp request key="forged"${"y".repeat(200)}`,
      headers: new Headers({ "user-agent": "a\tb" }),
      requestId: `r\nmcp request key="forged"${"z".repeat(500)}`,
    })
    expect(line).not.toContain("\n")
    expect(line).not.toContain("\r")
    expect(line.length).toBeLessThan(600)
  })
})

describe("peekMcpBody", () => {
  test("parses a small body and leaves the request readable", async () => {
    const request = post('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
    await expect(peekMcpBody(request)).resolves.toMatchObject({
      method: "tools/list",
    })
    await expect(request.json()).resolves.toMatchObject({ id: 1 })
  })

  test("skips bodies over the limit, declared or streamed", async () => {
    const big = JSON.stringify({ pad: "x".repeat(MCP_LOG_MAX_BODY_BYTES) })
    const declared = post(big, { "content-length": String(big.length) })
    await expect(peekMcpBody(declared)).resolves.toBeUndefined()
    const streamed = post(big)
    await expect(peekMcpBody(streamed)).resolves.toBeUndefined()
    expect((await streamed.text()).length).toBe(big.length)
  })

  test("ignores non-JSON bodies and requests without one", async () => {
    await expect(peekMcpBody(post("not json"))).resolves.toBeUndefined()
    await expect(
      peekMcpBody(new Request("http://localhost/mcp", { method: "GET" })),
    ).resolves.toBeUndefined()
  })
})
