import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildChildEnv } from "./lib/child-env"

interface AuditResult {
  stdout: string
  stderr: string
  status: number | null
  error?: { code?: string; message?: string }
  signal?: string | null
}

const severities = ["info", "low", "moderate", "high", "critical"] as const
type Severity = (typeof severities)[number]
type AuditStatus = "CLEAN" | "VULNERABILITIES" | "AUDIT_ERROR"
type ErrorKind = "execution" | "timeout" | "protocol" | "exit" | null

interface Classification {
  status: AuditStatus
  providerExit: number | null
  errorKind: ErrorKind
  packages: number
  packageAdvisoryPairs: number
  uniqueAdvisories: number
  severityPairs: Record<Severity, number>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Classify the complete, unfiltered Bun JSON response; never infer success from exit alone. */
export function classifyAudit(result: AuditResult): Classification {
  const summary: Classification = {
    status: "AUDIT_ERROR",
    providerExit: result.status,
    errorKind: null,
    packages: 0,
    packageAdvisoryPairs: 0,
    uniqueAdvisories: 0,
    severityPairs: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
  }
  if (result.error || result.signal) {
    summary.errorKind =
      result.error?.code === "ETIMEDOUT" ? "timeout" : "execution"
    return summary
  }
  if (result.status !== 0 && result.status !== 1) {
    summary.errorKind = "exit"
    return summary
  }
  let report: unknown
  try {
    // JSON.parse rejects concatenated documents and trailing non-whitespace.
    report = JSON.parse(result.stdout)
  } catch {
    return { ...summary, errorKind: "protocol" }
  }
  if (!record(report)) return { ...summary, errorKind: "protocol" }
  const packages = Object.entries(report)
  if (packages.length === 0) {
    return result.status === 0
      ? { ...summary, status: "CLEAN" }
      : { ...summary, errorKind: "exit" }
  }
  const ids = new Set<string>()
  for (const [name, advisories] of packages) {
    if (!name.trim() || !Array.isArray(advisories) || advisories.length === 0) {
      return { ...summary, errorKind: "protocol" }
    }
    for (const advisory of advisories) {
      if (
        !record(advisory) ||
        !(
          (typeof advisory.id === "string" && advisory.id.trim().length > 0) ||
          (typeof advisory.id === "number" && Number.isSafeInteger(advisory.id))
        ) ||
        typeof advisory.severity !== "string" ||
        !severities.includes(advisory.severity as Severity) ||
        typeof advisory.title !== "string" ||
        typeof advisory.url !== "string"
      ) {
        return { ...summary, errorKind: "protocol" }
      }
      ids.add(String(advisory.id))
    }
  }
  // Count only after every package and advisory passed validation.
  for (const [, advisories] of packages) {
    for (const advisory of advisories as Array<{ severity: Severity }>) {
      summary.packageAdvisoryPairs += 1
      summary.severityPairs[advisory.severity] += 1
    }
  }
  return {
    ...summary,
    status: "VULNERABILITIES",
    packages: packages.length,
    uniqueAdvisories: ids.size,
  }
}

function main(): void {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const output = join(root, "test-results/dependency-audit")
  mkdirSync(output, { recursive: true })
  const args = ["--no-env-file", "audit", "--json"]
  let result: AuditResult = { stdout: "", stderr: "", status: null }
  let lockSha256: string | null = null
  try {
    lockSha256 = createHash("sha256")
      .update(readFileSync(join(root, "bun.lock")))
      .digest("hex")
    if (process.versions.bun !== "1.4.4") {
      result.error = { code: "UNSUPPORTED_RUNTIME" }
    } else {
      result = spawnSync(process.execPath, args, {
        cwd: root,
        env: buildChildEnv(process.env),
        encoding: "utf8",
        timeout: 90_000,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      })
      result.stdout ??= ""
      result.stderr ??= ""
    }
  } catch {
    result.error = { code: "EXECUTION_FAILED" }
  }
  const summary = classifyAudit(result)
  writeFileSync(join(output, "bun-audit.json"), result.stdout, { mode: 0o600 })
  writeFileSync(join(output, "bun-audit.stderr.log"), result.stderr, {
    mode: 0o600,
  })
  const status = {
    ...summary,
    runtime: { bun: process.versions.bun ?? null, node: process.versions.node },
    lockSha256,
    command: ["bun", ...args],
    output: "test-results/dependency-audit/",
  }
  writeFileSync(
    join(output, "status.json"),
    `${JSON.stringify(status, null, 2)}\n`,
    { mode: 0o600 },
  )
  console.log(JSON.stringify(status))
  process.exitCode =
    summary.status === "CLEAN"
      ? 0
      : summary.status === "VULNERABILITIES"
        ? 1
        : 2
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
}
