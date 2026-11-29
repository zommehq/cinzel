import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { PasswordInput } from "@/components/app/password-input"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { changePassword, signOut, updateUser } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n/context"
import { resetSessionCaches } from "@/lib/router-data-cache"

/** Settings › Profile: account name, password and sign-out. */
export function ProfileSettings() {
  const shell = useSettingsShell()
  const router = useRouter()
  const { t } = useI18n()
  const viewerName = shell?.user.name ?? ""
  const [name, setName] = useState(viewerName)
  const [nameError, setNameError] = useState<string | null>(null)
  const [nameState, setNameState] = useState<string | null>(null)
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [passwordState, setPasswordState] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  // A shell refresh repeats the last saved name. Keep text the user already changed.
  const previousViewerName = useRef(viewerName)
  useEffect(() => {
    const previous = previousViewerName.current
    previousViewerName.current = viewerName
    if (previous === viewerName) return
    setName((current) => (current === previous ? viewerName : current))
  }, [viewerName])

  if (!shell) return null

  return (
    <>
      <SettingsCard
        description={shell.user.email}
        title={t("settings.account")}
      >
        <form
          onSubmit={async (event) => {
            event.preventDefault()
            const trimmed = name.trim()
            if (!trimmed) {
              setNameError(t("errors.user.nameRequired"))
              setNameState(null)
              return
            }
            setNameError(null)
            setPending(true)
            setNameState(null)
            const result = await updateUser({ name: trimmed })
            setPending(false)
            if (result.error) {
              setNameState(t("settings.saveFailed"))
              return
            }
            setNameState(t("settings.nameSaved"))
            await router.invalidate({ sync: true })
          }}
        >
          <FieldGroup>
            <Field data-invalid={nameError ? true : undefined}>
              <FieldLabel htmlFor="account-name">
                {t("settings.name")}
              </FieldLabel>
              <Input
                aria-describedby={nameError ? "account-name-error" : undefined}
                aria-invalid={nameError ? "true" : undefined}
                id="account-name"
                onBlur={() => {
                  if (!name.trim()) {
                    setNameError(t("errors.user.nameRequired"))
                    setNameState(null)
                  }
                }}
                onChange={(event) => {
                  const next = event.currentTarget.value
                  setName(next)
                  if (!next.trim()) {
                    setNameError(t("errors.user.nameRequired"))
                    setNameState(null)
                    return
                  }
                  setNameError(null)
                }}
                value={name}
              />
              <FieldError id="account-name-error">{nameError}</FieldError>
            </Field>
          </FieldGroup>
          <Button
            className="mt-3"
            disabled={
              pending || !name.trim() || name.trim() === shell.user.name
            }
            type="submit"
          >
            {t("settings.saveName")}
          </Button>
          {!nameError && nameState ? (
            <p className="mt-2 text-muted-foreground text-xs/relaxed">
              {nameState}
            </p>
          ) : null}
        </form>
      </SettingsCard>
      <SettingsCard title={t("settings.password")}>
        <form
          onSubmit={async (event) => {
            event.preventDefault()
            setPending(true)
            setPasswordState(null)
            const result = await changePassword({
              currentPassword,
              newPassword,
              revokeOtherSessions: true,
            })
            setPending(false)
            if (result.error) {
              setPasswordState(t("settings.passwordFailed"))
              return
            }
            setCurrentPassword("")
            setNewPassword("")
            setPasswordState(t("settings.passwordChanged"))
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="current-password">
                {t("settings.currentPassword")}
              </FieldLabel>
              <PasswordInput
                autoComplete="current-password"
                id="current-password"
                onChange={(event) =>
                  setCurrentPassword(event.currentTarget.value)
                }
                value={currentPassword}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="new-password">
                {t("settings.newPassword")}
              </FieldLabel>
              <PasswordInput
                autoComplete="new-password"
                id="new-password"
                onChange={(event) => setNewPassword(event.currentTarget.value)}
                value={newPassword}
              />
            </Field>
          </FieldGroup>
          <Button
            className="mt-3"
            disabled={pending || !currentPassword || newPassword.length < 8}
            type="submit"
          >
            {t("settings.changePassword")}
          </Button>
          {passwordState ? (
            <p className="mt-2 text-muted-foreground text-xs/relaxed">
              {passwordState}
            </p>
          ) : null}
        </form>
      </SettingsCard>
      <SettingsCard title={t("settings.signOut")}>
        <Button
          onClick={() => {
            void signOut().then(() => {
              resetSessionCaches(router)
              void router.navigate({ to: "/sign-in" })
            })
          }}
          type="button"
          variant="outline"
        >
          {t("settings.signOut")}
        </Button>
      </SettingsCard>
    </>
  )
}
