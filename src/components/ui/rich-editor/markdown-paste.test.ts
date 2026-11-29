import { build } from "esbuild"
import { type Browser, chromium, type Page } from "playwright"
import { afterAll, beforeAll, expect, test } from "vitest"

const fixtures = [
  { name: "code literal pair", code: true, value: "`x`tail" },
  { name: "code nested runs", code: true, value: "``a`b``" },
  { name: "code leading backtick", code: true, value: "`head" },
  { name: "code trailing backtick", code: true, value: "tail`" },
  { name: "code both edges", code: true, value: "`both`" },
  { name: "code-9", code: true, value: "``\\|`b\\" },
  { name: "literal bold", value: "**x**", inline: "\\*\\*x\\*\\*" },
  { name: "literal star italic", value: "*x*", inline: "\\*x\\*" },
  { name: "literal underscore italic", value: "_x_", inline: "\\_x\\_" },
  { name: "literal strike", value: "~~x~~", inline: "~~x~~" },
  { name: "literal link", value: "[a](b)", inline: "\\[a\\](b)" },
  { name: "literal heading", value: "# x", inline: "\\# x" },
  {
    name: "plain URL",
    value: "https://example.test",
    inline: "https://example.test",
  },
]
const cases = fixtures.flatMap((fixture) =>
  ["paragraph", "table", "list"].map((container) => {
    const text =
      container === "table"
        ? fixture.value.replace(/\|/g, "\\|")
        : fixture.value
    const inline = fixture.code ? `\`\`\`\` ${text} \`\`\`\`` : fixture.inline
    const source =
      container === "table"
        ? `| h | v |\n| --- | --- |\n| ${inline} | z |`
        : container === "list"
          ? `- ${inline}`
          : fixture.code
            ? ` ${inline}`
            : (inline ?? "")
    return { ...fixture, container, source }
  }),
)
let browser: Browser
let script: string
beforeAll(async () => {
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
      import {createRichEditor} from '@/components/ui/rich-editor/tiptap'
      import {parseMarkdown,isSafeHttpUrl} from '@/lib/markdown'
      import {isAllowedEditorHref} from '@/components/ui/rich-editor/tiptap'
      import {EditorState,Plugin,PluginKey} from '@tiptap/pm/state'
      const make=id=>createRichEditor({element:document.getElementById(id),value:'',onChange:()=>{},placeholder:'',slashLabel:'',slashLabels:{}})
      const source=make('source'),target=make('target')
      window.ready=new Promise(resolve=>source.on('create',resolve))
      const ast=text=>parseMarkdown(text,200000)
      const leaves=editor=>{const values=[];editor.state.doc.descendants((node,pos)=>{if(node.isText)values.push({text:node.text,pos,code:node.marks.some(mark=>mark.type.name==='code')})});return values}
      const links=state=>{const values=[];state.doc.descendants(node=>{if(node.isText&&node.marks.some(mark=>mark.type.name==='link'))values.push(node.text)});return values}
      const rendererLinks=nodes=>nodes.flatMap(node=>node.type==='link'?[node.href]:node.children?rendererLinks(node.children):[])
      const policy=value=>{
        target.commands.setContent('label',{contentType:'markdown',emitUpdate:false})
        target.commands.setTextSelection({from:1,to:6})
        const data=new DataTransfer();data.setData('text/plain',value)
        target.view.dom.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))
        const marks=[];target.state.doc.descendants(node=>{for(const mark of node.marks)if(mark.type.name==='link')marks.push(mark.attrs.href)})
        const markdown=target.getMarkdown(),ast=parseMarkdown(markdown,200000)
        return {value,marks,markdown,rendererLinks:ast.flatMap(block=>block.children?rendererLinks(block.children):[]),editorAllowed:isAllowedEditorHref(value),referenceAllowed:isSafeHttpUrl(value)}
      }
      const mixed=(order,prefix)=>{
        const wrapper=source.state.plugins.find(plugin=>plugin.key.startsWith('autolink$'))
        const paragraph=source.schema.nodes.paragraph
        const doc=source.schema.nodes.doc.create(null,[paragraph.create(),paragraph.create()])
        const producer=new Plugin({key:new PluginKey('mixed-producer'),appendTransaction(trs,old,state){
          if(!trs.some(tr=>tr.getMeta('mixed-root'))||trs.some(tr=>tr.getMeta('mixed-produced')))return null
          const tr=state.tr
          if(prefix)tr.insertText('prefix ',1)
          if(order==='paste-first')tr.insertText('https://typed.example ',tr.doc.content.size-1)
          else tr.insertText('https://paste.example ',1).setMeta('paste',true)
          return tr.setMeta('mixed-produced',true)
        }})
        const state=EditorState.create({schema:source.schema,doc,plugins:[producer,wrapper]})
        const root=order==='paste-first'?state.tr.insertText('https://paste.example ',1).setMeta('paste',true):state.tr.insertText('https://typed.example ',state.doc.content.size-1)
        const applied=state.applyTransaction(root.setMeta('mixed-root',true))
        return {links:links(applied.state),transactions:applied.transactions.map(tr=>({paste:!!tr.getMeta('paste'),produced:!!tr.getMeta('mixed-produced')}))}
      }
      window.api={source,target,policy,mixed,prepare:value=>{source.commands.setContent(value,{contentType:'markdown',emitUpdate:false});return {actual:ast(source.getMarkdown()),expected:ast(value),leaves:leaves(source)}},selectCode:()=>{const first=leaves(source).find(node=>node.code);source.commands.setTextSelection(first.pos+1);source.view.focus()},copy:()=>{source.commands.selectAll();const html=source.view.serializeForClipboard(source.state.selection.content()).dom.innerHTML;target.commands.setContent('',{contentType:'markdown',emitUpdate:false});target.view.pasteHTML(html);return {before:ast(source.getMarkdown()),after:ast(target.getMarkdown()),leaves:leaves(target)}},plain:()=>{target.commands.setContent('',{contentType:'markdown',emitUpdate:false});target.commands.focus('end')},json:()=>target.getJSON(),linkSelection:()=>{target.commands.setContent('label',{contentType:'markdown',emitUpdate:false});target.commands.setTextSelection({from:1,to:6});const data=new DataTransfer();data.setData('text/plain','https://example.test/path');target.view.dom.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));return target.getJSON()},pasteSpan:html=>{target.commands.setContent('',{contentType:'markdown',emitUpdate:false});target.view.pasteHTML(html);const out=[];target.state.doc.descendants(node=>{if(node.type.name==='tableCell'||node.type.name==='tableHeader'||node.type.name==='orderedList')out.push({type:node.type.name,colspan:node.attrs.colspan??null,rowspan:node.attrs.rowspan??null,start:node.attrs.start??null})});return out},finish:()=>{source.destroy();target.destroy()}}
    `,
    },
  })
  script = bundle.outputFiles[0]?.text ?? ""
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
})
async function pageWithEditors(): Promise<Page> {
  const page = await browser.newPage()
  try {
    await page.setContent('<div id="source"></div><div id="target"></div>')
    await page.addScriptTag({ content: script })
    await page.evaluate(() => Reflect.get(window, "ready"))
    return page
  } catch (error) {
    await page.close()
    throw error
  }
}
test.each(cases)(
  "clipboard HTML preserves $name in $container",
  async (fixture) => {
    const page = await pageWithEditors()
    try {
      const before = await page.evaluate(
        (value) => Reflect.get(window, "api").prepare(value),
        fixture.source,
      )
      expect(before.actual).toEqual(before.expected)
      expect(
        before.leaves.some(
          (node: { text: string; code: boolean }) =>
            node.text === fixture.value && node.code === Boolean(fixture.code),
        ),
      ).toBe(true)
      if (fixture.name === "code-9") {
        await page.evaluate(() => Reflect.get(window, "api").selectCode())
        await page.keyboard.insertText("!")
      }
      const copied = await page.evaluate(() =>
        Reflect.get(window, "api").copy(),
      )
      expect(copied.after).toEqual(copied.before)
      const expectedText =
        fixture.name === "code-9"
          ? fixture.value[0] + "!" + fixture.value.slice(1)
          : fixture.value
      expect(
        copied.leaves.some(
          (node: { text: string; code: boolean }) =>
            node.text === expectedText && node.code === Boolean(fixture.code),
        ),
      ).toBe(true)
    } finally {
      await page.close()
    }
  },
)
test("input rules and explicit URL-over-selection paste stay enabled", async () => {
  const page = await pageWithEditors()
  try {
    await page.evaluate(() => Reflect.get(window, "api").plain())
    await page.locator("#target").pressSequentially("**x**")
    expect(await page.locator("#target strong").textContent()).toBe("x")
    await page.evaluate(() => Reflect.get(window, "api").plain())
    await page.locator("#target").pressSequentially("`x`")
    expect(await page.locator("#target code").textContent()).toBe("x")
    const linked = await page.evaluate(() =>
      Reflect.get(window, "api").linkSelection(),
    )
    expect(linked.content[0].content[0].text).toBe("label")
    expect(linked.content[0].content[0].marks).toContainEqual(
      expect.objectContaining({
        type: "link",
        attrs: expect.objectContaining({ href: "https://example.test/path" }),
      }),
    )
  } finally {
    await page.close()
  }
})

const policyCases = [
  { value: "https://example.test/path", allowed: true },
  { value: "http://example.test/path", allowed: true },
  { value: "HTTPS://example.test/path", allowed: true },
  { value: "HtTp://example.test/path", allowed: true },
  { value: "mailto:a@example.test", allowed: false },
  { value: "ftp://example.test/path", allowed: false },
  { value: "javascript:alert(1)", allowed: false },
  { value: "data:text/html,evil", allowed: false },
  { value: "/relative", allowed: false },
  { value: "//example.test/path", allowed: false },
]
test.each(policyCases)(
  "selection URL obeys renderer policy: $value",
  async ({ value, allowed }) => {
    const page = await pageWithEditors()
    try {
      const result = await page.evaluate(
        (value) => Reflect.get(window, "api").policy(value),
        value,
      )
      expect(result.editorAllowed).toBe(allowed)
      expect(result.referenceAllowed).toBe(allowed)
      expect(result.marks.length > 0).toBe(allowed)
      expect(result.rendererLinks.length > 0).toBe(allowed)
      if (allowed) {
        expect(result.marks).toEqual(result.rendererLinks)
        expect(result.markdown).toContain("[label](")
      } else {
        expect(result.marks).toEqual([])
        expect(result.markdown).toBe(value)
      }
    } finally {
      await page.close()
    }
  },
)
test.each([
  { order: "paste-first", prefix: false },
  { order: "paste-first", prefix: true },
  { order: "type-first", prefix: false },
  { order: "type-first", prefix: true },
])(
  "mixed batch maps paste and typing: $order prefix=$prefix",
  async ({ order, prefix }) => {
    const page = await pageWithEditors()
    try {
      const result = await page.evaluate(
        ({ order, prefix }) => Reflect.get(window, "api").mixed(order, prefix),
        { order, prefix },
      )
      expect(result.transactions[0].paste).toBe(order === "paste-first")
      expect(result.transactions[1].paste).toBe(order === "type-first")
      expect(result.transactions[1].produced).toBe(true)
      expect(result.links).toEqual(["https://typed.example"])
    } finally {
      await page.close()
    }
  },
)

// G5 — the paste path normalizes the span and start values the hub's table
// admits: ProseMirror never validates them (fromString gives "0" and
// strings, parseInt gives -1 and NaN), and the hub's refusal would close
// the honest user's whole socket with a 10 s backoff.
const spanCases = [
  { name: "td colspan=0", html: '<table><tr><td colspan="0">x</td></tr></table>', cell: "tableCell", value: 1 },
  { name: "td colspan=abc", html: '<table><tr><td colspan="abc">x</td></tr></table>', cell: "tableCell", value: 1 },
  { name: "td colspan=1500", html: '<table><tr><td colspan="1500">x</td></tr></table>', cell: "tableCell", value: 1 },
  { name: "td colspan=2", html: '<table><tr><td colspan="2">x</td></tr></table>', cell: "tableCell", value: 2 },
  { name: "th colspan=3", html: '<table><tr><th colspan="3">x</th></tr></table>', cell: "tableHeader", value: 3 },
  { name: "td rowspan=0", html: '<table><tr><td rowspan="0">x</td></tr></table>', cell: "tableCell", value: 1, attr: "rowspan" as const },
  { name: "td rowspan=abc", html: '<table><tr><td rowspan="abc">x</td></tr></table>', cell: "tableCell", value: 1, attr: "rowspan" as const },
  { name: "td rowspan=2", html: '<table><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c</td></tr></table>', cell: "tableCell", value: 2, attr: "rowspan" as const },
  { name: "ol start=-1", html: '<ol start="-1"><li>x</li></ol>', value: 1 },
  { name: "ol start=abc", html: '<ol start="abc"><li>x</li></ol>', value: 1 },
  { name: "ol start=0", html: '<ol start="0"><li>x</li></ol>', value: 0 },
  { name: "ol start=5", html: '<ol start="5"><li>x</li></ol>', value: 5 },
  { name: "ol start=' 5 '", html: '<ol start=" 5 " type="A"><li>x</li></ol>', value: 5 },
  { name: "ol start=+5", html: '<ol start="+5"><li>x</li></ol>', value: 5 },
  { name: "td colspan=' 2 '", html: '<table><tr><td colspan=" 2 ">x</td></tr></table>', cell: "tableCell", value: 2 },
  { name: "ol start=1000000000", html: '<ol start="1000000000"><li>x</li></ol>', value: 1 },
]
test.each(spanCases)(
  "a pasted $name normalizes to the editor's value",
  async ({ name, html, cell, value, attr }) => {
    const page = await pageWithEditors()
    try {
      const nodes: Array<{
        type: string
        colspan: number | null
        rowspan: number | null
        start: number | null
      }> = await page.evaluate(
        (html) => Reflect.get(window, "api").pasteSpan(html),
        html,
      )
      const expected =
        name.startsWith("td") || name.startsWith("th")
          ? nodes.find((node) => node.type === cell)
          : nodes.find((node) => node.type === "orderedList")
      expect(expected, name).toBeDefined()
      const actual =
        attr === "rowspan"
          ? expected!.rowspan
          : name.startsWith("ol")
            ? expected!.start
            : expected!.colspan
      expect(actual, name).toBe(value)
    } finally {
      await page.close()
    }
  },
)
