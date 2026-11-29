import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import { useHoldSettingsOpen } from "@/components/app/settings/dismiss-guard"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Field,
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import {
  createApiKeyFn,
  listApiKeyAuditEventsFn,
  revokeApiKeyFn,
} from "@/server/fns"
import CheckIcon from "~icons/tabler/check"
import CopyIcon from "~icons/tabler/copy"
import Trash2Icon from "~icons/tabler/trash"

/** Row shape as the settings loader delivers it; dates may arrive serialized. */
export interface ApiKeyRow {
  expiresAt: Date | string | null
  id: string
  lastRequest: Date | string | null
  name: string | null
  scopes: string[]
  start: string | null
  status: "active" | "expired" | "revoked"
  workspaceId: string | null
}

/** Loader result for the panel: a failed listing arrives as its error key. */
export interface ApiKeysLoad {
  /** `Error.message` of the failed listing (an `errors.*` key), or `null`. */
  error: string | null
  items: ApiKeyRow[]
  scopes: string[]
}

export interface ApiKeyAuditEventRow {
  action: "created" | "revoked"
  createdAt: Date | string
  id: string
  keyId: string
}

export interface ApiKeyAuditLoad {
  error: string | null
  items: ApiKeyAuditEventRow[]
  nextCursor: string | null
}

export interface ApiKeysPageLoad {
  audit: ApiKeyAuditLoad
  keys: ApiKeysLoad
}

interface CreatedKey {
  key: string
  name: string | null
}

interface SubmissionState {
  kind: "error" | "success"
  message: string
}

const EXPIRY_PRESETS = [30, 90, 180, 365] as const
type ExpiryPreset = (typeof EXPIRY_PRESETS)[number]
const DEFAULT_EXPIRY: ExpiryPreset = 90

function isExpiryPreset(value: number): value is ExpiryPreset {
  return (EXPIRY_PRESETS as readonly number[]).includes(value)
}

function expiryKey(days: ExpiryPreset): MessageKey {
  switch (days) {
    case 30:
      return "settings.apiKeys.days30"
    case 90:
      return "settings.apiKeys.days90"
    case 180:
      return "settings.apiKeys.days180"
    case 365:
      return "settings.apiKeys.days365"
  }
}

/**
 * The scope catalog is versioned on the server (`src/server/api-scopes.ts`);
 * the client only knows how to label it. A scope without a label is unknown
 * to this build and stays out of the form.
 */
export const SCOPE_KEYS: Record<string, MessageKey> = {
  "agents:write": "settings.apiKeys.scope.agentsWrite",
  "issues:read": "settings.apiKeys.scope.issuesRead",
  "issues:write": "settings.apiKeys.scope.issuesWrite",
  "projects:write": "settings.apiKeys.scope.projectsWrite",
  "initiatives:write": "settings.apiKeys.scope.initiativesWrite",
  "artifacts:read": "settings.apiKeys.scope.artifactsRead",
  "artifacts:write": "settings.apiKeys.scope.artifactsWrite",
  "workspace:read": "settings.apiKeys.scope.workspaceRead",
  "views:write": "settings.apiKeys.scope.viewsWrite",
  "teams:write": "settings.apiKeys.scope.teamsWrite",
  "members:read": "settings.apiKeys.scope.membersRead",
  "members:write": "settings.apiKeys.scope.membersWrite",
  "intakes:read": "settings.apiKeys.scope.intakesRead",
  "intakes:write": "settings.apiKeys.scope.intakesWrite",
  "agent:read": "settings.apiKeys.scope.agentRead",
  "agent:write": "settings.apiKeys.scope.agentWrite",
  "skills:read": "settings.apiKeys.scope.skillsRead",
  "skills:write": "settings.apiKeys.scope.skillsWrite",
  "inbox:write": "settings.apiKeys.scope.inboxWrite",
  "preferences:write": "settings.apiKeys.scope.preferencesWrite",
  "api_keys:read": "settings.apiKeys.scope.apiKeysRead",
  "api_keys:write": "settings.apiKeys.scope.apiKeysWrite",
  "workspaces:write": "settings.apiKeys.scope.workspacesWrite",
  "webhooks:read": "settings.apiKeys.scope.webhooksRead",
  "webhooks:write": "settings.apiKeys.scope.webhooksWrite",
}

function scopeKey(scope: string): MessageKey | undefined {
  return SCOPE_KEYS[scope]
}

function statusKey(status: ApiKeyRow["status"]): MessageKey {
  switch (status) {
    case "active":
      return "settings.apiKeys.status.active"
    case "expired":
      return "settings.apiKeys.status.expired"
    case "revoked":
      return "settings.apiKeys.status.revoked"
  }
}

function mergeAuditEvents(
  current: ApiKeyAuditEventRow[],
  incoming: ApiKeyAuditEventRow[],
): ApiKeyAuditEventRow[] {
  const seen = new Set(current.map((item) => item.id))
  return [
    ...current,
    ...incoming.filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    }),
  ]
}

export function ApiKeysSettings(props: {
  audit: ApiKeyAuditLoad
  keys: ApiKeysLoad
  /** The active workspace: the form's default choice. */
  workspaceId: string
  /** The workspaces the user belongs to. */
  workspaces: readonly { id: string; name: string }[]
}) {
  const router = useRouter()
  const { t, formatDateTime } = useI18n()
  const hydrated = useHydrated()
  const [pending, setPending] = useState(false)
  const [name, setName] = useState("")
  const [selectedScopes, setSelectedScopes] = useState<string[]>([])
  const [expiresInDays, setExpiresInDays] =
    useState<ExpiryPreset>(DEFAULT_EXPIRY)
  const [keyWorkspaceId, setKeyWorkspaceId] = useState(props.workspaceId)
  const [state, setState] = useState<SubmissionState | null>(null)
  // The clear key lives here and nowhere else: the server returns it once and
  // the list only ever carries `start`. Leaving the page drops it.
  const [created, setCreated] = useState<CreatedKey | null>(null)
  const [copied, setCopied] = useState(false)
  // The new key is shown once: until it is copied, Escape or a click
  // outside does not close the settings modal and lose it.
  useHoldSettingsOpen(created !== null && !copied)
  const [loadedAuditItems, setLoadedAuditItems] = useState<
    ApiKeyAuditEventRow[]
  >([])
  const [auditCursorOverride, setAuditCursorOverride] = useState<string | null>(
    null,
  )
  const [hasAuditCursorOverride, setHasAuditCursorOverride] = useState(false)
  const [auditPageError, setAuditPageError] = useState<string | null>(null)
  const [auditPending, setAuditPending] = useState(false)
  const auditGeneration = useRef(0)

  // A workspace switch drops the extra audit pages of the previous one.
  const previousWorkspace = useRef(props.workspaceId)
  useEffect(() => {
    if (previousWorkspace.current === props.workspaceId) return
    previousWorkspace.current = props.workspaceId
    setKeyWorkspaceId(props.workspaceId)
    auditGeneration.current += 1
    setLoadedAuditItems([])
    setHasAuditCursorOverride(false)
    setAuditPageError(null)
  }, [props.workspaceId])

  const auditItems = mergeAuditEvents(props.audit.items, loadedAuditItems)
  const auditCursor = hasAuditCursorOverride
    ? auditCursorOverride
    : props.audit.nextCursor
  const auditError = auditPageError ?? props.audit.error

  // The server catalog wins; when the listing failed it is empty, and the
  // local labels stand in so the form still works (the command re-validates).
  const availableScopes = (
    props.keys.scopes.length ? props.keys.scopes : Object.keys(SCOPE_KEYS)
  ).flatMap((scope) => {
    const key = scopeKey(scope)
    return key ? [{ key, scope }] : []
  })

  // The loader keeps the failure as the error's message so `translateError`
  // treats it exactly like a thrown domain error would be on the client.
  const loadError = props.keys.error
    ? translateError(new Error(props.keys.error), t)
    : null

  function toggleScope(scope: string, checked: boolean) {
    setSelectedScopes((current) =>
      checked
        ? current.includes(scope)
          ? current
          : [...current, scope]
        : current.filter((value) => value !== scope),
    )
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault()
    setPending(true)
    setState(null)
    setCreated(null)
    setCopied(false)
    try {
      const result = await createApiKeyFn({
        data: {
          expiresInDays,
          name,
          scopes: selectedScopes,
          workspaceId: keyWorkspaceId,
        },
      })
      setCreated({ key: result.key, name: result.name })
      setName("")
      setSelectedScopes([])
      setExpiresInDays(DEFAULT_EXPIRY)
      setKeyWorkspaceId(props.workspaceId)
      setState({ kind: "success", message: t("settings.apiKeys.created") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleRevoke(keyId: string) {
    setPending(true)
    setState(null)
    try {
      await revokeApiKeyFn({ data: { keyId } })
      setState({ kind: "success", message: t("settings.apiKeys.revoked") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleLoadMoreAudit() {
    const cursor = auditCursor
    if (!cursor || auditPending) return
    const generation = auditGeneration.current
    setAuditPending(true)
    setAuditPageError(null)
    try {
      const result = await listApiKeyAuditEventsFn({ data: { cursor } })
      if (generation !== auditGeneration.current) return
      setLoadedAuditItems((current) => mergeAuditEvents(current, result.items))
      setAuditCursorOverride(result.nextCursor)
      setHasAuditCursorOverride(true)
    } catch (error) {
      if (generation !== auditGeneration.current) return
      setAuditPageError(
        error instanceof Error && error.message
          ? error.message
          : "errors.common.unknown",
      )
    } finally {
      setAuditPending(false)
    }
  }

  async function handleCopy(key: string) {
    try {
      await navigator.clipboard.writeText(key)
      setCopied(true)
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    }
  }

  // Instants render only after hydration: the server's timezone is not the
  // browser's.
  const formatOptional = (value: Date | string | null) =>
    value
      ? hydrated
        ? formatDateTime(new Date(value))
        : ""
      : t("settings.apiKeys.never")
  const formatAuditDate = (value: Date | string) =>
    hydrated ? formatDateTime(new Date(value)) : ""
  const copyLabel = copied
    ? t("settings.apiKeys.copied")
    : t("settings.apiKeys.copy")
  const workspaceNames = new Map(
    props.workspaces.map((workspace) => [workspace.id, workspace.name]),
  )
  const translatedAuditError = auditError
    ? translateError(new Error(auditError), t)
    : null

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={(event) => void handleCreate(event)}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="api-key-name">
              {t("settings.apiKeys.name")}
            </FieldLabel>
            <Input
              id="api-key-name"
              name="apiKeyName"
              onChange={(event) => setName(event.currentTarget.value)}
              placeholder={t("settings.apiKeys.namePlaceholder")}
              value={name}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="api-key-workspace">
              {t("settings.apiKeys.workspace")}
            </FieldLabel>
            {/* One workspace per key, chosen among the user's memberships. */}
            <Select
              items={props.workspaces.map((workspace) => ({
                label: workspace.name,
                value: workspace.id,
              }))}
              name="apiKeyWorkspace"
              onValueChange={(next) => {
                if (typeof next === "string") setKeyWorkspaceId(next)
              }}
              value={keyWorkspaceId}
            >
              <SelectTrigger className="w-full" id="api-key-workspace">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {props.workspaces.map((workspace) => (
                  <SelectItem key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <FieldSet>
            <FieldLegend variant="label">
              {t("settings.apiKeys.scopes")}
            </FieldLegend>
            <FieldGroup data-slot="checkbox-group">
              {availableScopes.map((entry) => {
                const id = `api-key-scope-${entry.scope.replace(/[^a-z]/g, "-")}`
                return (
                  <Field key={entry.scope} orientation="horizontal">
                    <Checkbox
                      checked={selectedScopes.includes(entry.scope)}
                      id={id}
                      name="apiKeyScope"
                      onCheckedChange={(checked) =>
                        toggleScope(entry.scope, checked)
                      }
                      value={entry.scope}
                    />
                    <FieldLabel className="font-normal" htmlFor={id}>
                      {t(entry.key)}
                    </FieldLabel>
                  </Field>
                )
              })}
            </FieldGroup>
          </FieldSet>
          <Field>
            <FieldLabel htmlFor="api-key-expiry">
              {t("settings.apiKeys.expiresIn")}
            </FieldLabel>
            {/* The expiry is required and always one of the presets. */}
            <Select
              items={EXPIRY_PRESETS.map((days) => ({
                label: t(expiryKey(days)),
                value: String(days),
              }))}
              name="apiKeyExpiry"
              onValueChange={(next) => {
                const days = Number(next)
                if (isExpiryPreset(days)) setExpiresInDays(days)
              }}
              value={String(expiresInDays)}
            >
              <SelectTrigger className="w-full" id="api-key-expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_PRESETS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {t(expiryKey(days))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </FieldGroup>
        <Button
          className="mt-3"
          disabled={pending || !name.trim() || selectedScopes.length === 0}
          type="submit"
        >
          {t("settings.apiKeys.create")}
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
      {created ? (
        <Card data-testid="api-key-created" size="sm">
          <CardContent className="flex flex-col gap-2">
            <p className="text-muted-foreground" id="api-key-secret-hint">
              {t("settings.apiKeys.copyOnce")}
            </p>
            <InputGroup>
              <InputGroupInput
                aria-labelledby="api-key-secret-hint"
                className="font-mono"
                data-testid="api-key-secret"
                readOnly
                value={created.key}
              />
              <InputGroupAddon align="inline-end">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        aria-label={copyLabel}
                        onClick={() => void handleCopy(created.key)}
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
      {props.keys.items.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {props.keys.items.map((item) => {
            const workspaceName = workspaceNames.get(item.workspaceId ?? "")
            const leftWorkspace = !workspaceNames.has(item.workspaceId ?? "")
            const status = leftWorkspace ? "revoked" : item.status
            return (
              <li
                className="flex items-start justify-between gap-3 py-2"
                data-testid="api-key-row"
                key={item.id}
              >
                <div className="min-w-0 text-xs/relaxed">
                  <p className="flex items-center gap-2">
                    <span className="truncate font-medium">{item.name}</span>
                    <Badge
                      variant={status === "active" ? "outline" : "secondary"}
                    >
                      {t(statusKey(status))}
                    </Badge>
                  </p>
                  <p className="mt-0.5 truncate font-mono text-muted-foreground">
                    {item.start}
                  </p>
                  <p
                    className="mt-0.5 truncate text-muted-foreground"
                    data-testid="api-key-workspace"
                  >
                    {leftWorkspace
                      ? t("settings.apiKeys.workspaceLeft")
                      : `${t("settings.apiKeys.workspace")}: ${workspaceName}`}
                  </p>
                  <p className="mt-0.5 truncate text-muted-foreground">
                    {item.scopes
                      .map((scope) => {
                        const key = scopeKey(scope)
                        return key ? t(key) : scope
                      })
                      .join(" · ")}
                  </p>
                  <p className="mt-0.5 truncate text-muted-foreground">
                    {`${t("settings.apiKeys.expiresIn")}: ${formatOptional(item.expiresAt)} · ${t("settings.apiKeys.lastUsed")}: ${formatOptional(item.lastRequest)}`}
                  </p>
                </div>
                <IconButton
                  disabled={pending}
                  label={t("settings.apiKeys.revoke")}
                  onClick={() => void handleRevoke(item.id)}
                >
                  <Trash2Icon />
                </IconButton>
              </li>
            )
          })}
        </ul>
      ) : !loadError ? (
        <p className="text-muted-foreground text-xs/relaxed">
          {t("settings.apiKeys.empty")}
        </p>
      ) : null}
      <Separator className="my-1" />
      <section
        className="flex flex-col gap-3"
        data-testid="api-key-audit-history"
      >
        <div>
          <h3 className="font-medium text-xs/relaxed">
            {t("settings.apiKeys.history.title")}
          </h3>
          <p className="mt-1 text-muted-foreground text-xs/relaxed">
            {t("settings.apiKeys.history.description")}
          </p>
        </div>
        {translatedAuditError ? (
          <p className="text-destructive text-xs/relaxed" role="alert">
            {translatedAuditError}
          </p>
        ) : null}
        {auditItems.length > 0 ? (
          <ul className="divide-y divide-border border-y border-border">
            {auditItems.map((item) => (
              <li
                className="flex flex-col gap-1 py-2 text-xs/relaxed"
                data-testid="api-key-audit-row"
                key={item.id}
              >
                <p className="font-medium">
                  {t(
                    item.action === "created"
                      ? "settings.apiKeys.history.created"
                      : "settings.apiKeys.history.revoked",
                  )}
                </p>
                <p className="text-muted-foreground">
                  <span>{t("settings.apiKeys.history.id")}: </span>
                  <span
                    className="break-all font-mono"
                    data-testid="api-key-audit-key-id"
                  >
                    {item.keyId}
                  </span>
                </p>
                <time
                  className="text-muted-foreground"
                  dateTime={new Date(item.createdAt).toISOString()}
                >
                  {formatAuditDate(item.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        ) : null}
        {!auditError && auditItems.length === 0 ? (
          <p className="text-muted-foreground text-xs/relaxed">
            {t("settings.apiKeys.history.empty")}
          </p>
        ) : null}
        {auditCursor ? (
          <Button
            disabled={auditPending}
            onClick={() => void handleLoadMoreAudit()}
            type="button"
            variant="outline"
          >
            {t("settings.apiKeys.history.loadMore")}
          </Button>
        ) : null}
      </section>
    </div>
  )
}
