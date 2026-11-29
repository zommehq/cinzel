import { badgeVariants } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import { cn } from "@/lib/utils"
import XIcon from "~icons/tabler/x"
import { type LabelColor, labelColorClass } from "./label-colors"

export {
  isLabelColor,
  type LabelColor,
  labelColorClass,
  labelColors,
  labelDotClass,
} from "./label-colors"

/**
 * 20px `badge` chip painted with the label's `label-*` token. `onRemove`
 * turns it into a removable chip with a 14px close control; the chip itself
 * is not a button, so rows can wrap it in their own link.
 */
export function LabelBadge({
  className,
  color,
  name,
  onRemove,
}: {
  className?: string
  color: LabelColor
  name: string
  /** Renders a 14px remove button inside the chip when present. */
  onRemove?: () => void
}) {
  const { t } = useI18n()
  return (
    <span
      className={cn(
        badgeVariants({ variant: "secondary" }),
        "max-w-40 gap-1 pr-2 has-data-[slot=label-remove]:pr-1",
        labelColorClass[color],
        className,
      )}
      data-color={color}
      data-slot="label-badge"
      title={name}
    >
      <span className="truncate">{name}</span>
      {onRemove ? (
        <Button
          aria-label={t("labels.remove", { name })}
          // The chip is 20px tall: the remove control stays 16px inside it.
          className="-mr-0.5 size-4 rounded-full hover:bg-foreground/10"
          data-slot="label-remove"
          size="icon-xs"
          type="button"
          variant="ghost"
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
        >
          <XIcon />
        </Button>
      ) : null}
    </span>
  )
}
