// GitHub pull-request block of the issue card aside (CIN-139). Presentation
// only: the route owns the reads and the writes (injected as stable props),
// the server scheduler owns cache quality. The component never estimates
// freshness from a timestamp, never calls GitHub itself, and never mixes the
// PR state with the CI state.

import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { parseGithubPrUrl } from "@/lib/github-pr"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import type {
  GithubPrLinkView,
  GithubPrProjection,
} from "@/server/commands/github-pr"

/**
 * The single presentation value of the read. `unavailable` comes from the
 * projection union; a live link presents the scheduler's `quality` when it
 * carries one (`awaiting` → `waiting`, `fresh`/`stale` as-is); without a
 * quality (the baseline shape, before the scheduler slice lands) a link
 * without `lastReadAt` waits for its first read and one with it reads
 * `fresh` — the component never estimates from a timestamp.
 */
export type IssueGithubPrFreshness =
  | "waiting"
  | "fresh"
  | "stale"
  | "unavailable"

/**
 * The scheduler contract observed by the orchestrator: an available link
 * carries `quality` on every path (GET and POST, the idempotent POST
 * included). Declared here as an optional widening because the domain type
 * in `@/server/commands/github-pr` does not carry the field until the
 * scheduler slice lands; once it does, this widening narrows to the domain
 * field without touching this component.
 */
type GithubPrReadQuality = "awaiting" | "fresh" | "stale"
type GithubPrLinkViewWithQuality = GithubPrLinkView & {
  quality?: GithubPrReadQuality
}

/** The read state of one issue, as the route loader hands it over. */
export type IssueGithubPrReadState = {
  /** Workspace configuration of the GitHub reads for this issue. */
  enabled: boolean
  /** The projection of this issue: live link, unavailable link, or none. */
  link: GithubPrProjection
}

export type IssueGithubPrPanelProps = {
  /** Initial read state; from then on the component owns its presentation. */
  initialState: IssueGithubPrReadState
  /** Link (or replace) through the canonical URL; resolves with the new projection. */
  linkPr: (canonicalUrl: string) => Promise<GithubPrProjection>
  /** Reload the projection of this same issue. */
  reload: () => Promise<IssueGithubPrReadState>
  /** Editor view: without write affordances. */
  readOnly: boolean
  /** Remove by the opaque id of the current projection; resolves with it. */
  unlinkPr: (id: string) => Promise<GithubPrProjection>
  /** Poll cadence of the projection; the product default is 15 s. */
  reloadIntervalMs?: number
}

const defaultReloadIntervalMs = 15_000

type View = {
  enabled: boolean
  freshness: IssueGithubPrFreshness | null
  projection: GithubPrProjection
}

/**
 * Presentation rule of the freshness value: an unavailable projection always
 * collapses to `unavailable`; a live link shows the server's `quality`
 * wherever it appears (initial state, reload, and the link POST answer —
 * the idempotent one may well say `stale`); without a quality, the absence
 * of `lastReadAt` means waiting and its presence means fresh — never a
 * timestamp estimate.
 */
function deriveFreshness(
  projection: GithubPrProjection,
): IssueGithubPrFreshness | null {
  if (projection === null) return null
  if (projection.availability === "unavailable") return "unavailable"
  const quality = (projection as GithubPrLinkViewWithQuality).quality
  if (quality === "awaiting") return "waiting"
  if (quality === "fresh" || quality === "stale") return quality
  return projection.lastReadAt === null ? "waiting" : "fresh"
}

function viewFromState(state: IssueGithubPrReadState): View {
  return {
    enabled: state.enabled,
    freshness: deriveFreshness(state.link),
    projection: state.link,
  }
}

export function IssueGithubPrPanel(
  props: IssueGithubPrPanelProps,
): React.ReactNode {
  const { initialState, linkPr, readOnly, reload, reloadIntervalMs, unlinkPr } =
    props
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const [view, setView] = useState<View>(() => viewFromState(initialState))
  const [draft, setDraft] = useState("")
  const [formOpen, setFormOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<"link" | "remove" | null>(null)

  // Guards. `seq` invalidates a read in flight the moment a mutation starts
  // or the component unmounts, so a late answer can neither recreate an old
  // link nor overwrite a recent value; `mounted` drops continuations after
  // unmount; the synchronous locks stop a double-submit inside one event,
  // before React can re-render and disable the button.
  const seq = useRef(0)
  const mounted = useRef(true)
  const reading = useRef(false)
  const mutating = useRef(false)
  const viewRef = useRef(view)
  viewRef.current = view

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      seq.current += 1
      // A queued re-read dies with the card: the issue the panel switched
      // away from must not get a further GET after the unmount.
      reread.current = false
    }
  }, [])

  // Loader reconciliation under write arbitration. A reference-new
  // `initialState` is a snapshot of this same issue (the route key keeps
  // workspace and issue apart), but a snapshot that arrives while a local
  // write is in flight — or while the arbitration window of a settled
  // write is open — cannot be ordered against that write: loader answers
  // carry no stamp, and the opaque occurrence id survives scheduler
  // updates, so the same id can legally arrive with a different CI state
  // or quality. No age is guessed from the identity: the snapshot is
  // held, never adopted, and the ambiguity is settled by order — a fresh
  // read requested the moment it can be. Order is measured against the
  // publish itself: each loader publish bumps `loaderEpoch`, the held
  // snapshot carries the epoch that created it, and a read captures the
  // epoch it started at. A response can only close the window (and clear
  // the demand) when its read started after the publish it is supposed to
  // arbitrate; an answer begun earlier has no known order against that
  // snapshot, applies nothing, and leaves the demand for a newer read.
  // When a write is rejected it changed nothing on the server, so the
  // held snapshot is applied as-is — unless an earlier confirmed write
  // still has the window open, in which case the snapshot predates that
  // confirmation and applying it would restore the face the confirmation
  // replaced: the presentation stays and a fresh read orders the
  // snapshot. Outside the window the snapshot is the freshest word and is
  // adopted — first enablement, mid-session disablement, either direction
  // of availability — and it supersedes a read started earlier, so the
  // seq bumps with it. Queued re-reads belong to the mounted card: the
  // unmount (an issue switch) drops them with the interval, so no GET for
  // the old issue can start behind the new card.
  const arbitration = useRef(false)
  const heldLoader = useRef<{
    epoch: number
    state: IssueGithubPrReadState
  } | null>(null)
  const loaderEpoch = useRef(0)
  const reread = useRef(false)
  const runReadRef = useRef<() => Promise<void>>(async () => {})

  // Identities below are stable (refs only), so the effect and callback
  // lists that name them never widen the reconciliation's trigger set.
  const requestArbitrationRead = useCallback((): void => {
    // The read belongs to a live card: after an unmount there is no panel
    // left to present the answer, and the next issue's card must not pay
    // for the issue that was switched away from.
    if (!mounted.current) return
    if (reading.current || mutating.current) {
      // The in-flight actor re-runs the read when it finishes.
      reread.current = true
      return
    }
    void runReadRef.current()
  }, [])

  const drainReread = useCallback((): void => {
    if (!reread.current) return
    reread.current = false
    requestArbitrationRead()
  }, [requestArbitrationRead])

  const applyHeldLoaderOnFailure = useCallback((): void => {
    // A rejected write changed nothing on the server, so a snapshot held
    // during it is consistent with the row as it stands: apply it now,
    // recovery must not wait for an old write's echo or for the next
    // interval. The exception is an earlier confirmed write with the
    // window still open: the held snapshot predates that confirmation, so
    // the confirmed presentation stays and only a fresh read may order
    // the snapshot.
    const held = heldLoader.current
    if (held === null || !mounted.current) return
    if (arbitration.current) {
      requestArbitrationRead()
      return
    }
    heldLoader.current = null
    seq.current += 1
    setView(viewFromState(held.state))
  }, [requestArbitrationRead])

  const loaderRef = useRef(initialState)
  useEffect(() => {
    if (initialState === loaderRef.current) return
    loaderRef.current = initialState
    loaderEpoch.current += 1
    if (mutating.current || arbitration.current) {
      heldLoader.current = { epoch: loaderEpoch.current, state: initialState }
      requestArbitrationRead()
      return
    }
    seq.current += 1
    setView(viewFromState(initialState))
  }, [initialState, requestArbitrationRead])

  const runRead = useCallback(async () => {
    const current = viewRef.current
    // A held loader also needs a fresh read when removal left the disabled
    // card empty. That read lets a re-enabled integration reappear.
    if (reading.current || mutating.current) return
    if (!current.enabled && current.projection === null && !heldLoader.current)
      return
    reading.current = true
    const ticket = seq.current
    const epoch = loaderEpoch.current
    try {
      const next = await reload()
      if (mounted.current && ticket === seq.current) {
        const held = heldLoader.current
        if (held === null || held.epoch <= epoch) {
          // A read started after every write and every publish it races:
          // the server's word now, the arbitration it arbitrated is over,
          // and the held snapshot lost the race by order, not identity.
          arbitration.current = false
          heldLoader.current = null
          setView(viewFromState(next))
        } else {
          // The read started before the publish that created the hold:
          // the answer has no known order against that snapshot, so it
          // neither applies nor clears the demand. The publish already
          // queued the newer read that will arbitrate it.
          reread.current = true
        }
      }
    } catch {
      // A failed revalidation is recoverable: the presentation stays as it
      // is and the next cycle tries again.
    } finally {
      reading.current = false
      drainReread()
    }
  }, [drainReread, reload])
  runReadRef.current = runRead

  useEffect(() => {
    const id = setInterval(() => {
      void runRead()
    }, reloadIntervalMs ?? defaultReloadIntervalMs)
    return () => clearInterval(id)
  }, [reloadIntervalMs, runRead])

  async function submitLink(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (mutating.current) return
    // The current configuration decides, not the one the form was opened
    // under: the loader can disable the integration while the form is on
    // screen, and a key pressed before the unmount must not POST.
    if (!viewRef.current.enabled) return
    // The same parser as the server boundary: anything that is not exactly
    // one canonical pull-request URL never leaves the component.
    const ref = parseGithubPrUrl(draft)
    if (!ref) {
      setError(t("errors.githubPr.urlInvalid"))
      return
    }
    mutating.current = true
    seq.current += 1
    setBusy("link")
    setError(null)
    try {
      const projection = await linkPr(ref.url)
      if (mounted.current) {
        // A confirmed write updates through the returned projection; the
        // presentation takes its quality (the idempotent answer may be
        // stale) and nothing carries over from the replaced link. The
        // window it opens defers every racing loader snapshot to a fresh
        // read.
        arbitration.current = true
        setView((prev) => ({
          enabled: prev.enabled,
          freshness: deriveFreshness(projection),
          projection,
        }))
        setDraft("")
        setFormOpen(false)
      }
    } catch (cause) {
      // A refused write keeps the confirmed presentation and the draft.
      if (mounted.current) setError(translateError(cause, t))
      applyHeldLoaderOnFailure()
    } finally {
      mutating.current = false
      if (mounted.current) setBusy(null)
      drainReread()
    }
  }

  async function submitRemove(): Promise<void> {
    if (mutating.current) return
    // The id is read from the current projection at submit time, never from
    // an older response: an available link carries `id`, an unavailable one
    // carries `linkId`.
    const projection = viewRef.current.projection
    const id =
      projection === null
        ? null
        : projection.availability === "available"
          ? projection.id
          : projection.linkId
    if (id === null) return
    mutating.current = true
    seq.current += 1
    setBusy("remove")
    setError(null)
    try {
      const next = await unlinkPr(id)
      if (mounted.current) {
        // Same arbitration as a link: the removal is confirmed, and a
        // loader snapshot racing it is held for a fresh read instead of
        // resurrecting the rows.
        arbitration.current = true
        setView((prev) => ({
          enabled: prev.enabled,
          freshness: deriveFreshness(next),
          projection: next,
        }))
      }
    } catch (cause) {
      // A conflict keeps the current presentation exactly as it is.
      if (mounted.current) setError(translateError(cause, t))
      applyHeldLoaderOnFailure()
    } finally {
      mutating.current = false
      if (mounted.current) setBusy(null)
      drainReread()
    }
  }

  const { projection } = view
  const available =
    projection !== null && projection.availability === "available"
  // No configuration and no occurrence: the block does not exist. A linked
  // issue shows the block even with configuration off — an `unavailable`
  // link must stay removable.
  if (projection === null && (!view.enabled || readOnly)) return null

  // The write form exists only while the integration is on: a loader that
  // disables the configuration with the form open retires the field and
  // the confirmation (the submit handler also re-checks `enabled` for a
  // key pressed before the unmount). The draft and the open state stay,
  // so a re-enablement returns the form as it was.
  const showForm =
    !readOnly && view.enabled && (projection === null || formOpen)

  return (
    <section
      aria-labelledby="issue-github-pr-title"
      className="mt-4 border-t border-border pt-3"
      data-testid="github-pr-panel"
    >
      <h3 className="mb-2 font-medium text-sm" id="issue-github-pr-title">
        {t("githubPr.title")}
      </h3>
      <div
        aria-busy={busy !== null ? "true" : undefined}
        className="flex flex-col gap-2"
      >
        {showForm ? (
          <form
            className="flex flex-col gap-2"
            data-testid="github-pr-form"
            onSubmit={(event) => {
              void submitLink(event)
            }}
          >
            <Label htmlFor="issue-github-pr-url">
              {t("githubPr.linkAction")}
            </Label>
            <Input
              autoComplete="off"
              data-testid="github-pr-url"
              disabled={busy !== null}
              id="issue-github-pr-url"
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t("githubPr.urlPlaceholder")}
              type="url"
              value={draft}
            />
            <div className="flex gap-2">
              <Button
                data-testid="github-pr-confirm"
                disabled={busy !== null}
                size="xs"
                type="submit"
              >
                {t("githubPr.confirm")}
              </Button>
              {projection !== null ? (
                <Button
                  data-testid="github-pr-form-cancel"
                  disabled={busy !== null}
                  onClick={() => {
                    setFormOpen(false)
                    setError(null)
                  }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {t("githubPr.cancel")}
                </Button>
              ) : null}
            </div>
          </form>
        ) : null}
        {available ? (
          <dl
            className="flex flex-col gap-1 text-xs/relaxed"
            data-testid="github-pr-rows"
          >
            <Row
              label={t("githubPr.prNumber", { number: projection.prNumber })}
            >
              {/* A block box inside the minmax(0,1fr) column: an inline
                  anchor would overflow the column and clip at the viewport
                  edge without an ellipsis. */}
              <a
                className="block min-w-0 truncate text-primary underline underline-offset-2"
                data-testid="github-pr-url"
                href={projection.canonicalUrl}
                rel="noopener noreferrer"
                target="_blank"
                title={t("githubPr.openAria")}
              >
                {projection.canonicalUrl}
              </a>
            </Row>
            <Row label={t("githubPr.stateLabel")}>
              <span data-testid="github-pr-state">
                {projection.prState === null
                  ? t("githubPr.waiting")
                  : t(`githubPr.prState.${projection.prState}`)}
              </span>
            </Row>
            <Row label={t("githubPr.checksLabel")}>
              <span data-testid="github-pr-ci">
                {projection.checkState === null
                  ? t("githubPr.waiting")
                  : t(`githubPr.ci.${projection.checkState}`)}
              </span>
            </Row>
            <Row label={t("githubPr.lastReadLabel")}>
              {/* Quality and instant are separate boxes with a real gap:
                  bare inline siblings collide ("Leitura recente3 de dez.")
                  and wrap apart on a narrow column. */}
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span data-testid="github-pr-freshness">
                  {view.freshness === null
                    ? t("githubPr.waiting")
                    : t(`githubPr.${view.freshness}`)}
                </span>
                {projection.lastReadAt !== null ? (
                  <span
                    className="text-muted-foreground"
                    data-testid="github-pr-last-read"
                  >
                    {/* The instant renders only after hydration; SSR and the
                        first paint keep the same structure. */}
                    {hydrated ? formatDateTime(projection.lastReadAt) : ""}
                  </span>
                ) : null}
              </div>
            </Row>
          </dl>
        ) : null}
        {projection !== null && !available ? (
          <p
            className="text-muted-foreground text-xs/relaxed"
            data-testid="github-pr-unavailable"
          >
            {t("githubPr.unavailable")}
          </p>
        ) : null}
        {projection !== null && !readOnly ? (
          <div className="flex gap-2">
            {/* A write affordance exists only with the integration on: an
                available link offers a replacement, an unavailable one
                offers re-confirmation with a freshly pasted URL (the
                domain accepts re-linking over an unavailable occurrence
                without a prior removal). Without configuration, removal
                stays the only action. */}
            {view.enabled ? (
              <Button
                data-testid="github-pr-relink"
                disabled={busy !== null}
                onClick={() => setFormOpen(true)}
                size="xs"
                type="button"
                variant="outline"
              >
                {available ? t("githubPr.relink") : t("githubPr.linkAction")}
              </Button>
            ) : null}
            <Button
              data-testid="github-pr-remove"
              disabled={busy !== null}
              onClick={() => {
                void submitRemove()
              }}
              size="xs"
              type="button"
              variant="outline"
            >
              {t("githubPr.remove")}
            </Button>
          </div>
        ) : null}
        {error !== null ? (
          <p
            className="text-destructive text-xs/relaxed"
            data-testid="github-pr-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>
    </section>
  )
}

/** Same row shape as the card's property list (route `PropertyRow`). */
function Row({
  children,
  label,
}: {
  children: React.ReactNode
  label: string
}) {
  return (
    <div className="grid grid-cols-[104px_minmax(0,1fr)] items-center gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}
