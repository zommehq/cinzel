import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { createClient } from "@libsql/client"
import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import * as schema from "@/server/db/schema"
import { seedMember, seedOutsider, seedOwner } from "@/server/test/memory-db"
import { migrateLibsql } from "./migrate-libsql"
import { isTrustedSnapshotParent, parseRecoverOwnerArgs } from "./recover-owner"

const dirs: string[] = []
const clients: ReturnType<typeof createClient>[] = []
function directoryFingerprint(path: string): Array<{
  name: string
  kind: string
  mode: number
  hash: string | null
}> {
  return readdirSync(dirname(path), { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      const candidate = join(dirname(path), entry.name)
      const stats = lstatSync(candidate)
      return {
        name: entry.name,
        kind: entry.isFile()
          ? "file"
          : entry.isDirectory()
            ? "directory"
            : "other",
        mode: stats.mode & 0o777,
        hash: entry.isFile()
          ? createHash("sha256").update(readFileSync(candidate)).digest("hex")
          : null,
      }
    })
}
// Most cases spawn the CLI with bun (preview and apply); 5 s is too tight on a
// loaded machine, as for the other spawn tests (edger-install, 20 s).
vi.setConfig({ testTimeout: 20_000 })

afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// Mutation captured: passing the resolved id through the selector recovers B after a source replacement.
test("CLI mantém o id aprovado quando o banco é trocado entre snapshot e apply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-recovery-swap-r2-"))
  dirs.push(dir)
  const config = mkdtempSync(join(tmpdir(), "cinzel-recovery-config-r2-"))
  dirs.push(config)
  const source = join(dir, "source.db")
  const replacement = join(dir, "replacement.db")
  for (const path of [source, replacement])
    await migrateLibsql({ DATABASE_URL: pathToFileURL(path).href })
  const initial = createClient({ url: pathToFileURL(source).href })
  clients.push(initial)
  const a = await seedOwner(drizzle(initial, { schema }))
  const target = await seedOutsider(drizzle(initial, { schema }))
  initial.close()
  clients.splice(clients.indexOf(initial), 1)
  const other = createClient({ url: pathToFileURL(replacement).href })
  clients.push(other)
  const otherDb = drizzle(other, { schema })
  const bOwner = await seedOutsider(otherDb)
  await seedOutsider(otherDb, { email: target.email })
  await createWorkspaceWithOwner(otherDb, {
    userId: bOwner.userId,
    workspaceName: a.workspaceId,
  })
  other.close()
  clients.splice(clients.indexOf(other), 1)
  const replacementHash = createHash("sha256")
    .update(readFileSync(replacement))
    .digest("hex")
  const marker = join(dir, "swapped")
  const preload = join(config, "swap.mjs")
  writeFileSync(
    preload,
    `import fs from "node:fs"
import { createRequire } from "node:module"
const require = createRequire(${JSON.stringify(pathToFileURL(join(process.cwd(), "package.json")).href)})
const id = require.resolve("libsql")
const Original = require(id)
let swapped = false
require.cache[id].exports = new Proxy(Original, { construct(Target, args) {
  if (!swapped && args[0] === ${JSON.stringify(source)}) {
    swapped = true
    fs.renameSync(args[0], ${JSON.stringify(join(dir, "approved.db"))})
    fs.renameSync(${JSON.stringify(replacement)}, args[0])
    fs.writeFileSync(${JSON.stringify(marker)}, "after-preview-before-apply")
  }
  return Reflect.construct(Target, args)
} })
`,
  )
  const result = spawnSync(
    "bun",
    [
      "--no-env-file",
      "--preload",
      preload,
      "scripts/recover-owner.ts",
      "--workspace",
      a.workspaceId,
      "--email",
      target.email,
      "--apply",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: recoveryFixtureEnv(config, pathToFileURL(source).href, config),
    },
  )
  expect(
    readdirSync(dir),
    JSON.stringify({ status: result.status, stderr: result.stderr }),
  ).toContain("swapped")
  expect(readFileSync(marker, "utf8")).toBe("after-preview-before-apply")
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain("Workspace not found")
  expect(createHash("sha256").update(readFileSync(source)).digest("hex")).toBe(
    replacementHash,
  )
})

function recoveryFixtureEnv(config: string, url: string, parent: string) {
  const home = mkdtempSync(join(config, "home-"))
  const bin = mkdtempSync(join(config, "bin-"))
  const located = spawnSync(
    "bun",
    ["--no-env-file", "-p", "process.execPath"],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    },
  )
  if (located.status !== 0)
    throw new Error("Unable to locate Bun for the fixture")
  symlinkSync(located.stdout.trim(), join(bin, "bun"))
  return {
    DATABASE_URL: url,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    TMPDIR: parent,
    PATH: bin,
  }
}

// Mutation captured: treating an unrecognized file URL as remote opens the source.
test.each([
  ["encoded-host", false],
  ["encoded-host", true],
  ["upper-file-host", false],
  ["upper-file-host", true],
  ["memory-prefix", false],
  ["memory-prefix", true],
  ["encoded-memory-prefix", false],
  ["encoded-memory-prefix", true],
  ["nested-file", false],
  ["nested-file", true],
  ["encoded-nested-file", false],
  ["encoded-nested-file", true],
] as const)(
  "CLI recusa URL local não reconhecida (%s, exists=%s)",
  async (family, exists) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-recovery-url-r2-"))
    dirs.push(dir)
    const config = mkdtempSync(join(tmpdir(), "cinzel-recovery-config-r2-"))
    dirs.push(config)
    const path = join(
      dir,
      family.includes("memory")
        ? ":memory:backup.db"
        : family.includes("nested")
          ? "file:probe.db"
          : "database.db",
    )
    const urls = {
      "encoded-host": `file://%6cocalhost${path}`,
      "upper-file-host": `FiLe://%4cOCALHOST${path}`,
      "memory-prefix": "file::memory:backup.db",
      "encoded-memory-prefix": "file:%3Amemory%3Abackup.db",
      "nested-file": "file:file:probe.db",
      "encoded-nested-file": "file:%66ile%3Aprobe.db",
    }
    if (exists) await migrateLibsql({ DATABASE_URL: pathToFileURL(path).href })
    const before = directoryFingerprint(path)
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        join(process.cwd(), "scripts/recover-owner.ts"),
        "--workspace=unknown",
        "--email=target@example.com",
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: recoveryFixtureEnv(config, urls[family], config),
      },
    )
    expect(result.status).not.toBe(0)
    expect(directoryFingerprint(path)).toEqual(before)
    expect(result.stderr).toContain("Unsupported local database URL")
  },
)

// Mutation captured: allowing a non-remote scheme bypasses CLI URL classification.
test.each([":memory:", "sqlite:database.db"])(
  "CLI recusa esquema não remoto sem caminho reconhecido (%s)",
  (url) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-recovery-scheme-r2-"))
    dirs.push(dir)
    const config = mkdtempSync(join(tmpdir(), "cinzel-recovery-config-r2-"))
    dirs.push(config)
    const before = directoryFingerprint(join(dir, "unused"))
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        join(process.cwd(), "scripts/recover-owner.ts"),
        "--workspace=unknown",
        "--email=target@example.com",
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: recoveryFixtureEnv(config, url, config),
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Unsupported database URL scheme")
    expect(directoryFingerprint(join(dir, "unused"))).toEqual(before)
  },
)

// Mutation captured: skipping driver URL validation reinterprets preview and chmods before a failed apply.
test.each([
  ["#fragment", false],
  ["#fragment", true],
  ["?cache=shared", false],
  ["?cache=shared", true],
] as const)(
  "CLI recusa sufixo de URL inválido antes de efeitos (%s, apply=%s)",
  async (suffix, apply) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-recovery-invalid-url-r2-"))
    dirs.push(dir)
    const config = mkdtempSync(join(tmpdir(), "cinzel-recovery-config-r2-"))
    dirs.push(config)
    const path = join(dir, "database.db")
    const url = pathToFileURL(path).href
    await migrateLibsql({ DATABASE_URL: url })
    const client = createClient({ url })
    clients.push(client)
    const db = drizzle(client, { schema })
    const owner = await seedOwner(db)
    const target = await seedOutsider(db)
    chmodSync(path, 0o644)
    const before = directoryFingerprint(path)
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        "scripts/recover-owner.ts",
        "--workspace",
        owner.workspaceId,
        "--email",
        target.email,
        ...(apply ? ["--apply"] : []),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: recoveryFixtureEnv(config, url + suffix, config),
      },
    )
    expect(directoryFingerprint(path)).toEqual(before)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Unsupported local database URL")
  },
)

// Mutation captured: using a writable or symlinked parent exposes the snapshot.
test.each(["writable", "symlink", "fallback-writable", "regular-file"])(
  "CLI recusa pai temporário inseguro (%s) antes de copiar",
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-recovery-parent-r2-"))
    dirs.push(dir)
    const config = mkdtempSync(join(tmpdir(), "cinzel-recovery-config-r2-"))
    dirs.push(config)
    let parent: string
    let path = join(dir, "database.db")
    if (kind === "writable") {
      parent = mkdtempSync(join(config, "writable-"))
      chmodSync(parent, 0o777)
    } else if (kind === "symlink") {
      parent = join(config, "parent")
      symlinkSync(tmpdir(), parent)
    } else if (kind === "regular-file") {
      parent = join(config, "file")
      writeFileSync(parent, "fixture", { mode: 0o600 })
    } else {
      const unsafe = mkdtempSync(join(config, "unsafe-fallback-"))
      chmodSync(unsafe, 0o777)
      parent = mkdtempSync(join(unsafe, "source-"))
      path = join(parent, "database.db")
    }
    const url = pathToFileURL(path).href
    await migrateLibsql({ DATABASE_URL: url })
    const env = recoveryFixtureEnv(config, url, parent)
    const before = directoryFingerprint(path)
    const parentBefore = directoryFingerprint(join(config, "unused"))
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        "scripts/recover-owner.ts",
        "--workspace=unknown",
        "--email=target@example.com",
      ],
      { cwd: process.cwd(), encoding: "utf8", env },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(
      "The temporary parent directory is not trusted",
    )
    expect(directoryFingerprint(path)).toEqual(before)
    expect(directoryFingerprint(join(config, "unused"))).toEqual(parentBefore)
    if (kind === "writable") expect(readdirSync(parent)).toEqual([])
  },
)

// Mutation captured: trusting any owner, or refusing root, flips a case here.
// Another user's directory cannot be created without root, so the owner rule
// is checked on the predicate the CLI uses.
test.each([
  ["próprio usuário, 0700", { uid: 501, mode: 0o40700 }, true],
  ["root com sticky, como /tmp", { uid: 0, mode: 0o41777 }, true],
  ["root sem escrita compartilhada", { uid: 0, mode: 0o40755 }, true],
  ["outro usuário", { uid: 502, mode: 0o40700 }, false],
  ["outro usuário com sticky", { uid: 502, mode: 0o41777 }, false],
  ["root gravável sem sticky", { uid: 0, mode: 0o40777 }, false],
  ["próprio usuário gravável por grupo", { uid: 501, mode: 0o40770 }, false],
] as const)("pai temporário: %s", (_label, stats, trusted) => {
  expect(
    isTrustedSnapshotParent({ ...stats, isDirectory: () => true }, 501),
  ).toBe(trusted)
})

test("pai temporário recusa arquivo e UID indisponível", () => {
  const dir = { uid: 501, mode: 0o40700, isDirectory: () => true }
  expect(
    isTrustedSnapshotParent({ ...dir, isDirectory: () => false }, 501),
  ).toBe(false)
  expect(isTrustedSnapshotParent(dir, undefined)).toBe(false)
})

// Mutation captured: refusing every shared parent breaks the normal/sticky preview.
// The system /tmp (root:1777 on Linux and macOS) is the CI runner's tmpdir().
test.each(["normal", "sticky", "system-tmp"])(
  "CLI aceita pai temporário confiável (%s)",
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-recovery-trusted-r2-"))
    dirs.push(dir)
    const config = mkdtempSync(join(tmpdir(), "cinzel-recovery-config-r2-"))
    dirs.push(config)
    const parent =
      kind === "normal"
        ? tmpdir()
        : kind === "system-tmp"
          ? realpathSync("/tmp")
          : mkdtempSync(join(config, "sticky-"))
    if (kind === "system-tmp") {
      expect(statSync(parent).uid).toBe(0)
      expect(statSync(parent).mode & 0o1000).not.toBe(0)
    }
    if (kind === "sticky") chmodSync(parent, 0o1777)
    const path = join(dir, "database.db")
    const url = pathToFileURL(path).href
    await migrateLibsql({ DATABASE_URL: url })
    const client = createClient({ url })
    clients.push(client)
    const db = drizzle(client, { schema })
    const owner = await seedOwner(db)
    const target = await seedOutsider(db)
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        "scripts/recover-owner.ts",
        "--workspace",
        owner.workspaceId,
        "--email",
        target.email,
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: recoveryFixtureEnv(config, url, parent),
      },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      applied: false,
      workspaceId: owner.workspaceId,
      userId: target.userId,
    })
    if (kind === "sticky") expect(readdirSync(parent)).toEqual([])
  },
)

describe("argumentos da recuperação de owner", () => {
  test.each([false, true])(
    "aceita e-mail iniciado por -- (equals=%s)",
    (equals) => {
      const email = "--foo@example.com"
      expect(
        parseRecoverOwnerArgs([
          "bun",
          "recover-owner.ts",
          "--workspace=target",
          ...(equals ? [`--email=${email}`] : ["--email", email]),
        ]),
      ).toMatchObject({ email })
    },
  )
  // Mutation captured: last-value-wins permits a conflicting administrative target.
  test.each(["workspace", "email"])(
    "recusa toda repetição de --%s em formas iguais e misturadas",
    (flag) => {
      for (const firstEquals of [false, true])
        for (const secondEquals of [false, true])
          for (const sameValue of [false, true]) {
            const first =
              flag === "workspace" ? "first-workspace" : "first@example.com"
            const second = sameValue
              ? first
              : flag === "workspace"
                ? "second-workspace"
                : "second@example.com"
            const make = (value: string, equals: boolean) =>
              equals ? [`--${flag}=${value}`] : [`--${flag}`, value]
            const other =
              flag === "workspace"
                ? ["--email=target@example.com"]
                : ["--workspace=target"]
            expect(() =>
              parseRecoverOwnerArgs([
                "bun",
                "recover-owner.ts",
                ...make(first, firstEquals),
                ...other,
                ...make(second, secondEquals),
              ]),
            ).toThrow(`Repeated --${flag} argument`)
          }
    },
  )
  test("recusa --apply repetido antes de tentar abrir o banco", () => {
    const args = [
      "--workspace=target",
      "--email=target@example.com",
      "--apply",
      "--apply",
    ]
    expect(() =>
      parseRecoverOwnerArgs(["bun", "recover-owner.ts", ...args]),
    ).toThrow("Repeated --apply argument")
    const result = spawnSync(
      "bun",
      ["--no-env-file", "scripts/recover-owner.ts", ...args],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Repeated --apply argument")
    expect(result.stderr).not.toContain("DATABASE_URL is required")
  })

  // Mutation captured: ignoring flags changes the explicit dry-run/apply contract.
  test("lê slug/id, normaliza e-mail e exige opt-in para escrever", () => {
    expect(
      parseRecoverOwnerArgs([
        "bun",
        "recover-owner.ts",
        "--",
        "--workspace",
        "a-workspace",
        "--email",
        " A@Example.com ",
      ]),
    ).toEqual({
      apply: false,
      email: "a@example.com",
      workspace: "a-workspace",
    })
    expect(
      parseRecoverOwnerArgs([
        "bun",
        "recover-owner.ts",
        "--workspace=an-id",
        "--email=a@example.com",
        "--apply",
      ]),
    ).toEqual({ apply: true, email: "a@example.com", workspace: "an-id" })
  })
  // Mutation captured: accepting unknown/missing inputs permits an unintended recovery.
  test.each([
    ["--email=a@example.com"],
    ["--workspace=one"],
    ["--workspace=", "--email=a@example.com"],
    ["--workspace=one", "--email=invalid"],
    ["--workspace", "--email=a@example.com"],
    ["--workspace=one", "--email=a@example.com", "--unknown=secret-value"],
    ["--workspace=one", "--email=a@example.com", "--apply=true"],
  ])("recusa argumentos inválidos: %j", (...args) => {
    expect(() =>
      parseRecoverOwnerArgs(["bun", "recover-owner.ts", ...args]),
    ).toThrow()
  })
})

test("apply recusado por workspace desconhecido ou ambíguo preserva o diretório", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-refused-"))
  dirs.push(dir)
  const configDir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-config-"))
  dirs.push(configDir)
  const path = join(dir, "database.db")
  const url = pathToFileURL(path).href
  await migrateLibsql({ DATABASE_URL: url })
  const client = createClient({ url })
  clients.push(client)
  const db = drizzle(client, { schema })
  const a = await seedOwner(db)
  const bOwner = await seedOutsider(db)
  await createWorkspaceWithOwner(db, {
    userId: bOwner.userId,
    workspaceName: a.workspaceId,
  })
  const target = await seedOutsider(db)
  chmodSync(path, 0o644)
  for (const [workspace, reason] of [
    ["unknown-workspace", "Workspace not found"],
    [a.workspaceId, "Workspace selector is ambiguous"],
  ]) {
    const before = directoryFingerprint(path)
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        "scripts/recover-owner.ts",
        "--workspace",
        workspace ?? "",
        "--email",
        target.email,
        "--apply",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          DATABASE_URL: url,
          HOME: configDir,
          USERPROFILE: configDir,
          XDG_CONFIG_HOME: configDir,
          TMPDIR: configDir,
          PATH: process.env.PATH ?? "",
        },
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(reason)
    expect(directoryFingerprint(path)).toEqual(before)
  }
})

// Mutation captured: a CLI that writes during preview or bypasses the domain fails row/file checks.
test("CLI real preserva o arquivo no dry-run e aplica com auditoria sem expor segredos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-"))
  dirs.push(dir)
  const configDir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-config-"))
  dirs.push(configDir)
  const path = join(dir, "private database.db")
  const url = `file:${path}?tls=0`
  await migrateLibsql({ DATABASE_URL: url })
  const client = createClient({ url })
  clients.push(client)
  const db = drizzle(client, { schema })
  const owner = await seedOwner(db)
  const target = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const tables = await db.all<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' order by name`,
  )
  const counts = async () =>
    Promise.all(
      tables.map(async ({ name }) => ({
        name,
        rows: await db.all(sql.raw(`select * from "${name}" order by rowid`)),
      })),
    )
  const before = await counts()
  chmodSync(path, 0o644)
  const beforeHash = createHash("sha256")
    .update(readFileSync(path))
    .digest("hex")
  const beforeDirectory = directoryFingerprint(path)
  const token = "fixture-token-that-must-never-be-printed"
  const env = {
    DATABASE_AUTH_TOKEN: token,
    DATABASE_URL: url,
    HOME: configDir,
    USERPROFILE: configDir,
    XDG_CONFIG_HOME: configDir,
    TMPDIR: dir,
    PATH: process.env.PATH ?? "",
  }
  const args = [
    "--no-env-file",
    "run",
    "db:recover-owner",
    "--",
    "--workspace",
    owner.workspaceId,
    "--email",
    target.email,
  ]
  const preview = spawnSync("bun", args, {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
  })
  expect(preview.status, preview.stderr).toBe(0)
  expect(preview.stdout).toContain('"applied":false')
  expect(preview.stdout).toContain('"previousRole":"member"')
  expect(await counts()).toEqual(before)
  expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(
    beforeHash,
  )
  expect(directoryFingerprint(path)).toEqual(beforeDirectory)
  expect(statSync(path).mode & 0o777).toBe(0o644)
  const applied = spawnSync("bun", [...args, "--apply"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
  })
  expect(applied.status, applied.stderr).toBe(0)
  expect(applied.stdout).toContain('"applied":true')
  expect(
    await db.query.workspaceMembership.findFirst({
      where: eq(schema.workspaceMembership.userId, target.userId),
    }),
  ).toMatchObject({ role: "owner" })
  expect(
    await db.query.activityEvent.findMany({
      where: eq(schema.activityEvent.type, "member.recovered"),
    }),
  ).toHaveLength(1)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const afterApply = await counts()
  const again = spawnSync("bun", [...args, "--apply"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
  })
  expect(again.status, again.stderr).toBe(0)
  expect(again.stdout).toContain('"applied":false')
  expect(again.stdout).toContain('"previousRole":"owner"')
  expect(await counts()).toEqual(afterApply)
  const agent = await seedOutsider(db)
  await db
    .update(schema.user)
    .set({ kind: "agent" })
    .where(eq(schema.user.id, agent.userId))
  const banned = await seedOutsider(db)
  await db
    .update(schema.user)
    .set({ banned: true })
    .where(eq(schema.user.id, banned.userId))
  for (const [workspace, email, reason] of [
    ["missing-workspace", target.email, "Workspace not found"],
    [owner.workspaceId, "missing@example.invalid", "User e-mail not found"],
    [
      owner.workspaceId,
      "root@cinzel.local",
      "The root account cannot be recovered",
    ],
    [owner.workspaceId, agent.email, "An agent cannot be recovered"],
    [owner.workspaceId, banned.email, "The target user is banned or disabled"],
  ]) {
    const beforeRefusal = await counts()
    const result = spawnSync(
      "bun",
      [
        "--no-env-file",
        "scripts/recover-owner.ts",
        "--workspace",
        workspace ?? "",
        "--email",
        email ?? "",
        "--apply",
      ],
      { cwd: process.cwd(), encoding: "utf8", env },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(reason)
    expect(`${result.stdout}${result.stderr}`).not.toContain(url)
    expect(`${result.stdout}${result.stderr}`).not.toContain(token)
    expect(await counts()).toEqual(beforeRefusal)
  }
  const afterRefusals = await counts()
  const refused = spawnSync(
    "bun",
    [
      "--no-env-file",
      "scripts/recover-owner.ts",
      "--unexpected=private-argument",
    ],
    { cwd: process.cwd(), encoding: "utf8", env },
  )
  expect(refused.status).not.toBe(0)
  for (const result of [preview, applied, again, refused]) {
    expect(`${result.stdout}${result.stderr}`).not.toContain(url)
    expect(`${result.stdout}${result.stderr}`).not.toContain(token)
    expect(`${result.stdout}${result.stderr}`).not.toContain("private-argument")
  }
  expect(await counts()).toEqual(afterRefusals)
})

test("CLI preview lê um WAL existente sem modificar seus arquivos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-wal-"))
  dirs.push(dir)
  const configDir = mkdtempSync(
    join(tmpdir(), "cinzel-recover-owner-config # % ?-"),
  )
  dirs.push(configDir)
  const path = join(dir, "private # % ? database.db")
  const url = pathToFileURL(path).href
  await migrateLibsql({ DATABASE_URL: url })
  const client = createClient({ url })
  clients.push(client)
  await client.execute("PRAGMA journal_mode = WAL")
  await client.execute("PRAGMA wal_autocheckpoint = 0")
  const db = drizzle(client, { schema })
  const owner = await seedOwner(db)
  const target = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const mainOnlyDir = mkdtempSync(
    join(tmpdir(), "cinzel-recover-owner-main-only-"),
  )
  dirs.push(mainOnlyDir)
  const mainOnlyPath = join(mainOnlyDir, "database.db")
  copyFileSync(path, mainOnlyPath)
  const mainOnlyClient = createClient({ url: `file:${mainOnlyPath}` })
  clients.push(mainOnlyClient)
  const mainOnly = drizzle(mainOnlyClient, { schema })
  expect(
    await mainOnly.query.user.findFirst({
      where: eq(schema.user.id, target.userId),
    }),
  ).toBeUndefined()
  const walPath = `${path}-wal`
  expect(statSync(walPath).size).toBeGreaterThan(0)
  const before = directoryFingerprint(path)
  const preview = spawnSync(
    "bun",
    [
      "--no-env-file",
      "scripts/recover-owner.ts",
      "--workspace",
      owner.workspaceId,
      "--email",
      target.email,
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        DATABASE_URL: url,
        HOME: configDir,
        USERPROFILE: configDir,
        XDG_CONFIG_HOME: configDir,
        TMPDIR: configDir,
        PATH: process.env.PATH ?? "",
      },
    },
  )
  expect(preview.status, preview.stderr).toBe(0)
  expect(preview.stdout).toContain('"applied":false')
  expect(preview.stdout).toContain('"previousRole":"member"')
  expect(directoryFingerprint(path)).toEqual(before)
})

test("CLI preview recusa journal de rollback não vazio antes de abrir SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-journal-"))
  dirs.push(dir)
  const configDir = mkdtempSync(join(tmpdir(), "cinzel-recover-owner-config-"))
  dirs.push(configDir)
  const path = join(dir, "private database.db")
  const url = `file:${path}`
  await migrateLibsql({ DATABASE_URL: url })
  const journal = `${path}-journal`
  writeFileSync(journal, "rollback still active", { mode: 0o600 })
  const before = directoryFingerprint(path)
  const result = spawnSync(
    "bun",
    [
      "--no-env-file",
      "scripts/recover-owner.ts",
      "--workspace",
      "unknown-workspace",
      "--email",
      "target@example.com",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        DATABASE_URL: url,
        HOME: configDir,
        USERPROFILE: configDir,
        XDG_CONFIG_HOME: configDir,
        TMPDIR: dir,
        PATH: process.env.PATH ?? "",
      },
    },
  )
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain("non-empty rollback journal")
  expect(directoryFingerprint(path)).toEqual(before)
})
