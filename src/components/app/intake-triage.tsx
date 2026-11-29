import { Link, useRouter } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import {
  DatePicker,
  isIsoDate,
  OptionPicker,
} from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import {
  INTAKE_CLARIFICATION_TEXT_MAX,
  INTAKE_DECLINE_REASON_MAX,
  INTAKE_STATUSES,
  type IntakeStatus,
} from "@/lib/intake-fields"
import { useHydrated } from "@/lib/use-hydrated"
import {
  declineIntakeFn,
  markIntakeDuplicateFn,
  requestIntakeClarificationFn,
  respondToIntakeClarificationFn,
  resumeIntakeFn,
  snoozeIntakeFn,
} from "@/server/fns"

type Person = {
  email: string
  id: string
  name: string
}

type TeamIntake = {
  id: string
  status: string
  title: string
}

type Clarification = {
  id: string
  question: string
  requestedAt: Date | string | number
  requestedByUserId: string | null
  response: string | null
  respondedAt: Date | string | number | null
  respondedByUserId: string | null
}

type IntakeTriageRecord = {
  clarifications: Clarification[]
  declineReason: string | null
  duplicateOfIntakeId: string | null
  id: string
  snoozeExpired: boolean
  snoozedUntil: Date | string | number | null
  status: string
  teamId: string
}

type PendingAction =
  | "clarify"
  | "decline"
  | "duplicate"
  | "respond"
  | "resume"
  | "snooze"

type DecisionControl = {
  busy: PendingAction | null
  decide: (
    name: PendingAction,
    action: () => Promise<unknown>,
  ) => Promise<boolean>
  fail: (message: string) => void
  hydrated: boolean
  intakeId: string
}

function instant(value: Date | string | number | null | undefined) {
  if (value == null) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function errorKey(error: unknown) {
  if (error instanceof Error && error.message.startsWith("errors.")) {
    return error.message
  }
  return null
}

function statusLabelKey(status: string): MessageKey {
  if ((INTAKE_STATUSES as readonly string[]).includes(status)) {
    return `intakes.status.${status as IntakeStatus}`
  }
  return "intakes.status.unknown"
}

/**
 * End of the selected local calendar day. The server stores an instant and
 * rejects anything that is not still in the future; a date-only choice means
 * the item stays paused through that day.
 */
function futureSnoozeInstant(isoDate: string, now: Date) {
  if (!isIsoDate(isoDate)) return null
  const [year, month, day] = isoDate.split("-").map(Number)
  if (!year || !month || !day) return null
  const end = new Date(year, month - 1, day, 23, 59, 59, 0)
  if (
    end.getFullYear() !== year ||
    end.getMonth() !== month - 1 ||
    end.getDate() !== day ||
    end.getTime() <= now.getTime()
  ) {
    return null
  }
  return end.toISOString()
}

function personName(
  people: readonly Person[],
  userId: string | null,
  unknown: string,
) {
  if (!userId) return unknown
  const person = people.find((row) => row.id === userId)
  return person?.name || person?.email || unknown
}

function decisionText(value: string, maxLength: number) {
  const text = value.trim()
  if (!text) {
    return { key: "errors.intake.inputRequired" as const, text: null }
  }
  if (text.length > maxLength) {
    return { key: "errors.intake.textTooLong" as const, text: null }
  }
  return { key: null, text }
}

function ClarificationCard({
  item,
  members,
}: {
  item: Clarification
  members: readonly Person[]
}) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const asked = instant(item.requestedAt)
  const answered = instant(item.respondedAt)
  const unknown = t("intakes.unknownAuthor")

  return (
    <li className="flex flex-col gap-1 py-2" data-testid="intake-clarification">
      <p className="text-xs text-muted-foreground">
        {t("intakes.askedBy", {
          name: personName(members, item.requestedByUserId, unknown),
        })}
        {hydrated && asked
          ? ` ${t("intakes.askedAt", { when: formatDateTime(asked) })}`
          : null}
      </p>
      <p className="text-xs/relaxed break-words whitespace-pre-wrap text-foreground">
        {item.question}
      </p>
      {item.response ? (
        <>
          <p className="text-xs text-muted-foreground">
            {t("intakes.answeredBy", {
              name: personName(members, item.respondedByUserId, unknown),
            })}
            {hydrated && answered
              ? ` ${t("intakes.answeredAt", { when: formatDateTime(answered) })}`
              : null}
          </p>
          <p className="text-xs/relaxed break-words whitespace-pre-wrap text-foreground">
            {item.response}
          </p>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t("intakes.awaitingResponse")}
        </p>
      )}
    </li>
  )
}

function ClarifyForm(props: DecisionControl) {
  const { t } = useI18n()
  const [question, setQuestion] = useState("")

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = decisionText(question, INTAKE_CLARIFICATION_TEXT_MAX)
    if (parsed.key) {
      props.fail(t(parsed.key))
      return
    }
    const text = parsed.text
    const ok = await props.decide("clarify", () =>
      requestIntakeClarificationFn({
        data: { intakeId: props.intakeId, question: text },
      }),
    )
    if (ok) setQuestion("")
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => void submit(event)}
    >
      <Label htmlFor="intake-question">{t("intakes.questionLabel")}</Label>
      <Textarea
        disabled={props.busy !== null}
        id="intake-question"
        maxLength={INTAKE_CLARIFICATION_TEXT_MAX}
        onChange={(event) => setQuestion(event.currentTarget.value)}
        placeholder={t("intakes.questionPlaceholder")}
        value={question}
      />
      <div>
        <Button
          data-testid="intake-request-clarification"
          disabled={!props.hydrated || props.busy !== null || !question.trim()}
          type="submit"
        >
          {props.busy === "clarify"
            ? t("intakes.requestingClarification")
            : t("intakes.requestClarification")}
        </Button>
      </div>
    </form>
  )
}

function SnoozeForm(props: DecisionControl) {
  const { t } = useI18n()
  const [date, setDate] = useState<string | null>(null)

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // DatePicker applies through its own form, and that submit bubbles here
    // (React bubbles through portals).
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    if (submitter?.closest("[data-slot='popover-content']")) return
    const snoozedUntil =
      date && isIsoDate(date) ? futureSnoozeInstant(date, new Date()) : null
    if (!snoozedUntil) {
      props.fail(t("errors.intake.snoozeMustBeFuture"))
      return
    }
    const ok = await props.decide("snooze", () =>
      snoozeIntakeFn({
        data: { intakeId: props.intakeId, snoozedUntil },
      }),
    )
    if (ok) setDate(null)
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => void submit(event)}
    >
      <Label htmlFor="intake-snooze-date">{t("intakes.snoozeField")}</Label>
      <DatePicker
        aria-label={t("intakes.snoozeField")}
        data-testid="intake-snooze-date"
        disabled={!props.hydrated || props.busy !== null}
        fieldLabel={t("intakes.snoozeField")}
        id="intake-snooze-date"
        onApply={(value) => {
          setDate(value)
          return true
        }}
        placeholder={t("intakes.snoozePlaceholder")}
        value={date}
      />
      <div>
        <Button
          data-testid="intake-snooze"
          disabled={!props.hydrated || props.busy !== null || !date}
          type="submit"
          variant="outline"
        >
          {props.busy === "snooze"
            ? t("intakes.snoozing")
            : t("intakes.snooze")}
        </Button>
      </div>
    </form>
  )
}

function DeclineForm(props: DecisionControl) {
  const { t } = useI18n()
  const [reason, setReason] = useState("")

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = decisionText(reason, INTAKE_DECLINE_REASON_MAX)
    if (parsed.key) {
      props.fail(t(parsed.key))
      return
    }
    const text = parsed.text
    const ok = await props.decide("decline", () =>
      declineIntakeFn({
        data: { intakeId: props.intakeId, reason: text },
      }),
    )
    if (ok) setReason("")
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => void submit(event)}
    >
      <Label htmlFor="intake-decline-reason">{t("intakes.declineField")}</Label>
      <Textarea
        disabled={props.busy !== null}
        id="intake-decline-reason"
        maxLength={INTAKE_DECLINE_REASON_MAX}
        onChange={(event) => setReason(event.currentTarget.value)}
        placeholder={t("intakes.declinePlaceholder")}
        value={reason}
      />
      <div>
        <Button
          data-testid="intake-decline"
          disabled={!props.hydrated || props.busy !== null || !reason.trim()}
          type="submit"
          variant="destructive"
        >
          {props.busy === "decline"
            ? t("intakes.declining")
            : t("intakes.decline")}
        </Button>
      </div>
    </form>
  )
}

function DuplicateForm(
  props: DecisionControl & { teamIntakes: readonly TeamIntake[] },
) {
  const { t } = useI18n()
  const [duplicateId, setDuplicateId] = useState<string | null>(null)
  const choices = useMemo(
    () =>
      props.teamIntakes
        .filter(
          (row) => row.id !== props.intakeId && row.status !== "duplicate",
        )
        .map((row) => ({
          label: `${row.title} · ${t(statusLabelKey(row.status))}`,
          value: row.id,
        })),
    [props.teamIntakes, props.intakeId, t],
  )

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const selected = duplicateId
    if (selected === props.intakeId) {
      props.fail(t("errors.intake.duplicateSelf"))
      return
    }
    if (!selected || !choices.some((row) => row.value === selected)) {
      props.fail(t("errors.intake.duplicateRequired"))
      return
    }
    const ok = await props.decide("duplicate", () =>
      markIntakeDuplicateFn({
        data: {
          duplicateOfIntakeId: selected,
          intakeId: props.intakeId,
        },
      }),
    )
    if (ok) setDuplicateId(null)
  }

  if (choices.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {t("intakes.duplicateEmpty")}
      </p>
    )
  }
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => void submit(event)}
    >
      <Label htmlFor="intake-duplicate-of">{t("intakes.duplicateField")}</Label>
      <OptionPicker
        aria-label={t("intakes.duplicateField")}
        data-testid="intake-duplicate-picker"
        disabled={!props.hydrated || props.busy !== null}
        id="intake-duplicate-of"
        options={choices}
        placeholder={t("intakes.duplicatePlaceholder")}
        searchPlaceholder={t("intakes.duplicatePlaceholder")}
        value={duplicateId}
        onSelect={(value) => {
          setDuplicateId(value)
          return true
        }}
      />
      <div>
        <Button
          data-testid="intake-duplicate"
          disabled={!props.hydrated || props.busy !== null || !duplicateId}
          type="submit"
          variant="outline"
        >
          {props.busy === "duplicate"
            ? t("intakes.duplicating")
            : t("intakes.duplicate")}
        </Button>
      </div>
    </form>
  )
}

function ResumeAction(props: DecisionControl) {
  const { t } = useI18n()
  return (
    <div>
      <Button
        data-testid="intake-resume"
        disabled={!props.hydrated || props.busy !== null}
        type="button"
        onClick={() =>
          void props.decide("resume", () =>
            resumeIntakeFn({ data: { intakeId: props.intakeId } }),
          )
        }
      >
        {props.busy === "resume" ? t("intakes.resuming") : t("intakes.resume")}
      </Button>
    </div>
  )
}

function RespondForm(props: DecisionControl & { question: Clarification }) {
  const { t } = useI18n()
  const [response, setResponse] = useState("")

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = decisionText(response, INTAKE_CLARIFICATION_TEXT_MAX)
    if (parsed.key) {
      props.fail(t(parsed.key))
      return
    }
    const text = parsed.text
    const ok = await props.decide("respond", () =>
      respondToIntakeClarificationFn({
        data: {
          clarificationId: props.question.id,
          intakeId: props.intakeId,
          response: text,
        },
      }),
    )
    if (ok) setResponse("")
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => void submit(event)}
    >
      <p className="text-xs/relaxed break-words whitespace-pre-wrap text-foreground">
        {props.question.question}
      </p>
      <Label htmlFor="intake-response">{t("intakes.responseLabel")}</Label>
      <Textarea
        disabled={props.busy !== null}
        id="intake-response"
        maxLength={INTAKE_CLARIFICATION_TEXT_MAX}
        onChange={(event) => setResponse(event.currentTarget.value)}
        placeholder={t("intakes.responsePlaceholder")}
        value={response}
      />
      <div>
        <Button
          data-testid="intake-respond"
          disabled={!props.hydrated || props.busy !== null || !response.trim()}
          type="submit"
        >
          {props.busy === "respond"
            ? t("intakes.responding")
            : t("intakes.respond")}
        </Button>
      </div>
    </form>
  )
}

export function IntakeTriage({
  members,
  record,
  teamIntakes,
}: {
  members: readonly Person[]
  record: IntakeTriageRecord
  teamIntakes: readonly TeamIntake[]
}) {
  const router = useRouter()
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const [pending, setPending] = useState<PendingAction | null>(null)
  const [error, setError] = useState<string | null>(null)
  const intakeId = record.id

  const canonical = record.duplicateOfIntakeId
    ? {
        id: record.duplicateOfIntakeId,
        title:
          teamIntakes.find((row) => row.id === record.duplicateOfIntakeId)
            ?.title ?? null,
      }
    : null
  const declineReason = (() => {
    const reason = record.declineReason?.trim() ?? ""
    return reason.length > 0 ? reason : null
  })()
  const openQuestion = (() => {
    if (record.status !== "needs_info") return null
    const rows = record.clarifications
    const latest = rows.length > 0 ? rows[rows.length - 1] : undefined
    if (!latest || latest.response != null) return null
    return latest
  })()
  const snooze =
    record.status === "snoozed"
      ? { expired: record.snoozeExpired, until: instant(record.snoozedUntil) }
      : null
  const actionable =
    record.status === "open" ||
    record.status === "needs_info" ||
    record.status === "snoozed"

  function fail(message: string) {
    setError(message)
  }

  async function decide(name: PendingAction, action: () => Promise<unknown>) {
    if (pending) return false
    setPending(name)
    setError(null)
    try {
      await action()
      await router.invalidate({ sync: true })
      return true
    } catch (cause) {
      const key = errorKey(cause)
      if (
        key === "errors.common.conflict" ||
        key === "errors.common.notFound"
      ) {
        await router.invalidate({ sync: true })
      }
      setError(translateError(cause, t))
      return false
    } finally {
      setPending(null)
    }
  }

  const control: DecisionControl = {
    busy: pending,
    decide,
    fail,
    hydrated,
    intakeId,
  }

  return (
    <section
      aria-labelledby="intake-triage"
      className="flex flex-col gap-4 border-t border-border pt-4"
      data-testid="intake-triage"
    >
      <h2 className="text-xs font-medium text-foreground" id="intake-triage">
        {t("intakes.triage")}
      </h2>
      {snooze && hydrated ? (
        <p
          className="text-xs/relaxed text-foreground"
          data-testid="intake-snooze"
        >
          {snooze.until
            ? snooze.expired
              ? t("intakes.snoozeExpiredDetail", {
                  when: formatDateTime(snooze.until),
                })
              : t("intakes.snoozeUntil", {
                  when: formatDateTime(snooze.until),
                })
            : snooze.expired
              ? t("intakes.snoozeExpiredPending")
              : null}
        </p>
      ) : null}
      {declineReason ? (
        <div
          className="flex flex-col gap-1"
          data-testid="intake-decline-reason"
        >
          <h3 className="text-xs font-medium text-foreground">
            {t("intakes.declineReasonLabel")}
          </h3>
          <p className="text-xs/relaxed break-words whitespace-pre-wrap text-foreground">
            {declineReason}
          </p>
        </div>
      ) : null}
      {canonical ? (
        <div className="flex flex-col gap-1" data-testid="intake-duplicate-of">
          <h3 className="text-xs font-medium text-foreground">
            {t("intakes.duplicateOfLabel")}
          </h3>
          <Link
            className="w-fit max-w-full truncate text-xs/relaxed text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30"
            params={{ intakeId: canonical.id }}
            search={{ team: record.teamId }}
            to="/intakes/$intakeId"
          >
            {canonical.title ?? t("intakes.duplicateOfMissing")}
          </Link>
        </div>
      ) : null}
      <div className="flex flex-col gap-2">
        <h3
          className="text-xs font-medium text-foreground"
          id="intake-clarifications"
        >
          {t("intakes.clarifications")}
        </h3>
        {record.clarifications.length > 0 ? (
          <ul
            aria-labelledby="intake-clarifications"
            className="m-0 list-none divide-y divide-border p-0"
          >
            {record.clarifications.map((item) => (
              <ClarificationCard item={item} key={item.id} members={members} />
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t("intakes.clarificationsEmpty")}
          </p>
        )}
      </div>
      {error ? (
        <p
          className="text-xs text-destructive"
          data-testid="intake-triage-error"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {actionable ? (
        <div className="flex flex-col gap-4 border-t border-border pt-4">
          <h3
            className="text-xs font-medium text-foreground"
            id="intake-actions"
          >
            {t("intakes.actions")}
          </h3>
          {record.status === "open" ? (
            <>
              <ClarifyForm {...control} />
              <SnoozeForm {...control} />
              <DeclineForm {...control} />
              <DuplicateForm {...control} teamIntakes={teamIntakes} />
            </>
          ) : null}
          {record.status === "needs_info" ? (
            <>
              {openQuestion ? (
                <RespondForm {...control} question={openQuestion} />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t("intakes.noOpenQuestion")}
                </p>
              )}
              <DeclineForm {...control} />
            </>
          ) : null}
          {record.status === "snoozed" ? <ResumeAction {...control} /> : null}
        </div>
      ) : null}
    </section>
  )
}
