import { expect, test, vi } from "vitest"
import {
  LIVE_POLL_INTERVAL_MS,
  LIVE_POLL_MAX_BACKOFF_MS,
  type LivePollInput,
  type LivePollResult,
} from "./live-fields"
import { createLivePoller } from "./live-poller"

const result = (cursor = "next"): LivePollResult => ({
  cursor,
  events: [],
  presence: [],
  reset: false,
  overflow: false,
})
function setup() {
  let time = 0,
    visible = true,
    id = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const poll = vi.fn<(input: LivePollInput) => Promise<LivePollResult>>(
    async () => result(),
  )
  const onResult = vi.fn(),
    onStop = vi.fn()
  const controller = createLivePoller({
    poll,
    isVisible: () => visible,
    now: () => time,
    setTimeout: (run, ms) => {
      const key = ++id
      timers.set(key, { at: time + ms, run })
      return key
    },
    clearTimeout: (key) => {
      timers.delete(key)
    },
    onResult,
    onStop,
    isRelevant: (e) => e.targetId === "yes",
    scope: { type: "issue", id: "i" },
    initialCursor: "0",
  })
  async function settle() {
    for (let n = 0; n < 12; n++) await Promise.resolve()
  }
  async function advance(ms: number) {
    time += ms
    const due = [...timers].filter(([, timer]) => timer.at <= time)
    for (const [key, timer] of due) {
      timers.delete(key)
      timer.run()
      await settle()
    }
  }
  return {
    controller,
    poll,
    onResult,
    onStop,
    timers,
    advance,
    settle,
    show: (value: boolean) => {
      visible = value
      controller.visibilityChanged()
    },
  }
}
test("intervalo encadeado de três segundos e cursor atualizado", async () => {
  const h = setup()
  h.controller.start()
  await h.settle()
  expect(h.poll).toHaveBeenCalledTimes(1)
  await h.advance(LIVE_POLL_INTERVAL_MS - 1)
  expect(h.poll).toHaveBeenCalledTimes(1)
  await h.advance(1)
  expect(h.poll).toHaveBeenCalledTimes(2)
  expect(h.poll.mock.calls[1][0].cursor).toBe("next")
  h.controller.stop()
  expect(h.timers.size).toBe(0)
})
test("aba oculta não consulta e volta com poll imediato e heartbeat", async () => {
  const h = setup()
  h.show(false)
  h.controller.start()
  await h.advance(9000)
  expect(h.poll).not.toHaveBeenCalled()
  h.show(true)
  await h.settle()
  expect(h.poll).toHaveBeenCalledTimes(1)
  expect(h.poll.mock.calls[0][0].heartbeat).toBe(true)
  h.show(false)
  expect(h.timers.size).toBe(0)
  await h.advance(9000)
  expect(h.poll).toHaveBeenCalledTimes(1)
  h.show(true)
  await h.settle()
  expect(h.poll.mock.calls[1][0].heartbeat).toBe(true)
  h.controller.stop()
})
test("heartbeat só no início e a cada quinze segundos após sucesso", async () => {
  const h = setup()
  h.controller.start()
  await h.settle()
  for (let n = 0; n < 5; n++) await h.advance(LIVE_POLL_INTERVAL_MS)
  expect(h.poll.mock.calls.map(([input]) => input.heartbeat)).toEqual([
    true,
    false,
    false,
    false,
    false,
    true,
  ])
  h.controller.stop()
})
test("backoff dobra, limita e sucesso restaura intervalo e heartbeat pendente", async () => {
  const h = setup()
  h.poll.mockRejectedValue(new Error("network"))
  h.controller.start()
  await h.settle()
  for (const wait of [6000, 12000, 24000, LIVE_POLL_MAX_BACKOFF_MS]) {
    expect([...h.timers.values()][0].at).toBeGreaterThanOrEqual(wait)
    await h.advance(wait)
  }
  expect(h.poll).toHaveBeenCalledTimes(5)
  h.poll.mockResolvedValue(result())
  await h.advance(LIVE_POLL_MAX_BACKOFF_MS)
  expect(h.poll.mock.calls.at(-1)?.[0].heartbeat).toBe(true)
  await h.advance(LIVE_POLL_INTERVAL_MS)
  expect(h.poll).toHaveBeenCalledTimes(7)
  h.controller.stop()
})
test.each(["NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN"])(
  "erro %s para definitivamente",
  async (code) => {
    const h = setup()
    h.poll.mockRejectedValue({ code })
    h.controller.start()
    await h.settle()
    expect(h.onStop).toHaveBeenCalledWith("denied")
    h.show(true)
    await h.advance(30000)
    expect(h.poll).toHaveBeenCalledTimes(1)
  },
)
test.each([
  "errors.workspace.invalid",
  "errors.issue.notFound",
  "errors.project.notFound",
  "errors.team.notFound",
])("recusa serializada %s também para", async (key) => {
  const h = setup()
  h.poll.mockRejectedValue(new Error(key))
  h.controller.start()
  await h.settle()
  expect(h.onStop).toHaveBeenCalledWith("denied")
})
test("resposta velha depois de stop é ignorada e não há requests simultâneos", async () => {
  const h = setup()
  let finish!: (value: LivePollResult) => void
  h.poll.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  h.controller.start()
  await h.advance(9000)
  h.show(false)
  h.show(true)
  expect(h.poll).toHaveBeenCalledTimes(1)
  h.controller.stop()
  finish(result("old"))
  await h.settle()
  expect(h.onResult).not.toHaveBeenCalled()
  expect(h.timers.size).toBe(0)
})
test.each(["reset", "overflow"] as const)(
  "filtra eventos e sinaliza %s uma vez por resposta",
  async (flag) => {
    const h = setup()
    h.poll.mockResolvedValue({
      ...result(),
      [flag]: true,
      events: [
        {
          type: "x",
          issueId: null,
          issueParentId: null,
          issueTeamId: null,
          issueProjectId: null,
          refs: [],
          targetType: "issue",
          targetId: "yes",
        },
        {
          type: "x",
          issueId: null,
          issueParentId: null,
          issueTeamId: null,
          issueProjectId: null,
          refs: [],
          targetType: "issue",
          targetId: "no",
        },
      ],
    })
    h.controller.start()
    await h.settle()
    expect(h.onResult).toHaveBeenCalledTimes(1)
    expect(h.onResult.mock.calls[0][1]).toHaveLength(1)
    expect(h.onResult.mock.calls[0][0][flag]).toBe(true)
    h.controller.stop()
  },
)

test("geração anterior não publica sucesso depois de stop e start", async () => {
  const h = setup()
  let finish!: (value: LivePollResult) => void
  h.poll.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  h.controller.start()
  h.controller.stop()
  h.controller.start()
  expect(h.poll).toHaveBeenCalledTimes(1)
  finish(result("stale"))
  await h.settle()
  expect(h.onResult).not.toHaveBeenCalled()
  await h.advance(0)
  expect(h.poll).toHaveBeenCalledTimes(2)
  expect(h.poll.mock.calls[1][0].cursor).toBe("0")
  expect(h.onResult).toHaveBeenCalledTimes(1)
  h.controller.stop()
})

test("geração anterior não encerra nova execução com recusa atrasada", async () => {
  const h = setup()
  let reject!: (error: unknown) => void
  h.poll.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail
      }),
  )
  h.controller.start()
  h.controller.stop()
  h.controller.start()
  reject({ code: "NOT_FOUND" })
  await h.settle()
  expect(h.onStop).not.toHaveBeenCalled()
  await h.advance(0)
  expect(h.poll).toHaveBeenCalledTimes(2)
  expect(h.onResult).toHaveBeenCalledTimes(1)
  h.controller.stop()
})
