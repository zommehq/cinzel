import { useSyncExternalStore } from "react"
import type { MessageKey } from "@/lib/i18n/dictionary"

/**
 * One registry for keyboard actions. Pages and components register what
 * applies to their context (`issue`: the open issue, `selection`: the rows
 * selected in a list) and unregister on disposal; the command menu lists
 * the registered actions with their keys, the help dialog (`?`) lists
 * everything by scope, and a single window listener dispatches the keys.
 *
 * Keys are written lower-case: a letter (`"s"`), a digit (`"1"`),
 * `"shift+"` + letter (`"shift+p"`), a punctuation character as typed
 * (`"?"`), or a two-key chord separated by a space (`"g i"`, `"g 1"`).
 * Meta/Ctrl/Alt combinations are not part of the registry: `⌘K` and `⌥V`
 * are owned by their components.
 *
 * The user's shortcut mode (`shortcuts.mode` preference) decides how a press
 * maps to those keys: `keys` (a bare key, the default), `modifier` (the same
 * key held with ⌥ Option / Alt, read from `event.code` because Option changes
 * `event.key` on macOS; punctuation goes through the user's keyboard layout,
 * see `KeyContext`) or `off` (no shortcut fires).
 *
 * The matching, ordering and chord logic is DOM-free so it is unit-tested
 * in Node; `useRegisteredShortcuts` is the only React-bound helper.
 */
export type ShortcutScope = "global" | "issue" | "selection"

export interface ShortcutAction {
  /** `false` hides the action from menus and ignores its key. */
  enabled?: () => boolean
  id: string
  keys: string
  labelKey: MessageKey
  /** `{{ name }}` params for `labelKey`, e.g. the workspace's name. */
  labelParams?: Record<string, string>
  run: () => void
  scope: ShortcutScope
}

/** Context first: the open issue, then the selection, then navigation. */
export const scopeOrder: readonly ShortcutScope[] = [
  "issue",
  "selection",
  "global",
]

const typingTags = ["INPUT", "SELECT", "TEXTAREA"]

/** Duck-typed so the check runs on any element-like target, in Node too. */
export interface TypingTargetLike {
  closest?: (selector: string) => unknown
  isContentEditable?: boolean
  tagName?: string
}

/** An editable element, or one inside an open dialog or menu. */
function isTypingElement(element: TypingTargetLike): boolean {
  if (typeof element.closest !== "function") return false
  if (element.tagName && typingTags.includes(element.tagName)) return true
  if (element.isContentEditable) return true
  // An open dialog or menu owns its keys (menus type-ahead by letter).
  return (
    element.closest('[role="dialog"]') !== null ||
    element.closest('[role="menu"]') !== null
  )
}

/**
 * A widget the app does not own, whose keys are its own: an element marked
 * `data-pinar` (the Pinar extension's host, a stable contract with Pinar), a
 * custom element or shadow host, or anything attached outside `<body>`, where
 * browser extensions mount their overlays. A closed shadow root retargets
 * every key to its host, so the host itself has to count as text entry.
 */
function isForeignWidget(
  element: TypingTargetLike & { isConnected?: boolean; shadowRoot?: unknown },
) {
  if (typeof element.closest !== "function") return false
  if (element.closest("[data-pinar]") !== null) return true
  if (element.tagName?.includes("-")) return true
  if (element.shadowRoot !== undefined && element.shadowRoot !== null) {
    return true
  }
  const tag = element.tagName
  // Only a node attached to the document can be "outside <body>".
  return (
    element.isConnected === true &&
    tag !== undefined &&
    tag !== "BODY" &&
    tag !== "HTML" &&
    element.closest("body") === null
  )
}

/**
 * Whether a key event belongs to text entry (or to an open dialog or menu,
 * which owns its keys) rather than to the page's shortcuts. Pass the event
 * when you have it: inside a shadow root the event's `target` is retargeted
 * to the host, so the real element comes from `composedPath()`.
 */
export function isTypingTarget(
  target: EventTarget | TypingTargetLike | null,
  event?: { composedPath?: () => EventTarget[] },
) {
  const inner = event?.composedPath?.()[0] as TypingTargetLike | undefined
  if (inner && inner !== target && isTypingElement(inner)) return true
  const element = target as (TypingTargetLike & { shadowRoot?: unknown }) | null
  if (!element || typeof element.closest !== "function") return false
  if (isForeignWidget(element)) return true
  return isTypingElement(element)
}

export interface KeyLike {
  altKey: boolean
  /** Physical key (`KeyC`, `BracketLeft`); used in the `modifier` mode. */
  code?: string
  ctrlKey: boolean
  key: string
  metaKey: boolean
  shiftKey: boolean
}

export const shortcutModes = ["keys", "modifier", "off"] as const
export type ShortcutMode = (typeof shortcutModes)[number]

export function isShortcutMode(value: unknown): value is ShortcutMode {
  return (shortcutModes as readonly unknown[]).includes(value)
}

/**
 * Physical punctuation keys the registry uses on a US layout, unshifted and
 * shifted. `IntlRo` is the ABNT2 `/ ?` key; no US key has that code.
 */
const codePunctuation: Record<string, [string, string]> = {
  BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"],
  IntlRo: ["/", "?"],
  Slash: ["/", "?"],
}

/** The registry spelling of a punctuation key held with Shift. */
const shiftedPunctuation: Record<string, string> = Object.fromEntries(
  Object.values(codePunctuation),
)

/** The unshifted character of each physical key (`KeyboardLayoutMap`). */
export type KeyLayout = Pick<ReadonlyMap<string, string>, "get">

/**
 * What the `modifier` mode needs besides the event to name a punctuation
 * key: the user's layout when the browser exposes it (Keyboard Map API,
 * Chromium), else the platform.
 */
export interface KeyContext {
  layout: KeyLayout | null
  platform: KeyPlatform
}

const usMacContext: KeyContext = { layout: null, platform: "mac" }

/** A single printable character that is neither a letter nor a digit. */
function isPunctuation(char: string | undefined): char is string {
  return char !== undefined && /^[^\p{L}\p{N}\p{Z}\p{C}]$/u.test(char)
}

/**
 * `keyOf` for the `modifier` mode: ⌥ plus a key. Letters and digits come
 * from the physical key (`event.code`: `KeyC` is `c`, `Digit1` is `1`; with
 * Shift a letter spells `shift+` and a digit spells nothing), ahead of the
 * layout map. Punctuation comes, in order, from the layout map (its
 * unshifted character, plus Shift as the registry spells it); off macOS
 * from `event.key`, which Alt leaves alone; on macOS from the US table
 * above. Known limit: on macOS without the map (Safari, Firefox) the table
 * is all there is, so ABNT2's `BracketRight` (`[`) still reads `]`.
 */
function modifiedKeyOf(event: KeyLike, context: KeyContext): string | null {
  if (!event.altKey || event.metaKey || event.ctrlKey) return null
  const code = event.code ?? ""
  const letter = /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase()
  if (letter) return event.shiftKey ? `shift+${letter}` : letter
  const digit = /^Digit([1-9])$/.exec(code)?.[1]
  if (digit) return event.shiftKey ? null : digit
  if (context.layout) {
    const char = context.layout.get(code)
    if (!isPunctuation(char)) return null
    return event.shiftKey ? (shiftedPunctuation[char] ?? null) : char
  }
  if (context.platform === "other") {
    return isPunctuation(event.key) ? event.key : null
  }
  const punctuation = codePunctuation[code]
  return punctuation ? punctuation[event.shiftKey ? 1 : 0] : null
}

/**
 * The registry spelling of a key press, or `null` when the press cannot
 * be a shortcut (modifier combos, modifier keys alone, function keys).
 * Letters carry `shift+`; punctuation is kept as typed (`?` is already the
 * shifted `/`).
 */
export function keyOf(
  event: KeyLike,
  mode: ShortcutMode = "keys",
  context: KeyContext = usMacContext,
): string | null {
  if (mode === "off") return null
  if (mode === "modifier") return modifiedKeyOf(event, context)
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  const key = event.key
  if (key.length !== 1) return null
  if (/[a-z]/i.test(key)) {
    const letter = key.toLowerCase()
    return event.shiftKey ? `shift+${letter}` : letter
  }
  if (key === " ") return null
  return key
}

/**
 * Keyboard family for labels: macOS spells modifiers as ⌘ ⌥ ⇧, Windows and
 * Linux as Ctrl, Alt, Shift. The keys pressed are the same (Alt is ⌥).
 */
export type KeyPlatform = "mac" | "other"

/** The platform from the browser; `mac` on the server and for Apple devices. */
export function detectKeyPlatform(): KeyPlatform {
  if (typeof navigator === "undefined") return "mac"
  const data = (navigator as { userAgentData?: { platform?: string } })
    .userAgentData
  const platform = data?.platform || navigator.platform || navigator.userAgent
  return /mac|iphone|ipad|ipod/i.test(platform) ? "mac" : "other"
}

/** `⌘K` → `Ctrl+K`, `⌥⇧V` → `Alt+Shift+V` off macOS; unchanged on macOS. */
export function localizeKeys(label: string, platform: KeyPlatform): string {
  if (platform === "mac") return label
  return label
    .replace(/⌘/g, "Ctrl+")
    .replace(/⌥/g, "Alt+")
    .replace(/⇧/g, "Shift+")
}

/**
 * Human spelling for `kbd`: `shift+p` → `⇧P`, `g i` → `G I`, `?` → `?`; in
 * the `modifier` mode each key carries ⌥ (`⌥G ⌥I`). Off macOS the modifiers
 * are spelled out (`Alt+G Alt+I`).
 */
export function formatShortcut(
  keys: string,
  mode: ShortcutMode = "keys",
  platform: KeyPlatform = "mac",
): string {
  const option = mode === "modifier" ? "⌥" : ""
  const label = keys
    .split(" ")
    .map((part) =>
      part.startsWith("shift+")
        ? `${option}⇧${part.slice("shift+".length).toUpperCase()}`
        : `${option}${part.toUpperCase()}`,
    )
    .join(" ")
  return localizeKeys(label, platform)
}

/**
 * Display spelling of a hint written for the bare-key mode on macOS (`C`,
 * `⇧V`, `⌘K`): the modifier mode adds ⌥ to hints without a modifier of their
 * own, and other platforms spell the modifiers out.
 */
export function formatShortcutHint(
  hint: string,
  mode: ShortcutMode,
  platform: KeyPlatform = "mac",
): string {
  const label =
    mode !== "modifier" || /[⌘⌥⌃]/.test(hint)
      ? hint
      : hint
          .split(" ")
          .map((part) => `⌥${part}`)
          .join(" ")
  return localizeKeys(label, platform)
}

// The mode the window listeners read. Key events only happen in the browser,
// so this module state is never consulted during SSR; the shell sets it from
// the user's preference.
let activeMode: ShortcutMode = "keys"

export function setActiveShortcutMode(mode: ShortcutMode) {
  activeMode = mode
}

export function activeShortcutMode(): ShortcutMode {
  return activeMode
}

/**
 * The registry spelling of a press under the active mode, for components
 * that own their keys (`F`, `⇧V`, `X`); `null` when no shortcut applies.
 */
export function pressedShortcut(event: KeyLike): string | null {
  return keyOf(event, activeMode, activeKeyContext())
}

/** The part of `navigator.keyboard` the layout holder uses. */
export interface KeyboardLike {
  /** Absent in Chromium, whose `Keyboard` fires no `layoutchange` yet. */
  addEventListener?: (type: "layoutchange", listener: () => void) => void
  getLayoutMap: () => Promise<KeyLayout>
}

/**
 * Holds the user's keyboard layout map. `start` asks the browser once
 * (later calls do nothing) and again on each `layoutchange` where the
 * browser fires it; the newest answer wins, and until one arrives, or
 * without the API (or when the browser refuses it), `layout()` is `null`
 * and the `modifier` mode reads punctuation by platform.
 */
export function createKeyboardLayoutHolder() {
  let layout: KeyLayout | null = null
  let started = false
  let request = 0
  return {
    layout: () => layout,
    start(keyboard: KeyboardLike | undefined) {
      if (started || typeof keyboard?.getLayoutMap !== "function") return
      started = true
      const load = () => {
        const current = ++request
        try {
          keyboard.getLayoutMap().then(
            (map) => {
              if (current === request) layout = map
            },
            () => {},
          )
        } catch {
          // A browser may refuse synchronously (a cross-origin frame).
        }
      }
      if (typeof keyboard.addEventListener === "function") {
        keyboard.addEventListener("layoutchange", load)
      }
      load()
    },
  }
}

const keyboardLayout = createKeyboardLayoutHolder()

/**
 * Starts loading the layout map in the browser; call it from an effect (it
 * never runs during SSR). Safe to call more than once.
 */
export function startKeyboardLayout() {
  if (typeof navigator === "undefined") return
  keyboardLayout.start((navigator as { keyboard?: KeyboardLike }).keyboard)
}

let keyPlatform: KeyPlatform | null = null

/** The layout and platform the window listeners match punctuation with. */
export function activeKeyContext(): KeyContext {
  keyPlatform ??= detectKeyPlatform()
  return { layout: keyboardLayout.layout(), platform: keyPlatform }
}

function isEnabled(action: ShortcutAction) {
  return action.enabled ? action.enabled() : true
}

/** Registered actions in scope order, each scope in registration order. */
export function orderActions(
  actions: readonly ShortcutAction[],
): ShortcutAction[] {
  return scopeOrder.flatMap((scope) =>
    actions.filter((action) => action.scope === scope),
  )
}

export type ShortcutMatch =
  | { action: ShortcutAction; kind: "action" }
  | { kind: "prefix"; prefix: string }
  | { kind: "none" }

/**
 * Resolves a press against the enabled actions. With a pending chord
 * prefix the two-key spelling is tried first, then the single key; a press
 * that starts one of the registered chords answers `prefix` so the caller
 * waits for the second key.
 */
export function matchShortcut(
  actions: readonly ShortcutAction[],
  pressed: string,
  prefix: string | null,
): ShortcutMatch {
  const enabled = orderActions(actions).filter(isEnabled)
  const find = (keys: string) => enabled.find((action) => action.keys === keys)
  if (prefix !== null) {
    const chord = find(`${prefix} ${pressed}`)
    if (chord) return { action: chord, kind: "action" }
  }
  const single = find(pressed)
  if (single) return { action: single, kind: "action" }
  if (enabled.some((action) => action.keys.startsWith(`${pressed} `))) {
    return { kind: "prefix", prefix: pressed }
  }
  return { kind: "none" }
}

type Listener = (actions: readonly ShortcutAction[]) => void

export class ShortcutRegistry {
  private readonly entries = new Set<readonly ShortcutAction[]>()
  private readonly listeners = new Set<Listener>()
  private cache: readonly ShortcutAction[] | null = null

  /** Adds a batch and returns its removal; the batch stays intact in order. */
  register(actions: readonly ShortcutAction[]): () => void {
    this.entries.add(actions)
    this.notify()
    return () => {
      this.entries.delete(actions)
      this.notify()
    }
  }

  list(): ShortcutAction[] {
    return orderActions([...this.entries].flat())
  }

  /** The ordered actions as a stable array: same reference until a change. */
  snapshot(): readonly ShortcutAction[] {
    this.cache ??= this.list()
    return this.cache
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify() {
    this.cache = null
    const actions = this.list()
    for (const listener of this.listeners) listener(actions)
  }
}

/** How long the first key of a chord waits for the second one. */
export const chordTimeoutMs = 1000

export interface DispatchEvent extends KeyLike {
  composedPath?: () => EventTarget[]
  preventDefault: () => void
  target: EventTarget | TypingTargetLike | null
}

/**
 * The keydown handler over a registry: skips text entry and open dialogs,
 * runs the matching action (`preventDefault` only then) and keeps the
 * pending chord prefix between two presses.
 */
export function createShortcutDispatcher(
  registry: ShortcutRegistry,
  {
    now = () => Date.now(),
    mode = activeShortcutMode,
    context = activeKeyContext,
  }: {
    now?: () => number
    mode?: () => ShortcutMode
    context?: () => KeyContext
  } = {},
) {
  let prefix: string | null = null
  let prefixAt = 0
  return (event: DispatchEvent): boolean => {
    if (isTypingTarget(event.target, event)) {
      prefix = null
      return false
    }
    const pressed = keyOf(event, mode(), context())
    if (pressed === null) return false
    const pending =
      prefix !== null && now() - prefixAt <= chordTimeoutMs ? prefix : null
    const match = matchShortcut(registry.list(), pressed, pending)
    prefix = null
    if (match.kind === "prefix") {
      prefix = match.prefix
      prefixAt = now()
      event.preventDefault()
      return true
    }
    if (match.kind === "none") return false
    event.preventDefault()
    match.action.run()
    return true
  }
}

/** The app-wide registry; components register through `registerShortcuts`. */
export const shortcuts = new ShortcutRegistry()

export function registerShortcuts(actions: readonly ShortcutAction[]) {
  return shortcuts.register(actions)
}

/** Registers the global sidebar toggle so it also appears in `?` help. */
export function registerSidebarToggleShortcut(run: () => void) {
  return registerShortcuts([
    {
      id: "toggle-sidebar",
      keys: "[",
      labelKey: "shortcuts.toggleSidebar",
      run,
      scope: "global",
    },
  ])
}

/**
 * `useRegisteredShortcuts()`: no parameters; returns the registered actions
 * (`readonly ShortcutAction[]`, scope order) and re-renders when a batch is
 * registered or removed. The array is stable between changes. Register from
 * an effect with `registerShortcuts(actions)` and return its removal.
 */
export function useRegisteredShortcuts(): readonly ShortcutAction[] {
  return useSyncExternalStore(
    (listener) => shortcuts.subscribe(listener),
    () => shortcuts.snapshot(),
    () => shortcuts.snapshot(),
  )
}
