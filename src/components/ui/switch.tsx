import { Switch as SwitchPrimitive } from "@base-ui/react/switch"
import { cn } from "cn"

// The operator's switch (from apigate): a square track and thumb, primary
// when on. It is the component default, so call sites pass no classes.
function Switch({
  className,
  size = "default",
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "sm" | "default"
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 items-center rounded-sm border outline-none transition-all after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 data-[size=default]:h-4.5 data-[size=sm]:h-3.5 data-[size=default]:w-8.25 data-[size=sm]:w-6.25 data-disabled:cursor-not-allowed data-checked:border-primary data-unchecked:border-input/50 data-checked:bg-primary data-unchecked:bg-input data-disabled:opacity-50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        // design-lint: allow arbitrary-radius — preset b1tNnAT7w (Mira) default: switch thumb corner is 2px
        className="pointer-events-none block rounded-[2px] bg-background ring-0 transition-transform data-checked:translate-x-[calc(100%+2px)] data-unchecked:translate-x-0.25 group-data-[size=default]/switch:size-3.5 group-data-[size=sm]/switch:size-2.5 dark:data-checked:bg-primary-foreground dark:data-unchecked:bg-foreground"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
