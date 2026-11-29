import { describe, expect, test, vi } from "vitest"
import {
  chordTimeoutMs,
  createKeyboardLayoutHolder,
  createShortcutDispatcher,
  formatShortcut,
  formatShortcutHint,
  isTypingTarget,
  type KeyContext,
  type KeyLike,
  keyOf,
  matchShortcut,
  orderActions,
  type ShortcutAction,
  type ShortcutMode,
  ShortcutRegistry,
} from "./shortcuts"

const press = (key: string, shiftKey = false) => ({
  altKey: false,
  ctrlKey: false,
  key,
  metaKey: false,
  shiftKey,
})

const action = (
  id: string,
  keys: string,
  scope: ShortcutAction["scope"] = "global",
  enabled?: () => boolean,
): ShortcutAction => ({
  enabled,
  id,
  keys,
  labelKey: "shortcuts.status",
  run: vi.fn(),
  scope,
})

describe("keyOf", () => {
  test("letters carry shift, punctuation stays as typed, combos are out", () => {
    expect(keyOf(press("s"))).toBe("s")
    expect(keyOf(press("P", true))).toBe("shift+p")
    expect(keyOf(press("?", true))).toBe("?")
    expect(keyOf({ ...press("k"), metaKey: true })).toBeNull()
    expect(keyOf({ ...press("v"), altKey: true })).toBeNull()
    expect(keyOf(press("Shift", true))).toBeNull()
    expect(keyOf(press(" "))).toBeNull()
  })

  test("formats for a kbd", () => {
    expect(formatShortcut("shift+p")).toBe("⇧P")
    expect(formatShortcut("g i")).toBe("G I")
    expect(formatShortcut("g 1")).toBe("G 1")
    expect(formatShortcut("?")).toBe("?")
  })

  test("a digit is read as typed in the keys mode", () => {
    expect(keyOf(press("1"))).toBe("1")
    expect(keyOf(press("9"))).toBe("9")
  })
})

describe("isTypingTarget", () => {
  const element = (tagName: string, dialog = false, editable = false) => ({
    closest: (selector: string) =>
      selector === '[role="dialog"]' && dialog ? {} : null,
    isContentEditable: editable,
    tagName,
  })

  test("inputs, editable nodes and open dialogs own their keys", () => {
    expect(isTypingTarget(element("INPUT"))).toBe(true)
    expect(isTypingTarget(element("TEXTAREA"))).toBe(true)
    expect(isTypingTarget(element("SELECT"))).toBe(true)
    expect(isTypingTarget(element("DIV", false, true))).toBe(true)
    expect(isTypingTarget(element("BUTTON", true))).toBe(true)
    expect(isTypingTarget(element("BUTTON"))).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
    expect(isTypingTarget({})).toBe(false)
  })
})

describe("matchShortcut", () => {
  const actions = [
    action("issues", "g i"),
    action("board", "g b"),
    action("status", "s", "issue"),
    action("off", "o", "issue", () => false),
  ]

  test("single keys, chords and disabled actions", () => {
    expect(matchShortcut(actions, "s", null)).toMatchObject({
      action: { id: "status" },
      kind: "action",
    })
    expect(matchShortcut(actions, "g", null)).toEqual({
      kind: "prefix",
      prefix: "g",
    })
    expect(matchShortcut(actions, "i", "g")).toMatchObject({
      action: { id: "issues" },
      kind: "action",
    })
    // A stale prefix does not swallow a single-key action.
    expect(matchShortcut(actions, "s", "g")).toMatchObject({
      action: { id: "status" },
    })
    expect(matchShortcut(actions, "o", null)).toEqual({ kind: "none" })
    expect(matchShortcut(actions, "z", null)).toEqual({ kind: "none" })
  })

  test("context scopes come before global, registration order within", () => {
    const ordered = orderActions([
      action("nav", "g i", "global"),
      action("bulk", "s", "selection"),
      action("one", "s", "issue"),
      action("two", "p", "issue"),
    ]).map((entry) => entry.id)
    expect(ordered).toEqual(["one", "two", "bulk", "nav"])
  })
})

describe("dispatcher", () => {
  test("runs actions, honours the chord timeout and skips text entry", () => {
    const registry = new ShortcutRegistry()
    const issues = action("issues", "g i")
    const status = action("status", "s", "issue")
    const unregister = registry.register([issues, status])
    let clock = 0
    const dispatch = createShortcutDispatcher(registry, { now: () => clock })
    const event = (key: string, target: unknown = { closest: () => null }) => ({
      ...press(key),
      preventDefault: vi.fn(),
      target: target as never,
    })

    const first = event("g")
    expect(dispatch(first)).toBe(true)
    expect(first.preventDefault).toHaveBeenCalled()
    clock += chordTimeoutMs + 1
    expect(dispatch(event("i"))).toBe(false)
    expect(issues.run).not.toHaveBeenCalled()

    dispatch(event("g"))
    clock += 100
    expect(dispatch(event("i"))).toBe(true)
    expect(issues.run).toHaveBeenCalledTimes(1)

    const typing = event("s", { closest: () => null, tagName: "INPUT" })
    expect(dispatch(typing)).toBe(false)
    expect(status.run).not.toHaveBeenCalled()
    expect(dispatch(event("s"))).toBe(true)
    expect(status.run).toHaveBeenCalledTimes(1)

    unregister()
    expect(dispatch(event("s"))).toBe(false)
    expect(status.run).toHaveBeenCalledTimes(1)
  })

  test("registry notifies subscribers with the ordered list", () => {
    const registry = new ShortcutRegistry()
    const seen: string[][] = []
    registry.subscribe((actions) => seen.push(actions.map((a) => a.id)))
    const off = registry.register([action("nav", "g i")])
    registry.register([action("status", "s", "issue")])
    off()
    expect(seen).toEqual([["nav"], ["status", "nav"], ["status"]])
  })
})

describe("shortcut modes", () => {
  const pressLike = (over: Partial<KeyLike>): KeyLike => ({
    altKey: false,
    ctrlKey: false,
    key: "",
    metaKey: false,
    shiftKey: false,
    ...over,
  })

  test("keys mode reads bare keys and ignores ⌥", () => {
    expect(keyOf(pressLike({ key: "c" }), "keys")).toBe("c")
    expect(
      keyOf(pressLike({ altKey: true, code: "KeyC", key: "ç" }), "keys"),
    ).toBe(null)
  })

  test("modifier mode needs ⌥ and reads the physical key", () => {
    expect(keyOf(pressLike({ key: "c", code: "KeyC" }), "modifier")).toBe(null)
    // macOS: Option+C types "ç"; the code still says KeyC.
    expect(
      keyOf(pressLike({ altKey: true, code: "KeyC", key: "ç" }), "modifier"),
    ).toBe("c")
    expect(
      keyOf(
        pressLike({ altKey: true, code: "KeyV", key: "◊", shiftKey: true }),
        "modifier",
      ),
    ).toBe("shift+v")
    expect(
      keyOf(
        pressLike({ altKey: true, code: "BracketLeft", key: "“" }),
        "modifier",
      ),
    ).toBe("[")
    expect(
      keyOf(
        pressLike({ altKey: true, code: "Slash", key: "¿", shiftKey: true }),
        "modifier",
      ),
    ).toBe("?")
    expect(
      keyOf(
        pressLike({ altKey: true, code: "KeyC", key: "c", metaKey: true }),
        "modifier",
      ),
    ).toBe(null)
  })

  test("off mode fires nothing", () => {
    expect(keyOf(pressLike({ key: "c" }), "off")).toBe(null)
    expect(keyOf(pressLike({ altKey: true, code: "KeyC" }), "off")).toBe(null)
  })

  test("formats keys and hints with ⌥ in the modifier mode", () => {
    expect(formatShortcut("g i", "modifier")).toBe("⌥G ⌥I")
    expect(formatShortcut("g 1", "modifier")).toBe("⌥G ⌥1")
    expect(formatShortcut("shift+p", "modifier")).toBe("⌥⇧P")
    expect(formatShortcut("g i")).toBe("G I")
    expect(formatShortcutHint("⇧V", "modifier")).toBe("⌥⇧V")
    expect(formatShortcutHint("⌘K", "modifier")).toBe("⌘K")
    expect(formatShortcutHint("C", "keys")).toBe("C")
  })

  test("the dispatcher follows the mode it is given", () => {
    const registry = new ShortcutRegistry()
    let ran = 0
    registry.register([
      {
        id: "create",
        keys: "c",
        labelKey: "shortcuts.toggleSidebar",
        run: () => {
          ran += 1
        },
        scope: "global",
      },
    ])
    let mode: ShortcutMode = "modifier"
    const dispatch = createShortcutDispatcher(registry, {
      now: () => 0,
      mode: () => mode,
    })
    const event = (over: Partial<KeyLike>) => ({
      ...pressLike(over),
      preventDefault: () => {},
      target: null,
    })
    dispatch(event({ key: "c", code: "KeyC" }))
    expect(ran).toBe(0)
    dispatch(event({ altKey: true, code: "KeyC", key: "ç" }))
    expect(ran).toBe(1)
    mode = "off"
    dispatch(event({ altKey: true, code: "KeyC", key: "ç" }))
    expect(ran).toBe(1)
  })

  test("a digit completes a chord, in both modes", () => {
    const registry = new ShortcutRegistry()
    const runs: string[] = []
    registry.register([
      {
        id: "go-two",
        keys: "g 2",
        labelKey: "shortcuts.toggleSidebar",
        run: () => runs.push("two"),
        scope: "global",
      },
      {
        id: "go-three",
        keys: "g 3",
        labelKey: "shortcuts.toggleSidebar",
        run: () => runs.push("three"),
        scope: "global",
      },
    ])
    const event = (over: Partial<KeyLike>) => ({
      ...pressLike(over),
      preventDefault: () => {},
      target: null,
    })
    const keys = createShortcutDispatcher(registry, {
      now: () => 0,
      mode: () => "keys",
    })
    expect(keys(event({ key: "g" }))).toBe(true)
    expect(keys(event({ key: "2" }))).toBe(true)
    expect(runs).toEqual(["two"])
    // A bare digit matches nothing (no single-key digit is registered).
    expect(keys(event({ key: "3" }))).toBe(false)
    // The modifier mode reads the digit from the physical code: on macOS
    // Alt+2 types `²`, which only the code says is `2`.
    const alt = createShortcutDispatcher(registry, {
      now: () => 0,
      mode: () => "modifier",
    })
    expect(alt(event({ altKey: true, code: "KeyG", key: "g" }))).toBe(true)
    expect(alt(event({ altKey: true, code: "Digit2", key: "²" }))).toBe(true)
    expect(runs).toEqual(["two", "two"])
  })
})

describe("isTypingTarget inside menus", () => {
  test("a key inside an open menu is not a shortcut", () => {
    const inMenu = {
      closest: (selector: string) => (selector === '[role="menu"]' ? {} : null),
      tagName: "DIV",
    }
    const outside = { closest: () => null, tagName: "DIV" }
    expect(isTypingTarget(inMenu)).toBe(true)
    expect(isTypingTarget(outside)).toBe(false)
  })
})

describe("key labels per platform", () => {
  test("macOS keeps the symbols; other platforms spell modifiers out", () => {
    expect(formatShortcut("g i", "modifier", "mac")).toBe("⌥G ⌥I")
    expect(formatShortcut("g i", "modifier", "other")).toBe("Alt+G Alt+I")
    expect(formatShortcut("g 1", "modifier", "other")).toBe("Alt+G Alt+1")
    expect(formatShortcut("shift+p", "keys", "other")).toBe("Shift+P")
    expect(formatShortcutHint("⌘K", "keys", "other")).toBe("Ctrl+K")
    expect(formatShortcutHint("⇧V", "modifier", "other")).toBe("Alt+Shift+V")
    expect(formatShortcutHint("C", "keys", "other")).toBe("C")
  })
})

describe("isTypingTarget with extension overlays", () => {
  // closest() answers per selector, like the DOM.
  const element = (tagName: string, matches: Record<string, boolean>) => ({
    closest: (selector: string) => (matches[selector] ? {} : null),
    isConnected: true,
    tagName,
  })

  test("the Pinar host (closed shadow root) owns its keys", () => {
    const host = element("DIV", { "[data-pinar]": true })
    expect(isTypingTarget(host)).toBe(true)
  })

  test("an overlay mounted outside <body> owns its keys", () => {
    const overlay = element("DIV", { body: false })
    expect(isTypingTarget(overlay)).toBe(true)
  })

  test("a page element inside <body> is not text entry", () => {
    const row = element("DIV", { body: true })
    expect(isTypingTarget(row)).toBe(false)
  })

  test("an input inside an open shadow root is found through composedPath", () => {
    const host = element("DIV", { body: true })
    const input = element("INPUT", { body: true })
    expect(isTypingTarget(host, { composedPath: () => [input as never] })).toBe(
      true,
    )
  })
})

describe("modifier mode across keyboard layouts", () => {
  const alt = (code: string, key: string, shiftKey = false): KeyLike => ({
    altKey: true,
    code,
    ctrlKey: false,
    key,
    metaKey: false,
    shiftKey,
  })
  // What `navigator.keyboard.getLayoutMap()` answers: the unshifted
  // character of each physical key in the user's layout.
  const abnt2Map = new Map([
    ["BracketLeft", "´"],
    ["BracketRight", "["],
    ["Backslash", "]"],
    ["IntlRo", "/"],
    ["Slash", ";"],
    ["KeyC", "c"],
  ])
  const usMap = new Map([
    ["BracketLeft", "["],
    ["BracketRight", "]"],
    ["Slash", "/"],
    ["KeyC", "c"],
  ])
  const withMap = (layout: Map<string, string>): KeyContext => ({
    layout,
    platform: "mac",
  })
  const macNoMap: KeyContext = { layout: null, platform: "mac" }
  const otherNoMap: KeyContext = { layout: null, platform: "other" }

  test("ABNT2 with the layout map: [ on BracketRight, / and ? on IntlRo", () => {
    const ctx = withMap(abnt2Map)
    expect(keyOf(alt("BracketRight", "‘"), "modifier", ctx)).toBe("[")
    expect(keyOf(alt("BracketRight", "’", true), "modifier", ctx)).toBe("{")
    expect(keyOf(alt("IntlRo", "÷"), "modifier", ctx)).toBe("/")
    expect(keyOf(alt("IntlRo", "¿", true), "modifier", ctx)).toBe("?")
    // ABNT2's Slash key types `;`, which no shortcut uses.
    expect(keyOf(alt("Slash", "…", true), "modifier", ctx)).toBe(null)
    // ABNT2's BracketLeft is the acute accent: named as typed, unregistered.
    expect(keyOf(alt("BracketLeft", "´"), "modifier", ctx)).toBe("´")
    // The map is also used off macOS.
    const other: KeyContext = { layout: abnt2Map, platform: "other" }
    expect(keyOf(alt("BracketRight", "["), "modifier", other)).toBe("[")
  })

  test("ABNT2 on macOS without the map: IntlRo gives / and ?", () => {
    expect(keyOf(alt("IntlRo", "÷"), "modifier", macNoMap)).toBe("/")
    expect(keyOf(alt("IntlRo", "¿", true), "modifier", macNoMap)).toBe("?")
  })

  test("off macOS without the map: the typed punctuation is used", () => {
    // Windows/Linux ABNT2: Alt does not change the printable key.
    expect(keyOf(alt("BracketRight", "["), "modifier", otherNoMap)).toBe("[")
    expect(keyOf(alt("IntlRo", "?", true), "modifier", otherNoMap)).toBe("?")
    // A dead key or a non-printable key is not a shortcut.
    expect(keyOf(alt("BracketLeft", "Dead"), "modifier", otherNoMap)).toBe(null)
  })

  test("digits are read by physical code ahead of the layout map", () => {
    // A layout may bind `Digit1` to a symbol; the registry reads the code.
    const digitsMap = new Map<string, string>([["Digit1", "!"]])
    const withDigitMap: KeyContext = { layout: digitsMap, platform: "mac" }
    expect(keyOf(alt("Digit1", "1"), "modifier", withDigitMap)).toBe("1")
    expect(keyOf(alt("Digit2", "2"), "modifier", macNoMap)).toBe("2")
    expect(keyOf(alt("Digit9", "9"), "modifier", otherNoMap)).toBe("9")
    // With Shift a digit spells nothing, and `Digit0` is no registry key.
    expect(keyOf(alt("Digit1", "!", true), "modifier", otherNoMap)).toBe(null)
    expect(keyOf(alt("Digit0", "0"), "modifier", otherNoMap)).toBe(null)
  })

  test("the US layout keeps today's results in all three situations", () => {
    for (const [ctx, open, close, slash, question] of [
      [withMap(usMap), "“", "‘", "÷", "¿"],
      [macNoMap, "“", "‘", "÷", "¿"],
      [otherNoMap, "[", "]", "/", "?"],
    ] as const) {
      expect(keyOf(alt("BracketLeft", open), "modifier", ctx)).toBe("[")
      expect(keyOf(alt("BracketRight", close), "modifier", ctx)).toBe("]")
      expect(keyOf(alt("Slash", slash), "modifier", ctx)).toBe("/")
      expect(keyOf(alt("Slash", question, true), "modifier", ctx)).toBe("?")
    }
  })

  test("letters keep reading the physical key", () => {
    for (const ctx of [withMap(abnt2Map), macNoMap, otherNoMap]) {
      expect(keyOf(alt("KeyC", "ç"), "modifier", ctx)).toBe("c")
      expect(keyOf(alt("KeyV", "◊", true), "modifier", ctx)).toBe("shift+v")
    }
  })

  test("the keys mode ignores the layout context", () => {
    const press = (key: string, code: string): KeyLike => ({
      ...alt(code, key),
      altKey: false,
    })
    expect(keyOf(press("[", "BracketRight"), "keys", withMap(abnt2Map))).toBe(
      "[",
    )
    expect(keyOf(press("?", "IntlRo"), "keys", otherNoMap)).toBe("?")
  })

  test("the dispatcher reads the layout context it is given", () => {
    const registry = new ShortcutRegistry()
    const toggle = action("toggle", "[")
    registry.register([toggle])
    let ctx: KeyContext = macNoMap
    const dispatch = createShortcutDispatcher(registry, {
      now: () => 0,
      mode: () => "modifier",
      context: () => ctx,
    })
    const event = { ...alt("BracketRight", "‘"), preventDefault: vi.fn() }
    expect(dispatch({ ...event, target: null })).toBe(false)
    ctx = withMap(abnt2Map)
    expect(dispatch({ ...event, target: null })).toBe(true)
    expect(toggle.run).toHaveBeenCalledTimes(1)
  })
})

describe("keyboard layout holder", () => {
  type Handler = () => void
  function fakeKeyboard() {
    const handlers = new Set<Handler>()
    const pending: Array<(map: Map<string, string>) => void> = []
    return {
      addEventListener: (type: string, handler: Handler) => {
        if (type === "layoutchange") handlers.add(handler)
      },
      fire: () => {
        for (const handler of handlers) handler()
      },
      getLayoutMap: vi.fn(
        () =>
          new Promise<Map<string, string>>((resolve) => {
            pending.push(resolve)
          }),
      ),
      pending,
    }
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  test("loads the map once, reloads on layoutchange, latest answer wins", async () => {
    const keyboard = fakeKeyboard()
    const holder = createKeyboardLayoutHolder()
    expect(holder.layout()).toBe(null)
    holder.start(keyboard)
    holder.start(keyboard)
    expect(keyboard.getLayoutMap).toHaveBeenCalledTimes(1)
    // Until the map resolves the lookup stays null (today's behavior).
    expect(holder.layout()).toBe(null)
    keyboard.pending[0]?.(new Map([["BracketRight", "["]]))
    await flush()
    expect(holder.layout()?.get("BracketRight")).toBe("[")

    keyboard.fire()
    keyboard.fire()
    expect(keyboard.getLayoutMap).toHaveBeenCalledTimes(3)
    // The newer request answers first; the older one must not overwrite it.
    keyboard.pending[2]?.(new Map([["BracketRight", "]"]]))
    await flush()
    keyboard.pending[1]?.(new Map([["BracketRight", "x"]]))
    await flush()
    expect(holder.layout()?.get("BracketRight")).toBe("]")
  })

  test("Chromium's keyboard has no layoutchange event: the map still loads", async () => {
    const holder = createKeyboardLayoutHolder()
    const throwing = createKeyboardLayoutHolder()
    expect(() =>
      holder.start({
        getLayoutMap: () => Promise.resolve(new Map([["IntlRo", "/"]])),
      }),
    ).not.toThrow()
    expect(() =>
      throwing.start({
        getLayoutMap: () => {
          throw new Error("SecurityError")
        },
      }),
    ).not.toThrow()
    await flush()
    expect(holder.layout()?.get("IntlRo")).toBe("/")
    expect(throwing.layout()).toBe(null)
  })

  test("a browser without the API or a rejected request keeps null", async () => {
    const holder = createKeyboardLayoutHolder()
    holder.start(undefined)
    expect(holder.layout()).toBe(null)
    const failing = createKeyboardLayoutHolder()
    failing.start({
      addEventListener: () => {},
      getLayoutMap: () => Promise.reject(new Error("denied")),
    })
    await flush()
    expect(failing.layout()).toBe(null)
  })
})
