import { useSyncExternalStore } from "react"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import IconCircleCheck from "~icons/tabler/circle-check"
import IconInfoCircle from "~icons/tabler/info-circle"
import IconAlertTriangle from "~icons/tabler/alert-triangle"
import IconAlertOctagon from "~icons/tabler/alert-octagon"
import IconLoader from "~icons/tabler/loader"
import {
  readThemePreference,
  THEME_EVENT,
  type ThemePreference,
} from "@/lib/theme"

// The app's own theme preference (`src/lib/theme.ts`, applied by
// `ThemeRoot`), not next-themes: Sonner resolves "system" itself.
function subscribeTheme(onChange: () => void) {
  window.addEventListener(THEME_EVENT, onChange)
  window.addEventListener("storage", onChange)
  return () => {
    window.removeEventListener(THEME_EVENT, onChange)
    window.removeEventListener("storage", onChange)
  }
}

const serverTheme = (): ThemePreference => "system"

const Toaster = ({ ...props }: ToasterProps) => {
  const theme = useSyncExternalStore(
    subscribeTheme,
    readThemePreference,
    serverTheme,
  )

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      icons={{
        success: (
          <IconCircleCheck className="size-4" />
        ),
        info: (
          <IconInfoCircle className="size-4" />
        ),
        warning: (
          <IconAlertTriangle className="size-4" />
        ),
        error: (
          <IconAlertOctagon className="size-4" />
        ),
        loading: (
          <IconLoader className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
