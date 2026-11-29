import { useRouter } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { OptionPicker } from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import {
  INTAKE_PROMOTION_TARGET_TYPES,
  type IntakePromotionTargetType,
} from "@/lib/intake-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { promoteIntakeFn } from "@/server/fns"

/** Matches the destination normalizers: 80 for names, 200 for an issue title. */
const NAME_MAX = 80
const ISSUE_TITLE_MAX = 200
const DESCRIPTION_MAX = 20_000

type PromotionProject = {
  id: string
  name: string
}

type PromotionLink = {
  navigationPath: string | null
  targetType: string
}

type PromotionRecord = {
  context: string
  expectedOutcome: string
  id: string
  promotion: PromotionLink | null
  status: string
  title: string
}

type PromotionResult = {
  navigationPath: string
  targetId: string
  targetType: IntakePromotionTargetType
}

function suggestedDescription(record: {
  context: string
  expectedOutcome: string
}) {
  return [record.context, record.expectedOutcome].filter(Boolean).join("\n\n")
}

/** Use the backend path as-is. Refuse anything that is not an app-relative URL. */
function safePromotionPath(path: string | null | undefined) {
  if (!path?.startsWith("/") || path.startsWith("//")) return null
  return path
}

function targetLabelKey(targetType: string): MessageKey {
  if (
    (INTAKE_PROMOTION_TARGET_TYPES as readonly string[]).includes(targetType)
  ) {
    return `intakes.promotionTarget.${targetType as IntakePromotionTargetType}`
  }
  return "intakes.promotionTarget.unknown"
}

function nameErrorKey(targetType: IntakePromotionTargetType): MessageKey {
  if (targetType === "issue") return "errors.issue.titleRequired"
  if (targetType === "project") return "errors.project.nameRequired"
  if (targetType === "milestone") return "errors.milestone.nameRequired"
  return "errors.initiative.nameRequired"
}

function descriptionErrorKey(
  targetType: IntakePromotionTargetType,
): MessageKey {
  if (targetType === "issue") return "errors.issue.descriptionTooLong"
  if (targetType === "project") return "errors.project.descriptionTooLong"
  if (targetType === "milestone") return "errors.milestone.descriptionTooLong"
  return "errors.initiative.descriptionTooLong"
}

function errorKey(error: unknown) {
  if (error instanceof Error && error.message.startsWith("errors.")) {
    return error.message
  }
  return null
}

function PromotionOutcome({ navigationPath, targetType }: PromotionLink) {
  const { t } = useI18n()
  const href = safePromotionPath(navigationPath)
  const label = t(targetLabelKey(targetType))

  return (
    <div className="flex flex-col gap-1">
      <h3 className="text-xs font-medium text-foreground">
        {t("intakes.promotionDestination")}
      </h3>
      <p
        className="text-xs/relaxed text-foreground"
        data-testid="intake-promotion-target"
      >
        {label}
      </p>
      {href ? (
        <a
          className="w-fit max-w-full truncate text-xs/relaxed text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30"
          data-testid="intake-promotion-link"
          href={href}
        >
          {t("intakes.openPromoted", { target: label })}
        </a>
      ) : null}
    </div>
  )
}

export function IntakePromotion({
  projects,
  record,
}: {
  projects: readonly PromotionProject[]
  record: PromotionRecord
}) {
  const router = useRouter()
  const { t } = useI18n()
  const hydrated = useHydrated()
  const [destination, setDestination] =
    useState<IntakePromotionTargetType | null>(null)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [name, setName] = useState(record.title)
  const [description, setDescription] = useState(() =>
    suggestedDescription(record),
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<PromotionResult | null>(null)

  const destinationOptions = useMemo(
    () =>
      INTAKE_PROMOTION_TARGET_TYPES.map((value) => ({
        label: t(targetLabelKey(value)),
        value,
      })),
    [t],
  )
  const projectOptions = useMemo(
    () => projects.map((row) => ({ label: row.name, value: row.id })),
    [projects],
  )
  const display = ((): PromotionLink | null => {
    const saved = record.status === "promoted" ? record.promotion : null
    if (saved) {
      return {
        navigationPath: saved.navigationPath ?? result?.navigationPath ?? null,
        targetType: saved.targetType,
      }
    }
    if (!result) return null
    return {
      navigationPath: result.navigationPath,
      targetType: result.targetType,
    }
  })()
  const showForm = record.status === "open" && !display

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || result) return
    const targetType = destination
    if (!targetType) {
      setError(t("intakes.promotionDestinationRequired"))
      return
    }
    const nextName = name.trim()
    const nextDescription = description
    const nameMax = targetType === "issue" ? ISSUE_TITLE_MAX : NAME_MAX
    if (!nextName) {
      setError(t(nameErrorKey(targetType)))
      return
    }
    if (nextName.length > nameMax) {
      setError(
        t(
          targetType === "issue"
            ? "errors.issue.titleTooLong"
            : "errors.common.nameTooLong",
        ),
      )
      return
    }
    if (nextDescription.length > DESCRIPTION_MAX) {
      setError(t(descriptionErrorKey(targetType)))
      return
    }
    let selectedProject: string | undefined
    if (targetType === "milestone") {
      const selected = projectId
      if (!selected || !projects.some((row) => row.id === selected)) {
        setError(t("intakes.promotionProjectRequired"))
        return
      }
      selectedProject = selected
    }
    setPending(true)
    setError(null)
    let created: PromotionResult
    try {
      created = await promoteIntakeFn({
        data:
          targetType === "issue"
            ? {
                description: nextDescription,
                intakeId: record.id,
                targetType,
                title: nextName,
              }
            : {
                description: nextDescription,
                intakeId: record.id,
                name: nextName,
                ...(selectedProject ? { projectId: selectedProject } : {}),
                targetType,
              },
      })
    } catch (cause) {
      const key = errorKey(cause)
      if (
        key === "errors.common.conflict" ||
        key === "errors.common.notFound"
      ) {
        await router.invalidate({ sync: true })
      }
      setError(translateError(cause, t))
      setPending(false)
      return
    }
    setResult(created)
    try {
      await router.invalidate({ sync: true })
    } catch {
      setError(t("intakes.promotionRefreshFailed"))
    }
  }

  if (!showForm && !display) return null

  return (
    <section
      aria-labelledby="intake-promotion"
      className="flex flex-col gap-4 border-t border-border pt-4"
      data-testid="intake-promotion"
    >
      <h2 className="text-xs font-medium text-foreground" id="intake-promotion">
        {t("intakes.promotion")}
      </h2>
      {display ? (
        <PromotionOutcome
          navigationPath={display.navigationPath}
          targetType={display.targetType}
        />
      ) : null}
      {error ? (
        <p
          className="text-xs text-destructive"
          data-testid="intake-promotion-error"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {showForm ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => void submit(event)}
        >
          <Label htmlFor="intake-promotion-destination">
            {t("intakes.promotionDestination")}
          </Label>
          <OptionPicker
            aria-label={t("intakes.promotionDestination")}
            data-testid="intake-promotion-destination"
            disabled={!hydrated || pending}
            id="intake-promotion-destination"
            options={destinationOptions}
            placeholder={t("intakes.promotionDestinationPlaceholder")}
            searchPlaceholder={t("intakes.promotionDestinationPlaceholder")}
            value={destination}
            onSelect={(value) => {
              if (
                (INTAKE_PROMOTION_TARGET_TYPES as readonly string[]).includes(
                  value,
                )
              ) {
                setDestination(value as IntakePromotionTargetType)
              }
              return true
            }}
          />
          {destination === "milestone" && projects.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("intakes.promotionNoProjects")}
            </p>
          ) : null}
          {destination === "milestone" && projects.length > 0 ? (
            <>
              <Label htmlFor="intake-promotion-project">
                {t("intakes.promotionProject")}
              </Label>
              <OptionPicker
                aria-label={t("intakes.promotionProject")}
                data-testid="intake-promotion-project"
                disabled={!hydrated || pending}
                id="intake-promotion-project"
                options={projectOptions}
                placeholder={t("intakes.promotionProjectPlaceholder")}
                searchPlaceholder={t("intakes.promotionProjectPlaceholder")}
                value={projectId}
                onSelect={(value) => {
                  setProjectId(value)
                  return true
                }}
              />
            </>
          ) : null}
          {destination ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="intake-promotion-name">
                {destination === "issue"
                  ? t("intakes.promotionTitle")
                  : t("intakes.promotionName")}
              </Label>
              <Input
                disabled={pending}
                id="intake-promotion-name"
                maxLength={destination === "issue" ? ISSUE_TITLE_MAX : NAME_MAX}
                onChange={(event) => setName(event.currentTarget.value)}
                value={name}
              />
              <Label htmlFor="intake-promotion-description">
                {t("intakes.promotionDescription")}
              </Label>
              <Textarea
                className="min-h-28"
                disabled={pending}
                id="intake-promotion-description"
                maxLength={DESCRIPTION_MAX}
                onChange={(event) => setDescription(event.currentTarget.value)}
                placeholder={t("intakes.promotionDescriptionPlaceholder")}
                value={description}
              />
            </div>
          ) : null}
          <div>
            <Button
              data-testid="intake-promote"
              disabled={
                !hydrated ||
                pending ||
                !destination ||
                !name.trim() ||
                (destination === "milestone" &&
                  (projects.length === 0 || !projectId))
              }
              type="submit"
              variant="outline"
            >
              {pending ? t("intakes.promoting") : t("intakes.promote")}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  )
}
