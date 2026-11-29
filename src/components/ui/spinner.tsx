import { cn } from "cn"
import LoaderIcon from "~icons/tabler/loader"

/**
 * Spinning loader glyph. The preset shipped it with a hardcoded English
 * `aria-label`; callers pass a translated `aria-label`, or `aria-hidden`
 * when visible text already says what is loading.
 */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <LoaderIcon
      data-slot="spinner"
      role="status"
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  )
}

export { Spinner }
