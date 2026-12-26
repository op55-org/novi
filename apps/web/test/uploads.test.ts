import {
  fileChoicesSchema,
  fileProblem,
  impactSchema,
  UPLOAD_PART_BYTES,
  type UploadImpact,
  type UploadStatus,
  uploadRoutes,
} from "@novi/core";
import { sameExpr } from "@novi/query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ADMIN_ID, FakeNovi, me, newId, openApp } from "./admin/harness.tsx";
import { recordedRequests, runRequests } from "./requests.ts";
import requests from "./upload-requests.json" with { type: "json" };
import { type Call, ok, refuse, Wire } from "./wire.ts";

afterEach(async () => {
  cleanup();
  await Promise.resolve();
  await Promise.resolve();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  history.replaceState(null, "");
  vi.restoreAllMocks();
});

const root = "/api/v1/uploads";
const tablePath = "/api/v1/uploaded-tables/";
const impact: UploadImpact = {
  signature: "",
  policies: [],
  metadata: [],
  filters: [],
  names: [],
  others: 0,
  columns: [],
};
const fileBytes = UPLOAD_PART_BYTES + 1;
const conflict = () => refuse(409, "conflict", "Check the table again.");
const changedUses = (current: UploadImpact) =>
  refuse(409, "conflict", "Check the table again.", { impact: impactSchema.parse(current) });
const invalid = () => refuse(400, "invalid-request", "Check the file.");

/** Reservations by id and a table, with independent upload and row permissions. */
class Files {
  shell = new FakeNovi();
  allowed = true;
  peer = false;
  table = { id: newId(), name: "Places", revision: 1, impact };
  status = this.fresh();
  fresh(): UploadStatus {
    return {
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
  }
  drafts = new Map<string, UploadStatus>();
  reviews = new Map<
    string,
    { token: string; blocked: boolean; impact: UploadImpact; canQuery: boolean }
  >();
  get exists() {
    return this.drafts.has(this.status.id);
  }
  set exists(present: boolean) {
    if (present) this.drafts.set(this.status.id, this.status);
    else this.drafts.delete(this.status.id);
  }
  get token() {
    return this.reviews.get(this.status.id)?.token;
  }
  removed = false;

  late = false;
  wire = new Wire((call) => this.answer(call));
  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (!path.includes("/api/v1/upload") && !path.includes("/api/v1/permissions/uploads"))
      return this.shell.fetch(input, init);
    if (path.includes("/parts/")) {
      const index = Number(path.split("/").at(-1));
      const row = this.drafts.get(path.split("/").at(-3) ?? "");
      if (!row || this.peer) return this.wire.fetch(input, init);
      const expected = Math.min(UPLOAD_PART_BYTES, row.size - index * UPLOAD_PART_BYTES);
      if (!(init?.body instanceof Blob) || init.body.size !== expected)
        return Response.json(invalid().body, { status: 400 });
    }
    if (this.late && path.endsWith("/preview"))
      return this.wire.fetch(input, { ...init, signal: null });
    return this.wire.fetch(input, init);
  });
  pendingChange() {
    return [...this.drafts.values()].some((draft) => draft.stage === "reading");
  }
  answer({ path, method, body }: Call) {
    if (path === root && method === "GET")
      return ok({ allowed: this.allowed, fileBytes, totalBytes: fileBytes, columns: 2000 });
    if (path === "/api/v1/permissions/uploads" && method === "GET" && this.shell.isAdmin)
      return ok({ revision: 1, source: null, groups: [], allowed: [] });
    if (path === "/api/v1/permissions/uploads")
      return refuse(403, "forbidden", "Only administrators may change permissions.");
    if (
      path.startsWith(tablePath) &&
      (!this.allowed || this.peer || this.removed || path !== tablePath + this.table.id)
    )
      return method === "GET" ? ok(null) : refuse(404, "not-found", "No table.");
    if (!this.allowed) return refuse(403, "forbidden", "Ask your administrator.");
    if (path === tablePath.slice(0, -1))
      return ok({
        tables: this.removed
          ? []
          : [{ id: this.table.id, name: this.table.name, canQuery: this.shell.isAdmin }],
        next: null,
      });
    if (path === tablePath + this.table.id && !this.removed) {
      if (method === "GET") return ok(uploadRoutes.manage.response.parse(this.table));
      if (method === "DELETE") {
        const remove = uploadRoutes.remove.body?.parse(body);
        if (!remove || remove.revision !== this.table.revision) return conflict();
        if (!sameExpr(remove.impact, this.table.impact)) return changedUses(this.table.impact);
        if (this.pendingChange())
          return refuse(
            429,
            "rate-limited",
            "Other files are being uploaded. Wait for one to finish and try again.",
          );
        this.status = { ...this.fresh(), stage: "reading", name: this.table.name, fileName: "" };
        this.exists = true;
        this.removed = true;
        return ok({ ...this.status });
      }
      const change = uploadRoutes.rename.body?.parse(body);
      if (!change) return invalid();
      if (change.revision !== this.table.revision) return conflict();
      this.table = { ...this.table, name: change.name, revision: change.revision + 1 };
      return ok({ ok: true });
    }
    if (path === root) {
      const sent = uploadRoutes.begin.body?.parse(body);
      if (!sent) return invalid();
      if (sent.target && (this.removed || sent.target.id !== this.table.id))
        return refuse(404, "not-found", "No table.");
      if (sent.target && sent.target.revision !== this.table.revision) return conflict();
      if (fileProblem(sent.fileName, sent.size, fileBytes)) return invalid();
      if (
        [...this.drafts.values()].filter((d) => ["sending", "ready", "reading"].includes(d.stage))
          .length >= 3
      )
        return refuse(429, "rate-limited", "Finish or cancel an upload.");
      const row: UploadStatus = {
        ...this.fresh(),
        name: sent.fileName.replace(/\.csv$/i, ""),
      };
      this.status = row;
      this.exists = true;
      Object.assign(row, sent);
      return ok({ ...row });
    }
    const row = this.drafts.get(path.slice(root.length + 1).split("/")[0] ?? "");
    if (!row || this.peer)
      return method === "DELETE" ? ok({ ok: true }) : refuse(404, "not-found", "Expired.");
    if (method === "DELETE") {
      if (row.stage !== "reading" && row.stage !== "done") this.drafts.delete(row.id);
      return ok({ ok: true });
    }
    if (method === "GET") return ok(uploadRoutes.status.response.parse(row));
    if (method === "PUT") {
      const index = Number(path.split("/").at(-1));
      if (!row.parts.includes(index)) {
        if (row.stage !== "sending") return conflict();
        row.parts = [...row.parts, index];
        row.received += Math.min(UPLOAD_PART_BYTES, row.size - index * UPLOAD_PART_BYTES);
      }
      return ok({ received: row.received });
    }
    if (path.endsWith("/finish")) {
      if (row.stage === "sending") {
        if (row.received !== row.size) return invalid();
        row.stage = "ready";
      }
      return ok({ ...row });
    }
    const review = this.reviews.get(row.id);
    if (path.endsWith("/confirm") && (row.stage === "reading" || row.stage === "done"))
      return review && body?.token === review.token && (row.target || row.name === body.name)
        ? ok({ ...row })
        : conflict();
    if (row.stage !== "ready" || (row.target && row.target.revision !== this.table.revision))
      return conflict();
    if (path.endsWith("/preview")) {
      const choices = fileChoicesSchema.parse(body);
      const edit = choices.columns?.[0];
      const type = edit?.type ?? "text";
      const count = type === "text" ? 0 : 1;
      const blocked = !!(edit?.omit || (count && !edit?.emptyInvalid));
      const token = newId();
      const reviewed = impactSchema.parse(row.target ? this.table.impact : impact);
      this.reviews.set(row.id, {
        blocked,
        token,
        impact: reviewed,
        canQuery: this.shell.isAdmin,
      });
      return ok({
        token,
        timeZone: "UTC",
        canQuery: this.shell.isAdmin,
        groups: ["Planning"],
        impact: reviewed,
        problem: blocked ? "Choose a type." : null,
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
    if (path.endsWith("/confirm") && review && body?.token === review.token && !review.blocked) {
      if (row.target && !sameExpr(review.impact, this.table.impact))
        return changedUses(this.table.impact);
      if (review.canQuery !== this.shell.isAdmin) return conflict();
      if (
        !row.target &&
        !this.removed &&
        this.table.name.toLowerCase() === String(body.name).toLowerCase()
      )
        return refuse(409, "conflict", "Choose another table name.", { field: "name" });
      if (this.pendingChange())
        return refuse(
          429,
          "rate-limited",
          "Other files are being uploaded. Wait for one to finish and try again.",
        );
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
it.each(
  ["down", "up"].flatMap((direction) =>
    [
      "alone",
      "Shift",
      "ArrowDown",
      "second touch",
      "second cancel",
      "second release before click",
      "pen before compatibility click",
      "click with pointer id",
      "click without pointer id",
      "reopen with mouse held",
      "reopen with touch held",
      "release outside",
      "cancel outside",
      "no click",
      "mouse",
      "keyboard",
      "cancel",
    ].map((gesture) => ({ direction, gesture })),
  ),
)(
  "holding and releasing the $direction arrow with $gesture leaves the type and preview alone",
  async ({ direction, gesture }) => {
    const api = new Files();
    const user = userEvent.setup();
    openApp("/upload", api);
    await choose();
    const select = await screen.findByRole("combobox", { name: "Type of City" });
    await user.click(select);
    const down = direction === "down";
    if (!down) {
      await user.click(await screen.findByRole("option", { name: "Whole number" }));
      await screen.findByText(/won’t read/);
      await user.click(select);
    }
    const count = down ? 1 : 2;
    let list = await screen.findByRole("listbox");
    const viewport = list.querySelector<HTMLElement>(".ui-select__viewport");
    if (!viewport) throw Error("Missing list");
    const edge = down ? "Date and time with zone" : "Text";
    let option = screen.getByRole("option", { name: edge });
    Object.defineProperties(viewport, {
      scrollHeight: { value: 396 },
      clientHeight: { value: 308 },
    });
    Object.defineProperty(
      screen.getByRole("option", { name: down ? "Text" : "Whole number" }),
      "offsetHeight",
      { value: 44 },
    );
    viewport.scrollTop = down ? 0 : 88;
    fireEvent.scroll(viewport);
    const arrow = list.querySelector(".ui-select__scroll");
    if (!arrow) throw Error("Missing arrow");
    const touch = {
      pointerId: gesture === "click without pointer id" ? 0 : 3,
      isPrimary: true,
      pointerType:
        gesture === "mouse" || gesture === "reopen with mouse held" || gesture.endsWith("outside")
          ? "mouse"
          : "touch",
    };
    fireEvent.pointerDown(arrow, touch);
    await waitFor(() =>
      expect(down ? viewport.scrollTop >= 88 : viewport.scrollTop <= 0).toBe(true),
    );
    fireEvent.scroll(viewport);
    expect(arrow.isConnected).toBe(false);
    if (gesture.startsWith("reopen") || gesture.endsWith("outside")) {
      fireEvent.keyDown(list, { key: "Escape", code: "Escape" });
      await waitFor(() => expect(list.isConnected).toBe(false));
      if (gesture === "release outside") fireEvent.pointerUp(document.body, touch);
      if (gesture === "cancel outside") fireEvent.pointerCancel(document.body, touch);
      if (gesture.endsWith("outside")) {
        // The next press can start on the trigger and drag to an option.
        // No new pointerdown will reach the list to clear a stale hold.
        // The simulated mouse event lacks page coordinates. A release near
        // the trigger only opens the menu, while a drag can choose an item.
        const drag = (type: string, pageY: number) =>
          Object.assign(
            new PointerEvent(type, {
              ...touch,
              button: 0,
              clientY: pageY,
              bubbles: true,
              cancelable: true,
              composed: true,
            }),
            { pageX: 10, pageY },
          );
        fireEvent(select, drag("pointerdown", 20));
        const choice = await screen.findByRole("option", { name: edge });
        fireEvent(choice, drag("pointermove", 100));
        fireEvent(choice, drag("pointerup", 100));
        await waitFor(() => expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(count + 1));
        expect(select.textContent).toBe(edge);
        return;
      }
      fireEvent.keyDown(select, { key: "ArrowDown" });
      list = await screen.findByRole("listbox");
      option = screen.getByRole("option", { name: "Decimal" });
      fireEvent.pointerMove(option, touch);
    }
    if (gesture === "Shift" || gesture === "ArrowDown") fireEvent.keyDown(list, { key: gesture });
    const other = { pointerId: 5, pointerType: "touch", isPrimary: false };
    if (gesture.startsWith("second")) {
      fireEvent.pointerDown(list, other);
      if (gesture === "second cancel") fireEvent.pointerCancel(list, other);
      else if (gesture === "second touch") fireEvent.pointerUp(list, other);
    }
    if (gesture === "mouse") {
      fireEvent.pointerMove(option, touch);
      fireEvent.keyDown(list, { key: "Shift" });
    }
    if (gesture === "cancel") fireEvent.pointerCancel(list, touch);
    else {
      fireEvent.pointerUp(option, touch);
      if (gesture === "second release before click") fireEvent.pointerUp(list, other);
      if (gesture === "pen before compatibility click") {
        const pen = { pointerId: 22, pointerType: "pen", isPrimary: true };
        fireEvent.pointerDown(list, pen);
        fireEvent.pointerUp(list, pen);
      }
      if (gesture === "click with pointer id") {
        // A layout change can put a different option under the same pointer.
        const otherOption = screen.getByRole("option", { name: "Decimal" });
        fireEvent(otherOption, new PointerEvent("click", { ...touch, detail: 1, bubbles: true }));
      } else if (gesture !== "keyboard" && gesture !== "no click")
        fireEvent.click(option, { detail: 1 });
    }
    expect.soft(select.textContent).toBe(down ? "Text" : "Whole number");
    expect.soft(api.wire.callsTo("POST", /preview$/)).toHaveLength(count);
    expect(list.isConnected).toBe(true);
    const next = screen.getByRole("option", { name: edge });
    if (gesture === "keyboard") fireEvent.keyDown(next, { key: "Enter" });
    else {
      const tap = { ...touch, pointerId: gesture === "cancel" ? 3 : 4 };
      fireEvent.pointerDown(next, tap);
      fireEvent.pointerUp(next, tap);
      if (tap.pointerType !== "mouse") fireEvent.click(next, { detail: 1 });
    }
    await waitFor(() => expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(count + 1));
    expect(select.textContent).toBe(edge);
  },
);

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
  history.replaceState({ noviUpload: api.status.id }, "");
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

it("keeps a name being typed when the table cannot be read again", async () => {
  const api = new Files();
  const user = userEvent.setup();
  const app = openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Rename table"));
  const name = await screen.findByRole("textbox", { name: "Table name" });
  await user.type(name, " near");
  const recover = api.wire.failWhile("GET", /\/uploaded-tables\/[^/]+$/, () =>
    refuse(503, "unavailable", "Novi's server is restarting. Try again."),
  );
  await act(() => app.queryClient.refetchQueries());
  const line = await screen.findByText("Novi could not read this page again.");
  expect(document.activeElement).toBe(name);
  await user.keyboard(" me");
  recover();
  await user.click(within(line).getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(screen.queryByText("Novi could not read this page again.")).toBeNull(),
  );
  expect((name as HTMLInputElement).value).toBe("Places near me");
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

it("keeps a submitted name pending and the next edit focused across the reply", async () => {
  const api = new Files(),
    user = userEvent.setup();
  openApp("/upload", api);
  await choose();
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Column 1 name" });
  const held = api.wire.hold("POST", /preview$/);
  await user.clear(name);
  await user.type(name, "Region{Enter}");
  const pending = name.value;
  await user.clear(name);
  await user.type(name, "Territory");
  held.end();
  await button("Create table");
  expect(screen.getByRole("textbox", { name: "Column 1 name" })).toBe(name);
  expect(document.activeElement).toBe(name);
  expect(name.value).toBe("Territory");
  expect(pending).toBe("Region");
  await user.keyboard("{Escape}");
  expect(name.value).toBe("Region");
  expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(2);
});

it("gives back an answered reservation after the page leaves without sending a part", async () => {
  const api = new Files(),
    app = openApp("/upload", api);
  const held = api.wire.hold("POST", /uploads$/);
  await choose();
  await waitFor(() => expect(held.count()).toBe(1));
  app.unmount();
  held.end();
  await waitFor(() => expect(api.exists).toBe(false));
  expect(api.wire.callsTo("PUT", /parts/)).toHaveLength(0);
  expect(api.wire.callsTo("DELETE", /uploads/)).toHaveLength(1);
});

it("restores the picker and management list for a sender who cannot build questions", async () => {
  const api = new Files(),
    user = userEvent.setup();
  api.shell.isAdmin = false;
  openApp("/upload", api);
  await choose();
  const create = await button("Create table");
  expect(screen.getByText(/ask an administrator.*build questions/i)).toBeTruthy();
  await user.click(create);
  await screen.findByText(/1 row read/);
  api.status.stage = "done";
  await screen.findByText(/Table saved/, {}, { timeout: 3000 });
  expect(screen.getByLabelText("Delimited text file")).toBeTruthy();
  expect(await screen.findByText("Manage my uploaded tables")).toBeTruthy();
});

it("offers Retry for an unreadable management list", async () => {
  const api = new Files(),
    user = userEvent.setup();
  api.shell.isAdmin = false;
  const restore = api.wire.failWhile("GET", /uploaded-tables$/, invalid);
  openApp("/upload", api);
  const retry = await within(await screen.findByRole("main")).findByRole("button", {
    name: "Retry",
  });
  restore();
  await user.click(retry);
  expect(await screen.findByText("Manage my uploaded tables")).toBeTruthy();
});

it("refuses stale starts and keeps completed files through discard", () => {
  const api = new Files();
  const body = {
    fileName: "Rows.csv",
    size: 8,
    target: { mode: "append", id: api.table.id, revision: 0 },
  };
  const answer = api.answer({ path: root, method: "POST", body });
  expect(answer.status).toBe(409);
  api.exists = true;
  api.status.stage = "done";
  api.answer({ path: root + "/" + api.status.id, method: "DELETE", body: undefined });
  expect(api.exists).toBe(true);
});

it("gives a removal its own receipt while another file is ready", async () => {
  const api = new Files();
  const file = new Blob(["Region\nNorth"]);
  const started = await api.fetch(root, {
    method: "POST",
    body: JSON.stringify({ fileName: "Rows.csv", size: file.size }),
  });
  const { id } = uploadRoutes.begin.response.parse(await started.json());
  const path = `${root}/${id}`;
  await api.fetch(`${path}/parts/0`, { method: "PUT", body: file });
  const ready = await api.fetch(`${path}/finish`, { method: "POST", body: "{}" });
  const before = uploadRoutes.finish.response.parse(await ready.json());
  expect(before.stage).toBe("ready");
  const removal = await api.fetch(tablePath + api.table.id, {
    method: "DELETE",
    body: JSON.stringify({ revision: api.table.revision, impact }),
  });
  const receipt = uploadRoutes.remove.response.parse(await removal.json());
  expect.soft(receipt.id).not.toBe(id);
  expect.soft(receipt).toMatchObject({
    stage: "reading",
    size: 0,
    received: 0,
    parts: [],
    name: api.table.name,
    fileName: "",
  });
  expect(await (await api.fetch(path)).json()).toEqual(before);
});

it("removes only the revision and uses the sender confirmed", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const app = openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Remove table"));
  expect(await screen.findByText(/same name/)).toBeTruthy();
  api.table = { ...api.table, impact: { ...impact, signature: "changed" } };
  await act(() => app.queryClient.invalidateQueries());
  await user.click(await button("Remove table"));
  expect(await screen.findByText("Check the table again.")).toBeTruthy();
  expect(api.exists).toBe(false);
  await user.click(await button("Cancel"));
  await user.click(await button("Remove table"));
  await user.click(await button("Remove table"));
  await waitFor(() => expect(api.status.stage).toBe("reading"));
  expect(api.wire.callsTo("DELETE", /uploaded-tables/)).toHaveLength(2);
});

it("keeps four hundred names in a paged list below concrete losses and sends every use", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const names = Array.from({ length: 400 }, (_, i) => `Question ${i + 1}`);
  api.table = {
    ...api.table,
    impact: {
      ...impact,
      names,
      filters: ["Sales · Total · Region"],
      possibleSql: { names: ["Maybe"], others: 0 },
    },
  };
  openApp(`/upload?table=${api.table.id}`, api);
  await user.click(await button("Remove table"));
  const notice = await screen.findByText(/may stop working/);
  const summary = notice.textContent ?? "";
  expect.soft(summary).toContain("400");
  expect
    .soft(summary.indexOf("Sales · Total · Region"))
    .toBeLessThan(summary.indexOf("may read it through SQL"));
  await user.click(await button("Show all"));
  expect.soft(notice.textContent?.length).toBeLessThan(400);
  const title = "Questions and dashboards that may stop working";
  const list = screen.getByRole("list", { name: title });
  const items = () =>
    within(list)
      .getAllByRole("listitem")
      .map((item) => item.textContent);
  const all = [];
  for (let page = 0; page < 20; page++) {
    if (page) await user.click(await button(`Next · ${title}`));
    expect(items()).toHaveLength(20);
    all.push(...items());
  }
  expect(all).toEqual(names);
  await user.click(await button(`Previous · ${title}`));
  expect(items()[0]).toBe("Question 361");
  await user.click(await button("Show less"));
  expect(screen.queryByRole("list", { name: title })).toBeNull();
  // The removal still carries every use the server named, not only those on the screen.
  await user.click(await button("Remove table"));
  await waitFor(() => expect(api.status.stage).toBe("reading"));
});

it("starts over from New on the upload page and discards the outstanding draft", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const person = me();
  api.shell.wire.interrupt("GET", /\/me$/, () =>
    ok({ ...person, can: { ...person.can, uploadFiles: true } }),
  );
  openApp("/upload", api);
  await choose();
  await button("Create table");
  await user.click(await button("New"));
  await user.click(await screen.findByRole("menuitem", { name: "Upload a file" }));
  await waitFor(() => expect(api.exists).toBe(false));
  expect(screen.getByLabelText("Delimited text file")).toBeTruthy();
  expect(api.wire.callsTo("DELETE", /uploads/)).toHaveLength(1);
});

it("retires a stale confirmation even when permissions changed without a revised impact", async () => {
  const api = new Files();
  openApp("/upload", api);
  await choose();
  api.wire.interrupt("POST", /confirm$/, conflict);
  fireEvent.click(await button("Create table"));
  await screen.findByText("Check the table again.");
  api.wire.interrupt("GET", /uploads\//, () => refuse(503, "unavailable", "Try later."));
  fireEvent.click(await button("Check again"));
  await screen.findByText("Try later.");
  const stale = await button("Create table");
  expect(stale.hasAttribute("disabled")).toBe(true);
  fireEvent.click(stale);
  expect(api.wire.callsTo("POST", /confirm$/)).toHaveLength(1);
  fireEvent.click(within(screen.getByRole("main")).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(2));
  expect((await button("Create table")).hasAttribute("disabled")).toBe(false);
});
it("remembers a nested decision and returns the current fields on a conflict", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const none = { count: 0, references: [] };
  const columns = { shown: [], private: [], gone: [], used: ["City"] };
  api.table.impact = {
    ...impact,
    links: { count: 1, references: [], broken: none, filters: none, uncertain: none, columns },
  };
  openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Replace rows"));
  await choose();
  await screen.findByText(/Linked results use City\./);
  columns.used.push("Fare");
  await user.click(await button("Replace rows"));
  await screen.findByText(/Linked results use City and Fare\./);
  expect(api.status.stage).toBe("ready");
  expect((await button("Replace rows")).hasAttribute("disabled")).toBe(true);
  expect(api.wire.callsTo("POST", /confirm$/)).toHaveLength(1);
});
it("shows changed uses instead of confirming a stale replacement again", async () => {
  const api = new Files(),
    user = userEvent.setup();
  openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Replace rows"));
  await choose();
  api.wire.interrupt("POST", /confirm$/, () =>
    refuse(409, "conflict", "Check the affected items.", {
      impact: { ...impact, columns: ["city"], filters: ["Revenue · Total · Location"] },
    }),
  );
  await user.click(await button("Replace rows"));
  expect(await screen.findByText(/Revenue · Total · Location/)).toBeTruthy();
  expect((await button("Replace rows")).hasAttribute("disabled")).toBe(true);
  api.wire.interrupt("GET", /uploads\//, () => refuse(503, "unavailable", "Status unavailable."));
  await user.click(await button("Check again"));
  await screen.findByText("Status unavailable.");
  expect(screen.getByText(/Revenue · Total · Location/)).toBeTruthy();
  const replace = await button("Replace rows");
  expect(replace.hasAttribute("disabled")).toBe(true);
  await user.click(replace);
  expect(api.wire.callsTo("POST", /confirm$/)).toHaveLength(1);
  const preview = api.wire.hold("POST", /preview$/);
  await user.click(within(screen.getByRole("main")).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(2));
  expect(screen.queryByRole("button", { name: "Replace rows" })).toBeNull();
  preview.end();
  expect((await button("Replace rows")).hasAttribute("disabled")).toBe(false);
});

it.each(["leave", "cancel"])(
  "releases a resumed draft before its first status arrives on %s",
  async (action) => {
    const api = new Files();
    api.exists = true;
    api.status.stage = "ready";
    const key = `upload.${ADMIN_ID}.new`;
    history.replaceState({ noviUpload: api.status.id }, "");
    sessionStorage.setItem(key, api.status.id);
    const held = api.wire.hold("GET", /uploads\//);
    const app = openApp("/upload", api);
    await waitFor(() => expect(held.count()).toBe(1));
    if (action === "cancel") await userEvent.setup().click(await button("Cancel"));
    else app.unmount();
    held.end();
    await waitFor(() => expect(api.exists).toBe(false));
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(api.wire.callsTo("DELETE", /uploads\//)).toHaveLength(1);
    expect(api.wire.callsTo("POST", /preview$/)).toHaveLength(0);
  },
);
it("does not resume or release the draft in another tab", async () => {
  const api = new Files();
  api.exists = true;
  history.replaceState({ noviUpload: api.status.id }, "");
  sessionStorage.setItem(`upload.${ADMIN_ID}.new`, api.status.id);
  const lock = vi.fn(
    async (_name: string, _options: LockOptions, callback: LockGrantedCallback<void>) =>
      callback(null),
  );
  vi.stubGlobal(
    "navigator",
    new Proxy(navigator, {
      get: (target, key) =>
        key === "locks" ? { request: lock } : Reflect.get(target, key, target),
    }),
  );
  const app = openApp("/upload", api);
  await screen.findByText(/open in another tab/);
  expect(lock).toHaveBeenCalledTimes(1);
  app.unmount();
  expect(api.wire.callsTo("GET", /uploads\//)).toHaveLength(0);
  expect(api.wire.callsTo("DELETE", /uploads\//)).toHaveLength(0);
  expect(api.exists).toBe(true);
});

it("matches the server's recorded requests including a taken name, retries, stale edits, peers and revocation", async () => {
  const api = new Files();
  api.shell.isAdmin = false;
  const expected = recordedRequests.parse(requests);
  const actual = await runRequests(
    expected,
    (actor, path, init) => {
      api.shell.isAdmin = actor === "admin";
      api.allowed = actor !== "revoked";
      api.peer = actor === "peer";
      return api.fetch(path, init);
    },
    { $table: api.table.id },
  );
  expect(actual).toEqual(expected);
});

it.each(["reload", "back_forward"])(
  "recovers a window's own file with an opener on %s without Web Locks",
  async (type) => {
    const api = new Files();
    vi.stubGlobal("opener", {});
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      { type } as PerformanceNavigationTiming,
    ]);
    const first = openApp("/upload", api);
    await choose();
    await button("Create table");
    const id = api.status.id;
    const state = history.state;
    first.unmount();
    await waitFor(() => expect(api.exists).toBe(false));
    // A document navigation, unlike a React unmount, leaves the server reservation intact.
    api.exists = true;
    sessionStorage.setItem(`upload.${ADMIN_ID}.new`, id);
    history.replaceState(state, "");
    openApp("/upload", api);
    await button("Create table");
    fireEvent.click(await button("Cancel"));
    await waitFor(() => expect(api.exists).toBe(false));
  },
);

it("asks before recovering an inherited draft and never discards it in the other window", async () => {
  vi.stubGlobal("opener", {});
  const api = new Files();
  api.status.stage = "ready";
  api.exists = true;
  sessionStorage.setItem(`upload.${ADMIN_ID}.new`, api.status.id);
  openApp("/upload", api);
  expect(await button("Continue with this file")).toBeTruthy();
  fireEvent.click(await button("Leave in the other tab"));
  expect(await screen.findByLabelText("Delimited text file")).toBeTruthy();
  expect(api.exists).toBe(true);
  expect(api.wire.callsTo("DELETE", /uploads/)).toHaveLength(0);
});

it.each([true, false])(
  "warns once for saved SQL without a link only on a column change (changed %s)",
  async (changed) => {
    const api = new Files();
    api.table.impact = {
      ...impact,
      columns: changed ? ["region"] : [],
      possibleSql: { names: ["Destination"], others: 0 },
      ...(changed ? { sqlAtRisk: true } : {}),
    };
    openApp(`/upload?table=${api.table.id}`, api);
    await userEvent.setup().click(await button("Replace rows"));
    await choose();
    await screen.findByText(/may read it through SQL/);
    expect(screen.queryAllByText(/SQL may stop answering/)).toHaveLength(+changed);
  },
);

it.each([true, false])(
  "warns once about SQL and identifies the affected links only for a manager (%s)",
  async (manager) => {
    const api = new Files();
    api.shell.isAdmin = manager;
    const none = { count: 0, references: [] };
    const one = { count: 1, references: manager ? ["L0000001"] : [] };
    api.table.impact = {
      ...impact,
      columns: ["region"],
      sqlAtRisk: true,
      links: {
        ...one,
        direct: one,
        uncertain: none,
        atRisk: one,
        broken: none,
        filters: none,
        collisions: one,
        missingSql: one,
        mayRead: true,
      },
    };
    openApp(`/upload?table=${api.table.id}`, api);
    await userEvent.setup().click(await button("Replace rows"));
    await choose();
    await screen.findByText(/Rows visible to administrators and Planning\./);
    expect
      .soft(
        screen.queryByText(/Results from this file may be visible to anyone with the public link/),
      )
      .toBeTruthy();
    expect.soft(document.body.textContent?.match(/SQL may stop answering/g)).toHaveLength(1);
    expect.soft(document.body.textContent).toContain("approved SQL name");
    expect.soft(document.body.textContent).toContain("removed name");
    expect.soft(document.body.textContent?.includes("L0000001")).toBe(manager);
    expect
      .soft(screen.queryAllByText(/An administrator can identify the links/))
      .toHaveLength(manager ? 0 : 1);
  },
);

it.each([true, false])(
  "names each possible SQL link once when all are at risk (manager %s)",
  async (manager) => {
    const api = new Files();
    api.shell.isAdmin = manager;
    const none = { count: 0, references: [] };
    const both = { count: 2, references: manager ? ["L0000001", "L0000002"] : [] };
    api.table.impact = {
      ...impact,
      columns: ["region"],
      sqlAtRisk: true,
      possibleSql: manager
        ? { names: ["Destination", "Combined trips"], others: 0 }
        : { names: [], others: 2 },
      links: {
        ...both,
        direct: none,
        uncertain: both,
        atRisk: both,
        broken: none,
        filters: none,
        mayRead: true,
      },
    };
    openApp(`/upload?table=${api.table.id}`, api);
    await userEvent.setup().click(await button("Replace rows"));
    await choose();
    const notice = await screen.findByText(/SQL may stop answering/);
    expect.soft(notice.textContent).toContain("Links that may read this table");
    expect.soft(notice.textContent?.match(/L0000001/g) ?? []).toHaveLength(manager ? 1 : 0);
    expect(notice.textContent).not.toMatch(/links at risk|SQL may read this table on these links/i);
  },
);

it("distinguishes a count's missing input and linked results from visible rows", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const none = { count: 0, references: [] };
  const one = { count: 1, references: [] };
  api.table.impact = {
    ...impact,
    columns: ["city"],
    links: {
      ...one,
      broken: one,
      direct: one,
      filters: none,
      uncertain: none,
      columns: { shown: [], private: [], gone: ["city"] },
    },
  };
  openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Replace rows"));
  await choose();
  const notice = await screen.findByText(/Links will lose/);
  expect(notice.textContent).toContain("Links will lose the input city.");
  expect(notice.textContent).not.toContain("show fewer columns");
  expect(document.body.textContent).toContain(
    "Linked results visible to anyone with the public link.",
  );
  expect(document.body.textContent).not.toMatch(/Rows visible to [^.]*anyone with/);
});

it.each([true, false])(
  "names public access and limits references to link managers (admin %s)",
  async (manager) => {
    const api = new Files(),
      user = userEvent.setup();
    api.shell.isAdmin = manager;
    const none = { count: 0, references: [] };
    const names = Array.from({ length: 8 }, (_, i) => "SQL " + (i + 1));
    api.table = {
      ...api.table,
      impact: {
        ...impact,
        links: {
          count: 2,
          references: manager ? ["L0000001", "L0000002"] : [],
          broken: none,
          filters: none,
          uncertain: { count: 1, references: manager ? ["L0000002"] : [] },
          direct: { count: 1, references: manager ? ["L0000001"] : [] },
          exposures: manager
            ? [
                { reference: "L0000001", field: "qty", outputs: ["qty", "routes__qty"] },
                {
                  reference: "L0000001",
                  field: "onlycount",
                  outputs: ["records"],
                  calculated: true,
                  calculation: "Count of onlycount",
                  used: true,
                },
              ]
            : [],
          columns: {
            shown: ["qty"],
            used: ["onlycount", "condition", "matchcol", "sortcol"],
            choices: ["region"],
            possible: ["place"],
            private: ["note"],
            gone: ["city"],
          },
          atRisk: { count: 1, references: manager ? ["L0000001"] : [] },
          fewer: none,
        },
        readers: manager ? { names: ["Counts"], others: 0 } : { names: [], others: 1 },
        others: manager ? 0 : 3,
        possibleSql: manager ? { names, others: 0 } : { names: [], others: 8 },
      },
    };
    openApp("/upload?table=" + api.table.id, api);
    await user.click(await button("Replace rows"));
    await choose();
    await screen.findByText(
      /Results from this file may be visible to anyone with one of 2 public links/,
    );
    expect
      .soft(screen.queryAllByText(/An administrator can identify the links/))
      .toHaveLength(manager ? 0 : 1);
    const notice = await screen.findByText(/note stays private/);
    expect.soft(notice.textContent?.includes("L0000001")).toBe(manager);
    expect
      .soft(notice.textContent)
      .not.toMatch(/administrator can tell you|Hidden uses|other uses are hidden|2 public links/i);
    expect.soft(notice.textContent).toMatch(/Links can show values from qty.*different column/);
    expect
      .soft(notice.textContent)
      .toContain("Linked results use onlycount, condition, matchcol, and sortcol");
    expect.soft(notice.textContent).not.toMatch(/show values from [^.]*onlycount/);
    expect.soft(notice.textContent).toContain("Visitors can see values from region in a filter.");
    expect.soft(notice.textContent).toContain("Links may show values from place");
    expect.soft(notice.textContent).toMatch(/Links will lose.*city/);
    expect.soft(notice.textContent).toMatch(/SQL may stop answering/);
    expect.soft(notice.textContent).toContain("Questions and cards that read or name this table");
    expect
      .soft(notice.textContent)
      .toContain("Questions and cards that may read it through SQL · 8");
    expect.soft(notice.textContent).not.toContain("SQL 1");
    await user.click(await button("Show all"));
    if (manager) {
      expect(screen.getByText("SQL 8")).toBeTruthy();
      expect(document.body.textContent).toContain("L0000001 can show qty as qty.");
      expect(document.body.textContent).toContain("L0000001 can show qty as routes__qty");
      expect(document.body.textContent).toContain(
        "L0000001 uses onlycount to calculate records · Count of onlycount.",
      );
    } else {
      expect(document.body.textContent).not.toMatch(/routes__qty|records|L000000|SQL 1/);
      expect(notice.textContent).not.toContain("Some affected uses are hidden");
      expect(notice.textContent).toContain("Hidden questions and cards · 1");
      expect(notice.textContent).toContain("Other affected uses · 3");
    }
  },
);

it("lists every output a link calculates, told apart by its link and by what it calculates", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const none = { count: 0, references: [] };
  const units = { field: "units", outputs: ["units"], calculated: true };
  const sum = { ...units, calculation: "Sum of units" };
  const count = { ...units, calculation: "Count of units", used: true };
  api.table.impact = {
    ...impact,
    links: {
      count: 3,
      references: ["L0000003", "L0000004", "L0000005"],
      broken: none,
      filters: none,
      uncertain: none,
      exposures: [
        { reference: "L0000003", ...sum },
        { reference: "L0000004", ...count },
        { reference: "L0000005", ...sum },
        { reference: "L0000005", ...count },
        { reference: "L0000005", field: "units", outputs: ["units", "routes__units"] },
      ],
      columns: { shown: ["units"], private: [], gone: [] },
    },
  };
  openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Replace rows"));
  await choose();
  await screen.findByText(/Links can show values from units/);
  await user.click(await button("Show all"));
  const list = screen.getByRole("list", { name: "Linked outputs" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual([
    "L0000003 can show units as units · Sum of units.",
    "L0000004 uses units to calculate units · Count of units.",
    "L0000005 can show units as units · Sum of units.",
    "L0000005 uses units to calculate units · Count of units.",
    "L0000005 can show units as units.",
    "L0000005 can show units as routes__units.",
  ]);
});

it("offers the details of a link that only shows a column under its own name", async () => {
  const api = new Files(),
    user = userEvent.setup();
  const none = { count: 0, references: [] };
  const one = { count: 1, references: ["L0000001"] };
  api.table.impact = {
    ...impact,
    links: {
      ...one,
      broken: none,
      filters: none,
      uncertain: none,
      exposures: [{ reference: "L0000001", field: "units", outputs: ["units"] }],
      columns: { shown: ["units"], private: [], gone: [] },
    },
  };
  openApp("/upload?table=" + api.table.id, api);
  await user.click(await button("Replace rows"));
  await choose();
  await user.click(await button("Show all"));
  expect(screen.getByText("L0000001 can show units as units.")).toBeTruthy();
});

it("accepts one pending change and its retry, then refuses a second confirmation", async () => {
  const api = new Files();
  const post = (url: string, body: unknown) =>
    api.fetch(url, { method: "POST", body: JSON.stringify(body) });
  async function draft(name: string) {
    const file = new Blob(["City\nBath"]);
    const started = await post(root, { fileName: "Test.csv", size: file.size });
    const path = root + "/" + (await started.json()).id;
    await api.fetch(path + "/parts/0", { method: "PUT", body: file });
    await post(path + "/finish", {});
    const { token } = await (await post(path + "/preview", { header: true })).json();
    return () => post(path + "/confirm", { name, token });
  }
  const first = await draft("First");
  const second = await draft("Second");
  expect((await first()).status).toBe(200);
  expect((await first()).status).toBe(200);
  expect((await second()).status).toBe(429);
});
