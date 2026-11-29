import { useCallback, useEffect, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import type {
  WebhookDeliveryStatus,
  WebhookEventType,
} from "@/lib/webhook-fields"
import { listWebhookDeliveriesFn } from "@/server/fns"

/** Deliveries one "Carregar mais" asks for. */
const DELIVERIES_PAGE = 20

/** A delivery as the list delivers it; dates may arrive serialized. */
interface WebhookDeliveryRow {
  attempts: number
  createdAt: Date | string
  eventType: WebhookEventType
  id: string
  lastAttemptAt: Date | string | null
  lastError: string | null
  lastStatusCode: number | null
  status: WebhookDeliveryStatus
}

type DeliveryCursor = { createdAt: number; id: string }

export function webhookEventKey(event: WebhookEventType): MessageKey {
  switch (event) {
    case "issue.assigned":
      return "settings.webhooks.event.assigned"
    case "issue.unassigned":
      return "settings.webhooks.event.unassigned"
    case "issue.labels_changed":
      return "settings.webhooks.event.labelsChanged"
    case "issue.status_changed":
      return "settings.webhooks.event.statusChanged"
    case "issue.commented":
      return "settings.webhooks.event.commented"
  }
}

function deliveryStatusKey(status: WebhookDeliveryStatus): MessageKey {
  switch (status) {
    case "pending":
      return "settings.webhooks.deliveryStatus.pending"
    case "succeeded":
      return "settings.webhooks.deliveryStatus.succeeded"
    case "failed":
      return "settings.webhooks.deliveryStatus.failed"
  }
}

/** The constant `lastError` codes of the delivery worker; others read as unknown. */
function deliveryErrorKey(code: string): MessageKey {
  switch (code) {
    case "egress_blocked":
      return "settings.webhooks.deliveryError.egressBlocked"
    case "egress_busy":
      return "settings.webhooks.deliveryError.egressBusy"
    case "egress_unavailable":
      return "settings.webhooks.deliveryError.egressUnavailable"
    case "http_status":
      return "settings.webhooks.deliveryError.httpStatus"
    case "issue_missing":
      return "settings.webhooks.deliveryError.issueMissing"
    case "network_error":
      return "settings.webhooks.deliveryError.networkError"
    case "secret_unavailable":
      return "settings.webhooks.deliveryError.secretUnavailable"
    case "timeout":
      return "settings.webhooks.deliveryError.timeout"
    case "url_not_allowed":
      return "settings.webhooks.deliveryError.urlNotAllowed"
    case "webhook_disabled":
      return "settings.webhooks.deliveryError.webhookDisabled"
    default:
      return "settings.webhooks.deliveryError.unknown"
  }
}

function statusVariant(status: WebhookDeliveryStatus) {
  switch (status) {
    case "succeeded":
      return "outline" as const
    case "pending":
      return "secondary" as const
    case "failed":
      return "destructive" as const
  }
}

/**
 * One webhook's delivery log, newest first, loaded on mount and paged with
 * the server's keyset cursor. Status fields only: no payload or URL.
 */
export function WebhookDeliveries(props: { webhookId: string }) {
  const { t, formatDateTime } = useI18n()
  const hydrated = useHydrated()
  const [items, setItems] = useState<WebhookDeliveryRow[]>([])
  const [cursor, setCursor] = useState<DeliveryCursor | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const request = useRef(0)
  const mounted = useRef(true)

  const load = useCallback(
    async (before: DeliveryCursor | null) => {
      request.current += 1
      const ticket = request.current
      setPending(true)
      setError(null)
      try {
        const page = await listWebhookDeliveriesFn({
          data: {
            limit: DELIVERIES_PAGE,
            webhookId: props.webhookId,
            ...(before ? { before } : {}),
          },
        })
        if (!mounted.current || ticket !== request.current) return
        setItems((current) => {
          const base = before ? current : []
          const seen = new Set(base.map((item) => item.id))
          return [...base, ...page.items.filter((item) => !seen.has(item.id))]
        })
        setCursor(page.nextCursor)
        setLoaded(true)
      } catch (cause) {
        if (!mounted.current || ticket !== request.current) return
        setError(translateError(cause, t))
      } finally {
        if (mounted.current && ticket === request.current) setPending(false)
      }
    },
    [props.webhookId, t],
  )

  useEffect(() => {
    mounted.current = true
    void load(null)
    return () => {
      mounted.current = false
    }
  }, [load])

  // Instants render only after hydration: the server's timezone is not the
  // browser's.
  const formatInstant = (value: Date | string | null) =>
    value && hydrated ? formatDateTime(new Date(value)) : ""

  return (
    <div className="flex flex-col gap-2 pt-2" data-testid="webhook-deliveries">
      <h4 className="font-medium text-xs/relaxed">
        {t("settings.webhooks.deliveries")}
      </h4>
      {error ? (
        <p className="text-destructive text-xs/relaxed" role="alert">
          {error}
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {items.map((item) => (
            <li
              className="flex flex-col gap-0.5 py-2 text-xs/relaxed"
              data-testid="webhook-delivery-row"
              key={item.id}
            >
              <p className="flex items-center gap-2">
                <span className="truncate font-medium">
                  {t(webhookEventKey(item.eventType))}
                </span>
                <Badge variant={statusVariant(item.status)}>
                  {t(deliveryStatusKey(item.status))}
                </Badge>
              </p>
              <p className="truncate text-muted-foreground">
                {[
                  `${t("settings.webhooks.attempts")}: ${item.attempts}`,
                  item.lastStatusCode !== null
                    ? `${t("settings.webhooks.httpStatus")}: ${item.lastStatusCode}`
                    : null,
                  item.lastError ? t(deliveryErrorKey(item.lastError)) : null,
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
              </p>
              <p className="truncate text-muted-foreground">
                {`${t("settings.webhooks.createdAt")}: ${formatInstant(item.createdAt)}`}
                {item.lastAttemptAt
                  ? ` · ${t("settings.webhooks.lastAttempt")}: ${formatInstant(item.lastAttemptAt)}`
                  : null}
              </p>
            </li>
          ))}
        </ul>
      ) : loaded && !error ? (
        <p className="text-muted-foreground text-xs/relaxed">
          {t("settings.webhooks.deliveriesEmpty")}
        </p>
      ) : null}
      {cursor ? (
        <Button
          disabled={pending}
          onClick={() => void load(cursor)}
          type="button"
          variant="outline"
        >
          {t("settings.webhooks.loadMore")}
        </Button>
      ) : null}
    </div>
  )
}
