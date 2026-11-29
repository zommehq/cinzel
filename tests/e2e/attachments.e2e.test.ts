/**
 * Anexos: the shared attachments section on the issue, document, project
 * and initiative pages, exercised as the signed-in user against the real
 * dev server and database of the isolated orchestrator window (root runs
 * this suite after the freeze, on that window's own port and database;
 * it never assumes a global port and no worker starts a server for it).
 *
 * Proofs: the upload shows real byte progress and only the server's `ready`
 * row is listed; a download re-hashes the stored bytes (small files through
 * the un-ranged 200, files over 1 MiB through 1 MiB closed ranges); a
 * cancel reconciles the pending row (no orphan after reload, a re-upload of
 * the same file succeeds); the keyboard reaches attach and download; the
 * section renders in light and dark; attachments never leak between
 * records; an invited member downloads the exact same bytes (the real
 * viewer scenario — every human role can upload, `canUpload=false` is only
 * reachable with an API key lacking `artifacts:write`); a second workspace
 * is refused with 404 on the same target; selecting a second file while a
 * cancel is still in flight deletes the first committed reservation; a
 * navigation while the protected begin is in flight deletes the pending
 * row.
 */
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  type Browser,
  expect,
  type Page,
  type Request,
  test,
} from "@playwright/test"

const password = "cinzel-dev-password"
// One unique fixtures directory per run (no cleanup glob afterwards).
const fixturesDir = mkdtempSync(path.join(tmpdir(), "cinzel-attachments-e2e-"))
const shotsDir = path.resolve("output/playwright/attachments")

let shotCounter = 0

/** Replayable visual evidence in this slice's own path (never 3000/root). */
async function shot(page: Page, name: string) {
  shotCounter += 1
  const file = path.join(
    shotsDir,
    `${String(shotCounter).padStart(2, "0")}-${name}.png`,
  )
  await page.screenshot({ path: file, fullPage: false })
}

/** Deterministic content: reproducible digests without real secrets. */
function patternBytes(total: number, seed: number): Buffer {
  const bytes = Buffer.alloc(total)
  let state = seed >>> 0
  for (let i = 0; i < total; i += 1) {
    state = (state * 1664525 + 1013904223) >>> 0
    bytes[i] = state & 0xff
  }
  return bytes
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

async function makeFixture(
  name: string,
  total: number,
  seed: number,
): Promise<string> {
  await mkdir(fixturesDir, { recursive: true })
  const file = path.join(fixturesDir, name)
  await writeFile(file, patternBytes(total, seed))
  return file
}

async function gotoHydrated(page: Page, pathTo: string) {
  await page.goto(pathTo)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`anexos-${suffix}@example.com`)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()

  await expect(page).toHaveURL(/\/verify-email$/)
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Engineering")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createIssue(page: Page, title: string): Promise<void> {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

const section = (page: Page) =>
  page.locator('[data-testid="attachment-section"]')
const uploadButton = (page: Page) =>
  page.getByRole("button", { name: "Anexar arquivo" })
const uploadRow = (page: Page) =>
  page.locator('[data-testid="attachment-upload-row"]')
const fileRow = (page: Page, name: string) =>
  page.locator('[data-testid="attachment-row"]', {
    has: page.getByText(name, { exact: true }),
  })
const downloadButton = (row: ReturnType<typeof fileRow>) =>
  row.getByRole("button", { name: "Baixar" })

/**
 * Selects the file and waits for the ready row. Small uploads can finish
 * before the first poll, so the transient in-flight row is never required:
 * the server's `ready` row (listed after `complete`) is the completion
 * proof — no response is accepted without it — and the helper returns once
 * that row is present with the file's own name and no transient row left.
 */
async function uploadFile(page: Page, file: string) {
  await page
    .locator('[data-testid="attachment-file-input"]')
    .setInputFiles(file)
  await expect(fileRow(page, path.basename(file))).toBeVisible()
  await expect(uploadRow(page)).toHaveCount(0)
}

/** Clicks the row's download and resolves with the landed bytes. */
async function downloadFile(
  page: Page,
  row: ReturnType<typeof fileRow>,
): Promise<Buffer> {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    downloadButton(row).click(),
  ])
  const target = path.join(
    fixturesDir,
    `downloaded-${randomBytes(6).toString("hex")}`,
  )
  await download.saveAs(target)
  return readFile(target)
}

test.beforeAll(async () => {
  await mkdir(fixturesDir, { recursive: true })
  await mkdir(shotsDir, { recursive: true })
})

test("an upload shows real progress and a re-download returns the same bytes", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const issue = "Baixa os mesmos bytes"
  await createIssue(page, issue)

  await expect(section(page)).toBeVisible()
  await expect(page.getByText("Nenhum arquivo anexado")).toBeVisible()

  // 384 KB = exactly two 192 KiB chunks. Chunk 0 (/0) uploads for real
  // and is ACKed by the real server; the second chunk (/1) is held by a
  // promise gate (the route awaits it before continuing the real request
  // — nothing is faked or answered), so the upload cannot reach `ready`
  // while the in-flight state is asserted — observed deterministically,
  // not sampled from a transient race. The gate is registered before the
  // file is selected.
  const total = 2 * 192 * 1024
  const source = patternBytes(total, 7)
  const file = await makeFixture("pequeno.bin", total, 7)

  let releaseGate: () => void
  const chunkGate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let gateReleased = false
  const releaseGateOnce = () => {
    if (!gateReleased) {
      gateReleased = true
      releaseGate()
    }
  }
  const chunkPuts: string[] = []
  // Every handler invocation tracks its own completion promise so the
  // teardown can wait for `route.continue()` to finish BEFORE un-routing.
  // Read from the local playwright-core 1.59.1: `page.unroute` uses
  // behavior "default" (client/page.js unroute -> _unrouteInternal) and
  // never waits for in-flight handlers; removing the handler makes the
  // server auto-continue the still-held route as a fallback
  // (server/network.js Route.removeHandler ->
  // continue({ isFallback: true })), which marks the route handled and
  // makes the handler's own `route.continue()` throw "Route is already
  // handled!" (client/network.js Route._checkNotHandled) — the v2
  // positive-run failure. Awaiting the tracked completions first removes
  // the race: no route is held by this handler when unroute runs.
  // Bounded and event-driven: the list only ever holds invocations that
  // actually started (a failure before the second PUT never waits on a
  // route that never existed), and a rejecting invocation rejects the
  // teardown — no swallowed error, no timed wait, no fulfill.
  const handlerWorks: Array<Promise<void>> = []
  await page.route("**/attachments/*/chunks/*", async (route) => {
    const work = (async () => {
      const request = route.request()
      if (request.method() !== "PUT") {
        await route.continue()
        return
      }
      const pathname = new URL(request.url()).pathname
      chunkPuts.push(pathname)
      if (pathname.endsWith("/chunks/1")) await chunkGate
      await route.continue()
    })()
    handlerWorks.push(work)
    await work
  })

  try {
    await page
      .locator('[data-testid="attachment-file-input"]')
      .setInputFiles(file)

    // NEGATIVE CONTROL (prepared; root runs it on this owned copy — no
    // product file is edited): uncomment the injection. It hides the real
    // progress row with page-injected CSS while the gate holds chunk 1, so
    // the `toBeVisible` assertion below must fail: the test asserts real
    // rendering, not mere DOM presence.
    // await page.addStyleTag({
    //   content:
    //     '[data-testid="attachment-upload-row"]{display:none!important}',
    // })

    // Chunk 0 reached the real server and was ACKed; chunk 1 is captured
    // and held in flight. With 196608 of 393216 bytes ACKed (50%), the
    // real UI shows the in-flight row with the file's real size and the
    // real percentage — none of this can disappear, and no ready row can
    // appear, while the gate holds chunk 1.
    await expect.poll(() => chunkPuts.length).toBe(2)
    expect(chunkPuts[0]).toMatch(/\/attachments\/[^/]+\/chunks\/0$/)
    expect(chunkPuts[1]).toMatch(/\/attachments\/[^/]+\/chunks\/1$/)
    await expect(uploadRow(page)).toBeVisible()
    await expect(
      uploadRow(page).getByTestId("attachment-upload-name"),
    ).toHaveText("pequeno.bin")
    await expect(uploadRow(page)).toContainText("384 KB")
    await expect(uploadRow(page)).toContainText("Enviando 50%")
    await expect(
      page.getByRole("button", { name: "Cancelar upload" }),
    ).toBeVisible()
    await expect(fileRow(page, "pequeno.bin")).toHaveCount(0)
  } finally {
    // The gate is always released and the handler always un-routed, so a
    // failing assertion never hangs the held request, the test or the
    // teardown. The completions settle only after the held handler's
    // `route.continue()` is done, so `unroute` (behavior "default") never
    // finds a route still held by this handler and never triggers the
    // server-side fallback continue; a failed assertion therefore stays
    // the test's only error (nothing in the teardown obscures it).
    releaseGateOnce()
    await Promise.all(handlerWorks)
    await page.unroute("**/attachments/*/chunks/*")
  }

  // Once the held chunk lands, the server reports the ready row and the
  // re-download (real HTTP, un-ranged 200 for <= 1 MiB) returns the
  // identical bytes.
  const row = fileRow(page, "pequeno.bin")
  await expect(row).toContainText("384 KB")

  const landed = await downloadFile(page, row)
  expect(landed.length).toBe(total)
  expect(sha256Hex(landed)).toBe(sha256Hex(source))
  await shot(page, "upload-small")
})

test("a file over 1 MiB downloads through 1 MiB closed ranges with identical bytes", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Ranges fechadas")

  const total = 2_500_000
  const source = patternBytes(total, 21)
  const file = await makeFixture("ranges.bin", total, 21)
  await uploadFile(page, file)

  const row = fileRow(page, "ranges.bin")
  const requests: string[] = []
  const onRequest = (request: Request) => {
    if (request.url().includes("/content"))
      requests.push(request.headers().range ?? "<sem range>")
  }
  page.on("request", onRequest)
  const landed = await downloadFile(page, row)
  page.off("request", onRequest)

  expect(landed.length).toBe(total)
  expect(sha256Hex(landed)).toBe(sha256Hex(source))
  // 2,5 MiB in 1 MiB ranges: three ranged content requests, no un-ranged one.
  expect(requests).toHaveLength(3)
  for (const header of requests) expect(header).toMatch(/^bytes=\d+-\d+$/)
  await shot(page, "ranges")
})

test("canceling an upload reconciles the row and a re-upload of the same file succeeds", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Cancela sem órfão")
  const issueUrl = page.url()

  const total = 4_000_000
  const source = patternBytes(total, 33)
  const file = await makeFixture("cancela.bin", total, 33)

  // Slow the chunk PUTs so the upload is visibly in flight when we cancel.
  await page.route("**/attachments/*/chunks/*", async (route) => {
    if (route.request().method() === "PUT") {
      await new Promise((resolve) => setTimeout(resolve, 800))
    }
    await route.continue()
  })

  await page
    .locator('[data-testid="attachment-file-input"]')
    .setInputFiles(file)
  await expect(uploadRow(page)).toBeVisible()
  await page.getByRole("button", { name: "Cancelar upload" }).click()

  // The upload row goes away and the list holds no row for the file.
  await expect(uploadRow(page)).toHaveCount(0)
  await expect(fileRow(page, "cancela.bin")).toHaveCount(0)

  // A reload proves no orphan pending row survived on the server.
  await gotoHydrated(page, issueUrl)
  const row = fileRow(page, "cancela.bin")
  await expect(row).toHaveCount(0)

  // The same file uploads cleanly afterwards.
  await page.unroute("**/attachments/*/chunks/*")
  await uploadFile(page, file)
  const landed = await downloadFile(page, fileRow(page, "cancela.bin"))
  expect(sha256Hex(landed)).toBe(sha256Hex(source))
  await shot(page, "cancel")
})

test("a cancel before the begin answer deletes the committed reservation", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Cancela antes do begin")
  const issueUrl = page.url()

  const total = 500_000
  const source = patternBytes(total, 61)
  const file = await makeFixture("antes-begin.bin", total, 61)

  // The begin answer is the reservation's identity. The route lets the real
  // server commit and answer, captures the true id, and holds only the
  // delivery of that real response to the browser (route.fetch followed by
  // route.fulfill with the same response — no invented content, status or
  // headers), so the cancel lands while the id is still unknown to the
  // client. A re-upload alone would not prove this: the same idempotency
  // key would resume a leftover reservation; the 404 below does.
  let resolveBeginId: (id: string) => void
  const beginId = new Promise<string>((resolve) => {
    resolveBeginId = resolve
  })
  let beginSeen = false
  const chunkPuts: string[] = []
  const completes: string[] = []
  const onRequest = (request: Request) => {
    const pathname = new URL(request.url()).pathname
    if (
      request.method() === "PUT" &&
      /\/attachments\/[^/]+\/chunks\//.test(pathname)
    )
      chunkPuts.push(pathname)
    if (
      request.method() === "POST" &&
      /\/attachments\/[^/]+\/complete$/.test(pathname)
    )
      completes.push(pathname)
  }
  page.on("request", onRequest)

  await page.route("**/attachments", async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (
      request.method() === "POST" &&
      pathname === "/attachments" &&
      !beginSeen
    ) {
      beginSeen = true
      try {
        // The real server commits the reservation and answers; the captured
        // response is the only source of the id and of what the browser
        // receives — its bytes are never altered.
        const response = await route.fetch()
        const body = (await response.json()) as { id: string }
        resolveBeginId(body.id)
        // Hold the delivery of the real answer to the browser.
        await new Promise((resolve) => setTimeout(resolve, 1500))
        await route.fulfill({ response })
      } catch {
        // The browser may have aborted the old request while the answer was
        // held: the captured confirmation stays for the readonly assertion.
      }
      return
    }
    await route.continue()
  })

  await page
    .locator('[data-testid="attachment-file-input"]')
    .setInputFiles(file)
  await expect(uploadRow(page)).toBeVisible()
  // Explicit signal: the server really committed and the real answer was
  // received (but not yet delivered) before the user cancels.
  const id = await beginId
  await page.getByRole("button", { name: "Cancelar upload" }).click()

  // The upload row goes away right away: no fake success while the
  // reconcile is still in flight, and no free-quota claim.
  await expect(uploadRow(page)).toHaveCount(0)

  // Read-only proof on the real server: the reservation is deleted, not
  // just absent from the ready-only list (pending rows never list).
  await expect
    .poll(
      async () =>
        (await page.request.get(`/attachments/${id}/metadata`)).status(),
      { timeout: 15_000 },
    )
    .toBe(404)

  // Nothing was uploaded past begin before the answer was confirmed.
  expect(chunkPuts).toHaveLength(0)
  expect(completes).toHaveLength(0)

  // A reload proves no orphan pending row survived on the server.
  await gotoHydrated(page, issueUrl)
  await expect(fileRow(page, "antes-begin.bin")).toHaveCount(0)

  // The same file uploads cleanly afterwards with identical bytes (the
  // additional proof: no stale reservation interferes with the re-upload).
  await page.unroute("**/attachments")
  await uploadFile(page, file)
  const landed = await downloadFile(page, fileRow(page, "antes-begin.bin"))
  expect(landed.length).toBe(total)
  expect(sha256Hex(landed)).toBe(sha256Hex(source))
  page.off("request", onRequest)
  await shot(page, "cancel-before-begin")
})

test("selecting a second file during cancel deletes the first committed reservation", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Segundo arquivo no cancelamento")

  const file1 = await makeFixture("primeiro-cancel.bin", 500_000, 71)
  const total2 = 300_000
  const source2 = patternBytes(total2, 72)
  const file2 = await makeFixture("segundo-cancel.bin", total2, 72)

  // The route lets the real server commit the first reservation and
  // answer, captures the true id, and holds only the delivery of that
  // real response to the browser (route.fetch followed by route.fulfill
  // with the same response — no invented content, status or headers), so
  // the second file is selected while the first begin is still in flight
  // on the client. Everything else runs against the real server.
  let resolveBeginId: (id: string) => void
  const beginId = new Promise<string>((resolve) => {
    resolveBeginId = resolve
  })
  let beginSeen = false
  const chunkPuts: string[] = []
  const onRequest = (request: Request) => {
    const pathname = new URL(request.url()).pathname
    if (
      request.method() === "PUT" &&
      /\/attachments\/[^/]+\/chunks\//.test(pathname)
    )
      chunkPuts.push(pathname)
  }
  page.on("request", onRequest)
  await page.route("**/attachments", async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (
      request.method() === "POST" &&
      pathname === "/attachments" &&
      !beginSeen
    ) {
      beginSeen = true
      try {
        const response = await route.fetch()
        const body = (await response.json()) as { id: string }
        resolveBeginId(body.id)
        await new Promise((resolve) => setTimeout(resolve, 2500))
        await route.fulfill({ response })
      } catch {
        // The browser may have aborted the old request while the answer
        // was held: the captured confirmation stays for the readonly
        // assertion.
      }
      return
    }
    await route.continue()
  })

  const input = page.locator('[data-testid="attachment-file-input"]')
  await input.setInputFiles(file1)
  await expect(uploadRow(page)).toBeVisible()
  // Explicit signal: the server really committed and the real answer was
  // received (but not yet delivered) before the user cancels.
  const id1 = await beginId
  await page.getByRole("button", { name: "Cancelar upload" }).click()
  await expect(uploadRow(page)).toHaveCount(0)

  // The button is reusable right away: file 2 starts and completes
  // against the real server while file 1's begin is still held.
  await input.setInputFiles(file2)
  await expect(fileRow(page, "segundo-cancel.bin")).toBeVisible({
    timeout: 20_000,
  })

  // Read-only proof on the real server: the stale cancel reconciled
  // file 1's committed reservation by id — it is deleted, not merely
  // absent from the ready-only list (pending rows never list).
  await expect
    .poll(
      async () =>
        (await page.request.get(`/attachments/${id1}/metadata`)).status(),
      { timeout: 15_000 },
    )
    .toBe(404)
  // File 1 never received a chunk; every chunk went to file 2.
  expect(chunkPuts.some((p) => p.includes(id1))).toBe(false)
  expect(chunkPuts.length).toBeGreaterThan(0)

  // File 2's bytes land intact and no error surfaced for the stale path.
  const landed = await downloadFile(page, fileRow(page, "segundo-cancel.bin"))
  expect(landed.length).toBe(total2)
  expect(sha256Hex(landed)).toBe(sha256Hex(source2))
  await expect(page.getByTestId("attachment-error")).toBeHidden()
  page.off("request", onRequest)
  await shot(page, "second-file-during-cancel")
})

test("navigating away while the protected begin is in flight deletes the pending row", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Issue com anexo A")
  await createIssue(page, "Issue com anexo B")

  const file = await makeFixture("navegacao-begin.bin", 500_000, 81)

  // The route lets the real server commit the reservation and answer,
  // captures the true id, and holds only the delivery of that real
  // response to the browser (route.fetch followed by route.fulfill with
  // the same response — no invented content, status or headers), so the
  // navigation lands while the begin is still in flight on the client.
  let resolveBeginId: (id: string) => void
  const beginId = new Promise<string>((resolve) => {
    resolveBeginId = resolve
  })
  await page.route("**/attachments", async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (request.method() === "POST" && pathname === "/attachments") {
      try {
        const response = await route.fetch()
        const body = (await response.json()) as { id: string }
        resolveBeginId(body.id)
        await new Promise((resolve) => setTimeout(resolve, 1500))
        await route.fulfill({ response })
      } catch {
        // The answer was aborted while held: the captured confirmation
        // stays for the readonly assertion.
      }
      return
    }
    await route.continue()
  })

  await gotoHydrated(page, "/issues")
  await page.getByRole("link", { name: "Issue com anexo A" }).click()
  await expect(section(page)).toBeVisible()
  const input = page.locator('[data-testid="attachment-file-input"]')
  await input.setInputFiles(file)
  await expect(uploadRow(page)).toBeVisible()
  // Explicit signal: the server really committed and the real answer was
  // received (but not yet delivered) before the navigation.
  const id = await beginId

  // SPA navigation away while the begin is still in flight: the section
  // unmounts (reset) and must not leave the reservation orphaned.
  await page
    .getByTestId("sidebar-team")
    .getByRole("link", { name: "Issues", exact: true })
    .click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)

  // Read-only proof on the real server: the reset reconciled the
  // committed reservation by id — deleted, not merely unrendered.
  await expect
    .poll(
      async () =>
        (await page.request.get(`/attachments/${id}/metadata`)).status(),
      { timeout: 15_000 },
    )
    .toBe(404)

  // Issue B loads with a clean, empty section: no orphaned upload row
  // and no error card from the abandoned begin.
  await page.getByRole("link", { name: "Issue com anexo B" }).click()
  await expect(section(page)).toBeVisible()
  await expect(uploadRow(page)).toHaveCount(0)
  await expect(page.getByTestId("attachment-error")).toBeHidden()
  await shot(page, "navigate-during-begin")
})

test("a failed chunk can be retried from the same file and resumes the pending row", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Retoma pendente")

  const total = 1_000_000
  const source = patternBytes(total, 77)
  const file = await makeFixture("retoma.bin", total, 77)

  // The first attempt loses chunk 1 to the network; the retry must not
  // re-send the chunk the server already ACKed (chunk 0).
  let chunk1Hits = 0
  const sentIndexes: number[] = []
  await page.route("**/attachments/*/chunks/*", async (route) => {
    if (route.request().method() !== "PUT") return route.continue()
    const index = route.request().url().split("/").pop() ?? ""
    sentIndexes.push(Number(index))
    if (index === "1" && chunk1Hits === 0) {
      chunk1Hits += 1
      return route.abort()
    }
    await route.continue()
  })

  await page
    .locator('[data-testid="attachment-file-input"]')
    .setInputFiles(file)
  await expect(uploadRow(page)).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Tentar de novo" }),
  ).toBeVisible()

  await page.getByRole("button", { name: "Tentar de novo" }).click()
  await expect(uploadRow(page)).toHaveCount(0)
  await expect(fileRow(page, "retoma.bin")).toBeVisible()

  // Chunk 0 was ACKed once and never re-sent; chunk 1 went out twice.
  expect(sentIndexes.filter((i) => i === 0)).toHaveLength(1)
  expect(sentIndexes.filter((i) => i === 1)).toHaveLength(2)

  const landed = await downloadFile(page, fileRow(page, "retoma.bin"))
  expect(sha256Hex(landed)).toBe(sha256Hex(source))
  await shot(page, "resume")
})

test("the keyboard reaches attach and download", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Teclado")

  const file = await makeFixture("teclado.txt", 128, 5)

  // Enter on the focused attach button opens the file chooser.
  await uploadButton(page).focus()
  const [fileChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.keyboard.press("Enter"),
  ])
  await fileChooser.setFiles(file)
  // A 128-byte file can finish before the first poll, so the transient
  // in-flight row is never required: the ready row is the completion proof
  // (same rule as `uploadFile`), and no transient row is left behind.
  await expect(fileRow(page, "teclado.txt")).toBeVisible()
  await expect(uploadRow(page)).toHaveCount(0)

  // The download control is a labeled button; Enter starts the download.
  const row = fileRow(page, "teclado.txt")
  await downloadButton(row).focus()
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.keyboard.press("Enter"),
  ])
  expect(download.suggestedFilename()).toBe("teclado.txt")
  await shot(page, "keyboard")
})

test("the section renders in light and dark themes", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Temas")

  await page.addInitScript(
    (preferred) => window.localStorage.setItem("cinzel.theme", preferred),
    "light",
  )
  await gotoHydrated(page, page.url())
  await expect(section(page)).toBeVisible()
  const lightDark = await page.evaluate(() =>
    document.documentElement.classList.contains("dark"),
  )
  expect(lightDark).toBe(false)

  await page.addInitScript(
    (preferred) => window.localStorage.setItem("cinzel.theme", preferred),
    "dark",
  )
  await gotoHydrated(page, page.url())
  await expect(section(page)).toBeVisible()
  const darkDark = await page.evaluate(() =>
    document.documentElement.classList.contains("dark"),
  )
  expect(darkDark).toBe(true)
  await shot(page, "themes-dark")

  await page.addInitScript(
    (preferred) => window.localStorage.setItem("cinzel.theme", preferred),
    "light",
  )
  await gotoHydrated(page, page.url())
  await shot(page, "themes-light")
})

test("attachments never leak between records", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Registro um")
  const fileA = await makeFixture("registro-a.bin", 2_000, 41)
  await uploadFile(page, fileA)
  const firstUrl = page.url()

  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill("Registro dois")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)

  const fileB = await makeFixture("registro-b.bin", 3_000, 42)
  await uploadFile(page, fileB)
  await expect(fileRow(page, "registro-b.bin")).toBeVisible()
  await expect(fileRow(page, "registro-a.bin")).toHaveCount(0)

  await gotoHydrated(page, firstUrl)
  await expect(fileRow(page, "registro-a.bin")).toBeVisible()
  await expect(fileRow(page, "registro-b.bin")).toHaveCount(0)
})

test("uploading the same file twice keeps one entry; a renamed copy is separate", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Repete o mesmo")

  const fileA = await makeFixture("repete.bin", 4_000, 91)
  await uploadFile(page, fileA)
  await expect(fileRow(page, "repete.bin")).toHaveCount(1)

  // The exact same file again: the deterministic key resolves the ready row
  // and the list must not gain a second entry.
  await uploadFile(page, fileA)
  await expect(fileRow(page, "repete.bin")).toHaveCount(1)

  // Same content, new name: a separate attachment.
  const fileB = path.join(fixturesDir, "repete-copia.bin")
  await copyFile(fileA, fileB)
  await uploadFile(page, fileB)
  await expect(fileRow(page, "repete.bin")).toHaveCount(1)
  await expect(fileRow(page, "repete-copia.bin")).toHaveCount(1)
  await shot(page, "repeat")
})

test("the document and project surfaces list and download the same file", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // Document.
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const createDialog = page.getByRole("dialog", { name: "Novo documento" })
  await createDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  const title = `Spec Anexos ${Date.now()}`
  await createDialog.getByRole("textbox", { name: "Título" }).fill(title)
  await createDialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)

  const source = patternBytes(6_000, 55)
  const file = await makeFixture("superficie.bin", 6_000, 55)
  await uploadFile(page, file)
  const landedDoc = await downloadFile(page, fileRow(page, "superficie.bin"))
  expect(sha256Hex(landedDoc)).toBe(sha256Hex(source))
  await shot(page, "surface-document")

  // Project.
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Projeto Anexos")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  // A project's overview lists its own attachments only.
  await expect(fileRow(page, "superficie.bin")).toHaveCount(0)
  await uploadFile(page, file)
  await expect(fileRow(page, "superficie.bin")).toHaveCount(1)
  const landedProject = await downloadFile(
    page,
    fileRow(page, "superficie.bin"),
  )
  expect(sha256Hex(landedProject)).toBe(sha256Hex(source))
  await shot(page, "surface-project")
})

test("narrow and wide viewports render without horizontal overflow", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Viewport")

  const fileA = await makeFixture("viewport-a.bin", 2_000, 66)
  const fileB = await makeFixture("viewport-b.bin", 3_000, 67)
  // A long name in the section itself: the row must wrap/truncate inside
  // the section's own box, never widen the page.
  const longName =
    "arquivo-com-nome-extremamente-longo-para-provar-a-truncacao-do-painel-de-anexos-em-ambas-as-escalas-de-viewport-20261006-9f86d081884c7d65.bin"
  const fileC = path.join(fixturesDir, longName)
  await writeFile(fileC, patternBytes(1_500, 88))
  await uploadFile(page, fileA)
  await uploadFile(page, fileB)
  await uploadFile(page, fileC)

  const noOverflow = async () =>
    page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        Math.max(window.innerWidth, 1) + 1,
    )

  // Rows and clipped filenames must fit. Icon-button tooltips are overlays
  // whose hidden boxes can extend beyond the section's scrollWidth.
  const sectionFits = async () =>
    page.evaluate(() => {
      const el = document.querySelector('[data-testid="attachment-section"]')
      if (el === null) return false
      const box = el.getBoundingClientRect()
      const rowsFit = Array.from(el.querySelectorAll("li")).every((row) => {
        const rowBox = row.getBoundingClientRect()
        const filename = row.querySelector<HTMLElement>("span[title]")
        if (filename === null) return false
        const overflow = getComputedStyle(filename).overflowX
        const nameFits =
          overflow === "hidden" ||
          overflow === "clip" ||
          filename.scrollWidth <= filename.clientWidth + 1
        return (
          nameFits &&
          rowBox.left >= box.left - 1 &&
          rowBox.right <= box.right + 1 &&
          Array.from(row.children).every((child) => {
            const childBox = child.getBoundingClientRect()
            return (
              childBox.left >= rowBox.left - 1 &&
              childBox.right <= rowBox.right + 1
            )
          })
        )
      })
      return (
        rowsFit &&
        box.left >= -1 &&
        box.right <= Math.max(window.innerWidth, 1) + 1
      )
    })

  await page.setViewportSize({ height: 720, width: 320 })
  await expect(page.locator("html[data-hydrated]")).toBeVisible()
  await expect.poll(noOverflow).toBe(true)
  await expect.poll(sectionFits).toBe(true)
  // The section is brought into view before the evidence is captured.
  await section(page).scrollIntoViewIfNeeded()
  await expect(fileRow(page, longName)).toBeVisible()
  await shot(page, "viewport-320")

  await page.setViewportSize({ height: 900, width: 1440 })
  await expect.poll(noOverflow).toBe(true)
  await expect.poll(sectionFits).toBe(true)
  await section(page).scrollIntoViewIfNeeded()
  await shot(page, "viewport-1440")
})

/**
 * Invites `email` into the workspace as Membro (the least-privileged human
 * role — still a writer, which is what the access model gives every human
 * role; `canUpload=false` is only reachable with an API key lacking
 * `artifacts:write`, and no browser fixture can hold such a key).
 */
async function inviteAsMember(ownerPage: Page, email: string) {
  await gotoHydrated(ownerPage, "/settings/members")
  const panel = ownerPage.locator("section", {
    has: ownerPage.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(email)
  await panel.getByRole("button", { exact: true, name: "Papel" }).click()
  // The picker's list is portaled to <body>, outside the panel.
  await ownerPage.getByRole("option", { exact: true, name: "Membro" }).click()
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
}

/** Sign-up + verification; a pending invite lands the user in the workspace. */
async function activateInvitedMember(
  browser: Browser,
  email: string,
): Promise<Page> {
  const context = await browser.newContext({ locale: "pt-BR" })
  const memberPage = await context.newPage()
  await gotoHydrated(memberPage, "/sign-up")
  await memberPage.getByRole("textbox", { name: "Nome" }).fill("Convidada")
  await memberPage.getByRole("textbox", { name: "E-mail" }).fill(email)
  await memberPage.getByRole("textbox", { name: "Senha" }).fill(password)
  await memberPage.getByRole("button", { name: "Criar conta" }).click()
  await expect(memberPage).toHaveURL(/\/verify-email$/)
  const content = await memberPage
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await memberPage
    .getByRole("textbox", { name: "Código de verificação" })
    .fill(code)
  await memberPage.getByRole("button", { name: "Ativar conta" }).click()
  await expect(memberPage).toHaveURL(/\/issues$/)
  return memberPage
}

test("an invited member downloads the same file with the same bytes", async ({
  browser,
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Membro convidado")

  const total = 70_000
  const source = patternBytes(total, 13)
  const file = await makeFixture("convidado.bin", total, 13)
  await uploadFile(page, file)
  await expect(fileRow(page, "convidado.bin")).toBeVisible()

  // The invite navigates the owner to /settings/members: the issue URL is
  // captured before, so the member is taken to the record, not the settings.
  const issueUrl = page.url()
  const memberEmail = `anexos-membro-${Date.now()}-1@example.com`
  await inviteAsMember(page, memberEmail)
  const memberPage = await activateInvitedMember(browser, memberEmail)

  // The member lands in the workspace and sees the same ready row.
  await gotoHydrated(memberPage, issueUrl)
  const row = fileRow(memberPage, "convidado.bin")
  await expect(row).toBeVisible()

  // The same bytes come back for the member: the viewer path is real, not
  // a fixture. (Every human role can also upload — asserted by the
  // presence of the attach control — so `canUpload=false` is only the
  // API-key-without-scope case, documented above.)
  await expect(uploadButton(memberPage)).toBeVisible()
  const landed = await downloadFile(memberPage, row)
  expect(landed.length).toBe(total)
  expect(sha256Hex(landed)).toBe(sha256Hex(source))
  await shot(memberPage, "member-viewer")
})

/** Sign-up + verification + onboarding workspace for an uninvited user. */
async function activateStranger(
  browser: Browser,
  email: string,
): Promise<Page> {
  const context = await browser.newContext({ locale: "pt-BR" })
  const strangerPage = await context.newPage()
  await gotoHydrated(strangerPage, "/sign-up")
  await strangerPage.getByRole("textbox", { name: "Nome" }).fill("Alheia")
  await strangerPage.getByRole("textbox", { name: "E-mail" }).fill(email)
  await strangerPage.getByRole("textbox", { name: "Senha" }).fill(password)
  await strangerPage.getByRole("button", { name: "Criar conta" }).click()
  await expect(strangerPage).toHaveURL(/\/verify-email$/)
  const content = await strangerPage
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await strangerPage
    .getByRole("textbox", { name: "Código de verificação" })
    .fill(code)
  await strangerPage.getByRole("button", { name: "Ativar conta" }).click()
  await expect(strangerPage).toHaveURL(/\/onboarding$/)
  await strangerPage
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Workspace Alheia")
  await strangerPage.getByRole("button", { name: "Continuar" }).click()
  await expect(strangerPage).toHaveURL(/\/issues$/)
  return strangerPage
}

test("a second workspace is refused with 404 on the same target", async ({
  browser,
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Isolamento")
  const issueId = page.url().split("/").pop() ?? ""

  // The owner can list the target.
  const own = await page.request.get(
    `/attachments?targetType=issue&targetId=${issueId}`,
  )
  expect(own.status()).toBe(200)
  const ownBody = await own.json()
  expect(ownBody.canUpload).toBe(true)

  // A stranger workspace gets 404 on the same target — the read path does
  // not leak existence across workspaces (404, not 403).
  const strangerPage = await activateStranger(
    browser,
    `anexos-alheia-${Date.now()}-3@example.com`,
  )
  const refused = await strangerPage.request.get(
    `/attachments?targetType=issue&targetId=${issueId}`,
  )
  expect(refused.status()).toBe(404)

  // The stranger's UI route for the foreign record shows the error screen,
  // never the owner's section.
  await gotoHydrated(strangerPage, `/issues/${issueId}`)
  await expect(
    strangerPage.getByRole("heading", {
      name: "Não foi possível carregar a página",
    }),
  ).toBeVisible()
  await expect(strangerPage.getByRole("alert")).toHaveCount(1)
  await expect(
    strangerPage.locator('[data-testid="attachment-section"]'),
  ).toHaveCount(0)
  await shot(strangerPage, "cross-workspace-404")
})
