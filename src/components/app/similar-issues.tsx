import { useRouter } from "@tanstack/react-router"
import * as React from "react"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card"
import { useI18n } from "@/lib/i18n/context"
import { findSimilarIssuesFn } from "@/server/fns"

/** Below this length the title carries no signal and the server is not asked. */
export const similarIssuesMinChars = 8
/** Keystrokes settle for this long before the server is asked. */
export const similarIssuesDebounceMs = 400

type Hit = { id: string; key: string; title: string }

/**
 * "Possíveis duplicadas": while the composer's title is typed (debounced),
 * up to 3 similar open issues with a link. Strictly advisory and
 * non-blocking: the server function never fails the composer, and a stale
 * reply for an earlier text is dropped by the cleanup flag.
 */
export function SimilarIssues({
  testId,
  text,
}: {
  testId: string
  text: string
}) {
  const { t } = useI18n()
  const router = useRouter()
  const [hits, setHits] = React.useState<Hit[]>([])
  const trimmed = text.trim()

  React.useEffect(() => {
    let current = true
    setHits([])
    if (trimmed.length < similarIssuesMinChars) return
    const timer = setTimeout(() => {
      findSimilarIssuesFn({ data: { text: trimmed } })
        .then((rows) => {
          if (!current) return
          setHits(
            rows.map((row) => ({ id: row.id, key: row.key, title: row.title })),
          )
        })
        .catch(() => {
          if (current) setHits([])
        })
    }, similarIssuesDebounceMs)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [trimmed])

  if (hits.length === 0) return null
  return (
    <Card className="gap-1 bg-muted/40" data-testid={testId} size="sm">
      <CardHeader>
        <CardDescription className="tracking-wide uppercase">
          {t("composer.similarIssues")}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col gap-0.5">
          {hits.map((hit) => (
            <li key={hit.id}>
              <a
                className="flex h-8 items-center gap-1.5 truncate text-xs/relaxed hover:underline"
                href={`/issues/${hit.id}`}
                onClick={(event) => {
                  event.preventDefault()
                  // `href` instead of the typed `to`: the issue route is ported
                  // by another slice; swap for `to: "/issues/$issueId"` then.
                  void router.navigate({ href: `/issues/${hit.id}` })
                }}
              >
                <span className="shrink-0 text-xs text-muted-foreground">
                  {hit.key}
                </span>
                <span className="truncate">{hit.title}</span>
              </a>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}
