import { useEffect, useState } from "react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import { opensAnotherPath, watchBuild } from "@/lib/stale-tab"

export function StaleTabNotice() {
  const { t } = useI18n()
  const [stale, setStale] = useState(false)
  useEffect(() => {
    let stopClicks = () => {}
    const stopWatching = watchBuild(() => {
      // Stop before the router's Link handles the click, leaving native navigation.
      // This also skips portal capture handlers: React delegates them below
      // document, unlike capture handlers in the main root.
      const onClick = (event: MouseEvent) => {
        if (opensAnotherPath(event)) event.stopPropagation()
      }
      document.addEventListener("click", onClick, { capture: true })
      stopClicks = () =>
        document.removeEventListener("click", onClick, { capture: true })
      setStale(true)
    })
    return () => {
      stopWatching()
      stopClicks()
    }
  }, [])
  if (!stale) return null
  return (
    <div
      className="fixed inset-x-2 bottom-12 z-40 mx-auto max-w-md"
      data-testid="stale-tab-notice"
    >
      <Alert role="status">
        <AlertDescription>{t("appUpdate.available")}</AlertDescription>
        <div className="mt-1">
          <Button variant="outline" onClick={() => window.location.reload()}>
            {t("appUpdate.reload")}
          </Button>
        </div>
      </Alert>
    </div>
  )
}
