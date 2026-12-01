import { getRouteApi } from "@tanstack/react-router"
import { useRef, useState } from "react"
import {
  SettingsNav,
  settingsNavItems,
  settingsNavLabel,
} from "@/components/app/settings-nav"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useI18n } from "@/lib/i18n/context"
import {
  isSettingsSection,
  type SettingsSection,
  validateSettingsSearch,
} from "@/lib/settings-sections"
import { AgentsSettingsSection } from "./agents"
import { ApiKeysSettingsSection } from "./api-keys"
import { SettingsDismissGuardProvider } from "./dismiss-guard"
import { LabelsSettingsSection } from "./labels"
import { McpSettingsSection } from "./mcp-setup"
import { MembersSettingsSection } from "./members"
import { SettingsLink, useSettingsNavigation } from "./navigation"
import { NotificationsSettings } from "./notifications"
import { PreferencesSettings } from "./preferences"
import { ProfileSettings } from "./profile"
import { SkillsSettings } from "./skills"
import { TeamsSettings } from "./teams"
import { WebhooksSettingsSection } from "./webhooks"
import { WorkspaceSettingsSection } from "./workspace"

const appRoute = getRouteApi("/_app")

function SectionContent(props: { section: SettingsSection; skill?: string }) {
  switch (props.section) {
    case "profile":
      return <ProfileSettings />
    case "preferences":
      return <PreferencesSettings />
    case "notifications":
      return <NotificationsSettings />
    case "api-keys":
      return <ApiKeysSettingsSection />
    case "labels":
      return <LabelsSettingsSection />
    case "skills":
      return <SkillsSettings skillId={props.skill} />
    case "workspace":
      return <WorkspaceSettingsSection />
    case "teams":
      return <TeamsSettings />
    case "agents":
      return <AgentsSettingsSection />
    case "mcp":
      return <McpSettingsSection />
    case "members":
      return <MembersSettingsSection />
    case "webhooks":
      return <WebhooksSettingsSection />
  }
}

/**
 * Settings as a modal over the current page (shadcn sidebar-13 layout): the
 * nav on the left, a breadcrumb header and the section's own scroll on the
 * right. Open while the URL carries `?settings=<section>`; Esc, the overlay
 * and the close button drop the param, Back pops the entry that opened it.
 * Mounted once by the app shell, so it overlays every `_app` page. The
 * popup is portaled (rendered after hydration), so an SSR load with the
 * param opens it without a hydration mismatch.
 */
export function SettingsDialog() {
  const { t } = useI18n()
  // The layout's validated keys are merged over the raw search, so an
  // invalid raw value would still show through: validate the read too.
  const { settings: section, skill } = validateSettingsSearch(
    appRoute.useSearch(),
  )
  const { close, open } = useSettingsNavigation()
  // While the close animation runs the param is already gone: keep the
  // last section on screen instead of an empty popup.
  const last = useRef<{ section: SettingsSection; skill?: string }>({
    section: "profile",
  })
  if (section) last.current = { section, skill }
  const shown = last.current

  // A section showing something that would be lost (a new API key) holds
  // the modal against Escape and outside clicks; the close button still
  // closes it.
  const [held, setHeld] = useState(false)

  return (
    <Dialog
      onOpenChange={(next, details) => {
        if (next) return
        if (
          held &&
          (details.reason === "escape-key" ||
            details.reason === "outside-press" ||
            details.reason === "focus-out")
        )
          return
        void close()
      }}
      open={section !== undefined}
    >
      {/* `overflow-clip`, not `overflow-hidden`: a hidden box still scrolls
          programmatically, and focusing a checkbox's visually hidden input
          (its containing block is this popup, not the ScrollArea) scrolled
          the whole modal up. A clipped box is not a scroll container. */}
      <DialogContent
        className="flex flex-col gap-0 overflow-clip p-0 max-md:top-0 max-md:left-0 max-md:h-svh max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none sm:max-w-4xl md:h-[80vh] md:max-h-[720px]"
        data-testid="settings-dialog"
      >
        <DialogDescription className="sr-only">
          {t("settings.dialogDescription")}
        </DialogDescription>
        <div className="flex min-h-0 flex-1">
          <SettingsNav current={shown.section} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="flex h-12 shrink-0 items-center gap-2 border-border border-b pr-12 pl-4">
              <Breadcrumb aria-label={t("settings.title")}>
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <DialogTitle className="font-normal text-muted-foreground text-xs/relaxed">
                      {t("settings.title")}
                    </DialogTitle>
                  </BreadcrumbItem>
                  <BreadcrumbSeparator />
                  <BreadcrumbItem>
                    {shown.section === "skills" && shown.skill ? (
                      <SettingsLink
                        className="transition-colors hover:text-foreground"
                        replace
                        section="skills"
                      >
                        {t(settingsNavLabel("skills"))}
                      </SettingsLink>
                    ) : (
                      <BreadcrumbPage>
                        {t(settingsNavLabel(shown.section))}
                      </BreadcrumbPage>
                    )}
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
            </header>
            <div className="shrink-0 border-border border-b p-2 md:hidden">
              {/* Below `md` the nav column does not fit a phone. */}
              <Select
                items={settingsNavItems.map((item) => ({
                  label: t(item.label),
                  value: item.id,
                }))}
                onValueChange={(next) => {
                  if (typeof next === "string" && isSettingsSection(next))
                    void open(next, { replace: true })
                }}
                value={shown.section}
              >
                <SelectTrigger
                  aria-label={t("settings.nav.section")}
                  className="w-full bg-muted text-foreground transition-none dark:bg-muted dark:hover:bg-accent"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {settingsNavItems.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {t(item.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <ScrollArea className="min-h-0 flex-1">
              <div
                className="mx-auto w-full max-w-3xl px-4 md:px-6"
                data-testid="settings-content"
              >
                <SettingsDismissGuardProvider value={setHeld}>
                  <SectionContent
                    key={`${shown.section}:${shown.skill ?? ""}`}
                    section={shown.section}
                    skill={shown.skill}
                  />
                </SettingsDismissGuardProvider>
              </div>
            </ScrollArea>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
