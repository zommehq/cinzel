import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import {
  ensurePrivateDirectory,
  ensurePrivateSqliteFile,
  sqliteFilePath,
} from "./private-sqlite"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-sqlite-mode-"))
  dirs.push(dir)
  return dir
}

test("parses libSQL file URLs and ignores other schemes", () => {
  expect(sqliteFilePath("file:.data/cinzel.db")).toBe(".data/cinzel.db")
  expect(sqliteFilePath("file:/tmp/cinzel.db")).toBe("/tmp/cinzel.db")
  expect(sqliteFilePath("file:///tmp/cinzel.db")).toBe("/tmp/cinzel.db")
  expect(sqliteFilePath("file://localhost/tmp/cinzel.db")).toBe(
    "/tmp/cinzel.db",
  )
  expect(sqliteFilePath("file:///tmp/my%20db.db?authToken=secret")).toBe(
    "/tmp/my db.db",
  )
  expect(sqliteFilePath("  file::memory: ")).toBeNull()
  expect(sqliteFilePath("file::memory:?cache=shared")).toBeNull()
  expect(sqliteFilePath("http://127.0.0.1:8081")).toBeNull()
  expect(sqliteFilePath("libsql://db.example")).toBeNull()
  expect(sqliteFilePath("file://other.example/tmp/cinzel.db")).toBeNull()
})

test("creates and repairs the main file at 0600 under umask 022", () => {
  const dir = tempDir()
  const file = join(dir, "app.db")
  const wal = `${file}-wal`
  const shm = `${file}-shm`
  const previous = process.umask(0o022)
  try {
    writeFileSync(file, "keep", { mode: 0o666 })
    writeFileSync(wal, "wal", { mode: 0o666 })
    writeFileSync(shm, "shm", { mode: 0o666 })
    expect(statSync(file).mode & 0o777).toBe(0o644)
    expect(statSync(wal).mode & 0o777).toBe(0o644)

    ensurePrivateSqliteFile(`file:${file}?authToken=secret`)

    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, "utf8")).toBe("keep")
    expect(statSync(wal).mode & 0o777).toBe(0o644)
    expect(statSync(shm).mode & 0o777).toBe(0o644)
    expect(statSync(wal).isFile()).toBe(true)
  } finally {
    process.umask(previous)
  }
})

test("creates a missing file at 0600 under umask 022", () => {
  const dir = tempDir()
  const file = join(dir, "nested", "new.db")
  const previous = process.umask(0o022)
  try {
    ensurePrivateSqliteFile(`file://${file}`)
    expect(statSync(file).isFile()).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  } finally {
    process.umask(previous)
  }
})

test("sqld directory is 0700 under umask 022, including an existing one", () => {
  const dir = tempDir()
  const fresh = join(dir, "cinzel-edger.db")
  const existing = join(dir, "already")
  const previous = process.umask(0o022)
  try {
    ensurePrivateDirectory(fresh)
    expect(statSync(fresh).isDirectory()).toBe(true)
    expect(statSync(fresh).mode & 0o777).toBe(0o700)

    mkdirSync(existing, { mode: 0o777 })
    expect(statSync(existing).mode & 0o777).toBe(0o755)
    ensurePrivateDirectory(existing)
    expect(statSync(existing).isDirectory()).toBe(true)
    expect(statSync(existing).mode & 0o777).toBe(0o700)
  } finally {
    process.umask(previous)
  }
})

test("http and memory URLs do not create a file", () => {
  const dir = tempDir()
  const previous = process.umask(0o022)
  try {
    ensurePrivateSqliteFile("http://127.0.0.1:8081")
    ensurePrivateSqliteFile("file::memory:")
    ensurePrivateSqliteFile("libsql://db.example")
    expect(statSync(dir).isDirectory()).toBe(true)
  } finally {
    process.umask(previous)
  }
})
