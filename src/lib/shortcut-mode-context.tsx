import { createContext, useContext, useSyncExternalStore } from "react"
import {
  detectKeyPlatform,
  type KeyPlatform,
  type ShortcutMode,
} from "@/lib/shortcuts"

export interface ShortcutModeState {
  mode: ShortcutMode
  setMode: (mode: ShortcutMode) => void
}

/**
 * The user's shortcut mode for rendering (key hints, the preferences
 * select). The shell provides it from the `shortcuts.mode` preference; the
 * window listeners read the same value through `activeShortcutMode()`.
 */
export const ShortcutModeContext = createContext<ShortcutModeState>({
  mode: "keys",
  setMode: () => {},
})

export function useShortcutMode(): ShortcutModeState {
  return useContext(ShortcutModeContext)
}

const noSubscription = () => () => {}

/**
 * The keyboard family for key labels. The server renders the macOS spelling;
 * the client switches after hydration (no mismatch: React re-renders with
 * the client snapshot).
 */
export function useKeyPlatform(): KeyPlatform {
  return useSyncExternalStore(
    noSubscription,
    detectKeyPlatform,
    () => "mac" as const,
  )
}
