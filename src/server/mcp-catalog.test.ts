import { createMcpHandler } from "@modelcontextprotocol/server"
import { describe, expect, test } from "vitest"
import { API_SCOPES } from "@/server/api-scopes"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { MCP_TOOLSETS } from "./mcp/toolsets"
import { createCinzelMcpServer } from "./mcp-server"
import { MCP_TOOLS, type McpActor } from "./mcp-tools"

/**
 * DJA-433: an agent that only sees `tools/list` must know what each tool does
 * and what each input property means. The checks read the catalog the server
 * publishes (the SDK's JSON Schema of each zod input), not the zod objects, so
 * a description lost in the conversion fails here too.
 */

/** Shortest description that still says something about the property. */
const MIN_PROPERTY_DESCRIPTION = 12

interface PublishedTool {
  description: string
  inputSchema: JsonSchema
  name: string
}

type JsonSchema = { [key: string]: unknown }

async function publishedTools(
  toolsets?: readonly string[],
): Promise<Map<string, PublishedTool>> {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes: [...API_SCOPES],
  }
  const handler = createMcpHandler(() =>
    createCinzelMcpServer(actor, db, undefined, { toolsets }),
  )
  const response = await handler.fetch(
    new Request("http://localhost:3000/mcp", {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      method: "POST",
    }),
  )
  const text = await response.text()
  const line = text.split("\n").find((row) => row.startsWith("data:"))
  const payload = JSON.parse(line ? line.slice("data:".length).trim() : text)
  const tools = payload.result.tools as PublishedTool[]
  return new Map(tools.map((item) => [item.name, item]))
}

/** Resolves a local JSON pointer (`#/$defs/Name`) against the root schema. */
function resolvePointer(root: unknown, ref: string): unknown {
  return ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>(
      (node, segment) =>
        node && typeof node === "object"
          ? (node as JsonSchema)[segment]
          : undefined,
      root,
    )
}

/**
 * Paths of the properties, at any depth, whose description is missing, too
 * short or just the property name: object properties, array items, record
 * values, every branch of a union, local `$ref` targets (once per reference
 * chain, so a recursive schema ends) and `$defs`/`definitions`.
 */
function undocumentedProperties(
  schema: unknown,
  path: string,
  root: unknown = schema,
  followed: ReadonlySet<string> = new Set(),
): string[] {
  if (!schema || typeof schema !== "object") return []
  const node = schema as JsonSchema
  const found: string[] = []
  const walk = (child: unknown, childPath: string, seen = followed) =>
    undocumentedProperties(child, childPath, root, seen)
  const ref = node.$ref
  if (typeof ref === "string" && ref.startsWith("#/") && !followed.has(ref)) {
    found.push(
      ...walk(resolvePointer(root, ref), path, new Set([...followed, ref])),
    )
  }
  for (const key of ["$defs", "definitions"]) {
    const definitions = node[key] as Record<string, unknown> | undefined
    for (const [name, definition] of Object.entries(definitions ?? {})) {
      found.push(...walk(definition, `${path}#/${key}/${name}`))
    }
  }
  const properties = node.properties as Record<string, JsonSchema> | undefined
  for (const [name, property] of Object.entries(properties ?? {})) {
    const description =
      typeof property.description === "string"
        ? property.description.trim()
        : ""
    if (
      description.length < MIN_PROPERTY_DESCRIPTION ||
      description.toLowerCase() === name.toLowerCase()
    ) {
      found.push(`${path}.${name}`)
    }
    found.push(...walk(property, `${path}.${name}`))
  }
  for (const key of ["items", "additionalProperties"]) {
    found.push(...walk(node[key], `${path}[]`))
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const branches = node[key]
    if (!Array.isArray(branches)) continue
    branches.forEach((branch, index) => {
      found.push(...walk(branch, `${path}|${index}`))
    })
  }
  return found
}

const catalog = publishedTools()

describe("published catalog documentation (DJA-433)", () => {
  test.each(MCP_TOOLSETS)(
    "$name filtered catalog preserves full descriptions and schemas",
    async (selection) => {
      const full = await catalog
      const filtered = await publishedTools([selection.name])
      const ids = MCP_TOOLSETS.filter(
        (item) => item.name === "core" || item.name === selection.name,
      ).flatMap((item) => [...item.tools])
      expect([...filtered.keys()].sort()).toEqual(ids.sort())
      for (const [id, tool] of filtered) {
        expect(tool).toEqual(full.get(id))
        expect(undocumentedProperties(tool.inputSchema, id)).toEqual([])
      }
    },
  )

  test("every catalog tool is published with every scope", async () => {
    const published = await catalog
    expect([...published.keys()].sort()).toEqual(
      MCP_TOOLS.map((item) => item.id).sort(),
    )
  })

  test.each(MCP_TOOLS.map((item) => [item.id, item.scope]))(
    "%s documents itself and every input property",
    async (id, scope) => {
      const published = (await catalog).get(id)
      expect(published).toBeDefined()
      if (!published) return
      expect(published.description.endsWith(`(scope: ${scope})`)).toBe(true)
      expect(published.description.length).toBeGreaterThan(40)
      expect(undocumentedProperties(published.inputSchema, id)).toEqual([])
    },
  )

  test("DJA-455 publica get_comment e descreve a paginação de get_issue", async () => {
    const published = await catalog
    const single = published.get("get_comment")
    expect(single?.inputSchema.required).toEqual(["commentId"])
    expect(single?.description).toContain("(scope: issues:read)")
    expect(single?.description).toContain("errors.comment.notFound")
    const history = published.get("get_issue")
    expect(history?.description).toContain("20 newest comments")
    expect(history?.description).toContain("nextCommentsCursor")
    expect(history?.description).toContain("nextActivityCursor")
    const properties = history?.inputSchema.properties
    expect(properties).toMatchObject({
      activityCursor: { type: "string" },
      activityLimit: { minimum: 1, maximum: 100, type: "integer" },
      commentsCursor: { type: "string" },
      commentsLimit: { minimum: 1, maximum: 100, type: "integer" },
      include: { type: "array" },
    })
  })

  test("DJA-530 publica hashes de descrição e bases esperadas", async () => {
    const published = await catalog
    for (const [readId, writeId] of [
      ["get_issue", "update_issue_content"],
      ["get_project", "update_project"],
      ["get_initiative", "update_initiative"],
    ]) {
      expect(published.get(readId)?.description).toContain("descriptionHash")
      const write = published.get(writeId)
      expect(write?.description).toContain("expectedDescriptionHash")
      expect(write?.description).toContain("errors.common.staleContent")
      expect(write?.inputSchema.properties).toMatchObject({
        expectedDescriptionHash: {
          type: "string",
          minLength: 64,
          maxLength: 64,
        },
      })
    }
  })

  test("CIN-89 publica o hash do corpo e a base esperada de documentos", async () => {
    const published = await catalog
    expect(published.get("get_artifact")?.description).toContain(
      "bodyMarkdownHash",
    )
    const write = published.get("update_artifact")
    expect(write?.description).toContain("expectedBodyMarkdownHash")
    expect(write?.description).toContain("errors.artifact.versionConflict")
    expect(write?.inputSchema.properties).toMatchObject({
      expectedBodyMarkdownHash: {
        type: "string",
        minLength: 64,
        maxLength: 64,
      },
    })
  })

  test("the walk finds undocumented properties at any depth", () => {
    // Guards the check itself: a schema with gaps in nested objects, array
    // items and union branches reports each gap once.
    const schema = {
      properties: {
        documented: {
          description: "A documented top-level field",
          type: "string",
        },
        links: {
          description: "Links to attach to the record",
          items: {
            properties: { url: { type: "string" } },
            type: "object",
          },
          type: "array",
        },
        target: {
          anyOf: [
            { properties: { id: { description: "id" } }, type: "object" },
          ],
          description: "What the record points to",
        },
        title: { description: "Title", type: "string" },
      },
      type: "object",
    }
    expect(undocumentedProperties(schema, "tool")).toEqual([
      "tool.links[].url",
      "tool.target|0.id",
      "tool.title",
    ])
  })

  test("the walk follows local references and checks definitions", () => {
    // A schema the SDK emits with `$ref`s must not pass with an undocumented
    // property behind the reference. A reference already followed in the
    // same chain is not walked again, so the recursive Node ends.
    const schema = {
      $defs: {
        Node: {
          properties: {
            children: {
              description: "Child nodes of this node",
              items: { $ref: "#/$defs/Node" },
              type: "array",
            },
            name: { type: "string" },
          },
          type: "object",
        },
      },
      definitions: {
        Target: { properties: { id: { type: "string" } }, type: "object" },
      },
      properties: {
        root: { $ref: "#/$defs/Node", description: "The tree to store" },
        target: {
          $ref: "#/definitions/Target",
          description: "What the record points to",
        },
      },
      type: "object",
    }
    expect(undocumentedProperties(schema, "tool")).toEqual([
      "tool#/$defs/Node.children[].name",
      "tool#/$defs/Node.name",
      "tool#/definitions/Target.id",
      "tool.root.name",
      "tool.target.id",
    ])
  })
})
