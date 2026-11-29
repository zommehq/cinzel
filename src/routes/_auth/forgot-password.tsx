import { createFileRoute, Link, useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import { requestPasswordResetFn } from "@/server/fns"

/** Where the reset e-mail travels between the two auth screens. */
export const resetEmailSessionKey = "cinzel-reset-email"

export const Route = createFileRoute("/_auth/forgot-password")({
  component: ForgotPasswordPage,
})

function ForgotPasswordPage() {
  const router = useRouter()
  const { t } = useI18n()
  const [email, setEmail] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const hydrated = useHydrated()

  return (
    <form
      className="flex flex-col"
      onSubmit={async (event) => {
        event.preventDefault()
        setPending(true)
        setError(null)
        try {
          await requestPasswordResetFn({ data: { email } })
          // The e-mail travels in sessionStorage, never in the URL (it
          // would linger in history and access logs otherwise).
          sessionStorage.setItem(resetEmailSessionKey, email)
          await router.navigate({ to: "/reset-password" })
        } catch (caught) {
          setError(translateError(caught, t))
        } finally {
          setPending(false)
        }
      }}
    >
      <div className="text-center">
        <h1 className="text-lg font-semibold tracking-[-0.03em]">
          {t("auth.forgotTitle")}
        </h1>
        <p className="mx-auto mt-2 max-w-[300px] text-muted-foreground text-xs leading-5">
          {t("auth.forgotSubtitle")}
        </p>
      </div>
      <FieldGroup className="mt-8">
        <Field>
          <FieldLabel htmlFor="email">{t("auth.email")}</FieldLabel>
          <Input
            autoComplete="email"
            id="email"
            name="email"
            onChange={(event) => setEmail(event.currentTarget.value)}
            placeholder={t("auth.emailPlaceholder")}
            required
            type="email"
            value={email}
          />
        </Field>
      </FieldGroup>
      {error && (
        <Alert className="mt-4" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button
        className="mt-5 w-full"
        size="lg"
        disabled={pending || !hydrated}
        type="submit"
      >
        {t("auth.forgotSubmit")}
      </Button>
      <Link
        className="mx-auto mt-5 w-fit text-muted-foreground text-xs hover:text-foreground hover:underline"
        to="/sign-in"
      >
        {t("auth.backToSignIn")}
      </Link>
    </form>
  )
}
