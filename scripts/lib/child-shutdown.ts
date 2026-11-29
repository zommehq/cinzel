import type { ChildProcess } from "node:child_process"
import type { GroupMember } from "./process-identity"

export interface ManagedChild {
  handle: ChildProcess
  pid: number | undefined
  startTime: string
  exited: boolean
}

export interface ShutdownDependencies {
  startTime: (pid: number) => string
  group: (pgid: number) => GroupMember[] | null
  kill: (pid: number, signal: NodeJS.Signals) => void
  sleep: (ms: number) => Promise<void>
  log: (message: string) => void
}

// Whether the runtime has not reported this child's exit yet. This is not a
// reservation of the PID: libuv (Node) reaps every exited child in one loop
// before it runs their callbacks, and Bun's Linux fallback without pidfd
// reaps on another thread, so a child can already be reaped while
// `exitCode` and `signalCode` are still null. The start-time recheck right
// before each signal is what refuses a reaped or replaced PID.
function handleAlive(handle: ChildProcess): boolean {
  return (
    handle.pid !== undefined &&
    handle.exitCode === null &&
    handle.signalCode === null
  )
}

export function rememberChild(
  handle: ChildProcess,
  read: (pid: number) => string,
): ManagedChild {
  const child: ManagedChild = {
    handle,
    pid: handle.pid,
    startTime: handle.pid === undefined ? "" : read(handle.pid),
    exited: !handleAlive(handle),
  }
  handle.once("exit", () => {
    child.exited = true
  })
  handle.once("error", () => {
    if (handle.pid === undefined) child.exited = true
  })
  return child
}

function signalChild(
  child: ManagedChild,
  signal: NodeJS.Signals,
  deps: ShutdownDependencies,
): void {
  const { handle, pid, startTime } = child
  if (pid === undefined) return
  try {
    if (!startTime) {
      // Failed startup identity: only Node's own handle may target this child.
      if (handleAlive(handle)) handle.kill(signal)
      return
    }
    if (handleAlive(handle)) {
      if (deps.startTime(pid) !== startTime) {
        deps.log(
          `edger:dev: refusing ${signal} for pid ${pid}; identity changed or unreadable`,
        )
        return
      }
    } else {
      const members = deps.group(pid)
      if (
        !members?.length ||
        members.some(
          (member) => member.pid === pid && member.startTime !== startTime,
        )
      ) {
        deps.log(
          `edger:dev: skipping ${signal} for pid ${pid}; group absent, unreadable or reused`,
        )
        return
      }
    }
    // Accepted residual race, in both branches: POSIX has no atomic
    // check-and-signal for a process group (pidfd covers one process, on
    // Linux only). Between the read above and this kill, a reaped PID could
    // be reused; and since lstart has one-second resolution, a replacement
    // started in the same second as the original passes the check. Both need
    // the PID allocator to hand out this exact number within milliseconds.
    // Windows process groups are out of scope.
    deps.kill(-pid, signal)
  } catch (error) {
    deps.log(
      `edger:dev: ${signal} failed for pid ${pid}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function waitForChildren(
  children: readonly ManagedChild[],
  deps: ShutdownDependencies,
  bound: number,
): Promise<void> {
  // Exit listeners are installed at spawn, so an exit before this wait is
  // collected too. Poll group membership as descendants can outlive a leader.
  for (let elapsed = 0; elapsed < bound; ) {
    const pending = children.some(
      (child) =>
        !child.exited ||
        (child.startTime &&
          child.pid !== undefined &&
          (deps.group(child.pid)?.length ?? 0) > 0),
    )
    if (!pending) return
    const step = Math.min(20, bound - elapsed)
    await deps.sleep(step)
    elapsed += step
  }
}

export function createShutdown(
  children: readonly ManagedChild[],
  deps: ShutdownDependencies,
  finish: (code: number) => void,
  termBound = 1200,
  killBound = 300,
): (code: number) => Promise<void> {
  let pending: Promise<void> | undefined
  return (code) => {
    // Publish the promise before doing any work; reentrant signals share it.
    pending ??= Promise.resolve().then(async () => {
      for (const child of children) signalChild(child, "SIGTERM", deps)
      await waitForChildren(children, deps, termBound)
      for (const child of children) signalChild(child, "SIGKILL", deps)
      await waitForChildren(children, deps, killBound)
      for (const child of children) {
        if (!child.exited)
          deps.log(
            `edger:dev: pid ${child.pid} did not exit within shutdown bound`,
          )
      }
      finish(code)
    })
    return pending
  }
}
