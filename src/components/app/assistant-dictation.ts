import type { MessageKey } from "@/lib/i18n/dictionary"
import { isKnownErrorKey } from "@/lib/i18n/errors"

/**
 * The assistant's voice dictation, client-side: a MediaRecorder capture
 * (auto-stopped at `DICTATION_MAX_DURATION_MS`, Skia's 1:00 cap) whose audio
 * goes to `POST /ai/transcribe` and whose transcript is inserted into the
 * composer. The controller owns the state machine (`idle` → `listening` →
 * `transcribing`), the live meter (frequency data written as CSS variables
 * per frame, no per-frame state) and the error kinds; the surface renders.
 *
 * The audio never leaves this module except as the upload body: no log, no
 * analytics. The recorder captures at 32 kbps (speech) with the 60 s
 * auto-stop (~240 KB), which sits inside the server's 2 MiB byte cap; the
 * server enforces the cap and the per-user budget, the client cap is the
 * UX one.
 */

/** Skia's voice cap: 1:00 of recording, then the capture is transcribed. */
export const DICTATION_MAX_DURATION_MS = 60_000
/** The gateway answers within 30 s; the client gives it 5 s more. */
const TRANSCRIBE_TIMEOUT_MS = 35_000
/** Speech-quality capture rate: 60 s of dictation stays well under 2 MiB. */
const DICTATION_AUDIO_BITS_PER_SECOND = 32_000
/** The meter samples the analyser at most this often (~12 fps of bars). */
const METER_SAMPLE_MS = 80
const METER_BAR_COUNT = 48

export type DictationStatus = "idle" | "listening" | "transcribing"

export type DictationErrorKind =
  | "permission"
  | "unsupported"
  | "empty"
  | { key: MessageKey }

export interface DictationController {
  cancel: () => void
  destroy: () => void
  elapsedMs: () => number
  error: () => DictationErrorKind | null
  start: () => void
  status: () => DictationStatus
  stop: (action: DictationInsertAction) => void
}

export type DictationInsertAction = "insert" | "insert-and-send"

export interface DictationControllerOptions {
  fetchImpl?: typeof fetch
  /** Records the frequency meter; called with the container element. */
  getBars?: (container: HTMLElement) => HTMLElement[]
  /** The meter container element (the wave), while the recording runs. */
  getContainer?: () => HTMLElement | null
  /** Test seam; defaults to `navigator.mediaDevices.getUserMedia`. */
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  maxDurationMs?: number
  onError?: (error: DictationErrorKind) => void
  /** The recording's running clock, for the `M:SS / 1:00` display. */
  onElapsedMs?: (elapsedMs: number) => void
  onStatus?: (status: DictationStatus) => void
  /** Inserts the transcript into the composer (and sends, per `action`). */
  onTranscript: (
    text: string,
    action: DictationInsertAction,
  ) => void | Promise<void>
}

/**
 * The codec order a MediaRecorder tries, first supported wins: exactly the
 * base types the server accepts (webm/ogg). `audio/mp4` is deliberately
 * absent — Safari's recorder offers it, but the server refuses it, so
 * offering it would only trade a clean "unsupported" for a guaranteed
 * upload failure.
 */
const MEDIA_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/ogg;codecs=opus",
  "audio/webm",
  "audio/ogg",
]

export function pickRecordingMimeType(
  isTypeSupported: (mime: string) => boolean,
): string | null {
  for (const mime of MEDIA_MIME_CANDIDATES) {
    if (isTypeSupported(mime)) return mime
  }
  return null
}

/**
 * The voice bar's clock: `0:07 / 1:00`. Both sides are `M:SS` (no hours:
 * the cap is one minute); the limit is always 60 s in the product copy.
 */
export function formatDictationClock(
  elapsedMs: number,
  limitMs: number = DICTATION_MAX_DURATION_MS,
): string {
  const format = (ms: number) => {
    const total = Math.max(0, Math.floor(ms / 1000))
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    return `${minutes}:${String(seconds).padStart(2, "0")}`
  }
  return `${format(elapsedMs)} / ${format(limitMs)}`
}

/** The error the `/ai/transcribe` upload maps to, for the i18n surface. */
export class DictationTranscriptionError extends Error {
  readonly key: MessageKey

  constructor(key: MessageKey) {
    super(key)
    this.name = "DictationTranscriptionError"
    this.key = key
  }
}

function transcriptionErrorKey(status: number): MessageKey {
  if (status === 400) return "errors.ai.promptInvalid"
  if (status === 413) return "errors.ai.audioTooLarge"
  if (status === 429) return "errors.ai.rateLimited"
  if (status === 503) return "errors.ai.capacity"
  return "errors.ai.providerFailed"
}

/**
 * Uploads a recording blob to `POST /ai/transcribe` and resolves with the
 * transcript. Refusals carry the i18n key (the server's `{ code, key }`
 * body); a key that is not a known catalog `errors.*` leaf falls back to
 * the status mapping.
 */
export async function transcribeAudioBlob(
  blob: Blob,
  options: {
    fetchImpl?: typeof fetch
    signal?: AbortSignal
    timeoutMs?: number
  } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timeoutId = setTimeout(() => {
    controller.abort(new Error("AI transcription timed out"))
  }, options.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS)
  const onAbort = () => controller.abort(options.signal?.reason)
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason)
    else options.signal.addEventListener("abort", onAbort, { once: true })
  }

  // The server reads the raw audio bytes (no multipart): the content type
  // travels in the header and the body is the recording itself.
  const type = (blob.type ?? "").toLowerCase()

  let response: Response
  let parsed: unknown
  let success = false
  let status = 0
  try {
    response = await fetchImpl("/ai/transcribe", {
      body: blob,
      headers: type ? { "content-type": type } : undefined,
      method: "POST",
      signal: controller.signal,
    })
    status = response.status
    if (response.ok) {
      // The deadline and the client-abort listener stay armed until the
      // body is consumed (the fetch's signal covers the whole response
      // lifetime, so a slow body read still trips the timeout).
      parsed = await response.json()
      success = true
    } else if (response.status < 500) {
      try {
        const body: unknown = await response.json()
        if (body !== null && typeof body === "object" && !Array.isArray(body)) {
          const candidate = (body as { key?: unknown }).key
          if (isKnownErrorKey(candidate))
            throw new DictationTranscriptionError(candidate)
        }
      } catch (cause) {
        if (cause instanceof DictationTranscriptionError) throw cause
        // unreadable body: the status fallback below
      }
    }
  } catch (error) {
    if (error instanceof DictationTranscriptionError) throw error
    if (options.signal?.aborted === true) throw error
    throw new DictationTranscriptionError("errors.ai.providerFailed")
  } finally {
    clearTimeout(timeoutId)
    options.signal?.removeEventListener("abort", onAbort)
  }

  if (!success) {
    throw new DictationTranscriptionError(transcriptionErrorKey(status))
  }

  const text =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { text?: unknown }).text
      : undefined
  if (typeof text !== "string" || text.length === 0) {
    throw new DictationTranscriptionError("errors.ai.audioTypeUnsupported")
  }
  return text
}

function isPermissionError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return (
      error.name === "NotAllowedError" ||
      error.name === "SecurityError" ||
      error.name === "NotReadableError"
    )
  }
  return false
}

/**
 * One dictation session. Usage from the surface:
 *
 * - `start()` on the mic click (guarded to one active session);
 * - `stop("insert" | "insert-and-send")` on the ■/↑ actions and on the
 *   auto-stop at `maxDurationMs`;
 * - `cancel()` on the X action and on Escape (the surface stops the
 *   propagation so the panel's own Escape handling does not close it);
 * - `destroy()` on unmount: stops the tracks, aborts a pending upload and
 *   swallows a late `onstop`.
 *
 * The meter (when `getBars` is provided and the user has no
 * `prefers-reduced-motion`) drives the bars' `--voice-bar-height` /
 * `--voice-bar-opacity` CSS variables through an AnalyserNode + rAF, the
 * same pattern as Skia's voice wave — no per-frame state updates.
 */
export function createDictationController(
  options: DictationControllerOptions,
): DictationController {
  let status: DictationStatus = "idle"
  let error: DictationErrorKind | null = null
  let elapsedMs = 0
  let mediaRecorder: MediaRecorder | null = null
  let stream: MediaStream | null = null
  let chunks: Blob[] = []
  let pendingAction: DictationInsertAction = "insert"
  let cancelled = false
  let destroyed = false
  let autoStopTimer: ReturnType<typeof setTimeout> | null = null
  let clockTimer: ReturnType<typeof setInterval> | null = null
  let meter: MeterLoop | null = null
  let uploadAbort: AbortController | null = null
  /**
   * Invalidates an in-flight transcription: `cancel()` bumps it while the
   * upload aborts, so a transcript that resolves late is never published.
   */
  let sessionToken = 0
  let meterRetryCount = 0
  let meterRetryTimer: ReturnType<typeof setTimeout> | null = null

  const emit = () => {
    options.onStatus?.(status)
    if (status === "idle" && error) options.onError?.(error)
  }

  function setStatus(next: DictationStatus) {
    status = next
    emit()
  }

  function stopTracking() {
    stream?.getTracks().forEach((track) => {
      track.stop()
    })
    stream = null
  }

  function stopClock() {
    if (clockTimer !== null) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }

  function clearAutoStop() {
    if (autoStopTimer !== null) {
      clearTimeout(autoStopTimer)
      autoStopTimer = null
    }
  }

  function beginMeter() {
    if (meter !== null || destroyed || status !== "listening") return
    const element = options.getContainer?.() ?? null
    const streamRef = stream
    if (!element || !streamRef || !options.getBars) {
      // The wave element mounts after the status flush, so at the first
      // call the container is usually not in the DOM yet: retry a bounded
      // number of times (~1 s) until it lands.
      if (meterRetryTimer === null && meterRetryCount < 20) {
        meterRetryCount += 1
        meterRetryTimer = setTimeout(() => {
          meterRetryTimer = null
          beginMeter()
        }, 50)
      }
      return
    }
    meterRetryCount = 0
    meter = startMeterLoop(streamRef, () => {
      if (!meter || status !== "listening") return
      const bars = options.getBars?.(element) ?? []
      const data = new Uint8Array(meter.analyser.frequencyBinCount)
      meter.analyser.getByteFrequencyData(data)
      const step = Math.max(1, Math.floor(data.length / METER_BAR_COUNT))
      bars.forEach((bar, index) => {
        const value = data[index * step] ?? 0
        // 3px (idle) … 15px (loud); the CSS clamp keeps the scale honest.
        const height = 3 + (value / 255) * 12
        bar.style.setProperty("--voice-bar-height", `${height.toFixed(1)}px`)
        bar.style.setProperty(
          "--voice-bar-opacity",
          `${(0.25 + (value / 255) * 0.75).toFixed(3)}`,
        )
      })
    })
  }

  function endMeter() {
    if (meterRetryTimer !== null) {
      clearTimeout(meterRetryTimer)
      meterRetryTimer = null
    }
    meterRetryCount = 0
    meter?.stop()
    meter = null
  }

  async function runTranscription(action: DictationInsertAction) {
    if (destroyed) return
    const recording = new Blob(chunks, {
      type: mimeType ?? "audio/webm",
    })
    chunks = []
    if (recording.size === 0) {
      error = "empty"
      setStatus("idle")
      return
    }
    setStatus("transcribing")
    const controller = new AbortController()
    uploadAbort = controller
    const token = ++sessionToken
    try {
      const text = await transcribeAudioBlob(recording, {
        fetchImpl: options.fetchImpl,
        signal: controller.signal,
      })
      // A cancel() during the upload aborts this controller AND bumps the
      // token: a late resolution is discarded, never published.
      if (destroyed || token !== sessionToken) return
      error = null
      setStatus("idle")
      await options.onTranscript(text, action)
    } catch (cause) {
      if (destroyed || token !== sessionToken) return
      if (controller.signal.aborted) {
        setStatus("idle")
        return
      }
      const kind: DictationErrorKind =
        cause instanceof DictationTranscriptionError
          ? { key: cause.key }
          : "unsupported"
      error = kind
      setStatus("idle")
    } finally {
      if (uploadAbort === controller) uploadAbort = null
    }
  }

  let mimeType: string | null = null

  async function start() {
    if (status !== "idle" || destroyed) return
    error = null
    emit()
    const MediaRecorderCtor: typeof MediaRecorder | undefined =
      typeof MediaRecorder !== "undefined" ? MediaRecorder : undefined
    if (!MediaRecorderCtor) {
      error = "unsupported"
      emit()
      return
    }
    mimeType = pickRecordingMimeType(
      MediaRecorderCtor.isTypeSupported.bind(MediaRecorderCtor),
    )
    if (!mimeType) {
      error = "unsupported"
      emit()
      return
    }
    try {
      const getUserMedia =
        options.getUserMedia ??
        (typeof navigator !== "undefined" && navigator.mediaDevices
          ? (constraints: MediaStreamConstraints) =>
              navigator.mediaDevices.getUserMedia(constraints)
          : null)
      if (!getUserMedia) throw new Error("no media devices")
      stream = await getUserMedia({ audio: true })
      if (destroyed) {
        stopTracking()
        return
      }
    } catch (cause) {
      if (destroyed) return
      error = isPermissionError(cause) ? "permission" : "unsupported"
      emit()
      return
    }

    chunks = []
    cancelled = false
    elapsedMs = 0
    options.onElapsedMs?.(0)
    try {
      mediaRecorder = new MediaRecorderCtor(stream, {
        audioBitsPerSecond: DICTATION_AUDIO_BITS_PER_SECOND,
        mimeType,
      })
    } catch {
      stopTracking()
      error = "unsupported"
      emit()
      return
    }

    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    mediaRecorder.onstop = () => {
      mediaRecorder = null
      endMeter()
      stopClock()
      clearAutoStop()
      // The capture is over on every path (normal end, cancel, destroy):
      // the mic's tracks must not stay open during the upload or after a
      // discard. The last chunk already arrived via ondataavailable before
      // onstop fires, so stopping the tracks loses nothing.
      stopTracking()
      if (destroyed) return
      if (cancelled) {
        error = null
        setStatus("idle")
        return
      }
      const action = pendingAction
      void runTranscription(action)
    }

    setStatus("listening")
    try {
      mediaRecorder.start(1000)
    } catch {
      stopTracking()
      mediaRecorder = null
      error = "unsupported"
      emit()
      return
    }

    beginMeter()
    clockTimer = setInterval(() => {
      elapsedMs += 200
      options.onElapsedMs?.(elapsedMs)
    }, 200)
    autoStopTimer = setTimeout(() => {
      stop("insert")
    }, options.maxDurationMs ?? DICTATION_MAX_DURATION_MS)
  }

  function stop(action: DictationInsertAction) {
    if (status === "listening" && mediaRecorder) {
      pendingAction = action
      cancelled = false
      try {
        mediaRecorder.stop()
      } catch {
        // An already-stopped recorder still runs onstop in some browsers.
      }
    }
    // While transcribing, the pending upload already carries the action.
  }

  function cancel() {
    if (status === "transcribing") {
      sessionToken += 1
      uploadAbort?.abort()
      uploadAbort = null
      setStatus("idle")
      return
    }
    if (status === "listening" && mediaRecorder) {
      cancelled = true
      pendingAction = "insert"
      try {
        mediaRecorder.stop()
      } catch {
        stopTracking()
        mediaRecorder = null
        error = null
        setStatus("idle")
      }
    }
  }

  function destroy() {
    destroyed = true
    sessionToken += 1
    clearAutoStop()
    stopClock()
    endMeter()
    uploadAbort?.abort()
    uploadAbort = null
    if (mediaRecorder && status === "listening") {
      mediaRecorder.onstop = null
      try {
        mediaRecorder.stop()
      } catch {
        // ignore
      }
      mediaRecorder = null
    }
    stopTracking()
    status = "idle"
    error = null
  }

  return {
    cancel,
    destroy,
    elapsedMs: () => elapsedMs,
    error: () => error,
    start,
    status: () => status,
    stop,
  }
}

interface MeterLoop {
  analyser: AnalyserNode
  stop: () => void
  stopped?: boolean
}

function startMeterLoop(
  stream: MediaStream,
  sample: (loop: MeterLoop) => void,
): MeterLoop | null {
  const Ctor: typeof AudioContext | undefined =
    typeof AudioContext !== "undefined"
      ? AudioContext
      : (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
  if (!Ctor) return null

  try {
    const context = new Ctor()
    const analyser = context.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.8
    const source = context.createMediaStreamSource(stream)
    source.connect(analyser)
    // Wake suspended contexts without blocking recording if resume is refused.
    void context.resume?.().catch(() => undefined)
    const loop: MeterLoop = { analyser, stop: () => {} }

    let frame = 0
    let lastSample = 0
    const tick = (now: number) => {
      if (loop.stopped) return
      if (now - lastSample >= METER_SAMPLE_MS) {
        lastSample = now
        sample(loop)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    loop.stop = () => {
      loop.stopped = true
      cancelAnimationFrame(frame)
      try {
        source.disconnect()
        analyser.disconnect()
        void context.close().catch(() => undefined)
      } catch {
        // A meter that cannot close is still harmless.
      }
    }
    return loop
  } catch {
    // No audio graph (autoplay restriction, missing context): the dictation
    // keeps working meterless.
    return null
  }
}
