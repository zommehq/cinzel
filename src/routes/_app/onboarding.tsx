import { createFileRoute, useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { APP_NAME } from "@/lib/chrome"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import { createWorkspaceFn } from "@/server/fns"

export const Route = createFileRoute("/_app/onboarding")({
  component: OnboardingPage,
})

function OnboardingPage() {
  const router = useRouter()
  const { t } = useI18n()
  const [workspaceName, setWorkspaceName] = useState("")
  const [teamKey, setTeamKey] = useState("PLA")
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const hydrated = useHydrated()

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-4 px-4">
      <div>
        <p className="text-muted-foreground text-xs">{APP_NAME}</p>
        <h1 className="text-base font-medium">{t("onboarding.title")}</h1>
      </div>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (event) => {
          event.preventDefault()
          setPending(true)
          setError(null)
          try {
            await createWorkspaceFn({ data: { teamKey, workspaceName } })
            await router.navigate({ to: "/issues" })
          } catch (caught) {
            setError(translateError(caught, t))
          } finally {
            setPending(false)
          }
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="workspace">
              {t("onboarding.workspaceName")}
            </FieldLabel>
            <Input
              id="workspace"
              onChange={(event) => setWorkspaceName(event.currentTarget.value)}
              value={workspaceName}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="key">{t("onboarding.teamKey")}</FieldLabel>
            <Input
              id="key"
              onChange={(event) => setTeamKey(event.currentTarget.value)}
              value={teamKey}
            />
          </Field>
        </FieldGroup>
        {error ? <p className="text-destructive text-xs">{error}</p> : null}
        <Button disabled={pending || !hydrated} type="submit">
          {t("onboarding.submit")}
        </Button>
      </form>
    </main>
  )
}
