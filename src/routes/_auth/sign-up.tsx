import { createFileRoute, Link, useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { PasswordInput } from "@/components/app/password-input"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { signUp } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import { getPasswordStrength } from "@/lib/password-strength"
import { useHydrated } from "@/lib/use-hydrated"
import { loadSignupPolicy } from "@/server/fns"

/** Where the verification e-mail travels between /sign-up and /verify-email. */
export const verifyEmailSessionKey = "cinzel-verify-email"

export const Route = createFileRoute("/_auth/sign-up")({
  component: SignUpPage,
  loader: () => loadSignupPolicy(),
})

function SignUpPage() {
  const router = useRouter()
  const data = Route.useLoaderData()
  const { t } = useI18n()
  const [name, setName] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const strength = getPasswordStrength(password)
  const strengthLabel = () => {
    switch (strength.rating) {
      case "fair":
        return t("auth.passwordStrengthFair")
      case "good":
        return t("auth.passwordStrengthGood")
      case "strong":
        return t("auth.passwordStrengthStrong")
      default:
        return t("auth.passwordStrengthWeak")
    }
  }
  const strengthSegmentClass = (level: number) => {
    const base = "h-1 flex-1 rounded-full transition-colors"
    if (level > strength.level) return `${base} bg-muted`
    switch (strength.rating) {
      case "fair":
        return `${base} bg-status-progress`
      case "good":
        return `${base} bg-primary/70`
      case "strong":
        return `${base} bg-primary`
      default:
        return `${base} bg-destructive`
    }
  }
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const hydrated = useHydrated()
  const inviteOnly = data.signup !== "open"

  return (
    <form
      className="flex flex-col"
      onSubmit={async (event) => {
        event.preventDefault()
        setPending(true)
        setError(null)
        try {
          const result = await signUp.email({ email, name, password })
          if (result.error) {
            // The server refuses closed sign-ups with an i18n key; anything
            // else stays a generic failure so nothing leaks about the e-mail.
            const message = result.error.message ?? ""
            setError(
              message.startsWith("errors.")
                ? t(message as MessageKey)
                : t("auth.signUpFailed"),
            )
            return
          }
          // The e-mail travels in sessionStorage, never in the URL (it
          // would linger in history and copied links otherwise).
          sessionStorage.setItem(verifyEmailSessionKey, email)
          await router.navigate({ to: "/verify-email" })
        } catch (caught) {
          setError(translateError(caught, t))
        } finally {
          setPending(false)
        }
      }}
    >
      <div className="text-center">
        <h1 className="text-lg font-semibold tracking-[-0.03em]">
          {t("auth.signUpTitle")}
        </h1>
        <p className="mx-auto mt-2 max-w-[300px] text-muted-foreground text-xs leading-5">
          {t("auth.signUpSubtitle")}
        </p>
      </div>
      {inviteOnly && (
        <Alert className="mt-5" role="status">
          <AlertDescription>{t("auth.inviteOnlyNotice")}</AlertDescription>
        </Alert>
      )}
      <FieldGroup className="mt-8">
        <Field>
          <FieldLabel htmlFor="name">{t("auth.name")}</FieldLabel>
          <Input
            autoComplete="name"
            id="name"
            name="name"
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder={t("auth.namePlaceholder")}
            required
            value={name}
          />
        </Field>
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
        <Field>
          <FieldLabel htmlFor="password">{t("auth.password")}</FieldLabel>
          <PasswordInput
            autoComplete="new-password"
            id="password"
            minLength={8}
            name="password"
            onChange={(event) => setPassword(event.currentTarget.value)}
            placeholder={t("auth.passwordCreatePlaceholder")}
            required
            value={password}
          />
          {password && (
            <div
              aria-live="polite"
              className="mt-1.5"
              data-password-strength={strength.rating}
            >
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("auth.passwordStrengthLabel")}
                </span>
                <span className="font-medium text-foreground">
                  {strengthLabel()}
                </span>
              </div>
              <div aria-hidden="true" className="flex gap-1">
                {[1, 2, 3, 4].map((level) => (
                  <span className={strengthSegmentClass(level)} key={level} />
                ))}
              </div>
            </div>
          )}
          <FieldDescription>{t("auth.passwordHint")}</FieldDescription>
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
        {t("auth.createAccount")}
      </Button>
      <p className="mt-6 text-center text-muted-foreground text-xs">
        {t("auth.haveAccount")}{" "}
        <Link
          className="font-medium text-primary hover:underline"
          to="/sign-in"
        >
          {t("auth.signIn")}
        </Link>
      </p>
    </form>
  )
}
