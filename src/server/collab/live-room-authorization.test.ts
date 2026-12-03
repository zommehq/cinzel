import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { afterEach, describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { type AuthEnv, createAuth } from "@/server/auth"
import {
  createAgent,
  createAgentApiKey,
  updateAgent,
} from "@/server/commands/agent-member"
import { createApiKeyFor } from "@/server/commands/api-key"
import type { AppDatabase } from "@/server/commands/types"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import { apikey, user, workspaceMembership } from "@/server/db/schema"
import {
  type AppError,
  ForbiddenError,
  UnauthorizedError,
} from "@/server/errors"
import { createFileDb, type FileDb, seedOwner } from "@/server/test/memory-db"
import { authorizeLiveRoomRpc } from "./live-room-authorization"
import {
  createLiveRoomReplayGuard,
  executeLiveRoomRpc,
  type LiveRoomRpcRequest,
  type LiveRoomTargetKind,
  signLiveRoomRpc,
} from "./live-room-rpc"

/**
 * Proves the business authorization of a signed live-room RPC: the transport
 * (CIN-89, `live-room-rpc.ts`) says WHO signed; only the live database says
 * whether the request is allowed. Every fixture issues its credential through
 * the real app command (`createApiKeyFor`) and feeds the request through the
 * real transport (`signLiveRoomRpc` → `executeLiveRoomRpc`), so the suite
 * exercises exactly the interface the hub will call — never a synthetic claim.
 */
const NOW = new Date("2026-11-30T12:00:00.000Z")
const NOW_MS = NOW.getTime()
const APP_URL = "http://localhost:3000"
const AUTH_SECRET = "live-room-auth-test-secret-0123456789abcdef"
const RPC_SECRET = "live-room-rpc-test-secret-0123456789abcdef"
const ENVELOPE_WINDOW_MS = 20_000
const fixtureDirs: string[] = []

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function scenario() {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-live-room-authz-"))
  fixtureDirs.push(dir)
  const file = join(dir, "authz.db")
  const fileDb: FileDb = createFileDb(file)
  const env: AuthEnv = {
    APP_URL,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "production",
  }
  const auth = createAuth(env)
  return { auth, db: fileDb.db, env, file, fileDb }
}

type Sc = ReturnType<typeof scenario>

async function seedWorkspace(sc: Sc, label: string, teamKey = "OWN") {
  const userId = `user-${label}-${crypto.randomUUID()}`
  await sc.db.insert(user).values({
    createdAt: NOW,
    email: `${userId}@cinzel.local`,
    emailVerified: true,
    id: userId,
    name: label,
    role: "user",
    updatedAt: NOW,
  })
  const created = await createWorkspaceWithOwner(sc.db, {
    now: NOW,
    teamKey,
    teamName: `Team ${label}`,
    userId,
    workspaceName: `Workspace ${label}`,
  })
  return { userId, workspaceId: created.workspaceId }
}

/**
 * A real agent key through the app command, with the expiry pinned to the
 * fixed authorization clock so no test depends on the wall clock.
 */
async function issueKey(
  sc: Sc,
  owner: { userId: string; workspaceId: string },
  scopes: readonly string[],
  name = "live room key",
) {
  const issued = await createApiKeyFor(sc.db, sc.auth, {
    expiresInDays: 30,
    name,
    scopes,
    userId: owner.userId,
    workspaceId: owner.workspaceId,
  })
  await sc.db
    .update(apikey)
    .set({ expiresAt: new Date(NOW_MS + 86_400_000) })
    .where(eq(apikey.id, issued.id))
  return issued
}

let nonceSeq = 0

/** Signs one envelope and runs it through the transport, returning what the
 * hub handler would receive: the verified request after `executeLiveRoomRpc`. */
async function hubRequest(input: {
  action: "read" | "write"
  credentialId: string
  kind: LiveRoomTargetKind
  targetId?: string
  userId: string
  workspaceId: string
}): Promise<LiveRoomRpcRequest> {
  nonceSeq += 1
  const base = {
    credentialId: input.credentialId,
    expiresAtMs: NOW_MS + ENVELOPE_WINDOW_MS,
    issuedAtMs: NOW_MS,
    nonce: `live-room-authz-nonce-${nonceSeq}-padded`,
    secret: RPC_SECRET,
    target: { id: input.targetId ?? `target-${input.kind}`, kind: input.kind },
    userId: input.userId,
    workspaceId: input.workspaceId,
  }
  const signed = await signLiveRoomRpc(
    input.action === "write"
      ? {
          ...base,
          action: "write" as const,
          baseHash: "ab".repeat(32),
          content: "# conteúdo assinado",
        }
      : { ...base, action: "read" as const },
  )
  let captured: LiveRoomRpcRequest | undefined
  const result = await executeLiveRoomRpc(signed, {
    handler: async (request) => {
      captured = request
      return { output: null, status: "ok" }
    },
    nowMs: () => NOW_MS,
    replay: createLiveRoomReplayGuard(),
    secret: RPC_SECRET,
  })
  expect(result.status).toBe("ok")
  if (!captured) throw new Error("the hub handler captured no request")
  return captured
}

function authorize(
  db: AppDatabase,
  input: Parameters<typeof hubRequest>[0],
  nowMs: () => number = () => NOW_MS,
) {
  return hubRequest(input).then((request) =>
    authorizeLiveRoomRpc(request, db, nowMs),
  )
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected authorizeLiveRoomRpc to reject")
}

function serialize(error: unknown) {
  const appError = error as AppError
  return {
    code: appError.code,
    key: appError.key,
    message: appError.message,
    name: appError.name,
    status: appError.status,
  }
}

describe("caminho verde pela interface do hub", () => {
  test("a chave de um membro agente perde o acesso ao desativá-lo", async () => {
    const sc = scenario()
    try {
      const owner = await seedOwner(sc.db)
      const agent = await createAgent(sc.db, {
        actor: owner.actor,
        name: "Agente de teste do hub",
      })
      const key = await createAgentApiKey(sc.db, sc.auth, {
        actor: owner.actor,
        agentId: agent.id,
        expiresInDays: 1,
        name: "Chave de teste do hub",
        scopes: ["workspace:read"],
      })
      await sc.db
        .update(apikey)
        .set({ expiresAt: new Date(NOW_MS + 86_400_000) })
        .where(eq(apikey.id, key.id))
      const request = {
        action: "read" as const,
        credentialId: key.id,
        kind: "project" as const,
        userId: agent.id,
        workspaceId: owner.workspaceId,
      }
      expect(await authorize(sc.db, request)).toMatchObject({
        kind: "ai_agent",
        role: "member",
        userId: agent.id,
        workspaceId: owner.workspaceId,
      })
      await updateAgent(sc.db, {
        actor: owner.actor,
        agentId: agent.id,
        banned: true,
      })
      await expect(authorize(sc.db, request)).rejects.toBeInstanceOf(
        UnauthorizedError,
      )
    } finally {
      sc.fileDb.close()
    }
  })

  test("uma credencial válida autoriza e devolve o actor gerado do banco", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "verde")
      const issued = await issueKey(sc, owner, ["workspace:read", "agent:read"])
      const actor = await authorize(sc.db, {
        action: "read",
        credentialId: issued.id,
        kind: "project",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(actor).toEqual({
        credentialId: issued.id,
        credentialName: "live room key",
        email: `${owner.userId}@cinzel.local`,
        kind: "ai_agent",
        role: "owner",
        scopes: ["workspace:read", "agent:read"],
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    } finally {
      sc.fileDb.close()
    }
  })

  test("o actor reflete a membership atual, não a adesão do momento da assinatura", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "papel")
      const issued = await issueKey(sc, owner, ["workspace:read"])
      const first = await authorize(sc.db, {
        action: "read",
        credentialId: issued.id,
        kind: "project",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(first.role).toBe("owner")
      await sc.db
        .update(workspaceMembership)
        .set({ role: "member" })
        .where(eq(workspaceMembership.userId, owner.userId))
      const second = await authorize(sc.db, {
        action: "read",
        credentialId: issued.id,
        kind: "project",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(second.role).toBe("member")
    } finally {
      sc.fileDb.close()
    }
  })
})

describe("matriz de escopo pelo catálogo MCP", () => {
  const MATRIX: Array<{
    action: "read" | "write"
    decoy: ApiScope
    granted: ApiScope
    kind: LiveRoomTargetKind
  }> = [
    {
      action: "read",
      decoy: "issues:read",
      granted: "artifacts:read",
      kind: "artifact",
    },
    {
      action: "write",
      decoy: "projects:write",
      granted: "artifacts:write",
      kind: "artifact",
    },
    {
      action: "read",
      decoy: "artifacts:read",
      granted: "workspace:read",
      kind: "initiative",
    },
    {
      action: "write",
      decoy: "projects:write",
      granted: "initiatives:write",
      kind: "initiative",
    },
    {
      action: "read",
      decoy: "issues:read",
      granted: "workspace:read",
      kind: "project",
    },
    {
      action: "write",
      decoy: "initiatives:write",
      granted: "projects:write",
      kind: "project",
    },
  ]

  for (const row of MATRIX) {
    test(`${row.action} de ${row.kind} é autorizado apenas por ${row.granted}`, async () => {
      const sc = scenario()
      try {
        const owner = await seedWorkspace(
          sc,
          `matriz-${row.kind}-${row.action}`,
        )
        const granted = await issueKey(sc, owner, [row.granted])
        const actor = await authorize(sc.db, {
          action: row.action,
          credentialId: granted.id,
          kind: row.kind,
          userId: owner.userId,
          workspaceId: owner.workspaceId,
        })
        expect(actor.credentialId).toBe(granted.id)

        const decoy = await issueKey(sc, owner, [row.decoy], "chave decoy")
        const error = await rejection(
          authorize(sc.db, {
            action: row.action,
            credentialId: decoy.id,
            kind: row.kind,
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          }),
        )
        expect(error, `decoy ${row.decoy}`).toBeInstanceOf(ForbiddenError)
        expect(serialize(error)).toEqual({
          code: "FORBIDDEN",
          key: "errors.common.forbidden",
          message: "errors.common.forbidden",
          name: "ForbiddenError",
          status: 403,
        })
      } finally {
        sc.fileDb.close()
      }
    })
  }
})

describe("identidade assinada não basta: falhas são indistinguíveis", () => {
  test("cada credencial inválida responde o mesmo 401, com controle verde", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "recusas")
      const other = await seedWorkspace(sc, "outra")
      // Um segundo workspace do mesmo usuário: a membership existe lá, o que
      // derruba a recusa abaixo é o vínculo da chave, nunca a ausência dela.
      const second = await createWorkspaceWithOwner(sc.db, {
        now: NOW,
        teamKey: "TWO",
        teamName: "Team dois",
        userId: owner.userId,
        workspaceName: "Workspace dois",
      })

      const revoked = await issueKey(sc, owner, ["workspace:read"], "revogada")
      await sc.db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, revoked.id))

      const banned = await seedWorkspace(sc, "banido")
      const bannedKey = await issueKey(sc, banned, ["workspace:read"])
      await sc.db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, banned.userId))

      const removed = await seedWorkspace(sc, "saiu")
      const removedKey = await issueKey(sc, removed, ["workspace:read"])
      await sc.db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, removed.userId))

      const foreignKey = await issueKey(sc, other, ["workspace:read"])

      // Row with a foreign configuration: the id exists, the config does not.
      const foreignConfig = "key-config-default"
      await sc.db.insert(apikey).values({
        configId: "default",
        createdAt: NOW,
        enabled: true,
        id: foreignConfig,
        key: "hash-nao-usado",
        metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
        name: "chave de outra configuração",
        permissions: JSON.stringify({ workspace: ["read"] }),
        referenceId: owner.userId,
        updatedAt: NOW,
      })

      const malformed = await issueKey(
        sc,
        owner,
        ["workspace:read"],
        "metadados",
      )
      await sc.db
        .update(apikey)
        .set({ metadata: "isso não é json" })
        .where(eq(apikey.id, malformed.id))

      const noWorkspace = await issueKey(
        sc,
        owner,
        ["workspace:read"],
        "sem workspace",
      )
      await sc.db
        .update(apikey)
        .set({ metadata: JSON.stringify({}) })
        .where(eq(apikey.id, noWorkspace.id))

      const numericWorkspace = await issueKey(
        sc,
        owner,
        ["workspace:read"],
        "workspace numérico",
      )
      await sc.db
        .update(apikey)
        .set({ metadata: JSON.stringify({ workspaceId: 7 }) })
        .where(eq(apikey.id, numericWorkspace.id))

      const valid = await issueKey(sc, owner, ["workspace:read"], "válida")

      const cases: Array<[string, Parameters<typeof hubRequest>[0]]> = [
        [
          "revogada",
          {
            action: "read",
            credentialId: revoked.id,
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
        [
          "usuário banido",
          {
            action: "read",
            credentialId: bannedKey.id,
            kind: "project",
            userId: banned.userId,
            workspaceId: banned.workspaceId,
          },
        ],
        [
          "membership perdida",
          {
            action: "read",
            credentialId: removedKey.id,
            kind: "project",
            userId: removed.userId,
            workspaceId: removed.workspaceId,
          },
        ],
        [
          "assinada para outro workspace",
          {
            action: "read",
            credentialId: valid.id,
            kind: "project",
            userId: owner.userId,
            workspaceId: second.workspaceId,
          },
        ],
        [
          "credencial de outro usuário",
          {
            action: "read",
            credentialId: foreignKey.id,
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
        [
          "credencial inexistente",
          {
            action: "read",
            credentialId: "key-que-nao-existe",
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
        [
          "chave de configuração inválida",
          {
            action: "read",
            credentialId: foreignConfig,
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
        [
          "metadados malformado",
          {
            action: "read",
            credentialId: malformed.id,
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
        [
          "metadados sem workspace",
          {
            action: "read",
            credentialId: noWorkspace.id,
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
        [
          "workspace de metadados não textual",
          {
            action: "read",
            credentialId: numericWorkspace.id,
            kind: "project",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          },
        ],
      ]

      const expected = serialize(new UnauthorizedError())
      for (const [label, input] of cases) {
        const error = await rejection(authorize(sc.db, input))
        expect(error, label).toBeInstanceOf(UnauthorizedError)
        expect(serialize(error), label).toEqual(expected)
      }

      // Controle: a mesma base continua autorizando a chave íntegra.
      const actor = await authorize(sc.db, {
        action: "read",
        credentialId: valid.id,
        kind: "project",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(actor.kind).toBe("ai_agent")
    } finally {
      sc.fileDb.close()
    }
  })
})

describe("prazo da credencial no relógio da autorização", () => {
  test("a mesma credencial vale antes do prazo e não vale depois", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "prazo")
      const issued = await issueKey(sc, owner, ["workspace:read"])
      await sc.db
        .update(apikey)
        .set({ expiresAt: new Date(NOW_MS + 60_000) })
        .where(eq(apikey.id, issued.id))
      const input = {
        action: "read" as const,
        credentialId: issued.id,
        kind: "project" as const,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      }
      const before = await authorize(sc.db, input, () => NOW_MS)
      expect(before.credentialId).toBe(issued.id)
      const error = await rejection(
        authorize(sc.db, input, () => NOW_MS + 120_000),
      )
      expect(error).toBeInstanceOf(UnauthorizedError)
      expect(serialize(error)).toEqual(serialize(new UnauthorizedError()))
    } finally {
      sc.fileDb.close()
    }
  })
})

describe("revogação e mudança de escopo desde a autenticação no app", () => {
  test("revogar a chave no app derruba a requisição assinada, com controle", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "revog")
      const target = await issueKey(sc, owner, ["workspace:read"], "alvo")
      const control = await issueKey(sc, owner, ["workspace:read"], "controle")
      const input = (credentialId: string) => ({
        action: "read" as const,
        credentialId,
        kind: "project" as const,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      await authorize(sc.db, input(target.id))
      await sc.db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, target.id))
      const error = await rejection(authorize(sc.db, input(target.id)))
      expect(error).toBeInstanceOf(UnauthorizedError)
      const survivor = await authorize(sc.db, input(control.id))
      expect(survivor.credentialId).toBe(control.id)
    } finally {
      sc.fileDb.close()
    }
  })

  test("reduzir o escopo vale na hora; o escopo preservado permanece", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "escopo")
      const issued = await issueKey(sc, owner, [
        "workspace:read",
        "projects:write",
      ])
      const read = {
        action: "read" as const,
        credentialId: issued.id,
        kind: "project" as const,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      }
      const write = { ...read, action: "write" as const }
      await authorize(sc.db, write)
      await sc.db
        .update(apikey)
        .set({ permissions: JSON.stringify({ workspace: ["read"] }) })
        .where(eq(apikey.id, issued.id))
      const error = await rejection(authorize(sc.db, write))
      expect(error).toBeInstanceOf(ForbiddenError)
      const stillReadable = await authorize(sc.db, read)
      expect(stillReadable.scopes).toEqual(["workspace:read"])
    } finally {
      sc.fileDb.close()
    }
  })

  test("escopo fora do catálogo não autoriza nem herda nada", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "desconhecido")
      const issued = await issueKey(sc, owner, ["workspace:read"])
      await sc.db
        .update(apikey)
        .set({ permissions: JSON.stringify({ workspace: ["read", "purge"] }) })
        .where(eq(apikey.id, issued.id))
      const actor = await authorize(sc.db, {
        action: "read",
        credentialId: issued.id,
        kind: "project",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(actor.scopes).toEqual(["workspace:read"])
      const error = await rejection(
        authorize(sc.db, {
          action: "write",
          credentialId: issued.id,
          kind: "project",
          userId: owner.userId,
          workspaceId: owner.workspaceId,
        }),
      )
      expect(error).toBeInstanceOf(ForbiddenError)
    } finally {
      sc.fileDb.close()
    }
  })
})

describe("nenhum segundo débito, nenhum valor de chave carregado", () => {
  test("autorizar não mexe no contador da chave nem no seu valor armazenado", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "contador")
      const issued = await issueKey(sc, owner, ["workspace:read"])
      const sentinel = "sentinela-hash-da-chave-armazenada"
      await sc.db
        .update(apikey)
        .set({ key: sentinel, lastRequest: new Date(NOW_MS - 60_000) })
        .where(eq(apikey.id, issued.id))
      const rowBefore = await sc.db.query.apikey.findFirst({
        where: eq(apikey.id, issued.id),
      })
      expect(rowBefore?.key).toBe(sentinel)

      const actor = await authorize(sc.db, {
        action: "read",
        credentialId: issued.id,
        kind: "project",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(JSON.stringify(actor)).not.toContain(sentinel)

      const rowAfter = await sc.db.query.apikey.findFirst({
        where: eq(apikey.id, issued.id),
      })
      expect(rowAfter).toStrictEqual(rowBefore)
    } finally {
      sc.fileDb.close()
    }
  })
})

describe("escopo antes de qualquer resposta sobre a entidade", () => {
  test("escopo insuficiente responde FORBIDDEN mesmo sem sala nem entidade", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "entidade")
      const issued = await issueKey(sc, owner, ["workspace:read"])
      const error = await rejection(
        authorize(sc.db, {
          action: "write",
          credentialId: issued.id,
          kind: "artifact",
          targetId: "nao-existe",
          userId: owner.userId,
          workspaceId: owner.workspaceId,
        }),
      )
      expect(error).toBeInstanceOf(ForbiddenError)
      expect((error as AppError).code).toBe("FORBIDDEN")
    } finally {
      sc.fileDb.close()
    }
  })

  test("autorização com escopo não responde sobre a existência do alvo", async () => {
    const sc = scenario()
    try {
      const owner = await seedWorkspace(sc, "ausente")
      const issued = await issueKey(sc, owner, ["artifacts:write"])
      const actor = await authorize(sc.db, {
        action: "write",
        credentialId: issued.id,
        kind: "artifact",
        targetId: "documento-que-pode-nao-existir",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      expect(actor.credentialId).toBe(issued.id)
    } finally {
      sc.fileDb.close()
    }
  })
})
