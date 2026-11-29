import { Editor } from "@tiptap/core"
import { build } from "esbuild"
import { chromium } from "playwright"
import { expect, test } from "vitest"
import { type Inline, type MarkdownBlock, parseMarkdown } from "@/lib/markdown"
import { richEditorContentExtensions } from "./tiptap"

const forms = [
  { name: "bold code", source: "- **`alpha`**\n- beta" },
  { name: "linked code", source: "- [`alpha`](https://example.test)\n- beta" },
  { name: "italic code", source: "- *`alpha`*\n- beta" },
  {
    name: "source depths remain flat",
    source: "- **`alpha`**\n  - beta\n    - gamma\n        - delta",
  },
  { name: "nonstandard indentation", source: "\t- **`alpha`**\n   - beta" },
  { name: "compact mixed markers", source: "- **`alpha`**\n* beta\n+ gamma" },
  { name: "non-one ordered start", source: "8. **`alpha`**\n9. beta" },
  { name: "loose lists stay separate", source: "- **`alpha`**\n\n- beta" },
  {
    name: "paragraph and child blocks stay separate",
    source:
      "- **`alpha`**\n\n  paragraph\n\n```ts\ncode\n```\n\n> quote\n\n| a | b |\n| --- | --- |\n| c | d |",
  },
  { name: "mixed tasks", source: "- [ ] **`alpha`**\n- beta\n- [x] gamma" },
  {
    name: "ordered mixed tasks",
    source: "3. [ ] **`alpha`**\n4. beta\n5. [x] gamma",
  },
  { name: "all tasks", source: "- [ ] **`alpha`**\n- [x] beta" },
  { name: "ordered tasks", source: "8. [ ] alpha\n9. [x] beta" },
]
const ast = (source: string) => parseMarkdown(source, 200000)
function firstLeaf(nodes: Inline[]): { text: string } {
  for (const node of nodes) {
    if (node.type === "text" || node.type === "code") return node
    if ("children" in node) return firstLeaf(node.children)
  }
  throw new Error("Synthetic fixture needs text")
}
function firstList(blocks: MarkdownBlock[]) {
  const list = blocks.find(
    (block) => block.type === "ul" || block.type === "ol",
  )
  if (!list || (list.type !== "ul" && list.type !== "ol"))
    throw new Error("Synthetic fixture needs a list")
  return list
}
test.each(forms)(
  "rich list preserves renderer and edits: $name",
  ({ source }) => {
    const editor = new Editor({
      element: null,
      extensions: richEditorContentExtensions(),
      content: source,
      contentType: "markdown",
    })
    try {
      expect(editor.state.doc.firstChild?.type.name).not.toBe("literalMarkdown")
      expect(ast(editor.getMarkdown())).toEqual(ast(source))
      const expected = ast(source),
        list = firstList(expected)
      let textPos = -1
      editor.state.doc.descendants((node, pos) => {
        if (textPos < 0 && node.isText) textPos = pos
      })
      const leaf = firstLeaf(list.items[0])
      editor.view.dispatch(editor.state.tr.insertText("!", textPos + 1))
      leaf.text = leaf.text[0] + "!" + leaf.text.slice(1)
      expect(ast(editor.getMarkdown())).toEqual(expected)
      const root = editor.state.doc.firstChild!
      const first = root.firstChild!
      const item = editor.schema.nodes[first.type.name].create(
        first.type.name === "taskItem" ? { checked: false } : null,
        editor.schema.nodes.paragraph.create(
          null,
          editor.schema.text("new item"),
        ),
      )
      const at = root.nodeSize - 1
      editor.view.dispatch(editor.state.tr.insert(at, item))
      const added = structuredClone(expected),
        addedList = firstList(added)
      addedList.items.push([{ type: "text", text: "new item" }])
      if (addedList.checked)
        addedList.checked.push(item.type.name === "taskItem" ? false : null)
      expect(ast(editor.getMarkdown())).toEqual(added)
      editor.view.dispatch(editor.state.tr.delete(at, at + item.nodeSize))
      expect(ast(editor.getMarkdown())).toEqual(expected)
      let taskPos = -1,
        taskIndex = -1
      editor.state.doc.firstChild?.forEach((node, offset, index) => {
        if (taskPos < 0 && node.type.name === "taskItem") {
          taskPos = 1 + offset
          taskIndex = index
        }
      })
      if (taskPos >= 0) {
        const node = editor.state.doc.nodeAt(taskPos)!
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(taskPos, undefined, {
            ...node.attrs,
            checked: !node.attrs.checked,
          }),
        )
        list.checked![taskIndex] = !list.checked![taskIndex]
        expect(ast(editor.getMarkdown())).toEqual(expected)
      }
      editor.state.doc.check()
    } finally {
      editor.destroy()
    }
  },
)
test("parenthesized marker stays a paragraph in the renderer", () => {
  const source = "1) alpha\n2) beta"
  const editor = new Editor({
    element: null,
    extensions: richEditorContentExtensions(),
    content: source,
    contentType: "markdown",
  })
  try {
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph")
    expect(ast(editor.getMarkdown())).toEqual(ast(source))
  } finally {
    editor.destroy()
  }
})
test.each([
  "- **[alpha](https://example.test)**\n- beta",
  "- **[`alpha`](https://example.test)**\n- beta",
])(
  "noncanonical mark nesting stays literal without new metadata: %s",
  (source) => {
    const editor = new Editor({
      element: null,
      extensions: richEditorContentExtensions(),
      content: source,
      contentType: "markdown",
    })
    try {
      expect(editor.state.doc.firstChild?.type.name).toBe("literalMarkdown")
      expect(ast(editor.getMarkdown())).toEqual(ast(source))
      editor.view.dispatch(
        editor.state.tr.insertText("!", editor.state.doc.content.size - 1),
      )
      expect(ast(editor.getMarkdown())).toEqual(ast(source + "!"))
      editor.state.doc.check()
    } finally {
      editor.destroy()
    }
  },
)

test("real list editing, item commands, checkboxes and clipboard", async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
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
    import {parseMarkdown} from '@/lib/markdown'
    const changes=[]
    const make=(id,callback)=>createRichEditor({element:document.getElementById(id),value:'',onChange:callback,placeholder:'',slashLabel:'',slashLabels:{}})
    const editor=make('editor',value=>changes.push(value)),target=make('target',()=>{})
    window.ready=new Promise(resolve=>editor.on('create',resolve))
    let addedType='listItem'
    const snapshot=()=>{editor.state.doc.check();return {ast:parseMarkdown(editor.getMarkdown(),200000),json:editor.getJSON(),emitted:changes.at(-1),markdown:editor.getMarkdown()}}
    window.listApi={prepare:value=>{editor.commands.setContent(value,{contentType:'markdown',emitUpdate:false});let first=-1;editor.state.doc.descendants((node,pos)=>{if(first<0&&node.isText)first=pos});editor.commands.setTextSelection(first+1);editor.view.focus();return snapshot()},snapshot,add:()=>{const list=editor.state.doc.firstChild;let position=1;for(let i=0;i<list.childCount-1;i++)position+=list.child(i).nodeSize;const last=list.lastChild;addedType=last.type.name;editor.commands.setTextSelection(position+2+last.firstChild.content.size);const allowed=editor.chain().splitListItem(addedType).insertContent('new item').run();editor.view.focus();return allowed},remove:()=>editor.commands.deleteNode(addedType),copy:()=>{editor.commands.selectAll();const html=editor.view.serializeForClipboard(editor.state.selection.content()).dom.innerHTML;target.commands.setContent('',{contentType:'markdown',emitUpdate:false});target.view.pasteHTML(html);target.state.doc.check();return parseMarkdown(target.getMarkdown(),200000)},finish:()=>{editor.destroy();target.destroy()}}
  `,
    },
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.setContent(
      '<div data-slot="rich-editor"><div id="editor"></div><div id="target"></div></div>',
    )
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.evaluate(() => Reflect.get(window, "ready"))
    for (const form of forms) {
      const before = await page.evaluate(
        (source) => Reflect.get(window, "listApi").prepare(source),
        form.source,
      )
      expect(before.ast, form.name).toEqual(ast(form.source))
      expect(before.json.content[0].type, form.name).not.toBe("literalMarkdown")
      await page.keyboard.insertText("!")
      const expected = ast(form.source),
        list = firstList(expected),
        leaf = firstLeaf(list.items[0])
      leaf.text = leaf.text[0] + "!" + leaf.text.slice(1)
      expect(
        (await page.evaluate(() => Reflect.get(window, "listApi").snapshot()))
          .ast,
        form.name + " type",
      ).toEqual(expected)
      expect(
        await page.evaluate(() => Reflect.get(window, "listApi").add()),
        form.name + " add",
      ).toBe(true)
      const added = structuredClone(expected),
        addedList = firstList(added)
      const newTask =
        list.checked?.at(-1) !== null && list.checked?.at(-1) !== undefined
      const newInlines = structuredClone(list.items.at(-1)!)
      firstLeaf(newInlines).text = "new item"
      addedList.items.push(newInlines)
      if (addedList.checked) addedList.checked.push(newTask ? false : null)
      expect(
        (await page.evaluate(() => Reflect.get(window, "listApi").snapshot()))
          .ast,
        form.name + " new item",
      ).toEqual(added)
      expect(
        await page.evaluate(() => Reflect.get(window, "listApi").remove()),
      ).toBe(true)
      expect(
        (await page.evaluate(() => Reflect.get(window, "listApi").snapshot()))
          .ast,
        form.name + " remove",
      ).toEqual(expected)
      if (list.checked) {
        const index = list.checked.findIndex((value) => value !== null)
        await page.locator('#editor input[type="checkbox"]').first().click()
        list.checked[index] = !list.checked[index]
        expect(
          (await page.evaluate(() => Reflect.get(window, "listApi").snapshot()))
            .ast,
          form.name + " checkbox",
        ).toEqual(expected)
      }
      const state = await page.evaluate(() =>
        Reflect.get(window, "listApi").snapshot(),
      )
      expect(ast(state.emitted), form.name + " callback").toEqual(expected)
      expect(
        await page.evaluate(() => Reflect.get(window, "listApi").copy()),
        form.name + " clipboard",
      ).toEqual(expected)
    }
    expect(errors).toEqual([])
    await page.evaluate(() => Reflect.get(window, "listApi").finish())
  } finally {
    await browser.close()
  }
}, 30000)

async function interactionEditor() {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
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
    import {parseMarkdown} from '@/lib/markdown'
    const make=id=>createRichEditor({element:document.getElementById(id),value:'',onChange:()=>{},placeholder:'',slashLabel:'',slashLabels:{}})
    const editor=make('editor'),target=make('target')
    window.ready=new Promise(resolve=>editor.on('create',resolve))
    const project=node=>({type:node.type,...(node.text!==undefined?{text:node.text}:{}),...(node.marks?.length?{marks:node.marks.map(mark=>({type:mark.type,...(mark.type==='link'?{href:mark.attrs.href}:{})}))}:{}),...(node.type==='taskItem'?{checked:node.attrs.checked}:{}),...(node.content?.length?{content:node.content.filter(child=>node.type!=='doc'||child.type!=='paragraph'||child.content?.length).map(project)}:{})})
    const leaves=doc=>{const values=[];doc.descendants(node=>{if(node.isText)values.push({text:node.text,marks:node.marks.map(mark=>mark.type.name)})});return values}
    window.interact={load:(source,text,end=false)=>{editor.commands.setContent(source,{contentType:'markdown',emitUpdate:false});let from;editor.state.doc.descendants((node,pos)=>{if(from===undefined&&node.isText&&node.text.includes(text))from=pos+node.text.indexOf(text)});editor.commands.setTextSelection(end?from+text.length:{from,to:from+text.length});editor.view.focus()},caret:()=>{editor.commands.setTextSelection(editor.state.selection.from+1);editor.view.focus()},link:()=>{const data=new DataTransfer();data.setData('text/plain','https://example.test');editor.view.dom.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))},task:()=>editor.commands.toggleTaskList(),snapshot:()=>{editor.state.doc.check();const markdown=editor.getMarkdown(),json=project(editor.getJSON()),before=leaves(editor.state.doc);target.commands.setContent(markdown,{contentType:'markdown',emitUpdate:false});target.state.doc.check();return {markdown,json,reloaded:project(target.getJSON()),before,after:leaves(target.state.doc),ast:parseMarkdown(markdown,200000),reloadedAST:parseMarkdown(target.getMarkdown(),200000),text:editor.state.doc.textContent,reloadedText:target.state.doc.textContent}},finish:()=>{editor.destroy();target.destroy()}}
  `,
    },
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="editor"></div><div id="target"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.evaluate(() => Reflect.get(window, "ready"))
    return { browser, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}
test("marked code shortcuts and selection links never change reader content", async () => {
  const { browser, page } = await interactionEditor()
  try {
    const mod = await page.evaluate(() =>
      /Mac|iP(hone|[oa]d)/.test(navigator.platform) ? "Meta" : "Control",
    )
    for (const fixture of [
      { value: "abc", keys: ["b"], marks: ["bold", "code"] },
      { value: "abc", keys: ["i"], marks: ["code", "italic"] },
      { value: "abc", keys: ["b", "i"], marks: ["bold", "code", "italic"] },
      { value: "**x**", keys: ["b"], marks: ["bold", "code"] },
      { value: "**__both__**", keys: ["b"], marks: ["code"] },
      { value: "* x _ y", keys: ["i"], marks: ["code"] },
      { value: "abc", keys: [], link: true, marks: ["code", "link"] },
      { value: "] tail", keys: [], link: true, marks: ["code"] },
      {
        value: "abc",
        keys: ["b", "i"],
        link: true,
        marks: ["bold", "code", "italic", "link"],
      },
    ]) {
      const source = " ```` " + fixture.value + " ````"
      await page.evaluate(
        ({ source, value }) =>
          Reflect.get(window, "interact").load(source, value),
        { source, value: fixture.value },
      )
      for (const key of fixture.keys) await page.keyboard.press(mod + "+" + key)
      if (fixture.link)
        await page.evaluate(() => Reflect.get(window, "interact").link())
      const result = await page.evaluate(() =>
        Reflect.get(window, "interact").snapshot(),
      )
      expect.soft(result.text, fixture.value).toBe(fixture.value)
      expect
        .soft(result.before[0].marks.slice().sort(), fixture.value)
        .toEqual(fixture.marks.slice().sort())
      expect.soft(result.after, fixture.value).toEqual(result.before)
      expect.soft(result.reloadedText, fixture.value).toBe(fixture.value)
      let inline: Inline = { type: "code", text: fixture.value }
      if (fixture.marks.includes("italic"))
        inline = { type: "em", children: [inline] }
      if (fixture.marks.includes("bold"))
        inline = { type: "strong", children: [inline] }
      if (fixture.marks.includes("link"))
        inline = {
          type: "link",
          href: "https://example.test",
          children: [inline],
        }
      expect
        .soft(result.ast, fixture.value)
        .toEqual([{ type: "paragraph", children: [inline] }])
    }
    for (const fixture of [
      { source: "**_`abc`_**", value: "abc" },
      { source: "__`**x**`__", value: "**x**" },
    ]) {
      await page.evaluate(
        ({ source, value }) =>
          Reflect.get(window, "interact").load(source, value),
        fixture,
      )
      const result = await page.evaluate(() =>
        Reflect.get(window, "interact").snapshot(),
      )
      expect(result.ast).toEqual(ast(fixture.source))
      expect(result.text).toBe(fixture.value)
      expect(result.after).toEqual(result.before)
    }
    for (const source of [
      "# `**__both__**`",
      "> `**__both__**`",
      "- `**__both__**`",
      "| h | v |\n| --- | --- |\n| `**__both__**` | z |",
    ]) {
      await page.evaluate(
        (source) =>
          Reflect.get(window, "interact").load(source, "**__both__**"),
        source,
      )
      await page.keyboard.press(mod + "+b")
      const result = await page.evaluate(() =>
        Reflect.get(window, "interact").snapshot(),
      )
      expect(
        result.before.find(
          (leaf: { text: string; marks: string[] }) =>
            leaf.text === "**__both__**",
        ).marks,
        source,
      ).toEqual(["code"])
      expect(result.after, source).toEqual(result.before)
      expect(result.reloadedAST, source).toEqual(result.ast)
    }
    await page.evaluate(() =>
      Reflect.get(window, "interact").load("`abc`", "abc"),
    )
    await page.keyboard.press(mod + "+b")
    await page.evaluate(() => Reflect.get(window, "interact").caret())
    await page.keyboard.insertText("**__")
    const typed = await page.evaluate(() =>
      Reflect.get(window, "interact").snapshot(),
    )
    expect(typed.text).toBe("a**__bc")
    expect(typed.before).toEqual([{ text: "a**__bc", marks: ["code"] }])
    expect(typed.after).toEqual(typed.before)
    await page.evaluate(() => Reflect.get(window, "interact").finish())
  } finally {
    await browser.close()
  }
}, 30000)
test("mixed-list keyboard only leaves renderer-representable states", async () => {
  const { browser, page } = await interactionEditor()
  try {
    const source = "- alpha\n- beta\n- [x] gamma"
    for (const key of ["Tab", "Shift+Tab", "Enter", "task"]) {
      await page.evaluate(
        ({ source, key }) =>
          Reflect.get(window, "interact").load(
            source,
            key === "task" ? "beta" : "gamma",
          ),
        { source, key },
      )
      await page.evaluate(() => Reflect.get(window, "interact").caret())
      const before = await page.evaluate(() =>
        Reflect.get(window, "interact").snapshot(),
      )
      if (key === "task")
        await page.evaluate(() => Reflect.get(window, "interact").task())
      else await page.keyboard.press(key)
      const result = await page.evaluate(() =>
        Reflect.get(window, "interact").snapshot(),
      )
      expect.soft(result.reloaded, key).toEqual(result.json)
      expect.soft(result.reloadedAST, key).toEqual(result.ast)
      expect.soft(result.reloadedText, key).toBe(result.text)
      if (key === "Tab") expect.soft(result.json).toEqual(before.json)
    }
    await page.evaluate(
      (source) => Reflect.get(window, "interact").load(source, "gamma", true),
      source,
    )
    const before = await page.evaluate(() =>
      Reflect.get(window, "interact").snapshot(),
    )
    await page.keyboard.press("Enter")
    const result = await page.evaluate(() =>
      Reflect.get(window, "interact").snapshot(),
    )
    expect(result.text).toBe(before.text)
    expect(result.reloadedAST).toEqual(result.ast)
    await page.evaluate(() => Reflect.get(window, "interact").finish())
  } finally {
    await browser.close()
  }
}, 30000)
