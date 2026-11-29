import { build } from "esbuild"
import { chromium } from "playwright"
import { expect, test } from "vitest"

const PIPE_SOURCE =
  "| H1 | H2 | H3 |\n| --- | --- | --- |\n| `a\\|b` |\n| d | e | f |"

const SOURCE = [
  "![alpha](https://example.test/x)",
  "<span>alpha</span>",
  "| a | b |\n| --- | --- |\n| `x  y` | z |",
  "```ts\nalpha\n```",
  "[@Alpha](mention:user-one)",
  "tail",
].join("\n\n")

test("DJA-584: edição e colagem reais preservam conteúdo; abrir não arma salvar", async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    write: false,
    tsconfig: "tsconfig.json",
    plugins: [
      {
        name: "inert-icons",
        setup(builder) {
          builder.onResolve({ filter: /^~icons\// }, (args) => ({
            namespace: "icons",
            path: args.path,
          }))
          builder.onLoad({ filter: /.*/, namespace: "icons" }, () => ({
            contents: 'export default "<svg></svg>"',
            loader: "js",
          }))
        },
      },
    ],
    stdin: {
      loader: "ts",
      resolveDir: process.cwd(),
      contents: `
      import { createRichEditor } from "@/components/ui/rich-editor/tiptap"
      import { parseMarkdown } from "@/lib/markdown"
      const source = ${JSON.stringify(SOURCE)}
      const changes = []
      const editor = createRichEditor({element:document.getElementById('editor'),value:source,mentionMembers:()=>[{id:'user-one',name:'Alpha'}],mentionLabels:{empty:'none',list:'people'},onChange:(value)=>changes.push(value),placeholder:'',slashLabel:'',slashLabels:{}})
      window.ready = new Promise((resolve)=>editor.on('create',()=>resolve()))
      window.probe = () => {
        const initialChanges = changes.length
        editor.state.doc.check()
        editor.commands.insertContentAt(editor.state.doc.content.size-1, '!')
        const actual = parseMarkdown(changes.at(-1),200000)
        const expected = parseMarkdown(source+'!',200000)
        editor.commands.setContent('',{contentType:'markdown',emitUpdate:false})
        const data = new DataTransfer()
        data.setData('text/plain',source)
        editor.view.dom.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))
        editor.state.doc.check()
        const pasted = parseMarkdown(editor.getMarkdown(),200000)
        const pasteExpected = parseMarkdown(source,200000)
        const richTables = ['| c |', '| c | d | e |'].map(row => {
          const value = '| a | b |\\n| --- | --- |\\n' + row
          editor.commands.setContent(value,{contentType:'markdown',emitUpdate:false})
          editor.view.dispatch(editor.state.tr.insertText('!', editor.state.doc.content.size-1))
          return editor.view.dom.querySelector('table') !== null && JSON.stringify(parseMarkdown(editor.getMarkdown(),200000)) === JSON.stringify(parseMarkdown(value+'\\n\\n!',200000))
        })
        const imports = ['setContent', 'insertContent', 'insertContentAt'].map(command => {
          editor.commands.setContent('',{contentType:'markdown',emitUpdate:false})
          if(command === 'insertContentAt') editor.commands[command](0,'https://example.test\\n\\nnext',{contentType:'markdown'})
          else editor.commands[command]('https://example.test\\n\\nnext',{contentType:'markdown'})
          return editor.getJSON().content.some(node=>node.content?.some(child=>child.marks?.some(mark=>mark.type==='link')))
        })
        editor.commands.setContent('',{contentType:'markdown',emitUpdate:false})
        return {initialChanges,actual,expected,pasted,pasteExpected,richTables,imports}
      }
      window.boundaries = () => {
        const paste = (plain, html = '') => {
          const data = new DataTransfer()
          data.setData('text/plain', plain)
          if (html) data.setData('text/html', html)
          editor.view.dom.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data,bubbles:true,cancelable:true}))
        }
        const injections = [
          '<table><tr><th markdownCodeSpelling="x" source="evil" raw="evil"><p><code>a|b</code></p></th></tr></table>',
          '<pre data-type="literal-markdown" markdownCodeSpelling="x" source="evil" raw="evil"><code>literal atual</code></pre>',
        ].map(html => {
          editor.commands.setContent('',{contentType:'markdown',emitUpdate:false})
          const before = changes.length
          paste('conteúdo ignorado', html)
          const markdown = editor.getMarkdown()
          return {json:editor.getJSON(),markdown,updated:changes.length > before}
        })
        const value = 'notas\\n\\n- '
        editor.commands.setContent(value,{contentType:'markdown',emitUpdate:false})
        const loaded = parseMarkdown(editor.getMarkdown(),200000)
        editor.commands.setContent('',{contentType:'markdown',emitUpdate:false})
        paste(value)
        const pasted = parseMarkdown(editor.getMarkdown(),200000)
        const input = '| Chave | Valor |\\n| --- | --- |\\n| A | \`a|b\` |'
        editor.commands.setContent(input,{contentType:'markdown',emitUpdate:false})
        const table = editor.state.doc.firstChild
        const before = changes.length
        editor.view.dispatch(editor.state.tr.insertText('Zz',table.child(0).nodeSize+4))
        return {injections,loaded,pasted,expected:parseMarkdown(value,200000),rawCells:editor.state.doc.firstChild.child(1).childCount,rawAST:parseMarkdown(editor.getMarkdown(),200000),expectedRawAST:parseMarkdown(input.replace('| A |','| ZzA |'),200000),rawUpdated:changes.length>before,literalAttrs:Object.keys(editor.schema.nodes.literalMarkdown.spec.attrs ?? {})}
      }
      const pipeSource = ${JSON.stringify(PIPE_SOURCE)}
      window.preparePipe = () => {
        editor.commands.setContent(pipeSource,{contentType:'markdown',emitUpdate:false})
        const table = editor.state.doc.firstChild
        editor.commands.setTextSelection(table.child(0).nodeSize+5)
        editor.view.focus()
        return {markdown:editor.getMarkdown(),count:changes.length,colspan:table.child(1).child(0).attrs.colspan,actual:parseMarkdown(editor.getMarkdown(),200000),expected:parseMarkdown(pipeSource,200000)}
      }
      window.pipeSnapshot = () => {
        const expected = parseMarkdown(pipeSource,200000)
        expected[0].rows[0][0][0].text = ${JSON.stringify("a\\|b")}
        return {markdown:editor.getMarkdown(),actual:parseMarkdown(editor.getMarkdown(),200000),expected,text:editor.state.doc.firstChild.child(1).child(0).textContent,count:changes.length,emitted:changes.at(-1)}
      }
      window.linked = () => editor.getJSON().content.some(node=>node.content?.some(child=>child.marks?.some(mark=>mark.type==='link')))
      window.literal = () => {editor.commands.setContent('- **[alpha](https://example.test)**\\n- beta',{contentType:'markdown'});editor.commands.focus(editor.state.doc.firstChild.nodeSize-1)}
      window.plain = () => {editor.commands.setContent('',{contentType:'markdown'});editor.commands.focus('end')}
      window.markdown = () => editor.getMarkdown()
      window.finish = () => editor.destroy()
    `,
    },
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.setContent('<div id="editor"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]?.text ?? "" })
    await page.evaluate(() => Reflect.get(window, "ready"))
    const probe = await page.evaluate(() => Reflect.get(window, "probe")())
    const boundaries = await page.evaluate(() =>
      Reflect.get(window, "boundaries")(),
    )
    expect(probe.initialChanges).toBe(0)
    expect(probe.actual).toEqual(probe.expected)
    expect(probe.pasted).toEqual(probe.pasteExpected)
    expect(probe.richTables).toEqual([true, true])
    expect(probe.imports).toEqual([false, false, false])
    expect(boundaries.literalAttrs).toEqual([])
    expect(boundaries.loaded).toEqual(boundaries.expected)
    expect(boundaries.pasted).toEqual(boundaries.expected)
    expect(boundaries.rawCells).toBe(3)
    expect(boundaries.rawAST).toEqual(boundaries.expectedRawAST)
    expect(boundaries.rawUpdated).toBe(true)
    for (const injection of boundaries.injections) {
      expect(JSON.stringify(injection.json)).not.toMatch(
        /markdownCodeSpelling|evil/,
      )
      expect(injection.updated).toBe(true)
    }
    expect(boundaries.injections[0].markdown).toContain("`a\\|b`")
    expect(boundaries.injections[1].markdown).toBe("```\nliteral atual\n```")
    const beforePipe = await page.evaluate(() =>
      Reflect.get(window, "preparePipe")(),
    )
    expect(beforePipe.colspan).toBe(3)
    expect(beforePipe.actual).toEqual(beforePipe.expected)
    await page.keyboard.insertText("\\")
    const afterPipe = await page.evaluate(() =>
      Reflect.get(window, "pipeSnapshot")(),
    )
    expect(afterPipe.text).toBe("a\\|b")
    expect.soft(afterPipe.markdown).not.toBe(beforePipe.markdown)
    expect.soft(afterPipe.actual).toEqual(afterPipe.expected)
    expect(afterPipe.count).toBeGreaterThan(beforePipe.count)
    expect(afterPipe.emitted).toBe(afterPipe.markdown)
    await page.evaluate(() => Reflect.get(window, "plain")())
    await page
      .locator('[contenteditable="true"]')
      .pressSequentially("https://example.test ")
    expect(await page.evaluate(() => Reflect.get(window, "linked")())).toBe(
      true,
    )
    await page.evaluate(() => Reflect.get(window, "literal")())
    await page.locator('[contenteditable="true"]').pressSequentially(" @Al")
    expect(
      await page.locator('[data-slot="rich-editor-mention"]').count(),
    ).toBe(0)
    await page.evaluate(() => Reflect.get(window, "plain")())
    await page.locator('[contenteditable="true"]').pressSequentially("@Al")
    await page.locator('[data-slot="rich-editor-mention"]').waitFor()
    await page.locator('[contenteditable="true"]').press("Enter")
    expect(
      await page.evaluate(() => Reflect.get(window, "markdown")()),
    ).toContain("[@Alpha](mention:user-one)")
    await page.evaluate(() => Reflect.get(window, "literal")())
    await page.locator('[contenteditable="true"]').pressSequentially(" /")
    expect(await page.locator('[data-slot="rich-editor-slash"]').count()).toBe(
      0,
    )
    await page.evaluate(() => Reflect.get(window, "plain")())
    await page.locator('[contenteditable="true"]').pressSequentially("/")
    await page.locator('[data-slot="rich-editor-slash"]').waitFor()
    expect(errors).toEqual([])
    await page.evaluate(() => Reflect.get(window, "finish")())
  } finally {
    await browser.close()
  }
}, 30_000)
