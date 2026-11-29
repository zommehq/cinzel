import { HocuspocusProviderWebsocket } from "@hocuspocus/provider"
import {
  createDecoder,
  readVarString,
  readVarUint,
  readVarUint8Array,
} from "lib0/decoding"
import { afterEach, expect, test, vi } from "vitest"
import { Awareness, applyAwarenessUpdate } from "y-protocols/awareness"
import * as Y from "yjs"
import { createCollabProvider } from "./collab-provider"

afterEach(() => vi.useRealTimers())

test("coalesces outgoing cursor frames at eight per second and keeps the final state and every edit", async () => {
  vi.useFakeTimers()
  const source = new Y.Doc()
  const receiver = new Y.Doc()
  const receivedAwareness = new Awareness(receiver)
  const frames: number[] = []
  const socket = new HocuspocusProviderWebsocket({
    autoConnect: false,
    url: "ws://127.0.0.1:3300/collab",
  })
  const provider = createCollabProvider({
    document: source,
    name: "issue:cursor-test",
    websocketProvider: socket,
    onOutgoingMessage: ({ message }) => {
      const packet = createDecoder(message.toUint8Array())
      readVarString(packet)
      const type = readVarUint(packet)
      if (type === 1) {
        frames.push(Date.now())
        applyAwarenessUpdate(
          receivedAwareness,
          readVarUint8Array(packet),
          provider,
        )
      } else if (type === 0 && readVarUint(packet) === 2) {
        Y.applyUpdate(receiver, readVarUint8Array(packet))
      }
    },
  })
  provider.attach()
  try {
    const text = source.getText("default")
    for (let sequence = 0; sequence < 1000; sequence++) {
      provider.awareness?.setLocalState({
        cursor: { head: sequence },
        user: { id: "writer" },
      })
      text.insert(text.length, ".")
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(frames).toHaveLength(8)
    expect(
      frames.every((at, index) => index === 0 || at - frames[index - 1] >= 125),
    ).toBe(true)
    expect(receivedAwareness.getStates().get(source.clientID)).toEqual({
      cursor: { head: 999 },
      user: { id: "writer" },
    })
    expect(receiver.getText("default").toString()).toBe(".".repeat(1000))
  } finally {
    provider.destroy()
    socket.destroy()
    source.destroy()
    receivedAwareness.destroy()
    receiver.destroy()
  }
})
