import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { expect, test } from "vitest"

// Fixed expectations from the independent reference editor.
const expectedPastes = [
  {
    id: "<ul><li><p>outer</p><ul><li><p>inner</p></li></ul></li></ul>",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "outer",
            },
          ],
        ],
      },
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "inner",
            },
          ],
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "outer",
                    },
                  ],
                },
                {
                  type: "bulletList",
                  content: [
                    {
                      type: "listItem",
                      content: [
                        {
                          type: "paragraph",
                          content: [
                            {
                              type: "text",
                              text: "inner",
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    reloadedText: "outerinner",
  },
  {
    id: "<ul><li><p>first</p><p>second</p></li></ul>",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "first",
            },
          ],
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "second",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "first",
                    },
                  ],
                },
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "second",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    reloadedText: "firstsecond",
  },
]

const expectedKeyboard = [
  {
    id: "Tab",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
          [
            {
              type: "text",
              text: "beta",
            },
          ],
        ],
      },
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "gamma",
            },
          ],
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
                {
                  type: "bulletList",
                  content: [
                    {
                      type: "listItem",
                      content: [
                        {
                          type: "paragraph",
                          content: [
                            {
                              type: "text",
                              text: "gamma",
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    text: "alphabetagamma",
  },
  {
    id: "Shift+Tab",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
          [
            {
              type: "text",
              text: "beta",
            },
          ],
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "gamma",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "gamma",
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    text: "alphabetagamma",
  },
  {
    id: "Enter",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
          [
            {
              type: "text",
              text: "beta",
            },
          ],
          [
            {
              type: "text",
              text: "g",
            },
          ],
          [
            {
              type: "text",
              text: "amma",
            },
          ],
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "g",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "amma",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    text: "alphabetagamma",
  },
  {
    id: "Backspace",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
          [
            {
              type: "text",
              text: "beta",
            },
          ],
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "gamma",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "gamma",
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    text: "alphabetagamma",
  },
  {
    id: "toggleTaskList",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
        ],
      },
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "beta",
            },
          ],
        ],
        checked: [false],
      },
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "gamma",
            },
          ],
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: {
                checked: false,
              },
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "gamma",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    text: "alphabetagamma",
  },
  {
    id: "toggleBulletList",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
          [
            {
              type: "text",
              text: "beta",
            },
          ],
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "gamma",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "gamma",
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    text: "alphabetagamma",
  },
]

const expectedConsumers = [
  {
    id: "table Tab",
    ast: [
      {
        type: "table",
        header: [
          [
            {
              type: "text",
              text: "a",
            },
          ],
          [
            {
              type: "text",
              text: "b",
            },
          ],
        ],
        rows: [
          [
            [
              {
                type: "text",
                text: "one",
              },
            ],
            [
              {
                type: "text",
                text: "two",
              },
            ],
          ],
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "a",
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "b",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "one",
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "two",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 23,
      to: 26,
    },
  },
  {
    id: "table Shift+Tab",
    ast: [
      {
        type: "table",
        header: [
          [
            {
              type: "text",
              text: "a",
            },
          ],
          [
            {
              type: "text",
              text: "b",
            },
          ],
        ],
        rows: [
          [
            [
              {
                type: "text",
                text: "one",
              },
            ],
            [
              {
                type: "text",
                text: "two",
              },
            ],
          ],
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "a",
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "b",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "one",
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    colwidth: null,
                    align: null,
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "two",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 9,
      to: 10,
    },
  },
  {
    id: "code Tab",
    ast: [
      {
        type: "code",
        text: "one two",
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: {
            language: "ts",
          },
          content: [
            {
              type: "text",
              text: "one two",
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 1,
      to: 1,
    },
  },
  {
    id: "code Shift+Tab",
    ast: [
      {
        type: "code",
        text: "one two",
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: {
            language: "ts",
          },
          content: [
            {
              type: "text",
              text: "one two",
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 1,
      to: 1,
    },
  },
  {
    id: "task list Tab",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
          [
            {
              type: "text",
              text: "beta",
            },
          ],
        ],
        checked: [false, true],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: {
                checked: false,
              },
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
            {
              type: "taskItem",
              attrs: {
                checked: true,
              },
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "beta",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 12,
      to: 12,
    },
  },
  {
    id: "task list Shift+Tab",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
        ],
        checked: [false],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "beta",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: {
                checked: false,
              },
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "beta",
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 12,
      to: 12,
    },
  },
  {
    id: "following paragraph Tab",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "paragraph",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "paragraph",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
        },
      ],
    },
    selection: {
      from: 10,
      to: 10,
    },
  },
  {
    id: "following paragraph Shift+Tab",
    ast: [
      {
        type: "ul",
        items: [
          [
            {
              type: "text",
              text: "alpha",
            },
          ],
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            text: "paragraph",
          },
        ],
      },
    ],
    json: {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "alpha",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "paragraph",
            },
          ],
        },
      ],
    },
    selection: {
      from: 12,
      to: 12,
    },
  },
]

async function setup() {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    tsconfig: "tsconfig.json",
    plugins: [
      {
        name: "icons",
        setup(b) {
          b.onResolve({ filter: /^~icons\// }, (a) => ({
            namespace: "icons",
            path: a.path,
          }))
          b.onLoad({ filter: /.*/, namespace: "icons" }, () => ({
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
 import {EditorState} from '@tiptap/pm/state'
 import {closeHistory} from '@tiptap/pm/history'
 import {parseMarkdown} from '@/lib/markdown'
 const events=[];let e
 const make=id=>createRichEditor({element:document.getElementById(id),value:'',onChange:()=>{},placeholder:'',slashLabel:'',slashLabels:{},mentionMembers:()=>[{id:'review-user',name:'Alpha Reviewer'}],mentionLabels:{empty:'none',list:'people'}})
 window.createEditor=createRichEditor;e=make('editor');const target=make('target');window.edit=e
 e.on('transaction',({transaction,appendedTransactions=[]})=>events.push({steps:transaction.steps.length,appended:appendedTransactions.length}))
 window.ready=new Promise(resolve=>e.on('create',resolve))
 const leaves=doc=>{const rows=[];doc.descendants((n,pos)=>{if(n.isText)rows.push({pos,text:n.text,marks:n.marks.map(m=>m.type.name)})});return rows}
 const snapshot=()=>{e.state.doc.check();const markdown=e.getMarkdown(),before=leaves(e.state.doc);target.commands.setContent(markdown,{contentType:'markdown',emitUpdate:false});target.state.doc.check();return {selection:{from:e.state.selection.from,to:e.state.selection.to},text:e.state.doc.textContent,json:e.getJSON(),markdown,ast:parseMarkdown(markdown,200000),reloadedAST:parseMarkdown(target.getMarkdown(),200000),leaves:before,reloadedText:target.state.doc.textContent,reloaded:leaves(target.state.doc),events:events.slice()}}
 window.api={load:value=>{e.commands.setContent(value,{contentType:'markdown',emitUpdate:false});events.length=0;e.commands.setTextSelection(1);e.view.focus();return snapshot()},find:text=>{const leaf=leaves(e.state.doc).find(n=>n.text.includes(text));return leaf.pos+leaf.text.indexOf(text)},select:(from,to=from)=>{e.commands.setTextSelection({from,to});e.view.focus()},snapshot,codeEdit:()=>{e.chain().insertContent('<code>**__both__**</code>').selectAll().setBold().run();return snapshot()},paste:html=>{e.view.pasteHTML(html);return snapshot()},command:name=>{const ok=e.commands[name]();e.view.focus();return {ok,...snapshot()}},closeHistory:()=>e.view.dispatch(closeHistory(e.state.tr)),finish:()=>{e.destroy();target.destroy()},perf:n=>{
  const schema=e.schema,p=schema.nodes.paragraph,item=schema.nodes.listItem
  const items=Array.from({length:n},()=>item.create(null,p.create(null,schema.text('z'))));const list=schema.nodes.bulletList.create(null,items);const doc=schema.nodes.doc.create(null,[list])
  const filters=e.state.plugins.filter(p=>p.spec.filterTransaction)
  const state=EditorState.create({schema,doc,plugins:filters})
  const tr=state.tr.insertText('x',doc.content.size-3)
  const start=performance.now(),applied=state.applyTransaction(tr),elapsedMs=performance.now()-start
  const proto=Object.getPrototypeOf(doc),old=proto.forEach;let parentVisits=0
  proto.forEach=function(f){return old.call(this,(...args)=>{parentVisits++;return f(...args)})}
  try{state.applyTransaction(state.tr.insertText('x',doc.content.size-3))}finally{proto.forEach=old}
  return {n,sourceCharacters:n*4-1,docSize:doc.content.size,elapsedMs,parentVisits,filterNames:filters.map(p=>p.spec.filterTransaction.name),transactions:applied.transactions.length,textLength:applied.state.doc.textContent.length}
 }}
 `,
    },
  })
  const browser = await chromium.launch(),
    page = await browser.newPage()
  try {
    await page.setContent('<div id="editor"></div><div id="target"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.evaluate(() => Reflect.get(window, "ready"))
    return { browser, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}
const call = (page: Page, name: string, ...args: unknown[]) =>
  page.evaluate(({ name, args }) => Reflect.get(window, "api")[name](...args), {
    name,
    args,
  })

// Waits for a keyboard-driven focus move to land: the editor moves the
// focus natively, but the key is dispatched and the page has to process it
// before `document.activeElement` reflects it, so the assert waits on the
// condition instead of trusting the keypress's return. The 10 s bound is the
// failure case, never the success path — the wait resolves as soon as the
// condition holds.
async function waitFocus(page: Page, id: string): Promise<void> {
  await page.waitForFunction(
    (target) => document.activeElement === document.getElementById(target),
    id,
    { timeout: 10_000 },
  )
}

test("list filter preserves pasted text versus base", async () => {
  const records = []
  try {
    for (const mode of ["current"]) {
      const { browser, page } = await setup()
      try {
        for (const html of [
          "<ul><li><p>outer</p><ul><li><p>inner</p></li></ul></li></ul>",
          "<ul><li><p>first</p><p>second</p></li></ul>",
        ]) {
          await call(page, "load", "")
          const result = await call(page, "paste", html)
          records.push({ mode, html, result })
          expect
            .soft(result.text, "pasted text " + mode + " " + html)
            .not.toBe("")
          expect
            .soft(result.text, "pasted text " + mode + " " + html)
            .toContain(html.includes("outer") ? "inner" : "second")
        }
        await call(page, "finish")
      } finally {
        await browser.close()
      }
    }
  } finally {
    for (const r of records.filter((r) => r.mode === "current")) {
      const base = expectedPastes.find((b) => b.id === r.html)
      expect.soft(r.result.ast).toEqual(base!.ast)
      expect.soft(r.result.json).toEqual(base!.json)
      expect.soft(r.result.reloadedText).toBe(base!.reloadedText)
    }
    console.info(
      "filter-paste-v2 " +
        JSON.stringify(
          records.map((r) => ({
            mode: r.mode,
            html: r.html,
            text: r.result.text,
            ast: r.result.ast,
          })),
        ),
    )
  }
}, 30000)

test("review6: normalization, outside-code marks, undo and redo", async () => {
  const { browser, page } = await setup(),
    records = []
  try {
    const before = await call(page, "load", "__`abc`__ **outside** *after*")
    await call(page, "closeHistory")
    await call(page, "select", (await call(page, "find", "abc")) + 1)
    await page.keyboard.insertText("**__")
    const typed = await call(page, "snapshot")
    records.push({ phase: "before", ...before }, { phase: "typed", ...typed })
    expect.soft(typed.text).toBe("a**__bc outside after")
    expect
      .soft(
        typed.leaves.find(
          (x: { text: string; marks: string[] }) => x.text === "outside",
        ).marks,
      )
      .toContain("bold")
    expect
      .soft(
        typed.leaves.find(
          (x: { text: string; marks: string[] }) => x.text === "after",
        ).marks,
      )
      .toContain("italic")
    expect
      .soft(
        typed.leaves.find((x: { text: string; marks: string[] }) =>
          x.text.startsWith("a**__bc"),
        ).marks,
      )
      .toEqual(["code"])
    expect.soft(typed.events.length).toBeLessThan(10)
    const undo = await call(page, "command", "undo"),
      redo = await call(page, "command", "redo")
    records.push({ phase: "undo", ...undo }, { phase: "redo", ...redo })
    expect.soft(undo.text).toBe(before.text)
    expect.soft(undo.leaves).toEqual(before.leaves)
    expect.soft(redo.text).toBe(typed.text)
    expect.soft(redo.leaves).toEqual(typed.leaves)
    await call(page, "finish")
  } finally {
    console.info("filter-normalization-v2 " + JSON.stringify(records))
    await browser.close()
  }
}, 30000)

test("review6: mixed keyboard preserves literal editor contracts", async () => {
  const records = []
  try {
    for (const mode of ["current"]) {
      const { browser, page } = await setup()
      try {
        for (const mixed of [false, true])
          for (const action of [
            "Tab",
            "Shift+Tab",
            "Enter",
            "Backspace",
            "toggleTaskList",
            "toggleBulletList",
          ]) {
            await call(
              page,
              "load",
              mixed
                ? "- alpha\n- beta\n- [x] gamma"
                : "- alpha\n- beta\n- gamma",
            )
            const text = action === "toggleTaskList" ? "beta" : "gamma",
              pos = await call(page, "find", text)
            await call(page, "select", pos + (action === "Backspace" ? 0 : 1))
            const before = await call(page, "snapshot")
            let after
            if (action.startsWith("toggle"))
              after = await call(page, "command", action)
            else {
              await page.keyboard.press(action)
              after = await call(page, "snapshot")
            }
            records.push({ mode, mixed, action, before, after })
            if (mode === "current") {
              expect.soft(after.reloadedText, action).toBe(after.text)
              expect.soft(after.reloadedAST, action).toEqual(after.ast)
            }
          }
        await call(page, "finish")
      } finally {
        await browser.close()
      }
    }
  } finally {
    for (const r of records.filter((r) => r.mode === "current" && !r.mixed)) {
      const base = expectedKeyboard.find((b) => b.id === r.action)
      expect.soft(r.after.ast, r.action).toEqual(base!.ast)
      expect.soft(r.after.json, r.action).toEqual(base!.json)
      expect.soft(r.after.text, r.action).toBe(base!.text)
    }
    console.info(
      "filter-keyboard-v2 " +
        JSON.stringify(
          records.map((r) => ({
            mode: r.mode,
            mixed: r.mixed,
            action: r.action,
            text: r.after.text,
            markdown: r.after.markdown,
          })),
        ),
    )
  }
}, 30000)

test("review6: bounded large-list filter cost and parent visits", async () => {
  const records = []
  try {
    for (const mode of ["current"]) {
      const { browser, page } = await setup()
      try {
        for (const n of [1000, 5000]) {
          const result = await call(page, "perf", n)
          records.push({ mode, ...result })
          expect.soft(result.transactions).toBe(1)
          expect.soft(result.textLength).toBe(n + 1)
          if (mode === "current")
            expect.soft(result.parentVisits).toBeLessThanOrEqual(n * 3)
        }
        await call(page, "finish")
      } finally {
        await browser.close()
      }
    }
  } finally {
    console.info("filter-perf-v2 " + JSON.stringify(records))
  }
}, 30000)

test("nested mixed paste keeps every word and reader AST", async () => {
  const { browser, page } = await setup()
  try {
    await call(page, "load", "")
    const html =
      '<ul><li><p>outer</p><ul><li><p>inner</p></li></ul></li><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>task</p><p>tail</p></div></li></ul>'
    const r = await call(page, "paste", html)
    expect(r.text).toContain("outer")
    expect(r.text).toContain("inner")
    expect(r.text).toContain("task")
    expect(r.text).toContain("tail")
    expect(r.reloadedText).toBe(r.text)
    expect(r.reloadedAST).toEqual(r.ast)
    const checkMixed = (node: {
      type: string
      content?: { type: string; content?: unknown[] }[]
    }) => {
      const children = node.content ?? []
      if (
        children.some((child) => child.type === "listItem") &&
        children.some((child) => child.type === "taskItem")
      )
        for (const item of children) expect(item.content).toHaveLength(1)
      for (const child of children)
        checkMixed(child as Parameters<typeof checkMixed>[0])
    }
    checkMixed(r.json)
    await call(page, "finish")
  } finally {
    await browser.close()
  }
}, 30000)

test("text edit with a formatting step is normalized rather than discarded", async () => {
  const { browser, page } = await setup()
  try {
    await call(page, "load", "")
    const r = await call(page, "codeEdit")
    expect(r.text).toBe("**__both__**")
    expect(r.reloadedText).toBe(r.text)
    expect(r.leaves[0].marks).toEqual(["code"])
    await call(page, "finish")
  } finally {
    await browser.close()
  }
}, 30000)

test("a no-op Tab must not discard a separate synchronous paste", async () => {
  const { browser, page } = await setup()
  try {
    const r = await page.evaluate(() => {
      const e = Reflect.get(window, "edit"),
        api = Reflect.get(window, "api")
      api.load("- alpha\n- beta\n- [x] gamma")
      api.select(api.find("alpha"))
      const before = api.snapshot()
      let changes = 0
      e.on(
        "transaction",
        ({ transaction }: { transaction: { docChanged: boolean } }) => {
          if (transaction.docChanged) changes++
        },
      )
      e.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          code: "Tab",
          keyCode: 9,
          bubbles: true,
          cancelable: true,
        }),
      )
      const keyChanges = changes,
        afterKey = api.snapshot()
      const pasted = api.paste(
        '<ul><li><p>outer</p><ul><li><p>inner</p></li></ul></li><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>task</p><p>tail</p></div></li></ul>',
      )
      return {
        before: before.text,
        afterKey: afterKey.text,
        keyChanges,
        pasted: pasted.text,
      }
    })
    console.info("tab-scope " + JSON.stringify(r))
    expect(r.keyChanges).toBe(0)
    expect(r.pasted).toContain("outerinnertasktail")
  } finally {
    await browser.close()
  }
}, 30000)

test("Tab and Shift-Tab in tables and code keep base behavior", async () => {
  const records = []
  for (const mode of ["current"]) {
    const { browser, page } = await setup()
    try {
      for (const fixture of [
        {
          kind: "table",
          source: "| a | b |\n| --- | --- |\n| one | two |",
          text: "one",
        },
        { kind: "code", source: "```ts\none two\n```", text: "one" },
        { kind: "task list", source: "- [ ] alpha\n- [x] beta", text: "beta" },
        {
          kind: "following paragraph",
          source: "- alpha\n\nparagraph",
          text: "paragraph",
        },
      ])
        for (const key of ["Tab", "Shift+Tab"]) {
          await call(page, "load", fixture.source)
          await call(page, "select", await call(page, "find", fixture.text))
          await page.keyboard.press(key)
          records.push({
            mode,
            kind: fixture.kind,
            key,
            result: await call(page, "snapshot"),
          })
        }
      await call(page, "finish")
    } finally {
      await browser.close()
    }
  }
  for (const current of records.filter((row) => row.mode === "current")) {
    const base = expectedConsumers.find(
      (row) => row.id === current.kind + " " + current.key,
    )!
    expect(current.result.json, current.kind + " " + current.key).toEqual(
      base.json,
    )
    expect(current.result.selection, current.kind + " " + current.key).toEqual(
      base.selection,
    )
    expect(current.result.ast).toEqual(base.ast)
  }
}, 30000)

test("Tab commits the active mention before mixed-list indentation", async () => {
  const rows = []
  for (const mode of ["current"])
    for (const key of ["Tab", "Shift+Tab"]) {
      const { browser, page } = await setup()
      try {
        await call(page, "load", "- alpha\n- beta\n- [x] gamma")
        await call(page, "select", (await call(page, "find", "beta")) + 4)
        await page.keyboard.insertText(" @Al")
        await page
          .locator('[data-slot="rich-editor-mention-item"]')
          .first()
          .waitFor({ state: "visible", timeout: 5000 })
        const before = await call(page, "snapshot"),
          beforeMenu = await page
            .locator('[data-slot="rich-editor-mention-item"]')
            .count()
        await page.keyboard.press(key)
        const after = await call(page, "snapshot"),
          afterMenu = await page
            .locator('[data-slot="rich-editor-mention-item"]')
            .count()
        const mentions = await page.evaluate(() => {
          const e = Reflect.get(window, "edit"),
            r: { id: string; label: string }[] = []
          e.state.doc.descendants(
            (n: {
              type: { name: string }
              attrs: { id: string; label: string }
            }) => {
              if (n.type.name === "mention")
                r.push({ id: n.attrs.id, label: n.attrs.label })
            },
          )
          return r
        })
        rows.push({
          mode,
          key,
          beforeText: before.text,
          afterText: after.text,
          beforeMenu,
          afterMenu,
          mentions,
          unchanged: JSON.stringify(before.json) === JSON.stringify(after.json),
        })
        expect
          .soft(mentions, mode + " Tab must commit active mention")
          .toHaveLength(1)
        expect.soft(afterMenu, mode + " mention menu must close").toBe(0)
        expect(mentions).toEqual([
          { id: "review-user", label: "Alpha Reviewer" },
        ])
        expect(after.text).toBe("alphabeta  gamma")
      } finally {
        await browser.close()
      }
    }
  console.info("mention-tab " + JSON.stringify(rows))
}, 30000)

test("active mention and slash plugin state bypasses both shortcut previews", async () => {
  const { browser, page } = await setup()
  const preview = () =>
    page.evaluate(() => {
      const e = Reflect.get(window, "edit"),
        state = e.state,
        extension = e.extensionManager.extensions.find(
          (item: { name: string }) => item.name === "representableListKeys",
        )
      const keys = extension.config.addKeyboardShortcuts.call({ editor: e })
      let reads = 0
      const original = Object.getOwnPropertyDescriptor(e, "state")
      Object.defineProperty(e, "state", {
        configurable: true,
        get: () =>
          new Proxy(state, {
            get: (target, key, receiver) => {
              if (key === "selection") reads++
              return Reflect.get(target, key, receiver)
            },
          }),
      })
      try {
        return { tab: keys.Tab(), shift: keys["Shift-Tab"](), reads }
      } finally {
        if (original) Object.defineProperty(e, "state", original)
        else delete e.state
      }
    })
  try {
    for (const kind of ["mention", "slash"]) {
      await call(page, "load", "- alpha\n- beta\n- [x] gamma")
      const pos = await call(page, "find", "beta")
      await call(
        page,
        "select",
        kind === "mention" ? pos + 4 : pos,
        kind === "mention" ? pos + 4 : pos + 4,
      )
      await page.keyboard.insertText(kind === "mention" ? " @Al" : "/")
      await page
        .locator('[data-slot="rich-editor-' + kind + '"]')
        .waitFor({ state: "visible" })
      expect(await preview(), kind).toEqual({
        tab: false,
        shift: false,
        reads: 0,
      })
    }
    await call(page, "load", "- alpha\n- beta\n- [x] gamma")
    await call(page, "select", (await call(page, "find", "beta")) + 1)
    const inactive = await preview()
    expect(inactive.reads).toBeGreaterThan(0)
    expect(inactive.tab).toBe(true)
    await call(page, "finish")
  } finally {
    await browser.close()
  }
}, 30000)

test("bubble menu buttons retain native Tab and Shift-Tab focus", async () => {
  const { browser, page } = await setup()
  try {
    await page.evaluate(async () => {
      const host = document.createElement("div"),
        bubble = document.createElement("div")
      bubble.innerHTML =
        '<input id="bubble-link" aria-label="link"><button id="bubble-first">first</button><button id="bubble-next">next</button>'
      document.body.append(host, bubble)
      const e = Reflect.get(
        window,
        "createEditor",
      )({
        element: host,
        value: "- alpha\n- beta\n- [x] gamma",
        onChange: () => {},
        placeholder: "",
        slashLabel: "",
        slashLabels: {},
        bubbleElement: bubble,
      })
      Reflect.set(window, "bubbleEditor", e)
      await new Promise((resolve) => e.on("create", resolve))
      let start = 0
      e.state.doc.descendants(
        (node: { isText: boolean; text: string }, pos: number) => {
          if (node.isText && node.text === "beta") start = pos
        },
      )
      e.commands.setTextSelection({ from: start, to: start + 4 })
      e.view.focus()
    })
    await page.locator("#bubble-first").waitFor({ state: "visible" })
    await page.locator("#bubble-link").focus()
    await waitFocus(page, "bubble-link")
    await page.keyboard.press("Tab")
    await waitFocus(page, "bubble-first")
    expect(
      await page
        .locator("#bubble-first")
        .evaluate((node) => node === document.activeElement),
    ).toBe(true)
    await page.keyboard.press("Shift+Tab")
    await waitFocus(page, "bubble-link")
    expect(
      await page
        .locator("#bubble-link")
        .evaluate((node) => node === document.activeElement),
    ).toBe(true)
    await page.locator("#bubble-first").focus()
    await waitFocus(page, "bubble-first")
    const before = await page.evaluate(() =>
      Reflect.get(window, "bubbleEditor").getJSON(),
    )
    await page.keyboard.press("Tab")
    await waitFocus(page, "bubble-next")
    expect(
      await page
        .locator("#bubble-next")
        .evaluate((node) => node === document.activeElement),
    ).toBe(true)
    await page.keyboard.press("Shift+Tab")
    await waitFocus(page, "bubble-first")
    expect(
      await page
        .locator("#bubble-first")
        .evaluate((node) => node === document.activeElement),
    ).toBe(true)
    expect(
      await page.evaluate(() => Reflect.get(window, "bubbleEditor").getJSON()),
    ).toEqual(before)
    await call(page, "finish")
  } finally {
    await page.evaluate(() => Reflect.get(window, "bubbleEditor")?.destroy())
    await browser.close()
  }
}, 30000)
