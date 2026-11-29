import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import XIcon from "~icons/tabler/x"

import { cn } from "@/lib/utils"

/**
 * 24px metadata chip (`chip-24` in DESIGN.md): `control-xs` typography,
 * `rounded-3xl` except the `label` variant which is a pill. Icons inside are
 * 16px through the `svg` rule; pass `<ChipDot>` for the label color and
 * `<ChipLabel>` for text that must truncate.
 */
const chipVariants = cva(
  "inline-flex h-6 max-w-full shrink-0 items-center gap-1 rounded-3xl border border-transparent px-2 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/30 aria-disabled:pointer-events-none aria-disabled:opacity-40 data-[state=active]:bg-accent data-[state=active]:text-accent-foreground data-[state=active]:ring-1 data-[state=active]:ring-border [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        label: "rounded-full bg-muted/40 pr-2",
        project: "bg-muted/40",
        metric: "bg-transparent px-1 tabular-nums",
        filter: "bg-muted/40 has-data-[slot=chip-remove]:pr-0.5",
      },
      interactive: {
        true: "cursor-pointer hover:bg-muted hover:text-foreground",
        false: "",
      },
    },
    defaultVariants: {
      variant: "metric",
      interactive: false,
    },
  }
)

type ChipBaseProps = {
  /** `data-state="active"`: pressed or selected (an applied filter). */
  active?: boolean
  disabled?: boolean
} & VariantProps<typeof chipVariants> &
  Omit<React.ComponentProps<"span">, "onClick">

/**
 * A chip is either interactive itself (`as="button"`) or carries a remove
 * control; never both, because a `<button>` inside a `<button>` is invalid
 * HTML. A chip that needs two actions is a non-interactive wrapper with
 * sibling buttons.
 */
type ChipProps = ChipBaseProps &
  (
    | {
        as?: "span"
        /** Adds a 16px remove control after the content (`filter` chips). */
        onRemove: () => void
        /** Accessible name of the remove control, already translated. */
        removeLabel: string
        onClick?: never
      }
    | {
        /** Renders a `<button>` (hover state, focus ring, `onClick`). */
        as?: "button" | "span"
        onRemove?: never
        removeLabel?: never
        onClick?: React.MouseEventHandler<HTMLElement>
      }
  )

function Chip({
  active,
  as = "span",
  children,
  className,
  disabled,
  interactive,
  onRemove,
  onClick,
  removeLabel,
  variant,
  ...props
}: ChipProps) {
  const classes = cn(
    chipVariants({ interactive: interactive ?? as === "button", variant }),
    className
  )
  const state = active ? "active" : undefined
  if (as === "button") {
    return (
      <button
        data-slot="chip"
        data-state={state}
        aria-pressed={active ? true : undefined}
        aria-disabled={disabled ? true : undefined}
        className={classes}
        disabled={disabled}
        type="button"
        onClick={onClick}
        {...(props as React.ComponentProps<"button">)}
      >
        {children}
      </button>
    )
  }
  return (
    <span
      data-slot="chip"
      data-state={state}
      aria-disabled={disabled ? true : undefined}
      className={classes}
      {...props}
    >
      {children}
      {onRemove ? (
        <button
          aria-label={removeLabel}
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full outline-none hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring/30"
          data-slot="chip-remove"
          disabled={disabled}
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
        >
          <XIcon className="size-4" />
        </button>
      ) : null}
    </span>
  )
}

/** The 6px filled dot of a `label` chip; pass the `bg-label-*` class. */
function ChipDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("size-1.5 shrink-0 rounded-full bg-current", className)}
      data-slot="chip-dot"
    />
  )
}

/** Text that truncates inside the chip (`project` chips: `max-w-28`). */
function ChipLabel({
  children,
  className,
}: {
  children?: React.ReactNode
  className?: string
}) {
  return (
    <span
      className={cn("max-w-28 min-w-0 truncate", className)}
      data-slot="chip-label"
    >
      {children}
    </span>
  )
}

export { Chip, ChipDot, ChipLabel, chipVariants }
export type { ChipProps }
