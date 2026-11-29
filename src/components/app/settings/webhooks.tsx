import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import type { PickerChoice } from "@/components/app/pickers/option-picker"
import { OptionPicker } from "@/components/app/pickers/option-picker"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { canAdministerWorkspace } from "@/lib/roles"
import { useHydrated } from "@/lib/use-hydrated"
import {
  WEBHOOK_EVENT_TYPES,
  type WebhookEventType,
} from "@/lib/webhook-fields"
import {
  createWebhookFn,
  deleteWebhookFn,
  listProjectsFn,
  listWebhooksFn,
  setWebhookDisabledFn,
} from "@/server/fns"
import CheckIcon from "~icons/tabler/check"
import CopyIcon from "~icons/tabler/copy"
import FolderIcon from "~icons/tabler/folder"
import { useHoldSettingsOpen } from "./dismiss-guard"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"
import { WebhookDeliveries, webhookEventKey } from "./webhooks-deliveries"

/** A webhook as the list delivers it; dates may arrive serialized. */
interface WebhookRow {
  createdAt: Date | string
  disabledAt: Date | string | null
  disabledReason: "backlog" | "manual" | null
  eventTypes: WebhookEventType[] | null
  id: string
  projectId: string | null
  url: string
}

interface ProjectOption {
  id: string
  name: string
}

interface WebhooksLoad {
  /** `Error.message` of the failed listing (an `errors.*` key), or `null`. */
  error: string | null
  items: WebhookRow[]
  projects: ProjectOption[]
}

interface SubmissionState {
  kind: "error" | "success"
  message: string
}

function failureKey(reason: unknown): string {
  return reason instanceof Error && reason.message
    ? reason.message
    : "errors.common.unknown"
}

/**
 * The webhook list and the project names for the picker and the rows. A
 * failed listing keeps the form usable; a failed project list only leaves
 * the picker with "all projects".
 */
async function loadWebhooks(): Promise<WebhooksLoad> {
  const [webhooks, projects] = await Promise.allSettled([
    listWebhooksFn(),
    listProjectsFn(),
  ])
  const projectOptions: ProjectOption[] =
    projects.status === "fulfilled" && Array.isArray(projects.value)
      ? projects.value.map((row) => ({ id: row.id, name: row.name }))
      : []
  if (webhooks.status === "rejected") {
    return {
      error: failureKey(webhooks.reason),
      items: [],
      projects: projectOptions,
    }
  }
  if (!Array.isArray(webhooks.value)) {
    return {
      error: "errors.common.unknown",
      items: [],
      projects: projectOptions,
    }
  }
  return { error: null, items: webhooks.value, projects: projectOptions }
}

/** Settings › Webhooks: owners and admins register signed issue webhooks. */
export function WebhooksSettingsSection() {
  const shell = useSettingsShell()
  const { t } = useI18n()
  if (!shell) return null
  if (!canAdministerWorkspace(shell.role)) {
    return (
      <SettingsCard
        description={t("settings.webhooks.subtitle")}
        title={t("settings.webhooks.title")}
      >
        <p className="text-muted-foreground text-xs/relaxed">
          {t("settings.webhooks.adminOnly")}
        </p>
      </SettingsCard>
    )
  }
  return <WebhooksAdminSection />
}

function WebhooksAdminSection() {
  const state = useSettingsData(loadWebhooks)
  const { t } = useI18n()
  return (
    <SettingsDataGate state={state}>
      {(data) => (
        <SettingsCard
          description={t("settings.webhooks.subtitle")}
          title={t("settings.webhooks.title")}
        >
          <WebhooksSettings data={data} />
        </SettingsCard>
      )}
    </SettingsDataGate>
  )
}

function WebhooksSettings({ data }: { data: WebhooksLoad }) {
  const router = useRouter()
  const { t, formatDateTime } = useI18n()
  const hydrated = useHydrated()
  const [url, setUrl] = useState("")
  const [projectId, setProjectId] = useState<string | null>(null)
  const [events, setEvents] = useState<WebhookEventType[]>([
    ...WEBHOOK_EVENT_TYPES,
  ])
  const [pending, setPending] = useState(false)
  const [state, setState] = useState<SubmissionState | null>(null)
  // The clear secret lives here and nowhere else: the server returns it once
  // and the list never carries it. Leaving the section drops it.
  const [secret, setSecret] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  useHoldSettingsOpen(secret !== null && !copied)
  const [open, setOpen] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<WebhookRow | null>(null)

  const allProjects = t("settings.webhooks.allProjects")
  const projectChoices: PickerChoice[] = [
    { label: allProjects, muted: true, value: "" },
    ...data.projects.map((project) => ({
      icon: <FolderIcon />,
      label: project.name,
      value: project.id,
    })),
  ]
  const projectName = (id: string | null) =>
    id === null
      ? allProjects
      : (data.projects.find((project) => project.id === id)?.name ??
        t("settings.webhooks.unknownProject"))
  const eventsSummary = (types: WebhookEventType[] | null) =>
    types === null
      ? t("settings.webhooks.allEvents")
      : types.map((type) => t(webhookEventKey(type))).join(" · ")
  const formatInstant = (value: Date | string) =>
    hydrated ? formatDateTime(new Date(value)) : ""

  const loadError = data.error ? translateError(new Error(data.error), t) : null

  function toggleEvent(type: WebhookEventType, checked: boolean) {
    setEvents((current) =>
      checked
        ? current.includes(type)
          ? current
          : WEBHOOK_EVENT_TYPES.filter(
              (name) => name === type || current.includes(name),
            )
        : current.filter((name) => name !== type),
    )
  }

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // A submit bubbling from the picker's portal is not the form's.
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    if (submitter?.closest("[data-slot='popover-content']")) return
    if (!url.trim() || events.length === 0) return
    setPending(true)
    setState(null)
    setSecret(null)
    setCopied(false)
    try {
      const result = await createWebhookFn({
        data: {
          url: url.trim(),
          ...(projectId ? { projectId } : {}),
          // All five checked means "every event", sent as no filter.
          ...(events.length === WEBHOOK_EVENT_TYPES.length
            ? {}
            : { eventTypes: events }),
        },
      })
      setSecret(result.secret)
      setUrl("")
      setProjectId(null)
      setEvents([...WEBHOOK_EVENT_TYPES])
      setState({ kind: "success", message: t("settings.webhooks.created") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleToggle(row: WebhookRow) {
    const disabled = row.disabledAt === null
    setPending(true)
    setState(null)
    try {
      await setWebhookDisabledFn({ data: { disabled, webhookId: row.id } })
      setState({
        kind: "success",
        message: t(
          disabled
            ? "settings.webhooks.disabledDone"
            : "settings.webhooks.enabledDone",
        ),
      })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleDelete(row: WebhookRow) {
    setPending(true)
    setState(null)
    try {
      await deleteWebhookFn({ data: { webhookId: row.id } })
      setConfirmDelete(null)
      if (open === row.id) setOpen(null)
      setState({ kind: "success", message: t("settings.webhooks.deleted") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setConfirmDelete(null)
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleCopy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    }
  }

  const copyLabel = copied
    ? t("settings.webhooks.copied")
    : t("settings.webhooks.copy")

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={(event) => void handleCreate(event)}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="webhook-url">
              {t("settings.webhooks.url")}
            </FieldLabel>
            <Input
              id="webhook-url"
              inputMode="url"
              name="webhookUrl"
              onChange={(event) => setUrl(event.currentTarget.value)}
              placeholder={t("settings.webhooks.urlPlaceholder")}
              type="url"
              value={url}
            />
            <FieldDescription>
              {t("settings.webhooks.urlHint")}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="webhook-project">
              {t("settings.webhooks.project")}
            </FieldLabel>
            <OptionPicker
              aria-label={t("settings.webhooks.project")}
              id="webhook-project"
              mode="fixed"
              onSelect={(value) => {
                setProjectId(value === "" ? null : value)
                return true
              }}
              options={projectChoices}
              placeholder={allProjects}
              searchPlaceholder={t("settings.webhooks.searchProject")}
              value={projectId ?? ""}
              variant="outline"
            />
          </Field>
          <FieldSet>
            <FieldLegend variant="label">
              {t("settings.webhooks.events")}
            </FieldLegend>
            <FieldGroup data-slot="checkbox-group">
              {WEBHOOK_EVENT_TYPES.map((type) => {
                const id = `webhook-event-${type.replace(/[^a-z]/g, "-")}`
                return (
                  <Field key={type} orientation="horizontal">
                    <Checkbox
                      checked={events.includes(type)}
                      id={id}
                      name="webhookEvent"
                      onCheckedChange={(checked) => toggleEvent(type, checked)}
                      value={type}
                    />
                    <FieldLabel className="font-normal" htmlFor={id}>
                      {t(webhookEventKey(type))}
                    </FieldLabel>
                  </Field>
                )
              })}
            </FieldGroup>
          </FieldSet>
        </FieldGroup>
        <Button
          className="mt-3"
          disabled={pending || !hydrated || !url.trim() || events.length === 0}
          type="submit"
        >
          {t("settings.webhooks.create")}
        </Button>
      </form>
      {state ? (
        <p
          className={
            state.kind === "error"
              ? "text-destructive text-xs/relaxed"
              : "text-muted-foreground text-xs/relaxed"
          }
          role={state.kind === "error" ? "alert" : "status"}
        >
          {state.message}
        </p>
      ) : null}
      {secret ? (
        <Card data-testid="webhook-created" size="sm">
          <CardContent className="flex flex-col gap-2">
            <p className="text-muted-foreground" id="webhook-secret-hint">
              {t("settings.webhooks.copyOnce")}
            </p>
            <InputGroup>
              <InputGroupInput
                aria-labelledby="webhook-secret-hint"
                className="font-mono"
                data-testid="webhook-secret"
                readOnly
                value={secret}
              />
              <InputGroupAddon align="inline-end">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        aria-label={copyLabel}
                        onClick={() => void handleCopy(secret)}
                        size="icon-xs"
                      />
                    }
                  >
                    {copied ? <CheckIcon /> : <CopyIcon />}
                  </TooltipTrigger>
                  <TooltipContent>{copyLabel}</TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            </InputGroup>
          </CardContent>
        </Card>
      ) : null}
      {loadError ? (
        <p className="text-destructive text-xs/relaxed" role="alert">
          {loadError}
        </p>
      ) : null}
      {data.items.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {data.items.map((row) => {
            const active = row.disabledAt === null
            const expanded = open === row.id
            return (
              <li
                className="flex flex-col py-2"
                data-testid="webhook-row"
                key={row.id}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 text-xs/relaxed">
                    <p className="flex items-center gap-2">
                      <span className="truncate font-medium font-mono">
                        {row.url}
                      </span>
                      <Badge variant={active ? "outline" : "secondary"}>
                        {t(
                          active
                            ? "settings.webhooks.status.active"
                            : "settings.webhooks.status.disabled",
                        )}
                      </Badge>
                    </p>
                    <p className="mt-0.5 truncate text-muted-foreground">
                      {`${projectName(row.projectId)} · ${eventsSummary(row.eventTypes)}`}
                    </p>
                    <p className="mt-0.5 truncate text-muted-foreground">
                      {`${t("settings.webhooks.createdAt")}: ${formatInstant(row.createdAt)}`}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : row.id)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {t("settings.webhooks.deliveries")}
                    </Button>
                    <Button
                      disabled={pending}
                      onClick={() => void handleToggle(row)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {t(
                        active
                          ? "settings.webhooks.disable"
                          : "settings.webhooks.enable",
                      )}
                    </Button>
                    <Button
                      disabled={pending}
                      onClick={() => setConfirmDelete(row)}
                      size="sm"
                      type="button"
                      variant="destructive"
                    >
                      {t("settings.webhooks.delete")}
                    </Button>
                  </div>
                </div>
                {!active && row.disabledReason === "backlog" ? (
                  // Full width and wrapped: the reason and what re-enabling
                  // does must be readable beside the three actions at 390px.
                  <p
                    className="mt-1 text-muted-foreground text-xs/relaxed"
                    data-testid="webhook-backlog-reason"
                  >
                    {t("settings.webhooks.disabledByBacklog")}
                  </p>
                ) : null}
                {expanded ? <WebhookDeliveries webhookId={row.id} /> : null}
              </li>
            )
          })}
        </ul>
      ) : !loadError ? (
        <p className="text-muted-foreground text-xs/relaxed">
          {t("settings.webhooks.empty")}
        </p>
      ) : null}
      <AlertDialog
        onOpenChange={(next) => {
          if (!next && !pending) setConfirmDelete(null)
        }}
        open={confirmDelete !== null}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.webhooks.deleteConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.webhooks.deleteConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("settings.webhooks.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={() => {
                if (confirmDelete) void handleDelete(confirmDelete)
              }}
              type="button"
              variant="destructive"
            >
              {t("settings.webhooks.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
