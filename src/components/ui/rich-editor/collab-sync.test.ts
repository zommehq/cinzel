import { getSchema } from "@tiptap/core"
import { yDocToProsemirrorJSON } from "@tiptap/y-tiptap"
import * as Y from "yjs"
import { richEditorContentExtensions } from "./content-extensions"
import { build } from "esbuild"
import { type Browser, chromium, type Page } from "playwright"
import { afterAll, beforeAll, expect, test } from "vitest"
import {
  collabStateToMarkdown,
  markdownToCollabState,
  sameRendererAst,
} from "@/server/collab/content"

const CORPUS = [
  {
    name: "listas mistas e código formatado",
    source: "- plain\n- [x] done\n- **`code`**",
  },
  { name: "código com negrito e itálico", source: "**`bold`** and *`italic`*" },
  {
    name: "tabela irregular, colspan e pipe",
    source:
      "| a | b | c |\n| --- | --- | --- |\n| `x\\|y` |\n| one | two | three |",
  },
  { name: "menção", source: "[@User](mention:user-one)" },
  {
    name: "literalMarkdown",
    source: "- **[alpha](https://example.test)**\n- beta",
  },
  {
    name: "link, título, citação, regra e quebra",
    source:
      "# Title\n\n[link](https://example.test)\n\n> quote\n\n---\n\nline  \nbreak",
  },
  { name: "texto vazio", source: "" },
]

let browser: Browser
let page: Page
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
      import {Editor} from '@tiptap/core'
      import {Collaboration} from '@tiptap/extension-collaboration'
      import {ySyncPluginKey} from '@tiptap/y-tiptap'
      import * as Y from 'yjs'
      import {richEditorContentExtensions} from '@/components/ui/rich-editor/content-extensions'
      import {collabChangeOrigin} from '@/components/ui/rich-editor/tiptap-collab'
      import {createRichEditor} from '@/components/ui/rich-editor/tiptap'
      const standalone=source=>createRichEditor({element:document.createElement('div'),value:source,onChange:()=>{},placeholder:'',slashLabel:'',slashLabels:{}})
      const client=doc=>new Editor({element:document.createElement('div'),enablePasteRules:false,extensions:[...richEditorContentExtensions({isChangeOrigin:collabChangeOrigin}).map(extension=>extension.name==='starterKit'?extension.configure({undoRedo:false}):extension),Collaboration.configure({document:doc,field:'default'})]})
      const seed=bytes=>{const doc=new Y.Doc();Y.applyUpdate(doc,new Uint8Array(bytes));return doc}
      const locate=(editor,text)=>{let position;editor.state.doc.descendants((node,pos)=>{if(position===undefined&&node.isText&&node.text.includes(text))position=pos+node.text.indexOf(text)});if(position===undefined)throw new Error('missing text '+text);return position}
      const insert=(editor,text,addition)=>editor.view.dispatch(editor.state.tr.insertText(addition,locate(editor,text)+text.length))
      window.api={
        parity:async ({source,bytes})=>{
          const baseline=standalone(source),doc=seed(bytes);let updates=0;doc.on('update',()=>updates++);let editor
          try{
            baseline.view.dispatch(baseline.state.tr)
            editor=client(doc)
            await new Promise(resolve=>editor.on('create',resolve))
            const mounted=updates;editor.view.dispatch(editor.state.tr);editor.state.doc.check()
            return {baselineJSON:baseline.getJSON(),clientJSON:editor.getJSON(),baselineMarkdown:baseline.getMarkdown(),clientMarkdown:editor.getMarkdown(),mounted,updates}
          }finally{editor?.destroy();baseline.destroy();doc.destroy()}
        },
        roundTrip:source=>{const e=standalone(source);try{e.view.dispatch(e.state.tr);return e.getMarkdown()}finally{e.destroy()}},
        concurrent:({bytes,scenario})=>{
          const da=seed(bytes),db=seed(bytes),qa=[],qb=[];let a,b
          da.on('update',(update,origin)=>{if(origin!==db)qa.push(update)})
          db.on('update',(update,origin)=>{if(origin!==da)qb.push(update)})
          try{
            a=client(da);b=client(db);qa.length=0;qb.length=0
            let action
            if(scenario==='text') {insert(a,'alpha','-A');insert(a,'alpha','-A2');insert(b,'beta','-B');insert(b,'beta','-B2')}
            if(scenario==='remote-list'){
              da.transact(()=>{const p=new Y.XmlElement('paragraph'),text=new Y.XmlText();text.insert(0,'second');p.insert(0,[text]);da.getXmlFragment('default').get(0).get(0).insert(1,[p])})
              insert(b,'beta','-B')
            }
            if(scenario==='indent'){
              a.commands.setTextSelection(locate(a,'beta'));const before=a.getMarkdown();a.commands.keyboardShortcut('Tab');const nested=a.getMarkdown();a.commands.keyboardShortcut('Shift-Tab');action={before,nested,after:a.getMarkdown()};insert(b,'alpha','-B')
            }
            if(scenario==='table'){
              a.commands.setTextSelection({from:locate(a,'one'),to:locate(a,'one')+3});a.view.pasteHTML('<p>one first</p><p>second</p>');insert(b,'two','-B')
            }
            if(scenario==='mark'){
              const start=locate(a,'code');a.commands.setTextSelection({from:start,to:start+4});action=a.commands.setBold();insert(b,'tail','-B')
            }
            const queued=[qa.length,qb.length];let passes=0
            while(qa.length||qb.length){if(++passes>30)throw new Error('transport did not settle');const ab=qa.splice(0).reverse(),ba=qb.splice(0).reverse();if(ab.length)Y.applyUpdate(db,Y.mergeUpdates(ab),da);for(const update of ba)Y.applyUpdate(da,update,db)}
            a.state.doc.check();b.state.doc.check()
            return {a:a.getMarkdown(),b:b.getMarkdown(),jsonA:a.getJSON(),jsonB:b.getJSON(),queued,passes,action}
          }finally{a?.destroy();b?.destroy();da.destroy();db.destroy()}
        },
        remoteFilter:({bytes})=>{
          const doc=seed(bytes);let e
          try{
            e=client(doc)
            // Replay a remote mixed-list intermediate state with two paragraphs
            // in its ordinary item. The source replica owns normalization.
            const schema=e.schema,p=text=>schema.nodes.paragraph.create(null,schema.text(text))
            const item=schema.nodes.listItem.create(null,[p('alpha'),p('second')])
            const task=schema.nodes.taskItem.create({checked:false},p('beta'))
            const mixed=schema.nodes.bulletList.create(null,[item,task])
            const tr=e.state.tr.replaceWith(0,e.state.doc.content.size,[mixed,p('tail')]).setMeta(ySyncPluginKey,{isChangeOrigin:true})
            const expected=tr.doc.toJSON();e.view.dispatch(tr)
            return {expected,actual:e.getJSON()}
          }finally{e?.destroy();doc.destroy()}
        }
      }
    `,
    },
  })
  browser = await chromium.launch()
  page = await browser.newPage()
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
})
afterAll(async () => {
  await browser?.close()
})

function seed(source: string) {
  const result = markdownToCollabState(source)
  if (!result.ok) throw new Error("seed refused")
  return result.update
}
const call = (name: string, args: unknown) =>
  page.evaluate(({ name, args }) => Reflect.get(window, "api")[name](args), {
    name,
    args,
  })

test.each(CORPUS)(
  "paridade e montagem sem updates: $name",
  async ({ source, name }) => {
    const update = seed(source)
    const result = await call("parity", { source, bytes: [...update] })
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, update)
      const decoded = getSchema(richEditorContentExtensions()).nodeFromJSON(
        yDocToProsemirrorJSON(doc, "default"),
      )
      expect(decoded.toJSON()).toEqual(result.baselineJSON)
    } finally {
      doc.destroy()
    }
    expect(result.clientJSON).toEqual(result.baselineJSON)
    expect(collabStateToMarkdown(update)).toBe(result.baselineMarkdown)
    expect(result.clientMarkdown).toBe(result.baselineMarkdown)
    expect(result.mounted).toBe(0)
    expect(result.updates).toBe(0)
    if (name === "literalMarkdown")
      expect(JSON.stringify(result.baselineJSON)).toContain("literalMarkdown")
    if (name.startsWith("tabela"))
      expect(JSON.stringify(result.baselineJSON)).toContain('"colspan":3')
  },
)

test.each([
  {
    scenario: "text",
    source: "- alpha\n- beta",
    tokens: ["-A", "-A2", "-B", "-B2"],
  },
  {
    scenario: "remote-list",
    source: "- alpha\n- [ ] beta\n\ntail",
    tokens: ["second", "beta-B"],
  },
  {
    scenario: "indent",
    source: "- alpha\n- beta",
    tokens: ["alpha-B", "beta"],
  },
  {
    scenario: "table",
    source: "| h1 | h2 |\n| --- | --- |\n| one | two |",
    tokens: ["one first second", "two-B"],
  },
  {
    scenario: "mark",
    source: "prefix: `code`\n\ntail",
    tokens: ["**`code`**", "tail-B"],
  },
])(
  "convergência com entrega invertida e em lotes: $scenario",
  async ({ scenario, source, tokens }) => {
    const result = await call("concurrent", {
      scenario,
      bytes: [...seed(source)],
    })
    expect(result.queued[0]).toBeGreaterThan(0)
    expect(result.queued[1]).toBeGreaterThan(0)
    expect(result.a).toBe(result.b)
    expect(result.jsonA).toEqual(result.jsonB)
    for (const token of tokens) expect(result.a).toContain(token)
    if (scenario === "remote-list")
      expect(result.jsonA.content[0].content[0].content).toHaveLength(2)
    if (scenario === "indent") {
      expect(result.action.nested).not.toBe(result.action.before)
      expect(result.action.after).toBe(result.action.before)
    }
    const next = markdownToCollabState(result.a)
    expect(next.ok).toBe(true)
    if (!next.ok) throw new Error("converged state refused")
    expect(sameRendererAst(result.a, collabStateToMarkdown(next.update))).toBe(
      true,
    )
  },
)

test("filtro não reinterpreta a transação remota de uma lista mista", async () => {
  const result = await call("remoteFilter", {
    bytes: [...seed("- alpha\n- [ ] beta")],
  })
  expect(result.actual).toEqual(result.expected)
})

test("recusa fence aberto cujo newline final muda no editor real", async () => {
  const source = "```\na\n\n"
  const output = await call("roundTrip", source)
  expect(sameRendererAst(source, output)).toBe(false)
  expect(markdownToCollabState(source)).toEqual({
    ok: false,
    reason: "unrepresentable",
  })
})
