import type { CSSProperties } from "react"
import "./assistant-voice-wave.css"

/**
 * The 48-bar live meter of the dictation voice bar (Skia's wave, ported):
 * decorative (`aria-hidden`), each bar a span whose height/opacity are the
 * `--voice-bar-height` / `--voice-bar-opacity` variables written per frame
 * by the dictation controller — no per-frame state. While the transcript is
 * being produced the bars pulse (the `data-processing` attribute), and a
 * `prefers-reduced-motion` user gets the static bars instead (CSS).
 */
export const VOICE_BAR_COUNT = 48

const BAR_INDEXES = Array.from({ length: VOICE_BAR_COUNT }, (_, index) => index)

/**
 * The bars of the wave, in order. The controller writes each bar's
 * `--voice-bar-height` / `--voice-bar-opacity` from these elements.
 */
export function voiceWaveBars(container: HTMLElement): HTMLElement[] {
  return Array.from(container.children) as HTMLElement[]
}

export function AssistantVoiceWave(props: {
  className?: string
  onContainer?: (element: HTMLDivElement | null) => void
  processing?: boolean
  testId?: string
}) {
  return (
    <div
      aria-hidden="true"
      className={props.className ?? "assistant-voice-wave"}
      data-processing={props.processing ? "true" : "false"}
      data-testid={props.testId ?? "assistant-voice-wave"}
      ref={(element) => {
        props.onContainer?.(element)
      }}
    >
      {BAR_INDEXES.map((index) => (
        <span
          className="assistant-voice-bar"
          key={index}
          style={{ "--voice-bar-index": String(index) } as CSSProperties}
        />
      ))}
    </div>
  )
}
