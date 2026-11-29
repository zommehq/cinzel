type TanstackServerModule = typeof import("@tanstack/react-start/server")
type TanstackFetch = ReturnType<TanstackServerModule["createStartHandler"]>

interface ServerEntry {
  fetch: TanstackFetch
}

let cachedFetch: TanstackFetch | null = null

async function getTanstackFetch(): Promise<TanstackFetch> {
  if (cachedFetch) return cachedFetch

  const mod = await import("@tanstack/react-start/server")
  if (
    typeof mod.createStartHandler !== "function" ||
    typeof mod.defaultStreamHandler !== "function"
  ) {
    throw new Error(
      "TanStack Start server module did not expose createStartHandler/defaultStreamHandler",
    )
  }

  cachedFetch = mod.createStartHandler(mod.defaultStreamHandler)
  return cachedFetch
}

if (import.meta.hot) {
  import.meta.hot.accept(() => {
    cachedFetch = null
  })
}

export function createServerEntry(entry: ServerEntry): ServerEntry {
  return {
    async fetch(...args: Parameters<TanstackFetch>) {
      return await entry.fetch(...args)
    },
  }
}

const fetch = (async (...args: Parameters<TanstackFetch>) => {
  const handler = await getTanstackFetch()
  return handler(...args)
}) as TanstackFetch

export default createServerEntry({ fetch })
