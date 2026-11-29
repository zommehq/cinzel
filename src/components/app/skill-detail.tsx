import { useRouter } from "@tanstack/react-router"
import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Markdown } from "@/components/ui/markdown"
import { Separator } from "@/components/ui/separator"
import { Textarea } from "@/components/ui/textarea"
import type { SkillStatus } from "@/lib/agent-fields"
import { diffLines, diffStats } from "@/lib/diff/markdown"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import type { SkillDetail as SkillDetailData } from "@/server/commands/skill"
import {
  createSkillVersionFn,
  setSkillStatusFn,
  updateSkillMetaFn,
} from "@/server/fns"
import ChevronRightIcon from "~icons/tabler/chevron-right"

type WorkspaceRole = "admin" | "member" | "owner"

interface SkillDetailProps {
  error: string | null
  role: WorkspaceRole
  skill: SkillDetailData | null
  userId: string
}

function canWriteSkill(
  skill: SkillDetailData,
  role: WorkspaceRole,
  userId: string,
) {
  if (skill.scope === "workspace") return role === "owner" || role === "admin"
  if (skill.scope === "team") return true
  return skill.ownerUserId === userId
}

function conflictKey(error: unknown): string | undefined {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null) {
    const message = Reflect.get(error, "message")
    return typeof message === "string" ? message : undefined
  }
  return undefined
}

function currentBody(skill: SkillDetailProps["skill"]) {
  return (
    skill?.versions.find((version) => version.version === skill.currentVersion)
      ?.bodyMarkdown ?? ""
  )
}

const versionKey = (skill: SkillDetailProps["skill"]) =>
  skill ? `${skill.id}:${skill.currentVersion}` : ""

export function SkillDetail(props: SkillDetailProps) {
  const router = useRouter()
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const skill = props.skill
  const [name, setName] = useState(skill?.name ?? "")
  const [description, setDescription] = useState(skill?.description ?? "")
  const [bodyMarkdown, setBodyMarkdown] = useState(currentBody(skill))
  const [changeNote, setChangeNote] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [versionConflict, setVersionConflict] = useState(false)

  const writable = skill
    ? canWriteSkill(skill, props.role, props.userId)
    : false
  const history = useMemo(() => {
    if (!skill) return []
    return skill.versions.map((version) => {
      const previous = skill.versions.find(
        (candidate) => candidate.version === version.version - 1,
      )
      const lines = previous
        ? diffLines(previous.bodyMarkdown, version.bodyMarkdown)
        : []
      return {
        lines,
        previous,
        stats: diffStats(lines),
        version,
      }
    })
  }, [skill])

  // Reload the editors only when the skill or its published version changes:
  // saving metadata or toggling the status returns a new object for the same
  // version, and must not discard an unpublished draft.
  const loadedKey = useRef(versionKey(skill))
  const key = versionKey(skill)
  useEffect(() => {
    if (!skill || key === loadedKey.current) return
    loadedKey.current = key
    setName(skill.name)
    setDescription(skill.description)
    setBodyMarkdown(currentBody(skill))
    setChangeNote("")
    setError(null)
    setVersionConflict(false)
  }, [key, skill])

  async function saveMeta(event: React.FormEvent) {
    event.preventDefault()
    if (!skill || !writable) return
    setPending(true)
    setError(null)
    setSuccess(null)
    try {
      await updateSkillMetaFn({
        data: {
          description,
          name: name.trim(),
          skillId: skill.id,
        },
      })
      setSuccess(t("skills.metaSaved"))
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  async function toggleStatus() {
    if (!skill || !writable) return
    const status: SkillStatus =
      skill.status === "active" ? "inactive" : "active"
    setPending(true)
    setError(null)
    setSuccess(null)
    try {
      await setSkillStatusFn({ data: { skillId: skill.id, status } })
      setSuccess(t("skills.statusSaved"))
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  async function publishVersion(event: React.FormEvent) {
    event.preventDefault()
    if (!skill || !writable) return
    setPending(true)
    setError(null)
    setSuccess(null)
    setVersionConflict(false)
    try {
      await createSkillVersionFn({
        data: {
          bodyMarkdown,
          changeNote: changeNote.trim() || undefined,
          expectedVersion: skill.currentVersion,
          skillId: skill.id,
        },
      })
      setChangeNote("")
      setSuccess(t("skills.versionSaved"))
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
      setVersionConflict(conflictKey(cause) === "errors.skill.versionConflict")
    } finally {
      setPending(false)
    }
  }

  if (!skill) {
    return (
      <div className="flex flex-col gap-3" data-testid="skill-detail-error">
        <p className="text-destructive text-xs" role="alert">
          {translateError(new Error(props.error ?? "errors.common.unknown"), t)}
        </p>
        <Button
          className="w-fit"
          onClick={() => void router.invalidate()}
          type="button"
          variant="outline"
        >
          {t("skills.reload")}
        </Button>
      </div>
    )
  }

  return (
    <section className="flex min-w-0 flex-col gap-6" data-testid="skill-detail">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 pb-4">
        <div className="min-w-0">
          <h1 className="truncate font-medium text-foreground text-xs/relaxed">
            {skill.name}
          </h1>
          <p className="mt-1 text-muted-foreground text-xs">
            {t(`skills.scope.${skill.scope}`)}
            <span> · {t(`skills.status.${skill.status}`)}</span>
            <span>
              {" "}
              · {t("skills.version", { version: skill.currentVersion })}
            </span>
          </p>
        </div>
        {hydrated ? (
          <time className="shrink-0 text-muted-foreground text-xs">
            {formatDateTime(skill.updatedAt)}
          </time>
        ) : null}
      </header>
      {writable ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => void saveMeta(event)}
        >
          <Field>
            <FieldLabel htmlFor="skill-meta-name">
              {t("skills.name")}
            </FieldLabel>
            <Input
              disabled={pending}
              id="skill-meta-name"
              maxLength={80}
              onChange={(event) => setName(event.currentTarget.value)}
              required
              value={name}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="skill-meta-description">
              {t("skills.description")}
            </FieldLabel>
            <Input
              disabled={pending}
              id="skill-meta-description"
              maxLength={280}
              onChange={(event) => setDescription(event.currentTarget.value)}
              value={description}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={pending || !name.trim()} type="submit">
              {t("skills.save")}
            </Button>
            <Button
              disabled={pending}
              onClick={() => void toggleStatus()}
              type="button"
              variant="outline"
            >
              {skill.status === "active"
                ? t("skills.deactivate")
                : t("skills.activate")}
            </Button>
          </div>
        </form>
      ) : (
        <p className="text-muted-foreground text-xs">{skill.description}</p>
      )}
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className="font-medium text-foreground text-xs">
          {t("skills.currentContent")}
        </h2>
        <Markdown source={currentBody(skill)} />
      </div>
      {writable ? <Separator /> : null}
      {writable ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => void publishVersion(event)}
        >
          <h2 className="font-medium text-foreground text-xs">
            {t("skills.newVersion")}
          </h2>
          <Field>
            <FieldLabel htmlFor="skill-version-body">
              {t("skills.body")}
            </FieldLabel>
            <Textarea
              className="min-h-32 resize-y font-mono"
              disabled={pending}
              id="skill-version-body"
              maxLength={12000}
              onChange={(event) => setBodyMarkdown(event.currentTarget.value)}
              value={bodyMarkdown}
            />
            <FieldDescription className="text-right tabular-nums">
              {t("skills.characterCount", {
                count: bodyMarkdown.length,
                max: 12000,
              })}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="skill-version-note">
              {t("skills.changeNote")}
            </FieldLabel>
            <Input
              disabled={pending}
              id="skill-version-note"
              maxLength={280}
              onChange={(event) => setChangeNote(event.currentTarget.value)}
              placeholder={t("skills.changeNotePlaceholder")}
              value={changeNote}
            />
          </Field>
          {versionConflict ? (
            <Button
              className="w-fit"
              disabled={pending}
              onClick={() => void router.invalidate({ sync: true })}
              type="button"
              variant="outline"
            >
              {t("skills.reload")}
            </Button>
          ) : null}
          <Button disabled={pending || !bodyMarkdown.trim()} type="submit">
            {t("skills.publishVersion", {
              version: skill.currentVersion + 1,
            })}
          </Button>
        </form>
      ) : null}
      {success ? (
        <p className="text-muted-foreground text-xs" role="status">
          {success}
        </p>
      ) : null}
      {error ? (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      ) : null}
      <Separator />
      <section className="flex min-w-0 flex-col gap-3">
        <h2 className="font-medium text-foreground text-xs/relaxed">
          {t("skills.history")}
        </h2>
        <ol className="flex flex-col divide-y divide-border rounded-lg border border-border/70">
          {history.map((item) => (
            <li className="min-w-0 px-3 py-2.5" key={item.version.version}>
              <Collapsible>
                <CollapsibleTrigger className="group/version flex w-full cursor-pointer flex-wrap items-center gap-2 rounded-sm text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/30">
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open/version:rotate-90"
                  />
                  <span className="font-medium">
                    {t("skills.version", { version: item.version.version })}
                  </span>
                  {hydrated ? (
                    <time className="text-muted-foreground">
                      {formatDateTime(item.version.createdAt)}
                    </time>
                  ) : null}
                  {item.version.changeNote ? (
                    <span className="min-w-0 flex-1 text-muted-foreground">
                      {item.version.changeNote}
                    </span>
                  ) : null}
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-3 flex min-w-0 flex-col gap-3">
                  <p className="text-muted-foreground text-xs">
                    {t("skills.versionMetrics", {
                      down: item.version.feedbackDownCount,
                      runs: item.version.runCount,
                      up: item.version.feedbackUpCount,
                    })}
                  </p>
                  {item.previous ? (
                    <div className="flex min-w-0 flex-col gap-2">
                      <p className="text-muted-foreground text-xs tabular-nums">
                        {t("skills.diffStats", item.stats)}
                      </p>
                      <div
                        className="min-w-0 overflow-x-auto rounded-md border border-border"
                        data-testid="skill-version-diff"
                      >
                        {item.lines.map((line, index) => (
                          <div
                            className={`px-2 py-0.5 font-mono text-xs whitespace-pre-wrap break-words ${
                              line.kind === "added"
                                ? "bg-status-done/10 text-foreground"
                                : line.kind === "removed"
                                  ? "bg-destructive/10 text-destructive"
                                  : "text-foreground"
                            }`}
                            // biome-ignore lint/suspicious/noArrayIndexKey: diff lines repeat and have no id; the list is static per render
                            key={index}
                          >
                            <span aria-hidden="true" className="mr-2">
                              {line.kind === "added"
                                ? "+"
                                : line.kind === "removed"
                                  ? "−"
                                  : " "}
                            </span>
                            {line.text}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  <Markdown source={item.version.bodyMarkdown} />
                </CollapsibleContent>
              </Collapsible>
            </li>
          ))}
        </ol>
      </section>
    </section>
  )
}
