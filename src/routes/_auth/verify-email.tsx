import { createFileRoute, Link, useRouter } from "@tanstack/react-router"
import { REGEXP_ONLY_DIGITS } from "input-otp"
import { useEffect, useState } from "react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button, buttonVariants } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@/components/ui/input-otp"
import { authClient } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { resetSessionCaches } from "@/lib/router-data-cache"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import {
  loadDevEmailVerificationCode,
  resendVerificationOtpFn,
} from "@/server/fns"
import { verifyEmailSessionKey } from "./sign-up"

export const Route = createFileRoute("/_auth/verify-email")({
  component: VerifyEmailPage,
})

function VerifyEmailPage() {
  const router = useRouter()
  const { t } = useI18n()
  const hydrated = useHydrated()
  // The e-mail arrives via sessionStorage (written by /sign-up),
  // never via the URL. `null` is also the server render, so hydration
  // matches and a direct landing offers the sign-up/sign-in fallback.
  const [email, setEmail] = useState<string | null>(null)
  const [code, setCode] = useState("")
  const [devCode, setDevCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const currentEmail = email ?? ""

  const refreshDevCode = async (target: string | null) => {
    if (!target) return
    const result = await loadDevEmailVerificationCode({
      data: { email: target },
    })
    setDevCode(result.code)
  }

  // Read the stored e-mail after hydration, then fetch the dev code for it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once after hydration
  useEffect(() => {
    const stored = sessionStorage.getItem(verifyEmailSessionKey)
    setEmail(stored)
    void refreshDevCode(stored)
  }, [])

  if (!email) {
    // The paragraph and links only appear after hydration: before that a
    // fresh sign-up navigation is still settling and showing the fallback
    // would be a misleading flash.
    return (
      <div className="flex flex-col">
        <div className="text-center">
          <div className="mx-auto mb-5 flex size-12 items-center justify-center rounded-xl bg-primary/10 ring-1 ring-primary/20">
            <span className="font-semibold text-base text-primary tracking-[0.16em]">
              •••
            </span>
          </div>
          <h1 className="text-lg font-semibold tracking-[-0.03em]">
            {t("auth.activationTitle")}
          </h1>
          {hydrated && (
            <p className="mx-auto mt-2 max-w-[320px] text-muted-foreground text-xs leading-5">
              {t("auth.verificationMissing")}
            </p>
          )}
        </div>
        {hydrated && (
          <div className="mt-8 flex flex-col items-center gap-4">
            <Link
              className={cn(buttonVariants({ size: "lg" }), "w-full")}
              to="/sign-up"
            >
              {t("auth.createAccount")}
            </Link>
            <Link
              className="text-muted-foreground text-xs hover:text-foreground hover:underline"
              to="/sign-in"
            >
              {t("auth.backToSignIn")}
            </Link>
          </div>
        )}
      </div>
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
          const result = await authClient.emailOtp.verifyEmail({
            email: currentEmail,
            otp: code,
          })
          if (result.error) {
            setError(t("auth.activationExpired"))
            return
          }
          sessionStorage.removeItem(verifyEmailSessionKey)
          resetSessionCaches(router)
          await router.invalidate({ sync: true })
          await router.navigate({ to: "/onboarding" })
        } catch (caught) {
          setError(translateError(caught, t))
        } finally {
          setPending(false)
        }
      }}
    >
      <div className="text-center">
        <div className="mx-auto mb-5 flex size-12 items-center justify-center rounded-xl bg-primary/10 ring-1 ring-primary/20">
          <span className="font-semibold text-base text-primary tracking-[0.16em]">
            •••
          </span>
        </div>
        <h1 className="text-lg font-semibold tracking-[-0.03em]">
          {t("auth.activationTitle")}
        </h1>
        <p className="mx-auto mt-2 max-w-[320px] text-muted-foreground text-xs leading-5">
          {t("auth.activationEmail", { email: currentEmail })}
        </p>
      </div>

      <Field className="mt-8">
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

      {devCode && (
        <p
          className="mt-4 rounded-md bg-muted px-3 py-2 text-center font-medium text-muted-foreground text-xs tabular-nums ring-1 ring-border/60"
          data-dev-verification-code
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
        {t("auth.activationSubmit")}
      </Button>
      <Button
        className="mx-auto mt-4 w-fit text-muted-foreground hover:text-foreground"
        disabled={pending}
        onClick={async () => {
          setPending(true)
          setError(null)
          setNotice(null)
          try {
            await resendVerificationOtpFn({ data: { email: currentEmail } })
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
