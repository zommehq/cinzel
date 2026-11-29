import { describe, expect, it } from "vitest"
import { parseE2ePort, planE2e } from "./e2e-port"

describe("parseE2ePort", () => {
  it("treats unset and blank as default", () => {
    expect(parseE2ePort(undefined)).toBeNull()
    expect(parseE2ePort("")).toBeNull()
    expect(parseE2ePort("  ")).toBeNull()
  })
  it("accepts the 1024-65535 bounds", () => {
    expect(parseE2ePort("1024")).toBe(1024)
    expect(parseE2ePort("65535")).toBe(65535)
    expect(parseE2ePort("3110")).toBe(3110)
  })
  it.each([
    "abc",
    "1023",
    "65536",
    "0",
    "-1",
    "3110.5",
    "3e3",
    "0x1000",
    "3110 3111",
  ])("rejects %s", (value) => {
    expect(() => parseE2ePort(value)).toThrow(/E2E_PORT/)
  })
})

describe("planE2e", () => {
  it("keeps the legacy values without E2E_PORT", () => {
    expect(planE2e(undefined)).toEqual({
      port: 3000,
      custom: false,
      origin: "http://127.0.0.1:3000",
      baseUrl: "http://127.0.0.1:3000",
      signInUrl: "http://127.0.0.1:3000/sign-in",
      databaseUrl: "file:.data/cinzel-e2e.db",
      lockName: "e2e.lock",
      devLogName: "dev-server.log",
    })
  })
  it("derives url, database, lock and log from the port", () => {
    const plan = planE2e("3110")
    expect(plan.port).toBe(3110)
    expect(plan.custom).toBe(true)
    expect(plan.signInUrl).toBe("http://127.0.0.1:3110/sign-in")
    expect(plan.databaseUrl).toBe("file:.data/cinzel-e2e-3110.db")
    expect(plan.lockName).toBe("e2e-3110.lock")
    expect(plan.devLogName).toBe("dev-server-3110.log")
    expect(JSON.stringify(plan)).not.toContain("3000")
  })
  it("throws for an invalid port", () => {
    expect(() => planE2e("abc")).toThrow(/E2E_PORT/)
  })
})
