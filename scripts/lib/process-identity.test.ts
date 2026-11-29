import { describe, expect, it } from "vitest"
import { parseProcessGroup, processStartTime } from "./process-identity"

describe("process identity", () => {
  it("reads state and start time only, preserving the e2e rule", () => {
    expect(
      processStartTime(123, (pid) => {
        expect(pid).toBe(123)
        return " S Mon Nov 16 12:34:56 2026\n"
      }),
    ).toBe("Mon Nov 16 12:34:56 2026")
    expect(processStartTime(123, () => "Z Mon Nov 16 12:34:56 2026")).toBe("")
    expect(
      processStartTime(123, () => {
        throw new Error("ps denied")
      }),
    ).toBe("")
    expect(processStartTime(123, () => "")).toBe("")
  })
  it("reads all group members and refuses malformed snapshots", () => {
    const time = "Mon Nov 16 12:34:56 2026"
    expect(
      parseProcessGroup(
        `123 123 ${time}\n124 123 ${time}\n125 125 ${time}`,
        123,
      ),
    ).toEqual([
      { pid: 123, startTime: time },
      { pid: 124, startTime: time },
    ])
    expect(parseProcessGroup("", 123)).toEqual([])
    expect(
      parseProcessGroup(`123 999 ${time}\n124 123 ${time}`, 123),
    ).toBeNull()
    expect(parseProcessGroup("123 123\n", 123)).toBeNull()
    expect(parseProcessGroup(`123 123 ${time}\nbroken`, 123)).toBeNull()
  })
})
