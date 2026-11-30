import { useCallback, useEffect, useRef, useState } from "react"
import { SettingsCard } from "@/components/app/settings-nav"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import {
  MCP_CLIENTS,
  MCP_CREDENTIAL_MARKER,
  type McpClientFormat,
  type McpClientKind,
  mcpClientSnippet,
  normalizeInstanceOrigin,
} from "@/lib/mcp-setup"
import { MCP_TOOLSETS } from "@/lib/mcp-toolsets"
import { useHydrated } from "@/lib/use-hydrated"
import IconCheck from "~icons/tabler/check"
import IconCopy from "~icons/tabler/copy"
import { SettingsLink } from "./navigation"

/** Client display names are product names: the same copy in every locale. */
const clientLabelKeys: Record<McpClientKind, MessageKey> = {
  "claude-code": "settings.mcp.clients.claude",
  codex: "settings.mcp.clients.codex",
  pi: "settings.mcp.clients.pi",
}

/** Copy state of one snippet; a rejected write keeps the retry path open. */
interface SnippetCopy {
  copied: boolean
  copy: () => void
  failed: boolean
  pending: boolean
}

function useSnippetCopy(value: string): SnippetCopy {
  // The feedback names the value it belongs to: a new snippet reads as idle
  // without an effect resetting state.
  const [feedback, setFeedback] = useState<{
    state: "copied" | "failed" | "idle"
    value: string
  }>({ state: "idle", value })
  const [pending, setPending] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const state = feedback.value === value ? feedback.state : "idle"
  const copy = useCallback(() => {
    setPending(true)
    const finish = (ok: boolean) => {
      if (!mounted.current) return
      setFeedback({ state: ok ? "copied" : "failed", value })
      setPending(false)
    }
    // A missing or non-focused Clipboard API throws here, not just rejects.
    try {
      navigator.clipboard.writeText(value).then(
        () => finish(true),
        () => finish(false),
      )
    } catch {
      finish(false)
    }
  }, [value])
  return {
    copied: state === "copied",
    copy,
    failed: state === "failed",
    pending,
  }
}

/**
 * One client's configuration block: the exact string the contract builder
 * produced is what shows and what the button copies, so what a reviewer
 * reads is what a client receives. Copy failures stay recoverable.
 */
export function McpClientSnippetBlock({
  client,
  snippet,
}: {
  client: McpClientFormat
  snippet: string
}) {
  const { t } = useI18n()
  const copy = useSnippetCopy(snippet)
  return (
    <div className="min-w-0 space-y-1">
      <CodeBlock size="sm">
        <CodeBlockHeader>
          <CodeBlockTitle>{t(clientLabelKeys[client.kind])}</CodeBlockTitle>
          <code className="font-mono text-xs/relaxed">{client.file}</code>
          <Button
            aria-label={t(copy.copied ? "common.copied" : "common.copy")}
            className="ms-auto"
            disabled={copy.pending}
            size="icon-xs"
            type="button"
            variant="ghost"
            onClick={copy.copy}
          >
            {copy.copied ? <IconCheck /> : <IconCopy />}
          </Button>
        </CodeBlockHeader>
        <CodeBlockContent>{snippet}</CodeBlockContent>
      </CodeBlock>
      <span aria-live="polite" className="sr-only">
        {copy.copied ? t("common.copied") : ""}
      </span>
      {copy.failed ? (
        <p className="text-destructive text-xs" role="alert">
          {t("settings.mcp.copyFailed")}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The MCP setup guide (CIN-134): issue the agent key through the existing
 * Agents flow, pick toolsets from the server's own catalog, copy the client
 * configuration for this instance, and confirm the connection in the
 * client. The guide shows the credential marker only — it never reads a
 * stored key and issues nothing itself.
 */
export function McpSettingsSection() {
  const { t } = useI18n()
  const hydrated = useHydrated()
  const [origin, setOrigin] = useState<string | null>()
  const [selected, setSelected] = useState<string[]>([])
  const readOrigin = useCallback(() => {
    setOrigin(normalizeInstanceOrigin(globalThis.window?.location.origin))
  }, [])
  useEffect(() => {
    if (hydrated) readOrigin()
  }, [hydrated, readOrigin])
  return (
    <SettingsCard
      description={t("settings.mcp.subtitle")}
      title={t("settings.mcp.title")}
    >
      <div className="space-y-6">
        <section className="space-y-2">
          <h3 className="font-medium text-sm">
            {t("settings.mcp.stepKey.title")}
          </h3>
          <p className="text-muted-foreground text-xs/relaxed">
            {t("settings.mcp.stepKey.body", { marker: MCP_CREDENTIAL_MARKER })}
          </p>
          {/* The key form itself stays in the Agents section, with its own
              permissions: this is a link, not a privileged creation path. */}
          <Button
            render={<SettingsLink section="agents" />}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("settings.mcp.stepKey.cta")}
          </Button>
        </section>
        <section className="space-y-2">
          <h3 className="font-medium text-sm" id="mcp-step-toolsets">
            {t("settings.mcp.stepToolsets.title")}
          </h3>
          <p className="text-muted-foreground text-xs/relaxed">
            {t("settings.mcp.stepToolsets.body")}
          </p>
          <FieldGroup
            aria-labelledby="mcp-step-toolsets"
            className="grid gap-2 sm:grid-cols-2"
            data-slot="checkbox-group"
            role="group"
          >
            {MCP_TOOLSETS.map((toolset) => (
              <Field key={toolset.name} orientation="horizontal">
                <Checkbox
                  checked={selected.includes(toolset.name)}
                  id={`mcp-toolset-${toolset.name}`}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked
                        ? [...current, toolset.name]
                        : current.filter((item) => item !== toolset.name),
                    )
                  }
                />
                <FieldLabel htmlFor={`mcp-toolset-${toolset.name}`}>
                  {toolset.name}
                </FieldLabel>
              </Field>
            ))}
          </FieldGroup>
          <p className="text-muted-foreground text-xs/relaxed">
            {t("settings.mcp.stepToolsets.core")}
          </p>
          {selected.length === 0 ? (
            <p className="text-muted-foreground text-xs/relaxed">
              {t("settings.mcp.stepToolsets.empty")}
            </p>
          ) : null}
        </section>
        <section className="space-y-2">
          <h3 className="font-medium text-sm">
            {t("settings.mcp.stepSnippet.title")}
          </h3>
          <p className="text-muted-foreground text-xs/relaxed">
            {t("settings.mcp.stepSnippet.body", {
              marker: MCP_CREDENTIAL_MARKER,
            })}
          </p>
          {origin === undefined ? (
            <p className="text-muted-foreground text-xs" role="status">
              {t("settings.mcp.origin.waiting")}
            </p>
          ) : null}
          {origin === null ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-destructive text-xs" role="alert">
                {t("settings.mcp.origin.unavailable")}
              </p>
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={readOrigin}
              >
                {t("settings.mcp.origin.retry")}
              </Button>
            </div>
          ) : null}
          {origin
            ? MCP_CLIENTS.map((client) => {
                const snippet = mcpClientSnippet(client.kind, origin, selected)
                if (snippet === null) return null
                return (
                  <McpClientSnippetBlock
                    client={client}
                    key={client.kind}
                    snippet={snippet}
                  />
                )
              })
            : null}
        </section>
        <section className="space-y-2">
          <h3 className="font-medium text-sm">
            {t("settings.mcp.stepConnect.title")}
          </h3>
          <p className="text-muted-foreground text-xs/relaxed">
            {t("settings.mcp.stepConnect.body")}
          </p>
        </section>
      </div>
    </SettingsCard>
  )
}
