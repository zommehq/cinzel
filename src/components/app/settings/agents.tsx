import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { type ApiKeyRow, SCOPE_KEYS } from "@/components/app/api-keys-settings"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { canAdministerWorkspace } from "@/lib/roles"
import { useHydrated } from "@/lib/use-hydrated"
import {
  createAgentApiKeyFn,
  createAgentFn,
  listAgentApiKeysFn,
  listAgentsFn,
  listMembersFn,
  revokeAgentApiKeyFn,
  updateAgentFn,
} from "@/server/fns"
import { useHoldSettingsOpen } from "./dismiss-guard"
import { SettingsLink } from "./navigation"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"

interface AgentRow {
  agentOwnerUserId: string | null
  banned: boolean | null
  createdAt: Date | string
  id: string
  image: string | null
  kind: string
  name: string
}

function useAgentMutation() {
  const router = useRouter()
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  async function run(write: () => Promise<unknown>, onSuccess?: () => void) {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      await write()
      if (!mounted.current) return
      onSuccess?.()
      await router.invalidate({ sync: true })
    } catch (cause) {
      if (mounted.current) setError(translateError(cause, t))
    } finally {
      if (mounted.current) setPending(false)
    }
  }
  return { error, pending, run }
}

function AgentKeySettings({
  agent,
  scopes,
}: {
  agent: AgentRow
  scopes: readonly string[]
}) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const state = useSettingsData(() =>
    listAgentApiKeysFn({ data: { agentId: agent.id } }),
  )
  const mutation = useAgentMutation()
  const [name, setName] = useState("")
  const [selectedScopes, setSelectedScopes] = useState<string[]>([])
  const [days, setDays] = useState(90)
  const [created, setCreated] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useHoldSettingsOpen(created !== null && !copied)
  const available = scopes.flatMap((scope) => {
    const label = SCOPE_KEYS[scope]
    return label ? [{ label, scope }] : []
  })
  async function create() {
    await mutation.run(async () => {
      const result = await createAgentApiKeyFn({
        data: {
          agentId: agent.id,
          expiresInDays: days,
          name,
          scopes: selectedScopes,
        },
      })
      if (!mounted.current) return
      setCreated(result.key)
      setCopied(false)
      setName("")
      setSelectedScopes([])
    })
  }
  function keyStatus(key: ApiKeyRow) {
    return key.status === "active"
      ? "settings.apiKeys.status.active"
      : key.status === "expired"
        ? "settings.apiKeys.status.expired"
        : "settings.apiKeys.status.revoked"
  }
  return (
    <section className="mt-3 space-y-3" data-testid="agent-keys">
      <h3 className="font-medium text-sm">{t("settings.agents.keys")}</h3>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          void create()
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`agent-key-name-${agent.id}`}>
              {t("settings.apiKeys.name")}
            </FieldLabel>
            <Input
              disabled={mutation.pending || !!agent.banned}
              id={`agent-key-name-${agent.id}`}
              required
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`agent-key-expiry-${agent.id}`}>
              {t("settings.agents.expirationDays")}
            </FieldLabel>
            <Input
              disabled={mutation.pending || !!agent.banned}
              id={`agent-key-expiry-${agent.id}`}
              max={365}
              min={1}
              required
              type="number"
              value={days}
              onChange={(event) => setDays(event.currentTarget.valueAsNumber)}
            />
          </Field>
          <FieldSet>
            <FieldLegend variant="label">
              {t("settings.apiKeys.scopes")}
            </FieldLegend>
            <FieldGroup data-slot="checkbox-group">
              {available.map(({ label, scope }) => (
                <Field key={scope} orientation="horizontal">
                  <Checkbox
                    checked={selectedScopes.includes(scope)}
                    disabled={mutation.pending || !!agent.banned}
                    id={`agent-scope-${agent.id}-${scope}`}
                    onCheckedChange={(checked) =>
                      setSelectedScopes((current) =>
                        checked
                          ? [...current, scope]
                          : current.filter((item) => item !== scope),
                      )
                    }
                  />
                  <FieldLabel htmlFor={`agent-scope-${agent.id}-${scope}`}>
                    {t(label)}
                  </FieldLabel>
                </Field>
              ))}
            </FieldGroup>
          </FieldSet>
        </FieldGroup>
        <Button
          disabled={
            mutation.pending ||
            !!agent.banned ||
            !name.trim() ||
            selectedScopes.length === 0 ||
            !Number.isInteger(days) ||
            days < 1 ||
            days > 365
          }
          type="submit"
        >
          {t("settings.apiKeys.create")}
        </Button>
      </form>
      {created ? (
        <div
          className="space-y-2 rounded-md border border-border p-3"
          data-testid="agent-created-key"
        >
          <p className="text-xs/relaxed">{t("settings.apiKeys.copyOnce")}</p>
          <Input
            aria-label={t("settings.apiKeys.created")}
            readOnly
            value={created}
          />
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                void mutation.run(async () => {
                  await navigator.clipboard.writeText(created)
                  if (mounted.current) setCopied(true)
                })
              }
            >
              {t(copied ? "settings.apiKeys.copied" : "settings.apiKeys.copy")}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setCreated(null)}
            >
              {t("settings.agents.closeKey")}
            </Button>
          </div>
        </div>
      ) : null}
      {mutation.error ? (
        <p className="text-destructive text-xs" role="alert">
          {mutation.error}
        </p>
      ) : null}
      <SettingsDataGate state={state}>
        {(keys) => (
          <ul className="space-y-2">
            {keys.map((key) => (
              <li
                className="flex flex-wrap items-center gap-2 text-xs"
                key={key.id}
              >
                <span>{key.name}</span>
                <code>{key.start}</code>
                <Badge variant="secondary">{t(keyStatus(key))}</Badge>
                <span>
                  {hydrated && key.expiresAt
                    ? formatDateTime(new Date(key.expiresAt))
                    : ""}
                </span>
                <span className="text-muted-foreground">
                  {key.scopes
                    .map((scope) =>
                      SCOPE_KEYS[scope] ? t(SCOPE_KEYS[scope]) : scope,
                    )
                    .join(", ")}
                </span>
                <Button
                  disabled={mutation.pending || key.status !== "active"}
                  size="sm"
                  type="button"
                  variant="outline"
                  onClick={() =>
                    void mutation.run(() =>
                      revokeAgentApiKeyFn({
                        data: { agentId: agent.id, keyId: key.id },
                      }),
                    )
                  }
                >
                  {t("settings.apiKeys.revoke")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsDataGate>
    </section>
  )
}

function AgentSettingsRow({
  agent,
  canAdminister,
  ownerName,
  scopes,
}: {
  agent: AgentRow
  canAdminister: boolean
  ownerName: string
  scopes: readonly string[]
}) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const mutation = useAgentMutation()
  const [editing, setEditing] = useState(false)
  const [showKeys, setShowKeys] = useState(false)
  const [name, setName] = useState(agent.name)
  const [image, setImage] = useState(agent.image ?? "")
  return (
    <li className="border-border border-b py-4" data-agent-id={agent.id}>
      <div className="flex flex-wrap items-center gap-2">
        <MemberAvatar member={agent} />
        <span className="font-medium text-sm">{agent.name}</span>
        <AgentBadge member={agent} />
        {agent.banned ? (
          <Badge variant="outline">{t("settings.agents.disabled")}</Badge>
        ) : null}
      </div>
      <p className="mt-1 text-muted-foreground text-xs">
        {agent.agentOwnerUserId
          ? t("settings.agents.owner", { name: ownerName })
          : t("settings.agents.ownerless")}
        {hydrated
          ? ` · ${t("settings.agents.createdAt", { date: formatDateTime(new Date(agent.createdAt)) })}`
          : ""}
      </p>
      {canAdminister ? (
        <>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              disabled={mutation.pending}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => {
                setName(agent.name)
                setImage(agent.image ?? "")
                setEditing(!editing)
              }}
            >
              {t("settings.agents.edit")}
            </Button>
            <Button
              disabled={mutation.pending}
              size="sm"
              type="button"
              variant="outline"
              onClick={() =>
                void mutation.run(() =>
                  updateAgentFn({
                    data: { agentId: agent.id, banned: !agent.banned },
                  }),
                )
              }
            >
              {t(
                agent.banned
                  ? "settings.agents.reactivate"
                  : "settings.agents.disable",
              )}
            </Button>
            <Button
              aria-expanded={showKeys}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => setShowKeys(!showKeys)}
            >
              {t("settings.agents.keys")}
            </Button>
          </div>
          {editing ? (
            <form
              className="mt-3 space-y-3"
              onSubmit={(event) => {
                event.preventDefault()
                void mutation.run(
                  () =>
                    updateAgentFn({
                      data: {
                        agentId: agent.id,
                        image: image.trim() || null,
                        name,
                      },
                    }),
                  () => setEditing(false),
                )
              }}
            >
              <Field>
                <FieldLabel htmlFor={`agent-name-${agent.id}`}>
                  {t("settings.agents.name")}
                </FieldLabel>
                <Input
                  disabled={mutation.pending}
                  id={`agent-name-${agent.id}`}
                  maxLength={80}
                  required
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`agent-image-${agent.id}`}>
                  {t("settings.agents.image")}
                </FieldLabel>
                <Input
                  disabled={mutation.pending}
                  id={`agent-image-${agent.id}`}
                  maxLength={2048}
                  type="url"
                  value={image}
                  onChange={(event) => setImage(event.currentTarget.value)}
                />
              </Field>
              <Button disabled={mutation.pending || !name.trim()} type="submit">
                {t("settings.agents.save")}
              </Button>
            </form>
          ) : null}
          {showKeys ? <AgentKeySettings agent={agent} scopes={scopes} /> : null}
        </>
      ) : null}
      {mutation.error ? (
        <p className="mt-2 text-destructive text-xs" role="alert">
          {mutation.error}
        </p>
      ) : null}
    </li>
  )
}

export function AgentsSettingsSection() {
  const shell = useSettingsShell()
  const { t } = useI18n()
  const state = useSettingsData(async () => {
    const [agents, members] = await Promise.all([
      listAgentsFn(),
      listMembersFn(),
    ])
    return { ...agents, members }
  })
  const mutation = useAgentMutation()
  const [name, setName] = useState("")
  const [image, setImage] = useState("")
  if (!shell) return null
  const canAdminister = canAdministerWorkspace(shell.role)
  return (
    <SettingsCard
      description={t("settings.agents.subtitle")}
      title={t("settings.agents.title")}
    >
      {canAdminister ? (
        <form
          className="mb-4 space-y-3"
          data-testid="create-agent"
          onSubmit={(event) => {
            event.preventDefault()
            void mutation.run(
              () =>
                createAgentFn({
                  data: { image: image.trim() || undefined, name },
                }),
              () => {
                setName("")
                setImage("")
              },
            )
          }}
        >
          <Field>
            <FieldLabel htmlFor="agent-name">
              {t("settings.agents.name")}
            </FieldLabel>
            <Input
              disabled={mutation.pending}
              id="agent-name"
              maxLength={80}
              required
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="agent-image">
              {t("settings.agents.image")}
            </FieldLabel>
            <Input
              disabled={mutation.pending}
              id="agent-image"
              maxLength={2048}
              type="url"
              value={image}
              onChange={(event) => setImage(event.currentTarget.value)}
            />
          </Field>
          <Button disabled={mutation.pending || !name.trim()} type="submit">
            {t("settings.agents.create")}
          </Button>
        </form>
      ) : null}
      {mutation.error ? (
        <p className="text-destructive text-xs" role="alert">
          {mutation.error}
        </p>
      ) : null}
      <SettingsDataGate state={state}>
        {(data) =>
          data.items.length ? (
            <ul data-testid="agents-list">
              {data.items.map((agent) => (
                <AgentSettingsRow
                  agent={agent}
                  canAdminister={canAdminister}
                  key={agent.id}
                  ownerName={
                    data.members.find(
                      (member) => member.id === agent.agentOwnerUserId,
                    )?.name ?? t("settings.agents.ownerless")
                  }
                  scopes={data.scopes}
                />
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-xs">
              {t("settings.agents.empty")}
            </p>
          )
        }
      </SettingsDataGate>
      <p className="mt-4 text-xs">
        {/* Discoverable entry to the MCP guide from the key-issuance flow;
            the guide itself issues nothing. */}
        <SettingsLink
          className="font-medium text-primary transition-colors hover:underline"
          section="mcp"
        >
          {t("settings.mcp.guideEntry")}
        </SettingsLink>
      </p>
    </SettingsCard>
  )
}
