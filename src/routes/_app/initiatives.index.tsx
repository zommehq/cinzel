import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import * as React from "react"
import {
  DatePicker,
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { formatDueDate } from "@/components/app/issue-row"
import {
  AgentBadge,
  MemberAvatar,
  memberPickerChoice,
} from "@/components/app/member-identity"
import { PageHeader } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import { ProjectHealthBadge } from "@/components/app/project-health-badge"
import { VirtualList } from "@/components/app/virtual-list"
import { Button } from "@/components/ui/button"
import { Chip } from "@/components/ui/chip"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type InitiativeStatus,
  initiativeStatuses,
  isInitiativeStatus,
  statusKey,
} from "@/lib/initiative-fields"
import {
  type IssuePriority,
  isIssuePriority,
  issuePriorities,
  priorityKey,
} from "@/lib/issue-fields"
import { markdownToPlainText } from "@/lib/markdown"
import type { ProjectHealthState } from "@/lib/project-fields"
import { markWritten } from "@/lib/router-data-cache"
import {
  createInitiativeFn,
  listInitiativesFn,
  listMembersFn,
} from "@/server/fns"
import CompassIcon from "~icons/tabler/compass"
import CircleUserIcon from "~icons/tabler/user-circle"

const appRoute = getRouteApi("/_app")

const tabs = ["all", "active", "planned"] as const
type InitiativeTab = (typeof tabs)[number]

type InitiativesSearch = { tab?: InitiativeTab }

function isTab(value: unknown): value is InitiativeTab {
  return (tabs as readonly unknown[]).includes(value)
}

export const Route = createFileRoute("/_app/initiatives/")({
  component: InitiativesPage,
  loader: async () => {
    const [initiatives, members] = await Promise.all([
      listInitiativesFn(),
      listMembersFn(),
    ])
    return { initiatives, members }
  },
  validateSearch: (search: Record<string, unknown>): InitiativesSearch =>
    typeof search.tab === "string" && isTab(search.tab)
      ? { tab: search.tab }
      : {},
})

type InitiativeRow = Awaited<ReturnType<typeof listInitiativesFn>>[number]

function healthOf(value: string): ProjectHealthState {
  if (
    value === "on_track" ||
    value === "at_risk" ||
    value === "off_track" ||
    value === "none" ||
    value === "missing_update" ||
    value === "not_expected"
  ) {
    return value
  }
  return "none"
}

function InitiativesPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const context = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()
  const tab: InitiativeTab = search.tab ?? "all"
  const [creating, setCreating] = React.useState(false)
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [status, setStatus] = React.useState<InitiativeStatus>("planned")
  const [priority, setPriority] = React.useState<IssuePriority>("none")
  const [ownerUserId, setOwnerUserId] = React.useState<string | null>(null)
  const [targetDate, setTargetDate] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  // `listInitiatives` already orders by updatedAt, then priority, then name.
  const rows =
    tab === "all"
      ? data.initiatives
      : data.initiatives.filter((row) => row.status === tab)

  const statusOptions: PickerChoice[] = initiativeStatuses.map((value) => ({
    label: t(statusKey(value)),
    value,
  }))
  const priorityOptions: PickerChoice[] = issuePriorities.map((value) => ({
    icon: <PriorityIcon priority={value} />,
    label: t(priorityKey(value)),
    muted: value === "none",
    value,
  }))
  const ownerOptions: PickerChoice[] = [
    { label: t("initiatives.ownerNone"), muted: true, value: "" },
    ...data.members
      .filter((member) => !(member.kind === "agent" && member.banned))
      .map((member) => memberPickerChoice(member)),
  ]

  function openCreate() {
    const shell = context.shell
    setOwnerUserId(shell.authenticated ? shell.user.id : null)
    setCreating(true)
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault()
    // The target-date picker's own form bubbles its submit through the
    // popover portal to this one; its Apply must not create the initiative.
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    if (submitter?.closest("[data-slot='popover-content']")) return
    const nextName = name.trim()
    if (!nextName) {
      setError(t("errors.initiative.nameRequired"))
      return
    }
    setPending(true)
    setError(null)
    try {
      const created = await createInitiativeFn({
        data: {
          description: description.trim(),
          name: nextName,
          ownerUserId,
          priority,
          status,
          targetDate,
        },
      })
      setName("")
      setDescription("")
      setPriority("none")
      setStatus("planned")
      setTargetDate(null)
      setCreating(false)
      await router.invalidate({ sync: true })
      await router.navigate({
        params: { initiativeId: created.id },
        to: "/initiatives/$initiativeId",
      })
      // The list match left behind is cached once the navigation commits;
      // drop it so going back shows the new initiative.
      markWritten(router)
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <div
      className="flex min-h-full min-w-0 flex-col"
      data-testid="initiatives-index"
    >
      <PageHeader
        textActions={
          <Button
            data-testid="initiative-create"
            type="button"
            onClick={() => (creating ? setCreating(false) : openCreate())}
          >
            {t("initiatives.create")}
          </Button>
        }
        crumbs={[{ label: t("initiatives.title") }]}
        tabs={
          <Tabs
            value={tab}
            onValueChange={(value) => {
              if (!isTab(value) || value === tab) return
              void navigate({
                search: value === "all" ? {} : { tab: value },
                to: "/initiatives",
              })
            }}
          >
            <TabsList aria-label={t("initiatives.tabsAria")}>
              {tabs.map((value) => (
                <TabsTrigger
                  key={value}
                  data-testid={`initiatives-tab-${value}`}
                  value={value}
                >
                  {t(`initiatives.tab.${value}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />
      {creating ? (
        <form
          className="flex flex-col gap-2 border-b border-border px-3 py-3 md:px-4"
          data-testid="initiative-create-form"
          onSubmit={handleCreate}
        >
          <Input
            aria-label={t("initiatives.name")}
            data-testid="initiative-name"
            placeholder={t("initiatives.namePlaceholder")}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <Textarea
            aria-label={t("initiatives.description")}
            className="resize-y"
            placeholder={t("initiatives.descriptionPlaceholder")}
            value={description}
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <OptionPicker
              aria-label={t("initiatives.status")}
              data-testid="initiative-status"
              options={statusOptions}
              placeholder={t("initiatives.status")}
              value={status}
              onSelect={(value) => {
                if (isInitiativeStatus(value)) setStatus(value)
                return true
              }}
            />
            <OptionPicker
              aria-label={t("initiatives.priority")}
              data-testid="initiative-create-priority"
              options={priorityOptions}
              placeholder={t("priority.none")}
              value={priority}
              onSelect={(value) => {
                if (!isIssuePriority(value)) return false
                setPriority(value)
                return true
              }}
            />
            <OptionPicker
              aria-label={t("initiatives.owner")}
              data-testid="initiative-owner"
              options={ownerOptions}
              selected={memberPickerChoice(
                data.members.find((member) => member.id === ownerUserId),
              )}
              placeholder={t("initiatives.ownerNone")}
              value={ownerUserId ?? ""}
              onSelect={(value) => {
                setOwnerUserId(value === "" ? null : value)
                return true
              }}
            />
            <DatePicker
              aria-label={t("initiatives.targetDate")}
              data-testid="initiative-target"
              fieldLabel={t("initiatives.targetDate")}
              placeholder={t("initiatives.noTarget")}
              value={targetDate}
              onApply={(value) => {
                setTargetDate(value)
                return true
              }}
            />
          </div>
          {error ? (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <Button
              data-testid="initiative-create-submit"
              disabled={pending || !name.trim()}
              size="sm"
              type="submit"
            >
              {t("initiatives.createSubmit")}
            </Button>
            <Button
              disabled={pending}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => setCreating(false)}
            >
              {t("initiatives.cancel")}
            </Button>
          </div>
        </form>
      ) : null}
      {rows.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CompassIcon />
            </EmptyMedia>
            <EmptyDescription>
              {tab === "all"
                ? t("initiatives.empty")
                : t("initiatives.emptyTab")}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="min-w-0">
          <VirtualList
            estimateSize={40}
            items={rows}
            keyOf={(row) => row.id}
            renderItem={(row) => <InitiativeLine row={row} />}
          />
        </div>
      )}
    </div>
  )
}

function InitiativeLine({ row }: { row: InitiativeRow }) {
  const { formatDateTime, t } = useI18n()
  const status: InitiativeStatus = isInitiativeStatus(row.status)
    ? row.status
    : "planned"
  const priority: IssuePriority = isIssuePriority(row.priority)
    ? row.priority
    : "none"
  return (
    <Link
      className="flex h-10 min-w-0 items-center gap-2 border-b border-border px-3 hover:bg-muted/80 md:px-4"
      data-testid="initiative-row"
      params={{ initiativeId: row.id }}
      to="/initiatives/$initiativeId"
    >
      <CompassIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate text-xs/relaxed text-foreground">
          {row.name}
        </span>
        {row.description ? (
          <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:inline">
            {markdownToPlainText(row.description, 240)}
          </span>
        ) : null}
      </span>
      <Chip className="shrink-0" variant="project">
        {t(statusKey(status))}
      </Chip>
      <span
        aria-label={t(priorityKey(priority))}
        className="inline-flex shrink-0"
        data-priority={priority}
        data-testid="initiative-priority"
        role="img"
        title={t(priorityKey(priority))}
      >
        <PriorityIcon priority={priority} />
      </span>
      {row.ownerName ? (
        <span title={row.ownerName}>
          <MemberAvatar
            decorative={false}
            member={{
              id: row.ownerUserId,
              name: row.ownerName,
              kind: row.ownerKind,
              image: row.ownerImage,
            }}
          />
          <AgentBadge member={{ kind: row.ownerKind }} />
        </span>
      ) : (
        <span
          aria-label={t("initiatives.ownerNone")}
          className="inline-flex size-6 shrink-0 items-center justify-center text-muted-foreground"
          role="img"
        >
          <CircleUserIcon />
        </span>
      )}
      <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
        {row.targetDate
          ? formatDueDate(row.targetDate, formatDateTime)
          : t("initiatives.noTarget")}
      </span>
      <span
        aria-label={t("initiatives.projectsAria", {
          active: row.activeProjectCount,
          total: row.totalProjectCount,
        })}
        className="shrink-0 text-xs text-muted-foreground tabular-nums"
        data-testid="initiative-projects"
        role="img"
      >
        {t("initiatives.activeOf", {
          active: row.activeProjectCount,
          total: row.totalProjectCount,
        })}
      </span>
      <ProjectHealthBadge
        className="shrink-0 max-sm:max-w-24"
        lastUpdateAt={row.lastUpdateAt}
        state={healthOf(row.healthState)}
      />
    </Link>
  )
}
