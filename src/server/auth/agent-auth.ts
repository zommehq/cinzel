import { eq, sql } from "drizzle-orm"
import type { AppDatabase } from "@/server/commands/types"
import { user } from "@/server/db/schema"

export function isAgentEmail(email: string): boolean {
  // A terminal DNS root dot must not escape the reserved namespace on
  // endpoints (such as invitations) that accept absolute domain names.
  return email
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "")
    .endsWith("@agents.cinzel.invalid")
}

export async function canReceiveAuthEmail(
  db: AppDatabase,
  email: string,
): Promise<boolean> {
  if (isAgentEmail(email)) return false
  const recipient = await db.query.user.findFirst({
    columns: { kind: true },
    where: eq(sql`lower(${user.email})`, email.trim().toLowerCase()),
  })
  return recipient?.kind !== "agent"
}
