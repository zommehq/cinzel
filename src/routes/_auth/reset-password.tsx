import { createFileRoute, Link, useRouter } from "@tanstack/react-router"
import { REGEXP_ONLY_DIGITS } from "input-otp"
import { useEffect, useState } from "react"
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
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@/components/ui/input-otp"
import { authClient } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { getPasswordStrength } from "@/lib/password-strength"
import { resetSessionCaches } from "@/lib/router-data-cache"
import { useHydrated } from "@/lib/use-hydrated"
import { loadDevPasswordResetCode, requestPasswordResetFn } from "@/server/fns"
import { resetEmailSessionKey } from "./forgot-password"

export const Route = createFileRoute("/_auth/reset-password")({
  component: ResetPasswordPage,
})

function ResetPasswordPage() {
  const router = useRouter()
  const { t } = useI18n()
  const hydrated = useHydrated()
  // The e-mail arrives via sessionStorage (written by /forgot-password),
  // never via the URL. `null` is also the server render, so hydration
  // matches and a direct landing simply asks for the e-mail.
  const [email, setEmail] = useState<string | null>(null)
  const [typedEmail, setTypedEmail] = useState("")
  const [code, setCode] = useState("")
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
  const [devCode, setDevCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const currentEmail = email ?? ""

  const refreshDevCode = async (target: string | null) => {
    if (!target) return
    const result = await loadDevPasswordResetCode({ data: { email: target } })
    setDevCode(result.code)
  }

  // Read the stored e-mail after hydration, then fetch the dev code for it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once after hydration
  useEffect(() => {
    const stored = sessionStorage.getItem(resetEmailSessionKey)
    setEmail(stored)
    void refreshDevCode(stored)
  }, [])

  if (!email) {
    return (
      <form
        className="flex flex-col"
        onSubmit={async (event) => {
          event.preventDefault()
          setPending(true)
          setError(null)
          try {
            await requestPasswordResetFn({ data: { email: typedEmail } })
            sessionStorage.setItem(resetEmailSessionKey, typedEmail)
            setEmail(typedEmail)
            await refreshDevCode(typedEmail)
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
              onChange={(event) => setTypedEmail(event.currentTarget.value)}
              placeholder={t("auth.emailPlaceholder")}
              required
              type="email"
              value={typedEmail}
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

  return (
    <form
      className="flex flex-col"
      onSubmit={async (event) => {
        event.preventDefault()
        if (code.length !== 6) return
        setPending(true)
        setError(null)
        setNotice(null)
        try {
          const result = await authClient.emailOtp.resetPassword({
            email: currentEmail,
            otp: code,
            password,
          })
          if (result.error) {
            setError(t("auth.activationExpired"))
            return
          }
          sessionStorage.removeItem(resetEmailSessionKey)
          resetSessionCaches(router)
          await router.navigate({ search: { reset: "1" }, to: "/sign-in" })
        } catch (caught) {
          setError(translateError(caught, t))
        } finally {
          setPending(false)
        }
      }}
    >
      <div className="text-center">
        <h1 className="text-lg font-semibold tracking-[-0.03em]">
          {t("auth.resetTitle")}
        </h1>
        <p className="mx-auto mt-2 max-w-[320px] text-muted-foreground text-xs leading-5">
          {t("auth.resetSubtitle", { email: currentEmail })}
        </p>
      </div>

      <Alert className="mt-5" role="status">
        <AlertDescription>{t("auth.resetRequestSent")}</AlertDescription>
      </Alert>

      <Field className="mt-6">
        <FieldLabel className="sr-only" htmlFor="code">
          {t("auth.activationCodeLabel")}
        </FieldLabel>
        <InputOTP
          autoComplete="one-time-code"
          containerClassName="justify-center"
          id="code"
          inputMode="numeric"
          maxLength={6}
          name="code"
          onChange={setCode}
          pasteTransformer={(pasted) => pasted.replace(/\D/g, "")}
          pattern={REGEXP_ONLY_DIGITS}
          value={code}
        >
          <InputOTPGroup>
            <InputOTPSlot index={0} />
            <InputOTPSlot index={1} />
            <InputOTPSlot index={2} />
          </InputOTPGroup>
          <InputOTPSeparator />
          <InputOTPGroup>
            <InputOTPSlot index={3} />
            <InputOTPSlot index={4} />
            <InputOTPSlot index={5} />
          </InputOTPGroup>
        </InputOTP>
      </Field>

      <FieldGroup className="mt-5">
        <Field>
          <FieldLabel htmlFor="password">{t("auth.newPassword")}</FieldLabel>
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

      {devCode && (
        <p
          className="mt-4 rounded-md bg-muted px-3 py-2 text-center font-medium text-muted-foreground text-xs tabular-nums ring-1 ring-border/60"
          data-dev-password-reset-code
        >
          {t("auth.activationDevCode", { code: devCode })}
        </p>
      )}
      {error && (
        <Alert className="mt-4" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert className="mt-4" role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      <Button
        className="mt-5 w-full"
        size="lg"
        disabled={pending || !hydrated || code.length !== 6}
        type="submit"
      >
        {t("auth.resetSubmit")}
      </Button>
      <Button
        className="mx-auto mt-4 w-fit text-muted-foreground hover:text-foreground"
        disabled={pending}
        onClick={async () => {
          setPending(true)
          setError(null)
          setNotice(null)
          try {
            // Same throttled path as /forgot-password: the answer is
            // always ok, so a limit hit looks like a resend.
            await requestPasswordResetFn({ data: { email: currentEmail } })
            await refreshDevCode(currentEmail)
            setNotice(t("auth.activationResent"))
          } catch (caught) {
            setError(translateError(caught, t))
          } finally {
            setPending(false)
          }
        }}
        type="button"
        variant="link"
      >
        {t("auth.activationResend")}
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
