import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core"
import type * as schema from "@/server/db/schema"

export type AppDatabase = BaseSQLiteDatabase<
  "async" | "sync",
  unknown,
  typeof schema
>
