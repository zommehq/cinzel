import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
} from "react"

/** Keeps every once-shown key protected when more than one agent's key panel is open. */
const SettingsDismissGuard = createContext<
  (token: symbol, held: boolean) => void
>(() => {})

export function SettingsDismissGuardProvider({
  children,
  value,
}: {
  children: React.ReactNode
  value: (held: boolean) => void
}) {
  const holders = useRef(new Set<symbol>())
  const update = useCallback(
    (token: symbol, held: boolean) => {
      if (held) holders.current.add(token)
      else holders.current.delete(token)
      value(holders.current.size > 0)
    },
    [value],
  )
  return (
    <SettingsDismissGuard.Provider value={update}>
      {children}
    </SettingsDismissGuard.Provider>
  )
}

export function useHoldSettingsOpen(held: boolean) {
  const update = useContext(SettingsDismissGuard)
  const token = useRef(Symbol())
  useEffect(() => {
    update(token.current, held)
    return () => update(token.current, false)
  }, [held, update])
}
