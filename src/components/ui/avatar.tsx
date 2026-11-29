import * as React from "react"
import { Avatar as AvatarPrimitive } from "@base-ui/react/avatar"
import { cn } from "cn"
import {
  type AvatarColor,
  avatarColor,
  avatarTextTone,
  initials,
} from "@/lib/avatar"

/**
 * The preset's three sizes (`sm` 24px, `default` 32px, `lg` 40px) plus the
 * app's `xs` (16px) for dense rows and inline mentions.
 */
type AvatarSize = "xs" | "sm" | "default" | "lg"

function Avatar({
  className,
  size = "default",
  ...props
}: AvatarPrimitive.Root.Props & {
  size?: AvatarSize
}) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      data-size={size}
      className={cn(
        "group/avatar relative flex size-8 shrink-0 rounded-full select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken data-[size=lg]:size-10 data-[size=sm]:size-6 data-[size=xs]:size-4 dark:after:mix-blend-lighten",
        className
      )}
      {...props}
    />
  )
}

function AvatarImage({ className, ...props }: AvatarPrimitive.Image.Props) {
  return (
    <AvatarPrimitive.Image
      data-slot="avatar-image"
      className={cn(
        "aspect-square size-full rounded-full object-cover",
        className
      )}
      {...props}
    />
  )
}

const avatarTextClass: Record<"dark" | "light", string> = {
  dark: "text-foreground dark:text-background",
  // White-ish in both themes: the preset's `primary-foreground` is a cream
  // that reads below 4.5:1 on `avatar-indigo`.
  light: "text-background dark:text-foreground",
}

const avatarColorClass: Record<AvatarColor, string> = {
  amber: `bg-avatar-amber ${avatarTextClass[avatarTextTone.amber]}`,
  blue: `bg-avatar-blue ${avatarTextClass[avatarTextTone.blue]}`,
  cyan: `bg-avatar-cyan ${avatarTextClass[avatarTextTone.cyan]}`,
  gray: `bg-avatar-gray ${avatarTextClass[avatarTextTone.gray]}`,
  green: `bg-avatar-green ${avatarTextClass[avatarTextTone.green]}`,
  indigo: `bg-avatar-indigo ${avatarTextClass[avatarTextTone.indigo]}`,
  orange: `bg-avatar-orange ${avatarTextClass[avatarTextTone.orange]}`,
  pink: `bg-avatar-pink ${avatarTextClass[avatarTextTone.pink]}`,
  plum: `bg-avatar-plum ${avatarTextClass[avatarTextTone.plum]}`,
  red: `bg-avatar-red ${avatarTextClass[avatarTextTone.red]}`,
  teal: `bg-avatar-teal ${avatarTextClass[avatarTextTone.teal]}`,
  violet: `bg-avatar-violet ${avatarTextClass[avatarTextTone.violet]}`,
}

/**
 * Initials on a deterministic palette color. `<AvatarFallback name={…} />`
 * shows the initials of `name`, colored from `seed` (default `name`) or the
 * forced `color`; explicit children still win. Without `name`, `seed` or
 * `color` it keeps the muted look.
 */
function AvatarFallback({
  className,
  color,
  name,
  seed,
  children,
  ...props
}: AvatarPrimitive.Fallback.Props & {
  color?: AvatarColor
  name?: string
  seed?: string
}) {
  const key = seed ?? name
  const resolved = color ?? (key === undefined ? undefined : avatarColor(key))
  return (
    <AvatarPrimitive.Fallback
      data-slot="avatar-fallback"
      data-color={resolved}
      className={cn(
        "flex size-full items-center justify-center rounded-full bg-muted text-sm text-muted-foreground group-data-[size=sm]/avatar:text-xs group-data-[size=xs]/avatar:text-[9px]",
        resolved ? avatarColorClass[resolved] : undefined,
        className
      )}
      {...props}
    >
      {children !== undefined
        ? children
        : name === undefined
          ? undefined
          : initials(name)}
    </AvatarPrimitive.Fallback>
  )
}

function AvatarBadge({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="avatar-badge"
      className={cn(
        "absolute right-0 bottom-0 z-10 inline-flex items-center justify-center rounded-full bg-primary text-primary-foreground bg-blend-color ring-2 ring-background select-none",
        "group-data-[size=xs]/avatar:size-1.5 group-data-[size=xs]/avatar:[&>svg]:hidden",
        "group-data-[size=sm]/avatar:size-2 group-data-[size=sm]/avatar:[&>svg]:hidden",
        // The preset's 8px glyph is below the 16px icon size (CIN-100):
        // the 10–12px presence dot carries no glyph at any size (Cinzel
        // never passes one).
        "group-data-[size=default]/avatar:size-2.5 group-data-[size=default]/avatar:[&>svg]:hidden",
        "group-data-[size=lg]/avatar:size-3 group-data-[size=lg]/avatar:[&>svg]:hidden",
        className
      )}
      {...props}
    />
  )
}

function AvatarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group"
      className={cn(
        "group/avatar-group flex -space-x-2 *:data-[slot=avatar]:ring-2 *:data-[slot=avatar]:ring-background",
        className
      )}
      {...props}
    />
  )
}

function AvatarGroupCount({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group-count"
      className={cn(
        // CIN-100: the glyph is always the 16px icon; the count box keeps
        // the avatar-group size of its group.
        "relative flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs/relaxed text-muted-foreground ring-2 ring-background group-has-data-[size=lg]/avatar-group:size-10 group-has-data-[size=sm]/avatar-group:size-6 [&>svg]:size-4",
        className
      )}
      {...props}
    />
  )
}

export {
  Avatar,
  AvatarImage,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarBadge,
}
