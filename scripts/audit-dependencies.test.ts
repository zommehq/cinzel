import { expect, test } from "vitest"
import { classifyAudit } from "./audit-dependencies"

const advisory = (id: number | string, severity = "high") => ({
  id,
  severity,
  title: "Synthetic advisory",
  url: "https://example.test/advisory",
})
const run = (stdout: string, status = 0) =>
  classifyAudit({ stdout, status, stderr: "" })

test("real empty JSON protocol is CLEAN only with exit zero", () => {
  expect(run("{}\n")).toEqual({
    status: "CLEAN",
    providerExit: 0,
    errorKind: null,
    packages: 0,
    packageAdvisoryPairs: 0,
    uniqueAdvisories: 0,
    severityPairs: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
  })
  expect(run("{}\n", 1)).toMatchObject({
    status: "AUDIT_ERROR",
    errorKind: "exit",
  })
})

test.each([0, 1])(
  "nonempty reports remain VULNERABILITIES at exit %i",
  (status) => {
    const stdout = JSON.stringify({
      alpha: [advisory(42), advisory("shared", "low")],
      beta: [advisory("shared", "low"), advisory("42", "high")],
    })
    expect(run(stdout, status)).toEqual({
      status: "VULNERABILITIES",
      providerExit: status,
      errorKind: null,
      packages: 2,
      packageAdvisoryPairs: 4,
      uniqueAdvisories: 2,
      severityPairs: { info: 0, low: 2, moderate: 0, high: 2, critical: 0 },
    })
  },
)

test("recognizes all severity levels and string/numeric IDs", () => {
  const values = ["info", "low", "moderate", "high", "critical"]
  expect(
    run(JSON.stringify({ alpha: values.map((s, i) => advisory(i, s)) })),
  ).toMatchObject({
    status: "VULNERABILITIES",
    packageAdvisoryPairs: 5,
    uniqueAdvisories: 5,
    severityPairs: { info: 1, low: 1, moderate: 1, high: 1, critical: 1 },
  })
})

test.each([
  "",
  "no JSON",
  "{}{}",
  "{}\n{}",
  "[]",
  "null",
  "1",
  '{"alpha":{}}',
  '{"alpha":[]}',
  '{"alpha":[null]}',
  '{"alpha":[{}]}',
  JSON.stringify({ alpha: [advisory(1, "unknown")] }),
  JSON.stringify({ alpha: [advisory(1)], beta: [advisory(2), { id: 3 }] }),
  JSON.stringify({ alpha: [{ ...advisory(1), id: {} }] }),
  JSON.stringify({ alpha: [{ ...advisory(1), url: null }] }),
])("rejects malformed/multidocument/invalid shape %s as a whole", (stdout) => {
  expect(run(stdout)).toMatchObject({
    status: "AUDIT_ERROR",
    errorKind: "protocol",
    packages: 0,
    packageAdvisoryPairs: 0,
    uniqueAdvisories: 0,
  })
})

test.each(["ENOENT", "ENOBUFS", "ETIMEDOUT"])(
  "execution failure %s never becomes CLEAN",
  (code) => {
    expect(
      classifyAudit({
        stdout: "{}",
        stderr: "synthetic",
        status: 0,
        error: { code },
      }),
    ).toMatchObject({
      status: "AUDIT_ERROR",
      errorKind: code === "ETIMEDOUT" ? "timeout" : "execution",
    })
  },
)

test.each([null, 2, 127])(
  "unexpected provider exit %s is AUDIT_ERROR",
  (status) => {
    expect(
      classifyAudit({
        stdout: JSON.stringify({ alpha: [advisory(1)] }),
        stderr: "",
        status,
      }),
    ).toMatchObject({
      status: "AUDIT_ERROR",
      errorKind: "exit",
      providerExit: status,
    })
  },
)

test("a terminated provider cannot return CLEAN", () => {
  expect(
    classifyAudit({
      stdout: "{}",
      stderr: "",
      status: null,
      signal: "SIGKILL",
    }),
  ).toMatchObject({ status: "AUDIT_ERROR", errorKind: "execution" })
})
