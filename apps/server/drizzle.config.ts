import { defineConfig } from "drizzle-kit";

/** Writes SQL migrations for `src/db/schema.ts` to `drizzle/` (`pnpm db:generate`). */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
