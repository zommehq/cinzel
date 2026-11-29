import { type ComponentProps, useState } from "react"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import { useI18n } from "@/lib/i18n/context"
import EyeIcon from "~icons/tabler/eye"
import EyeOffIcon from "~icons/tabler/eye-off"

/** A password field with an eye button that shows or hides the value. */
export function PasswordInput(props: Omit<ComponentProps<"input">, "type">) {
  const { t } = useI18n()
  const [visible, setVisible] = useState(false)
  const label = visible ? t("auth.hidePassword") : t("auth.showPassword")
  return (
    <InputGroup>
      <InputGroupInput {...props} type={visible ? "text" : "password"} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          aria-controls={props.id}
          aria-label={label}
          aria-pressed={visible}
          disabled={props.disabled}
          size="icon-xs"
          title={label}
          onClick={() => setVisible((current) => !current)}
        >
          {visible ? <EyeOffIcon /> : <EyeIcon />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
}
