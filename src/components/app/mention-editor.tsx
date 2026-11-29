import type { ComponentProps } from "react"
import {
  MentionMembersProvider,
  useMentionMembers,
} from "@/components/ui/markdown"
import { RichEditor } from "@/components/ui/rich-editor"

/** Keep disabled agents readable in history while excluding them from the editor's suggestions. */
export function MentionEditor(props: ComponentProps<typeof RichEditor>) {
  const members = useMentionMembers()
  if (!members) return <RichEditor {...props} />
  const activeMembers = members.filter(
    (member) =>
      Reflect.get(member, "kind") !== "agent" || !Reflect.get(member, "banned"),
  )
  return (
    <MentionMembersProvider members={activeMembers}>
      <RichEditor {...props} />
    </MentionMembersProvider>
  )
}
