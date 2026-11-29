import { execFileSync } from "node:child_process"

// PID plus start time, never the command name: Linux children can rename
// their main thread. Zombies count as gone. macOS and Linux only; lstart has
// one-second resolution and cannot distinguish reuse within that second.
export function processStartTime(
  pid: number,
  read = (value: number) =>
    execFileSync("ps", ["-p", String(value), "-o", "stat=", "-o", "lstart="], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString(),
): string {
  try {
    const [state = "", ...start] = read(pid).trim().split(/\s+/)
    return state.startsWith("Z") ? "" : start.join(" ")
  } catch {
    return ""
  }
}

export interface GroupMember {
  pid: number
  startTime: string
}

export function parseProcessGroup(
  output: string,
  pgid: number,
): GroupMember[] | null {
  const members: GroupMember[] = []
  for (const line of output.trim().split("\n")) {
    if (!line.trim()) continue
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line)
    if (!match) return null
    // Also inspect a reused leader PID outside the old group. Filtering only
    // by pgid would hide that replacement from the identity check.
    if (Number(match[1]) === pgid && Number(match[2]) !== pgid) return null
    if (Number(match[2]) === pgid)
      members.push({
        pid: Number(match[1]),
        startTime: match[3].trim().replace(/\s+/g, " "),
      })
  }
  return members
}

export function processGroup(pgid: number): GroupMember[] | null {
  try {
    return parseProcessGroup(
      execFileSync("ps", ["-A", "-o", "pid=,pgid=,lstart="], {
        stdio: ["ignore", "pipe", "ignore"],
      }).toString(),
      pgid,
    )
  } catch {
    return null
  }
}
