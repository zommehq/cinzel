import { type ChildProcess, spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import {
  createShutdown,
  rememberChild,
  type ShutdownDependencies,
} from "./child-shutdown"
import { processStartTime } from "./process-identity"

function fixture() {
  const handle = Object.assign(new EventEmitter(), {
    pid: 123,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess
  const deps: ShutdownDependencies = {
    startTime: vi.fn(() => "original"),
    group: vi.fn(() => [{ pid: 123, startTime: "original" }]),
    kill: vi.fn(),
    sleep: vi.fn(async () => {}),
    log: vi.fn(),
  }
  const child = rememberChild(handle, deps.startTime)
  const exit = vi.fn()
  const shutdown = createShutdown([child], deps, exit, 40, 20)
  function reap() {
    Object.defineProperty(handle, "exitCode", { value: 0, configurable: true })
    handle.emit("exit", 0, null)
  }
  return { handle, deps, child, exit, shutdown, reap }
}

describe("child shutdown", () => {
  it("TERM then KILL only while the live leader retains its identity", async () => {
    const f = fixture()
    await f.shutdown(0)
    expect(f.deps.kill).toHaveBeenNthCalledWith(1, -123, "SIGTERM")
    expect(f.deps.kill).toHaveBeenNthCalledWith(2, -123, "SIGKILL")
    expect(f.deps.startTime).toHaveBeenCalledTimes(3)
    expect(f.deps.log).toHaveBeenCalledWith(
      expect.stringContaining("did not exit"),
    )
  })
  it("rechecks changed start time before TERM", async () => {
    const f = fixture()
    vi.mocked(f.deps.startTime).mockReturnValue("replacement")
    await f.shutdown(0)
    expect(f.deps.kill).not.toHaveBeenCalled()
    expect(f.handle.kill).not.toHaveBeenCalled()
  })
  it("rechecks changed start time before KILL", async () => {
    const f = fixture()
    vi.mocked(f.deps.sleep).mockImplementation(async () => {
      vi.mocked(f.deps.startTime).mockReturnValue("replacement")
    })
    await f.shutdown(0)
    expect(f.deps.kill).toHaveBeenCalledTimes(1)
    expect(f.deps.kill).toHaveBeenCalledWith(-123, "SIGTERM")
  })
  it("refuses a child already reaped while the handle still reads alive", async () => {
    // libuv reaps every exited child before it runs their callbacks, so
    // exitCode and signalCode can still be null for a PID that is gone.
    const f = fixture()
    vi.mocked(f.deps.startTime).mockReturnValue("")
    await f.shutdown(0)
    expect(f.deps.kill).not.toHaveBeenCalled()
    expect(f.handle.kill).not.toHaveBeenCalled()
    expect(f.deps.log).toHaveBeenCalledWith(
      expect.stringContaining("identity changed or unreadable"),
    )
  })
  it("documents the accepted limit: a same-second replacement passes the check", async () => {
    // A reaped PID reused within the same lstart second reads as the
    // original. This test pins that limit so a change to it is deliberate.
    const f = fixture()
    await f.shutdown(0)
    expect(f.deps.kill).toHaveBeenCalledWith(-123, "SIGTERM")
  })
  it("an exited handle cannot use the live-leader path even with a matching time", async () => {
    const f = fixture()
    f.reap()
    vi.mocked(f.deps.group).mockReturnValue([])
    await f.shutdown(0)
    expect(f.deps.kill).not.toHaveBeenCalled()
  })
  it.each([
    null,
    [],
    [
      { pid: 123, startTime: "replacement" },
      { pid: 124, startTime: "original" },
    ],
  ])(
    "refuses absent, unreadable or reused groups after exit: %j",
    async (group) => {
      const f = fixture()
      f.reap()
      vi.mocked(f.deps.group).mockReturnValue(group)
      await f.shutdown(0)
      expect(f.deps.kill).not.toHaveBeenCalled()
    },
  )
  it("cleans stragglers after leader exit, rechecking before KILL", async () => {
    const f = fixture()
    f.reap()
    vi.mocked(f.deps.group).mockReturnValue([{ pid: 124, startTime: "worker" }])
    await f.shutdown(0)
    expect(f.deps.kill).toHaveBeenNthCalledWith(1, -123, "SIGTERM")
    expect(f.deps.kill).toHaveBeenNthCalledWith(2, -123, "SIGKILL")
  })
  it("refuses a replacement group that appears during the TERM wait", async () => {
    const f = fixture()
    vi.mocked(f.deps.sleep).mockImplementation(async () => {
      f.reap()
      vi.mocked(f.deps.group).mockReturnValue([
        { pid: 123, startTime: "replacement" },
      ])
    })
    await f.shutdown(0)
    expect(f.deps.kill).toHaveBeenCalledTimes(1)
  })
  it("collects TERM exit and skips KILL when no stragglers remain", async () => {
    const f = fixture()
    vi.mocked(f.deps.kill).mockImplementation(() => {
      f.reap()
      vi.mocked(f.deps.group).mockReturnValue([])
    })
    await f.shutdown(0)
    expect(f.deps.kill).toHaveBeenCalledTimes(1)
    expect(f.child.exited).toBe(true)
  })
  it("a second shutdown during the wait shares one round and one exit", async () => {
    const f = fixture()
    let again: Promise<void> | undefined
    vi.mocked(f.deps.sleep).mockImplementation(async () => {
      again = f.shutdown(130)
    })
    await f.shutdown(0)
    await again
    expect(f.deps.kill).toHaveBeenCalledTimes(2)
    expect(f.exit).toHaveBeenCalledExactlyOnceWith(0)
  })
  it("missing identity is marked at capture and only the handle is signaled", async () => {
    const f = fixture()
    const child = rememberChild(f.handle, () => "")
    expect(child.startTime).toBe("")
    await createShutdown([child], f.deps, f.exit, 40, 20)(1)
    expect(f.deps.kill).not.toHaveBeenCalled()
    expect(f.handle.kill).toHaveBeenNthCalledWith(1, "SIGTERM")
    expect(f.handle.kill).toHaveBeenNthCalledWith(2, "SIGKILL")
  })
  it("reports signal errors without falling back to a numeric pid", async () => {
    const f = fixture()
    vi.mocked(f.deps.kill).mockImplementation(() => {
      throw new Error("denied")
    })
    await f.shutdown(0)
    expect(f.handle.kill).not.toHaveBeenCalled()
    expect(f.deps.log).toHaveBeenCalledWith(expect.stringContaining("denied"))
  })
  it("terminates and collects a real detached child", async () => {
    const handle = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
    const child = rememberChild(handle, processStartTime)
    try {
      expect(child.startTime).not.toBe("")
      await createShutdown(
        [child],
        {
          startTime: processStartTime,
          group: () => [],
          kill: (pid, signal) => {
            process.kill(pid, signal)
          },
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          log: vi.fn(),
        },
        vi.fn(),
      )(0)
      expect(child.exited).toBe(true)
      expect(handle.signalCode).toBe("SIGTERM")
    } finally {
      // The handle is exclusively owned by this fixture; never signal a discovered PID.
      if (handle.exitCode === null && handle.signalCode === null) {
        const exited = new Promise<void>((resolve) =>
          handle.once("exit", () => resolve()),
        )
        handle.kill("SIGKILL")
        await exited
      }
    }
  })
})
