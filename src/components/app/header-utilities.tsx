import { createContext, useContext } from "react"
import { IconButton } from "@/components/app/icon-button"
import { useI18n } from "@/lib/i18n/context"
import EditIcon from "~icons/tabler/edit"
import SearchIcon from "~icons/tabler/search"

interface HeaderUtilitiesActions {
  onNewIssue: () => void
  onOpenSearch: () => void
}

export const HeaderUtilitiesContext =
  createContext<HeaderUtilitiesActions | null>(null)

export function HeaderUtilities() {
  const actions = useContext(HeaderUtilitiesContext)
  const { t } = useI18n()
  if (!actions) return null
  return (
    <>
      <IconButton
        data-testid="header-search"
        label={t("nav.search")}
        onClick={actions.onOpenSearch}
        shortcut="⌘K"
        side="bottom"
      >
        <SearchIcon />
      </IconButton>
      <IconButton
        data-testid="header-new-issue"
        label={t("nav.newIssue")}
        onClick={actions.onNewIssue}
        shortcut="C"
        side="bottom"
      >
        <EditIcon />
      </IconButton>
    </>
  )
}
