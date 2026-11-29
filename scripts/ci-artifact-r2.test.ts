import { execFile, execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, test } from "vitest"

const script = fileURLToPath(new URL("./ci-artifact-r2.ts", import.meta.url))
const bun = execFileSync("which", ["bun"], { encoding: "utf8" }).trim()
const accessKeyId = "fixture-only-access-key"
const secretAccessKey = "fixture-only-signing-secret"
const key = "cinzel/ci/7d/123-2/edger-smoke.tar.gz"
const objectPath = `/fixture-bucket/${key}`

let root: string
let temp: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ci-artifact-test-"))
  temp = join(root, "tmp")
  mkdirSync(temp)
  mkdirSync(join(root, ".home"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function cli(
  args: string[],
  options: { endpoint?: string; credentials?: boolean; path?: string } = {},
) {
  const invocation = options.endpoint
    ? [
        "-e",
        `import { runArtifactCommand } from ${JSON.stringify(script)};
         process.exitCode = await runArtifactCommand(process.argv.slice(1), process.env, ${JSON.stringify(options.endpoint)});`,
        "--",
      ]
    : [script]
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve, reject) => {
      execFile(
        bun,
        ["--no-env-file", ...invocation, ...args],
        {
          cwd: root,
          timeout: 4_000,
          env: {
            HOME: join(root, ".home"),
            USERPROFILE: join(root, ".home"),
            XDG_CONFIG_HOME: join(root, ".home"),
            TMPDIR: temp,
            PATH: options.path ?? "/usr/bin:/bin",
            GITHUB_RUN_ID: "123",
            GITHUB_RUN_ATTEMPT: "2",
            GITHUB_STEP_SUMMARY: join(root, "summary"),
            CINZEL_CI_R2_ACCOUNT_ID: "0".repeat(32),
            CINZEL_CI_R2_BUCKET: "fixture-bucket",
            ...(options.credentials === false
              ? {}
              : {
                  CINZEL_CI_R2_ACCESS_KEY_ID: accessKeyId,
                  CINZEL_CI_R2_SECRET_ACCESS_KEY: secretAccessKey,
                }),
          },
        },
        (error, stdout, stderr) => {
          const code = error?.code ?? 0
          if (typeof code === "number" && !error?.killed)
            resolve({ code, stdout, stderr })
          else reject(new Error("Bun fixture process failed to run"))
        },
      )
    },
  )
}

async function withS3(
  handle: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => void | Promise<void>,
  run: (endpoint: string) => Promise<void>,
) {
  const server = createServer((request, response) => {
    Promise.resolve(handle(request, response)).catch(() => response.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  try {
    const address = server.address()
    if (!address || typeof address === "string")
      throw new Error("Missing fixture address")
    await run(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test("rejects hostile names without contacting storage", async () => {
  const result = await Promise.all(
    ["", "../escape", "x/y", "x..y", "x.y", "x%2fy", "x\\y", "x y", "x\n"].map(
      (name) =>
        cli(["get", "123-2", name, "download.tgz"], { credentials: false }),
    ),
  )
  for (const item of result) {
    expect(item.code).toBe(1)
    expect(item.stderr).toContain("Invalid artifact name")
  }
})

test("rejects invalid run and attempt without contacting storage", async () => {
  const result = await Promise.all(
    [
      "",
      "123",
      "/123-2",
      "123-..",
      "123-2-3",
      "abc-2",
      "123- 2",
      "123-2\n",
    ].map((run) =>
      cli(["get", run, "edger-smoke", "download.tgz"], { credentials: false }),
    ),
  )
  for (const item of result) {
    expect(item.code).toBe(1)
    expect(item.stderr).toContain("Invalid run or attempt")
  }
})

test("warns and exits zero without credentials", async () => {
  const result = await cli(["put", "edger-smoke", "absent"], {
    credentials: false,
  })
  expect(result.code).toBe(0)
  expect(result.stderr).toContain("credentials are unavailable")
  expect(readdirSync(root).sort()).toEqual([".home", "tmp"])
})

test("warns and exits zero with no existing paths", async () => {
  const result = await cli(["put", "edger-smoke", "absent", "absent/child"])
  expect(result.code).toBe(0)
  expect(result.stderr).toContain("No artifact paths exist")
  expect(readdirSync(root).sort()).toEqual([".home", "tmp"])
})

test("reports missing tar before making a temporary archive", async () => {
  writeFileSync(join(root, "input"), "fixture")
  const result = await cli(["put", "edger-smoke", "input"], { path: temp })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("tar is required")
  expect(readdirSync(temp)).toEqual([])
})

test("round trips a multi-MB file and empty directory, skipping missing paths", async () => {
  const filename = "trace with 'spaces'.zip"
  const empty = "-empty folder"
  const bytes = randomBytes(6 * 1024 * 1024)
  const summary = join(root, "summary")
  writeFileSync(join(root, filename), bytes)
  writeFileSync(summary, "Previous step\n")
  mkdirSync(join(root, empty))
  const calls: string[] = []
  let object = Buffer.alloc(0)
  await withS3(
    async (request, response) => {
      const url = new URL(request.url ?? "", "http://127.0.0.1")
      calls.push(`${request.method} ${url.pathname}`)
      if (
        !url.searchParams
          .get("X-Amz-Credential")
          ?.startsWith(`${accessKeyId}/`) ||
        !url.searchParams.has("X-Amz-Signature")
      ) {
        response.writeHead(403).end()
      } else if (request.method === "PUT") {
        object = Buffer.from(await readBody(request))
        response.writeHead(200).end()
      } else {
        response.writeHead(200, { "Content-Length": object.length }).end(object)
      }
    },
    async (endpoint) => {
      const result = await cli(
        ["put", "edger-smoke", "absent", filename, join(root, empty)],
        { endpoint },
      )
      expect(result).toEqual({
        code: 0,
        stdout: `${key} (${object.length} bytes)\n`,
        stderr: "",
      })
      expect(object.length).toBeGreaterThan(bytes.length)
      expect(readFileSync(summary, "utf8")).toBe(
        `Previous step\n- \`${key}\` (${object.length} bytes)\n`,
      )
      expect(readdirSync(temp)).toEqual([])
      const received = await cli(
        ["get", "123-2", "edger-smoke", "download.tgz"],
        { endpoint },
      )
      expect(received.code, received.stderr).toBe(0)
    },
  )
  expect(calls).toEqual([`PUT ${objectPath}`, `GET ${objectPath}`])
  expect(readFileSync(join(root, "download.tgz")).equals(object)).toBe(true)
  const tar = (args: string[]) =>
    execFileSync("/usr/bin/tar", args, {
      cwd: root,
      maxBuffer: 8 * 1024 * 1024,
    })
  expect(tar(["-tzf", "download.tgz"]).toString().trim().split("\n")).toEqual([
    `./${filename}`,
    `./${empty}/`,
  ])
  expect(tar(["-xOzf", "download.tgz", `./${filename}`]).equals(bytes)).toBe(
    true,
  )
})

test("refuses concurrent overwrite and later retry at the storage write", async () => {
  const first = "first.txt"
  const second = "second.txt"
  writeFileSync(join(root, first), "first")
  writeFileSync(join(root, second), "second")
  let release = () => {}
  const bothArrived = new Promise<void>((resolve) => {
    release = resolve
  })
  let arrivals = 0
  const objects = new Map<string, Buffer>()
  await withS3(
    async (request, response) => {
      const { pathname } = new URL(request.url ?? "", "http://127.0.0.1")
      if (request.method !== "PUT") {
        response.writeHead(objects.has(pathname) ? 200 : 404).end()
        return
      }
      const body = await readBody(request)
      arrivals += 1
      if (arrivals === 2) release()
      await bothArrived
      if (request.headers["if-none-match"] === "*" && objects.has(pathname)) {
        response.writeHead(412).end()
        return
      }
      objects.set(pathname, body)
      response.writeHead(200).end()
    },
    async (endpoint) => {
      const put = (name: string, path: string) =>
        cli(["put", name, path], { endpoint })
      const results = await Promise.all([
        put("edger-smoke", first),
        put("edger-smoke", second),
      ])
      expect(results.map(({ code }) => code).sort()).toEqual([0, 1])
      expect(results.find(({ code }) => code === 1)?.stderr).toContain(
        "already exists",
      )
      const original = objects.get(objectPath)
      expect(original).toBeDefined()
      const retry = await put("edger-smoke", second)
      expect(retry.code).toBe(1)
      expect(retry.stderr).toContain("already exists")
      expect(objects.get(objectPath)).toBe(original)

      const shards = await Promise.all([
        put("playwright-shard-1", first),
        put("playwright-shard-2", second),
      ])
      expect(shards.map(({ code }) => code)).toEqual([0, 0])
      expect([...objects.keys()].sort()).toEqual([
        objectPath,
        "/fixture-bucket/cinzel/ci/7d/123-2/playwright-shard-1.tar.gz",
        "/fixture-bucket/cinzel/ci/7d/123-2/playwright-shard-2.tar.gz",
      ])
      expect(readdirSync(temp)).toEqual([])
    },
  )
})

test("hides echoed credentials in PUT and GET errors and cleans up", async () => {
  writeFileSync(join(root, "input"), "fixture")
  const echoed = `<Error><Message>${accessKeyId} ${secretAccessKey}</Message></Error>`
  await withS3(
    async (request, response) => {
      await readBody(request)
      response.writeHead(403, { "Content-Type": "application/xml" }).end(echoed)
    },
    async (endpoint) => {
      const destination = join(root, "existing.tgz")
      writeFileSync(destination, "existing")
      const results = await Promise.all([
        cli(["put", "edger-smoke", "input"], { endpoint }),
        cli(["get", "123-2", "edger-smoke", destination], { endpoint }),
      ])
      for (const result of results) {
        expect(result.code).toBe(1)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain("HTTP 403")
        expect(result.stderr).not.toContain(accessKeyId)
        expect(result.stderr).not.toContain(secretAccessKey)
      }
      expect(readdirSync(temp)).toEqual([])
      expect(readdirSync(root).sort()).toEqual([
        ".home",
        "existing.tgz",
        "input",
        "tmp",
      ])
      expect(readFileSync(destination, "utf8")).toBe("existing")
    },
  )
})
