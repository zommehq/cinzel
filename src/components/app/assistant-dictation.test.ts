import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createDictationController,
  type DictationInsertAction,
  DictationTranscriptionError,
  formatDictationClock,
  pickRecordingMimeType,
  transcribeAudioBlob,
} from "./assistant-dictation"

describe("formatDictationClock", () => {
  it("formats M:SS / 1:00", () => {
    expect(formatDictationClock(0)).toBe("0:00 / 1:00")
    expect(formatDictationClock(7_000)).toBe("0:07 / 1:00")
    expect(formatDictationClock(5_950)).toBe("0:05 / 1:00")
    expect(formatDictationClock(59_999)).toBe("0:59 / 1:00")
    expect(formatDictationClock(60_000)).toBe("1:00 / 1:00")
    expect(formatDictationClock(61_500)).toBe("1:01 / 1:00")
  })
})

describe("pickRecordingMimeType", () => {
  it("returns the first supported candidate", () => {
    expect(pickRecordingMimeType((mime) => mime === "audio/webm")).toBe(
      "audio/webm",
    )
    expect(
      pickRecordingMimeType(
        (mime) => mime === "audio/ogg;codecs=opus" || mime === "audio/ogg",
      ),
    ).toBe("audio/ogg;codecs=opus")
  })

  it("returns null when nothing is supported", () => {
    expect(pickRecordingMimeType(() => false)).toBeNull()
  })

  it("never offers a type outside the server's duration contract (no mp4)", () => {
    // Safari's recorder offers audio/mp4, but the server refuses it: a
    // candidate outside the contract would trade a clean "unsupported" for
    // a guaranteed upload failure.
    expect(pickRecordingMimeType((mime) => mime === "audio/mp4")).toBeNull()
    expect(pickRecordingMimeType(() => true)).toBe("audio/webm;codecs=opus")
  })
})

describe("transcribeAudioBlob", () => {
  it("resolves with the transcript of a 200 { text } body", async () => {
    const fetchImpl = (async () =>
      Response.json({ text: "olá mundo", model: "fake" })) as typeof fetch
    const text = await transcribeAudioBlob(
      new Blob(["audio"], { type: "audio/webm" }),
      { fetchImpl },
    )
    expect(text).toBe("olá mundo")
  })

  it("sends the raw recording body with its content type", async () => {
    let seenBody: unknown
    let seenType: string | null = null
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      seenBody = init?.body
      seenType =
        (init?.headers as Record<string, string> | undefined)?.[
          "content-type"
        ] ?? null
      return Response.json({ text: "ok" })
    }) as typeof fetch
    const blob = new Blob(["abc"], { type: "audio/webm;codecs=opus" })
    await expect(transcribeAudioBlob(blob, { fetchImpl })).resolves.toBe("ok")
    expect(seenBody).toBe(blob)
    expect(seenType).toBe("audio/webm;codecs=opus")
  })

  it("maps a 429 refusal to the body's known key", async () => {
    const fetchImpl = (async () =>
      Response.json(
        { code: "RATE_LIMITED", key: "errors.ai.rateLimited" },
        { status: 429 },
      )) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl }),
    ).rejects.toMatchObject({ key: "errors.ai.rateLimited" })
  })

  it("falls back to the status mapping when the body is unreadable", async () => {
    const fetchImpl = (async () =>
      new Response("capacity", { status: 503 })) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl }),
    ).rejects.toMatchObject({ key: "errors.ai.capacity" })
    const notFound = (async () =>
      new Response("bad", { status: 400 })) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl: notFound }),
    ).rejects.toMatchObject({ key: "errors.ai.promptInvalid" })
    const tooLarge = (async () =>
      new Response("bad", { status: 413 })) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl: tooLarge }),
    ).rejects.toMatchObject({ key: "errors.ai.audioTooLarge" })
  })

  it("refuses an unknown 4xx key and an unreadable success body", async () => {
    const unknownKey = (async () =>
      Response.json({ key: "not.a.real.key" }, { status: 400 })) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl: unknownKey }),
    ).rejects.toMatchObject({ key: "errors.ai.promptInvalid" })
    const notJson = (async () =>
      new Response("plain", { status: 200 })) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl: notJson }),
    ).rejects.toMatchObject({ key: "errors.ai.providerFailed" })
  })

  it("maps a network failure to providerFailed, and rethrows a client abort", async () => {
    const failing = (async () => {
      throw new TypeError("network down")
    }) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), { fetchImpl: failing }),
    ).rejects.toBeInstanceOf(DictationTranscriptionError)
    const controller = new AbortController()
    controller.abort()
    const aborting = (async () => {
      throw new DOMException("aborted", "AbortError")
    }) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"]), {
        fetchImpl: aborting,
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted")
  })

  it("a body that stalls after the headers still trips the client deadline", async () => {
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null =
      null
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        // Enqueues nothing: the body read hangs until the abort.
        bodyController = controller
      },
    })
    // What a real fetch does when its signal fires mid-body: the
    // in-flight consumption rejects with the abort reason.
    const fetchImpl = ((_input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener(
        "abort",
        () =>
          bodyController?.error(init?.signal?.reason ?? new Error("aborted")),
        { once: true },
      )
      return Promise.resolve(
        new Response(stalled, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
    }) as typeof fetch
    await expect(
      transcribeAudioBlob(new Blob(["a"], { type: "audio/webm" }), {
        fetchImpl,
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({ key: "errors.ai.providerFailed" })
  })

  it("a client abort during the body read rethrows the abort", async () => {
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null =
      null
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller
      },
    })
    const fetchImpl = ((_input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener(
        "abort",
        () =>
          bodyController?.error(init?.signal?.reason ?? new Error("aborted")),
        { once: true },
      )
      return Promise.resolve(
        new Response(stalled, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
    }) as typeof fetch
    const controller = new AbortController()
    const pending = transcribeAudioBlob(new Blob(["a"]), {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 60_000,
    })
    setTimeout(() => controller.abort(), 20)
    await expect(pending).rejects.toThrow("aborted")
  })
})

// ---- controller state machine ----------------------------------------------

interface RecorderInstance {
  ondataavailable: ((event: { data: Blob; size: number }) => void) | null
  onstop: (() => void) | null
  start: () => void
  stop: () => void
}

function stubMediaRecorder(globalObject: Record<string, unknown>) {
  class FakeRecorder {
    ondataavailable: RecorderInstance["ondataavailable"] = null
    onstop: RecorderInstance["onstop"] = null
    constructor(
      private readonly stream: unknown,
      private readonly options: { mimeType?: string } | undefined,
    ) {
      void this.stream
      void this.options
    }
    start() {
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(["fake-audio"]), size: 10 })
      })
    }
    stop() {
      queueMicrotask(() => this.onstop?.())
    }
    static isTypeSupported(mime: string) {
      return mime === "audio/webm;codecs=opus"
    }
  }
  globalObject.MediaRecorder = FakeRecorder
}

const fakeTranscribe: typeof fetch = async () =>
  Response.json({ text: "transcrição de teste", model: "fake" })

function makeStream() {
  const track = { stop: () => undefined }
  const stream = { getTracks: () => [track] } as unknown as MediaStream
  return stream
}

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setTimeout(r, 0))
}

describe("createDictationController", () => {
  const previousMediaRecorder = (globalThis as Record<string, unknown>)
    .MediaRecorder

  afterEach(() => {
    if (previousMediaRecorder === undefined)
      delete (globalThis as Record<string, unknown>).MediaRecorder
    else;
    ;(globalThis as Record<string, unknown>).MediaRecorder =
      previousMediaRecorder
  })

  it("reports unsupported when MediaRecorder is missing", async () => {
    delete (globalThis as Record<string, unknown>).MediaRecorder
    const errors: unknown[] = []
    const controller = createDictationController({
      onError: (error) => errors.push(error),
      onTranscript: () => {
        throw new Error("no transcription expected")
      },
    })
    controller.start()
    await flush()
    expect(controller.status()).toBe("idle")
    expect(controller.error()).toBe("unsupported")
    expect(errors).toEqual(["unsupported"])
  })

  it("reports permission when getUserMedia is denied", () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const seen: unknown[] = []
    const controller = createDictationController({
      getUserMedia: () =>
        Promise.reject(new DOMException("denied", "NotAllowedError")),
      onTranscript: () => {
        throw new Error("no transcription expected")
      },
      onError: (error) => seen.push(error),
    })
    controller.start()
    return flush().then(() => {
      expect(controller.status()).toBe("idle")
      expect(controller.error()).toBe("permission")
      expect(seen).toEqual(["permission"])
    })
  })

  it("records, stops and transcribes on the ■ action", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const seen: string[] = []
    const transcripts: Array<{
      action: DictationInsertAction
      text: string
    }> = []
    const controller = createDictationController({
      fetchImpl: fakeTranscribe,
      getUserMedia: async () => makeStream(),
      onElapsedMs: (ms) => seen.push(`elapsed:${ms}`),
      onStatus: (status) => seen.push(status),
      onTranscript: (text, action) => {
        transcripts.push({ action, text })
      },
    })
    controller.start()
    await flush()
    expect(seen).toContain("listening")
    expect(seen.filter((s) => s.startsWith("elapsed:")).length).toBeGreaterThan(
      0,
    )
    expect(controller.elapsedMs()).toBeGreaterThanOrEqual(0)

    controller.stop("insert")
    await flush(8)
    expect(transcripts).toEqual([
      { action: "insert", text: "transcrição de teste" },
    ])
    expect(seen).toContain("transcribing")
    expect(controller.status()).toBe("idle")
    expect(controller.error()).toBeNull()
  })

  it("forwards the insert-and-send action", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const actions: DictationInsertAction[] = []
    const controller = createDictationController({
      fetchImpl: fakeTranscribe,
      getUserMedia: async () => makeStream(),
      onTranscript: (_text, action) => {
        actions.push(action)
      },
    })
    controller.start()
    await flush()
    controller.stop("insert-and-send")
    await flush(8)
    expect(actions).toEqual(["insert-and-send"])
  })

  it("cancel discards the recording without transcribing", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    let transcribed = false
    const controller = createDictationController({
      fetchImpl: fakeTranscribe,
      getUserMedia: async () => makeStream(),
      onTranscript: () => {
        transcribed = true
      },
    })
    controller.start()
    await flush()
    controller.cancel()
    await flush(8)
    expect(transcribed).toBe(false)
    expect(controller.status()).toBe("idle")
    expect(controller.error()).toBeNull()
  })

  it("reports empty when the recording captured nothing", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    // Override the stub: no dataavailable chunk.
    const originalStart = (
      (globalThis as Record<string, unknown>).MediaRecorder as {
        prototype: { start: () => void }
      }
    ).prototype.start
    ;(
      (globalThis as Record<string, unknown>).MediaRecorder as {
        prototype: { start: () => void }
      }
    ).prototype.start = function emptyStart() {
      // no chunk
    }
    try {
      const controller = createDictationController({
        fetchImpl: fakeTranscribe,
        getUserMedia: async () => makeStream(),
        onTranscript: () => {
          throw new Error("no transcription expected")
        },
      })
      controller.start()
      await flush()
      controller.stop("insert")
      await flush(8)
      expect(controller.status()).toBe("idle")
      expect(controller.error()).toBe("empty")
    } finally {
      ;(
        (globalThis as Record<string, unknown>).MediaRecorder as {
          prototype: { start: () => void }
        }
      ).prototype.start = originalStart
    }
  })

  it("auto-stops at maxDurationMs and transcribes", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const actions: DictationInsertAction[] = []
    const controller = createDictationController({
      fetchImpl: fakeTranscribe,
      getUserMedia: async () => makeStream(),
      maxDurationMs: 30,
      onTranscript: (_text, action) => {
        actions.push(action)
      },
    })
    controller.start()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(actions).toEqual(["insert"])
  })

  it("a transcription refusal surfaces the i18n key", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const refusal: typeof fetch = async () =>
      Response.json(
        { code: "RATE_LIMITED", key: "errors.ai.rateLimited" },
        { status: 429 },
      )
    const seen: unknown[] = []
    const controller = createDictationController({
      fetchImpl: refusal,
      getUserMedia: async () => makeStream(),
      onError: (error) => seen.push(error),
      onTranscript: () => {
        throw new Error("no transcription expected")
      },
    })
    controller.start()
    await flush()
    controller.stop("insert")
    await flush(8)
    expect(controller.status()).toBe("idle")
    expect(seen).toEqual([{ key: "errors.ai.rateLimited" }])
  })

  it("destroy aborts the pending upload and swallows a late onstop", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    let transcribed = false
    const pending: typeof fetch = () => new Promise<Response>(() => undefined)
    const controller = createDictationController({
      fetchImpl: pending,
      getUserMedia: async () => makeStream(),
      onTranscript: () => {
        transcribed = true
      },
    })
    controller.start()
    await flush()
    controller.stop("insert")
    await flush()
    controller.destroy()
    await flush(8)
    expect(transcribed).toBe(false)
    expect(controller.status()).toBe("idle")
  })

  it("a second start is ignored while a session is active", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const statuses: string[] = []
    const controller = createDictationController({
      fetchImpl: fakeTranscribe,
      getUserMedia: async () => makeStream(),
      onStatus: (status) => statuses.push(status),
      onTranscript: () => undefined,
    })
    controller.start()
    await flush()
    controller.start()
    await flush()
    expect(statuses.filter((s) => s === "listening")).toHaveLength(1)
    controller.destroy()
  })

  it("stops the mic tracks when the recording ends normally", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    const stopped: boolean[] = []
    const trackedStream: MediaStream = {
      getTracks: () => [{ stop: () => stopped.push(true) }],
    } as unknown as MediaStream
    let transcribed = false
    const controller = createDictationController({
      fetchImpl: fakeTranscribe,
      getUserMedia: async () => trackedStream,
      onTranscript: () => {
        transcribed = true
      },
    })
    controller.start()
    await flush()
    controller.stop("insert")
    await flush(8)
    // The upload happened AND the mic did not stay open during it.
    expect(transcribed).toBe(true)
    expect(stopped).toEqual([true])
  })

  it("cancel during the upload aborts it and discards the transcript", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    // A fetch that never answers until the signal fires: the abort is the
    // only way out (what a stalled gateway looks like).
    const pending: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        )
      })
    let transcribed = false
    const controller = createDictationController({
      fetchImpl: pending,
      getUserMedia: async () => makeStream(),
      onTranscript: () => {
        transcribed = true
      },
    })
    controller.start()
    await flush()
    controller.stop("insert")
    await flush()
    expect(controller.status()).toBe("transcribing")
    controller.cancel()
    await flush(8)
    expect(transcribed).toBe(false)
    expect(controller.status()).toBe("idle")
    expect(controller.error()).toBeNull()
  })

  it("a transcript that resolves after a cancel is not published", async () => {
    stubMediaRecorder(globalThis as Record<string, unknown>)
    // A fetch that ignores the signal and answers late: even the late
    // resolution must be discarded, not published, after a cancel.
    const late: typeof fetch = () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(Response.json({ text: "tarde demais" })), 60)
      })
    let transcribed = false
    const controller = createDictationController({
      fetchImpl: late,
      getUserMedia: async () => makeStream(),
      onTranscript: () => {
        transcribed = true
      },
    })
    controller.start()
    await flush()
    controller.stop("insert")
    await flush()
    expect(controller.status()).toBe("transcribing")
    controller.cancel()
    await flush(8)
    expect(transcribed).toBe(false)
    expect(controller.status()).toBe("idle")
    expect(controller.error()).toBeNull()
  })

  it("starts the meter once the wave element mounts and drops retries on end", async () => {
    vi.useFakeTimers()
    stubMediaRecorder(globalThis as Record<string, unknown>)
    class FakeAnalyser {
      frequencyBinCount = 128
      getByteFrequencyData(data: Uint8Array) {
        data.fill(200)
      }
    }
    const FakeAudioContext = class {
      createAnalyser() {
        return new FakeAnalyser()
      }
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined }
      }
      close() {
        return Promise.resolve()
      }
      resume() {
        return Promise.resolve()
      }
    }
    const globals = globalThis as Record<string, unknown>
    const previousAudioContext = globals.AudioContext
    const previousRaf = globals.requestAnimationFrame
    const previousCaf = globals.cancelAnimationFrame
    globals.AudioContext = FakeAudioContext
    globals.requestAnimationFrame = (callback: (time: number) => void) =>
      setTimeout(() => callback(Date.now()), 16) as unknown as number
    globals.cancelAnimationFrame = (id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
    const makeBar = () => {
      const props: Record<string, string> = {}
      return {
        style: {
          getPropertyValue: (key: string) => props[key] ?? "",
          setProperty: (key: string, value: string) => {
            props[key] = value
          },
        },
      } as unknown as HTMLElement
    }
    try {
      // --- the meter retries until the wave element is in the DOM ---
      let container: HTMLElement | null = null
      const containerCalls: number[] = []
      const bars = [makeBar(), makeBar(), makeBar()]
      const controller = createDictationController({
        fetchImpl: fakeTranscribe,
        getBars: () => bars,
        getContainer: () => {
          containerCalls.push(1)
          return container
        },
        getUserMedia: async () => makeStream(),
        onTranscript: () => undefined,
      })
      controller.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(controller.status()).toBe("listening")
      // Not mounted yet: the first retry already looked (and will look
      // again at 50 ms).
      await vi.advanceTimersByTimeAsync(50)
      expect(containerCalls.length).toBeGreaterThanOrEqual(2)
      container = makeBar()
      await vi.advanceTimersByTimeAsync(50)
      // The meter ran: the bars carry the CSS variables.
      await vi.advanceTimersByTimeAsync(100)
      const style = bars[0] as unknown as {
        style: { getPropertyValue: (key: string) => string }
      }
      expect(style.style.getPropertyValue("--voice-bar-height")).toBeTruthy()
      controller.destroy()

      // --- a pending retry is dropped when the session ends ---
      const lateContainer: HTMLElement | null = null
      const lateCalls: number[] = []
      const second = createDictationController({
        fetchImpl: fakeTranscribe,
        getBars: () => [makeBar()],
        getContainer: () => {
          lateCalls.push(1)
          return lateContainer
        },
        getUserMedia: async () => makeStream(),
        onTranscript: () => undefined,
      })
      second.start()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      second.cancel()
      await vi.advanceTimersByTimeAsync(0)
      const callsAfterCancel = lateCalls.length
      await vi.advanceTimersByTimeAsync(5_000)
      expect(lateCalls.length).toBe(callsAfterCancel)
    } finally {
      globals.AudioContext = previousAudioContext
      globals.requestAnimationFrame = previousRaf
      globals.cancelAnimationFrame = previousCaf
      vi.useRealTimers()
    }
  })

  it("resumes a suspended context so the meter rises above the floor", async () => {
    vi.useFakeTimers()
    stubMediaRecorder(globalThis as Record<string, unknown>)
    let running = false
    let resumeCalls = 0
    let closed = 0
    class FakeAnalyser {
      frequencyBinCount = 128
      disconnect() {}
      getByteFrequencyData(data: Uint8Array) {
        // A suspended context hands back silence; a running one, levels.
        data.fill(running ? 200 : 0)
      }
    }
    const FakeAudioContext = class {
      createAnalyser() {
        return new FakeAnalyser()
      }
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined }
      }
      resume() {
        resumeCalls += 1
        // The unlock lands on a later tick, like the browser grants it
        // after the user gesture.
        setTimeout(() => {
          running = true
        }, 120)
        return Promise.resolve()
      }
      close() {
        closed += 1
        return Promise.resolve()
      }
    }
    const globals = globalThis as Record<string, unknown>
    const previousAudioContext = globals.AudioContext
    const previousRaf = globals.requestAnimationFrame
    const previousCaf = globals.cancelAnimationFrame
    globals.AudioContext = FakeAudioContext
    globals.requestAnimationFrame = (callback: (time: number) => void) =>
      setTimeout(() => callback(Date.now()), 16) as unknown as number
    globals.cancelAnimationFrame = (id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
    const makeBar = () => {
      const props: Record<string, string> = {}
      return {
        style: {
          getPropertyValue: (key: string) => props[key] ?? "",
          setProperty: (key: string, value: string) => {
            props[key] = value
          },
        },
      } as unknown as HTMLElement
    }
    const heightOf = (bar: HTMLElement) =>
      (
        bar as unknown as {
          style: { getPropertyValue: (key: string) => string }
        }
      ).style.getPropertyValue("--voice-bar-height")
    let controller: ReturnType<typeof createDictationController> | undefined
    try {
      const container = makeBar()
      const bars = [makeBar(), makeBar(), makeBar()]
      controller = createDictationController({
        fetchImpl: fakeTranscribe,
        getBars: () => bars,
        getContainer: () => container,
        getUserMedia: async () => makeStream(),
        onTranscript: () => undefined,
      })
      controller.start()
      await vi.advanceTimersByTimeAsync(0)
      // While the context is still suspended the meter samples silence:
      // the bars hold the floor (3px) and resume() was requested once.
      await vi.advanceTimersByTimeAsync(80)
      expect(resumeCalls).toBe(1)
      expect(heightOf(bars[0])).toBe("3.0px")
      // The unlock lands at 120 ms; the samples after it read real
      // levels and the bars rise well above the floor.
      await vi.advanceTimersByTimeAsync(160)
      expect(heightOf(bars[0])).toBe("12.4px")
      controller.destroy()
      expect(closed).toBe(1)
    } finally {
      controller?.destroy()
      globals.AudioContext = previousAudioContext
      globals.requestAnimationFrame = previousRaf
      globals.cancelAnimationFrame = previousCaf
      vi.useRealTimers()
    }
  })

  it("keeps the capture intact when the context refuses to resume", async () => {
    vi.useFakeTimers()
    stubMediaRecorder(globalThis as Record<string, unknown>)
    let transcribed = false
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    class FakeAnalyser {
      frequencyBinCount = 128
      disconnect() {}
      getByteFrequencyData(data: Uint8Array) {
        // A refused context stays silent: the meter holds the floor.
        data.fill(0)
      }
    }
    const FakeAudioContext = class {
      createAnalyser() {
        return new FakeAnalyser()
      }
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined }
      }
      resume() {
        // The browser refuses the unlock (no gesture): a rejection the
        // meter must swallow, not leak.
        return Promise.reject(
          new DOMException("resume refused", "NotAllowedError"),
        )
      }
      close() {
        return Promise.resolve()
      }
    }
    const globals = globalThis as Record<string, unknown>
    const previousAudioContext = globals.AudioContext
    const previousRaf = globals.requestAnimationFrame
    const previousCaf = globals.cancelAnimationFrame
    globals.AudioContext = FakeAudioContext
    globals.requestAnimationFrame = (callback: (time: number) => void) =>
      setTimeout(() => callback(Date.now()), 16) as unknown as number
    globals.cancelAnimationFrame = (id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
    const makeBar = () => {
      const props: Record<string, string> = {}
      return {
        style: {
          getPropertyValue: (key: string) => props[key] ?? "",
          setProperty: (key: string, value: string) => {
            props[key] = value
          },
        },
      } as unknown as HTMLElement
    }
    const heightOf = (bar: HTMLElement) =>
      (
        bar as unknown as {
          style: { getPropertyValue: (key: string) => string }
        }
      ).style.getPropertyValue("--voice-bar-height")
    let controller: ReturnType<typeof createDictationController> | undefined
    process.on("unhandledRejection", onUnhandled)
    try {
      const container = makeBar()
      const bars = [makeBar(), makeBar()]
      controller = createDictationController({
        fetchImpl: fakeTranscribe,
        getBars: () => bars,
        getContainer: () => container,
        getUserMedia: async () => makeStream(),
        onTranscript: () => {
          transcribed = true
        },
      })
      controller.start()
      await vi.advanceTimersByTimeAsync(80)
      // The meter degraded to the floor instead of breaking the capture.
      expect(heightOf(bars[0])).toBe("3.0px")
      expect(controller.status()).toBe("listening")
      controller.stop("insert")
      await vi.advanceTimersByTimeAsync(100)
      expect(transcribed).toBe(true)
      expect(controller.status()).toBe("idle")
    } finally {
      controller?.destroy()
      process.off("unhandledRejection", onUnhandled)
      globals.AudioContext = previousAudioContext
      globals.requestAnimationFrame = previousRaf
      globals.cancelAnimationFrame = previousCaf
      vi.useRealTimers()
    }
    expect(unhandled).toEqual([])
  })
})
