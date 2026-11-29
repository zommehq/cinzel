import { createFileRoute, Link, Outlet, redirect } from "@tanstack/react-router"
import { Card } from "@/components/ui/card"
import { APP_NAME } from "@/lib/chrome"
import { useI18n } from "@/lib/i18n/context"
import { loadViewer } from "@/server/fns"

export const Route = createFileRoute("/_auth")({
  beforeLoad: async () => {
    const viewer = await loadViewer()
    if (viewer.authenticated) {
      throw redirect({
        to: viewer.workspaces.length === 0 ? "/onboarding" : "/issues",
      })
    }
  },
  component: AuthLayout,
})

function BrandMark({ compact }: { compact?: boolean }) {
  return (
    <span
      className={
        compact
          ? "flex size-7 items-center justify-center rounded-md bg-primary"
          : "flex size-11 items-center justify-center rounded-xl bg-primary shadow-md shadow-primary/20"
      }
    >
      <svg
        aria-hidden="true"
        className={compact ? "size-4" : "size-6"}
        viewBox="0 0 24 24"
      >
        <g className="fill-primary-foreground">
          <rect height="6" rx="1.5" width="6" x="4" y="4" opacity="0.6" />
          <rect height="6" rx="1.5" width="6" x="14" y="4" />
          <rect height="6" rx="1.5" width="6" x="4" y="14" />
        </g>
        <path
          className="stroke-primary-foreground"
          d="m14.2 16.7 1.7 1.7 3.6-4.2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
        />
      </svg>
    </span>
  )
}

function AuthArtwork() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 hidden overflow-hidden xl:block"
    >
      <div className="absolute -left-24 top-[18%] size-[28rem] rounded-full bg-primary/10 blur-3xl" />
      <div className="absolute -right-24 bottom-[8%] size-[30rem] rounded-full bg-primary/10 blur-3xl" />

      <div className="absolute left-[4vw] top-1/2 w-[340px] -translate-y-1/2 -rotate-3 rounded-2xl border border-border/80 bg-card/95 p-5 shadow-2xl shadow-primary/10 backdrop-blur">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <BrandMark compact />
            <div className="space-y-1.5">
              <div className="h-2 w-24 rounded-full bg-foreground/75" />
              <div className="h-1.5 w-16 rounded-full bg-muted-foreground/25" />
            </div>
          </div>
          <div className="flex gap-1.5">
            <span className="size-2 rounded-full bg-status-progress" />
            <span className="size-2 rounded-full bg-primary/35" />
            <span className="size-2 rounded-full bg-primary" />
          </div>
        </div>

        <div className="mt-5 rounded-xl bg-muted/80 p-4 ring-1 ring-border/60">
          <div className="flex items-center justify-between">
            <div className="h-2 w-28 rounded-full bg-foreground/65" />
            <div className="h-5 w-12 rounded-md bg-primary/10" />
          </div>
          <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-background">
            <div className="h-full w-[68%] rounded-full bg-primary" />
          </div>
          <div className="mt-4 grid grid-cols-3 gap-2">
            <div className="rounded-lg bg-card p-3 ring-1 ring-border/60">
              <div className="size-2 rounded-full bg-primary" />
              <div className="mt-3 h-2 w-8 rounded-full bg-foreground/70" />
              <div className="mt-1.5 h-1.5 w-12 rounded-full bg-muted-foreground/20" />
            </div>
            <div className="rounded-lg bg-card p-3 ring-1 ring-border/60">
              <div className="size-2 rounded-full bg-status-progress" />
              <div className="mt-3 h-2 w-7 rounded-full bg-foreground/70" />
              <div className="mt-1.5 h-1.5 w-10 rounded-full bg-muted-foreground/20" />
            </div>
            <div className="rounded-lg bg-card p-3 ring-1 ring-border/60">
              <div className="size-2 rounded-full bg-status-done" />
              <div className="mt-3 h-2 w-9 rounded-full bg-foreground/70" />
              <div className="mt-1.5 h-1.5 w-11 rounded-full bg-muted-foreground/20" />
            </div>
          </div>
        </div>

        <div className="mt-4 space-y-2.5">
          <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/90 px-3 py-2.5">
            <span className="size-3 rounded-sm bg-primary/20 ring-1 ring-primary/40" />
            <span className="h-2 flex-1 rounded-full bg-foreground/60" />
            <span className="size-5 rounded-full bg-primary/20 ring-2 ring-card" />
          </div>
          <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/90 px-3 py-2.5">
            <span className="size-3 rounded-full border-2 border-status-progress" />
            <span className="h-2 w-[72%] rounded-full bg-foreground/45" />
            <span className="size-5 rounded-full bg-status-progress/25 ring-2 ring-card" />
          </div>
          <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/90 px-3 py-2.5">
            <span className="flex size-3 items-center justify-center rounded-full bg-primary">
              <svg
                aria-hidden="true"
                className="size-2 text-primary-foreground"
                viewBox="0 0 12 12"
              >
                <path
                  d="m2.5 6 2.1 2.1L9.5 3"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.8"
                />
              </svg>
            </span>
            <span className="h-2 w-[58%] rounded-full bg-muted-foreground/25" />
            <span className="size-5 rounded-full bg-muted ring-2 ring-card" />
          </div>
        </div>
      </div>

      <div className="absolute right-[4vw] top-1/2 w-[350px] -translate-y-1/2 rotate-3 rounded-2xl border border-border/80 bg-card/95 p-5 shadow-2xl shadow-primary/10 backdrop-blur">
        <div className="flex items-center justify-between">
          <div className="space-y-1.5">
            <div className="h-2 w-28 rounded-full bg-foreground/75" />
            <div className="h-1.5 w-20 rounded-full bg-muted-foreground/25" />
          </div>
          <div className="flex -space-x-1.5">
            <span className="size-7 rounded-full bg-primary/20 ring-2 ring-card" />
            <span className="size-7 rounded-full bg-status-progress/30 ring-2 ring-card" />
            <span className="size-7 rounded-full bg-primary/40 ring-2 ring-card" />
          </div>
        </div>

        <div className="mt-5 grid grid-cols-[116px_1fr] gap-4">
          <div className="flex items-center justify-center rounded-xl bg-muted/80 p-4 ring-1 ring-border/60">
            <svg
              aria-hidden="true"
              className="size-20 -rotate-90"
              viewBox="0 0 80 80"
            >
              <circle
                className="stroke-background"
                cx="40"
                cy="40"
                fill="none"
                r="30"
                strokeWidth="8"
              />
              <circle
                className="stroke-primary"
                cx="40"
                cy="40"
                fill="none"
                pathLength="100"
                r="30"
                strokeDasharray="74 100"
                strokeLinecap="round"
                strokeWidth="8"
              />
            </svg>
          </div>
          <div className="flex items-end justify-between gap-2 rounded-xl bg-muted/80 px-4 pb-4 pt-5 ring-1 ring-border/60">
            <span className="h-[35%] w-3 rounded-t-sm bg-primary/20" />
            <span className="h-[62%] w-3 rounded-t-sm bg-primary/35" />
            <span className="h-[48%] w-3 rounded-t-sm bg-primary/25" />
            <span className="h-[80%] w-3 rounded-t-sm bg-primary/70" />
            <span className="h-full w-3 rounded-t-sm bg-primary" />
          </div>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2.5">
          <div className="rounded-xl bg-muted/65 p-2.5 ring-1 ring-border/60">
            <div className="mb-3 flex items-center justify-between">
              <div className="h-1.5 w-8 rounded-full bg-muted-foreground/30" />
              <span className="size-1.5 rounded-full bg-muted-foreground/30" />
            </div>
            <div className="space-y-2">
              <div className="rounded-md bg-card p-2 shadow-sm ring-1 ring-border/60">
                <div className="h-1.5 w-12 rounded-full bg-foreground/45" />
                <div className="mt-2 h-1.5 w-8 rounded-full bg-primary/25" />
              </div>
              <div className="rounded-md bg-card p-2 shadow-sm ring-1 ring-border/60">
                <div className="h-1.5 w-10 rounded-full bg-foreground/35" />
                <div className="mt-2 size-2 rounded-full bg-status-progress" />
              </div>
            </div>
          </div>
          <div className="rounded-xl bg-primary/8 p-2.5 ring-1 ring-primary/20">
            <div className="mb-3 flex items-center justify-between">
              <div className="h-1.5 w-10 rounded-full bg-primary/50" />
              <span className="size-1.5 rounded-full bg-primary" />
            </div>
            <div className="space-y-2">
              <div className="rounded-md bg-card p-2 shadow-sm ring-1 ring-primary/15">
                <div className="h-1.5 w-12 rounded-full bg-foreground/50" />
                <div className="mt-2 h-1.5 w-9 rounded-full bg-primary/30" />
              </div>
              <div className="rounded-md bg-card p-2 shadow-sm ring-1 ring-primary/15">
                <div className="h-1.5 w-11 rounded-full bg-foreground/35" />
                <div className="mt-2 size-2 rounded-full bg-primary" />
              </div>
            </div>
          </div>
          <div className="rounded-xl bg-muted/65 p-2.5 ring-1 ring-border/60">
            <div className="mb-3 flex items-center justify-between">
              <div className="h-1.5 w-7 rounded-full bg-muted-foreground/30" />
              <span className="size-1.5 rounded-full bg-primary/40" />
            </div>
            <div className="space-y-2">
              <div className="rounded-md bg-card p-2 shadow-sm ring-1 ring-border/60">
                <div className="h-1.5 w-10 rounded-full bg-foreground/40" />
                <div className="mt-2 flex gap-1">
                  <span className="size-2 rounded-full bg-primary/20" />
                  <span className="size-2 rounded-full bg-status-progress/30" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="absolute left-[26vw] top-[20%] size-14 -rotate-6 rounded-xl border border-primary/20 bg-card/90 p-3 shadow-lg shadow-primary/10">
        <div className="flex size-full items-center justify-center rounded-lg bg-primary/10">
          <span className="size-3 rounded-full bg-primary" />
        </div>
      </div>
      <div className="absolute bottom-[17%] right-[26vw] size-16 rotate-6 rounded-xl border border-border/80 bg-card/90 p-3 shadow-lg shadow-primary/10">
        <div className="space-y-2">
          <div className="h-2 w-full rounded-full bg-primary/40" />
          <div className="h-2 w-2/3 rounded-full bg-muted-foreground/20" />
          <div className="h-2 w-4/5 rounded-full bg-status-progress/40" />
        </div>
      </div>
    </div>
  )
}

function AuthLayout() {
  const { t } = useI18n()

  return (
    <div className="relative flex min-h-dvh overflow-x-hidden bg-sidebar">
      <div
        aria-hidden="true"
        className="absolute left-1/2 top-0 h-80 w-[48rem] -translate-x-1/2 rounded-full bg-primary/7 blur-3xl"
      />
      <AuthArtwork />
      <main className="relative z-10 flex min-h-dvh w-full items-center justify-center px-4 py-10 sm:px-6 lg:py-12">
        <Card className="w-full max-w-[430px] gap-0 bg-card/95 px-7 py-9 shadow-2xl shadow-primary/10 backdrop-blur-xl sm:px-11 sm:py-10">
          <Link
            aria-label={APP_NAME}
            className="mx-auto mb-9 flex w-fit items-center gap-3.5"
            to="/"
          >
            <BrandMark />
            <span className="text-lg font-semibold tracking-[-0.035em]">
              {APP_NAME}
            </span>
          </Link>
          <Outlet />
          <footer className="mt-8 border-border border-t pt-5">
            <div className="flex items-center justify-center gap-2 text-muted-foreground">
              <svg
                aria-hidden="true"
                className="size-4 text-primary"
                viewBox="0 0 16 16"
              >
                <rect
                  className="fill-current"
                  height="5"
                  rx="1.2"
                  width="5"
                  x="1"
                  y="1"
                  opacity="0.55"
                />
                <rect
                  className="fill-current"
                  height="5"
                  rx="1.2"
                  width="5"
                  x="10"
                  y="1"
                />
                <rect
                  className="fill-current"
                  height="5"
                  rx="1.2"
                  width="5"
                  x="1"
                  y="10"
                />
                <rect
                  className="fill-current"
                  height="5"
                  rx="1.2"
                  width="5"
                  x="10"
                  y="10"
                  opacity="0.75"
                />
              </svg>
              <p className="text-xs leading-4">{t("auth.accountScope")}</p>
            </div>
            <p className="mt-2 text-center text-muted-foreground/70 text-xs leading-4">
              {t("auth.brandPromise")}
            </p>
          </footer>
        </Card>
      </main>
    </div>
  )
}
