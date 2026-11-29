import { useState } from "react"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Chip } from "@/components/ui/chip"
import { Label } from "@/components/ui/label"
import { type DiffLine, diffLines, diffStats } from "@/lib/diff/markdown"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import type {
  ArtifactVersionDetail,
  ArtifactVersionSummary,
} from "@/server/commands/artifact"
import { getArtifactVersionFn } from "@/server/fns"

interface Comparison {
  bodyLines: DiffLine[]
  from: ArtifactVersionDetail
  stats: { added: number; removed: number }
  to: ArtifactVersionDetail
}

const titleLineClass = "px-2 py-1 font-mono text-xs leading-relaxed break-words"

function ArtifactHistory({
  artifactId,
  versions,
}: {
  artifactId: string
  versions: ArtifactVersionSummary[]
}) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const [fromVersion, setFromVersion] = useState<number | null>(
    versions[1]?.version ?? null,
  )
  const [toVersion, setToVersion] = useState<number | null>(
    versions[0]?.version ?? null,
  )
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const options: PickerChoice[] = versions.map((version) => ({
    label: t("artifacts.version", { version: version.version }),
    value: String(version.version),
  }))

  async function compare() {
    const from = fromVersion
    const to = toVersion
    if (from === null || to === null || from === to) return
    setPending(true)
    setError(null)
    try {
      const [before, after] = await Promise.all([
        getArtifactVersionFn({ data: { artifactId, version: from } }),
        getArtifactVersionFn({ data: { artifactId, version: to } }),
      ])
      const bodyLines = diffLines(before.bodyMarkdown, after.bodyMarkdown)
      setComparison({
        bodyLines,
        from: before,
        stats: diffStats(bodyLines),
        to: after,
      })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  const titleChanged = comparison
    ? comparison.from.title !== comparison.to.title
    : false
  const hasChanges = comparison
    ? titleChanged || comparison.stats.added > 0 || comparison.stats.removed > 0
    : false

  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      data-testid="artifact-history"
    >
      <ol className="flex flex-col divide-y divide-border">
        {versions.map((version) => (
          <li
            className="flex min-w-0 flex-wrap items-center gap-2 py-2"
            key={version.version}
          >
            <span className="min-w-0 flex-1 text-xs font-medium">
              {version.actor.name
                ? t("artifacts.versionBy", {
                    name: version.actor.name,
                    version: version.version,
                  })
                : t("artifacts.version", { version: version.version })}
            </span>
            {version.actor.kind === "ai_agent" ? (
              <Chip variant="project">{t("artifacts.aiBadge")}</Chip>
            ) : null}
            {hydrated ? (
              <time className="text-xs text-muted-foreground">
                {formatDateTime(version.createdAt)}
              </time>
            ) : null}
          </li>
        ))}
      </ol>

      {versions.length > 1 ? (
        <div className="flex min-w-0 flex-wrap items-end gap-2 border-t border-border pt-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Label
              className="text-muted-foreground"
              htmlFor="artifact-version-from"
            >
              {t("artifacts.versionFrom")}
            </Label>
            <OptionPicker
              aria-label={t("artifacts.versionFrom")}
              disabled={pending}
              id="artifact-version-from"
              onSelect={(value) => {
                const parsed = Number(value)
                if (!Number.isInteger(parsed)) return false
                setFromVersion(parsed)
                setComparison(null)
                setError(null)
                return true
              }}
              options={options}
              placeholder={t("artifacts.versionFrom")}
              value={fromVersion === null ? null : String(fromVersion)}
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Label
              className="text-muted-foreground"
              htmlFor="artifact-version-to"
            >
              {t("artifacts.versionTo")}
            </Label>
            <OptionPicker
              aria-label={t("artifacts.versionTo")}
              disabled={pending}
              id="artifact-version-to"
              onSelect={(value) => {
                const parsed = Number(value)
                if (!Number.isInteger(parsed)) return false
                setToVersion(parsed)
                setComparison(null)
                setError(null)
                return true
              }}
              options={options}
              placeholder={t("artifacts.versionTo")}
              value={toVersion === null ? null : String(toVersion)}
            />
          </div>
          <Button
            aria-busy={pending ? "true" : undefined}
            disabled={
              pending ||
              fromVersion === null ||
              toVersion === null ||
              fromVersion === toVersion
            }
            onClick={() => void compare()}
          >
            {t("artifacts.compare")}
          </Button>
        </div>
      ) : null}

      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {comparison ? (
        <section aria-live="polite" className="flex min-w-0 flex-col gap-2">
          <p className="text-xs text-muted-foreground tabular-nums">
            {t("artifacts.diffStats", comparison.stats)}
          </p>
          {!hasChanges ? (
            <p className="text-xs text-muted-foreground">
              {t("artifacts.noDiff")}
            </p>
          ) : (
            <div className="min-w-0 overflow-x-auto rounded-md border border-border">
              {titleChanged ? (
                <>
                  <div
                    className={`${titleLineClass} bg-destructive/10 text-destructive`}
                  >
                    <span aria-hidden="true" className="mr-2">
                      −
                    </span>
                    {comparison.from.title}
                  </div>
                  <div
                    className={`${titleLineClass} bg-status-done/10 text-foreground`}
                  >
                    <span aria-hidden="true" className="mr-2">
                      +
                    </span>
                    {comparison.to.title}
                  </div>
                </>
              ) : null}
              {comparison.bodyLines.map((line, index) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have no identity
                  key={index}
                  className={`${titleLineClass} ${
                    line.kind === "added"
                      ? "bg-status-done/10 text-foreground"
                      : line.kind === "removed"
                        ? "bg-destructive/10 text-destructive"
                        : "text-foreground"
                  }`}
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
          )}
        </section>
      ) : null}
    </section>
  )
}

export { ArtifactHistory }
