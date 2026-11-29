import type { ReactNode } from "react"
import type { ContextType } from "@/components/app/assistant-panel-state"
import CircleIcon from "~icons/tabler/circle"
import CompassIcon from "~icons/tabler/compass"
import FileTextIcon from "~icons/tabler/file-text"
import FolderIcon from "~icons/tabler/folder"

/**
 * Icon for a context type, used by the floating panel's header chip and by
 * the assistant's context picker. Kept in its own module so the panel
 * chrome (eager, `shared` chunk) can use it without pulling the AI client
 * in from the lazy chat surface.
 *
 * React port: the Solid version returned a render function (`() => Element`,
 * called as `contextIcon(type)()`); here it returns the element itself.
 */
export function contextIcon(type: ContextType): ReactNode {
  if (type === "project") return <FolderIcon className="size-4" />
  if (type === "issue") return <CircleIcon className="size-4" />
  if (type === "artifact") return <FileTextIcon className="size-4" />
  return <CompassIcon className="size-4" />
}
