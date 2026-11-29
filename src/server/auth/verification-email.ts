import { createTranslate } from "@/lib/i18n/dictionary"
import type { Locale } from "@/lib/i18n/locales"

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

export function verificationEmailCopy(locale: Locale, otp: string) {
  const t = createTranslate(() => locale)
  const subject = t("auth.verificationEmailSubject")
  const text = t("auth.verificationEmailBody", { otp })
  return {
    subject,
    text,
    html: `<p>${escapeHtml(text)}</p>`,
  }
}

export function passwordResetEmailCopy(locale: Locale, otp: string) {
  const t = createTranslate(() => locale)
  const subject = t("auth.resetPasswordEmailSubject")
  const text = t("auth.resetPasswordEmailBody", { otp })
  return {
    subject,
    text,
    html: `<p>${escapeHtml(text)}</p>`,
  }
}
