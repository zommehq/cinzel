import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

const widths = ["w-1/3", "w-2/3", "w-1/2", "w-3/4"]

/**
 * Loading placeholder: skeleton lines for the eye and a polite status with
 * the translated `label` for screen readers.
 */
export function LoadingStatus({
  className,
  label,
  lines = 3,
}: {
  className?: string
  /** Translated loading text, read by screen readers only. */
  label: string
  lines?: number
}) {
  return (
    <div
      aria-live="polite"
      className={cn("flex flex-col gap-2", className)}
      data-slot="loading-status"
      role="status"
    >
      <span className="sr-only">{label}</span>
      {widths.slice(0, Math.min(lines, widths.length)).map((width) => (
        <Skeleton aria-hidden="true" className={cn("h-4", width)} key={width} />
      ))}
    </div>
  )
}
