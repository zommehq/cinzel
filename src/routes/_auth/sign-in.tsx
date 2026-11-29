import { createFileRoute, Link, useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { PasswordInput } from "@/components/app/password-input"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { signIn } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { resetSessionCaches } from "@/lib/router-data-cache"
import { useHydrated } from "@/lib/use-hydrated"
import { loadSignupPolicy } from "@/server/fns"

export const Route = createFileRoute("/_auth/sign-in")({
  component: SignInPage,
  loader: () => loadSignupPolicy(),
  // Neutral flag set by the reset flow (`?reset=1`); anything else is ignored.
  validateSearch: (search: Record<string, unknown>): { reset?: string } => ({
    ...(search.reset === "1" ? { reset: "1" as const } : {}),
  }),
})

function SignInPage() {
  const router = useRouter()
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const { t } = useI18n()
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const hydrated = useHydrated()
  const signupOpen = data.signup === "open"

  return (
    <form
      className="flex flex-col"
      onSubmit={async (event) => {
        event.preventDefault()
        setPending(true)
        setError(null)
        try {
          const result = await signIn.email({ email, password })
          if (result.error) {
            setError(t("auth.signInFailed"))
            return
          }
          resetSessionCaches(router)
          await router.navigate({ to: "/issues" })
        } catch (caught) {
          setError(translateError(caught, t))
        } finally {
          setPending(false)
        }
      }}
    >
      <div className="text-center">
        <h1 className="text-lg font-semibold tracking-[-0.03em]">
          {t("auth.signInTitle")}
        </h1>
        <p className="mx-auto mt-2 max-w-[300px] text-muted-foreground text-xs leading-5">
          {t("auth.signInSubtitle")}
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
        <Field>
          <FieldLabel htmlFor="password">{t("auth.password")}</FieldLabel>
          <PasswordInput
            autoComplete="current-password"
            id="password"
            name="password"
            onChange={(event) => setPassword(event.currentTarget.value)}
            placeholder={t("auth.passwordPlaceholder")}
            required
            value={password}
          />
        </Field>
      </FieldGroup>
      {search.reset === "1" && (
        <Alert className="mt-4" role="status">
          <AlertDescription>{t("auth.resetSuccessNotice")}</AlertDescription>
        </Alert>
      )}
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
        {t("auth.submit")}
      </Button>
      <Link
        className="mx-auto mt-4 w-fit text-muted-foreground text-xs hover:text-foreground hover:underline"
        to="/forgot-password"
      >
        {t("auth.forgotPassword")}
      </Link>
      {signupOpen && (
        <p className="mt-6 text-center text-muted-foreground text-xs">
          {t("auth.newHere")}{" "}
          <Link
            className="font-medium text-primary hover:underline"
            to="/sign-up"
          >
            {t("auth.createAccount")}
          </Link>
        </p>
      )}
    </form>
  )
}
