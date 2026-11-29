import {
  createRootRoute,
  HeadContent,
  Link,
  type NotFoundRouteProps,
  Outlet,
  Scripts,
} from "@tanstack/react-router"
import { HydrationMarker } from "@/components/app/hydration-marker"
import { ThemeRoot } from "@/components/app/theme-root"
import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"
import { APP_NAME } from "@/lib/chrome"
import { I18nProvider, useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { fallbackLocale } from "@/lib/i18n/locales"
import { cachedLocale } from "@/lib/router-data-cache"
import { loadLocale } from "@/server/fns"
import appCss from "../styles.css?url"

export const Route = createRootRoute({
  beforeLoad: async () => cachedLocale(loadLocale),
  component: RootComponent,
  head: () => ({
    links: [
      { href: appCss, rel: "stylesheet" },
      { href: "/favicon.svg", rel: "icon", type: "image/svg+xml" },
      {
        href: "/favicon.ico",
        rel: "icon",
        sizes: "16x16 32x32 48x48",
        type: "image/x-icon",
      },
      {
        href: "/apple-touch-icon.png",
        rel: "apple-touch-icon",
        sizes: "180x180",
      },
      { href: "/manifest.json", rel: "manifest" },
    ],
    meta: [
      { charSet: "utf-8" },
      { content: "width=device-width, initial-scale=1", name: "viewport" },
      { title: APP_NAME },
    ],
  }),
  loader: ({ context }) => ({
    explicit: context.explicit,
    locale: context.locale,
  }),
  notFoundComponent: NotFound,
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
  const data = Route.useLoaderData()
  const locale = data?.locale ?? fallbackLocale

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <HeadContent />
        <script src="/theme-boot.js" />
      </head>
      <body>
        <I18nProvider locale={locale}>
          <TooltipProvider>{children}</TooltipProvider>
        </I18nProvider>
        <Scripts />
      </body>
    </html>
  )
}

function RootComponent() {
  return (
    <>
      <ThemeRoot />
      <Outlet />
      <HydrationMarker />
    </>
  )
}

/** `notFound({ data: { key } })` carries a catalog key for the message. */
function notFoundKey(data: unknown): MessageKey | null {
  if (typeof data !== "object" || data === null || !("key" in data)) return null
  const { key } = data
  return typeof key === "string" && key.startsWith("errors.")
    ? (key as MessageKey)
    : null
}

function NotFound({ data }: NotFoundRouteProps) {
  const { t } = useI18n()
  const key = notFoundKey(data)
  if (key) {
    return (
      <main className="mx-auto max-w-md p-6">
        <h1 className="text-base">{t("errors.common.pageFailed")}</h1>
        <p className="mt-2 text-xs/relaxed text-destructive" role="alert">
          {t(key)}
        </p>
      </main>
    )
  }
  return (
    <main className="flex min-h-dvh items-center justify-center">
      <div className="text-center">
        <h1 className="text-base">{t("nav.notFound")}</h1>
        <Button className="mt-4" render={<Link to="/" />}>
          {t("nav.back")}
        </Button>
      </div>
    </main>
  )
}
