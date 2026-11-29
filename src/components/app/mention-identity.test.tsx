import { build } from "esbuild"
import { chromium } from "playwright"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test } from "vitest"
import { Markdown, MentionMembersProvider } from "@/components/ui/markdown"
import { I18nProvider } from "@/lib/i18n/context"
import { memberPickerChoice } from "./member-identity"
import { renderPickerIcon } from "./pickers/picker-base"

const members = [
  { id: "human001", kind: "human", name: "Ana atual" },
  { id: "agent001", kind: "agent", name: "Revisor" },
  { id: "agent002", kind: "agent", name: "Com foto", image: "/agent.png" },
  { id: "agent003", kind: "agent", name: "Desativado", banned: true },
]

function mentionMarkup(id: string, locale: "pt-BR" | "en" = "pt-BR") {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <MentionMembersProvider members={members}>
        <Markdown source={`[@Nome antigo](mention:${id})`} />
      </MentionMembersProvider>
    </I18nProvider>,
  )
}

describe("mention chip identity", () => {
  test("an agent has the same badge and a robot fallback; disabled history keeps its identity", () => {
    for (const id of ["agent001", "agent003"]) {
      const html = mentionMarkup(id)
      expect(html).toContain('data-slot="agent-badge"')
      expect(html).toContain(">Agente</span>")
      expect(html).toContain("<svg")
    }
    expect(mentionMarkup("agent001", "en")).toContain(">Agent</span>")
  })

  test("an agent image replaces the robot; human and missing-member chips stay unchanged", () => {
    const image = mentionMarkup("agent002")
    expect(image).toContain('src="/agent.png"')
    expect(image).not.toContain("<svg")
    const human = mentionMarkup("human001")
    expect(human).toContain(">@Ana atual</span>")
    expect(human).not.toContain('data-slot="agent-badge"')
    expect(human).not.toContain("<svg")
    expect(mentionMarkup("missing1")).toContain(">@Nome antigo</span>")
  })
})

describe("@ suggestion identity through createRichEditor", () => {
  test.each(["pt-BR", "en"] as const)(
    "%s: active agent badge, robot/image, human control and insertion",
    { timeout: 60_000 },
    async (locale) => {
      const bundle = await build({
        absWorkingDir: process.cwd(),
        bundle: true,
        format: "iife",
        platform: "browser",
        plugins: [
          {
            name: "test-icons",
            setup(builder) {
              builder.onResolve({ filter: /^~icons\// }, (args) => ({
                namespace: "test-icons",
                path: args.path,
              }))
              builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({
                contents: 'export default "<svg></svg>"',
                loader: "js",
              }))
            },
          },
        ],
        stdin: {
          contents: `
          import { createRichEditor } from "@/components/ui/rich-editor/tiptap"
          window.editor = createRichEditor({
            element: document.getElementById("editor"), value: "", placeholder: "",
            mentionMembers: () => ${JSON.stringify(members)},
            mentionLabels: { empty: "Empty", list: "Members" },
            slashLabel: "Blocks", slashLabels: {}, onChange() {},
          })
          window.editor.commands.focus()
          window.editor.commands.insertContent("@")
        `,
          loader: "ts",
          resolveDir: process.cwd(),
        },
        tsconfig: "tsconfig.json",
        write: false,
      })
      const browser = await chromium.launch()
      try {
        const page = await browser.newPage()
        await page.setContent(
          `<html lang="${locale}"><body><div id="editor"></div></body></html>`,
        )
        await page.addScriptTag({ content: bundle.outputFiles[0]?.text ?? "" })
        const list = page.getByRole("listbox", { name: "Members" })
        await list.waitFor()
        const agent = list.locator('[data-user-id="agent001"]')
        expect(
          await agent
            .locator('[data-slot="agent-badge"]')
            .textContent({ timeout: 1000 }),
        ).toBe(locale === "en" ? "Agent" : "Agente")
        expect(await agent.locator("svg").count()).toBe(1)
        expect(
          await list
            .locator('[data-user-id="agent002"] img')
            .getAttribute("src"),
        ).toBe("/agent.png")
        expect(
          await list.locator('[data-user-id="agent002"] svg').count(),
        ).toBe(0)
        expect(await list.locator('[data-user-id="agent003"]').count()).toBe(0)
        const human = list.locator('[data-user-id="human001"]')
        expect(await human.textContent()).toBe("Ana atual")
        expect(
          await human.locator('[data-slot="agent-badge"], svg, img').count(),
        ).toBe(0)
        await agent.dispatchEvent("mousedown")
        expect(
          await page.evaluate(() =>
            (
              window as never as { editor: { getMarkdown(): string } }
            ).editor.getMarkdown(),
          ),
        ).toBe("[@Revisor](mention:agent001) ")
        expect(await list.count()).toBe(0)
      } finally {
        await browser.close()
      }
    },
  )
})

test("selected member choice retains a disabled agent identity and keeps human and empty controls", () => {
  const choice = memberPickerChoice(members[3])
  expect(choice).toMatchObject({ value: "agent003", label: "Desativado" })
  const html = renderToStaticMarkup(
    <I18nProvider locale="pt-BR">
      {renderPickerIcon(choice?.icon)}
    </I18nProvider>,
  )
  expect(html).toContain('data-slot="agent-badge"')
  expect(html).toContain("<svg")
  expect(memberPickerChoice(undefined)).toBeUndefined()
  const human = memberPickerChoice(members[0])
  expect(human).toMatchObject({ value: "human001", label: "Ana atual" })
  expect(
    renderToStaticMarkup(
      <I18nProvider locale="pt-BR">
        {renderPickerIcon(human?.icon)}
      </I18nProvider>,
    ),
  ).not.toContain('data-slot="agent-badge"')
})
