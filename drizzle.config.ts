import { defineConfig } from "drizzle-kit"

// `DRIZZLE_LOCAL=1` points drizzle-kit at the local libSQL database
// (`DATABASE_URL`, the same file the app runs on); without it a placeholder
// URL is used, which drizzle-kit never opens (it only reads the schema).
export default defineConfig(
  process.env.DRIZZLE_LOCAL === "1"
    ? {
        schema: "./src/server/db/schema.ts",
        out: "./drizzle",
        dialect: "sqlite",
        dbCredentials: {
          url: process.env.DATABASE_URL ?? "file:.data/cinzel-dev.db",
        },
      }
    : {
        schema: "./src/server/db/schema.ts",
        out: "./drizzle",
        dialect: "sqlite",
        dbCredentials: { url: "file:./.data/drizzle-kit-placeholder.sqlite" },
      },
)
