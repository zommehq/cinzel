// Contract for the public EdgeR IngressRoute. Without a cluster or network,
// the test reads the versioned manifest and checks the rule's effect, not just
// resource names.

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { parseAllDocuments } from "yaml"

const ROOT = join(__dirname, "..")
const FILE = join(ROOT, "deploy", "edger", "ingressroute.yaml")

// biome-ignore lint/suspicious/noExplicitAny: YAML is parsed without a schema; the contract accesses the spec
type Doc = Record<string, any>

function ingressRoute(): Doc {
  const docs = parseAllDocuments(readFileSync(FILE, "utf8"))
    .map((document) => document.toJSON())
    .filter((document): document is Doc => document?.kind === "IngressRoute")
  expect(docs).toHaveLength(1)
  return docs[0]
}

test("ingressroute principal: namespace edger, allowlist antes do prefix e exclusões privadas", () => {
  const spec = ingressRoute()
  // The frozen spec has one rule; this prevents an unprotected second rule
  // from bypassing the contract.
  expect(spec.spec.routes).toHaveLength(1)
  const [route] = spec.spec.routes

  expect(spec.apiVersion).toBe("traefik.io/v1alpha1")
  expect(spec.metadata).toEqual({ name: "cinzel", namespace: "edger" })
  expect(spec.spec.entryPoints).toEqual(["websecure"])
  // Order is part of the contract: the TCP peer is filtered before the prefix.
  expect(route.middlewares).toEqual([
    { name: "cloudflare-only" },
    { name: "cinzel-prefix" },
  ])
  // The route still excludes private paths; the exact match also prevents a
  // mutation from removing only one of the two exclusions.
  expect(route.match).toBe(
    "Host(`cinzel.app`) && !PathPrefix(`/auth/root-token`) && !PathPrefix(`/_health`)",
  )
  expect(route.services).toEqual([
    { name: "edger", passHostHeader: false, port: 3000 },
  ])
  expect(spec.spec.tls).toEqual({ secretName: "cinzel-tls" })
})
