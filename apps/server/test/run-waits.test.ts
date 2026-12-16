import { channel } from "node:diagnostics_channel";
import {
  dashboardRoutes,
  datasourceRoutes,
  newId,
  pivotColumns,
  publicLinkRoutes,
  questionRoutes,
  resultRows,
  runEventSchema,
  runRoutes,
  subscriptionRoutes,
  type TableView,
  type ViewGroupValue,
  type ViewWindow,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { reportSubject } from "../src/access/subscriptions.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { subscriptionCsv } from "../src/pipeline/download.ts";
import { scopeFor } from "../src/pipeline/scope.ts";
import { reportMessage } from "../src/subscriptions/message.ts";
import { Pictures } from "../src/subscriptions/pictures.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { inRounds } from "./support/held.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import {
  buildSampleWorld,
  rawRequest,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";

let world: SampleWorld;
let finished: (() => void) | undefined;
let person: string;
let publisher: string;
let pivotRevision: number;
let keys: ViewGroupValue[];
let token: string;
const pivot: TableView = {
  version: 1,
  sort: [],
  pivot: {
    by: [{ kind: "value", column: "customer_id" }],
    across: { kind: "value", column: "status" },
    aggregates: [{ name: "n", of: { kind: "rows" } }],
    sort: [],
    acrossOrder: "asc",
    maxKeys: 8,
    totals: { row: true, columns: true },
  },
};
const across: ViewWindow = { part: "across", keys: [], skip: 0, after: null, limit: 8 };
let revision: number;
let dashboard: number;
let link: Awaited<ReturnType<typeof makeLink>>;
let publicationId: string;
let publishedCard: string;
let agent: Awaited<ReturnType<typeof connect>>;

beforeAll(async () => {
  world = await buildSampleWorld({ runLimits: { perUser: 1 } });
  world.server.services.pipeline.hooks.add("afterExecute", () => {
    finished?.();
  });
  const {
    server,
    ids,
    clients: { admin, analyst },
  } = world;
  person = (await analyst.me()).user.id;
  publisher = (await admin.me()).user.id;
  const orders = { id: ids.questions.plainOrders };
  pivotRevision = (await analyst.ok(questionRoutes.get, { params: orders })).revision;
  const initial = await runEvents(analyst, runRoutes.questionWindow, {
    params: orders,
    body: { revision: pivotRevision, view: pivot, window: across, reading: null },
  });
  const result = initial.find((event) => event.type === "result");
  const end = initial.find((event) => event.type === "window");
  if (!result || !end) throw new Error("The first pivot window failed");
  keys = resultRows(result.result).map((row) => row[pivotColumns.key] ?? null);
  token = end.reading.token;
  const params = { id: ids.source };
  const source = await admin.ok(datasourceRoutes.get, { params });
  await admin.ok(datasourceRoutes.update, {
    params,
    body: { revision: source.revision, statementLimit: 1 },
  });
  const id = ids.questions.byStatus;
  revision = (await analyst.ok(questionRoutes.get, { params: { id } })).revision;
  dashboard = (await analyst.ok(dashboardRoutes.get, { params: { id: ids.dashboard } })).revision;
  await sharing(admin);
  link = await makeLink(admin, { kind: "question", id });
  const page = await server.client().ok(visitorRoutes.page, {}, link.options);
  publicationId = page.publicationId;
  publishedCard = page.cards[0]?.id ?? "";
  await turnOnAgents(admin, { results: "rows" });
  const credential = await makeToken(analyst, ["data:read", "data:sql"]);
  agent = await connect(server, credential.secret);
}, 120_000);
afterAll(async () => {
  await agent?.close();
  await world?.stop();
});

const routes = [
  "ad hoc",
  "saved",
  "card",
  "draft card",
  "saved window",
  "card window",
  "query window",
  "field values",
  "filter values",
  "visitor",
  "ad hoc CSV",
  "saved CSV",
  "card CSV",
  "agent",
  "report",
  "report CSV",
  "SQL review",
  "keys across",
  "pivot totals",
  "pivot page",
] as const;
type Route = (typeof routes)[number];

async function request(route: Route) {
  const {
    server,
    ids,
    clients: { analyst },
  } = world;
  const id = ids.questions.byStatus;
  const cardId = ids.cards.byStatus;
  const params = { id: ids.dashboard, cardId };
  const revisions = { revision: dashboard, questionRevision: revision };
  const query = world.table("orders");
  const window = {
    view: { version: 1 as const, sort: [] },
    window: { part: "rows" as const, parent: [], after: null, skip: 0, limit: 3 },
    reading: null,
    fresh: true,
  };
  switch (route) {
    case "ad hoc":
      return analyst.call(runRoutes.adHoc, { body: { query, fresh: true } });
    case "saved":
      return analyst.call(runRoutes.question, { params: { id }, body: { fresh: true } });
    case "card":
      return analyst.call(runRoutes.dashboard, {
        params: { id: ids.dashboard },
        body: { cardIds: [cardId], fresh: true },
      });
    case "draft card":
      return analyst.call(runRoutes.dashboard, {
        params: { id: ids.dashboard },
        body: {
          cardIds: [cardId],
          fresh: true,
          draft: { parameters: [], cards: [{ id: cardId, questionId: id, wiring: [] }] },
        },
      });
    case "saved window":
      return analyst.call(runRoutes.questionWindow, {
        params: { id },
        body: { ...window, revision },
      });
    case "card window":
      return analyst.call(runRoutes.cardWindow, { params, body: { ...window, ...revisions } });
    case "query window":
      return analyst.call(runRoutes.queryWindow, { body: { ...window, query } });
    case "field values":
      return analyst.call(runRoutes.fieldValues, {
        params: { id: ids.fields["orders.customer_id"] ?? "" },
        query: {},
      });
    case "filter values":
      return analyst.call(runRoutes.parameterValues, {
        params: { id: ids.dashboard, parameterId: "status" },
        body: {},
      });
    case "visitor":
      return server
        .client()
        .call(
          visitorRoutes.run,
          { body: { publicationId, cardId: publishedCard, parameters: {} } },
          link.options,
        );
    case "ad hoc CSV":
      return rawRequest(server, analyst, runRoutes.downloadAdHoc, {
        body: { format: "csv", query },
      });
    case "saved CSV":
      return rawRequest(server, analyst, runRoutes.downloadQuestion, {
        params: { id },
        body: { format: "csv", revision },
      });
    case "card CSV":
      return rawRequest(server, analyst, runRoutes.downloadCard, {
        params,
        body: { format: "csv", ...revisions },
      });
    case "keys across":
    case "pivot totals":
    case "pivot page": {
      const part: ViewWindow =
        route === "keys across"
          ? across
          : route === "pivot totals"
            ? { part: "totals", keys }
            : { part: "pivot", keys, skip: 0, after: null, limit: 5 };
      return analyst.call(runRoutes.questionWindow, {
        params: { id: ids.questions.plainOrders },
        body: {
          revision: pivotRevision,
          view: pivot,
          window: part,
          reading: route === "keys across" ? null : token,
        },
      });
    }
    case "SQL review":
      return world.clients.admin.call(publicLinkRoutes.preview, {
        body: { kind: "question", id: ids.questions.native },
      });
    case "report":
    case "report CSV": {
      const { services } = server;
      const signal = new AbortController().signal;
      const recipient = await loadUserSubject(services.db, person, null);
      const [channel] = await world.clients.admin.ok(subscriptionRoutes.channels, {});
      if (!recipient || !channel) throw new Error("Missing recipient or channel");
      const item = { kind: "question" as const, id };
      const now = server.clock.now().getTime();
      if (route === "report CSV") {
        const subject = reportSubject(recipient, newId(), item, [[id, revision]], {
          csv: true,
          parameters: {},
        });
        const csv = await subscriptionCsv(
          {
            services,
            subject,
            scope: scopeFor(services, accessFor(services, subject)),
            now,
            signal,
          },
          id,
          {},
          new Map(),
        );
        expect(csv?.length).toBeGreaterThan(0);
        return { status: 200, body: csv };
      }
      const pictures = new Pictures(signal);
      const report = await reportMessage(
        services,
        recipient,
        {
          version: 1,
          item,
          channel: channel.id,
          tabId: null,
          parameters: {},
          csv: false,
          people: [person],
          groups: [],
          schedule: { frequency: "hourly", minute: 0 },
        },
        "Owner",
        newId(),
        now,
        signal,
        pictures,
      ).finally(() => pictures.close());
      expect(report).not.toBeNull();
      return { status: 200, body: report };
    }
    case "agent": {
      const result = structured(await agent.callTool({ name: "run_query", arguments: { query } }));
      expect(result).toHaveProperty("data");
      return { status: 200, body: result };
    }
  }
}

it.each(routes)(
  "spends one wait allowance from preparation to admission for %s",
  { timeout: 60_000 },
  async (route) => {
    const { turns, gate, limits, memory, executions } = world.server.services.pipeline;
    const who =
      route === "visitor" ? `link:${link.id}` : route === "SQL review" ? publisher : person;
    const id = world.ids.source;
    const signal = new AbortController().signal;
    const preparation = await turns.take(who, signal);
    const personal = await gate.enter(
      { userId: who, source: { id: "other", limit: 1 }, workClass: "question" },
      { signal },
    );
    const room = route.endsWith("CSV")
      ? null
      : await memory.reserve(null, limits.heldResultBytes, signal);
    const first = await gate.enter(
      { userId: "block", source: { id, limit: 1 }, workClass: "question" },
      { signal },
    );
    // Leave just one byte for a first grant, so the first real row
    // also has to wait for growth.
    const grants = vi
      .spyOn(memory, "firstPlace")
      .mockImplementation((person, _cap, arrival) => memory.place(person, 1, arrival));
    const states: string[] = [];
    const join = executions.join.bind(executions);
    const observeStates = vi.spyOn(executions, "join").mockImplementation((key, waiter, start) =>
      join(
        key,
        {
          ...waiter,
          onState(state) {
            states.push(state);
            waiter.onState?.(state);
          },
        },
        start,
      ),
    );
    const enter = gate.enter.bind(gate);
    const left: number[] = [];
    const observe = vi.spyOn(gate, "enter").mockImplementation(async (admission, options) => {
      const place = await enter(admission, options);
      left.push(place.turns.left);
      return place;
    });
    vi.useFakeTimers({ toFake: ["performance"] });
    // Ask for a heartbeat in each line. A request with no stream still
    // spends the same allowance, including a report and its CSV.
    const timers = vi.spyOn(globalThis, "setInterval");
    const beat = () => {
      const tick = timers.mock.calls.find(([, ms]) => ms === limits.heartbeatMs)?.[0];
      if (typeof tick === "function") tick();
    };
    let sent = false;
    const requests = channel("novi.engine.request");
    const notice = (event: unknown) => {
      if (!sent && (event as { method: string }).method === "run") {
        sent = true;
        // The listener sees the send before it returns to the driver.
        queueMicrotask(beat);
      }
    };
    requests.subscribe(notice);
    finished = beat;
    let common: typeof preparation | undefined;
    let done = false;
    const work = request(route).finally(() => {
      done = true;
    });
    try {
      await inRounds(() => turns.waiting(who) === 1 || done, Boolean, "No preparation wait");
      if (route === "card" || route === "draft card") {
        // The dashboard spends 3 seconds planning all its cards. The next
        // turn belongs to the card, with the same full allowance as a question.
        beat();
        const next = turns.take(who, signal);
        vi.advanceTimersByTime(3000);
        preparation.end();
        common = await next;
        await inRounds(() => turns.waiting(who) === 1 || done, Boolean, "No card wait");
      }
      beat();
      vi.advanceTimersByTime(limits.queueWaitMs - 1000);
      (common ?? preparation).end();
      await inRounds(() => gate.waiting(`user:${who}`) > 0 || done, Boolean, "No personal wait");
      beat();
      vi.advanceTimersByTime(250);
      personal();
      await inRounds(() => gate.waiting(`source:${id}`) > 0 || done, Boolean, "No source wait");
      beat();
      vi.advanceTimersByTime(250);
      first();
      if (room) {
        await inRounds(() => memory.waiting > 0 || done, Boolean, "No room wait");
        beat();
        room.shrink(limits.heldResultBytes - 1);
        await inRounds(() => memory.growing > 0 || done, Boolean, "No growth wait");
        beat();
        room.release();
      }
      const response = await work;
      expect(response.status).toBe(200);
      if (response instanceof Response) await response.arrayBuffer();
      else if (typeof response.body === "string") {
        const events = response.body
          .trim()
          .split("\n")
          .map((line) => runEventSchema.parse(JSON.parse(line)));
        expect(events.some((event) => event.type === "result")).toBe(true);
        // Preparation, person, source, first grant, dispatch to
        // the engine, growth, then the answer awaiting normalization.
        const beats = events
          .filter((event) => event.type === "heartbeat")
          .map((event) => event.state);
        expect
          .soft(beats)
          .toEqual([
            ...(common ? ["waiting"] : []),
            "waiting",
            "waiting",
            "waiting",
            "waiting",
            "running",
            "waiting",
            "waiting",
          ]);
      }
      if (room) {
        // Also covers callers without a heartbeat, including a report
        // and the fresh observation for a SQL question's review.
        expect.soft(states).toEqual([
          "waiting",
          "running",
          "waiting",
          "running",
          "waiting",
          // The other two lists have room for every row when they start.
          ...(route === "filter values"
            ? ["waiting", "running", "waiting", "waiting", "running", "waiting"]
            : []),
        ]);
      }
      expect(left.length).toBeGreaterThan(0);
      expect(new Set(left)).toEqual(new Set([500]));
    } finally {
      timers.mockRestore();
      requests.unsubscribe(notice);
      finished = undefined;
      personal();
      room?.release();
      preparation.end();
      common?.end();
      first();
      await Promise.allSettled([work]);
      observe.mockRestore();
      observeStates.mockRestore();
      grants.mockRestore();
      vi.useRealTimers();
    }
  },
);
