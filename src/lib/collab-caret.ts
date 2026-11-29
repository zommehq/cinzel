import { type AvatarColor, avatarColor } from "./avatar"

type CollaborationCaretUser = Record<string, unknown>
export type CollaborationCaretName = (userId: string) => string | undefined

interface CollaborationCaretTokens {
  caret: string
  label: string
  selection: string
}

/**
 * The collaboration caret palette is deliberately closed over DESIGN.md's
 * avatar tokens. Awareness is remote input, so it must never become a class
 * name, CSS value or DOM markup.
 */
const CARET_TOKENS: Record<AvatarColor, CollaborationCaretTokens> = {
  amber: {
    caret: "border-avatar-amber",
    label: "bg-avatar-amber text-foreground dark:text-background",
    selection: "bg-avatar-amber/20",
  },
  blue: {
    caret: "border-avatar-blue",
    label: "bg-avatar-blue text-foreground dark:text-background",
    selection: "bg-avatar-blue/20",
  },
  cyan: {
    caret: "border-avatar-cyan",
    label: "bg-avatar-cyan text-foreground dark:text-background",
    selection: "bg-avatar-cyan/20",
  },
  gray: {
    caret: "border-avatar-gray",
    label: "bg-avatar-gray text-background dark:text-foreground",
    selection: "bg-avatar-gray/20",
  },
  green: {
    caret: "border-avatar-green",
    label: "bg-avatar-green text-foreground dark:text-background",
    selection: "bg-avatar-green/20",
  },
  indigo: {
    caret: "border-avatar-indigo",
    label: "bg-avatar-indigo text-background dark:text-foreground",
    selection: "bg-avatar-indigo/20",
  },
  orange: {
    caret: "border-avatar-orange",
    label: "bg-avatar-orange text-foreground dark:text-background",
    selection: "bg-avatar-orange/20",
  },
  pink: {
    caret: "border-avatar-pink",
    label: "bg-avatar-pink text-foreground dark:text-background",
    selection: "bg-avatar-pink/20",
  },
  plum: {
    caret: "border-avatar-plum",
    label: "bg-avatar-plum text-background dark:text-foreground",
    selection: "bg-avatar-plum/20",
  },
  red: {
    caret: "border-avatar-red",
    label: "bg-avatar-red text-foreground dark:text-background",
    selection: "bg-avatar-red/20",
  },
  teal: {
    caret: "border-avatar-teal",
    label: "bg-avatar-teal text-foreground dark:text-background",
    selection: "bg-avatar-teal/20",
  },
  violet: {
    caret: "border-avatar-violet",
    label: "bg-avatar-violet text-background dark:text-foreground",
    selection: "bg-avatar-violet/20",
  },
}

function tokenFor(user: CollaborationCaretUser): CollaborationCaretTokens {
  const id = typeof user.id === "string" ? user.id : ""
  return CARET_TOKENS[avatarColor(id)]
}

function userId(user: CollaborationCaretUser): string {
  return typeof user.id === "string" ? user.id : ""
}

/** Render one remote caret without trusting any remote style or markup. */
export function renderCollaborationCaret(
  user: CollaborationCaretUser,
  nameFor?: CollaborationCaretName,
): HTMLElement {
  const tokens = tokenFor(user)
  const caret = document.createElement("span")
  caret.className =
    "relative inline-block h-5 w-px border-l-2 align-text-bottom"
  caret.dataset.testid = "collab-caret"
  caret.classList.add(tokens.caret)

  const name = nameFor?.(userId(user))
  if (name !== undefined) {
    const label = document.createElement("span")
    label.className = `absolute bottom-full left-0 z-10 mb-1 whitespace-nowrap rounded-sm px-1 py-0.5 text-xs font-medium leading-none shadow-sm ${tokens.label}`
    label.dataset.slot = "collab-caret-label"
    label.textContent = name
    caret.appendChild(label)
  }

  return caret
}

/** Render a remote selection using only the same closed token palette. */
export function renderCollaborationSelection(user: CollaborationCaretUser): {
  class: string
  nodeName: string
} {
  return {
    class: `pointer-events-none rounded-sm ${tokenFor(user).selection}`,
    nodeName: "span",
  }
}
