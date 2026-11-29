import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { OptionPicker } from "@/components/app/pickers/option-picker"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey, Translate } from "@/lib/i18n/dictionary"
import {
  isKnownErrorKey,
  translateError,
  translateErrorKey,
} from "@/lib/i18n/errors"
import type {
  TeamMovePreviewCut,
  TeamWorkspaceMoveCounts,
  TeamWorkspaceMovePreview,
} from "@/server/commands/team-workspace-move"

/** A destination workspace the team can move to (owner on both sides). */
export interface TeamMoveDestination {
  id: string
  name: string
  slug: string | null
}

/** The preview as the server function delivers it; a test stands in. */
export type TeamMovePreviewFn = (args: {
  data: { targetWorkspaceId: string; teamId: string }
}) => Promise<TeamWorkspaceMovePreview>

/** The move as the server function delivers it; a test stands in. */
export type TeamMoveFn = (args: {
  data: {
    expectedPreviewHash: string
    targetWorkspaceId: string
    teamId: string
  }
}) => Promise<{
  counts: TeamWorkspaceMoveCounts
  targetWorkspaceSlug: string
  teamId: string
  teamKey: string
}>

/** The twelve corpus counts shown under "moves along", in display order. */
const movingCountKeys = [
  "issues",
  "projects",
  "milestones",
  "cycles",
  "intakes",
  "initiatives",
  "documents",
  "views",
  "skills",
  "labels",
  "comments",
  "attachments",
] as const

/** The cut labels, one per cut kind that is not a renumbering. */
const cutKindKeys = {
  artifact_link_cut: "settings.teamMove.cut.artifact_link_cut",
  initiative_link_cut: "settings.teamMove.cut.initiative_link_cut",
  parent_cut: "settings.teamMove.cut.parent_cut",
  promotion_cut: "settings.teamMove.cut.promotion_cut",
  project_cut: "settings.teamMove.cut.project_cut",
  relation_cut: "settings.teamMove.cut.relation_cut",
  subscription_cut: "settings.teamMove.cut.subscription_cut",
} as const satisfies Record<string, MessageKey>

type RenumberedCut = Extract<TeamMovePreviewCut, { kind: "issue_renumbered" }>
type OtherCut = Exclude<TeamMovePreviewCut, RenumberedCut>

/**
 * Settings › Teams: move a whole team to another workspace (DJA-640). Three
 * steps — pick the destination (a single one is chosen up front and its
 * preview fires at once), review the read-only preview, and confirm by
 * typing the team's key. A `CONFLICT` on confirm re-runs the preview and
 * keeps the dialog open; any other error is shown in place. A preview that
 * answers after the destination changed is dropped (request sequence).
 */
export function TeamWorkspaceMoveDialog(props: {
  destinations: readonly TeamMoveDestination[]
  move: TeamMoveFn
  preview: TeamMovePreviewFn
  teamId: string
  teamKey: string
  teamName: string
  onClose: () => void
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [open, setOpen] = useState(true)
  const [destinationId, setDestinationId] = useState<string | null>(() =>
    props.destinations.length === 1 ? props.destinations[0].id : null,
  )
  const [preview, setPreview] = useState<TeamWorkspaceMovePreview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewChanged, setPreviewChanged] = useState(false)
  const [confirmKey, setConfirmKey] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  // Advances on a confirm-CONFLICT re-run of the same destination.
  const [previewNonce, setPreviewNonce] = useState(0)
  const sequence = useRef(0)
  const mounted = useRef(true)
  // Synchronous re-entrancy lock for the move: the `submitting` state only
  // disables the button after the next render, so two events in the same
  // turn would both pass the state check. The ref flips before the first
  // await and releases in the `finally`.
  const moveLock = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      // Bumping the sequence on unmount makes every in-flight response
      // stale, so no setState runs after the dialog is gone.
      mounted.current = false
      sequence.current += 1
    }
  }, [])

  /** Reads the destination's preview; a stale answer is dropped. */
  async function runPreview(targetId: string, keepStaleNotice = false) {
    sequence.current += 1
    const seq = sequence.current
    setPreview(null)
    setPreviewError(null)
    setConfirmKey("")
    if (!keepStaleNotice) setPreviewChanged(false)
    setPreviewLoading(true)
    try {
      const result = await props.preview({
        data: { targetWorkspaceId: targetId, teamId: props.teamId },
      })
      if (!mounted.current || seq !== sequence.current) return
      setPreview(result)
    } catch (caught) {
      if (!mounted.current || seq !== sequence.current) return
      setPreviewError(translateError(caught, t))
    } finally {
      if (mounted.current && seq === sequence.current) setPreviewLoading(false)
    }
  }

  // A single destination is preselected; its preview fires on open. After a
  // confirm CONFLICT the nonce re-runs the same destination's preview (the
  // stale notice stays up); a user pick calls `runPreview` directly (it
  // does not change the nonce). `destinationId` and the runner stay out of
  // the deps on purpose: a destination change is handled by
  // `chooseDestination`, and only the nonce re-runs here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `destinationId` and `runPreview` are intentionally not deps; a destination change goes through `chooseDestination`, and the nonce is the only trigger here
  useEffect(() => {
    if (destinationId !== null) void runPreview(destinationId, true)
  }, [previewNonce])

  function chooseDestination(value: string) {
    setDestinationId(value)
    void runPreview(value)
    return true
  }

  async function handleConfirm() {
    if (moveLock.current) return
    // An empty hash means the preview is not confirmable (phase A answers
    // one for a destination without membership or that does not exist);
    // the button's rule blocks it too, this is the guard at the write.
    if (!preview || preview.previewHash === "") return
    if (destinationId === null || submitting) return
    moveLock.current = true
    setSubmitting(true)
    setMoveError(null)
    try {
      const result = await props.move({
        data: {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: destinationId,
          teamId: props.teamId,
        },
      })
      if (!mounted.current) return
      setOpen(false)
      await router.invalidate({ sync: true })
      await router.navigate({
        href: `/${result.targetWorkspaceSlug}/issues`,
      })
    } catch (caught) {
      if (!mounted.current) return
      if (isStalePreview(caught)) {
        // The state moved: re-read the preview, clear the key field and
        // say so above the fresh one.
        setPreviewChanged(true)
        setPreviewNonce((nonce) => nonce + 1)
      } else {
        setMoveError(translateError(caught, t))
      }
    } finally {
      moveLock.current = false
      if (mounted.current) setSubmitting(false)
    }
  }

  const confirmDisabled = !isMoveConfirmed({
    previewAvailable: preview !== null,
    previewHash: preview?.previewHash ?? "",
    refused: preview !== null && preview.refusals.length > 0,
    submitting,
    teamKey: props.teamKey,
    typedKey: confirmKey,
  })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return
        setOpen(false)
        props.onClose()
      }}
    >
      <DialogContent className="flex max-h-[80vh] flex-col gap-4 overflow-hidden sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("settings.teamMove.title")}</DialogTitle>
          <DialogDescription>
            {t("settings.teamMove.description", {
              team: `${props.teamKey} · ${props.teamName}`,
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          <Field>
            <FieldLabel>{t("settings.teamMove.destination")}</FieldLabel>
            <OptionPicker
              aria-label={t("settings.teamMove.destination")}
              data-testid="team-move-destination"
              onSelect={chooseDestination}
              options={props.destinations.map((row) => ({
                label: row.name,
                value: row.id,
              }))}
              placeholder={t("settings.teamMove.destination")}
              value={destinationId}
            />
          </Field>
          {previewChanged ? (
            <Alert>
              <AlertDescription>
                {t("settings.teamMove.previewChanged")}
              </AlertDescription>
            </Alert>
          ) : null}
          {previewLoading ? (
            <p className="flex items-center gap-2 text-xs/relaxed">
              <Spinner aria-label={t("settings.teamMove.loading")} />
              {t("settings.teamMove.loading")}
            </p>
          ) : null}
          {previewError ? (
            <Alert variant="destructive">
              <AlertDescription>{previewError}</AlertDescription>
            </Alert>
          ) : null}
          {preview && !previewLoading ? (
            <MovePreview preview={preview} t={t} />
          ) : null}
          {moveError ? (
            <Alert variant="destructive">
              <AlertDescription>{moveError}</AlertDescription>
            </Alert>
          ) : null}
          {preview && !previewLoading ? (
            <Field>
              <FieldLabel htmlFor="team-move-key">
                {t("settings.teamMove.typeKey", { key: props.teamKey })}
              </FieldLabel>
              <Input
                autoComplete="off"
                data-testid="team-move-key"
                id="team-move-key"
                onChange={(event) => setConfirmKey(event.currentTarget.value)}
                value={confirmKey}
              />
            </Field>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            data-testid="team-move-confirm"
            disabled={confirmDisabled}
            onClick={() => void handleConfirm()}
            variant="destructive"
          >
            {t("settings.teamMove.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The confirm button's rule: the preview is on screen with a non-empty
 * hash, the team's key is typed (case-insensitive), nothing is refused and
 * no write is in flight. An empty hash never confirms: phase A answers a
 * blank one for a destination the user cannot move into, and confirming it
 * would only move the failure to the server's validator.
 */
export function isMoveConfirmed(input: {
  previewAvailable: boolean
  previewHash: string
  refused: boolean
  submitting: boolean
  teamKey: string
  typedKey: string
}): boolean {
  return (
    input.previewAvailable &&
    input.previewHash.length > 0 &&
    !input.refused &&
    !input.submitting &&
    input.typedKey.toLowerCase() === input.teamKey.toLowerCase()
  )
}

/** `CONFLICT` on confirm: the preview's state changed, nothing was written. */
export function isStalePreview(error: unknown): boolean {
  return (
    error instanceof Error &&
    isKnownErrorKey(error.message) &&
    error.message === "errors.common.conflict"
  )
}

/** The read-only preview: one section per non-empty part, in order. */
export function MovePreview({
  preview,
  t,
}: {
  preview: TeamWorkspaceMovePreview
  t: Translate
}) {
  const moving = movingCountKeys
    .map(
      (key) =>
        [t(`settings.teamMove.count.${key}`), preview.counts[key]] as const,
    )
    .filter(([, value]) => value > 0)
  const renumbered = preview.cuts.filter(
    (cut): cut is RenumberedCut => cut.kind === "issue_renumbered",
  )
  const renumberedRest = preview.counts.renumbered - renumbered.length
  const otherCuts = preview.cuts.filter(
    (cut): cut is OtherCut => cut.kind !== "issue_renumbered",
  )
  const cutByKind = new Map<OtherCut["kind"], number>()
  for (const cut of otherCuts) {
    cutByKind.set(cut.kind, (cutByKind.get(cut.kind) ?? 0) + 1)
  }
  // Phase A lists the renumberings first and caps the list at twenty, so
  // non-renumbered cuts can be absent from `cuts` while the totals still
  // carry them: the section shows whenever the totals say so, and `e mais`
  // counts the non-renumbered cuts outside the list.
  const cutsRest =
    preview.cutsTotal - preview.counts.renumbered - otherCuts.length
  const cutsSectionVisible =
    otherCuts.length > 0 || preview.cutsTotal > preview.counts.renumbered
  const labelsRest = preview.labelsTotal - preview.labels.length
  const webhooksRest = preview.webhooksTotal - preview.webhooks.length
  return (
    <>
      {moving.length > 0 ? (
        <MoveSection title={t("settings.teamMove.moving")}>
          <dl className="flex flex-col gap-0.5">
            {moving.map(([label, value]) => (
              <div
                className="flex items-baseline justify-between gap-3"
                key={label}
              >
                <dt className="text-xs/relaxed">{label}</dt>
                <dd className="text-xs/relaxed tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </MoveSection>
      ) : null}
      {preview.counts.renumbered > 0 ? (
        <MoveSection title={t("settings.teamMove.renumbered")}>
          <ul className="flex flex-col gap-0.5">
            {renumbered.map((row) => (
              <li className="text-xs/relaxed tabular-nums" key={row.id}>
                {row.fromKey} → {row.toKey}
              </li>
            ))}
          </ul>
          {renumberedRest > 0 ? (
            <MoreLine count={renumberedRest} t={t} />
          ) : null}
        </MoveSection>
      ) : null}
      {cutsSectionVisible ? (
        <MoveSection title={t("settings.teamMove.cuts")}>
          <dl className="flex flex-col gap-0.5">
            {[...cutByKind.entries()].map(([kind, value]) => (
              <div
                className="flex items-baseline justify-between gap-3"
                key={kind}
              >
                <dt className="text-xs/relaxed">{t(cutKindKeys[kind])}</dt>
                <dd className="text-xs/relaxed tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          {cutsRest > 0 ? <MoreLine count={cutsRest} t={t} /> : null}
        </MoveSection>
      ) : null}
      {preview.labels.length > 0 ? (
        <MoveSection title={t("settings.teamMove.labels")}>
          <ul className="flex flex-col gap-0.5">
            {preview.labels.map((row) => (
              <li
                className="flex items-center gap-1.5 text-xs/relaxed"
                key={row.name}
              >
                <span className="truncate">{row.name}</span>
                {row.created ? (
                  <Badge>{t("settings.teamMove.labelCreated")}</Badge>
                ) : null}
              </li>
            ))}
          </ul>
          {labelsRest > 0 ? <MoreLine count={labelsRest} t={t} /> : null}
        </MoveSection>
      ) : null}
      {preview.assigneesTotal > 0 ? (
        <p className="text-xs/relaxed">
          {t("settings.teamMove.assignees", {
            count: preview.assigneesTotal,
          })}
        </p>
      ) : null}
      {preview.webhooksTotal > 0 ? (
        <MoveSection title={t("settings.teamMove.webhooks")}>
          <ul className="flex flex-col gap-0.5">
            {preview.webhooks.map((row) => (
              <li className="break-all text-xs/relaxed" key={row.webhookId}>
                {row.url}
              </li>
            ))}
          </ul>
          {webhooksRest > 0 ? <MoreLine count={webhooksRest} t={t} /> : null}
        </MoveSection>
      ) : null}
      {preview.refusals.length > 0 ? (
        <Alert variant="destructive">
          <ul className="flex flex-col gap-0.5">
            {preview.refusals.map((key) => (
              <li key={key}>{translateErrorKey(key, t)}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
    </>
  )
}

/** One non-empty part of the preview: heading over its list. */
function MoveSection({
  children,
  title,
}: {
  children: React.ReactNode
  title: string
}) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-xs/relaxed font-medium">{title}</h3>
      {children}
    </section>
  )
}

/** The muted "and N more" line under a list that the preview truncated. */
function MoreLine({ count, t }: { count: number; t: Translate }) {
  return (
    <p className="text-muted-foreground text-xs/relaxed">
      {t("settings.teamMove.more", { count })}
    </p>
  )
}
