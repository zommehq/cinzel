export {
  RichEditor,
  type RichEditorProps,
  type RichEditorVariant,
} from "./rich-editor"
// Type-only re-exports: `./tiptap` (the Tiptap bundle) must stay behind the
// dynamic `import()` inside `rich-editor.tsx`, so nothing here may import it
// as a value.
export type { SlashItem, SlashItemKey } from "./tiptap"
