export const ApprovedSecretNames = [
  "BETTER_AUTH_SECRET",
  "DATABASE_AUTH_TOKEN",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "AI_GATEWAY_API_KEY",
  "CINZEL_ROOT_TOKEN",
  "ATTACHMENTS_S3_ACCESS_KEY_ID",
  "ATTACHMENTS_S3_SECRET_ACCESS_KEY",
] as const

/**
 * CIN-89: vault name of the live-RPC bridge secret. The distribution template
 * keeps the seven approved names; this one is optional and the installer adds
 * it once only when the operator configures a hub origin. The value stays in
 * the EdgeR vault: it must never appear as an `env:` key, whatever the config.
 */
export const BridgeSecretName = "COLLAB_LIVE_RPC_SECRET"

/**
 * CIN-76: vault name of the Telegram bot token. Optional like the bridge
 * name: the installer adds it once only when the operator configures a bot
 * username, and the value stays in the EdgeR vault — the installer never
 * reads or carries it, so it must never appear as an `env:` key either.
 */
export const TelegramSecretName = "TELEGRAM_BOT_TOKEN"

/**
 * What the manifest's secrets block may declare for one optional vault name:
 * `forbidden` is the template rule (exactly the seven approved names),
 * `allowed` accepts the name once (input seen while the operator configured
 * the feature), `required` is the filled-manifest rule in that configuration
 * (the name must be present once).
 */
export type OptionalSecretState = "forbidden" | "allowed" | "required"

/** CIN-89 name kept for the bridge state; same semantics, same values. */
export type BridgeSecretPolicy = OptionalSecretState

/** The installer accepts the template's block YAML syntax and fails closed on other forms. */
export function manifestSecretNames(template: string): string[] {
  for (let index = 0; index < template.length; index += 1) {
    const code = template.charCodeAt(index)
    if (
      code === 0xfeff ||
      (code < 0x20 &&
        code !== 0x09 &&
        code !== 0x0a &&
        !(code === 0x0d && template[index + 1] === "\n")) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      throw new Error(
        "manifest must not contain BOM or unsupported control characters",
      )
    }
  }
  const names: string[] = []
  let inSecrets = false
  let secretsSeen = false
  for (const line of template.replaceAll("\r\n", "\n").split("\n")) {
    if (
      /^[^ \t]/.test(line) &&
      !line.startsWith("#") &&
      !/^[A-Za-z][A-Za-z0-9]*:/.test(line)
    ) {
      throw new Error("manifest requires plain top-level keys")
    }
    if (/^secrets:/.test(line)) {
      if (secretsSeen) throw new Error("manifest secrets block must not repeat")
      secretsSeen = true
      if (!/^secrets:[ \t]*$/.test(line)) {
        throw new Error("manifest secrets must be a block list")
      }
      inSecrets = true
      continue
    }
    if (/^[^ \t]/.test(line) && !line.startsWith("#")) inSecrets = false
    if (!inSecrets || /^[ \t]*(#.*)?$/.test(line)) continue
    const name = /^[ \t]+-[ \t]+([A-Z_][A-Z0-9_]*)[ \t]*$/.exec(line)?.[1]
    if (!name) throw new Error("invalid manifest secret name")
    names.push(name)
  }
  return names
}

export function assertNoSecretEnvCollision(template: string): void {
  // The bridge and Telegram names join the collision set unconditionally:
  // their values come from the vault in any configuration, so no manifest may
  // carry either in env, configured or not.
  const names = new Set<string>([
    ...ApprovedSecretNames,
    BridgeSecretName,
    TelegramSecretName,
    ...manifestSecretNames(template),
  ])
  let inEnv = false
  for (const line of template.replaceAll("\r\n", "\n").split("\n")) {
    if (/^env:/.test(line)) {
      if (!/^env:[ \t]*$/.test(line)) {
        throw new Error("manifest env must be a block mapping")
      }
      inEnv = true
      continue
    }
    if (/^[^ \t]/.test(line) && !line.startsWith("#")) inEnv = false
    if (!inEnv || /^[ \t]*(#.*)?$/.test(line)) continue
    const key = /^[ \t]+(["']?)([A-Z_][A-Z0-9_]*)\1[ \t]*:/.exec(line)?.[2]
    if (!key) throw new Error("invalid manifest env key")
    if (names.has(key)) {
      throw new Error(`manifest secret ${key} must not also appear in env`)
    }
  }
}

export function assertManifestSecrets(
  template: string,
  bridge: BridgeSecretPolicy = "forbidden",
  telegram: OptionalSecretState = "forbidden",
): void {
  const names = manifestSecretNames(template)
  const optional: ReadonlyArray<readonly [string, OptionalSecretState]> = [
    [BridgeSecretName, bridge],
    [TelegramSecretName, telegram],
  ]
  const approved = new Set<string>(ApprovedSecretNames)
  const required: string[] = [...ApprovedSecretNames]
  for (const [name, state] of optional) {
    if (state !== "forbidden") approved.add(name)
    if (state === "required") required.push(name)
  }
  const seen = new Set(names)
  const missing = required.filter((name) => !seen.has(name))
  const repeated = names.filter((name, index) => names.indexOf(name) !== index)
  const extra = names.filter((name) => !approved.has(name))
  if (missing.length || repeated.length || extra.length) {
    throw new Error(
      `manifest secrets mismatch: missing [${missing.join(", ")}]; repeated [${[...new Set(repeated)].join(", ")}]; extra [${[...new Set(extra)].join(", ")}]`,
    )
  }
}
