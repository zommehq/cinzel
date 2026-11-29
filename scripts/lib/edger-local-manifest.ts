import { manifestSecretNames } from "./edger-manifest"

interface LocalManifestOptions {
  adminUrl: string
  envValues: ReadonlyMap<string, string>
  host: string
  template: string
}

const requiredEnv = [
  "ENV",
  "APP_URL",
  "BETTER_AUTH_SECRET",
  "DATABASE_URL",
] as const

function yamlQuote(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")
  return `"${escaped}"`
}

function localDatabaseDestination(value: string | undefined): string {
  const message = "local manifest requires a loopback HTTP DATABASE_URL"
  // Check the spelling too: URL normalizes shorthand/hex IPv4 addresses,
  // empty query delimiters and whitespace before exposing its fields.
  if (!value || !/^http:\/\/(127\.0\.0\.1|localhost)(?::\d+)?\/?$/.test(value))
    throw new Error(message)
  try {
    const url = new URL(value)
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "" && url.pathname !== "/")
    )
      throw new Error(message)
    return `${url.hostname}:${url.port || "80"}`
  } catch {
    throw new Error(message)
  }
}

function grantLocalDatabase(template: string, destination: string): string {
  const lines = template.replaceAll("\r\n", "\n").split("\n")
  const headers = lines.flatMap((line, index) =>
    /^allowNet:/.test(line) ? [index] : [],
  )
  const header = headers[0]
  if (
    headers.length !== 1 ||
    header === undefined ||
    !/^allowNet:\s*(?:#.*)?$/.test(lines[header] ?? "")
  )
    throw new Error("manifest template is missing allowNet")
  let exists = false
  for (let index = header + 1; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (/^\S/.test(line) && !line.startsWith("#")) break
    const item = /^\s+-\s+(.+?)\s*$/.exec(line)?.[1]
    if (!item) continue
    const scalar = item.replace(/\s+#.*$/, "").trim()
    if ([destination, `"${destination}"`, `'${destination}'`].includes(scalar))
      exists = true
  }
  if (!exists) lines.splice(header + 1, 0, `  - ${yamlQuote(destination)}`)
  return lines.join("\n")
}

export function fillLocalManifest({
  adminUrl,
  envValues,
  host,
  template,
}: LocalManifestOptions): string {
  const url = new URL(adminUrl)
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password ||
    envValues.get("ENV") !== "local"
  ) {
    throw new Error(
      "local manifest requires a loopback admin URL and ENV=local",
    )
  }
  const destination = localDatabaseDestination(envValues.get("DATABASE_URL"))
  template = grantLocalDatabase(template, destination)
  const secretNames = manifestSecretNames(template)
  template = template.replace(/^secrets:\s*\n(?:[ \t]+(?:-.*|#.*)?\n)*/m, "")
  // DJA-612: local development delivers by direct fetch (`ENV=local`), so
  // the egress block is cut the same way as `secrets:` — together with the
  // comment run that points straight at it.
  template = template.replace(
    /(?:^#[^\n]*\n)*^egress:\s*\n(?:^[ \t]+[^\n]*\n)*/m,
    "",
  )
  const lines = template.replaceAll("\r\n", "\n").split("\n")
  const out: string[] = []
  const seen = new Set<string>()
  let hostsWritten = false
  let skippingHostItems = false

  for (const line of lines) {
    if (skippingHostItems) {
      if (/^\s*(#.*)?$/.test(line) || /^\s*-\s+/.test(line)) continue
      skippingHostItems = false
    }
    if (/^#?\s*hosts:\s*$/.test(line)) {
      if (!hostsWritten) {
        out.push("hosts:")
        out.push(`  - ${yamlQuote(host)}`)
        hostsWritten = true
      }
      skippingHostItems = true
      continue
    }
    if (/^env:\s*$/.test(line)) {
      out.push(line)
      for (const name of secretNames) {
        out.push(`  ${name}: ${yamlQuote(envValues.get(name) ?? "")}`)
        seen.add(name)
      }
      continue
    }
    const envLine = /^(\s+)([A-Z0-9_]+):/.exec(line)
    const key = envLine?.[2]
    if (envLine && key && envValues.has(key)) {
      out.push(`${envLine[1]}${key}: ${yamlQuote(envValues.get(key) ?? "")}`)
      seen.add(key)
      continue
    }
    out.push(line)
  }

  if (!hostsWritten) throw new Error("manifest template is missing hosts")
  for (const key of requiredEnv) {
    if (!seen.has(key))
      throw new Error(`manifest template is missing env ${key}`)
  }
  return out.join("\n")
}
