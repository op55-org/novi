import {
  fileChoicesSchema,
  fileProblem,
  UPLOAD_PART_BYTES,
  type UploadStatus,
  uploadRoutes,
} from "@novi/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ADMIN_ID, FakeNovi, newId, openApp } from "./admin/harness.tsx";
import { type Call, ok, refuse, Wire } from "./wire.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

const root = "/api/v1/uploads";
const tablePath = "/api/v1/uploaded-tables/";
const impact = { names: [], others: 0, columns: [] };
const fileBytes = UPLOAD_PART_BYTES + 1;
const conflict = () => refuse(409, "conflict", "Check the table again.");
const invalid = () => refuse(400, "invalid-request", "Check the file.");

/** A single reservation and a table, with independent upload and row permissions. */
class Files {
  shell = new FakeNovi();
  allowed = true;
  table = { id: newId(), name: "Places", revision: 1, impact };
  status: UploadStatus = {
    id: newId(),
    name: "Rows",
    fileName: "Rows.csv",
    size: 0,
    received: 0,
    parts: [],
    stage: "sending",
    target: null,
    table: null,
    error: null,
    rows: 0,
    choices: {},
  };
  exists = false;
  token = "";
  blocked = false;
  late = false;
  wire = new Wire((call) => this.answer(call));
  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (!path.includes("/api/v1/upload")) return this.shell.fetch(input, init);
    if (path.includes("/parts/")) {
      const index = Number(path.split("/").at(-1));
      const expected = Math.min(UPLOAD_PART_BYTES, this.status.size - index * UPLOAD_PART_BYTES);
      if (!(init?.body instanceof Blob) || init.body.size !== expected)
        return Response.json(invalid().body, { status: 400 });
    }
    if (this.late && path.endsWith("/preview"))
      return this.wire.fetch(input, { ...init, signal: null });
    return this.wire.fetch(input, init);
  });
  answer({ path, method, body }: Call) {
    if (path === root && method === "GET")
      return ok({ allowed: this.allowed, fileBytes, totalBytes: fileBytes, columns: 2000 });
    if (!this.allowed) return refuse(403, "forbidden", "Ask your administrator.");
    if (path === tablePath + this.table.id) {
      if (method === "GET") return ok({ ...this.table });
      const change = uploadRoutes.rename.body?.parse(body);
      if (!change) return invalid();
      if (change.revision !== this.table.revision) return conflict();
      this.table = { ...this.table, name: change.name, revision: change.revision + 1 };
      return ok({ ok: true });
    }
    const row = this.status;
    if (path === root) {
      const sent = uploadRoutes.begin.body?.parse(body);
      if (!sent) return invalid();
      if (fileProblem(sent.fileName, sent.size, fileBytes) || this.exists) return invalid();
      this.exists = true;
      Object.assign(row, sent);
      return ok({ ...row });
    }
    const base = root + "/" + row.id;
    if (!path.startsWith(base) || !this.exists) return refuse(404, "not-found", "Expired.");
    if (method === "DELETE") {
      if (row.stage !== "reading") this.exists = false;
      return ok({ ok: true });
    }
    if (method === "GET") return ok({ ...row });
    if (method === "PUT" && row.stage === "sending") {
      const index = Number(path.split("/").at(-1));
      if (!row.parts.includes(index)) {
        row.parts = [...row.parts, index];
        row.received += Math.min(UPLOAD_PART_BYTES, row.size - index * UPLOAD_PART_BYTES);
      }
      return ok({ received: row.received });
    }
    if (path.endsWith("/finish") && row.received === row.size) {
      row.stage = "ready";
      return ok({ ...row });
    }
    if (row.stage !== "ready") return conflict();
    if (path.endsWith("/preview")) {
      const choices = fileChoicesSchema.parse(body);
      const edit = choices.columns?.[0];
      const type = edit?.type ?? "text";
      const count = type === "text" ? 0 : 1;
      this.blocked = !!(edit?.omit || (count && !edit?.emptyInvalid));
      this.token = newId();
      return ok({
        token: this.token,
        timeZone: "UTC",
        groups: ["Planning"],
        impact,
        problem: this.blocked ? "Choose a type." : null,
        values: [[choices.header === false ? "City" : "<city>"]],
        problems: [{ count, examples: count ? ["<city>"] : [], ambiguous: false }],
        reading: {
          version: 1,
          rows: choices.header === false ? 2 : 1,
          header: choices.header ?? true,
          delimiter: ",",
          columns: [
            {
              name: edit?.name ?? "City",
              type,
              scale: 0,
              omit: !!edit?.omit,
              emptyInvalid: !!edit?.emptyInvalid,
            },
          ],
        },
      });
    }
    if (path.endsWith("/confirm") && body?.token === this.token && !this.blocked) {
      row.stage = "reading";
      row.name = String(body.name);
      row.rows = 1;
      return ok({ ...row });
    }
    return conflict();
  }
}
const button = (name: string) => screen.findByRole("button", { name });
async function choose(file = new File(["City\n<city>"], "Rows.csv")) {
  fireEvent.change(await screen.findByLabelText("Delimited text file"), {
    target: { files: [file] },
  });
}
it("refuses workbooks and oversized files before reserving", async () => {
  const api = new Files();
  openApp("/upload", api);
  await choose(new File(["x"], "sheet.xlsx"));
  expect(await screen.findByText(/Save the sheet as CSV/)).toBeTruthy();
  await choose(new File([new ArrayBuffer(fileBytes + 1)], "too-big.csv"));
  expect(await screen.findByText(/at most/)).toBeTruthy();
  expect(api.wire.callsTo("POST", /uploads$/)).toHaveLength(0);
});
it("retries only the part that failed", async () => {
  const api = new Files();
  const user = userEvent.setup();
  openApp("/upload", api);
  api.wire.interrupt("PUT", /parts\/1$/, invalid);
  await choose(new File([new ArrayBuffer(fileBytes)], "Rows.csv"));
  const main = within(await screen.findByRole("main"));
  await user.click(await main.findByRole("button", { name: "Retry" }));
  await button("Create table");
  expect(api.wire.callsTo("PUT", /parts/).map((c) => c.path.at(-1))).toEqual(["0", "1", "1"]);
});
it("drops a name on Escape, cancels stale previews, and discards the reservation on leaving", async () => {
  const api = new Files();
  const app = openApp("/upload", api);
  const user = userEvent.setup();
  await choose();
  const name = await screen.findByRole("textbox", { name: "Column 1 name" });
  await user.type(name, " changed{Escape}");
  expect((name as HTMLInputElement).value).toBe("City");
  expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(1);
  expect(await screen.findByText("<city>")).toBeTruthy();
  const held = api.wire.hold("POST", /preview$/);
  const header = screen.getByRole("checkbox", { name: "First row has column names" });
  await user.click(header);
  expect(await screen.findByText(/Preview out of date/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create table" })).toBeNull();
  await user.click(header);
  expect(held.count()).toBe(1);
  held.end();
  await button("Create table");
  expect(screen.queryByText("City")).toBeNull();
  app.unmount();
  await waitFor(() => expect(api.exists).toBe(false));
});
it("requires explicit consent for missing values and sends the chosen reading once", async () => {
  const api = new Files();
  const user = userEvent.setup();
  openApp("/upload", api);
  await choose();
  await user.click(await screen.findByRole("combobox", { name: "Type of City" }));
  await user.click(await screen.findByRole("option", { name: "Whole number" }));
  expect(await screen.findByText(/won’t read/)).toBeTruthy();
  expect(((await button("Create table")) as HTMLButtonElement).disabled).toBe(true);
  await user.click(screen.getByRole("checkbox", { name: "Leave these empty" }));
  const held = api.wire.hold("POST", /confirm$/);
  const create = await button("Create table");
  await user.dblClick(create);
  expect(held.count()).toBe(1);
  expect(api.wire.callsTo("POST", /confirm$/).map((c) => c.body)).toEqual([
    { token: api.token, name: "Rows" },
  ]);
  held.end();
  expect(await screen.findByText("1 row read")).toBeTruthy();
});
it("resumes a confirmed file from server progress without sending it again", async () => {
  const api = new Files();
  api.exists = true;
  api.status.stage = "reading";
  api.status.rows = 1024;
  sessionStorage.setItem(`upload.${ADMIN_ID}.new`, api.status.id);
  const app = openApp("/upload", api);
  await screen.findByText(/1,024 rows read/);
  app.unmount();
  expect(api.wire.callsTo("DELETE", /uploads/)).toHaveLength(0);
  expect(api.wire.callsTo("POST", /uploads/)).toHaveLength(0);
});
it("keeps the draft revision across a fresh read and keeps the failed rename", async () => {
  const api = new Files();
  const user = userEvent.setup();
  const app = openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Rename table"));
  const name = await screen.findByRole("textbox", { name: "Table name" });
  await user.type(name, " near me");
  api.table = { ...api.table, name: "Elsewhere", revision: 2 };
  await act(() => app.queryClient.invalidateQueries());
  await user.click(await button("Rename table"));
  expect(await screen.findByText("Check the table again.")).toBeTruthy();
  expect((name as HTMLInputElement).value).toBe("Places near me");
  expect(api.table.name).toBe("Elsewhere");
});

it("disowns a stale preview even if the server replies after the current reading", async () => {
  const api = new Files();
  api.late = true;
  const user = userEvent.setup();
  openApp("/upload", api);
  await choose();
  await button("Create table");
  const held = api.wire.hold("POST", /preview$/);
  const header = screen.getByRole("checkbox", { name: "First row has column names" });
  await user.click(header);
  await user.click(header);
  expect(held.count()).toBe(2);
  held.release(1);
  await button("Create table");
  await act(async () => held.end());
  expect(screen.queryByText("City")).toBeNull();
  expect(screen.getByText("<city>")).toBeTruthy();
});
