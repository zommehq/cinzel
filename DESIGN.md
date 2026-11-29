---
version: beta
name: Cinzel
description: "shadcn base-mira preset b1tNnAT7w (mist neutrals, cyan accent, Noto Sans, small radius, compact 28px controls, Tabler icons) on the Cinzel app layout: sidebar-07 shell with a collapsible icon rail, flat content beside it, a full-width app footer, compact issue rows."
colors:
  primary: "oklch(0.52 0.105 223.128)"
  primary-foreground: "oklch(0.984 0.019 200.873)"
  secondary: "oklch(0.967 0.001 286.375)"
  secondary-foreground: "oklch(0.21 0.006 285.885)"
  background: "oklch(1 0 0)"
  foreground: "oklch(0.148 0.004 228.8)"
  card: "oklch(1 0 0)"
  card-foreground: "oklch(0.148 0.004 228.8)"
  popover: "oklch(1 0 0)"
  popover-foreground: "oklch(0.148 0.004 228.8)"
  muted: "oklch(0.963 0.002 197.1)"
  muted-foreground: "oklch(0.56 0.021 213.5)"
  accent: "oklch(0.963 0.002 197.1)"
  accent-foreground: "oklch(0.218 0.008 223.9)"
  border: "oklch(0.925 0.005 214.3)"
  input: "oklch(0.925 0.005 214.3)"
  ring: "oklch(0.723 0.014 214.4)"
  destructive: "oklch(0.577 0.245 27.325)"
  chart-1: "oklch(0.865 0.127 207.078)"
  chart-2: "oklch(0.715 0.143 215.221)"
  chart-3: "oklch(0.609 0.126 221.723)"
  chart-4: "oklch(0.52 0.105 223.128)"
  chart-5: "oklch(0.45 0.085 224.283)"
  sidebar: "oklch(0.987 0.002 197.1)"
  sidebar-foreground: "oklch(0.148 0.004 228.8)"
  sidebar-primary: "oklch(0.609 0.126 221.723)"
  sidebar-primary-foreground: "oklch(0.984 0.019 200.873)"
  sidebar-accent: "oklch(0.963 0.002 197.1)"
  sidebar-accent-foreground: "oklch(0.218 0.008 223.9)"
  sidebar-border: "oklch(0.925 0.005 214.3)"
  sidebar-ring: "oklch(0.723 0.014 214.4)"
  status-neutral: "oklch(0.6 0.03 107)"
  status-progress: "oklch(0.64 0.17 62)"
  status-done: "oklch(0.55 0.145 148)"
  priority-urgent: "oklch(0.577 0.245 27.325)"
  priority-high: "oklch(0.62 0.2 48)"
  priority-medium: "oklch(0.63 0.15 85)"
  priority-low: "oklch(0.48 0.035 107)"
  priority-none: "oklch(0.63 0.02 107)"
  label-gray: "#5E6170"
  label-red: "#B91C1C"
  label-orange: "#9A3412"
  label-yellow: "#854D0E"
  label-green: "#166534"
  label-blue: "#1D4ED8"
  label-purple: "#6D28D9"
  label-pink: "#9D174D"
  avatar-red: "#E5484D"
  avatar-orange: "#F76B15"
  avatar-amber: "#E5A000"
  avatar-green: "#30A46C"
  avatar-teal: "#12A594"
  avatar-cyan: "#00A2C7"
  avatar-blue: "#0090FF"
  avatar-indigo: "#5E6AD2"
  avatar-violet: "#8E4EC6"
  avatar-plum: "#AB4ABA"
  avatar-pink: "#E54666"
  avatar-gray: "#687076"
typography:
  headline:
    fontFamily: Noto Sans Variable
    fontSize: 24px
    fontWeight: 600
    lineHeight: 1.33
  title-lg:
    fontFamily: Noto Sans Variable
    fontSize: 18px
    fontWeight: 500
    lineHeight: 1.4
  title:
    fontFamily: Noto Sans Variable
    fontSize: 16px
    fontWeight: 500
    lineHeight: 1.4
  body:
    fontFamily: Noto Sans Variable
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.43
  control:
    fontFamily: Noto Sans Variable
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.625
  body-sm:
    fontFamily: Noto Sans Variable
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.625
  control-2xs:
    fontFamily: Noto Sans Variable
    fontSize: 10px
    fontWeight: 500
    lineHeight: 1.43
  avatar-xs:
    fontFamily: Noto Sans Variable
    fontSize: 9px
    fontWeight: 400
    lineHeight: 1
  avatar-sm:
    fontFamily: Noto Sans Variable
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1
  avatar-md:
    fontFamily: Noto Sans Variable
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1
elevation:
  card: "0 1px 2px 0 rgba(0, 0, 0, 0.05), 0 1px 3px 0 rgba(0, 0, 0, 0.03)"
rounded:
  sm: 0.27rem
  md: 0.36rem
  lg: 0.45rem
  xl: 0.63rem
  2xl: 0.81rem
  3xl: 0.99rem
  4xl: 1.17rem
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  gutter: 16px
  content: 1200px
  sidebar: 220px
  sidebar-rail: 48px
components:
  icon:
    size: 16px
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 28px
    padding: 8px
  button-outline:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 28px
    padding: 8px
  button-secondary:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.secondary-foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 28px
    padding: 8px
  button-destructive:
    backgroundColor: "{colors.background}"
    textColor: "{colors.destructive}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 28px
    padding: 8px
  button-xs:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.sm}"
    height: 20px
    padding: 8px
  button-sm:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 24px
    padding: 8px
  button-lg:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 32px
    padding: 10px
  icon-button:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
    size: 28px
  icon-button-xs:
    rounded: "{rounded.sm}"
    size: 20px
  icon-button-sm:
    rounded: "{rounded.md}"
    size: 24px
  icon-button-lg:
    rounded: "{rounded.md}"
    size: 32px
  input:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 28px
    padding: 8px
  input-sm:
    rounded: "{rounded.md}"
    height: 24px
  textarea:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: 8px
  checkbox:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    size: 16px
  radio:
    rounded: "{rounded.full}"
    size: 16px
  kbd:
    backgroundColor: "{colors.muted}"
    typography: "{typography.control-2xs}"
    height: 20px
    padding: 4px
  tabs-list:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.lg}"
    height: 32px
    padding: 3px
  header-48:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.body}"
    height: 48px
    padding: 12px
  app-footer:
    backgroundColor: "{colors.sidebar}"
    textColor: "{colors.sidebar-foreground}"
    height: 40px
    padding: 8px
  mention-chip:
    backgroundColor: "{colors.card}"
    textColor: "{colors.primary}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: 4px
  chip-24:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.3xl}"
    height: 24px
    padding: 8px
  avatar-16:
    typography: "{typography.avatar-xs}"
    rounded: "{rounded.full}"
    size: 16px
  avatar-24:
    typography: "{typography.avatar-sm}"
    rounded: "{rounded.full}"
    size: 24px
  avatar-32:
    typography: "{typography.avatar-md}"
    rounded: "{rounded.full}"
    size: 32px
  avatar-40:
    typography: "{typography.avatar-md}"
    rounded: "{rounded.full}"
    size: 40px
  progress-ring-16:
    backgroundColor: "{colors.status-progress}"
    size: 16px
  avatar-color-red:
    backgroundColor: "{colors.avatar-red}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-orange:
    backgroundColor: "{colors.avatar-orange}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-amber:
    backgroundColor: "{colors.avatar-amber}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-green:
    backgroundColor: "{colors.avatar-green}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-teal:
    backgroundColor: "{colors.avatar-teal}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-cyan:
    backgroundColor: "{colors.avatar-cyan}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-blue:
    backgroundColor: "{colors.avatar-blue}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-indigo:
    backgroundColor: "{colors.avatar-indigo}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-violet:
    backgroundColor: "{colors.avatar-violet}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-plum:
    backgroundColor: "{colors.avatar-plum}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-pink:
    backgroundColor: "{colors.avatar-pink}"
    rounded: "{rounded.full}"
    size: 20px
  avatar-color-gray:
    backgroundColor: "{colors.avatar-gray}"
    rounded: "{rounded.full}"
    size: 20px
  input-border:
    backgroundColor: "{colors.input}"
    height: 1px
    width: 100%
  divider:
    backgroundColor: "{colors.border}"
    height: 1px
    width: 100%
  focus-ring:
    backgroundColor: "{colors.ring}"
    height: 2px
    width: 100%
  sidebar-frame:
    backgroundColor: "{colors.sidebar}"
    textColor: "{colors.sidebar-foreground}"
    width: 220px
  sidebar-rail:
    backgroundColor: "{colors.sidebar}"
    width: 48px
  sidebar-hairline:
    backgroundColor: "{colors.sidebar-border}"
    height: 1px
    width: 100%
  sidebar-focus-ring:
    backgroundColor: "{colors.sidebar-ring}"
    height: 2px
    width: 100%
  list-row:
    backgroundColor: "{colors.background}"
    textColor: "{colors.foreground}"
    typography: "{typography.body}"
    height: 40px
    padding: 12px
  list-row-hover:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.foreground}"
    typography: "{typography.body}"
    height: 40px
    padding: 12px
  badge:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  group-header:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.foreground}"
    typography: "{typography.control}"
    height: 36px
    padding: 12px
  list-title:
    textColor: "{colors.foreground}"
    typography: "{typography.body}"
  list-meta:
    textColor: "{colors.muted-foreground}"
    typography: "{typography.body-sm}"
  status-todo:
    backgroundColor: "{colors.status-neutral}"
    size: 16px
  status-in-progress:
    backgroundColor: "{colors.status-progress}"
    size: 16px
  status-done:
    backgroundColor: "{colors.status-done}"
    size: 16px
  priority-urgent:
    backgroundColor: "{colors.priority-urgent}"
    size: 16px
  priority-high:
    backgroundColor: "{colors.priority-high}"
    size: 16px
  priority-medium:
    backgroundColor: "{colors.priority-medium}"
    size: 16px
  priority-low:
    backgroundColor: "{colors.priority-low}"
    size: 16px
  priority-none:
    backgroundColor: "{colors.priority-none}"
    size: 16px
  label-chip-gray:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-gray}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-red:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-red}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-orange:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-orange}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-yellow:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-yellow}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-green:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-green}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-blue:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-blue}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-purple:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-purple}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  label-chip-pink:
    backgroundColor: "{colors.card}"
    textColor: "{colors.label-pink}"
    typography: "{typography.control-2xs}"
    rounded: "{rounded.full}"
    height: 20px
    padding: 8px
  card:
    backgroundColor: "{colors.card}"
    textColor: "{colors.card-foreground}"
    rounded: "{rounded.lg}"
    padding: 16px
  popover:
    backgroundColor: "{colors.popover}"
    textColor: "{colors.popover-foreground}"
    rounded: "{rounded.lg}"
    padding: 10px
  dialog:
    backgroundColor: "{colors.popover}"
    textColor: "{colors.popover-foreground}"
    rounded: "{rounded.xl}"
    padding: 16px
  menu:
    backgroundColor: "{colors.popover}"
    textColor: "{colors.popover-foreground}"
    rounded: "{rounded.lg}"
    padding: 4px
  menu-item-active:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: 28px
    padding: 8px
  nav-item-active:
    backgroundColor: "{colors.sidebar-accent}"
    textColor: "{colors.sidebar-accent-foreground}"
    typography: "{typography.control}"
    height: 32px
    padding: 8px
  nav-item-sm:
    height: 28px
  nav-item-lg:
    height: 48px
  empty-media:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
    size: 32px
  sidebar-primary-mark:
    backgroundColor: "{colors.sidebar-primary}"
    rounded: "{rounded.lg}"
    size: 32px
  sidebar-primary-icon:
    textColor: "{colors.sidebar-primary-foreground}"
    size: 16px
  chart-series-1:
    backgroundColor: "{colors.chart-1}"
  chart-series-2:
    backgroundColor: "{colors.chart-2}"
  chart-series-3:
    backgroundColor: "{colors.chart-3}"
  chart-series-4:
    backgroundColor: "{colors.chart-4}"
  chart-series-5:
    backgroundColor: "{colors.chart-5}"
---

# Cinzel visual system

This file is the visual contract of Cinzel. The YAML above is the machine
source of truth; `bun run lint:design` checks the file against the DESIGN.md
spec, checks that `src/styles.css` declares exactly these tokens, and scans
`src/` for code that bypasses them. Change a token here first, then in the
CSS, then in the code.

## Overview

Cinzel is a project manager for software teams where humans and AI agents
operate on the same records. Its look is the shadcn preset `b1tNnAT7w`
(`components.json`: style `base-mira`, base color `mist`, theme `cyan`,
Tabler icons, Noto Sans, small radius, default menus with subtle accent),
applied in full: cool mist neutrals, one cyan accent, compact controls
(28px default, 12px text), small radii and hairline rings instead of heavy
shadows. The operator's rule is to use the preset: take its components and
defaults as they ship, with no override that the preset does not need. The
preset replaced `b6tOwBz04` (base-luma, olive, orange, Lucide, Inter) on
2026-10-16; that one had replaced the Linear-derived look on 2026-10-15.

The layout is shadcn sidebar-07: `Sidebar collapsible="icon"` in the default
variant, a 220px sidebar that collapses to a 48px icon rail, and the content
flat beside it (`SidebarInset`, no inset panel, no rounded canvas). The
sidebar header holds the workspace switcher with search and new issue under
it; the footer holds the user menu; both switcher and user menu are
`SidebarMenuButton size="lg"` (48px) with two text lines. Each page header
starts with the `SidebarTrigger` and a vertical separator before the
breadcrumb. A fixed 40px app footer spans the whole width under the sidebar
and the content and holds the favorites bar from its left edge; the
assistant chip is a page favorite (the first by default), visible only while
favorited, and navigates to `/assistant`. Only the ✨ in each page header opens
the assistant panel; the same button closes it, as do Escape with focus inside
and the mobile back button. `/assistant` has no ✨. Record pages pass their
context, and general pages use the workspace's context (`none`). The panel
opens at the bottom right, above the footer. Settings is a
modal over the current page (`?settings=<section>`, sidebar-13 layout: nav on
the left, breadcrumb header and the section's own scroll on the right), not
a separate area. Density follows the preset: 12px control text, 28px menu
items and controls, 32px sidebar rows, 40px list rows, 48px page headers.

When rules compete, resolve them in this order:

1. Data integrity: never hide, truncate or reorder record data for looks.
2. Accessibility: WCAG AA contrast, visible focus, comfortable hit targets.
3. Token contract: every color, size, radius and font size comes from this
   file. A missing token is added here before it is used.
4. Preset reference: when the contract is silent, match what the shadcn
   `base-mira` component ships (`bunx shadcn@latest add <name>` with this
   `components.json`).
5. Local refinement: only after the four above are satisfied.

## Colors

The preset's colors are `oklch()` values and are kept as such in this file
and in `src/styles.css`; the lint compares both sides as sRGB.

One accent, `primary` (cyan), for the single most important action on a
surface, selection and links. Everything else is the mist neutral ramp:
`background`, `card` and `popover` are white, `muted` and `accent` are the
faint cool gray of hover rows and menus, `sidebar` is the near-white frame,
`border` and `input` the hairline. Text is `foreground` (near-black) for
content and `muted-foreground` for metadata; `secondary` is the preset's
zinc fill for secondary buttons. `ring` is a mid cool gray, used at 30–50%
for focus rings. `chart-1`…`chart-5` are the cyan chart ramp;
`sidebar-primary` / `sidebar-primary-foreground` are the preset's sidebar
accent pair (unused by Cinzel today). The pair may fill an icon tile
(`sidebar-primary-mark` with a `sidebar-primary-icon` glyph, the 3:1
non-text minimum) but never carry text.

`status-*` and `priority-*` are semantic colors owned by the domain: status
circles and priority bars must use them through the `stroke-*`, `fill-*` and
`bg-*` utilities generated from `src/styles.css`. Hex literals in components
are forbidden. They are `oklch()` values calibrated on 2026-10-15 and kept
unchanged by this preset: the neutral ones (`status-neutral`,
`priority-low`, `priority-none`) are low-chroma grays, the warm ones are
`status-progress` amber, `priority-high` orange, `priority-medium`
yellow-amber and `priority-urgent` the preset's `destructive` red, and
`status-done` is green. Every value keeps at least 3:1 against `background`
and `muted` in its theme, the non-text minimum for icons; the dark set uses
lighter values of the same hues. Each status and each priority stays
distinct from its siblings (oklab distance ≥ 0.1).

`label-*` are the eight named colors a workspace label can take (`gray`,
`red`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink`). One token per
color: the label chip (the preset badge, `secondary` variant) paints its
text with the saturated value and its fill with the same token at 15%
opacity (`bg-label-red/15 text-label-red`), so the `label-chip-*` rows in
the component table check the text against the white card, the worst case
for that soft fill. Light values are dark enough to keep WCAG AA on the
tint; dark values are the light counterparts of the same hues.

`mention-chip` is an `@` mention of a member inside Markdown: the
read view (`MentionChip` in `markdown.tsx`), the rich editor's mention node
and nothing else. It is inline text, not a control and not a link: no
height, the surrounding text size, `font-medium`, `text-primary` on
`bg-primary/10` (the row checks the text against the white card, the worst
case for that soft fill, like `label-chip-*`), `rounded-sm` and `px-1`.
The editor's `@` member list reuses the preset popover and command-item
classes (`bg-popover`, `ring-foreground/10`, `rounded-md` rows with
`bg-muted` on the active one).

`avatar-*` are the twelve deterministic colors a person or team avatar can
take (`red`, `orange`, `amber`, `green`, `teal`, `cyan`, `blue`, `indigo`,
`violet`, `plum`, `pink`, `gray`). The hue is picked by hashing the record
id, never by the user, and is the same in both themes. The
`avatar-color-*` components carry the fill only: the avatar primitive picks
the initials color per hue (white on `indigo`, `violet`, `plum` and `gray`,
`foreground` on the bright ones; `src/lib/avatar.ts`).

The semantic families (`status-*`, `priority-*`, `label-*`, `avatar-*`) and
`elevation.card` predate the preset and are kept unchanged because the app
screens use them.

Dark theme is a second value set for the same token names, declared in the
`.dark` block of `src/styles.css`; the spec has no mode concept yet, so the
lint checks name parity across modes and value parity for light only.

Documented exception: `muted-foreground` carries 10–12px metadata on
`background` and `muted` (kbd, shortcuts, helper lines); it is the preset's
own metadata color.

## Typography

Noto Sans Variable everywhere (`--font-sans`,
`@fontsource-variable/noto-sans`; `--font-heading` is the same family), on
the Tailwind scale the preset uses, with the default tracking:

- `body` (14px, `text-sm`) is the size the `body` element applies, the text
  of rows, property values and descriptions, and of inputs below `md`.
- `control` (12px medium, `text-xs/relaxed`) is the preset's control text:
  buttons, inputs and textareas from `md` up, selects, menu and command
  items, tabs, sidebar rows and chips.
- `body-sm` (12px, `text-xs/relaxed`) is the preset's surface text (cards,
  dialogs, sheets, popovers, items, empty states, tab panels) and metadata
  (timestamps, counts, helper lines).
- `control-2xs` (10px medium, `text-[0.625rem]`) is the preset's smallest
  text: the `xs` button, badges and label chips, kbd, menu and command
  shortcuts, input-group kbd and message header/footer labels.
- `title` (16px, `text-base`, medium) is the section heading on detail
  pages; the preset's own card, dialog and sheet titles are `text-sm`
  medium (`font-heading`).
- `title-lg` (18px, `text-lg`) is the page title on detail pages (issue,
  project, document; semibold, `tracking-tight`) and the empty-state title
  on full pages: one step above Mira's 12px controls.
- `headline` (24px, `text-2xl`, semibold, `tracking-tight`) is reserved for
  a larger heading; no app page uses it under Mira.

A property label and its value share `body`; a heading is one step up
(`title`). No font size outside this file: Tailwind arbitrary `text-[…]`
values must match one of the `fontSize` tokens above or the lint fails.

`avatar-xs` (9px), `avatar-sm` (12px) and `avatar-md` (14px) are the
initials inside the avatar sizes (16, 24 and 32/40px), regular weight,
line-height 1. They are in the scale only for that use.

## Layout

The sidebar is 220px by default (`spacing.sidebar`; resizable from 200 to
400px and persisted as `sidebar.width`) and collapses to the 48px icon rail
(`spacing.sidebar-rail`, `sidebar.collapsed`). It ends above the 40px app
footer, which spans the whole width at the bottom of the viewport. The
content sits flat beside the sidebar (sidebar-07, default variant): no
inset panel, no rounded canvas, no frame color around it. Content is fluid
up to 1200px (`spacing.content`) with a 16px gutter. Use the `spacing`
scale for gaps and padding. Broad layout containers have no border and no
padding of their own (BR-VIS-001); hierarchy comes from the grid, section
spacing and typography. Detail pages combine larger block spacing
(`space-y-6` or more) with separators between metadata, body, artifacts,
activity and side panels (BR-VIS-008).

Long lists render through `VirtualList` (`src/components/app/virtual-list.tsx`,
TanStack Virtual) against the shell's scroll viewport or a list's own
scroller (a board column, the inbox pane). Lists of up to 50 rows render
every row, so find-in-page and tests see them all; longer lists mount the
visible window plus an overscan, with every row rendered on the server.

Operator indications (2026-10-04):

- The issue detail page keeps a uniform 16px (`spacing.gutter`) padding on
  its content and properties columns at every breakpoint — the same
  effective indent the sidebar nav text carries (`nav px-2` + item `px-2`).
  No 24/32px desktop overrides.
- The cycles empty state is centered horizontally and vertically in the
  space available below the page header.

Operator indication (2026-10-06, Intake):

- The Intake empty state is centered horizontally and vertically in the
  space available below its page header. Preserve the empty-state action
  and the populated queue layout. Reference capture
  `e5c1c26c-c7d7-41c0-8ffa-a5724ed4b632`, pin
  `7ee3c3cd-4f68-4279-a754-87ab03cca814`.

Operator indication (2026-10-05, assistant prompt reference):

- The shared assistant composer, in the floating panel and full page, uses
  one `bg-muted` surface with an input hairline and `rounded-lg`
  corners. Its textarea is transparent, with no separate border or ring;
  keyboard focus is visible on the shared surface. Text sits above an
  action row with a ghost microphone at the left and primary send at the
  right, both 28px circular controls with 16px icons. Preserve dictation
  and stop-response states. Reference capture
  `e1b0aaa4-7cdb-44b5-abb7-e80c2530f2fa`, pin
  `627d0501-d633-4f6b-adfd-bcda54dbd6e7`.

The assistant's conversation uses the shadcn AI components in
`src/components/ui/` (`message`, `message-scroller`, `trace`, `bubble`,
`code-block`) as they ship for this preset.

## Elevation & Depth

Depth is flat, as Mira ships it: floating surfaces are drawn by a hairline
ring (`ring-1 ring-foreground/10`) more than by shadow. Menus, selects and
popovers add `shadow-md`; sheets `shadow-lg`; cards and dialogs carry the
ring only. Dialogs, alert dialogs and sheets sit over a `bg-black/80`
backdrop with `backdrop-blur-xs` where supported. The sidebar's `outline`
menu button draws its border as a token shadow
(`shadow-[0_0_0_1px_var(--sidebar-border)]`). Board cards use the
`elevation.card` token (`shadow-card`): two soft layers in light
(`0 1px 2px 0 rgba(0,0,0,.05)` and `0 1px 3px 0 rgba(0,0,0,.03)`) and, in
dark, a deeper drop plus a 1px white ring at 5%. `elevation` is the custom
shadow scale of this file: `src/styles.css` declares each entry as
`--elevation-<name>` in `:root` and `.dark` and maps it to `--shadow-<name>`
in `@theme`. Arbitrary `shadow-[…]` values fail the lint unless their only
color is a token. Typography carries no `letterSpacing`, so `@theme`
declares no `--tracking-<name>`. No decorative glows, gradients or blurred
blobs inside the product chrome.

## Shapes

The radius scale is the preset's, multiplied from `--radius` (0.45rem,
7.2px, the `small` radius) in `@theme`: `sm` 0.27rem (4.32px), `md` 0.36rem
(5.76px), `lg` 0.45rem (7.2px), `xl` 0.63rem (10.08px), `2xl` 0.81rem,
`3xl` 0.99rem, `4xl` 1.17rem, plus `full`. Buttons, inputs, selects,
textareas, menu and command items, tabs triggers and skeletons are
`rounded-md`; the `xs` button, tooltips and the item image are `rounded-sm`;
menus, select popups, popovers, cards and the tabs list `rounded-lg`;
dialogs, alert dialogs, the command surface and empty states `rounded-xl`;
badges, label chips, avatars and status circles `rounded-full`. Cinzel's
own `chip` keeps `rounded-3xl`. Sidebar menu buttons use the preset's
`rounded-[calc(var(--radius-sm)+2px)]`, and kbd uses Tailwind's built-in
`rounded-xs` (2px), which `@theme` does not redeclare. The values off the
scale are the preset's checkbox corner (4px) and the tooltip arrow and
switch thumb corners (2px), allowed by a
`design-lint: allow arbitrary-radius — <reason>` comment on their lines.

## Components

Control heights come from the `components` table and are expressed with the
Tailwind scale, never with arbitrary values:

| Component                                              | Height | Tailwind          |
| ------------------------------------------------------ | ------ | ----------------- |
| `icon`, `status-*`, `priority-*`, `avatar-16`, `progress-ring-16`, `checkbox`, `radio` | 16px | `size-4` |
| `button-xs`, `icon-button-xs`, `badge`, `label-chip-*`, `kbd`, `avatar-color-*` | 20px | `h-5` / `size-5` |
| `button-sm`, `icon-button-sm`, `input-sm`, `chip-24`, `avatar-24` | 24px | `h-6` / `size-6` |
| `button-*`, `icon-button`, `input`, `menu-item-active`, `nav-item-sm` | 28px | `h-7` / `size-7` / `min-h-7` |
| `button-lg`, `icon-button-lg`, `tabs-list`, `nav-item-active`, `empty-media`, `avatar-32` | 32px | `h-8` / `size-8` |
| `group-header`                                         | 36px   | `h-9`             |
| `list-row`, `app-footer`, `avatar-40`                  | 40px   | `h-10` / `size-10` |
| `header-48`, `nav-item-lg` (workspace switcher, user menu) | 48px | `min-h-12` / `h-12` |

Buttons are the preset's: `default` (`primary`), `outline`, `secondary`,
`ghost`, `destructive` (a `destructive` tint with `destructive` text) and
`link`, in sizes `xs`, `sm`, `default`, `lg` and the matching `icon-*`.
Inputs, selects and textareas are bordered `bg-input/20` fields
(`border-input`, `bg-input/30` in dark) with a 2px focus ring
(`ring-ring/30`). Menus are `rounded-lg` popups with 4px padding and 28px,
12px `rounded-md` items; hand-written menu rows in Cinzel (display options,
board column menu) copy that item: `min-h-7`, `rounded-md`, `px-2`,
`text-xs/relaxed`. A button that opens a popup (an icon button that
triggers a popover or menu, a text trigger such as the board's "Exibição"
or "+ Adicionar relação", a value picker, whose status and priority icons
keep their own colors, and the page's ✨, which opens the assistant
panel) shows the open state while its popup is
open: `primary` at 10% as background and `primary` text
(`bg-primary/10 text-primary`, `POPUP_OPEN_CLASS` in
`src/components/app/icon-button.tsx`), keyed on `aria-expanded="true"`
(never on `data-popup-open`, which the tooltip trigger also carries on
hover); it wins over the ghost hover. `header-48` is the page header (sidebar trigger,
separator, breadcrumb, filters, display options): 48px, `body`, 12px
horizontal padding, hairline below; it fits any preset button. The header
block (bar plus its optional tabs row) is sticky at the top of the content
scroller on an opaque `background`, so the content scrolls under it. The
assistant panel sits at the bottom right, 16px from the viewport's right
edge and 10px above the app footer; it narrows
(down to 320px) rather than cover the sidebar. `list-row`
is the 40px issue, project and view row; `group-header` the 36px group
header above it. `chip-24` is Cinzel's metadata chip in rows and cards:
24px, `control`, `rounded-3xl`, 8px horizontal padding. Toolbars use one
button size per toolbar. `progress-ring-16` is the 16px SVG ring for
milestone and cycle completion, stroked with `status-*` tokens. Avatars are
circles at 16 (`xs`, Cinzel's dense rows), 24 (`sm`), 32 (`default`) and
40px (`lg`) with the matching `avatar-*` typography and an
`avatar-color-*` fill. The kbd is a `muted` tile with `control-2xs`
`muted-foreground` text.

Icons are Tabler, imported through `unplugin-icons`
(`import XIcon from "~icons/tabler/x"`). Every icon renders at exactly
16px (`icon`, `size-4`), the size the sidebar gives its icons: in the page
header, the workspace and user menus, the issue filter menus, the app
footer and in every preset control, from the `xs` button and the badge to
the `lg` button and the menu items (operator decision, 2026-11-03;
the preset's glyph sizes no longer apply). Since the 2026-11-03 icon round 3 the size
holds **by construction**: the `unplugin-icons` customizer
(`icon-plugin-options.ts`, imported by `vite.config.node.ts` — which
`vite.config.edger.ts` reuses — and by `vitest.config.ts`) compiles every
icon with `width`/`height` of 16, so an icon with no size class renders at
16px without any class. That 16 is a default: a `size-*` class, a
`width`/`height` prop and an import query such as `?width=40` all beat it,
and that is what the lint guards. The preset components size their glyphs
themselves (`[&_svg:not([class*='size-'])]:size-4`), so a call site passes
the icon unsized or at `size-4`. An explicit icon size different from 16px —
above or below, as `size-N`, `w-N`, `h-N`, their `min-`/`max-` forms, the
`-[Npx]`, `-[Nrem]` and `-[Nem]` forms, with variant prefixes, in a branch of
a conditional `className`, as a `width`/`height` prop or as a `style` size —
fails the lint anywhere in `src/`, with the line where the size sits. A prop
or `style` value that is not a literal 16 fails too, and so does any query on
a Tabler module other than `?raw`. The lint reads each file through the
TypeScript parser and sees the icons by the names the file really imports
from `~icons/tabler/*`, not by a name pattern, so `IconButton`, `TraceIcon`
and the hand-drawn `StatusIcon` and `PriorityIcon` are out of the rule without
a name list, and so is a name in a comment or a string; the other hand-drawn
SVGs (progress ring and sparkline, project timeline, cycle burn-up, auth mark)
use their own view-boxes. The `[&_svg…]:size-N` line rule keeps its own pass,
in `.ts` files too, covering `w-N`, `h-N`, the `min-`/`max-` forms, variants
and arbitrary values on a selector that targets the svg (`has-[svg]:size-5`
sizes the parent and stays out). What stays outside the lint (the plugin and the e2e
cover it): a local alias such as `const GroupIcon = PlusIcon` or an
`import * as`, which are not bindings of an icon; a `{...props}` spread, a
class or a `style` object held in a variable and the dynamic part of a
`className` template (`size-${n}`), which cannot be resolved statically; and
non-numeric values (`w-full`, `h-auto`). The lint does not resolve scopes
either: a parameter named like an imported icon counts as that icon, which
errs on the strict side and goes away by renaming it. The
editor's "/" menu imports its icons with `?raw` and drops `width`/`height`
itself, sizing them by CSS (`src/styles.css`, `rich-editor-slash-icon`).
Status circles and priority bars are 16px components colored with the
semantic tokens.

Primitives live in `src/components/ui/*` as shadcn components on Base UI
(plus diceui where it has the piece) with
`class-variance-authority` variants; the sidebar group reads
`sidebar-foreground`, `sidebar-accent-foreground`, `sidebar-border` and
`sidebar-ring`, which mirror their non-sidebar twins. Take a component's
classes as the preset ships them and keep Cinzel's behavior on top (props,
`data-slot`, i18n, guards); fix a variant once rather than patching call
sites; when a size is missing, add the component here, then the variant.

## Do's and Don'ts

- Do take every color, size, radius and font size from this file; add the
  token here and in `src/styles.css` in the same change when one is missing.
- Don't write hex literals, `bg-[#…]`, `shadow-[…]` with literal colors,
  `h-[27px]`, `size-[13px]` or `text-[13px]` in `src/`. The lint fails on
  them.
- Do leave icons unsized inside preset controls and in app code (the
  `unplugin-icons` customizer gives them 16px by construction) and use
  `size-4` for an explicit icon; an explicit icon size must be exactly
  `size-4` — the lint fails on any other size, above or below, as `size-N`,
  `w-N`, `h-N` or `-[Npx]`, with variants and in each branch of a
  conditional `className`.
- Don't resize preset components at call sites (`h-9`, `text-sm` on a
  button, `text-[13px]`): use the component's own size variant.
- Do use `primary` once per surface for the main action. Secondary
  text actions use `outline`; `ghost` is reserved for icon-only buttons
  (operator indication, 2026-10-04).
- Don't put borders or padding on broad layout containers (BR-VIS-001,
  BR-VIS-006); reserve them for inputs, rows with their own frame, badges,
  alerts and metric cards (BR-VIS-002, BR-VIS-003).
- Do use vertical padding only on borderless list rows so content aligns with
  the section title (BR-VIS-004); clickable framed rows may pad on both axes
  (BR-VIS-005).
- Do separate stacked sections with a hairline when spacing alone leaves the
  transition ambiguous (BR-VIS-007).
- Do keep active navigation as a gray `sidebar-accent` fill with `foreground`
  text, never a solid `primary` block (BR-VIS-009).
- Don't reintroduce the inset panel: the content sits flat beside the
  sidebar and both stop above the app footer (sidebar-07; supersedes the
  inset rule of BR-VIS-010).
- Do take all copy, including `aria-label` and `placeholder`, from the i18n
  catalogs; a visible message key is a defect.
- Do keep focus visible with the `ring` token on every interactive element.

The BR-VIS identifiers are stable references used by the composition rules
above; the detailed rules behind them predate the public export of this
repository, so the identifiers are kept for compatibility rather than
redefined here.
