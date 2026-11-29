// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { API_SCOPES } from "@/server/api-scopes"
import {
  issueApiKeyFromKey,
  listApiKeyAuditEventsFor,
  listApiKeysFor,
  revokeApiKeyFor,
} from "@/server/commands/api-key"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

/**
 * The accountable-agent api-key tools (M7). The actor's own key is the
 * caller: it can list and revoke its owner's keys and mint new ones within
 * its own power — never wider, never the minting scopes, never longer-lived
 * than itself (`issueApiKeyFromKey` enforces all three on the command side).
 */
export const API_KEY_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the active (not revoked) api keys of the user who owns the calling key, in every workspace, newest first: { items: [{ id, name, scopes, start (first characters), status (active or expired), expiresAt, workspaceId, createdAt, lastRequest, requestCount }], scopes } where `scopes` is the closed catalog of every scope a key can hold. The clear secret and its hash are never returned. Key ids feed revoke_api_key; use the catalog to pick scopes for create_api_key.",
    id: "list_api_keys",
    input: emptyInput,
    run: async ({ actor, db }) => {
      return {
        items: await listApiKeysFor(db, actor.userId),
        scopes: [...API_SCOPES],
      }
    },
    scope: "api_keys:read",
    title: "List api keys",
  }),
  tool({
    description:
      "Creates a child api key for the user who owns the calling key and returns { id, key, name, scopes, start, expiresAt, workspaceId, createdAt }. `key` is the one-time secret: it is shown exactly once and must be stored as a secret, since only its hash and start remain afterwards (send it as Authorization: Bearer). The child can never be wider than the caller: every requested scope must be one of the calling key's scopes and never api_keys:write or workspaces:write, and its expiry is clamped to the calling key's own deadline. Errors: FORBIDDEN errors.apiKey.scopeEscalation (drop the scope), VALIDATION errors.apiKey.expiryBeyondIssuer or errors.apiKey.expiryInvalid (lower expiresInDays), errors.apiKey.nameRequired, errors.apiKey.nameTooLong, errors.apiKey.scopesRequired; NOT_FOUND errors.workspace.notFound (the user is not a member of workspaceId).",
    id: "create_api_key",
    input: z
      .object({
        // Mirrors `createApiKeyFn`: the command owns the real limits
        // (name trim 1–80, scopes catalog, expiry 1–365 within the
        // caller's remaining validity).
        expiresInDays: z
          .number()
          .describe(
            "Lifetime in whole days, 1-365, and at most the whole days the calling key has left",
          ),
        name: z
          .string()
          .describe(
            "Label shown in the key list, trimmed, 1-80 characters (for example the agent or job using it)",
          ),
        scopes: z
          .array(
            z
              .string()
              .describe(
                "One scope from the catalog list_api_keys returns, held by the calling key",
              ),
          )
          .describe(
            "Scopes of the new key, at least one; each must be held by the calling key, and api_keys:write and workspaces:write are always refused",
          ),
        workspaceId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Workspace the new key is bound to; the user must be a member (ids from create_workspace or list_api_keys). Defaults to the calling key's workspace",
          ),
      })
      .strict(),
    run: async ({ actor, auth, db }, input) => {
      if (!auth) {
        // The context was built without an issuer: refuse, never mint.
        throw new Error("no api-key issuer in the tool context")
      }
      return issueApiKeyFromKey(db, auth, {
        callerKeyId: actor.credentialId,
        callerScopes: actor.scopes,
        expiresInDays: input.expiresInDays,
        name: input.name,
        scopes: input.scopes,
        userId: actor.userId,
        workspaceId: input.workspaceId,
      })
    },
    scope: "api_keys:write",
    title: "Create an api key",
  }),
  tool({
    description:
      "Revokes an api key owned by the user who owns the calling key and returns { id }: it is disabled (kept for history) and every call with it fails from that moment. Revoking the calling key itself is allowed. Idempotent: a key of the same owner that is already revoked returns the same { id } without changing anything, and a revoked key never becomes active again. Key ids come from list_api_keys or create_api_key. NOT_FOUND errors.apiKey.notFound: the key does not exist or belongs to another user.",
    id: "revoke_api_key",
    input: z
      .object({
        keyId: z
          .string()
          .min(1)
          .describe("Api key id from list_api_keys or create_api_key"),
      })
      .strict(),
    run: async ({ actor, db }, input) => {
      return revokeApiKeyFor(db, {
        keyId: input.keyId,
        userId: actor.userId,
      })
    },
    scope: "api_keys:write",
    title: "Revoke an api key",
  }),
  tool({
    description:
      "Lists the private audit history of the owner's api keys inside the calling key's workspace, newest first: { items: [{ id, keyId, action (created or revoked), createdAt }], nextCursor }. Never the secret, the hash, the name or the scopes; match keyId against list_api_keys. Page by passing nextCursor back as `cursor` until it is null. VALIDATION errors.common.unknown means a malformed cursor: restart without it.",
    id: "list_api_key_audit",
    input: z
      .object({
        cursor: z
          .string()
          .optional()
          .describe(
            "Opaque nextCursor of the previous page, verbatim. Omit for the newest page",
          ),
        limit: z
          .number()
          .optional()
          .describe(
            "Rows per page, clamped to 1-100 (fractions are truncated). Defaults to 50",
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) => {
      return listApiKeyAuditEventsFor(db, actor, {
        cursor: input.cursor,
        limit: input.limit,
      })
    },
    scope: "api_keys:read",
    title: "List api-key audit events",
  }),
]
