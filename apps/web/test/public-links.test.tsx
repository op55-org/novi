import {
  AUTO_VISUALIZATION,
  CLOSED_LINK,
  linkReference,
  publicLinkRoutes as manage,
  newId,
  type Parameter,
  type ParameterValue,
  type ParameterValues,
  type PublicLink,
  type PublicPage,
  type PublicPreview,
  visitorRoutes as visit,
} from "@novi/core";
import { reviewValuesError, sameExpr, visitorMayAsk } from "@novi/query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../src/api/index.ts";
import { operatorsOf } from "../src/features/dashboards/filterbar/words.ts";
import { PublicView } from "../src/features/public/PublicView.tsx";
import { FakeNovi, me, openApp } from "./admin/harness.tsx";
import { column, resultOf } from "./dashboards/harness.tsx";
import reviewRequests from "./public-review-requests.json" with { type: "json" };
import { ordersQuery } from "./questions/fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./questions/harness.tsx";
import { useBoxes } from "./visualization/harness.tsx";
import { ok, refuse, Wire } from "./wire.ts";

afterEach(() => vi.unstubAllGlobals());
const target = { kind: "question" as const, id: newId() };
const name = "Monthly orders";
const token = "novi_pub_test";
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
/** What each item of the list called `name` says. */
const items = (name: string) =>
  within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);
const preview = {
  name,
  target,
  revision: 1,
  cards: 1,
  contents: {
    cards: [],
    controls: [
      {
        parameter: {
          id: "area",
          name: "Area",
          slug: "area",
          type: "text",
          default: "North",
          values: { source: "targets" },
        },
        cards: [{ text: `${name} · Region` }],
        fields: [{ text: "orders.region" }],
      },
      {
        parameter: {
          id: "status",
          name: "Status",
          slug: "status",
          type: "text",
          multiple: true,
          default: ["Held", "Sent"],
          values: {
            source: "list",
            options: [{ value: "Held" }, { value: "Sent", label: "On its way" }],
          },
        },
        cards: [],
        fields: [],
      },
    ],
    questions: [{ id: target.id, name, text: "select 2", native: true, outputs: ["2"] }],
  },
  tables: ["Shop · Orders"],
  omitted: [],
  care: { closed: false, restricted: [], rows: [], sql: [], broken: [] },
  changes: [],
  seal: "a".repeat(64),
  queries: [{ id: target.id, name, native: true, before: null, after: "select 2" }],
  link: null,
};
const example: PublicLink = {
  reference: linkReference(1),
  name,
  id: newId(),
  target,
  revision: 1,
  changed: true,
  label: "Website",
  maker: "Bo",
  makerId: newId(),
  lifetime: 60,
  publishedAt: "2026-09-09T12:00:00.000Z",
  lastUsed: null,
  ends: null,
  state: "works",
};

function identity({
  reference,
  id,
  revision,
  maker,
  publishedAt,
  label,
  ends,
  lifetime,
}: PublicLink) {
  return { reference, id, revision, maker, publishedAt, label, ends, lifetime };
}

async function share(allowed = true, existing?: PublicLink | PublicLink[], admin = false) {
  const api = new FakeQuestionApi();
  api.questions.set(target.id, savedQuestion(target.id, name, ordersQuery()));
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
  const links = Array.isArray(existing) ? existing : existing ? [existing] : [];
  let sequence = Math.max(0, ...links.map((l) => Number.parseInt(l.reference.slice(1), 36)));
  const state = {
    controls: manage.preview.response.parse(preview).contents.controls,
    cards: [] as PublicPreview["contents"]["cards"],
    omitted: [] as PublicPreview["omitted"],
    outputs: ["2"],
    tables: preview.tables,
    changes: [] as PublicPreview["changes"],
    actor: me().user.id,
    revision: 1,
    seal: preview.seal,
    allowed,
    multiple: false,
    required: false,
    care: preview.care as PublicPreview["care"],
    unchanged: false,
    variables: ["Region"],
  };
  const reviewInputs = [
    {
      id: target.id,
      name,
      get parameters() {
        return state.variables.map((name) => ({
          name,
          id: name.toLowerCase(),
          type: "text" as const,
          slug: name.toLowerCase(),
          required: true,
          multiple: state.multiple,
        }));
      },
    },
  ];
  const reviewed = new Map<string, unknown>();
  const tokens = new Map(
    links
      .filter((l) => l.hasAddress)
      .map((l, i) => [l.id, i === 0 ? token : `novi_pub_${newId()}`]),
  );
  const wire = new Wire(({ method, path, body, query }) => {
    if (admin && path === manage.settings.path)
      return ok({ version: 1, revision: 1, enabled: true, origins: [] });
    if (path === manage.allowed.path) return ok({ allowed: state.allowed });
    if (!state.allowed) return refuse(403, "forbidden", "You may not make links.");
    const asked =
      method === manage.address.method &&
      links.find((l) => path === manage.address.path.replace(":id", l.id));
    if (asked) {
      if (asked.state === "stopped") return refuse(404, "not-found", "This link has been stopped.");
      const kept = tokens.get(asked.id);
      return kept && asked.state === "works"
        ? ok({ token: kept })
        : refuse(409, "conflict", "Novi does not have the address of this link.");
    }
    if (
      path === manage.list.path &&
      method === "GET" &&
      (admin || (query?.get("id") === target.id && query.get("kind") === target.kind))
    )
      return ok({ links: admin ? links : links.filter((l) => l.state !== "stopped") });
    const link = links.find(
      (l) => l.state !== "stopped" && (l.id === body?.linkId || path.includes(l.id)),
    );
    const inputs = state.required ? reviewInputs : [];
    const binding = (values: unknown) => [
      state.actor,
      target,
      state.seal,
      inputs,
      state.controls,
      state.cards,
      state.omitted,
      state.outputs,
      state.tables,
      state.changes,
      link?.id,
      link?.revision,
      values ?? {},
    ];
    if (path === manage.preview.path && body?.id === target.id && body.kind === target.kind) {
      if (body.linkId && !link) return refuse(404, "not-found", "This link has been stopped.");
      const values = manage.preview.body?.parse(body).reviewValues;
      const error = reviewValuesError(inputs, values);
      if (error) return refuse(error.status, error.code, error.message, error.details);
      const bound = newId().replaceAll("-", "").repeat(2);
      reviewed.set(bound, structuredClone(binding(values)));
      return ok(
        manage.preview.response.parse({
          ...preview,
          contents: {
            ...preview.contents,
            controls: state.controls,
            cards: state.cards,
            questions: preview.contents.questions.map((q) => ({ ...q, outputs: state.outputs })),
          },
          omitted: state.omitted,
          care: state.care,
          tables: state.tables,
          changes: state.changes,
          reviewValues: values,
          revision: state.revision,
          seal: bound,
          link: link ? identity(link) : null,
          queries: state.unchanged
            ? []
            : preview.queries.map((q) => ({ ...q, before: link ? "select 1" : null })),
        }),
      );
    }
    if (link && path === manage.stop.path.replace(":id", link.id)) {
      if (body?.linkRevision !== link.revision)
        return refuse(409, "conflict", "Review this link again.");
      link.state = "stopped";
      delete link.hasAddress;
      link.revision++;
      return ok({ ok: true });
    }
    const values = manage.preview.body?.parse({
      ...target,
      reviewValues: body?.reviewValues,
    }).reviewValues;
    const error = reviewValuesError(inputs, values);
    if (error) return refuse(error.status, error.code, error.message, error.details);
    const valid =
      typeof body?.seal === "string" && sameExpr(reviewed.get(body.seal), binding(values));
    if (!valid || !body || JSON.stringify(body.target) !== JSON.stringify(target))
      return refuse(409, "conflict", "Review the changed question.");
    if (method === "POST" && path === manage.make.path && typeof body.label === "string") {
      if (typeof body.ends === "string" && body.ends <= new Date().toISOString().slice(0, 10))
        return refuse(400, "invalid-request", "Choose a future day for the link to end.");
      const id = newId();
      const reference = linkReference(++sequence);
      links.unshift({
        ...example,
        maker: me().user.name,
        makerId: me().user.id,
        id,
        reference,
        publishedAt: new Date().toISOString(),
        lifetime: manage.make.body?.parse(body).lifetime ?? 60,
        label: body.label,
        ends: typeof body.ends === "string" ? body.ends : null,
        changed: false,
        hasAddress: true,
      });
      tokens.set(id, sequence === 1 ? token : `novi_pub_${newId()}`);
      return ok({ id, reference });
    }
    if (
      link &&
      [manage.takeOver, manage.publish].some(
        (route) => path === route.path.replace(":id", link.id),
      ) &&
      body.linkRevision === link.revision
    ) {
      link.revision++;
      link.publishedAt = new Date().toISOString();
      links.splice(links.indexOf(link), 1);
      links.unshift(link);
      link.maker = me().user.name;
      link.makerId = me().user.id;
      link.needsReview = false;
      link.changed = false;
      return ok({ ok: true });
    }
    return refuse(409, "conflict", "Review this link again.");
  });
  if (admin) {
    const other = new FakeNovi();
    const { queryClient } = openApp("/admin/public-links", other);
    vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
      String(url).includes("/public-links") ? wire.fetch(url, init) : other.fetch(url, init),
    );
    // Direct API assertions can finish before Admin's initial requests.
    // Keep the fake installed until the list has been requested.
    await waitFor(() => expect(wire.callsTo("GET", /public-links$/)).toHaveLength(1));
    return { wire, state, queryClient };
  }
  const { queryClient } = openQuestion(api, `/question/${target.id}`);
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
    String(url).includes("/public-links") ? wire.fetch(url, init) : api.fetch(url, init),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Share" }));
  await waitFor(() => expect(wire.calls.length).toBeGreaterThan(0));
  return { wire, state, queryClient };
}
/** A day as the page writes it. */
const on = (day: string) =>
  new Date(day).toLocaleDateString(undefined, {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
/** The person comes back to the window, which reads what is out of date again. */
const returnToWindow = () => act(() => void window.dispatchEvent(new Event("visibilitychange")));
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
/** Whether the values asked for wait for an answer, taking no change. */
const checking = (label: string) => field(label).closest("fieldset")?.disabled;
describe("public links in Share", () => {
  useBoxes(1200, 800);
  it("matches the server's SQL review requests and accepts the same content after an edit is reverted", async () => {
    const { wire, state } = await share(true, [], true);
    state.required = true;
    const post = (path: string, body: unknown) =>
      wire.fetch(path, { method: "POST", body: JSON.stringify(body) });
    for (const { values, status, afterRevert } of reviewRequests) {
      const reviewValues = { [target.id]: values };
      const reply = await post(manage.preview.path, { ...target, reviewValues });
      expect.soft(reply.status, JSON.stringify(values)).toBe(status);
      if (!afterRevert) continue;
      const { seal, revision } = manage.preview.response.parse(await reply.json());
      const before = state.seal;
      state.seal = "b".repeat(64);
      state.revision++;
      const confirm = () =>
        post(manage.make.path, {
          target,
          seal,
          revision,
          reviewValues,
          ends: null,
          label: "Review",
          lifetime: 60,
        });
      expect((await confirm()).status).toBe(409);
      state.seal = before;
      state.revision++;
      expect((await confirm()).status).toBe(afterRevert);
    }
  });
  it("checks the current SQL inputs on confirmation, including a change of required mode", async () => {
    const { wire, state } = await share(true, [], true);
    const post = (path: string, body: unknown) =>
      wire.fetch(path, { method: "POST", body: JSON.stringify(body) });
    const review = await post(manage.preview.path, target);
    const { seal, revision } = manage.preview.response.parse(await review.json());
    state.required = true;
    expect(
      (
        await post(manage.make.path, {
          target,
          seal,
          revision,
          ends: null,
          label: "Review",
          lifetime: 60,
        })
      ).status,
    ).toBe(400);
    state.required = false;
    expect(
      (
        await post(manage.preview.path, {
          ...target,
          reviewValues: { [target.id]: { extra: "York" } },
        })
      ).status,
    ).toBe(409);
  });
  it("stops an observation and binds the values of the completed review to creation", async () => {
    const { wire, state } = await share();
    state.required = true;
    const start = async (place: string) => {
      fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
      fireEvent.change(await screen.findByLabelText("Region"), { target: { value: place } });
      click("Review SQL");
    };
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    fireEvent.change(await screen.findByLabelText("Region"), { target: { value: "Old" } });
    const held = wire.hold("POST", /preview$/);
    click("Review SQL");
    await waitFor(() => expect(held.count()).toBe(1));
    click("Stop");
    held.end();
    await start(" East ");
    await screen.findByText(/Region · .*East/);
    expect(screen.queryByText(/Region · Old/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Stores" } });
    click("Make public link");
    await screen.findByRole("button", { name: "Copy the address of “Stores”" });
    const sent = wire.callsTo("POST", /public-links$/)[0]?.body;
    expect(sent?.reviewValues).toEqual({ [target.id]: { region: " East " } });
    const changed = await wire.fetch(manage.make.path, {
      method: "POST",
      body: JSON.stringify({ ...sent, reviewValues: { [target.id]: { region: "Other" } } }),
    });
    expect(changed.status).toBe(409);
  });
  it("distinguishes every comparison with or without defaults and names the control flags", async () => {
    const { state } = await share();
    const controls: PublicPreview["contents"]["controls"] = [];
    const expected: string[] = [];
    for (const type of ["text", "number", "date", "boolean"] as const) {
      for (const { value: operator, label } of operatorsOf(type)) {
        const id = `${type}-${operator}`;
        const parameter = { id, slug: id, name: id, type, operator };
        controls.push({ parameter, cards: [{ text: name }], fields: [] });
        expected.push(label);
      }
    }
    for (const operator of ["equals", "not-equals"] as const) {
      controls.push({
        parameter: {
          id: operator,
          slug: operator,
          name: "City",
          type: "text",
          operator,
          multiple: true,
          required: true,
          default: ["Leeds", "Truro"],
          values: { source: "targets" },
        },
        cards: [{ text: name }],
        fields: [{ text: "orders.city" }],
      });
    }
    state.controls = controls;
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const summary = await screen.findByText("What this link shows");
    fireEvent.click(summary);
    const contents = summary.closest("details");
    if (!contents) throw Error("Missing contents");
    const labels = Array.from(contents.querySelectorAll("b"), (b) => b.textContent);
    for (const [i, label] of expected.entries()) {
      const heading = labels.find((text) => text?.startsWith(`${controls[i]?.parameter.name} · `));
      expect.soft(heading).toMatch(new RegExp(` · ${label}$`));
    }
    expect(labels.filter((text) => text?.startsWith("City · "))).toEqual([
      "City · Category or text · Is · Required · Multiple values",
      "City · Category or text · Is not · Required · Multiple values",
    ]);
    for (const list of within(contents).getAllByRole("list", { name: "Default for City" }))
      expect(
        within(list)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(["Leeds", "Truro"]);
  });
  it("marks a card's place beside its words, in the filter, at its query and where it is left out", async () => {
    const { state } = await share();
    const parameter = { id: "area", slug: "area", name: "Area", type: "text" as const };
    const review = async (cards: PublicPreview["care"]["rows"]) => {
      state.controls = [{ parameter, cards, fields: cards }];
      fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
      const summary = await screen.findByText("What this link shows");
      const contents = summary.closest("details");
      if (!contents) throw Error("Missing contents");
      const filters = within(contents).getByRole("list", { name: "Filters", hidden: true });
      const marks = (part: Element) =>
        Array.from(part.querySelectorAll(".ui-badge"), (mark) => mark.textContent);
      const heads = Array.from(contents.querySelectorAll("strong"));
      const result = {
        filters: { words: filters.textContent, marks: marks(filters) },
        queries: heads.map((head) => ({ words: head.textContent, marks: marks(head) })),
        omitted: within(screen.getByRole("list", { name: "Left out" }))
          .getAllByRole("listitem")
          .map(marks),
      };
      click("Cancel");
      await waitFor(() => expect(screen.queryByText("What this link shows")).toBeNull());
      return result;
    };
    state.cards = [
      { text: "Stock", place: 1, questionId: target.id },
      { text: "Stock (card 1)", questionId: target.id },
    ];
    state.omitted = [{ text: "Stock", place: 2, why: "This question is unavailable." }];
    const first = await review([{ text: "Stock · origin", place: 1 }]);
    const third = await review([{ text: "Stock (card 1) · origin" }]);
    expect(first).toEqual({
      filters: { words: "Stock · origin Card 1", marks: ["Card 1"] },
      queries: [
        { words: "Stock Card 1", marks: ["Card 1"] },
        { words: "Stock (card 1)", marks: [] },
      ],
      omitted: [["Card 2"]],
    });
    expect(third.filters).toEqual({ words: "Stock (card 1) · origin", marks: [] });
    // A title that spells the mark is still a title.
    const spelled = await review([{ text: "Stock · origin Card 1" }]);
    expect(spelled.filters).toEqual({ words: first.filters.words, marks: [] });
  });
  it("lists every name the server sends as an item of its own, whatever marks it holds", async () => {
    const { state } = await share();
    const parameter = {
      id: "area",
      slug: "area",
      name: "Area",
      type: "text" as const,
      values: { source: "targets" as const },
    };
    const review = async (names: string[]) => {
      const entries = names.map((text) => ({ text }));
      state.controls = [{ parameter, cards: entries, fields: entries }];
      state.outputs = names;
      state.tables = names;
      fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
      fireEvent.click(await screen.findByText("What this link shows"));
      const lists = ["Filters", "Choices from", "Reads", `Columns of ${name}`].map(items);
      click("Cancel");
      await waitFor(() => expect(screen.queryByText("What this link shows")).toBeNull());
      return lists;
    };
    // One field whose name reads as another card and its field.
    const one = ["Sales · origin, Returns · destination"];
    const two = ["Sales · origin", "Returns · destination"];
    expect(await review(one)).toEqual([one, one, one, one]);
    expect(await review(two)).toEqual([two, two, two, two]);
  });
  it("lists the columns a change is about apart from its words", async () => {
    const { state } = await share(true, { ...example });
    const names = ["region, n", "n"];
    state.changes = ["Added 1 card", { text: "Shows columns added to Orders", names }];
    fireEvent.click(await screen.findByRole("button", { name: "Publish changes" }));
    await screen.findByText("What this link shows");
    expect(items("Shows columns added to Orders")).toEqual(names);
    expect(screen.getByText("Added 1 card", { selector: "li" })).toBeTruthy();
  });
  it("advertises only the settings the comparison offers in the filter bar", async () => {
    const { state } = await share();
    const quantity = (id: string, values: Parameter["values"]) => ({
      parameter: {
        id,
        slug: id,
        name: "Quantity",
        type: "number" as const,
        operator: "greater-than" as const,
        multiple: true,
        values,
      },
      cards: [{ text: "Orders · Quantity" }],
      fields: [{ text: "orders.qty" }],
    });
    // A number to pass is typed, so no values are read for it; a fixed list restricts it all the same.
    state.controls = [
      quantity("typed", { source: "targets" }),
      quantity("listed", { source: "list", options: [{ value: 3 }] }),
    ];
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const summary = await screen.findByText("What this link shows");
    fireEvent.click(summary);
    const controls = [...(summary.closest("details")?.querySelectorAll(".sharing__label") ?? [])]
      .map((each) => each.textContent ?? "")
      .filter((text) => text.startsWith("Quantity"));
    expect(controls).toHaveLength(2);
    for (const text of controls) {
      expect(text).toContain("More than");
      expect(text).not.toMatch(/Multiple values|Choices from/);
    }
    expect(controls[0]).toContain("No list of choices");
    expect(controls[1]).toContain("Fixed choices3");
  });
  it("says of each control a visitor can clear what clearing it does, listed or not", async () => {
    const { state } = await share();
    const list = { source: "list" as const, options: [{ value: "York" }] };
    const city = { text: "Orders · City" };
    const region = { text: "Orders by SQL · {{region}}", needsValue: true as const };
    const both = { text: "Stock, Returns · {{region}}", needsValue: true as const };
    type Reviewed = (typeof state.controls)[number]["cards"];
    const kinds: [name: string, change: Partial<Parameter>, cards?: Reviewed][] = [
      ["Typed", {}],
      ["Listed", { values: list }],
      ["Read from the data", { values: { source: "targets" } }],
      ["With a default", { values: list, default: "York", required: false }],
      ["Required", { required: true }],
      ["Required from a list", { values: list, required: true }],
      ["Needed by some cards", {}, [city, region, both]],
      ["Needed by its card", {}, [region]],
      ["On no card", {}, []],
    ];
    state.controls = kinds.map(([name, change, cards = [city]], i) => ({
      parameter: { id: `c${i}`, slug: `c${i}`, name, type: "text", ...change },
      cards,
      fields: [{ text: "orders.city" }],
    }));
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const summary = await screen.findByText("What this link shows");
    fireEvent.click(summary);
    const said = kinds.map(([name]) => {
      const heading = within(summary.closest("details") as HTMLElement).getByText(
        (text, element) => element?.tagName === "B" && text.startsWith(`${name} · `),
      );
      const control = heading.closest<HTMLElement>(".sharing__label");
      if (!control) throw Error("Missing control");
      const words = within(control).queryByText(/^A visitor can clear it/)?.textContent ?? null;
      const list = words && within(control).queryByRole("list", { name: words });
      return [
        name,
        / · Required( · |$)/.test(heading.textContent ?? ""),
        words,
        ...(list ? [Array.from(list.children, (card) => card.textContent)] : []),
      ];
    });
    const goes = "A visitor can clear it, which takes this condition away";
    expect(said).toEqual([
      ["Typed", false, goes],
      ["Listed", false, goes],
      ["Read from the data", false, goes],
      ["With a default", false, goes],
      ["Required", true, null],
      ["Required from a list", true, null],
      [
        "Needed by some cards",
        false,
        `${goes}, but there is then no answer from`,
        ["Orders by SQL · {{region}}", "Stock, Returns · {{region}}"],
      ],
      [
        "Needed by its card",
        false,
        "A visitor can clear it, but the cards it filters then have no answer",
      ],
      ["On no card", false, null],
    ]);
  });
  it("shows one period in words and several choices as a list, however each is stored", async () => {
    const { state } = await share();
    const kinds: Partial<Parameter>[] = [
      { type: "date-range", default: ["2025-01-01~2025-01-31"] },
      { type: "date-range", operator: "equals", default: "2025-01-01~2025-01-31" },
      { type: "number", operator: "between", default: [1, 4] },
      { type: "text", default: ["York"] },
      { type: "text", multiple: true, default: ["York"] },
      { type: "text", multiple: true, default: "York" },
    ];
    state.controls = kinds.map((change, i) => ({
      parameter: { id: `c${i}`, slug: `c${i}`, name: `F${i}`, type: "text", ...change },
      cards: [{ text: "Orders" }],
      fields: [],
    }));
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const summary = await screen.findByText("What this link shows");
    fireEvent.click(summary);
    const shown = kinds.map((_, i) => {
      const heading = within(summary.closest("details") as HTMLElement).getByText(
        (text, element) => element?.tagName === "B" && text.startsWith(`F${i} · `),
      );
      const value = heading.nextElementSibling;
      const items = Array.from(value?.querySelectorAll("li") ?? [], (item) => item.textContent);
      return items.length ? items : value?.textContent;
    });
    const period = "Default · Jan 1, 2025 – Jan 31, 2025";
    const range = "Default · 1 – 4";
    expect(shown).toEqual([period, period, range, "Default · York", ["York"], ["York"]]);
  });
  it("shows filter defaults, targets, fields and fixed choices in the contents", async () => {
    await share();
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const summary = await screen.findByText("What this link shows");
    fireEvent.click(summary);
    const contents = summary.closest("details");
    if (!contents) throw Error("Missing contents");
    expect(contents.textContent).toMatch(
      /Area · Category or text.*Default · North.*FiltersMonthly orders · Region.*Choices fromorders.region/,
    );
    expect(contents.textContent).toContain("On its way · Sent");
    const list = within(contents).getByRole("list", { name: "Default for Status" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Held", "Sent"]);
  });
  it("says at once what matters, by the names of the cards, and folds the rest", async () => {
    const { state } = await share();
    const repair = "Give the bins of “Amounts” a width before you share it.";
    state.omitted = [{ text: "Amounts", why: repair }];
    state.care = {
      closed: true,
      restricted: [{ text: "Salaries, by team" }, { text: "Stock", place: 2 }],
      rows: [{ text: "Order list" }],
      sql: [],
      broken: [{ text: "“Costs” cannot answer because its SQL repeats", names: ["n"] }],
    };
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const folded = (await screen.findByText("What this link shows")).closest("details");
    expect(folded?.open).toBe(false);
    // What a control filters is folded; that it can be changed is not.
    expect(items("Visitors can change")).toEqual(["Area", "Status"]);
    expect(items("Left out")).toEqual([`Amounts${repair}`]);
    expect(items("Not everyone in Novi can see all of")).toEqual([
      "Salaries, by team",
      "Stock Card 2",
    ]);
    expect(items("Lists single rows")).toEqual(["Order list"]);
    expect(folded?.contains(screen.getByText("Not everyone in Novi can open this dashboard"))).toBe(
      false,
    );
    expect(screen.queryByText("SQL, which may read any table")).toBeNull();
    expect(items("“Costs” cannot answer because its SQL repeats")).toEqual(["n"]);
    for (const list of screen.getAllByRole("list", { name: /^(Visitors|Left|Not|Lists|“)/ }))
      expect(folded?.contains(list)).toBe(false);
    // Nothing was published before, so nothing is said to have changed.
    expect(screen.queryByText(/changed$/)).toBeNull();
  });

  it("says that nothing changed, and that visitors can change nothing", async () => {
    const { state } = await share(true, { ...example, changed: false, hasSql: true });
    state.controls = [];
    state.unchanged = true;
    fireEvent.click(await screen.findByRole("button", { name: "Review SQL columns" }));
    await screen.findByText("Visitors can change nothing");
    expect(screen.getByText("Nothing changed")).toBeTruthy();
  });

  it("names a link so it can be made at once, unlike those there are", async () => {
    const { wire } = await share(true, [
      { ...example, label: "Public link" },
      { ...example, id: newId(), reference: linkReference(2), label: "Website" },
    ]);
    await screen.findByText("Website");
    fireEvent.click(screen.getByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    expect(field("Label").value).toBe("Public link 2");
    // How long an answer is reused is for the few who ask.
    expect(screen.queryByRole("combobox", { name: "Refresh data after" })).toBeNull();
    click("Advanced options");
    expect(screen.getByRole("combobox", { name: "Refresh data after" })).toBeTruthy();
    click("Make public link");
    await screen.findByRole("button", { name: "Copy the address of “Public link 2”" });
    expect(wire.callsTo("POST", /public-links$/)[0]?.body).toMatchObject({
      label: "Public link 2",
      lifetime: 60,
    });
  });

  it("waits for the links there are to name another, and leaves what was typed", async () => {
    const { wire, queryClient } = await share(true, { ...example, label: "Public link" });
    await screen.findByText("Public link");
    const lists = wire.hold("GET", /public-links$/);
    act(() => void queryClient.resetQueries({ queryKey: apiKey(manage.list) }));
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    expect(field("Label").value).toBe("");
    expect(button("Make public link")).toHaveProperty("disabled", true);
    lists.end();
    await waitFor(() => expect(field("Label").value).toBe("Public link 2"));
    expect(button("Make public link")).toHaveProperty("disabled", false);
    fireEvent.change(field("Label"), { target: { value: "" } });
    returnToWindow();
    expect(field("Label").value).toBe("");
  });

  it("names none where the links there are cannot be read, and takes a name typed", async () => {
    const { wire, queryClient } = await share(true, { ...example, label: "Public link" });
    await screen.findByText("Public link");
    wire.failWhile("GET", /public-links$/, () => refuse(503, "unavailable", "Restarting."));
    act(() => void queryClient.resetQueries({ queryKey: apiKey(manage.list) }));
    await screen.findByText("Restarting.");
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    expect(field("Label").value).toBe("");
    expect(button("Make public link")).toHaveProperty("disabled", true);
    fireEvent.change(field("Label"), { target: { value: "Board" } });
    expect(button("Make public link")).toHaveProperty("disabled", false);
  });

  it("suggests no name again for a second link when the links were not read since the first", async () => {
    const { wire } = await share(true, { ...example, label: "Public link" });
    await screen.findByText("Public link");
    fireEvent.click(button("Make a link"));
    await screen.findByText("Shop · Orders");
    expect(field("Label").value).toBe("Public link 2");
    wire.failWhile("GET", /public-links$/, () => refuse(503, "unavailable", "Restarting."));
    fireEvent.click(button("Make public link"));
    await screen.findByText("Novi could not read these links again.");
    await waitFor(() => expect(screen.queryByText("Shop · Orders")).toBeNull());
    fireEvent.click(button("Make a link"));
    await screen.findByText("Shop · Orders");
    expect(field("Label").value).toBe("");
    expect(button("Make public link")).toHaveProperty("disabled", true);
  });

  it("keeps the name suggested when the links are not read again under an open review", async () => {
    const { wire, queryClient } = await share(true, { ...example, label: "Public link" });
    await screen.findByText("Public link");
    fireEvent.click(button("Make a link"));
    await screen.findByText("Shop · Orders");
    wire.failWhile("GET", /public-links$/, () => refuse(503, "unavailable", "Restarting."));
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(manage.list) }));
    await screen.findByText("Novi could not read these links again.");
    expect(field("Label").value).toBe("Public link 2");
  });

  it("names every value used to review a multiple SQL variable", async () => {
    const { state, wire } = await share();
    const user = userEvent.setup();
    state.required = true;
    state.multiple = true;
    await user.click(await screen.findByRole("button", { name: "Make a link" }));
    await user.click(await screen.findByRole("button", { name: /Region/ }));
    const editor = within(await screen.findByRole("dialog", { name: "Region" }));
    const input = editor.getByRole("combobox", { name: "Type a value, then Enter" });
    const values = ["East", "North", "West"];
    for (const value of values) await user.type(input, `${value}{Enter}`);
    await user.click(editor.getByRole("button", { name: "Apply" }));
    await user.click(await screen.findByRole("button", { name: "Review SQL" }));
    await screen.findByText("Values used for this review");
    expect(wire.callsTo("POST", /preview$/).at(-1)?.body?.reviewValues).toEqual({
      [target.id]: { region: values },
    });
    const review = screen.getByRole("dialog", { name: "Make public link" });
    expect(review.textContent).not.toContain("and 2 more");
    const list = within(review).getByRole("list", { name: "Monthly orders · Region" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(values);
  });

  it("keeps a typed value while the preview is asked again, and never asks for it unasked", async () => {
    const link = { ...example };
    const { wire, state, queryClient } = await share(true, link);
    state.required = true;
    const asked = () => wire.callsTo("POST", /preview$/);
    fireEvent.click(await screen.findByRole("button", { name: "Publish changes" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish changes" }));
    fireEvent.change(await dialog.findByLabelText("Region"), { target: { value: "East" } });
    // The list of links is read again; the preview waits for the person.
    const lists = wire.callsTo("GET", /public-links$/).length;
    returnToWindow();
    await waitFor(() => expect(wire.callsTo("GET", /public-links$/).length).toBe(lists + 1));
    expect(asked()).toHaveLength(1);
    expect(field("Region").value).toBe("East");

    // Asked twice more by the page, the first answer overtaken: the field waits with its text.
    const gate = wire.hold("POST", /preview$/);
    const again = () =>
      act(() => void queryClient.resetQueries({ queryKey: ["review-public-link"] }));
    again();
    await waitFor(() => expect(asked()).toHaveLength(2));
    again();
    await waitFor(() => expect(asked()).toHaveLength(3));
    await waitFor(() => expect(gate.count()).toBe(1));
    expect(field("Region").value).toBe("East");
    await waitFor(() => expect(checking("Region")).toBe(true));
    click("Review SQL");
    act(() => gate.release());
    await waitFor(() => expect(checking("Region")).toBe(false));
    expect(asked()).toHaveLength(3);
    expect(field("Region").value).toBe("East");

    // A review on its way takes no second press, and its answer comes late.
    click("Review SQL");
    await waitFor(() => expect(gate.count()).toBe(1));
    await waitFor(() => expect(checking("Region")).toBe(true));
    click("Review SQL");
    expect(field("Region").value).toBe("East");
    act(() => gate.release());
    await dialog.findByText(/Region · .*East/);
    expect(asked()).toHaveLength(4);
    expect(asked()[3]?.body?.reviewValues).toEqual({ [target.id]: { region: "East" } });

    // Someone else published first: the review starts again with what was typed.
    link.revision++;
    fireEvent.click(dialog.getByRole("button", { name: "Publish changes" }));
    await dialog.findByText(/changed while/);
    await waitFor(() => expect(gate.count()).toBe(1));
    expect(field("Region").value).toBe("East");
    gate.end();
    await waitFor(() => expect(checking("Region")).toBe(false));
    click("Review SQL");
    await dialog.findByText(/Region · .*East/);
    fireEvent.click(dialog.getByRole("button", { name: "Publish changes" }));
    await waitFor(() => expect(screen.queryByText("Values used for this review")).toBeNull());
    expect(link.revision).toBe(3);
  });

  it("keeps a typed value after a review that failed", async () => {
    const { wire, state } = await share();
    state.required = true;
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    fireEvent.change(await screen.findByLabelText("Region"), { target: { value: "East" } });
    wire.interrupt("POST", /preview$/, () => refuse(503, "unavailable", "Try again later."));
    click("Review SQL");
    await screen.findByText("Try again later.");
    fireEvent.change(field("Region"), { target: { value: "West" } });
    const lists = wire.callsTo("GET", /public-links$/).length;
    returnToWindow();
    await waitFor(() => expect(wire.callsTo("GET", /public-links$/).length).toBe(lists + 1));
    expect(await screen.findByText("Try again later.")).toBeTruthy();
    expect(field("Region").value).toBe("West");
    click("Review SQL");
    await screen.findByText(/Region · .*West/);
    expect(wire.callsTo("POST", /preview$/).map((c) => c.body?.reviewValues)).toEqual([
      undefined,
      { [target.id]: { region: "East" } },
      { [target.id]: { region: "West" } },
    ]);
  });

  it("asks for the variables the SQL has now, keeping what was typed for them", async () => {
    const { wire, state } = await share();
    state.required = true;
    state.variables = ["Region", "City"];
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    fireEvent.change(await screen.findByLabelText("Region"), { target: { value: "East" } });
    fireEvent.change(field("City"), { target: { value: "York" } });
    state.variables = ["City"];
    click("Review SQL");
    await waitFor(() => expect(screen.queryByLabelText("Region")).toBeNull());
    expect(field("City").value).toBe("York");
    click("Review SQL");
    await screen.findByText(/City · .*York/);
    expect(wire.callsTo("POST", /preview$/).at(-1)?.body?.reviewValues).toEqual({
      [target.id]: { city: "York" },
    });
  });

  it("asks for a value the SQL needs only once it is confirmed", async () => {
    const { state } = await share();
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    fireEvent.change(field("Label"), { target: { value: "Stores" } });
    state.required = true;
    click("Make public link");
    fireEvent.change(await screen.findByLabelText("Region"), { target: { value: "East" } });
    expect(field("Label").value).toBe("Stores");
    click("Review SQL");
    await screen.findByText(/Region · .*East/);
    click("Make public link");
    await screen.findByRole("button", { name: "Copy the address of “Stores”" });
  });

  it("leaves a label being typed alone when the preview asks for values", async () => {
    const { wire, state } = await share();
    const user = userEvent.setup();
    state.required = true;
    const gate = wire.hold("POST", /preview$/);
    await user.click(await screen.findByRole("button", { name: "Make a link" }));
    await waitFor(() => expect(gate.count()).toBe(1));
    await user.clear(field("Label"));
    await user.type(field("Label"), "Board ");
    gate.end();
    await screen.findByLabelText("Region");
    await user.keyboard("pack");
    expect(field("Label").value).toBe("Board pack");
  });

  it("keeps a review being written when a later reading of the permission fails", async () => {
    const { wire } = await share();
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    fireEvent.change(field("Label"), { target: { value: "Stores" } });
    wire.interrupt("GET", /allowed$/, () => refuse(503, "unavailable", "Try again later."));
    const lists = wire.callsTo("GET", /public-links$/).length;
    returnToWindow();
    await waitFor(() => expect(wire.callsTo("GET", /allowed$/)).toHaveLength(2));
    await waitFor(() => expect(wire.callsTo("GET", /public-links$/).length).toBeGreaterThan(lists));
    await act(() => new Promise((done) => setTimeout(done)));
    expect(field("Label").value).toBe("Stores");
  });

  it.each(["content", "address", "publisher", "comparison", "input definition"])(
    "expires a required-value review after a change of %s",
    async (change) => {
      const link = { ...example };
      const { wire, state } = await share(true, link, true);
      state.required = true;
      const post = (path: string, body: unknown) =>
        wire.fetch(path, { method: "POST", body: JSON.stringify(body) });
      const reviewValues = { [target.id]: { region: "North" } };
      const reviewed = await post(manage.preview.path, {
        ...target,
        linkId: link.id,
        reviewValues,
      });
      const { seal, revision } = manage.preview.response.parse(await reviewed.json());
      if (change === "content") state.seal = "b".repeat(64);
      if (change === "address") link.revision++;
      if (change === "publisher") state.actor = newId();
      if (change === "input definition") state.multiple = true;
      if (change === "comparison" && state.controls[0])
        state.controls[0].parameter.operator = "not-equals";
      const publish = await post(manage.takeOver.path.replace(":id", link.id), {
        target,
        reviewValues,
        seal,
        revision,
        linkRevision: link.revision,
      });
      expect(publish.status).toBe(409);
    },
  );
  it("refuses a changed comparison after review without SQL variables", async () => {
    const { wire, state } = await share();
    const post = (path: string, body: unknown) =>
      wire.fetch(path, { method: "POST", body: JSON.stringify(body) });
    const review = await post(manage.preview.path, target);
    const { seal, revision } = manage.preview.response.parse(await review.json());
    const area = state.controls[0];
    if (!area) throw Error("Missing filter");
    area.parameter.operator = "not-equals";
    const result = await post(manage.make.path, {
      target,
      seal,
      revision,
      label: "Another",
      lifetime: 60,
      ends: null,
    });
    expect(result.status).toBe(409);
  });
  it("credits a creation to the acting administrator", async () => {
    const { wire } = await share(true, { ...example }, true);
    const review = await wire.fetch(manage.preview.path, {
      method: "POST",
      body: JSON.stringify(target),
    });
    const { seal } = manage.preview.response.parse(await review.json());
    const made = await wire.fetch(manage.make.path, {
      method: "POST",
      body: JSON.stringify({
        target,
        revision: 1,
        seal,
        label: "Another",
        lifetime: 60,
        ends: null,
      }),
    });
    const { id } = manage.make.response.parse(await made.json());
    const list = manage.list.response.parse(await (await wire.fetch(manage.list.path)).json());
    expect(list.links.find((row) => row.id === id)).toMatchObject({
      maker: me().user.name,
      makerId: me().user.id,
    });
  });
  it("opens the exact closed address from Admin for review", async () => {
    const { wire } = await share(
      true,
      [
        { ...example, needsReview: true, makerId: me().user.id },
        { ...example, id: newId(), reference: linkReference(2) },
      ],
      true,
    );
    const reopen = await screen.findByRole("button", { name: "Review and publish again" });
    expect(screen.queryByText(/again to reopen/)).toBeNull();
    fireEvent.click(reopen);
    await screen.findByText("Shop · Orders");
    expect(wire.callsTo("POST", /preview$/)[0]?.body).toMatchObject({
      ...target,
      linkId: example.id,
    });
  });
  it("keeps the links listed when they cannot be read again, and reads them on Retry", async () => {
    const { wire } = await share(true, { ...example });
    await screen.findByText(/Website/);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(/Website/)).toBeNull());

    const recover = wire.failWhile("GET", /public-links$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    click("Share");
    const said = await screen.findByText("Novi could not read these links again.");
    expect(screen.getByText(/Website/)).toBeTruthy();
    // The dialog says it for itself: the page's own line would be behind it.
    expect(screen.queryByText("Novi could not read this page again.")).toBeNull();

    recover();
    fireEvent.click(within(said.parentElement as HTMLElement).getByRole("button"));
    await waitFor(() =>
      expect(screen.queryByText("Novi could not read these links again.")).toBeNull(),
    );
    expect(screen.getByText(/Website/)).toBeTruthy();
  });

  it("does not list or offer links without permission", async () => {
    const { wire } = await share(false);
    expect(wire.calls.map((c) => c.path)).toEqual([manage.allowed.path]);
    expect(screen.queryByText("Public links")).toBeNull();
  });
  it("discards a review on Escape, then submits once and closes on the Copy of the link it made", async () => {
    const { wire } = await share();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    await user.type(screen.getByLabelText("Label"), "Discard");
    await user.keyboard("{Escape}");
    expect(wire.callsTo("POST", /public-links$/)).toHaveLength(0);
    await user.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    const input = screen.getByLabelText("Label");
    expect((input as HTMLInputElement).value).toBe("Public link");
    await user.clear(input);
    await user.type(input, "Board pack");
    const held = wire.hold("POST", /public-links$/);
    const make = button("Make public link");
    fireEvent.click(make);
    fireEvent.click(make);
    await waitFor(() => expect(held.count()).toBe(1));
    expect((input as HTMLInputElement).disabled).toBe(true);
    // All of it waits but the way to stop waiting.
    expect(input.closest("[inert]")).not.toBeNull();
    expect(button("Stop").closest("[inert]")).toBeNull();
    held.end();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Make public link" })).toBeNull(),
    );
    const copy = button("Copy the address of “Board pack”");
    await act(() => new Promise((done) => setTimeout(done)));
    expect(document.activeElement).toBe(copy);
    expect(copy.closest("li")?.textContent).toContain("L0000001");
    expect(wire.callsTo("POST", /public-links$/)).toHaveLength(1);
    // Nothing asked for the address, and nothing on the page holds it, until it is copied.
    expect(wire.callsTo("POST", /address$/)).toHaveLength(0);
  });
  it("checks the actual end control before sending and focuses an unfinished or elapsed day", async () => {
    const { wire } = await share();
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    await screen.findByText("Shop · Orders");
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Guests" } });
    const end = screen.getByLabelText(/Ends at midnight/);
    // A partial entry has no serialized value or change event.
    const validity = { badInput: true };
    Object.defineProperty(end, "validity", { value: validity });
    click("Make public link");
    expect(document.activeElement).toBe(end);
    expect(end.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/Finish entering/)).toBeTruthy();
    validity.badInput = false;
    for (const value of ["1990-01-01", new Date().toISOString().slice(0, 10)]) {
      fireEvent.change(end, { target: { value } });
      click("Make public link");
      expect(screen.getByText(/Choose a future day/)).toBeTruthy();
      expect(document.activeElement).toBe(end);
    }
    expect(wire.callsTo("POST", /public-links$/)).toHaveLength(0);
    fireEvent.change(end, { target: { value: "2099-06-30" } });
    click("Make public link");
    await screen.findByRole("button", { name: "Copy the address of “Guests”" });
    expect(wire.callsTo("POST", /public-links$/).map((c) => c.body?.ends)).toEqual(["2099-06-30"]);
  });
  it("keeps each query folded until the publisher asks to see it", async () => {
    await share(true, { ...example });
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    const first = await screen.findByText("What this link shows");
    expect(first.closest("details")?.open).toBe(false);
    fireEvent.click(first);
    expect(first.closest("details")?.textContent).toContain("select 2");
    click("Cancel");
    fireEvent.click(await screen.findByRole("button", { name: "Publish changes" }));
    const change = await screen.findByText(/Compare queries.*Monthly orders/);
    expect(change.closest("details")?.open).toBe(false);
    fireEvent.click(change);
    expect(change.closest("details")?.textContent).toMatch(/Beforeselect 1Afterselect 2/);
  });

  it("pins the link revision read with the query, even if the list is older", async () => {
    const existing = { ...example };
    const { wire } = await share(true, existing);
    const publish = await screen.findByRole("button", { name: "Publish changes" });
    existing.revision++;
    fireEvent.click(publish);
    const dialog = within(await screen.findByRole("dialog", { name: "Publish changes" }));
    await dialog.findByText("Shop · Orders");
    fireEvent.click(dialog.getByRole("button", { name: "Publish changes" }));
    await waitFor(() =>
      expect(wire.callsTo("POST", /publish$/).map((c) => c.body?.linkRevision)).toEqual([2]),
    );
  });

  it.each(["Publish changes", "Make it mine", "Stop sharing"])(
    "refreshes %s and requires confirmation again after a conflict",
    async (verb) => {
      const existing = { ...example };
      const { wire } = await share(true, existing, verb === "Make it mine");
      fireEvent.click(await screen.findByRole("button", { name: verb }));
      const root = await screen.findByRole("dialog", { name: verb });
      const dialog = within(root);
      await dialog.findByText(/Bo.*2026/);
      expect(root.textContent).toMatch(/Question.*Monthly orders/);
      expect(root.textContent).toMatch(/Website/);
      expect(root.textContent).toMatch(/Bo.*2026/);
      existing.revision++;
      existing.maker = "Alex";
      const lists = wire.hold("GET", /public-links$/);
      const previews = wire.hold("POST", /preview$/);
      const confirm = () => dialog.getByRole("button", { name: verb });
      fireEvent.click(confirm());
      await dialog.findByText(/changed while/);
      await waitFor(() => expect(lists.count()).toBe(1));
      expect(confirm().hasAttribute("disabled")).toBe(true);
      const posts = () =>
        wire.callsTo("POST", /\/(publish|take-over|stop)$/).map((c) => c.body?.linkRevision);
      if (verb !== "Stop sharing") await waitFor(() => expect(previews.count()).toBe(1));
      previews.end();
      lists.end();
      await dialog.findByText(/Alex.*2026/);
      expect(posts()).toEqual([1]);
      fireEvent.click(confirm());
      await waitFor(() => expect(screen.queryByRole("dialog", { name: verb })).toBeNull());
      expect(posts()).toEqual([1, 2]);
    },
  );

  it.each(["Share", "Admin"])(
    "copies the address of a link again in %s, asking at each press",
    async (where) => {
      const { wire, queryClient } = await share(
        true,
        [
          { ...example, hasAddress: true },
          // One made before Novi kept addresses, and one that does not work: no Copy.
          { ...example, id: newId(), label: "Older", reference: linkReference(2) },
        ],
        where === "Admin",
      );
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("button", { name: "Copy the address of “Website”" }),
      );
      expect(screen.queryByRole("button", { name: "Copy the address of “Older”" })).toBeNull();
      const copied = await screen.findByRole("button", { name: "Copied" });
      const address = `${window.location.origin}/public#${token}`;
      expect(await navigator.clipboard.readText()).toBe(address);
      // Kept nowhere in the page.
      expect(document.body.innerHTML).not.toContain(token);
      expect(
        JSON.stringify(
          queryClient
            .getQueryCache()
            .getAll()
            .map((q) => q.state.data),
        ),
      ).not.toContain(token);
      await user.click(copied);
      await screen.findByRole("button", { name: "Copied" });
      expect(wire.callsTo("POST", /address$/)).toHaveLength(2);
    },
  );
  it("says Copied of the one address on the clipboard, whichever was asked for first", async () => {
    const second = { ...example, id: newId(), label: "Second", reference: linkReference(2) };
    const { wire } = await share(true, [
      { ...example, hasAddress: true },
      { ...second, hasAddress: true },
    ]);
    const user = userEvent.setup();
    const saying = () =>
      screen
        .getAllByRole("button", { name: /^(Copied|Copy.*)$/ })
        .map((each) => each.textContent === "Copied");
    await screen.findByRole("button", { name: "Copy the address of “Website”" });
    await user.click(button("Copy"));
    await waitFor(() => expect(saying()).toEqual([true, false, false]));
    // A press takes the word at once, whenever its own address comes.
    const held = wire.hold("POST", /address$/);
    await user.click(button("Copy the address of “Website”"));
    await waitFor(() => expect(held.count()).toBe(1));
    expect(saying()).toEqual([false, false, false]);
    await user.click(button("Copy the address of “Second”"));
    await waitFor(() => expect(wire.callsTo("POST", /address$/)).toHaveLength(2));
    // The first was passed over: its request is given up, so it cannot take the place of the other.
    await waitFor(() => expect(held.count()).toBe(1));
    held.end();
    await waitFor(() => expect(saying()).toEqual([false, false, true]));
    const address = await navigator.clipboard.readText();
    expect(address).toContain("novi_pub_");
    expect(address).not.toContain(token);
    await user.click(button("Copy"));
    await waitFor(() => expect(saying()).toEqual([true, false, false]));
  });
  it("says why an address is not given, and shows one the browser will not copy", async () => {
    const { wire } = await share(true, { ...example, hasAddress: true });
    const user = userEvent.setup();
    const why = "This server does not have the secret key this address was saved with.";
    wire.interrupt("POST", /address$/, () => refuse(409, "conflict", why));
    const copy = "Copy the address of “Website”";
    await user.click(await screen.findByRole("button", { name: copy }));
    await screen.findByText(why);
    expect(button(copy)).toBeTruthy();

    vi.spyOn(navigator.clipboard, "write").mockRejectedValue(new Error("Not allowed."));
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Not allowed."));
    await user.click(button(copy));
    const shown = await screen.findByLabelText<HTMLInputElement>("Select the address and copy it");
    expect(shown.value).toBe(`${window.location.origin}/public#${token}`);
    expect(document.activeElement).toBe(shown);
    expect(screen.queryByText(why)).toBeNull();
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
    await user.click(button("Hide"));
    expect(screen.queryByLabelText("Select the address and copy it")).toBeNull();
    expect(document.activeElement).toBe(button(copy));
  });

  it("shows one address at most to copy by hand, until another Copy is pressed", async () => {
    const second = { ...example, id: newId(), label: "Second", reference: linkReference(2) };
    await share(true, [
      { ...example, hasAddress: true },
      { ...second, hasAddress: true },
    ]);
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "write").mockRejectedValue(new Error("Not allowed."));
    const written = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new Error("Not allowed."));
    const shown = () =>
      screen.queryAllByLabelText<HTMLInputElement>("Select the address and copy it");
    await user.click(await screen.findByRole("button", { name: "Copy the address of “Website”" }));
    await waitFor(() => expect(shown()).toHaveLength(1));
    const [first] = shown().map((each) => each.value);
    await user.click(button("Copy the address of “Second”"));
    await waitFor(() => expect(shown().map((each) => each.value === first)).toEqual([false]));
    written.mockResolvedValue();
    await user.click(button("Copy"));
    await screen.findByRole("button", { name: "Copied" });
    expect(shown()).toEqual([]);
  });

  it.each(["Share", "Admin"])(
    "identifies even identical addresses in %s and the confirmation",
    async (where) => {
      const first = { ...example, id: "00000000-0000-7000-8000-000011abc123" };
      const second = {
        ...example,
        reference: linkReference(2),
        id: "00000000-0000-7000-8000-000022abc123",
      };
      const hourly = {
        ...example,
        reference: linkReference(3),
        id: newId(),
        lifetime: 3600 as const,
        ends: "2099-10-01",
      };
      await share(true, [first, second, hourly], where === "Admin");
      const buttons = await screen.findAllByRole("button", { name: "Stop sharing" });
      const identities = new Set<string>();
      for (const [index, button] of buttons.entries()) {
        const row = button.closest("li");
        if (!row) throw new Error("Missing link");
        const facts = row.querySelector(".sharing__facts")?.textContent;
        const reference = linkReference(index + 1);
        if (where === "Admin") {
          expect(facts).toMatch(/Question.*Monthly orders.*Website.*Bo.*2026/);
          expect(facts).toMatch(index === 2 ? /2099.*1 hour/ : /No end date.*1 minute/);
        } else {
          // What Share says above the list is not said again, nor what is so of every link.
          const line = `Website · ${reference}Works · Published by Bo on ${on("2026-09-09")}`;
          const rest =
            index === 2 ? ` · End date ${on("2099-10-01")} UTC · Reuse answers for 1 hour` : "";
          const behind = `Shows the version of ${on("2026-09-09")}, changed since`;
          expect(facts).toBe(`${line}${rest}${behind}`);
        }
        identities.add(facts ?? "");
        for (const action of where === "Admin"
          ? ["Stop sharing", "Make it mine"]
          : ["Stop sharing", "Publish changes"]) {
          fireEvent.click(within(row).getByRole("button", { name: action }));
          const dialog = await screen.findByRole("dialog", { name: action });
          await within(dialog).findByText(/Published by/);
          const named = dialog.querySelector(".sharing__identity")?.textContent;
          expect(named).toMatch(/Question.*Monthly orders.*Website.*Bo.*2026/);
          expect(named).toContain(reference);
          fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        }
      }
      expect(identities.size).toBe(3);
    },
  );

  it("allocates two more addresses in order and lets each one be stopped separately", async () => {
    const { wire } = await share(true, { ...example }, true);
    const review = await wire.fetch(manage.preview.path, {
      method: "POST",
      body: JSON.stringify(target),
    });
    const { seal } = manage.preview.response.parse(await review.json());
    const make = async (label: string) =>
      (
        await wire.fetch(manage.make.path, {
          method: "POST",
          body: JSON.stringify({
            target,
            revision: 1,
            seal,
            label,
            lifetime: 60,
            ends: null,
          }),
        })
      ).json();
    const a = await make("Second");
    const b = await make("Third");
    expect(new Set([example.id, a.id, b.id]).size).toBe(3);
    expect(new Set([example.reference, a.reference, b.reference]).size).toBe(3);
    const list = async () =>
      manage.list.response.parse(await (await wire.fetch(manage.list.path)).json()).links;
    expect((await list()).map((l) => l.id)).toEqual([b.id, a.id, example.id]);
    await wire.fetch(manage.stop.path.replace(":id", a.id), {
      method: "POST",
      body: JSON.stringify({ linkRevision: 1 }),
    });
    expect((await list()).map((l) => l.state)).toEqual(["works", "stopped", "works"]);
  });
  it.each(["Admin", "Share"])(
    "gives same titles and labels with different blanks their own marks in %s",
    async (where) => {
      const links = ["North team", "North  team", "North team"].map((label, i) => ({
        ...example,
        label,
        id: newId(),
        reference: linkReference(i + 1),
        target: i === 2 && where === "Admin" ? { ...target, id: newId() } : target,
      }));
      await share(true, links, where === "Admin");
      const buttons = await screen.findAllByRole("button", { name: "Stop sharing" });
      for (const [i, b] of buttons.entries()) {
        const row = b.closest("li");
        expect(row?.textContent).toContain(links[i]?.reference);
        expect(row?.textContent).toContain(links[i]?.label);
        fireEvent.click(b);
        const dialog = await screen.findByRole("dialog", { name: "Stop sharing" });
        await within(dialog).findByText(/Published by/);
        expect(dialog.textContent).toContain(links[i]?.reference);
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      }
    },
  );
  it("keeps a stopped address in Admin without its management actions", async () => {
    await share(true, { ...example }, true);
    fireEvent.click(await screen.findByRole("button", { name: "Stop sharing" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Stop sharing" }));
    await dialog.findByText(/Published by/);
    fireEvent.click(dialog.getByRole("button", { name: "Stop sharing" }));
    await screen.findByText(/Stopped/);
    expect(screen.queryByRole("button", { name: "Stop sharing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Make it mine" })).toBeNull();
  });

  it("does not offer to retry a review when someone stopped the link", async () => {
    const { wire } = await share(true, { ...example });
    fireEvent.click(await screen.findByRole("button", { name: "Publish changes" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish changes" }));
    await dialog.findByText("Shop · Orders");
    const stopped = await wire.fetch(manage.stop.path.replace(":id", example.id), {
      method: "POST",
      body: JSON.stringify({ linkRevision: 1 }),
    });
    expect(stopped.ok).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: "Publish changes" }));
    await dialog.findByText("This link has been stopped.");
    expect(dialog.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(dialog.queryByRole("button", { name: "Publish changes" })).toBeNull();
    expect(dialog.queryByText(/before confirming/)).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Website")).toBeNull());
  });

  it("disowns a late replacement review on Escape", async () => {
    const existing = { ...example };
    const { wire } = await share(true, existing);
    const user = userEvent.setup();
    fireEvent.click(await screen.findByRole("button", { name: "Publish changes" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish changes" }));
    await dialog.findByText("Shop · Orders");
    existing.revision++;
    const gate = wire.hold("POST", /preview$/);
    fireEvent.click(dialog.getByRole("button", { name: "Publish changes" }));
    await waitFor(() => expect(gate.count()).toBe(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(gate.count()).toBe(0));
    gate.end();
    expect(wire.callsTo("POST", /publish$/)).toHaveLength(1);
  });

  it("owns a failed publish and retries the reviewed copy even after an edit", async () => {
    const { wire, state } = await share(true, { ...example });
    fireEvent.click(await screen.findByRole("button", { name: "Publish changes" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish changes" }));
    await dialog.findByText("Shop · Orders");
    const publish = dialog.getByRole("button", { name: "Publish changes" });
    wire.interrupt("POST", /publish$/, () => refuse(503, "unavailable", "Try again later."));
    fireEvent.click(publish);
    await dialog.findByText("Try again later.");
    state.revision++;
    state.seal = "b".repeat(64);
    fireEvent.click(publish);
    await dialog.findByText(/changed while/);
    expect(wire.callsTo("POST", /publish$/).map((c) => c.body?.revision)).toEqual([1, 1]);
  });
});

const publicationId = newId();
const cardId = newId();
const page: PublicPage = {
  publicationId,
  kind: "dashboard",
  timeZone: "UTC",
  name: "<b>Sales</b>",
  tabs: [],
  parameters: [
    { id: "total", slug: "total", name: "Total", type: "number", operator: "greater-than" },
  ],
  cards: [
    {
      id: cardId,
      kind: "question",
      title: "Orders",
      visualization: AUTO_VISUALIZATION,
      x: 0,
      y: 0,
      w: 6,
      h: 4,
      tabId: null,
      filters: ["total"],
    },
    {
      id: newId(),
      kind: "link",
      title: "Details",
      url: "https://shop.example",
      x: 6,
      y: 0,
      w: 6,
      h: 4,
      tabId: null,
    },
  ],
};
function visitor(state: { page: PublicPage } = { page }) {
  vi.stubGlobal("IntersectionObserver", undefined);
  const wire = new Wire(({ path, body }) => {
    if (path === visit.page.path) return ok(state.page);
    if (body?.publicationId !== state.page.publicationId)
      return refuse(409, "conflict", "The page changed.");
    // As the server, before either route: each value is one its published filter takes.
    const values = Object.entries((body.parameters ?? {}) as ParameterValues);
    for (const [id, value] of values) {
      const parameter = state.page.parameters.find((p) => p.id === id);
      if (!parameter || !visitorMayAsk(parameter, value))
        return refuse(
          400,
          "invalid-request",
          "Choose a question and filter values from this page.",
        );
    }
    if (
      path === visit.values.path &&
      state.page.parameters.some((p) => p.id === body.filterId && p.values)
    )
      return ok({
        values: [{ value: "North" }],
        truncated: false,
        timedOut: false,
        someFailed: false,
      });
    if (
      path === visit.run.path &&
      state.page.cards.some((c) => c.id === body.cardId && c.kind === "question")
    )
      return ok({
        type: "result",
        result: resultOf(
          [column("count", "Count", "aggregation", "integer")],
          [[values.some(([id]) => id === "total") ? 17 : 29]],
        ),
      });
    return refuse(404, "not-found", CLOSED_LINK);
  });
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (new Headers(init?.headers).get("x-novi-link") !== token)
      return Response.json(refuse(404, "not-found", CLOSED_LINK).body, { status: 404 });
    return wire.fetch(url, init);
  });
  return wire;
}
describe("a visitor", () => {
  useBoxes(1200, 800);
  it("has no session or application actions, stops a superseded request and keeps every digit", async () => {
    const wire = visitor();
    const held = wire.hold("POST", /run$/);
    const view = render(<PublicView token={token} />);
    await screen.findByText("<b>Sales</b>");
    await waitFor(() => expect(held.count()).toBe(1));
    const link = screen.getByRole("link", { name: /^Details/ });
    expect(link.getAttribute("rel")).toContain("noreferrer");
    expect(link.getAttribute("rel")).toContain("noopener");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Total/ }));
    const value = "9007199254740993";
    await user.type(screen.getByRole("textbox", { name: "Total" }), value);
    await user.click(button("Apply"));
    await waitFor(() => expect(wire.callsTo("POST", /run$/)).toHaveLength(2));
    expect(wire.fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(wire.calls.at(-1)?.body).toEqual({
      publicationId,
      cardId,
      parameters: { total: value },
    });
    expect(held.count()).toBe(1);
    held.release();
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Orders" }).textContent).toContain("17"),
    );
    expect(screen.queryByRole("button", { name: /^(Download|Save|Share|Edit|More)/ })).toBeNull();
    click("Reset filters");
    await waitFor(() => expect(held.count()).toBe(1));
    expect(screen.getByRole("region", { name: "Orders" }).textContent).not.toContain("17");
    view.unmount();
    await waitFor(() => expect(held.count()).toBe(0));
    for (const [url, init] of wire.fetch.mock.calls) {
      expect(String(url)).toMatch(/\/api\/v1\/public\/(page|run)$/);
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("error");
    }
  });
  it("is asked for what a card needs of its filters, and shown no other reason", async () => {
    const wire = visitor();
    const refusal = (code: string, message: string) =>
      wire.interrupt("POST", /run$/, () => ok({ type: "error", error: { code, message } }));
    const asks = "Choose where the range starts and where it ends.";
    refusal("invalid-query", asks);
    render(<PublicView token={token} />);
    await screen.findByText(asks);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    refusal("unavailable", "relation orders does not exist");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Total/ }));
    await user.type(screen.getByRole("textbox", { name: "Total" }), "5");
    await user.click(button("Apply"));
    await screen.findByText("This question cannot be shown.");
    expect(screen.queryByText(/relation orders/)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("keeps compatible choices on a card conflict and reloads only once until asked", async () => {
    const state = { page };
    const wire = visitor(state);
    render(<PublicView token={token} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Total/ }));
    await user.type(screen.getByRole("textbox", { name: "Total" }), "9007199254740993");
    const next = { ...page, publicationId: newId(), name: "After" };
    state.page = next;
    await user.click(button("Apply"));
    await screen.findByRole("heading", { name: "After" });
    await waitFor(() =>
      expect(wire.callsTo("POST", /run$/).at(-1)?.body).toMatchObject({
        publicationId: next.publicationId,
        parameters: { total: "9007199254740993" },
      }),
    );
    state.page = { ...page, publicationId: newId(), name: "Latest", parameters: [], cards: [] };
    click("Reset filters");
    await screen.findByRole("button", { name: "Reload" });
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
    expect(screen.queryByText("Retry")).toBeNull();
    click("Reload");
    await screen.findByRole("heading", { name: "Latest" });
    expect(wire.callsTo("GET", /page$/)).toHaveLength(3);
  });

  it("replaces the document on a choices conflict and cancels an older card", async () => {
    const choice = {
      id: "region",
      slug: "region",
      type: "text" as const,
      name: "Region",
      values: { source: "targets" as const },
    };
    const state = { page: { ...page, parameters: [...page.parameters, choice] } };
    const wire = visitor(state);
    const cards = wire.hold("POST", /run$/);
    render(<PublicView token={token} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Total/ }));
    await user.type(screen.getByRole("textbox", { name: "Total" }), "58");
    await user.click(button("Apply"));
    await waitFor(() => expect(wire.callsTo("POST", /run$/)).toHaveLength(2));
    const old = wire.fetch.mock.calls.at(-1)?.[1]?.signal;
    state.page = {
      ...page,
      name: "After",
      publicationId: newId(),
      parameters: [choice],
      cards: page.cards.map((c) => (c.kind === "question" ? { ...c, filters: ["region"] } : c)),
    };
    await user.click(screen.getByRole("button", { name: /^Region/ }));
    await screen.findByRole("heading", { name: "After" });
    expect(old?.aborted).toBe(true);
    await waitFor(() => expect(cards.count()).toBe(1));
    cards.end();
    expect(screen.queryByRole("button", { name: /^Total/ })).toBeNull();
    // The filter that was opened is still open, on the new copy's values.
    await screen.findByText("North");
    expect(wire.callsTo("POST", /values$/).at(-1)?.body).toMatchObject({
      publicationId: state.page.publicationId,
      parameters: {},
    });
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
  });

  it("offers a fixed list for More than, and lets a choice go once the list no longer holds it", async () => {
    const total = (...options: number[]) => ({
      ...page,
      publicationId: newId(),
      parameters: page.parameters.map((p) => ({
        ...p,
        values: { source: "list" as const, options: options.map((value) => ({ value })) },
      })),
    });
    const state = { page: total(10, 50, 100) };
    const wire = visitor(state);
    const sent = () => wire.callsTo("POST", /run$/).map((call) => call.body?.parameters);
    render(<PublicView token={token} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Total/ }));
    expect(await screen.findAllByRole("radio")).toHaveLength(3);
    expect(screen.queryByRole("textbox", { name: "Total" })).toBeNull();
    await user.click(screen.getByRole("radio", { name: "50" }));
    await user.click(button("Apply"));
    await waitFor(() => expect(sent()).toEqual([{}, { total: 50 }]));

    // Republished without the choice being taken: it goes, and nothing asks the new page for it.
    state.page = total(10, 50);
    await user.click(screen.getByRole("button", { name: /^Total/ }));
    await user.click(await screen.findByRole("radio", { name: "100" }));
    await user.click(button("Apply"));
    await waitFor(() => expect(sent()).toEqual([{}, { total: 50 }, { total: 100 }, {}]));
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
    expect(screen.getByRole("button", { name: /^Total/ }).textContent).not.toContain("100");

    const ask = async (value: ParameterValue) => {
      const { publicationId } = state.page;
      const body = JSON.stringify({ publicationId, cardId, parameters: { total: value } });
      const headers = { "x-novi-link": token };
      return (await fetch(visit.run.path, { method: "POST", headers, body })).status;
    };
    expect(await ask(100)).toBe(400);
    expect(await ask("50.0")).toBe(200);
  });

  it("offers Reload when the replacement document fails, then respects revocation", async () => {
    const state = { page };
    const wire = visitor(state);
    const held = wire.hold("GET", /page$/);
    render(<PublicView token={token} />);
    await waitFor(() => expect(held.count()).toBe(1));
    state.page = { ...page, publicationId: newId() };
    wire.interrupt("GET", /page$/, () => refuse(503, "unavailable", "Busy."));
    held.end();
    await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText(/page changed/)).toBeTruthy();
    wire.interrupt("GET", /page$/, () => refuse(404, "not-found", CLOSED_LINK));
    click("Reload");
    await screen.findByText(CLOSED_LINK);
    expect(wire.callsTo("GET", /page$/)).toHaveLength(3);
  });

  it("coalesces simultaneous conflicts and disowns late answers in the same publication", async () => {
    const original = page.cards[0];
    if (original?.kind !== "question") throw new Error("Missing card");
    const state = {
      page: {
        ...page,
        cards: [original, { ...original, id: newId(), title: "Second", x: 6 }],
      } as PublicPage,
    };
    const wire = visitor(state);
    const doc = wire.hold("GET", /page$/);
    const runs = wire.hold("POST", /run$/);
    render(<PublicView token={token} />);
    await waitFor(() => expect(doc.count()).toBe(1));
    state.page = { ...page, name: "After", publicationId: newId() };
    doc.release();
    await waitFor(() => expect(runs.count()).toBe(2));
    runs.release(1);
    await waitFor(() => expect(doc.count()).toBe(1));
    expect(runs.count()).toBe(0);
    runs.end();
    doc.end();
    await screen.findByRole("heading", { name: "After" });
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
  });
  it("offers Retry when the minute is used up and closes on revocation", async () => {
    const wire = visitor();
    wire.interrupt("POST", /run$/, () =>
      refuse(429, "rate-limited", "Busy. Try again in 10 seconds.", { retryAfterSeconds: 10 }),
    );
    render(<PublicView token={token} />);
    await screen.findByText("Busy. Try again in a moment.");
    expect(wire.callsTo("POST", /run$/)).toHaveLength(1);
    wire.interrupt("POST", /run$/, () => refuse(404, "not-found", CLOSED_LINK));
    click("Retry");
    await screen.findByText(CLOSED_LINK);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("asks again by itself for a card that did not get its turn", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const wire = visitor();
    const error = { code: "rate-limited", message: "Busy. Try again in a moment." };
    wire.interrupt("POST", /run$/, () => ok({ type: "error", error }));
    render(<PublicView token={token} />);
    await screen.findByText("29");
    expect(wire.callsTo("POST", /run$/)).toHaveLength(2);
  });
  it("asks for nothing more of a link that closed while its cards wait", async () => {
    const [original] = page.cards;
    const cards = Array.from({ length: 15 }, () => ({ ...original, id: newId() }));
    const wire = visitor({ page: { ...page, cards } as PublicPage });
    wire.interrupt("POST", /run$/, () => refuse(404, "not-found", CLOSED_LINK));
    const runs = wire.hold("POST", /run$/);
    render(<PublicView token={token} />);
    await waitFor(() => expect(runs.count()).toBe(12));
    runs.release();
    await screen.findByText(CLOSED_LINK);
    expect(wire.callsTo("POST", /run$/)).toHaveLength(12);
  });
  it("names an optional filter whose value a card cannot do without, and asks for nothing until it has one", async () => {
    const wire = visitor({
      page: {
        ...page,
        cards: page.cards.map((card) =>
          card.kind === "question"
            ? { ...card, needs: [{ filters: ["total"], hasDefault: false }] }
            : card,
        ),
      },
    });
    const user = userEvent.setup();
    render(<PublicView token={token} />);
    const card = within(await screen.findByRole("region", { name: "Orders" }));
    expect(await card.findByRole("heading", { name: "Total needs a value" })).toBeDefined();
    expect(wire.callsTo("POST", /run$/)).toHaveLength(0);
    await user.click(card.getByRole("button", { name: "Choose a value" }));
    const control = within(await screen.findByRole("dialog", { name: "Total" }));
    await user.type(control.getByRole("textbox"), "5{Enter}");
    expect(await card.findByText("17")).toBeDefined();
  });
  it("asks for nothing more of a copy that is replaced while its cards wait", async () => {
    const [original] = page.cards;
    const cards = Array.from({ length: 15 }, (_, i) => ({
      ...original,
      id: newId(),
      title: `C${i}`,
    }));
    const state = { page: { ...page, cards } as PublicPage };
    const wire = visitor(state);
    // One was refused and waits with the three that were not asked for yet.
    const error = { code: "rate-limited", message: "Busy. Try again in a moment." };
    wire.interrupt("POST", /run$/, () => ok({ type: "error", error }));
    wire.interrupt("POST", /run$/, () => refuse(409, "conflict", "The page changed."));
    const runs = wire.hold("POST", /run$/);
    render(<PublicView token={token} />);
    await waitFor(() => expect(runs.count()).toBe(12));
    runs.release();
    await waitFor(() => expect(runs.count()).toBe(11));
    const old = state.page.publicationId;
    const doc = wire.hold("GET", /page$/);
    state.page = { ...state.page, name: "After", publicationId: newId() };
    runs.release();
    await waitFor(() => expect(doc.count()).toBe(1));
    runs.end();
    doc.end();
    await waitFor(() => expect(screen.getAllByText("29")).toHaveLength(15));
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
    const asked = wire.callsTo("POST", /run$/).filter(({ body }) => body?.publicationId === old);
    expect(asked).toHaveLength(12);
  });
});

describe("public link settings", () => {
  useBoxes(1200, 800);
  it("holds an edit to its own revision through a fresh read, conflict and Escape", async () => {
    const api = new FakeNovi();
    const saved = { version: 1, revision: 0, enabled: false, origins: [] };
    const other = { ...saved, revision: 1, origins: ["https://wall.example"] };
    const route = /public-links\/settings$/;
    api.wire.interrupt("GET", route, () => ok(saved));
    const app = openApp("/admin/public-links", api);
    const sites = await screen.findByRole("textbox", { name: /Sites that can frame public pages/ });
    fireEvent.change(sites, { target: { value: "https://*.invalid" } });
    expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(sites, { target: { value: "https://board.example" } });
    api.wire.interrupt("GET", route, () => ok(other));
    await app.queryClient.invalidateQueries({ queryKey: apiKey(manage.settings) });
    api.wire.interrupt("PUT", route, () =>
      refuse(409, "conflict", "Someone else changed these settings."),
    );
    click("Save");
    await screen.findByText("Someone else changed these settings.");
    expect(api.wire.callsTo("PUT", route).map((c) => c.body)).toEqual([
      { ...saved, origins: ["https://board.example"] },
    ]);
    expect((sites as HTMLTextAreaElement).value).toBe("https://board.example");
    fireEvent.keyDown(sites, { key: "Escape" });
    expect((sites as HTMLTextAreaElement).value).toBe("https://wall.example");
    expect(api.wire.callsTo("PUT", route)).toHaveLength(1);
  });
});
