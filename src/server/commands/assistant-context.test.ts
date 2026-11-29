import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { eq } from "drizzle-orm"
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql"
import { describe, expect, test } from "vitest"
import { issueSearchQueryMax } from "@/lib/issue-query"
import * as schema from "@/server/db/schema"
import { artifact, issue, team } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  applyMigrations,
  defaultMigrationsDir,
} from "../../../scripts/migrate-libsql"
import { createArtifact } from "./artifact"
import {
  ASSISTANT_CONTEXT_TYPE_LIMIT,
  foldSearchText,
  resolveAssistantContext,
  searchAssistantContext,
} from "./assistant-context"
import { createInitiative } from "./initiative"
import { createIssue, moveIssuesToTeam } from "./issue"
import { createProject } from "./project"
import type { AppDatabase } from "./types"
import { createTeam } from "./workspace"

const base = new Date("2026-10-16T12:00:00Z")
const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000)

/**
 * A libSQL database on a temporary file: production runs libSQL, whose
 * parser and functions can differ from the in-memory driver.
 */
async function createLocalLibsqlDb(
  queries: string[] = [],
  patterns: string[] = [],
) {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-context-libsql-"))
  const client = createClient({ url: `file:${join(directory, "test.db")}` })
  const close = () => {
    client.close()
    rmSync(directory, { force: true, recursive: true })
  }
  try {
    await applyMigrations(client, defaultMigrationsDir())
    return {
      close,
      db: drizzleLibsql(client, {
        logger: {
          logQuery: (query, params) => {
            queries.push(query)
            for (const param of params) {
              if (
                typeof param === "string" &&
                param.startsWith("*") &&
                param.endsWith("*")
              )
                patterns.push(param)
            }
          },
        },
        schema,
      }) as AppDatabase,
    }
  } catch (error) {
    close()
    throw error
  }
}

async function seed(db: AppDatabase) {
  const owner = await seedOwner(db, { now: base })
  const newIssue = (title: string, minute = 0) =>
    createIssue(db, {
      actor: owner.actor,
      now: at(minute),
      teamId: owner.teamId,
      title,
    })
  return { newIssue, owner }
}

describe("searchAssistantContext", () => {
  test("matches every type case-insensitively, labelled like the picker", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Cache Layer",
      now: at(1),
    })
    const created = await newIssue("Warm the cache", 2)
    const doc = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: at(3),
      title: "Cache spec",
    })
    const goal = await createInitiative(db, {
      actor: owner.actor,
      name: "Faster CACHE",
      now: at(4),
    })
    await newIssue("Unrelated", 5)

    const hits = await searchAssistantContext(db, owner.actor, { q: "cache" })
    expect(hits).toEqual([
      {
        id: project.id,
        label: "Cache Layer",
        type: "project",
        value: `project:${project.id}`,
      },
      {
        id: created.id,
        label: `${created.key} · Warm the cache`,
        type: "issue",
        value: `issue:${created.id}`,
      },
      {
        id: doc.id,
        label: "Cache spec",
        type: "artifact",
        value: `artifact:${doc.id}`,
      },
      {
        id: goal.id,
        label: "Faster CACHE",
        type: "initiative",
        value: `initiative:${goal.id}`,
      },
    ])
  })

  test("resolves a moved issue's old key through the permanent alias (DJA-639)", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
      now: at(1),
    })
    const created = await newIssue("Cache warm", 2)
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [created.id],
      now: at(3),
      teamId: dest.id,
    })

    // The old key answers with the current key in the label, exactly like
    // a current key would.
    expect(
      await searchAssistantContext(db, owner.actor, { q: "PLA-1" }),
    ).toEqual([
      {
        id: created.id,
        label: `AIE-1 · Cache warm`,
        type: "issue",
        value: `issue:${created.id}`,
      },
    ])
  })

  test("lists the current exact key before the alias when the team key is reused", async () => {
    // The contract's future state: the original team's key is reused by a
    // new team, so the moved issue's alias and another issue's current key
    // are both PLA-1. The current holder comes first, whatever the
    // updatedAt (the alias issue is the newer one here).
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
      now: at(4),
    })
    const moved = await createIssue(db, {
      actor: owner.actor,
      now: at(1),
      teamId: owner.teamId,
      title: "Moved",
    })
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [moved.id],
      now: at(5),
      teamId: dest.id,
    })
    // Reuse the original team's key on a new team; the replacement's new
    // issue takes PLA-1 as its current key while the moved issue keeps it
    // as its alias. The current issue is older than the alias one.
    await db.update(team).set({ key: "OLD" }).where(eq(team.id, owner.teamId))
    const replacement = await createTeam(db, {
      actor: owner.actor,
      key: "PLA",
      name: "Replacement",
      now: at(6),
    })
    const current = await createIssue(db, {
      actor: owner.actor,
      now: at(3),
      teamId: replacement.id,
      title: "Current",
    })
    expect(current.key).toBe("PLA-1")

    expect(
      await searchAssistantContext(db, owner.actor, { q: "PLA-1" }),
    ).toEqual([
      {
        id: current.id,
        label: "PLA-1 · Current",
        type: "issue",
        value: `issue:${current.id}`,
      },
      {
        id: moved.id,
        label: "AIE-1 · Moved",
        type: "issue",
        value: `issue:${moved.id}`,
      },
    ])
  })

  test("never returns or resolves another workspace's rows", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const other = await seedOwner(db, { now: base })
    const foreignIssue = await createIssue(db, {
      actor: other.actor,
      now: at(1),
      teamId: other.teamId,
      title: "Secret roadmap",
    })
    const foreignProject = await createProject(db, {
      actor: other.actor,
      name: "Secret project",
      now: at(1),
    })
    const foreignDoc = await createArtifact(db, other.actor, {
      kind: "spec",
      title: "Secret doc",
    })
    const foreignGoal = await createInitiative(db, {
      actor: other.actor,
      name: "Secret goal",
    })

    expect(
      await searchAssistantContext(db, owner.actor, { q: "secret" }),
    ).toEqual([])
    expect(await searchAssistantContext(db, owner.actor, {})).toEqual([])
    // The key of the foreign issue (same team key "PLA") is not a match.
    expect(
      await searchAssistantContext(db, owner.actor, { q: foreignIssue.key }),
    ).toEqual([])
    for (const [type, id] of [
      ["issue", foreignIssue.id],
      ["project", foreignProject.id],
      ["artifact", foreignDoc.id],
      ["initiative", foreignGoal.id],
    ] as const) {
      expect(await resolveAssistantContext(db, owner.actor, { id, type })).toBe(
        null,
      )
      expect(
        await resolveAssistantContext(db, other.actor, { id, type }),
      ).not.toBeNull()
    }
  })

  test("drops trashed and archived issues and documents", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    const live = await newIssue("Report live", 1)
    const trashed = await newIssue("Report trashed", 2)
    const archived = await newIssue("Report archived", 3)
    await db
      .update(issue)
      .set({ deletedAt: at(10) })
      .where(eq(issue.id, trashed.id))
    await db
      .update(issue)
      .set({ archivedAt: at(10) })
      .where(eq(issue.id, archived.id))
    const liveDoc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Report doc",
    })
    const trashedDoc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Report doc trashed",
    })
    const archivedDoc = await createArtifact(db, owner.actor, {
      kind: "spec",
      status: "archived",
      title: "Report doc archived",
    })
    await db
      .update(artifact)
      .set({ deletedAt: at(10) })
      .where(eq(artifact.id, trashedDoc.id))

    const ids = (await searchAssistantContext(db, owner.actor, { q: "report" }))
      .map((row) => row.id)
      .sort()
    expect(ids).toEqual([live.id, liveDoc.id].sort())
    const defaults = (await searchAssistantContext(db, owner.actor, {})).map(
      (row) => row.id,
    )
    expect(defaults).not.toContain(trashed.id)
    expect(defaults).not.toContain(archived.id)
    expect(defaults).not.toContain(trashedDoc.id)
    expect(defaults).not.toContain(archivedDoc.id)
    // Trashed rows never resolve; archived ones do, so a past run about an
    // archived issue or document keeps its label.
    for (const [type, id] of [
      ["issue", trashed.id],
      ["artifact", trashedDoc.id],
    ] as const) {
      expect(await resolveAssistantContext(db, owner.actor, { id, type })).toBe(
        null,
      )
    }
    for (const [type, id] of [
      ["issue", archived.id],
      ["artifact", archivedDoc.id],
    ] as const) {
      expect(
        (await resolveAssistantContext(db, owner.actor, { id, type }))?.id,
      ).toBe(id)
    }
  })

  test("treats % and _ in the query as literal characters", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    const percent = await newIssue("Coverage at 100% now", 1)
    const underscore = await newIssue("Rename snake_case keys", 2)
    await newIssue("Coverage at 1000 now", 3)
    await newIssue("Rename snakeXcase keys", 4)
    await newIssue("Back\\slash path", 5)

    const byPercent = await searchAssistantContext(db, owner.actor, {
      q: "100%",
    })
    expect(byPercent.map((row) => row.id)).toEqual([percent.id])
    const byUnderscore = await searchAssistantContext(db, owner.actor, {
      q: "e_c",
    })
    expect(byUnderscore.map((row) => row.id)).toEqual([underscore.id])
    expect(
      await searchAssistantContext(db, owner.actor, { q: "%" }),
    ).toHaveLength(1)
    // A lone combining mark folds to nothing and matches nothing.
    expect(
      await searchAssistantContext(db, owner.actor, { q: "\u0301" }),
    ).toEqual([])
    expect(
      (await searchAssistantContext(db, owner.actor, { q: "k\\s" })).map(
        (row) => row.label,
      ),
    ).toEqual([expect.stringContaining("Back\\slash")])
  })

  test.each(["sqlite", "libsql"] as const)(
    "%s ignores accents and case on both sides, every type",
    async (driver) => {
      const local =
        driver === "libsql" ? await createLocalLibsqlDb() : undefined
      const db = local?.db ?? createMemoryDb()
      try {
        const { newIssue, owner } = await seed(db)
        const project = await createProject(db, {
          actor: owner.actor,
          name: "Migração de dados",
          now: at(1),
        })
        const created = await newIssue("ÁREA de VALIDAÇÃO", 2)
        // Decomposed (NFD) text: a base letter followed by a combining mark.
        const decomposed = await newIssue("Revisão da validação", 3)
        const doc = await createArtifact(db, owner.actor, {
          kind: "spec",
          now: at(4),
          title: "Especificação",
        })
        const goal = await createInitiative(db, {
          actor: owner.actor,
          name: "Expansão",
          now: at(5),
        })
        const prefixed = await newIssue("Validade do token", 6)

        const ids = async (q: string) =>
          (await searchAssistantContext(db, owner.actor, { q })).map(
            (row) => row.id,
          )
        expect(await ids("migracao")).toEqual([project.id])
        expect(await ids("MIGRAÇÃO")).toEqual([project.id])
        expect(await ids("area")).toEqual([created.id])
        // Most recently updated first: neither title starts with the query.
        expect(await ids("validacao")).toEqual([decomposed.id, created.id])
        expect(await ids("Validação")).toEqual([decomposed.id, created.id])
        expect(await ids("especificacao")).toEqual([doc.id])
        expect(await ids("EXPANSAO")).toEqual([goal.id])
        expect(await ids("revisao")).toEqual([decomposed.id])
        // A folded title that starts with the query still ranks first.
        expect(await ids("VÁLIDA")).toEqual([
          prefixed.id,
          decomposed.id,
          created.id,
        ])
      } finally {
        local?.close()
      }
    },
  )

  test.each(["sqlite", "libsql"] as const)(
    "%s folds extended Latin, Greek, Cyrillic and ligatures on both sides",
    async (driver) => {
      const local =
        driver === "libsql" ? await createLocalLibsqlDb() : undefined
      const db = local?.db ?? createMemoryDb()
      try {
        const { newIssue, owner } = await seed(db)
        const cases = [
          ["Češký", ["cesky", "ČESKÝ"]],
          ["ŠEŠKY", ["sesky", "šešky"]],
          ["Łódź", ["lodz", "ŁÓDŹ"]],
          ["Øresund", ["oresund", "ØRESUND"]],
          ["Straße", ["strasse", "STRASSE"]],
          ["Strasse", ["straße", "STRAẞE"]],
          ["Æsop", ["aesop", "ÆSOP"]],
          ["Aesop", ["æsop"]],
          ["Œuvre", ["oeuvre", "ŒUVRE"]],
          ["Oeuvre", ["œuvre"]],
          ["Αθήνα", ["ΑΘΗΝΑ", "αθηνα"]],
          ["одесса", ["ОДЕССА"]],
          ["ёлка", ["елка", "ЁЛКА"]],
          ["a\u030c", ["ǎ", "a"]],
          ["đħıłŀøŧ", ["dhillot", "ĐĦIŁĿØŦ"]],
          ["őąėİ", ["oaei"]],
          ["άϊς", ["αισ", "ΑΙΣ"]],
          ["йї", ["иі", "ЙЇ"]],
          ["literal*?[", ["*?["]],
        ] as const
        for (const [index, [title, queries]] of cases.entries()) {
          // A unique suffix keeps the assertions independent of other fixtures.
          const suffix = ` fixture${index}`
          const created = await newIssue(title + suffix)
          const project = await createProject(db, {
            actor: owner.actor,
            name: title + suffix,
          })
          const doc = await createArtifact(db, owner.actor, {
            kind: "spec",
            title: title + suffix,
          })
          const goal = await createInitiative(db, {
            actor: owner.actor,
            name: title + suffix,
          })
          for (const q of queries) {
            const hits = await searchAssistantContext(db, owner.actor, {
              q: q + suffix,
            })
            expect
              .soft(hits.map((row) => row.id).sort(), `${title}: ${q}`)
              .toEqual([created.id, project.id, doc.id, goal.id].sort())
          }
        }
      } finally {
        local?.close()
      }
    },
  )

  test.each(["sqlite", "libsql"] as const)(
    "%s preserves literal code points outside the generated folding classes",
    async (driver) => {
      const local =
        driver === "libsql" ? await createLocalLibsqlDb() : undefined
      const db = local?.db ?? createMemoryDb()
      try {
        const { newIssue, owner } = await seed(db)
        for (const [title, q, misses] of [
          ["🏳️‍🌈 roadmap", "🏳️‍🌈", ["🏳‍🌈"]],
          ["한국 출시", "한국", ["한국".normalize("NFD")]],
          ["ԱԲԳ plano", "ԱԲԳ", ["աբգ"]],
          ["e\u0323 plano", "e\u0323 plano", ["e plano", "e\u0324 plano"]],
        ] as const) {
          const created = await newIssue(title)
          const project = await createProject(db, {
            actor: owner.actor,
            name: title,
          })
          const doc = await createArtifact(db, owner.actor, {
            kind: "spec",
            title,
          })
          const goal = await createInitiative(db, {
            actor: owner.actor,
            name: title,
          })
          const hits = await searchAssistantContext(db, owner.actor, { q })
          expect
            .soft(hits.map((row) => row.id).sort(), title)
            .toEqual([created.id, project.id, doc.id, goal.id].sort())
          for (const miss of misses) {
            expect
              .soft(
                await searchAssistantContext(db, owner.actor, { q: miss }),
                miss,
              )
              .toEqual([])
          }
        }
      } finally {
        local?.close()
      }
    },
  )

  test.each(["sqlite", "libsql"] as const)(
    "%s matches Extended-B and Additional letters symmetrically and keeps unsupported marks literal",
    async (driver) => {
      const local =
        driver === "libsql" ? await createLocalLibsqlDb() : undefined
      const db = local?.db ?? createMemoryDb()
      try {
        const { newIssue, owner } = await seed(db)
        for (const [title, queries, misses] of [
          ["ǎ plano", ["ǎ plano", "a plano", "a"], []],
          ["a\u030c plano", ["ǎ plano", "a plano", "ǎ", "a"], []],
          ["ḗ entrega", ["ḗ entrega", "e entrega", "e"], []],
          ["ẽ entrega", ["ẽ entrega", "e entrega", "e"], []],
          ["e entrega", ["ḗ entrega", "ẽ entrega", "ḗ", "ẽ"], []],
          ["ệ plano", ["ệ plano"], ["e", "e plano"]],
        ] as const) {
          const created = await newIssue(title)
          for (const q of queries) {
            const hits = await searchAssistantContext(db, owner.actor, { q })
            expect
              .soft(
                hits.map((row) => row.id),
                `${title}: ${q}`,
              )
              .toContain(created.id)
          }
          for (const q of misses) {
            const hits = await searchAssistantContext(db, owner.actor, { q })
            expect
              .soft(
                hits.map((row) => row.id),
                `${title}: ${q}`,
              )
              .not.toContain(created.id)
          }
        }
      } finally {
        local?.close()
      }
    },
  )

  test("every folded letter belongs to its base's actual SQL GLOB class", async () => {
    const patterns: string[] = []
    const local = await createLocalLibsqlDb([], patterns)
    try {
      const { owner } = await seed(local.db)
      const folds = new Map<string, string>()
      for (const [start, end] of [
        [0x41, 0x7a],
        [0xc0, 0x24f],
        [0x370, 0x4ff],
        [0x1e00, 0x1eff],
      ]) {
        for (let code = start; code <= end; code += 1) {
          const letter = String.fromCodePoint(code)
          if (/\p{L}/u.test(letter)) folds.set(letter, foldSearchText(letter))
        }
      }
      const bases = [
        ...new Set(
          [...folds.values()].filter((base) => [...base].length === 1),
        ),
      ]
      patterns.length = 0
      for (let index = 0; index < bases.length; index += issueSearchQueryMax) {
        await searchAssistantContext(local.db, owner.actor, {
          q: bases.slice(index, index + issueSearchQueryMax).join(""),
        })
      }
      const classes = new Map<string, string>()
      for (const pattern of patterns) {
        for (const [_, letters] of pattern.matchAll(/\[([^\]]+)\]/g)) {
          const first = [...letters][0]
          if (first !== undefined) classes.set(foldSearchText(first), letters)
        }
      }
      expect(classes.size).toBeGreaterThan(0)
      for (const [letter, base] of folds) {
        if ([...base].length !== 1) continue // Ligatures expand on the column.
        const variants = classes.get(base)
        if (variants !== undefined || base !== letter) {
          expect.soft(variants, `${letter} → ${base}`).toContain(letter)
        }
      }
    } finally {
      local.close()
    }
  })

  test("libsql accepts the maximum class query with at most 24 nested replacements per column", async () => {
    const queries: string[] = []
    const local = await createLocalLibsqlDb(queries)
    try {
      const { newIssue, owner } = await seed(local.db)
      const q = "a".repeat(issueSearchQueryMax)
      const created = await newIssue(q)
      queries.length = 0
      const hits = await searchAssistantContext(local.db, owner.actor, { q })
      expect(hits.map((row) => row.id)).toEqual([created.id])
      expect(queries).toHaveLength(4)
      for (const query of queries) {
        const chains = [...query.matchAll(/(?:replace\()+/g)]
        expect(chains).toHaveLength(2)
        for (const [chain] of chains) {
          expect(chain.length / "replace(".length).toBeLessThanOrEqual(24)
        }
      }
    } finally {
      local.close()
    }
  })

  test("ranks issue key matches first, exact key ahead of key prefixes", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    // PLA-1 … PLA-12; PLA-12 is updated last, PLA-1 first.
    const created = []
    for (let index = 1; index <= 12; index += 1) {
      created.push(await newIssue(`Task ${index}`, index))
    }
    const project = await createProject(db, {
      actor: owner.actor,
      name: "PLA-11 rollout",
      now: at(30),
    })
    // PLA-13: its key is no match for "pla-11", only its title is.
    const titled = await newIssue("Mentions PLA-11 in the title", 31)

    // Exact key, then the project and the issue that only name it.
    const exact = await searchAssistantContext(db, owner.actor, {
      q: "pla-11",
    })
    expect(exact.map((row) => row.id)).toEqual([
      created[10]?.id,
      project.id,
      titled.id,
    ])

    // Exact key, then key prefixes (most recently updated first).
    const prefix = await searchAssistantContext(db, owner.actor, {
      q: "pla-1",
    })
    expect(prefix.map((row) => row.label)).toEqual([
      expect.stringMatching(/^PLA-1 /),
      expect.stringMatching(/^PLA-13 /),
      expect.stringMatching(/^PLA-12 /),
      expect.stringMatching(/^PLA-11 /),
      expect.stringMatching(/^PLA-10 /),
      "PLA-11 rollout",
    ])

    const spaced = await searchAssistantContext(db, owner.actor, {
      q: "pla 12",
    })
    expect(spaced[0]?.id).toBe(created[11]?.id)
    const bare = await searchAssistantContext(db, owner.actor, { q: "7" })
    expect(bare[0]?.id).toBe(created[6]?.id)

    // A bare team prefix is not a key: "pla" matches by text only, so the
    // project and the titled issue come back, not every PLA issue.
    const team = await searchAssistantContext(db, owner.actor, { q: "pla" })
    expect(team.map((row) => row.id)).toEqual([project.id, titled.id])
  })

  test("caps every type and keeps the total at 32", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    for (let index = 0; index < ASSISTANT_CONTEXT_TYPE_LIMIT + 3; index += 1) {
      await newIssue(`Alpha issue ${index}`, index)
      await createProject(db, {
        actor: owner.actor,
        name: `Alpha project ${index}`,
        now: at(index),
      })
      await createArtifact(db, owner.actor, {
        kind: "spec",
        now: at(index),
        title: `Alpha doc ${index}`,
      })
      await createInitiative(db, {
        actor: owner.actor,
        name: `Alpha goal ${index}`,
        now: at(index),
      })
    }
    for (const q of ["alpha", ""]) {
      const hits = await searchAssistantContext(db, owner.actor, { q })
      expect(hits).toHaveLength(ASSISTANT_CONTEXT_TYPE_LIMIT * 4)
      for (const type of ["project", "issue", "artifact", "initiative"]) {
        expect(hits.filter((row) => row.type === type)).toHaveLength(
          ASSISTANT_CONTEXT_TYPE_LIMIT,
        )
      }
    }
    const limited = await searchAssistantContext(db, owner.actor, {
      limit: 2,
      q: "alpha",
    })
    expect(limited).toHaveLength(8)
    const clamped = await searchAssistantContext(db, owner.actor, {
      limit: 1_000,
      q: "alpha",
    })
    expect(clamped).toHaveLength(32)
  })

  test("an empty query lists the most recently updated rows of each type", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    const older = await newIssue("Older", 1)
    const newer = await newIssue("Newer", 2)
    const oldProject = await createProject(db, {
      actor: owner.actor,
      name: "Old project",
      now: at(1),
    })
    const newProject = await createProject(db, {
      actor: owner.actor,
      name: "New project",
      now: at(2),
    })
    const hits = await searchAssistantContext(db, owner.actor, { q: "   " })
    expect(hits.map((row) => row.id)).toEqual([
      newProject.id,
      oldProject.id,
      newer.id,
      older.id,
    ])
  })

  test("refuses a query longer than the issue search bound", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    await expect(
      searchAssistantContext(db, owner.actor, {
        q: "x".repeat(issueSearchQueryMax + 1),
      }),
    ).rejects.toThrow("errors.issue.searchTooLong")
  })
})

describe("resolveAssistantContext", () => {
  test("labels one visible context of each type", async () => {
    const db = createMemoryDb()
    const { newIssue, owner } = await seed(db)
    const created = await newIssue("Resolve me", 1)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Resolved project",
    })
    const doc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Resolved doc",
    })
    const goal = await createInitiative(db, {
      actor: owner.actor,
      name: "Resolved goal",
    })
    expect(
      await resolveAssistantContext(db, owner.actor, {
        id: created.id,
        type: "issue",
      }),
    ).toEqual({
      id: created.id,
      label: `${created.key} · Resolve me`,
      type: "issue",
      value: `issue:${created.id}`,
    })
    expect(
      (
        await resolveAssistantContext(db, owner.actor, {
          id: project.id,
          type: "project",
        })
      )?.label,
    ).toBe("Resolved project")
    expect(
      (
        await resolveAssistantContext(db, owner.actor, {
          id: doc.id,
          type: "artifact",
        })
      )?.label,
    ).toBe("Resolved doc")
    expect(
      (
        await resolveAssistantContext(db, owner.actor, {
          id: goal.id,
          type: "initiative",
        })
      )?.label,
    ).toBe("Resolved goal")
    // A type mismatch does not resolve: an issue id is not a project.
    expect(
      await resolveAssistantContext(db, owner.actor, {
        id: created.id,
        type: "project",
      }),
    ).toBeNull()
  })
})
