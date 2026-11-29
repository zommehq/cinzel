import { build } from "esbuild"
import { chromium } from "playwright"
import { expect, test } from "vitest"
import type { LivePollInput } from "@/lib/live-fields"
import { liveCursor, pollLive } from "@/server/commands/live"
import {
  archiveProject,
  createProject,
  restoreProject,
  trashProject,
} from "@/server/commands/project"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"

interface HookState {
  settled: number
  errors: string[]
  invalidations: number
  current: { liveVersion: number }
  unmount: () => void
}

test("real useLivePage refreshes on project trash and restore heartbeats", {
  timeout: 60_000,
}, async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const project = await createProject(db, {
    actor: owner.actor,
    name: "Live parent",
  })
  const input = { ...owner, projectId: project.id }
  await archiveProject(db, input)
  const cursor = await liveCursor(db, owner.actor)
  const polls: LivePollInput[] = []
  const delivered: string[][] = []
  const bundle = await build({
    bundle: true,
    define: { "process.env.NODE_ENV": '"development"' },
    format: "iife",
    platform: "browser",
    write: false,
    tsconfig: "tsconfig.json",
    plugins: [
      {
        name: "live-router-boundary",
        setup(b) {
          b.onResolve(
            { filter: /^(@tanstack\/react-router|@\/server\/fns)$/ },
            (args) => ({ path: args.path, namespace: "live-router-boundary" }),
          )
          b.onLoad(
            { filter: /.*/, namespace: "live-router-boundary" },
            (args) => ({
              contents: args.path.includes("react-router")
                ? "export function useRouter(){return window.router}"
                : 'export const pollLiveFn=()=>{throw new Error("unexpected default transport")}',
              loader: "js",
            }),
          )
        },
      },
    ],
    stdin: {
      resolveDir: process.cwd(),
      loader: "js",
      contents: `
      import {createElement,useLayoutEffect} from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {useLivePage} from "@/components/app/use-live-page"
      const w=window
      w.settled=0;w.errors=[];w.invalidations=0;w.current={liveVersion:0}
      w.router={invalidate:async()=>{w.invalidations++}}
      const poll=async input=>{try{return await w.pollDatabase(input)}catch(e){w.errors.push(e.message);throw e}finally{w.settled++}}
      function Panel(){const state=useLivePage({scope:{type:"project",id:${JSON.stringify(project.id)}},initialCursor:${JSON.stringify(cursor)},isRelevant:e=>e.targetType==="project"&&e.targetId===${JSON.stringify(project.id)},poll});useLayoutEffect(()=>{w.current=state});return null}
      const root=createRoot(document.getElementById("root"))
      w.unmount=()=>flushSync(()=>root.unmount())
      flushSync(()=>root.render(createElement(Panel)))
    `,
    },
  })
  const browser = await chromium.launch()
  const page = await browser.newPage()
  try {
    await page.exposeFunction(
      "pollDatabase",
      async (request: LivePollInput) => {
        polls.push(request)
        const result = await pollLive(db, owner.actor, request)
        delivered.push(result.events.map((e) => e.type))
        return result
      },
    )
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.waitForFunction(
      () => (window as unknown as HookState).settled >= 1,
    )
    expect(
      await page.evaluate(() => (window as unknown as HookState).invalidations),
    ).toBe(0)
    await trashProject(db, { ...input, expectedIssueCount: 0 })
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    )
    await page.waitForFunction(() => {
      const w = window as unknown as HookState
      return w.current.liveVersion >= 1 || w.errors.length > 0
    })
    expect(
      await page.evaluate(() => (window as unknown as HookState).errors),
    ).toEqual([])
    expect(polls[1]).toMatchObject({
      heartbeat: true,
      scope: { type: "project", id: project.id },
    })
    expect(delivered[1]).toContain("project.deleted")
    expect(
      await page.evaluate(() => (window as unknown as HookState).invalidations),
    ).toBe(1)
    await restoreProject(db, input)
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    )
    await page.waitForFunction(() => {
      const w = window as unknown as HookState
      return w.current.liveVersion >= 2 || w.errors.length > 0
    })
    expect(
      await page.evaluate(() => (window as unknown as HookState).errors),
    ).toEqual([])
    expect(polls[2]).toMatchObject({ heartbeat: true })
    expect(delivered[2]).toContain("project.restored")
    expect(
      await page.evaluate(() => (window as unknown as HookState).invalidations),
    ).toBe(2)
  } finally {
    try {
      await page.evaluate(() => (window as unknown as HookState).unmount?.())
    } finally {
      await browser.close()
    }
  }
})
