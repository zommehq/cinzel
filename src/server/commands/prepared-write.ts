import type { SQL } from "drizzle-orm"
import type { AtomicStatement } from "@/server/db/transaction"

/** Internal command preparation: builders are lazy; only the caller executes them. */
export interface PreparedWrite<T> {
  id: string
  statements: AtomicStatement[]
  succeeded: SQL
  finish(results: readonly unknown[]): Promise<T>
  diagnose(): Promise<void>
  rethrow(error: unknown): Promise<never>
}
