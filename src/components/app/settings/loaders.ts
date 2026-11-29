import type {
  ApiKeyAuditLoad,
  ApiKeysLoad,
  ApiKeysPageLoad,
} from "@/components/app/api-keys-settings"
import type { LabelsLoad } from "@/components/app/labels-settings"
import type { MembersLoad } from "@/components/app/members-settings"
import {
  listApiKeyAuditEventsFn,
  listApiKeysFn,
  listInvitesFn,
  listLabelsFn,
  listMembersFn,
} from "@/server/fns"

/**
 * The key list is one page among several: a failure there must not take the
 * settings layout down. The message is the i18n key domain errors travel with.
 */
function loadError(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "errors.common.unknown"
}

/**
 * A server function that failed must reject, but the client may also hand a
 * refusal body back as the value (a JSON error answer it cannot decode into
 * an error). Anything that is not the expected shape is a failed listing, so
 * the page keeps its form instead of crashing on a missing array.
 */
function refusalKey(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    const message = Reflect.get(value, "message")
    if (typeof message === "string" && message) return message
  }
  return "errors.common.unknown"
}

function isKeysListing(value: unknown): value is Omit<ApiKeysLoad, "error"> {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray(Reflect.get(value, "items")) &&
    Array.isArray(Reflect.get(value, "scopes"))
  )
}

function isAuditListing(
  value: unknown,
): value is Omit<ApiKeyAuditLoad, "error"> {
  if (typeof value !== "object" || value === null) return false
  const cursor = Reflect.get(value, "nextCursor")
  return (
    Array.isArray(Reflect.get(value, "items")) &&
    (cursor === null || typeof cursor === "string")
  )
}

export async function loadApiKeys(): Promise<ApiKeysPageLoad> {
  const [keysResult, auditResult] = await Promise.allSettled([
    listApiKeysFn(),
    listApiKeyAuditEventsFn({ data: {} }),
  ])
  const keys: ApiKeysLoad =
    keysResult.status === "fulfilled"
      ? isKeysListing(keysResult.value)
        ? { error: null, ...keysResult.value }
        : { error: refusalKey(keysResult.value), items: [], scopes: [] }
      : { error: loadError(keysResult.reason), items: [], scopes: [] }
  const audit: ApiKeyAuditLoad =
    auditResult.status === "fulfilled"
      ? isAuditListing(auditResult.value)
        ? { error: null, ...auditResult.value }
        : {
            error: refusalKey(auditResult.value),
            items: [],
            nextCursor: null,
          }
      : {
          error: loadError(auditResult.reason),
          items: [],
          nextCursor: null,
        }
  return { audit, keys }
}

/** Invites are admin-only, so a plain member gets the member list alone. */
export async function loadMembers(
  canAdminister: boolean,
): Promise<MembersLoad> {
  try {
    const [members, invites] = await Promise.all([
      listMembersFn(),
      canAdminister ? listInvitesFn() : Promise.resolve([]),
    ])
    return { error: null, invites, members }
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    return {
      error: message || "errors.common.unknown",
      invites: [],
      members: [],
    }
  }
}

/** Label catalog, archived rows included. */
export async function loadLabels(): Promise<LabelsLoad> {
  try {
    const items = await listLabelsFn({ data: { includeArchived: true } })
    return { error: null, items }
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    return { error: message || "errors.common.unknown", items: [] }
  }
}
