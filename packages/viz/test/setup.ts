import { vi } from "vitest";
import { recording } from "./handed.ts";

// Every test file draws with Herceg's mark functions recording what each
// mark is handed (`handed.ts`), so the suite reads a mark's own table.
vi.mock("herceg", async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>()),
);
