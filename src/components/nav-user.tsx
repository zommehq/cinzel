import { useRouter } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { useSettingsNavigation } from "@/components/app/settings/navigation"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { signOut } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n/context"
import { isLocale, localeLabel, locales } from "@/lib/i18n/locales"
import { clearLocaleCache } from "@/lib/router-data-cache"
import {
  isThemePreference,
  readThemePreference,
  setThemePreference,
  type ThemePreference,
  themePreferences,
} from "@/lib/theme"
import { setLocaleFn } from "@/server/fns"
import LanguagesIcon from "~icons/tabler/language"
import LogOutIcon from "~icons/tabler/logout"
import PaletteIcon from "~icons/tabler/palette"
import ChevronsUpDownIcon from "~icons/tabler/selector"
import SettingsIcon from "~icons/tabler/settings"
import UserIcon from "~icons/tabler/user"

/**
 * `NavUser({ userName, userEmail })`: the footer menu (sidebar-07). The
 * trigger shows the logged-in user (avatar, name, e-mail); the menu header
 * says "Conectado como <name>" over the e-mail (a bare user name equal to a
 * workspace name looked like a duplicate workspace entry), then profile,
 * preferences, theme, language and sign out.
 */
export function NavUser({
  userEmail,
  userName,
}: {
  userEmail: string
  userName: string
}) {
  const { isMobile } = useSidebar()
  const { locale, t } = useI18n()
  const { open: openSettings } = useSettingsNavigation()
  const router = useRouter()
  // The theme lives in localStorage: read it after mount so the server and
  // the first client render agree.
  const [theme, setTheme] = useState<ThemePreference>("system")
  useEffect(() => setTheme(readThemePreference()), [])

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                aria-label={userName}
                className="aria-expanded:bg-muted"
                data-testid="user-menu"
                size="lg"
                tooltip={userName}
              />
            }
          >
            <Avatar>
              <AvatarFallback name={userName} />
            </Avatar>
            <div className="grid flex-1 text-left leading-tight">
              <span className="truncate font-medium">{userName}</span>
              <span className="truncate text-muted-foreground">
                {userEmail}
              </span>
            </div>
            <ChevronsUpDownIcon className="ml-auto" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-56"
            side={isMobile ? "bottom" : "right"}
            sideOffset={4}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="p-0 font-normal">
                <div className="flex items-center gap-2 px-1 py-1.5 text-left">
                  <Avatar>
                    <AvatarFallback name={userName} />
                  </Avatar>
                  <div className="grid min-w-0 flex-1 leading-tight">
                    <span className="truncate font-medium text-foreground">
                      {t("nav.signedInAs", { name: userName })}
                    </span>
                    <span className="truncate">{userEmail}</span>
                  </div>
                </div>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => void openSettings("profile")}>
                <UserIcon />
                {t("settings.nav.profile")}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => void openSettings("preferences")}
              >
                <SettingsIcon />
                {t("settings.nav.preferences")}
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <PaletteIcon />
                  {t("settings.theme")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    onValueChange={(value) => {
                      if (!isThemePreference(value)) return
                      setTheme(value)
                      setThemePreference(value)
                    }}
                    value={theme}
                  >
                    {themePreferences.map((value) => (
                      <DropdownMenuRadioItem key={value} value={value}>
                        {t(`theme.${value}`)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <LanguagesIcon />
                  {t("language.label")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    onValueChange={async (value) => {
                      if (!isLocale(value)) return
                      await setLocaleFn({ data: { locale: value } })
                      clearLocaleCache()
                      await router.invalidate({ sync: true })
                    }}
                    value={locale}
                  >
                    {locales.map((value) => (
                      <DropdownMenuRadioItem key={value} value={value}>
                        {localeLabel(value)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                void signOut().then(() => {
                  window.location.href = "/sign-in"
                })
              }}
            >
              <LogOutIcon />
              {t("nav.signOut")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
