// Cinzel collab hub: the limits fixed by the 2026-10-30 security review
// (secrev3). Each test asserts the DESIRED behaviour, so it fails on the
// current code (RED) and passes after the hub change (GREEN):
//
// 1. The sync budget is per user, not per connection only: a user may hold
//    up to ten sockets and twenty document sessions each, so the per-user
//    budget (150 units per 2 s) sums every connection of the user in this
//    process. Step 1 costs five units (its reply is a full-document
//    encodeStateAsUpdate); step 2 and updates cost one. A breach closes the
//    whole socket with collab.tooManyRequests.
// 2. The exact state-ceiling measure runs at most once per 64 KiB accepted
//    since the last one, never per individual update, and the estimate also
//    weighs the update's DeleteSet intervals (24 B each) without applying
//    the update.
// 3. A refused update closes the whole socket (every session connection of
//    it), the shadow is rebuilt lazily and once at the next validation
//    (consecutive refusals cost a single rebuild), and a fresh authentication
//    of the same user to the same document is refused for 10 s.
// 4. A socket whose outbound buffer passes 4 MiB is closed as a whole with
//    collab.tooManyRequests, checked before every step 1 is accepted and
//    across the document's connections after every accepted update (a
//    peer that never reads queues a full-document reply per step 1 without
//    bound); an honest peer that reads is never closed by it.
// 5. The live mention counts clean up only the ids of the update's own
//    delta and stay exact across a remove and a re-insert (no full-map
//    copy per accepted update).
// 6. The state weight weighs every new struct of the update at 16 B (an
//    insertion that splits an existing item grows the encoded state ~1.8x
//    its payload), so the ceiling's exact measure runs
//    and the live state stays inside the ceiling + 64 KiB + one update.
// 7. The outbound bound is checked on the socket's own send (every message
//    Hocuspocus sends to the client goes through it — sync replies, update,
//    awareness and stateless broadcasts — so a paused socket that only
//    receives awareness is terminated at the limit plus one frame), and an
//    honest reading peer is never closed by it. (secrev5, F3_AWARENESS.)
// 8. A mention whose id is an inherited Object.prototype key is written
//    with its text but never attributed (the pending never carries it), a
//    pending row poisoned by the pre-fix checkpoint is healed by open,
//    checkpoint and finalize (the invalid mentions are discarded and
//    logged), and the startup sweep isolates one bad row so startCollab
//    cannot exit over it. (secrev5, PENDING_POISON.)
// 9. The broadcast byte budget is per user (token bucket, 1.5 MiB burst,
//    128 KiB/s refill, summing every connection of the user in this process
//    like the unit budgets, so a fresh socket cannot refill it): an
//    attacker's 400 KB churn at 16 updates/s — inside the unit budgets —
//    terminates the attacker's own socket with collab.tooManyRequests, not
//    the slow or paused collaborator's (H1); an accepted step 2, update or
//    awareness packet consumes its payload in bytes, a breach of an update
//    closes the whole socket (an update cannot be dropped silently) and a
//    breach of an awareness drops the packet without a strike and without
//    closing; the budget refills by elapsed time (an honest 20 KB paste is
//    refused at exhaustion and accepted again after the window), and the
//    4 MiB outbound bound is still there, untouched. The oversized-state
//    fixtures declare a wider budget so the byte budget stays out of their
//    way (the F3 awareness test measures the outbound bound itself).

import { Buffer } from "node:buffer"
import {
  type HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider"
import { MessageType } from "@hocuspocus/server"
import { eq } from "drizzle-orm"
import * as decoding from "lib0/decoding"
import * as encoding from "lib0/encoding"
import { describe, expect, test, vi } from "vitest"
import {
  messageYjsSyncStep1,
  messageYjsSyncStep2,
  messageYjsUpdate,
} from "y-protocols/sync"
import * as Y from "yjs"
import { createCollabProvider } from "@/lib/collab-provider"
import { createIssue } from "@/server/commands/issue"
import { collabDocument, issue } from "@/server/db/schema"
import {
  COLLAB_USER_BROADCAST_BURST_BYTES,
  type CollabLog,
  collabHubStats,
  sweepPendingCollab,
} from "./hub"
import {
  active,
  appendText,
  authFrame,
  destroyProvider,
  failedProvider,
  fixture,
  login,
  PORT,
  provider,
  rawCollabSocket,
  socketConfig,
  socketPolyfill,
  waitFine,
  waitFor,
  waitForReason,
  waitSynced,
  xmlText,
} from "./hub-fixtures.test-utils"
import {
  COLLAB_MAX_OUTBOUND_BYTES,
  COLLAB_MAX_PAYLOAD_BYTES,
} from "./transport"

const CAP = 1024 * 1024 // COLLAB_MAX_STATE_BYTES in hub.ts

// The structural tests count full-state encodes of the live document; the
// wrapper passes every call through to the real implementation.
vi.mock("yjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("yjs")>()
  return {
    ...real,
    encodeStateAsUpdate: vi.fn(real.encodeStateAsUpdate),
  }
})

function encodeCalls(): Array<Array<unknown>> {
  return (Y.encodeStateAsUpdate as unknown as ReturnType<typeof vi.fn>).mock
    .calls
}

// Full-state encodes (one argument) are the ceiling's exact measures and the
// store; the sync replies use the two-argument (state vector) form.
function fullStateEncodes(from: number, to: number): number {
  return encodeCalls()
    .slice(from, to)
    .filter((args) => args.length === 1).length
}

// A raw Hocuspocus socket that authenticates one document session per rawKey
// (`document\0session`): the shape of the production client
// (createCollabProvider), which shares one socket across sessions. The
// per-connection budget of the current code is per rawKey, so several
// sessions of the same user on the same socket multiply the effective
// budget.
interface RawSessions {
  closed: Promise<{ code: number; reason: string }>
  session: (rawKey: string) => Promise<void>
  handshake: (rawKey: string) => Promise<void>
  send: (
    rawKey: string,
    kind: "step1" | "step2" | "update",
    payload: Uint8Array,
  ) => void
  awareness: (
    rawKey: string,
    clientId: number,
    clock: number,
    state: unknown,
  ) => void
  ws: import("ws").WebSocket
}

function rawSessions(ws: import("ws").WebSocket): RawSessions {
  let resolveClosed: (value: { code: number; reason: string }) => void =
    () => {}
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve
  })
  const authed = new Map<string, () => void>()
  const synced = new Map<string, () => void>()
  ws.on("close", (code, data) => {
    resolveClosed({ code, reason: data?.toString() ?? "" })
  })
  ws.on("message", (frame) => {
    const decoder = decoding.createDecoder(frame as Uint8Array)
    const rawKey = decoding.readVarString(decoder)
    const type = decoding.readVarUint(decoder)
    if (type === MessageType.Auth) {
      // Auth: success (2) then the scope, refusal (1) then the error.
      const message = decoding.readVarUint(decoder)
      if (message !== 2) return
      decoding.readVarString(decoder)
      authed.get(rawKey)?.()
      return
    }
    if (type !== MessageType.Sync) return
    const step = decoding.readVarUint(decoder)
    if (step === messageYjsSyncStep2) synced.get(rawKey)?.()
  })
  const send = (
    rawKey: string,
    kind: "step1" | "step2" | "update",
    payload: Uint8Array,
  ) => {
    const encoder = encoding.createEncoder()
    encoding.writeVarString(encoder, rawKey)
    encoding.writeVarUint(encoder, MessageType.Sync)
    encoding.writeVarUint(
      encoder,
      kind === "update"
        ? messageYjsUpdate
        : kind === "step1"
          ? messageYjsSyncStep1
          : messageYjsSyncStep2,
    )
    encoding.writeVarUint8Array(encoder, payload)
    try {
      ws.send(encoding.toUint8Array(encoder))
    } catch {
      // The socket is already closing after a budget breach; the frames the
      // test still queued do not matter, only the close does.
    }
  }
  return {
    closed,
    send,
    session: (rawKey: string) =>
      new Promise<void>((resolve) => {
        authed.set(rawKey, resolve)
        ws.send(authFrame(rawKey))
      }),
    // The handshake sends the client's step1 (empty state vector) and waits
    // for the server's step2 (the full document): the step1 is the budgeted
    // message, the step2 only confirms the session is live. The state vector
    // is one zero byte ("no clients"), not zero bytes: Yjs refuses to decode
    // an empty state vector, and a real provider never sends one either.
    handshake: (rawKey: string) =>
      new Promise<void>((resolve) => {
        synced.set(rawKey, resolve)
        send(rawKey, "step1", new Uint8Array([0]))
      }),
    // Awareness is not a sync message: the sync budgets do not count it,
    // which is exactly why a paused socket can be fed without bound through
    // it (the reviewer's F3_AWARENESS probe).
    awareness: (rawKey, clientId, clock, state) => {
      const inner = encoding.createEncoder()
      encoding.writeVarUint(inner, 1)
      encoding.writeVarUint(inner, clientId)
      encoding.writeVarUint(inner, clock)
      encoding.writeVarString(inner, JSON.stringify(state))
      const frame = encoding.createEncoder()
      encoding.writeVarString(frame, rawKey)
      encoding.writeVarUint(frame, MessageType.Awareness)
      encoding.writeVarUint8Array(frame, encoding.toUint8Array(inner))
      try {
        ws.send(encoding.toUint8Array(frame))
      } catch {
        // The socket is already closing; only the sink's close matters.
      }
    },
    ws,
  }
}

// A raw client that already holds the server's state: it answers the
// server's step1 with its diff and applies the server's step2. Every sent
// update is a delta against the writer's own previous state vector, so the
// frames stay small and arrive in order.
async function rawDiffClient(cookie: string, name: string) {
  const ws = await rawCollabSocket(cookie)
  let resolveClosed: (value: { code: number; reason: string }) => void =
    () => {}
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve
  })
  const writer = new Y.Doc()
  let serverStep2 = false
  ws.on("close", (code, data) => {
    resolveClosed({ code, reason: data?.toString() ?? "" })
  })
  ws.on("message", (frame) => {
    const decoder = decoding.createDecoder(frame as Uint8Array)
    if (decoding.readVarString(decoder) !== name) return
    if (decoding.readVarUint(decoder) !== MessageType.Sync) return
    const step = decoding.readVarUint(decoder)
    if (step === messageYjsSyncStep1) {
      const serverVector = decoding.readVarUint8Array(decoder)
      const encoder = encoding.createEncoder()
      encoding.writeVarString(encoder, name)
      encoding.writeVarUint(encoder, MessageType.Sync)
      encoding.writeVarUint(encoder, messageYjsSyncStep2)
      encoding.writeVarUint8Array(
        encoder,
        Y.encodeStateAsUpdate(writer, serverVector),
      )
      ws.send(encoding.toUint8Array(encoder))
    } else if (step === messageYjsSyncStep2 || step === messageYjsUpdate) {
      Y.applyUpdate(writer, decoding.readVarUint8Array(decoder))
      if (step === messageYjsSyncStep2) serverStep2 = true
    }
  })
  ws.send(authFrame(name))
  {
    const encoder = encoding.createEncoder()
    encoding.writeVarString(encoder, name)
    encoding.writeVarUint(encoder, MessageType.Sync)
    encoding.writeVarUint(encoder, messageYjsSyncStep1)
    encoding.writeVarUint8Array(encoder, Y.encodeStateVector(writer))
    ws.send(encoding.toUint8Array(encoder))
  }
  await waitFine(
    () => serverStep2,
    (done) => done,
    90_000,
  )
  // Sent updates are deltas against the writer's previous state vector, so
  // each frame carries only the mutation and the server applies them in
  // order.
  let sv = Y.encodeStateVector(writer)
  // Returns the sent payload (the update's bytes), for assertions on frame
  // sizes.
  const sendUpdate = (): Uint8Array => {
    const payload = Y.encodeStateAsUpdate(writer, sv)
    const encoder = encoding.createEncoder()
    encoding.writeVarString(encoder, name)
    encoding.writeVarUint(encoder, MessageType.Sync)
    encoding.writeVarUint(encoder, messageYjsUpdate)
    encoding.writeVarUint8Array(encoder, payload)
    try {
      ws.send(encoding.toUint8Array(encoder))
    } catch {
      // The socket is already closing (a refusal); the frames the test
      // still queued do not matter, only the close does.
    }
    sv = Y.encodeStateVector(writer)
    return payload
  }
  return { closed, sendUpdate, writer, ws }
}

// Removes `chars` from the start of a paragraph, walking text nodes. A
// contiguous cut inside one node is a single DeleteSet interval.
function deleteFromStart(fragment: Y.XmlFragment, chars: number): void {
  let remaining = chars
  const index = 0
  while (remaining > 0 && index < fragment.length) {
    const child = fragment.get(index)
    if (!(child instanceof Y.XmlText)) throw new Error("Expected text node")
    const take = Math.min(child.length, remaining)
    child.delete(0, take)
    remaining -= take
    if (child.length === 0) {
      fragment.delete(index, 1)
    } else {
      break
    }
  }
}

// Waits for a promise that may never settle (a socket that is never closed),
// without hanging the suite.
function resolveWithin<T>(promise: Promise<T>, ms: number, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

describe.sequential("cinzel-collab limits", () => {
  test("four sessions of one user on one socket share the per-user update budget", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({ logger: (entry) => entries.push(entry) })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const raw = rawSessions(await rawCollabSocket(cookie))
    const keys = ["s1", "s2", "s3", "s4"].map((s) => `${name}\0${s}`)
    await Promise.all(keys.map((key) => raw.session(key)))
    await Promise.all(keys.map((key) => raw.handshake(key)))
    // 35 + 35 + 35 + 28 = 133 update units; with the four handshakes (five
    // units each: step1 costs five) the user reaches 153 > 150 while no
    // single session passes its own 50-unit budget (at most 31).
    const burst: Array<[string, number]> = [
      [keys[0], 35],
      [keys[1], 35],
      [keys[2], 35],
      [keys[3], 28],
    ]
    for (const [key, count] of burst)
      for (let i = 0; i < count; i += 1)
        raw.send(key, "update", new Uint8Array([0, 0]))
    const close = await resolveWithin(raw.closed, 15_000, "no close")
    expect(close).toEqual({ code: 4403, reason: "collab.tooManyRequests" })
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.updateRate",
      ).length,
    ).toBeGreaterThanOrEqual(1)
  }, 60_000)

  test("step 1 counts five units in the per-user budget", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const raw = rawSessions(await rawCollabSocket(cookie))
    const keys = ["s1", "s2", "s3", "s4"].map((s) => `${name}\0${s}`)
    await Promise.all(keys.map((key) => raw.session(key)))
    await Promise.all(keys.map((key) => raw.handshake(key)))
    // Each session stays under its connection budget (5 + 8 * 5 = 45 <= 50),
    // but four sessions at 45 units reach 180 > 150: the fourth session
    // crosses the per-user budget on its fourth step 1 (155 > 150). Step 1
    // being free (the current code) trips neither budget. The state vector
    // is one zero byte ("no clients"), never zero bytes (Yjs refuses the
    // latter, and so does a real provider).
    const empty = new Uint8Array([0])
    for (const key of keys)
      for (let i = 0; i < 8; i += 1) raw.send(key, "step1", empty)
    const close = await resolveWithin(raw.closed, 15_000, "no close")
    expect(close).toEqual({ code: 4403, reason: "collab.tooManyRequests" })
  }, 60_000)

  test("near the ceiling 20,000 characters with editing history sync, and 100 updates measure at most once per 64 KiB", async () => {
    // This test and the next two large-document tests revalidate every
    // 22.5 s with a 22.5 s deadline, so their synchronous Yjs work cannot
    // close the socket: at the fixture's 250 ms, two rounds past their
    // 125 ms deadline closed it mid-test on a loaded CI runner.
    const f = await fixture({
      storeDebounceMs: 1_500,
      storeMaxDebounceMs: 10_000,
      revalidateMs: 45_000,
    })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const raw = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = raw.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // The first update replaces the paragraph with a single 19,999-character
    // node and bloats an attribute to 1,020,000 characters: the live state
    // lands ~8 KiB below the 1 MiB ceiling, and the frame stays under the
    // 1 MiB cap.
    raw.writer.transact(() => {
      for (let i = paragraph.length - 1; i >= 0; i -= 1) paragraph.delete(i, 1)
      paragraph.insert(0, [new Y.XmlText("x".repeat(19_999))])
      paragraph.setAttribute("bloat", "abc".repeat(340_000))
    })
    raw.sendUpdate()
    await raw.waitForApplies()
    const encodeSpy = Y.encodeStateAsUpdate as unknown as ReturnType<
      typeof vi.fn
    >
    encodeSpy.mockClear()
    // Ninety-nine small updates paced across two rate windows (the existing
    // per-connection budget allows 50 per 2 s window, and the bloat above
    // holds one unit of the first window): each deletes 512 characters at
    // the start of the paragraph and appends 512 at the end. The text stays
    // 19,999 characters, the state stays flat (deleted characters are
    // garbage collected), and each update carries ~568 bytes plus one
    // DeleteSet interval (24 B of state weight).
    // The handshake (a step 1 costing five units, a step 2) and the bloat
    // above count in the current rate window, so the bursts wait for a fresh
    // window (50 units per 2 s per connection) before they start.
    for (let burst = 0; burst < 2; burst += 1) {
      await new Promise((r) => setTimeout(r, 2_100))
      for (let i = 0; i < (burst === 0 ? 49 : 50); i += 1) {
        raw.writer.transact(() => {
          deleteFromStart(paragraph, 512)
          paragraph.insert(paragraph.length, [new Y.XmlText("k".repeat(512))])
        })
        raw.sendUpdate()
      }
    }
    await raw.waitForApplies()
    const live = f.hub.hocuspocus.documents.get(name)
    // Count only the ceiling's exact measures: one-argument encodes of a
    // document that is not the live one (the store and the shadow rebuilds
    // encode the live document, and the sync replies use the two-argument
    // state-vector form).
    const exactMeasures = encodeCalls().filter(
      (args) => args.length === 1 && (args[0] as Y.Doc | undefined) !== live,
    ).length
    // At most one exact measure per 64 KiB accepted: the whole burst weighs
    // ~58 KiB, so at most one measure in total. The current code measures on
    // most updates, because its estimate sits just below the ceiling and
    // every ~568-byte update pushes it over.
    expect(exactMeasures).toBeLessThanOrEqual(1)
    // The room survives: the 20,000-character text (now all "k") is
    // persisted by the store.
    const description = await waitFor(
      () =>
        f.db
          .select({ description: issue.description })
          .from(issue)
          .where(eq(issue.id, f.issueId)),
      (rows) =>
        rows[0]?.description !== undefined &&
        rows[0].description.length === 19_999,
      30_000,
    )
    expect(description[0].description).toBe("k".repeat(19_999))
  }, 60_000)

  test("delete-set heavy updates are weighed in the estimate and the room is discarded before the live state outruns the ceiling", async () => {
    const f = await fixture({ revalidateMs: 45_000 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const raw = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = raw.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // The reviewer's N7 case at the hub's scale: the description stays
    // 4 characters plus a ~930,000-character attribute (live state
    // ~930,000 bytes, well under the ceiling), then the writer inserts
    // 19,990 characters and deletes every other one in a single update:
    // ~32 KB of payload but ~225 KB of encoded state (9,995 DeleteSet
    // intervals). Weighing only the payload, the estimate never crosses the
    // ceiling while the live state grows far beyond it.
    raw.writer.transact(() => {
      paragraph.setAttribute("bloat", "z".repeat(963_922))
    })
    raw.sendUpdate()
    await raw.waitForApplies()
    raw.writer.transact(() => {
      const text = paragraph.get(0)
      if (!(text instanceof Y.XmlText))
        throw new Error("Fixture text node missing")
      text.insert(text.length, "a".repeat(19_990))
    })
    raw.sendUpdate()
    await raw.waitForApplies()
    const live = f.hub.hocuspocus.documents.get(name)
    if (!live) throw new Error("missing live document")
    let peak = Y.encodeStateAsUpdate(live).byteLength
    // The storm: delete every other inserted character in one transaction.
    raw.writer.transact(() => {
      const text = paragraph.get(0)
      if (!(text instanceof Y.XmlText))
        throw new Error("Fixture text node missing")
      for (let i = text.length - 1; i >= 4; i -= 2) text.delete(i, 1)
    })
    const deleteFrame = raw.sendUpdate()
    let closed: { code: number; reason: string } | undefined
    raw.closed.then((value) => {
      closed = value
    })
    const deadline = Date.now() + 15_000
    while (!closed && Date.now() < deadline) {
      const current = f.hub.hocuspocus.documents.get(name)
      if (current)
        peak = Math.max(peak, Y.encodeStateAsUpdate(current).byteLength)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const current = f.hub.hocuspocus.documents.get(name)
    if (current)
      peak = Math.max(peak, Y.encodeStateAsUpdate(current).byteLength)
    expect(closed).toEqual({ code: 4403, reason: "collab.tooLarge" })
    // The decision-2 contract: the live state never exceeds the ceiling +
    // 64 KiB + one in-flight update. Without the DeleteSet weight the live
    // state lands ~1.19 MB against a bound of ~1.15 MB.
    expect(peak).toBeLessThanOrEqual(CAP + 64 * 1024 + deleteFrame.byteLength)
  }, 60_000)

  test("a refusal closes the whole socket, rebuilds the shadow once at the next validation, and backs the user off for 10 seconds", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 30_000,
      storeMaxDebounceMs: 30_000,
    })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const seed = provider({ cookie, name })
    await waitSynced(seed.client)
    appendText(seed.document, " seed")
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(name)
          ?.getXmlFragment("default")
          .toString(),
      (value) => value?.includes(" seed") ?? false,
      10_000,
    )
    const encodeSpy = Y.encodeStateAsUpdate as unknown as ReturnType<
      typeof vi.fn
    >
    encodeSpy.mockClear()
    const raw = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = raw.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    const nested = new Y.XmlElement("paragraph")
    nested.insert(0, [new Y.XmlText("nested")])
    raw.writer.transact(() => {
      paragraph.insert(0, [nested])
    })
    const beforeRefusal = encodeCalls().length
    raw.sendUpdate()
    const close = await resolveWithin(raw.closed, 10_000, "no close")
    expect(close).toEqual({ code: 4403, reason: "collab.forbidden" })
    // The refusal itself costs no exact rebuild (lazy), and it is the only
    // refusal: the socket is closed as a whole, so no sibling session
    // re-validates the same frame.
    expect(fullStateEncodes(beforeRefusal, encodeCalls().length)).toBe(0)
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" &&
          entry.key.startsWith("collab.rejectedUpdate"),
      ).length,
    ).toBe(1)
    // An honest editor on a fresh connection types: the shadow is rebuilt
    // exactly once, at this next validation, and the edit is accepted. The
    // store is debounced far past the test (30 s) so its full-state encode
    // cannot pollute the count.
    const memberCookie = await login(f.auth, f.member.email)
    const member = provider({ cookie: memberCookie, name })
    await waitSynced(member.client)
    appendText(member.document, " survives")
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(name)
          ?.getXmlFragment("default")
          .toString(),
      (value) => value?.includes(" survives") ?? false,
      10_000,
    )
    expect(fullStateEncodes(beforeRefusal, encodeCalls().length)).toBe(1)
    // The refused user is refused again, without a database round trip, for
    // the 10-second backoff; after it expires the same user reconnects.
    const denied = failedProvider(cookie, name)
    expect(await waitForReason(denied.reason, 5_000)).toBe("collab.forbidden")
    await new Promise((resolve) => setTimeout(resolve, 10_600))
    const back = provider({ cookie, name })
    await waitSynced(back.client)
    expect(xmlText(back.document)).toContain("base seed survives")
  }, 90_000)

  test("the production client stays under the budgets: two editors of the same user plus a reconnect", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const closes: string[] = []
    const failures: string[] = []
    // The production client (createCollabProvider) over the same websocket
    // transport the browser uses: two editors of the same person on the
    // same document, typing, and a reconnect after a drop.
    const open = () => {
      socketConfig.cookie = cookie
      const websocketProvider = new HocuspocusProviderWebsocket({
        WebSocketPolyfill: socketPolyfill(),
        autoConnect: true,
        url: `ws://127.0.0.1:${PORT}/collab`,
      })
      const document = new Y.Doc()
      const client = createCollabProvider({
        document,
        name,
        token: null,
        websocketProvider,
        onAuthenticationFailed: ({ reason }) => failures.push(reason),
        onClose: ({ event }) => closes.push(event.reason),
      })
      client.attach()
      return { client, document, websocketProvider }
    }
    const first = open()
    const second = open()
    await waitSynced(first.client)
    await waitSynced(second.client)
    const type = (value: { client: HocuspocusProvider; document: Y.Doc }) =>
      appendText(value.document, " abc")
    type(first)
    type(second)
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(name)
          ?.getXmlFragment("default")
          .toString(),
      (value) => (value?.match(/ abc/g)?.length ?? 0) === 2,
      15_000,
    )
    // A drop: the first editor's socket goes away and it reconnects as a
    // fresh provider (the page remount does the same).
    first.websocketProvider.destroy()
    first.client.destroy()
    first.document.destroy()
    const again = open()
    await waitSynced(again.client)
    type(again)
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(name)
          ?.getXmlFragment("default")
          .toString(),
      (value) => (value?.match(/ abc/g)?.length ?? 0) === 3,
      15_000,
    )
    // The second editor, which never reconnected, received every update by
    // broadcast: the text ends with all three " abc" appends, in order.
    await waitFor(
      () => xmlText(second.document),
      (value) => value.includes("base abc abc abc"),
      10_000,
    )
    expect(xmlText(second.document)).toContain("base abc abc abc")
    expect(closes).not.toContain("collab.tooManyRequests")
    expect(failures).toEqual([])
    second.websocketProvider.destroy()
    second.client.destroy()
    second.document.destroy()
    again.websocketProvider.destroy()
    again.client.destroy()
    again.document.destroy()
  }, 90_000)

  test("a paused peer replying to a step-1 flood is terminated at the outbound limit before its buffer passes the limit plus the full document", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    // An internal attribute bloats the encoded state to ~600 KiB while the
    // serialized description stays 4 characters: the room stays storable at
    // teardown, and every step-1 reply enqueues the whole ~600 KiB state.
    const owner = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    await waitSynced(owner.client)
    const paragraph = owner.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    paragraph.setAttribute("bloat", "z".repeat(596_000))
    const stateBytes = await waitFor(
      () => {
        const live = f.hub.hocuspocus.documents.get(name)
        return live ? Y.encodeStateAsUpdate(live).byteLength : 0
      },
      (bytes) => bytes > 590_000,
      30_000,
    )
    destroyProvider(owner)
    // Three sessions of the same user on one socket, like the production
    // client: 15 step 1 per second (10 per session per 2 s: 50 units, 30
    // per user per 2 s: 150 units) stays inside every sync budget, so
    // without the buffer check the socket is never closed and the buffer
    // grows at ~9 MB/s (the reviewer measured ~95 MB of RSS in 12 s).
    const raw = rawSessions(
      await rawCollabSocket(await login(f.auth, f.member.email)),
    )
    const keys = ["s1", "s2", "s3"].map((s) => `${name}\0${s}`)
    await Promise.all(keys.map((key) => raw.session(key)))
    await Promise.all(keys.map((key) => raw.handshake(key)))
    // Stop reading: the peer's TCP window fills and the hub keeps queuing
    // the full-state replies in the socket's outbound buffer.
    ;(raw.ws as unknown as { _socket: { pause: () => void } })._socket.pause()
    // Let the handshakes age out of the 2 s sync windows: the flood then
    // stays inside every budget (15 step 1 per user per window: 75 units).
    await new Promise((r) => setTimeout(r, 2_100))
    const maxBuffered = () => {
      const doc = f.hub.hocuspocus.documents.get(name)
      if (!doc) return -1
      let max = 0
      for (const connection of doc.getConnections()) {
        const buffered = (
          connection.webSocket as unknown as {
            bufferedAmount?: number
          }
        ).bufferedAmount
        if (typeof buffered === "number" && buffered > max) max = buffered
      }
      return max
    }
    let peakBuffered = 0
    for (let second = 0; second < 8; second += 1) {
      for (let i = 0; i < 15; i += 1) {
        raw.send(keys[i % 3], "step1", new Uint8Array([0]))
        await new Promise((r) => setTimeout(r, 1000 / 15))
        const buffered = maxBuffered()
        if (buffered >= 0) peakBuffered = Math.max(peakBuffered, buffered)
      }
      if (
        (f.hub.hocuspocus.documents.get(name)?.getConnections().length ?? 0) ===
        0
      )
        break
    }
    // The check runs on the socket's send: the last reply is enqueued
    // while the buffer is still inside the limit, and the next send
    // terminates the socket, so the buffer holds the limit plus at most
    // the last accepted reply (the full document).
    await waitFor(
      () => f.hub.hocuspocus.documents.get(name)?.getConnections().length ?? -1,
      (n) => n <= 0,
      10_000,
    )
    expect(peakBuffered).toBeLessThanOrEqual(
      COLLAB_MAX_OUTBOUND_BYTES + stateBytes + 4096,
    )
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    // The buffer stopped growing when the socket was closed: the peak above
    // measures it through the socket, and the hub dropped the connections.
    // The pre-fix run grew ~95 MB of RSS in 12 s. Process memory is not
    // compared: the replies already sent are garbage until the GC runs, and
    // a loaded CI runner delays it (84 MB of RSS growth with the fix).
    raw.ws.terminate()
  }, 90_000)

  test("an honest peer under the same step-1 load is never closed by the buffer check", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
      // Measure outbound drain without the fixture's 125 ms auth deadline.
      // Dedicated auth/revalidation tests retain their fast timers.
      revalidateMs: 45_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    // A ~200 KiB state (internal attribute): ~2.4 MB of replies per second,
    // drained by the peer.
    const owner = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    await waitSynced(owner.client)
    const paragraph = owner.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    paragraph.setAttribute("bloat", "z".repeat(196_000))
    await waitFor(
      () => {
        const live = f.hub.hocuspocus.documents.get(name)
        return live ? Y.encodeStateAsUpdate(live).byteLength : 0
      },
      (bytes) => bytes > 190_000,
      30_000,
    )
    destroyProvider(owner)
    const raw = rawSessions(
      await rawCollabSocket(await login(f.auth, f.member.email)),
    )
    let closedResult: { code: number; reason: string } | undefined
    void raw.closed.then((result) => {
      closedResult = result
    })
    try {
      const keys = ["s1", "s2", "s3"].map((s) => `${name}\0${s}`)
      await Promise.all(keys.map((key) => raw.session(key)))
      await Promise.all(keys.map((key) => raw.handshake(key)))
      // Let the handshakes age out of the 2 s sync windows (as in the paused
      // test). At 12 step 1/s, each 2 s window costs 40 units per
      // connection and 120 per user, leaving margin below both limits.
      await new Promise((r) => setTimeout(r, 2_100))
      let peakBuffered = 0
      // Six seconds of 12 step 1 per second, with the peer reading
      // every reply: the outbound buffer drains and the socket must stay
      // open (the check must not fire on a slow but honest reader).
      for (let second = 0; second < 6; second += 1) {
        for (let i = 0; i < 12; i += 1) {
          raw.send(keys[i % 3], "step1", new Uint8Array([0]))
          await new Promise((r) => setTimeout(r, 1000 / 12))
          const doc = f.hub.hocuspocus.documents.get(name)
          if (!doc) continue
          for (const connection of doc.getConnections()) {
            const buffered = (
              connection.webSocket as unknown as {
                bufferedAmount?: number
              }
            ).bufferedAmount
            if (typeof buffered === "number" && buffered > peakBuffered)
              peakBuffered = buffered
          }
        }
      }
      expect(entries.filter((entry) => entry.type === "failure")).toEqual([])
      expect({ closedResult, readyState: raw.ws.readyState }).toEqual({
        closedResult: undefined,
        readyState: raw.ws.OPEN,
      })
      expect(
        f.hub.hocuspocus.documents.get(name)?.getConnections().length,
      ).toBe(3)
      expect(peakBuffered).toBeLessThan(COLLAB_MAX_OUTBOUND_BYTES)
      expect(
        entries.filter(
          (entry) =>
            entry.type === "failure" && entry.key === "collab.outboundBuffer",
        ),
      ).toEqual([])
    } finally {
      raw.ws.terminate()
    }
  }, 90_000)

  test("the live mention counts clean up only the update's own ids and stay exact across a remove and a re-insert", async () => {
    const f = await fixture({
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
      revalidateMs: 45_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const a = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    const b = provider({ cookie: await login(f.auth, f.member.email), name })
    await Promise.all([waitSynced(a.client), waitSynced(b.client)])
    // Baseline: the seed has no mentions, so the live count map is empty.
    expect(collabHubStats(f.hub)?.mentionCountEntries).toBe(0)
    // A inserts a mention of the third user: one 0 -> 1 transition.
    const pa = a.document.getXmlFragment("default").get(0)
    if (!(pa instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    const byA = new Y.XmlElement("mention")
    byA.setAttribute("id", f.third.userId)
    byA.setAttribute("label", "ByA")
    pa.insert(pa.length, [byA])
    await waitFor(
      () => xmlText(b.document),
      (x) => x.includes("ByA"),
      30_000,
    )
    expect(collabHubStats(f.hub)?.mentionCountEntries).toBe(1)
    // A removes it: the cleanup touches only the ids of this update's
    // delta, so the map returns to the baseline ...
    pa.delete(pa.length - 1, 1)
    await waitFor(
      () => xmlText(b.document),
      (x) => !x.includes("ByA"),
      30_000,
    )
    expect(collabHubStats(f.hub)?.mentionCountEntries).toBe(0)
    // ... and B's fresh mention is a new absent-to-present transition owned
    // by B, not a continuation of A's.
    const pb = b.document.getXmlFragment("default").get(0)
    if (!(pb instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    const byB = new Y.XmlElement("mention")
    byB.setAttribute("id", f.third.userId)
    byB.setAttribute("label", "ByB")
    pb.insert(pb.length, [byB])
    await waitFor(
      () => xmlText(a.document),
      (x) => x.includes("ByB"),
      30_000,
    )
    expect(collabHubStats(f.hub)?.mentionCountEntries).toBe(1)
    // The forced checkpoint attributes the pending mention to B.
    await storeNow(f, name)
    const pending = await waitFor(
      async () => {
        const row = await f.db.query.collabDocument.findFirst()
        return row
          ? (JSON.parse(row.pending) as {
              mentions: Array<{ by: string; userId: string }>
            })
          : null
      },
      (row) => row !== null,
      30_000,
    )
    if (!pending) throw new Error("missing pending")
    expect(pending.mentions).toEqual([
      { by: f.member.userId, userId: f.third.userId },
    ])
    destroyProvider(a)
    destroyProvider(b)
  }, 60_000)

  test("split-by-insertion updates weigh their new structs: the live state stays inside the ceiling plus 64 KiB plus one update", async () => {
    const f = await fixture({
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
      revalidateMs: 45_000,
    })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const raw = await rawDiffClientFor(cookie, name, f.hub)
    const firstText = (
      raw.writer.getXmlFragment("default").get(0) as Y.XmlElement
    ).get(0) as Y.XmlText
    // The reviewer's A3_split_small form: insert 100,000 characters, then
    // one character between every pair, in 50 updates of ~18 KB: each
    // insertion splits an existing text item, so the encoded state grows
    // ~1.8x the payload. Weighing only the payload and the DeleteSet
    // intervals (absent here), the estimate never crosses the ceiling and
    // no exact measure runs, and the live state ends ~1.6x the ceiling.
    raw.writer.transact(() => firstText.insert(0, "x".repeat(100_000)))
    let maxFrame = raw.sendUpdate().byteLength
    await raw.waitForApplies()
    let peak = 0
    const samplePeak = () => {
      const live = f.hub.hocuspocus.documents.get(name)
      if (live) peak = Math.max(peak, Y.encodeStateAsUpdate(live).byteLength)
    }
    samplePeak()
    let sent = 0
    let closed: { code: number; reason: string } | undefined
    raw.closed.then((value) => {
      closed = value
    })
    outer: for (let burst = 0; burst < 2 && sent < 50; burst += 1) {
      // The handshake and the first update hold 7 units of the fresh
      // per-connection window (50 units per 2 s): 43 splits, then a fresh
      // window, then the last 7.
      if (burst > 0) await new Promise((r) => setTimeout(r, 2_100))
      for (let i = 0; i < (burst === 0 ? 43 : 7); i += 1) {
        const batch = sent
        raw.writer.transact(() => {
          for (let j = 0; j < 1000; j += 1)
            firstText.insert(1 + (batch * 1000 + j) * 2, "y")
        })
        const frame = raw.sendUpdate()
        maxFrame = Math.max(maxFrame, frame.byteLength)
        sent += 1
        await raw.waitForApplies()
        samplePeak()
        if (closed) break outer
      }
    }
    // The discard runs in beforeSync (the triggering update is refused), so
    // the live state is the pre-update shadow; a short poll catches the
    // last accepted state before the document unloads.
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      samplePeak()
      if (closed || !f.hub.hocuspocus.documents.get(name)) break
      await new Promise((r) => setTimeout(r, 100))
    }
    // With the struct weight (16 B per new struct), the estimate crosses
    // the ceiling soon enough for the exact measure to discard the room.
    // Without it, the socket stays open and the live state ends ~1.65 MB
    // against a bound of ~1.21 MB.
    expect(closed).toEqual({ code: 4403, reason: "collab.tooLarge" })
    expect(peak).toBeLessThanOrEqual(CAP + 64 * 1024 + maxFrame)
  }, 90_000)

  test("expired per-user sync windows are swept", async () => {
    const f = await fixture()
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookies = [
      await login(f.auth, f.owner.actor.email),
      await login(f.auth, f.member.email),
      await login(f.auth, f.third.email),
    ]
    for (const cookie of cookies) {
      const client = provider({ cookie, name })
      await waitSynced(client.client)
      destroyProvider(client)
    }
    expect(collabHubStats(f.hub)?.userSyncWindows).toBe(3)
    // Past one window, the next sync sweeps every expired user window and
    // only the syncing user is kept.
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    const again = provider({ cookie: cookies[0] ?? "", name })
    await waitSynced(again.client)
    expect(collabHubStats(f.hub)?.userSyncWindows).toBe(1)
    destroyProvider(again)
  }, 30_000)

  test("awareness broadcasts into a paused socket are cut at the outbound limit, and the reading source is not closed", async () => {
    const entries: CollabLog[] = []
    // The byte budget is out of the way here: the test measures the 4 MiB
    // outbound bound itself, fed by awareness through the pending-presence
    // path (secrev5, F3_AWARENESS).
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      // The revalidation is out of the way too: the test measures the
      // outbound bound, and the 250 ms fixture default closes the
      // connections under load (the hub's auth check does not settle in
      // the interval, so both consecutive indeterminate rounds close),
      // which is not what the test measures. The bound self-terminates the
      // socket long before 45 s.
      revalidateMs: 45_000,
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
      broadcastBurstBytes: 2 ** 31,
      broadcastBytesPerSecond: 2 ** 31,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    // The reviewer's F3_AWARENESS probe: no sync traffic and no edit after
    // the handshakes, only awareness between the two sockets. The sink
    // stops reading; the source keeps sending awareness at 10 per second
    // per session (at the per-connection awareness rate; the overflow goes
    // through the delayed pending-presence path and is still broadcast).
    const cookie = await login(f.auth, f.member.email)
    const sink = rawSessions(await rawCollabSocket(cookie))
    const sinkKeys = Array.from({ length: 10 }, (_, i) => `${name}\0sink${i}`)
    await Promise.all(sinkKeys.map((key) => sink.session(key)))
    await Promise.all(sinkKeys.map((key) => sink.handshake(key)))
    const source = rawSessions(await rawCollabSocket(cookie))
    const sourceKeys = Array.from({ length: 10 }, (_, i) => `${name}\0src${i}`)
    await Promise.all(sourceKeys.map((key) => source.session(key)))
    await Promise.all(sourceKeys.map((key) => source.handshake(key)))
    ;(sink.ws as unknown as { _socket: { pause: () => void } })._socket.pause()
    let sinkClosed: { code: number; reason: string } | undefined
    sink.closed.then((value) => {
      sinkClosed = value
    })
    let sourceClosed: { code: number; reason: string } | undefined
    source.closed.then((value) => {
      sourceClosed = value
    })
    // The hub's server-side connections of the sink's sessions. The client's
    // ws object is not the one Hocuspocus holds: the transport creates the
    // server-side socket per upgrade, so the identity goes by the session's
    // message address, not by the raw socket.
    const sinkServerConns = () => {
      const doc = f.hub.hocuspocus.documents.get(name)
      if (!doc) return []
      return doc
        .getConnections()
        .filter((c) => c.messageAddress.startsWith(`${name}\0sink`))
    }
    // The source floods awareness in sub-rounds (one frame per session per
    // round); every application is broadcast to the sink's ten paused
    // sessions. The loop sends a sub-round from inside each waitFor poll —
    // so the sends keep happening while the loop observes the quantity —
    // and stops only when the outbound bound actually fires or the deadline
    // is reached. Each waitFor wakes on observed growth or the
    // collab.outboundBuffer log: the loop advances on growth, never on a
    // fixed cadence (a loaded machine may need more sub-rounds, never
    // fewer). A stagnant buffer or disappearing connections fails the test
    // immediately with that reason instead of waiting out the 45 s deadline.
    // The 45 s deadline is a safety net only, never the mechanism.
    // The F1 review finding: the 45 s clock alone passed while the bound
    // never fired (the rep-3 failure), so the loop must not depend on the
    // clock as its only driver.
    let peak = 0
    let lastSeen = 0
    const blob = "x".repeat(7_500)
    const clocks = sourceKeys.map(() => 0)
    const sinkBuffer = () => {
      let max = 0
      for (const connection of sinkServerConns()) {
        const buffered = (
          connection.webSocket as unknown as { bufferedAmount?: number }
        ).bufferedAmount
        if (typeof buffered === "number" && buffered > max) max = buffered
      }
      return max
    }
    const outboundCut = () =>
      entries.some(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      )
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (outboundCut()) break
      if (sinkServerConns().length === 0) {
        throw new Error(
          "the sink's connections disappeared before the outbound bound was logged",
        )
      }
      try {
        await waitFor(
          async () => {
            sourceKeys.forEach((key, index) => {
              const clock = (clocks[index] ?? 0) + 1
              clocks[index] = clock
              source.awareness(key, 900_000 + index, clock, { blob, n: clock })
            })
            const value = sinkBuffer()
            if (value > peak) peak = value
            return value
          },
          (value) => value > lastSeen || outboundCut(),
          2_000,
        )
      } catch {
        // No growth within the window: the buffer stopped or never started.
        // Distinguish the two failure shapes by the sink's connections.
        if (outboundCut()) break
        if (sinkServerConns().length === 0) {
          throw new Error(
            "the sink's connections disappeared before the outbound bound was logged",
          )
        }
        throw new Error(
          "the sink's buffer did not grow within 2 s and the outbound bound did not fire",
        )
      }
      lastSeen = sinkBuffer()
      if (peak > COLLAB_MAX_OUTBOUND_BYTES + 32_768) {
        // The buffer blew past the bound without the bound firing: the cut
        // is not working. Fail here, fast — not at the deadline.
        throw new Error(
          "the sink's buffer grew past the outbound bound without the bound firing",
        )
      }
    }
    if (!outboundCut()) {
      throw new Error("the outbound bound did not fire within 45 s")
    }
    // The check runs on the socket's send: the buffer holds the limit plus
    // at most the last accepted frames (an awareness frame is ~8 KiB of
    // state plus the envelope), and the socket is terminated as a whole.
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(COLLAB_MAX_OUTBOUND_BYTES + 32_768)
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    // The buffer stopped growing when the socket was terminated: the hub
    // dropped every connection of the paused socket, and with them their
    // buffers (the pre-fix run queued ~85 MB of awareness on the paused
    // socket in 12 s). Process memory is not compared: the broadcast frames
    // already sent are garbage until the GC runs, and a loaded CI runner
    // delays it (21 MB external and 84 MB of RSS growth with the fix).
    expect(sinkServerConns()).toHaveLength(0)
    // The terminate reaches the peer as soon as it reads again: the paused
    // client held the server's close in its kernel buffer.
    ;(
      sink.ws as unknown as { _socket: { resume: () => void } }
    )._socket.resume()
    await waitFor(
      () => sinkClosed,
      (value) => value !== undefined,
      15_000,
    )
    // The source socket reads its frames: the outbound bound must not close
    // it, and its sessions stay in the room. Observe the source for a
    // defined window after the peer saw the sink's close before asserting:
    // the sink and the source are independent TCP sockets, and the hub
    // closes sockets asynchronously, so a close of the source can arrive
    // after the peer saw the sink's close (the delayed-close mutant fires
    // ~50 ms past it). The 250 ms window covers a close that arrives
    // shortly after the sink's close; the absence is observable only
    // within a defined window.
    const lateClose = await Promise.race([
      source.closed,
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 250),
      ),
    ])
    expect(lateClose).toBeUndefined()
    expect(sourceClosed).toBeUndefined()
    const connsNow =
      f.hub.hocuspocus.documents.get(name)?.getConnections() ?? []
    expect(
      connsNow.filter((c) => c.messageAddress.startsWith(`${name}\0src`))
        .length,
    ).toBe(10)
    source.ws.terminate()
  }, 60_000)

  // The last text item of the first paragraph: churn targets the paragraph's
  // tail, so large insertions never collide with the fixture's base text and
  // the document never grows past the churn's own payload.
  function lastText(paragraph: Y.XmlElement): Y.XmlText {
    const text = paragraph.get(paragraph.length - 1)
    if (!(text instanceof Y.XmlText)) throw new Error("Fixture text missing")
    return text
  }

  // Counts the awareness broadcast volume a sink session actually receives,
  // in state bytes (not frames): Hocuspocus coalesces accepted awareness
  // changes into one outgoing frame per flush, so a frame count is not a
  // one-to-one measure of accepted packets, while the byte total plateaus
  // when the byte budget starts dropping them.
  function meterAwareness(
    sink: {
      ws: {
        on(event: "message", listener: (frame: unknown) => void): unknown
      }
    },
    sinkKey: string,
  ): { frames: number; bytes: number; entries: Map<number, number> } {
    const meter = { frames: 0, bytes: 0, entries: new Map<number, number>() }
    sink.ws.on("message", (frame: unknown) => {
      const decoder = decoding.createDecoder(frame as Uint8Array)
      if (decoding.readVarString(decoder) !== sinkKey) return
      if (decoding.readVarUint(decoder) !== MessageType.Awareness) return
      const payload = decoding.readVarUint8Array(decoder)
      const reader = decoding.createDecoder(payload)
      const count = decoding.readVarUint(reader)
      meter.frames += 1
      for (let i = 0; i < count; i += 1) {
        const clientId = decoding.readVarUint(reader)
        // The wire format is clientId, clock, state: the clock must be
        // consumed, or the state read desynchronizes by one varuint.
        decoding.readVarUint(reader)
        const state = decoding.readVarString(reader)
        meter.bytes += state.length
        meter.entries.set(clientId, (meter.entries.get(clientId) ?? 0) + 1)
      }
    })
    return meter
  }

  test("a 400 KB churn at 16 updates/s terminates the attacker's socket, not the paused victim's", async () => {
    // The reviewer's H1 probe: the churn fits the unit budgets (16 updates/s
    // is 32 units per 2 s against 150), so pre-fix every update was accepted
    // and broadcast to the victim, whose paused buffer crossed the 4 MiB
    // outbound bound in about a second and got terminated (a third party
    // dropping a slow collaborator). The byte budget ends the attacker
    // instead.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const attacker = await rawDiffClientFor(
      await login(f.auth, f.member.email),
      name,
      f.hub,
    )
    // The victim is a paused reader of the same room: its socket stops
    // reading while the attacker churns, so every broadcast the hub accepts
    // for the attacker accumulates in its buffer.
    const victim = rawSessions(
      await rawCollabSocket(await login(f.auth, f.third.email)),
    )
    const victimKey = `${name}\0victim`
    await victim.session(victimKey)
    await victim.handshake(victimKey)
    ;(
      victim.ws as unknown as { _socket: { pause: () => void } }
    )._socket.pause()
    let attackerClosed: { code: number; reason: string } | undefined
    attacker.closed.then((value) => {
      attackerClosed = value
    })
    let victimClosed: { code: number; reason: string } | undefined
    victim.closed.then((value) => {
      victimClosed = value
    })
    const paragraph = attacker.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // The attack: 400 KB of insert/delete churn at 16 updates/s (one
    // 400 KB frame per 100 ms), net zero on the text.
    let sent = 0
    let mode: "insert" | "delete" = "insert"
    for (let tick = 0; tick < 150 && !attackerClosed; tick += 1) {
      attacker.writer.transact(() => {
        const text = lastText(paragraph)
        if (mode === "insert") text.insert(text.length, "z".repeat(400_000))
        else text.delete(0, 400_000)
      })
      attacker.sendUpdate()
      sent += 1
      mode = mode === "insert" ? "delete" : "insert"
      await new Promise((r) => setTimeout(r, 100))
    }
    // The byte budget (1.5 MiB burst, 128 KiB/s refill) cannot carry 400 KB
    // frames at 16/s: the attacker's socket is the one that closes, as a
    // whole, with the rate's reason — and within a handful of updates.
    await waitFor(
      () => attackerClosed,
      (value) => value !== undefined,
      30_000,
    )
    expect(attackerClosed).toEqual({
      code: 4403,
      reason: "collab.tooManyRequests",
    })
    expect(sent).toBeLessThanOrEqual(12)
    // The victim's paused socket was never terminated: its buffer holds at
    // most the few accepted churn frames (well under 4 MiB), and the
    // outbound bound never fired.
    await new Promise((r) => setTimeout(r, 1_000))
    expect(victimClosed).toBeUndefined()
    const victimConns =
      f.hub.hocuspocus.documents.get(name)?.getConnections() ?? []
    expect(
      victimConns.filter((c) => c.messageAddress === victimKey),
    ).toHaveLength(1)
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ),
    ).toEqual([])
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    victim.ws.terminate()
    attacker.ws.terminate()
  }, 90_000)

  test("the broadcast byte budget refills by elapsed time, and the honest 20 KB paste is refused at exhaustion and accepted after the window", async () => {
    // Exhaustion goes through awareness, so the document (and the state
    // ceiling) stay out of the way: one session far above the per-connection
    // 10/s rate pushes 8 KiB packets at the flood rate against the 128 KiB/s
    // refill (the rate-limited packets are charged too). The loop runs until
    // the first logged drop, so slow machines just take a few more seconds,
    // not a different outcome.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.owner.actor.email)
    // The paste socket is fully handshaked before the flood so the probe
    // below has no handshake gap: its budget charge lands milliseconds after
    // the drop, where the refill has covered at most a couple of KiB.
    const source = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = source.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    const raw = rawSessions(await rawCollabSocket(cookie))
    const key = `${name}\0flood`
    await raw.session(key)
    await raw.handshake(key)
    const blob = "x".repeat(7_900)
    let clock = 0
    let drops = 0
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && drops === 0) {
      clock += 1
      raw.awareness(key, 900_000, clock, { blob, n: clock })
      await new Promise((r) => setTimeout(r, 4))
      drops = entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ).length
    }
    expect(drops).toBeGreaterThanOrEqual(1)
    // The budget is drained. The honest paste is 19,990 characters: the
    // description cap is 20,000 including the fixture's "base" paragraph the
    // document already holds (20,000 or more takes the room through the
    // too-large path, which is a different product behavior). It goes out on the pre-handshaked socket,
    // milliseconds after the drop, so the ~20 KB payload outruns whatever
    // the refill has recovered and the byte budget refuses it with the
    // whole-socket close. A paste sent after a fresh handshake cannot make
    // this call: the handshake alone refills enough budget to cover it.
    source.writer.transact(() =>
      lastText(paragraph).insert(0, "c".repeat(19_990)),
    )
    source.sendUpdate()
    let refusedClose: { code: number; reason: string } | undefined
    source.closed.then((value) => {
      refusedClose = value
    })
    await waitFor(
      () => refusedClose,
      (value) => value !== undefined,
      20_000,
    )
    expect(refusedClose).toEqual({
      code: 4403,
      reason: "collab.tooManyRequests",
    })
    // The paste was refused, so the document never grew past the description
    // cap and the room settles cleanly. After the refill window (9 s ×
    // 128 KiB/s = 1.15 MiB ≥ the ~20 KB payload) the same honest paste is
    // accepted again on another fresh socket and reaches the live document.
    await new Promise((r) => setTimeout(r, 9_000))
    const honest = await rawDiffClientFor(cookie, name, f.hub)
    const pasteParagraph = honest.writer.getXmlFragment("default").get(0)
    if (!(pasteParagraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    honest.writer.transact(() =>
      lastText(pasteParagraph).insert(0, "c".repeat(19_990)),
    )
    honest.sendUpdate()
    await honest.waitForApplies()
    const live = f.hub.hocuspocus.documents.get(name)
    if (!live) throw new Error("missing live document")
    expect(xmlText(live)).toContain("c".repeat(19_990))
    let honestClosed: { code: number; reason: string } | undefined
    honest.closed.then((value) => {
      honestClosed = value
    })
    await new Promise((r) => setTimeout(r, 500))
    expect(honestClosed).toBeUndefined()
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ),
    ).toEqual([])
  }, 90_000)

  test("the broadcast byte budget persists across the user's sockets: a fresh socket after exhaustion does not get a fresh budget", async () => {
    // The budget lives on the hub keyed by user, like the unit budgets: a
    // fresh socket cannot refill it (only elapsed time does), so a user that
    // drained the budget on one socket is still over it on the next.
    const f = await fixture({
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    const attacker = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = attacker.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // 500 KB insert/delete churn until the budget ends the socket: 500 KB
    // per frame against a 1.5 MiB burst drains within a few frames at any
    // realistic update pace (the loop is bounded so a slow machine just
    // takes more of them).
    let attackerClosed: { code: number; reason: string } | undefined
    attacker.closed.then((value) => {
      attackerClosed = value
    })
    let mode: "insert" | "delete" = "insert"
    for (let tick = 0; tick < 20 && !attackerClosed; tick += 1) {
      attacker.writer.transact(() => {
        const text = lastText(paragraph)
        if (mode === "insert") text.insert(text.length, "z".repeat(500_000))
        else text.delete(0, 500_000)
      })
      attacker.sendUpdate()
      mode = mode === "insert" ? "delete" : "insert"
      await new Promise((r) => setTimeout(r, 300))
    }
    await waitFor(
      () => attackerClosed,
      (value) => value !== undefined,
      30_000,
    )
    expect(attackerClosed).toEqual({
      code: 4403,
      reason: "collab.tooManyRequests",
    })
    // Immediately after the exhaustion, the same user's fresh socket is
    // still over the budget: the 500 KB paste (0.49 MiB, well under the
    // 1 MiB payload bound) is refused and the fresh socket closes as a
    // whole. A per-socket budget would have granted a fresh 1.5 MiB burst
    // here and let the paste through.
    const fresh = await rawDiffClientFor(cookie, name, f.hub)
    const freshParagraph = fresh.writer.getXmlFragment("default").get(0)
    if (!(freshParagraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    fresh.writer.transact(() =>
      lastText(freshParagraph).insert(0, "z".repeat(500_000)),
    )
    fresh.sendUpdate()
    let freshClosed: { code: number; reason: string } | undefined
    fresh.closed.then((value) => {
      freshClosed = value
    })
    await waitFor(
      () => freshClosed,
      (value) => value !== undefined,
      20_000,
    )
    expect(freshClosed).toEqual({
      code: 4403,
      reason: "collab.tooManyRequests",
    })
    attacker.ws.terminate()
    fresh.ws.terminate()
  }, 90_000)

  test("the broadcast byte budget is per user across sockets: a flood split over ten sockets still drains one budget", async () => {
    // A per-socket budget would hand every socket a fresh 1.5 MiB burst, so
    // ten sockets doing a 500 KB churn each would all pass. The budget lives
    // on the hub keyed by user, summing every connection of the user in this
    // process: the ten sockets share one 1.5 MiB burst, so the flood drains
    // it and most sockets close with the budget's reason. The churn is
    // insert/delete (net zero on the size) so the document stays small and
    // the state ceiling never interferes — only the byte budget closes.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.owner.actor.email)
    // Ten sockets of one user (the per-user socket cap), each a full diff
    // client so it can churn.
    const churners: Awaited<ReturnType<typeof rawDiffClientFor>>[] = []
    for (let socket = 0; socket < 10; socket += 1)
      churners.push(await rawDiffClientFor(cookie, name, f.hub))
    const closed: Array<{ code: number; reason: string } | undefined> =
      churners.map(() => undefined)
    churners.forEach((client, index) => {
      client.closed.then((value) => {
        closed[index] = value
      })
    })
    // One 500 KB insert + a (tiny) delete per socket, fired back to back so
    // the server processes them in order and the budget drains in one pass.
    // The insert carries the 500 KB payload; the delete is a few bytes (the
    // chars are one text item), so the churn is net zero on the live content
    // (the state ceiling never interferes) while each socket charges ~500 KB.
    for (const client of churners) {
      const paragraph = client.writer.getXmlFragment("default").get(0)
      if (!(paragraph instanceof Y.XmlElement))
        throw new Error("Fixture paragraph missing")
      client.writer.transact(() => {
        const text = lastText(paragraph)
        text.insert(text.length, "q".repeat(500_000))
      })
      client.sendUpdate()
      client.writer.transact(() => {
        const text = lastText(paragraph)
        text.delete(text.length - 500_000, 500_000)
      })
      client.sendUpdate()
    }
    // Ten sockets × ~500 KB = ~5 MiB against one 1.5 MiB burst. A per-socket
    // budget would hand every socket a fresh burst, so each socket's 500 KB
    // churn stays under its own burst and the budget never drains: no drop is
    // logged and no socket closes. The shared budget drains, so a drop is
    // logged and the refused sockets close. The churn is insert/delete (net
    // zero on the size) so the document stays small and the state ceiling
    // never interferes — only the byte budget closes. Drop-driven: wait until
    // the shared budget is drained (a drop is observed), then count the closes.
    await waitFor(
      () =>
        entries.filter(
          (entry) =>
            entry.type === "failure" && entry.key === "collab.broadcastBudget",
        ).length,
      (count) => count >= 1,
      45_000,
    )
    // Give the refused sockets a moment to close, then count.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    const closedCount = closed.filter(
      (value) =>
        value !== undefined && value.reason === "collab.tooManyRequests",
    ).length
    // The budget drained, so at least one socket closed with the budget's
    // reason (a per-socket budget would close zero). The first few are
    // accepted, so not all ten close.
    expect(closedCount).toBeGreaterThanOrEqual(1)
    expect(closedCount).toBeLessThan(10)
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    churners.forEach((client) => {
      client.ws.terminate()
    })
  }, 60_000)

  test("the broadcast byte budget is per user across documents: churn on one issue leaves the shared budget too small for a second issue's paste", async () => {
    // The budget is keyed by user and sums every document of the user, not
    // per document: a per-document budget would hand issue B a fresh 1.5 MiB
    // burst after issue A's churn, but the user's shared budget is already
    // spent, so B's paste is the one that is refused. Drop-driven: churn
    // issue A until the shared budget is drained (a drop is observed), then
    // paste on B immediately (within the refill window).
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const second = await createIssue(f.db, {
      actor: f.owner.actor,
      teamId: f.owner.teamId,
      title: "second",
      description: "base",
    })
    const nameA = `issue:${f.issueId}`
    const nameB = `issue:${second.id}`
    // Handshake both sockets before the churn, so the paste on B is
    // immediate (no handshake delay that would let the budget refill).
    const a = await rawDiffClientFor(cookie, nameA, f.hub)
    const b = await rawDiffClientFor(cookie, nameB, f.hub)
    try {
      const paraA = a.writer.getXmlFragment("default").get(0)
      const paraB = b.writer.getXmlFragment("default").get(0)
      if (!(paraA instanceof Y.XmlElement) || !(paraB instanceof Y.XmlElement))
        throw new Error("Fixture paragraph missing")
      // Drop-driven churn on issue A: 700 KB insert/delete cycles (net zero
      // on the size, so the state ceiling never interferes) until the shared
      // budget is drained (a drop is observed).
      const deadline = Date.now() + 60_000
      while (
        !entries.some(
          (entry) =>
            entry.type === "failure" && entry.key === "collab.broadcastBudget",
        ) &&
        Date.now() < deadline
      ) {
        a.writer.transact(() => {
          const text = lastText(paraA)
          text.insert(text.length, "a".repeat(700_000))
        })
        a.sendUpdate()
        a.writer.transact(() => {
          const text = lastText(paraA)
          text.delete(text.length - 700_000, 700_000)
        })
        a.sendUpdate()
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(
        entries.filter(
          (entry) =>
            entry.type === "failure" && entry.key === "collab.broadcastBudget",
        ).length,
      ).toBeGreaterThanOrEqual(1)
      // Immediately (within the refill window) a 900 KB paste on issue B:
      // under a per-document budget it would fit a fresh 1.5 MiB burst, but
      // the user's shared budget is already spent, so the socket closes as a
      // whole. The close has a deadline of its own: a refusal that never
      // closes must fail the test, not hang the suite, and both sockets are
      // torn down even when an assertion fails.
      b.writer.transact(() => {
        const text = lastText(paraB)
        text.insert(text.length, "b".repeat(900_000))
      })
      b.sendUpdate()
      const bClose = await resolveWithin(b.closed, 10_000, "no close")
      expect(bClose).toEqual({ code: 4403, reason: "collab.tooManyRequests" })
    } finally {
      a.ws.terminate()
      b.ws.terminate()
    }
  }, 120_000)

  test("two documents of one user share the broadcast byte burst: the second document's update is refused when the shared burst is spent", async () => {
    // The burst is one per user across all of the user's documents, not one
    // per document. With a 1 KiB burst and zero refill, issue A's update
    // spends the shared burst and issue B's no longer fits the remainder, so
    // B's socket is closed as a whole. Deterministic sizes (no drop-driven
    // churn) and a bounded wait (no timeout of its own): a per-document
    // budget would hand B a fresh burst and accept the update.
    const f = await fixture({
      broadcastBurstBytes: 1000,
      broadcastBytesPerSecond: 0,
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const second = await createIssue(f.db, {
      actor: f.owner.actor,
      teamId: f.owner.teamId,
      title: "second",
      description: "base",
    })
    const nameA = `issue:${f.issueId}`
    const nameB = `issue:${second.id}`
    const a = await rawDiffClientFor(cookie, nameA, f.hub)
    const b = await rawDiffClientFor(cookie, nameB, f.hub)
    try {
      const paraA = a.writer.getXmlFragment("default").get(0)
      const paraB = b.writer.getXmlFragment("default").get(0)
      if (!(paraA instanceof Y.XmlElement) || !(paraB instanceof Y.XmlElement))
        throw new Error("Fixture paragraph missing")
      a.writer.transact(() => {
        const text = lastText(paraA)
        text.insert(text.length, "a".repeat(600))
      })
      a.sendUpdate()
      await waitFor(
        () =>
          f.hub.hocuspocus.documents
            .get(nameA)
            ?.getXmlFragment("default")
            .toString(),
        (value) => !!value?.includes("a".repeat(600)),
        5_000,
      )
      let bClosed: { code: number; reason: string } | undefined
      b.ws.on("close", (code, data) => {
        bClosed = { code, reason: data?.toString() ?? "" }
      })
      b.writer.transact(() => {
        const text = lastText(paraB)
        text.insert(text.length, "a".repeat(500))
      })
      b.sendUpdate()
      const outcome = await waitFor(
        () => {
          const hubDoc = f.hub.hocuspocus.documents.get(nameB)
          if (
            hubDoc
              ?.getXmlFragment("default")
              .toString()
              .includes("a".repeat(500))
          )
            return "accepted"
          if (bClosed) return `closed:${bClosed.code}:${bClosed.reason}`
          return ""
        },
        (value) => value !== "",
        5_000,
      )
      expect(outcome).toBe("closed:4403:collab.tooManyRequests")
    } finally {
      a.ws.terminate()
      b.ws.terminate()
    }
  }, 20_000)

  test("a step 2 (type 1) flood also drains the byte budget, not only type 2 updates", async () => {
    // Step 2 is charged by its payload like an update (its structs are
    // broadcast to the room's peers), so an attacker that ships its churn as
    // step 2 frames — not type 2 updates — still hits the budget. The churn
    // is a 400 KB insert sent as a step 2 frame (~400 KB payload) followed by
    // the (tiny) delete of that insert, so the document stays at the seed
    // (the state ceiling never interferes) while each insert's ~400 KB
    // payload drains the user's budget.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = client.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // The diff against the writer's last sent state vector, sent as a step 2
    // frame (type 1) instead of an update (type 2).
    let sv = Y.encodeStateVector(client.writer)
    const sendStep2 = () => {
      const payload = Y.encodeStateAsUpdate(client.writer, sv)
      const encoder = encoding.createEncoder()
      encoding.writeVarString(encoder, name)
      encoding.writeVarUint(encoder, MessageType.Sync)
      encoding.writeVarUint(encoder, messageYjsSyncStep2)
      encoding.writeVarUint8Array(encoder, payload)
      sv = Y.encodeStateVector(client.writer)
      client.ws.send(encoding.toUint8Array(encoder))
    }
    let closed: { code: number; reason: string } | undefined
    client.closed.then((value) => {
      closed = value
    })
    for (let cycle = 0; cycle < 12 && !closed; cycle += 1) {
      client.writer.transact(() => {
        const text = lastText(paragraph)
        text.insert(text.length, "x".repeat(400_000))
      })
      sendStep2()
      client.writer.transact(() => {
        const text = lastText(paragraph)
        text.delete(text.length - 400_000, 400_000)
      })
      sendStep2()
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await waitFor(
      () => closed,
      (value) => value !== undefined,
      30_000,
    )
    expect(closed).toEqual({ code: 4403, reason: "collab.tooManyRequests" })
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    client.ws.terminate()
  }, 60_000)

  test("sustained honest typing is never closed by the byte budget", async () => {
    // A human types a few small updates per second: the 128 KiB/s refill
    // keeps the budget full, so the socket is never closed and the byte
    // budget never logs a drop (the flood tests drain the burst in a second;
    // typing does not). Ten seconds of real typing (a real socket, real
    // clock — a fake clock cannot drive a live WebSocket) is enough to show
    // the refill keeps up: a human types ~2.5 KB in the window, the refill
    // restores ~1.28 MiB.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = client.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    let closed: { code: number; reason: string } | undefined
    client.closed.then((value) => {
      closed = value
    })
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      // The drop is the guard's observable event: a budget that refuses the
      // typing must fail fast, not after the full window. The loop is
      // otherwise bounded by the safety-net deadline.
      if (
        entries.some(
          (entry) =>
            entry.type === "failure" && entry.key === "collab.broadcastBudget",
        )
      )
        break
      client.writer.transact(() => {
        const text = lastText(paragraph)
        text.insert(text.length, "a".repeat(50))
      })
      client.sendUpdate()
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    // Observe the socket for a window after the sustained typing: an absence
    // is only observable within a defined window, not at the instant the
    // loop ends (a late close would arrive shortly after).
    const lateClose = await Promise.race([
      client.closed,
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 250),
      ),
    ])
    expect(lateClose).toBeUndefined()
    expect(closed).toBeUndefined()
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ),
    ).toEqual([])
    client.ws.terminate()
  }, 40_000)

  test("a large honest paste near the 1 MiB payload bound passes the byte budget with the default values", async () => {
    // The burst is above the payload bound, so a single honest maximum-size
    // paste is charged without being refused: the byte budget accepts it (no
    // collab.tooManyRequests, no broadcastBudget drop). The description cap
    // is a separate product limit (the too-large path) that bounds the
    // description at checkpoint time; the paste is near that cap (the room
    // stays storeable) while the constant pin proves the byte budget's burst
    // also covers the full 1 MiB payload bound.
    expect(COLLAB_USER_BROADCAST_BURST_BYTES).toBeGreaterThan(
      COLLAB_MAX_PAYLOAD_BYTES,
    )
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = await rawDiffClientFor(cookie, name, f.hub)
    const paragraph = client.writer.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // A near-cap paste (19,990 chars over the "base" seed stays under the
    // 20,000-char description cap, so the room stays storeable at teardown).
    client.writer.transact(() => {
      const text = lastText(paragraph)
      text.insert(text.length, "p".repeat(19_990))
    })
    client.sendUpdate()
    await client.waitForApplies()
    let closed: { code: number; reason: string } | undefined
    client.closed.then((value) => {
      closed = value
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    // The byte budget accepted the paste: the socket is open and no drop was
    // logged.
    expect(closed).toBeUndefined()
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ),
    ).toEqual([])
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ),
    ).toEqual([])
    client.ws.terminate()
  }, 30_000)

  test("the broadcast byte bucket count drops on the sweep after the refill, like the sync windows", async () => {
    // The sweep runs on traffic (the next charge), like the userSyncWindows
    // sweep: two users create buckets, the refill restores them, and the
    // next charge's sweep removes the refilled buckets — so the count drops
    // from two to the one user still charging (a refilled user's bucket no
    // longer counts; it does not drop on its own while the hub is idle).
    const f = await fixture({
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookieOwner = await login(f.auth, f.owner.actor.email)
    const cookieMember = await login(f.auth, f.member.email)
    const owner = await rawDiffClientFor(cookieOwner, name, f.hub)
    const member = await rawDiffClientFor(cookieMember, name, f.hub)
    const ownerPara = owner.writer.getXmlFragment("default").get(0)
    if (!(ownerPara instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    const memberPara = member.writer.getXmlFragment("default").get(0)
    if (!(memberPara instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    // One small update per user creates both buckets.
    owner.writer.transact(() => {
      const text = lastText(ownerPara)
      text.insert(text.length, "o")
    })
    owner.sendUpdate()
    await owner.waitForApplies()
    member.writer.transact(() => {
      const text = lastText(memberPara)
      text.insert(text.length, "m")
    })
    member.sendUpdate()
    await member.waitForApplies()
    expect(collabHubStats(f.hub)?.userBroadcastBuckets).toBe(2)
    // Past one window both buckets have refilled to the burst; the owner's
    // next charge runs the sweep and removes both refilled buckets, then
    // recreates the owner's — so the count drops to the one charging user.
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    owner.writer.transact(() => {
      const text = lastText(ownerPara)
      text.insert(text.length, "o")
    })
    owner.sendUpdate()
    await owner.waitForApplies()
    expect(collabHubStats(f.hub)?.userBroadcastBuckets).toBe(1)
    owner.ws.terminate()
    member.ws.terminate()
  }, 30_000)

  test("an awareness the byte budget cannot cover is dropped, not the socket: no strike and no outbound close", async () => {
    // The drop is exercised on the normal branch only: ten sessions at 9
    // awareness per second each (under the per-connection 10/s rate, so no
    // packet takes the rate-limited pending-presence branch) push 7.9 KiB
    // states (just under the 8 KiB awareness-state limit, so they are valid
    // and charged, not rejected) against the 128 KiB/s refill. After the
    // burst drains, the packets are dropped without a strike and without
    // closing: the source socket stays open and no awarenessRejected is
    // logged. Hocuspocus coalesces the broadcasts (one frame per flush,
    // several clients per frame), so the drop is the discriminator, not the
    // sink's frame count. Drop-driven: flood until the shared budget is
    // drained (a drop is observed), so the test is robust to the flood's
    // wall-clock rate.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      // Out of the way, like the other tests that measure a dropped or
      // terminated socket: the 250 ms default closes connections whose auth
      // check does not settle in the interval, which is not what the test
      // measures.
      revalidateMs: 45_000,
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.member.email)
    const source = rawSessions(await rawCollabSocket(cookie))
    const sessions = Array.from({ length: 10 }, (_, i) => `${name}\0a${i}`)
    await Promise.all(sessions.map((key) => source.session(key)))
    await Promise.all(sessions.map((key) => source.handshake(key)))
    const sink = rawSessions(
      await rawCollabSocket(await login(f.auth, f.third.email)),
    )
    const sinkKey = `${name}\0sink`
    await sink.session(sinkKey)
    await sink.handshake(sinkKey)
    const blob = "x".repeat(7_900)
    const clocks = sessions.map(() => 0)
    const lastSent = sessions.map(() => 0)
    const t0 = Date.now()
    const deadline = t0 + 60_000
    while (Date.now() < deadline) {
      const now = Date.now()
      sessions.forEach((key, index) => {
        if (now - (lastSent[index] ?? 0) < 110) return
        lastSent[index] = now
        const clock = (clocks[index] ?? 0) + 1
        clocks[index] = clock
        source.awareness(key, 900_000 + index, clock, { blob, n: clock })
      })
      // Drop-driven: stop as soon as the shared budget is drained (a drop
      // is observed), so the test is robust to the flood's wall-clock rate.
      if (
        entries.some(
          (entry) =>
            entry.type === "failure" && entry.key === "collab.broadcastBudget",
        )
      )
        break
      await new Promise((r) => setTimeout(r, 50))
    }
    // The budget drained, so a drop is logged (the excess awareness was
    // dropped, not broadcast).
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    // The source socket was never closed by the drops, and no strike
    // accumulated (a strike closes with collab.forbidden after two invalid
    // packets; the drops are not invalid packets). Observe the source for a
    // window after the drop — an absence is only observable within a
    // defined window, not at the instant the loop ends.
    let sourceClosed: { code: number; reason: string } | undefined
    source.closed.then((value) => {
      sourceClosed = value
    })
    const lateClose = await Promise.race([
      source.closed,
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 250),
      ),
    ])
    expect(lateClose).toBeUndefined()
    expect(sourceClosed).toBeUndefined()
    expect(
      entries.filter((entry) => entry.type === "awarenessRejected"),
    ).toEqual([])
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ),
    ).toEqual([])
    source.ws.terminate()
    sink.ws.terminate()
  }, 90_000)

  test("the pending-presence overflow of the rate-limited awareness also consumes the user's budget", async () => {
    // One session far above the per-connection 10/s rate: packets 11+ of
    // every second window take the rate-limited branch and are broadcast
    // through the delayed pending-presence path. Only the normal branch is
    // capped at 10 packets/s (80 KiB/s, under the 128 KiB/s refill), so a
    // flood that drains the budget in eight seconds proves the rate-limited
    // packets consume it too: without that charge the sustainable rate would
    // never drain the burst and a fresh socket of the same user could still
    // paste 500 KB, which the probe at the end of the test refuses.
    const entries: CollabLog[] = []
    const f = await fixture({
      logger: (entry) => entries.push(entry),
      revalidateMs: 45_000,
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    const cookie = await login(f.auth, f.member.email)
    const source = rawSessions(await rawCollabSocket(cookie))
    const sourceKey = `${name}\0src`
    await source.session(sourceKey)
    await source.handshake(sourceKey)
    const sink = rawSessions(
      await rawCollabSocket(await login(f.auth, f.third.email)),
    )
    const sinkKey = `${name}\0sink`
    await sink.session(sinkKey)
    await sink.handshake(sinkKey)
    const meter = meterAwareness(sink, sinkKey)
    const blob = "x".repeat(7_900)
    let clock = 0
    let sent = 0
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      clock += 1
      source.awareness(sourceKey, 900_000, clock, { blob, n: clock })
      sent += 1
      // No pacing: the session runs far above the per-connection 10/s
      // awareness rate, so every second window floods the pending-presence
      // path (packets 11+ are rate-limited), and the flood outruns the
      // refill on any machine fast enough to send one packet per tick.
      await new Promise((r) => setTimeout(r, 4))
    }
    // The awareness still flowed (the normal branch plus the
    // pending-presence flush broadcast real states), and the drops were
    // logged.
    // Health check only: the awareness still flowed (the normal branch plus
    // the pending-presence flush broadcast real states). The floors are low
    // on purpose — the hub cannot sustain the full flood rate, so the
    // broadcast volume scales with how far behind the loop falls, and the
    // probe below is what the test actually guards.
    expect(sent).toBeGreaterThan(300)
    expect(meter.bytes).toBeGreaterThan(80_000)
    // The rate-limited branch coalesces to one pending-presence flush per
    // window, so the sink's volume cannot distinguish the charge — the
    // probe is the budget balance itself: at this flood rate (well over
    // 100 packets/s) the rate-limited packets alone drain the burst within
    // the first second, so by the end of the 8 s window the same user's
    // fresh socket cannot paste 500 KB: the whole-socket close is the byte
    // budget refusing the update. Without the charge the normal branch
    // (80 KiB/s) stays under the 128 KiB/s refill, the bucket stays at its
    // full 1.5 MiB burst, and the paste would land — so the refusal is the
    // mutation the test guards.
    const fresh = await rawDiffClientFor(cookie, name, f.hub)
    const freshParagraph = fresh.writer.getXmlFragment("default").get(0)
    if (!(freshParagraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    fresh.writer.transact(() =>
      lastText(freshParagraph).insert(0, "z".repeat(500_000)),
    )
    fresh.sendUpdate()
    let freshClosed: { code: number; reason: string } | undefined
    fresh.closed.then((value) => {
      freshClosed = value
    })
    await waitFor(
      () => freshClosed,
      (value) => value !== undefined,
      20_000,
    )
    expect(freshClosed).toEqual({
      code: 4403,
      reason: "collab.tooManyRequests",
    })
    // Observe the source for a window after the refusal: an absence is
    // only observable within a defined window, not at the instant the
    // fresh socket closed.
    let sourceClosed: { code: number; reason: string } | undefined
    source.closed.then((value) => {
      sourceClosed = value
    })
    const lateClose = await Promise.race([
      source.closed,
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 250),
      ),
    ])
    expect(lateClose).toBeUndefined()
    expect(sourceClosed).toBeUndefined()
    expect(
      entries.filter((entry) => entry.type === "awarenessRejected"),
    ).toEqual([])
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.outboundBuffer",
      ),
    ).toEqual([])
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.broadcastBudget",
      ).length,
    ).toBeGreaterThanOrEqual(1)
    source.ws.terminate()
    sink.ws.terminate()
    fresh.ws.terminate()
  }, 90_000)

  test("a literal mention with an inherited Object.prototype id never enters the pending, and a poisoned row survives the startup sweep", async () => {
    for (const id of ["constructor", "toString"]) {
      const entries: CollabLog[] = []
      const f = await fixture({
        logger: (entry) => entries.push(entry),
        storeDebounceMs: 600_000,
        storeMaxDebounceMs: 600_000,
      })
      active.add(f)
      const name = `issue:${f.issueId}`
      const attacker = provider({
        cookie: await login(f.auth, f.member.email),
        name,
      })
      await waitSynced(attacker.client)
      // The reviewer's PENDING_POISON probe: a literal block carries the
      // mention text, but the id is an inherited Object.prototype key. The
      // text is written as-is; the id must not enter the pending, where a
      // plain-object inserter lookup would resolve it to a function that
      // JSON.stringify drops, poisoning the row for every later read.
      const lit = new Y.XmlElement("literalMarkdown")
      lit.insert(0, [new Y.XmlText(`[@x](mention:${id})`)])
      attacker.document.getXmlFragment("default").insert(1, [lit])
      await waitFor(
        () => {
          const live = f.hub.hocuspocus.documents.get(name)
          return live ? live.getXmlFragment("default").toString() : ""
        },
        (xml) => xml.toLowerCase().includes("literalmarkdown"),
        20_000,
      )
      await storeNow(f, name)
      const row = await f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      })
      expect(JSON.parse(row?.pending ?? "null")).toEqual({
        contributors: [f.member.userId],
        mentions: [],
      })
      expect(
        (
          await f.db.query.issue.findFirst({
            where: eq(issue.id, f.issueId),
          })
        )?.description,
      ).toContain(`[@x](mention:${id})`)
      // The next honest edit checkpoints over the row without failing.
      appendText(attacker.document, " later")
      await waitFor(
        () => {
          const live = f.hub.hocuspocus.documents.get(name)
          return live ? live.getXmlFragment("default").toString() : ""
        },
        (xml) => xml.includes(" later"),
        20_000,
      )
      await storeNow(f, name)
      expect(
        entries.filter(
          (entry) =>
            entry.type === "storeFailed" && entry.issueId === f.issueId,
        ),
      ).toEqual([])
      // A row already poisoned in the database (as the pre-fix checkpoint
      // wrote it) is read by the next checkpoint, which discards the
      // invalid mention, logs it and rewrites the row.
      const poisoned = JSON.stringify({
        contributors: [f.member.userId],
        mentions: [{ userId: id }],
      })
      await f.db
        .update(collabDocument)
        .set({ pending: poisoned })
        .where(eq(collabDocument.targetId, f.issueId))
      appendText(attacker.document, " healed")
      await waitFor(
        () => {
          const live = f.hub.hocuspocus.documents.get(name)
          return live ? live.getXmlFragment("default").toString() : ""
        },
        (xml) => xml.includes(" healed"),
        20_000,
      )
      await storeNow(f, name)
      const healed = await f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      })
      expect(JSON.parse(healed?.pending ?? "null")).toEqual({
        contributors: [f.member.userId],
        mentions: [],
      })
      expect(
        entries.some(
          (entry) =>
            entry.type === "failure" &&
            entry.key === "collab.pendingInvalidMention" &&
            entry.issueId === f.issueId,
        ),
      ).toBe(true)
      // The startup sweep finalizes the row instead of throwing over it.
      await sweepPendingCollab(f.db)
      const cleared = await f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      })
      expect(JSON.parse(cleared?.pending ?? "null")).toEqual({
        contributors: [],
        mentions: [],
      })
      destroyProvider(attacker)
    }
    // The sweep isolates one issue: a row whose issue does not exist logs
    // the issue's id and the error's key (never the text) and the sweep
    // continues, so startCollab cannot exit over a bad row.
    const f = await fixture({
      storeDebounceMs: 600_000,
      storeMaxDebounceMs: 600_000,
    })
    active.add(f)
    const orphanId = "orphan-not-an-issue"
    await f.db.insert(collabDocument).values({
      targetType: "issue",
      targetId: orphanId,
      workspaceId: f.owner.workspaceId,
      state: Buffer.from([1]),
      generation: "generation",
      baseMarkdownHash: "hash",
      pending: JSON.stringify({
        contributors: [f.owner.userId],
        mentions: [],
      }),
      pendingVersion: 0,
      updatedAt: new Date(),
    })
    const logged: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logged.push(args.join(" "))
    })
    let sweepError: unknown
    try {
      await sweepPendingCollab(f.db)
    } catch (error) {
      sweepError = error
    } finally {
      spy.mockRestore()
    }
    expect(sweepError).toBeUndefined()
    expect(
      logged.some(
        (line) =>
          line.includes(`"issueId":"${orphanId}"`) &&
          line.includes("errors.issue.notFound"),
      ),
    ).toBe(true)
  }, 90_000)
})

// Forces a store of the live document (the fixture keeps the store
// debounced far past the test). The hub's store hook runs the writer, so
// the document's checkpoints land in `collabDocument`.
async function storeNow(
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
): Promise<void> {
  const live = f.hub.hocuspocus.documents.get(name)
  if (!live) throw new Error("missing live document")
  await f.hub.hocuspocus.storeDocumentHooks(
    live,
    {
      clientsCount: live.getConnectionsCount(),
      document: live,
      documentName: name,
      instance: f.hub.hocuspocus,
      lastContext: undefined as never,
      lastTransactionOrigin: undefined,
    },
    true,
  )
}

// Wraps rawDiffClient with a waiter that reads the hub's live document:
// it resolves when the live state vector covers the client's, i.e. every
// sent update was applied (or the document was unloaded).
async function rawDiffClientFor(
  cookie: string,
  name: string,
  hub: { hocuspocus: { documents: Map<string, Y.Doc> } },
) {
  const value = await rawDiffClient(cookie, name)
  const documents = hub.hocuspocus.documents
  return {
    ...value,
    waitForApplies: (timeout = 30_000) =>
      waitFor(
        () => {
          const current = documents.get(name)
          if (!current) return true
          // The client is contained in the server when no item of the client
          // is missing on the server. State vectors are varuint-encoded (not
          // comparable as byte pairs), and the delete-set part of the diff
          // legitimately never converges to zero: an item's delete record
          // lives on the deleting document's delete set and does not
          // propagate to peers through `encodeStateAsUpdate` (the peers learn
          // the deletion from the item's tombstone instead). Only missing
          // structs mean the update has not been applied yet.
          const diff = Y.decodeUpdate(
            Y.encodeStateAsUpdate(value.writer, Y.encodeStateVector(current)),
          )
          return diff.structs.length === 0
        },
        (done) => done,
        timeout,
      ),
  }
}
