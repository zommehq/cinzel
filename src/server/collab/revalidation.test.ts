import { expect, test, vi } from "vitest"
import {
  createRevalidationQueue,
  REVALIDATION_ABANDONED_CAP,
} from "./revalidation"

test("revalidation limits actual checks to eight and expires queued work without starting it", async () => {
  vi.useFakeTimers()
  try {
    const queue = createRevalidationQueue()
    let active = 0,
      maximum = 0,
      started = 0
    const releases: Array<() => void> = []
    const runs = Array.from({ length: 20 }, () =>
      queue
        .check(async () => {
          started++
          active++
          maximum = Math.max(maximum, active)
          await new Promise<void>((resolve) => releases.push(resolve))
          active--
          return true
        }, 100)
        .catch(() => false),
    )
    expect(started).toBe(8)
    await vi.advanceTimersByTimeAsync(101)
    expect(await Promise.all(runs)).toEqual(Array(20).fill(false))
    expect(maximum).toBe(8)
    expect(queue.abandoned).toBe(8)
    for (const release of releases) release()
    await vi.runAllTimersAsync()
    expect(started).toBe(8)
    expect(queue.abandoned).toBe(0)
    expect(await queue.check(async () => true, 100)).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("a check that outlives its deadline frees the slot and counts as abandoned until it settles", async () => {
  vi.useFakeTimers()
  try {
    const queue = createRevalidationQueue()
    const releases: Array<() => void> = []
    const runs = Array.from({ length: 8 }, () =>
      queue
        .check(async () => {
          await new Promise<void>((resolve) => releases.push(resolve))
          return true
        }, 100)
        .catch(() => false),
    )
    await vi.advanceTimersByTimeAsync(101)
    expect(await Promise.all(runs)).toEqual(Array(8).fill(false))
    expect(queue.abandoned).toBe(8)
    // A new check can only start because the deadlines freed their slots,
    // not because the abandoned checks settled.
    let ninth = false
    const ninthRun = queue.check(async () => {
      ninth = true
      return true
    }, 100)
    await vi.runAllTimersAsync()
    expect(await ninthRun).toBe(true)
    expect(ninth).toBe(true)
    expect(queue.abandoned).toBe(8)
    for (const release of releases) release()
    await vi.runAllTimersAsync()
    expect(queue.abandoned).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test("expired work that never started is dropped, not counted as abandoned", async () => {
  vi.useFakeTimers()
  try {
    const queue = createRevalidationQueue()
    const releases: Array<() => void> = []
    const runs = Array.from({ length: 8 }, () =>
      queue
        .check(async () => {
          await new Promise<void>((resolve) => releases.push(resolve))
          return true
        }, 100)
        .catch(() => false),
    )
    const waiting = Array.from({ length: 12 }, () =>
      queue.check(async () => true, 100).catch(() => false),
    )
    await vi.advanceTimersByTimeAsync(101)
    expect(await Promise.all(runs)).toEqual(Array(8).fill(false))
    expect(await Promise.all(waiting)).toEqual(Array(12).fill(false))
    expect(queue.abandoned).toBe(8)
    for (const release of releases) release()
    await vi.runAllTimersAsync()
    expect(queue.abandoned).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test("a definite failure frees the slot before the deadline", async () => {
  vi.useFakeTimers()
  try {
    const queue = createRevalidationQueue()
    const releases: Array<() => void> = []
    Array.from({ length: 8 }, (_, index) =>
      queue
        .check(async () => {
          if (index === 0) throw new Error("definite")
          await new Promise<void>((resolve) => releases.push(resolve))
          return true
        }, 100)
        .catch(() => false),
    )
    const next = queue.check(async () => true, 100)
    await vi.advanceTimersByTimeAsync(50)
    await vi.runAllTimersAsync()
    expect(await next).toBe(true)
    for (const release of releases) release()
    await vi.runAllTimersAsync()
  } finally {
    vi.useRealTimers()
  }
})

test("abandoned checks that stay pending count toward the skip cap", async () => {
  vi.useFakeTimers()
  try {
    const queue = createRevalidationQueue()
    const releases: Array<Array<() => void>> = []
    for (let round = 0; round < 4; round++) {
      const batch: Array<() => void> = []
      const runs = Array.from({ length: 8 }, () =>
        queue
          .check(async () => {
            await new Promise<void>((resolve) => batch.push(resolve))
            return true
          }, 100)
          .catch(() => false),
      )
      releases.push(batch)
      await vi.advanceTimersByTimeAsync(101)
      expect(await Promise.all(runs)).toEqual(Array(8).fill(false))
    }
    // Thirty-two abandoned checks that are still pending reach the cap:
    // the hub skips the round from this count.
    expect(queue.abandoned).toBe(REVALIDATION_ABANDONED_CAP)
    expect(queue.abandoned >= REVALIDATION_ABANDONED_CAP).toBe(true)
    for (const release of releases[0]) release()
    await vi.runAllTimersAsync()
    expect(queue.abandoned).toBe(24)
  } finally {
    vi.useRealTimers()
  }
})
