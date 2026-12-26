import {
  authRoutes,
  dashboardRoutes,
  groupRoutes,
  newId,
  questionRoutes,
  REPORT_LIMITS,
  subscriptionRoutes as routes,
  settingsRoutes,
  userRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, vi } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { ReportAccess } from "../src/access/report.ts";
import { reportSubject } from "../src/access/subscriptions.ts";
import { emailMessage } from "../src/channels/email-message.ts";
import {
  auditEvents,
  dashboardCards,
  dashboards,
  dashboardTabs,
  deliveries,
  jobs as jobRows,
  queryExecutions,
  questions,
  rateLimits,
} from "../src/db/schema.ts";
import { recoveryLink } from "../src/identity/accounts.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import * as download from "../src/pipeline/download.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { writeInstanceSettings } from "../src/services/settings.ts";
import { reportMessage } from "../src/subscriptions/message.ts";
import { type PictureRequest, Pictures } from "../src/subscriptions/pictures.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { reportTest as test } from "./support/reports.ts";
import { changePerson } from "./support/server.ts";
import { confirmed } from "./support/subscribing.ts";

test("an invitation and a replacement address wait for sign-in", async ({
  admin,
  server,
  save,
  send,
  relay,
  settings,
  owner,
}) => {
  const { groups } = await admin.ok(groupRoutes.list, {});
  const group = groups.find((g) => g.name === "Viewers");
  if (!group) throw new Error();
  const { user, invitation } = await admin.ok(userRoutes.create, {
    body: { name: "Invited", email: "invited@example.org", groupIds: [group.id] },
  });
  const id = await save({ people: [user.id] });
  await send(id);
  expect(relay.messages).toHaveLength(1);
  await server.client().ok(authRoutes.completeLink, {
    body: { token: invitation?.url.split("#token=")[1] ?? "", password: "a good password" },
  });
  await send(id);
  expect(relay.messages).toHaveLength(2);
  const email = "new@example.org";
  await changePerson(admin, user.id, { email });
  await send(id);
  expect(relay.messages).toHaveLength(2);
  await server.client().ok(authRoutes.signIn, { body: { email, password: "a good password" } });
  await send(id);
  expect(relay.messages).toHaveLength(3);
  await changePerson(admin, owner, { email: "replacement@example.org" });
  expect((await admin.call(routes.test, { body: { ...settings, revision: 1 } })).status).toBe(403);
  expect(relay.messages).toHaveLength(3);
});

test("the report reader checks its values and the file request", async ({
  db,
  owner,
  spec,
  services,
}) => {
  const user = await loadUserSubject(db, owner, null);
  if (!user) throw new Error();
  const subject = reportSubject(user, newId(), spec.item, [[spec.item.id, 1]], spec);
  const checker = accessFor(services, subject);
  expect(() =>
    checker.requireReportRun("subscription", "saved", spec.item.id, undefined, 1, {
      another: "value",
    }),
  ).toThrow();
  expect(() =>
    checker.requireReportRun("subscription-csv", "saved", spec.item.id, undefined, 1, {}),
  ).toThrow();
});

test("completion settles the next due minute before any sweep", async ({
  options,
  clock,
  save,
  send,
  services,
  db,
  jobs,
  relay,
}) => {
  const id = await save();
  options.received = () => {
    clock.advance(6 * 60000);
  };
  await send(id);
  await dueSubscriptions(services);
  await jobs.runDue();
  expect(relay.messages).toHaveLength(3);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(events.some((e) => String(e.details.result).includes("Skipped"))).toBe(true);
});

test("waiting in the queue takes no time from delivery", async ({
  admin,
  clock,
  save,
  jobs,
  relay,
}) => {
  const id = await save();
  await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
  clock.advance(REPORT_LIMITS.durationMs + 1);
  await jobs.runNext();
  expect(relay.messages).toHaveLength(3);
});

for (const change of ["edit", "stop", "pause"] as const)
  test(`keeps the first acceptance after ${change} during a handoff`, async ({
    admin,
    spec,
    save,
    send,
    options,
    db,
    owner,
    relay,
  }) => {
    const id = await save();
    options.received = async () => {
      if (change === "edit")
        await admin.ok(routes.save, await confirmed(admin, { id, revision: 1 }, spec));
      else await admin.ok(routes.change, { params: { id }, body: { revision: 1, action: change } });
    };
    await send(id);
    expect(relay.messages).toHaveLength(2);
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "subscription.send"));
    expect(events).toMatchObject([
      {
        actorId: owner,
        entityId: spec.item.id,
        details: {
          subscriptionId: id,
          delivered: 1,
          recipients: 2,
          ending: change === "stop" ? "stopped" : "changed",
        },
      },
    ]);
    expect(await db.select().from(deliveries)).toMatchObject([{ finishedAt: expect.any(Date) }]);
  });

test("each person reads a live edition over one connection", async ({
  save,
  send,
  spec,
  options,
  db,
  relay,
}) => {
  const id = await save();
  options.received = async () => {
    await db
      .update(questions)
      .set({ name: "Second edition" })
      .where(eq(questions.id, spec.item.id));
  };
  await send(id);
  expect(relay.messages[1]).not.toContain("Second edition");
  expect(relay.messages[2]).toContain("Second edition");
  expect(relay.connections).toBe(2);
});

test("a stopped recipient can join from Account and empty sendings never pause", async ({
  admin,
  reader,
  save,
  send,
  viewer,
  relay,
}) => {
  const id = await save({ people: [reader] });
  const act = (action: "leave" | "join") =>
    viewer.ok(routes.change, { params: { id }, body: { revision: 1, action } });
  await act("leave");
  for (let i = 0; i < 5; i++) await send(id);
  expect((await admin.ok(routes.all, { query: {} })).subscriptions).toMatchObject([
    { paused: null, result: expect.stringMatching(/nobody|no recipients left/i) },
  ]);
  expect((await viewer.ok(routes.list, { query: {} })).subscriptions).toMatchObject([
    { receiving: false, stopped: true },
  ]);
  await act("join");
  await send(id);
  expect(relay.messages).toHaveLength(2);
});

test("a full minute makes the sending wait and use the next window", async ({
  db,
  save,
  send,
  relay,
}) => {
  const id = await save();
  await db
    .update(rateLimits)
    .set({ count: REPORT_LIMITS.perMinute, windowStart: new Date(Date.now() - 59000) });
  await send(id);
  expect(relay.messages).toHaveLength(3);
});

test("retries an unconfirmed acceptance once with the same id and records uncertainty", async ({
  options,
  save,
  send,
  relay,
  admin,
  reader,
}) => {
  const id = await save({ people: [reader] });
  options.dropAnswer = true;
  await send(id);
  expect(relay.messages).toHaveLength(3);
  const sent = relay.messages.slice(1).map((m) => m.match(/^Message-ID: (.+)$/im)?.[1]);
  expect(new Set(sent).size).toBe(1);
  expect((await admin.ok(routes.all, { query: {} })).subscriptions[0]?.result).toMatch(
    /may have arrived/i,
  );
});

test("a non-admin owner gets totals only while Admin gets the reasons", async ({
  admin,
  analyst,
  save,
  send,
}) => {
  const { groups } = await admin.ok(groupRoutes.list, {});
  const team = groups.find((g) => g.name === "Analysts");
  if (!team) throw new Error();
  const id = await save({ people: [], groups: [team.id] }, analyst);
  await analyst.ok(routes.change, { params: { id }, body: { action: "leave", revision: 1 } });
  await send(id);
  const [mine] = (await analyst.ok(routes.list, { query: {} })).subscriptions;
  expect(mine?.result).toBe("0 of 1 sent.");
  expect((await admin.ok(routes.all, { query: {} })).subscriptions[0]?.result).toMatch(
    /stopped receiving/i,
  );
});
test("a registered channel chooses its destination, test and format and closes once", async ({
  spec,
  services,
  admin,
  save,
  send,
  relay,
}) => {
  const seen: string[] = [];
  const targets: string[] = [];
  const names: string[] = [];
  services.channels = new Map([
    [
      "example",
      {
        id: "example",
        name: "Example",
        form: { sections: [{ controls: [{ key: "name", kind: "text", label: "Name" }] }] },
        resetOn: [],
        check: (v) => v,
        destination: (person) => person.userId,
        async test(_value, admin) {
          seen.push(`tested ${admin.userId}`);
        },
        open() {
          seen.push("opened");
          return {
            async send(target, { report }) {
              expect(report).not.toHaveProperty("html");
              names.push(report.name, report.title);
              targets.push(target);
              seen.push(`sent ${target}`);
            },
            close() {
              seen.push("closed");
            },
          };
        },
      },
    ],
  ]);
  await admin.ok(routes.test, { body: { id: "example", revision: 0, value: { name: "one" } } });
  await services.db
    .update(questions)
    .set({ name: "Ord\u0008ers\u007f\u0085\u2028today" })
    .where(eq(questions.id, spec.item.id));
  await send(await save({ channel: "example" }));
  expect(names).toEqual(Array(4).fill("Orders today"));
  expect(targets).toContain((await admin.me()).user.id);
  expect(seen).toEqual([
    expect.stringMatching(/^tested /),
    "opened",
    expect.stringMatching(/^sent /),
    expect.stringMatching(/^sent /),
    "closed",
  ]);
  expect(relay.messages).toHaveLength(1);
});

test("dashboard text, label destinations and date ranges survive delivery", async ({
  services,
  spec,
  db,
  owner,
  ids,
}) => {
  const person = await loadUserSubject(db, owner, null);
  if (!person) throw new Error();
  const tabId = newId(),
    dashboardId = ids.dashboard;
  const hostile = [
    '"><img src=x onerror=1>',
    '</text><image href="/etc/hosts"/><text>',
    "'onmouseover='x",
    "</td><script>1</script>",
    "]]><svg onload=1>",
    "&lt;already&gt; &amp;",
    "javascript:alert(1)",
    '<a href="https://evil.example">click</a>',
    '=HYPERLINK("x")',
    "override \u202eevil\u202c",
  ].join(" ");
  await db
    .update(questions)
    .set({ archivedAt: new Date(), archivedBy: owner })
    .where(eq(questions.id, ids.questions.finance));
  await db
    .insert(dashboardTabs)
    .values({ id: tabId, dashboardId, position: 0, name: hostile.slice(0, 60) });
  await db
    .update(dashboardCards)
    .set({ tabId, overrides: { title: hostile } })
    .where(eq(dashboardCards.dashboardId, dashboardId));
  for (const [index, kind] of (["text", "heading", "link"] as const).entries())
    await db.insert(dashboardCards).values({
      id: newId(),
      dashboardId,
      kind,
      tabId,
      x: 0,
      y: 90 + index,
      w: 8,
      h: 1,
      overrides: {},
      wiring: [],
      content:
        kind === "link"
          ? { title: hostile, url: "https://destination.example.org/path" }
          : { text: hostile },
    });
  const { signal } = new AbortController();
  const pictures = new Pictures(signal);
  const { report } = await reportMessage(
    services,
    person,
    {
      ...spec,
      item: { kind: "dashboard", id: dashboardId },
      tabId,
      parameters: {
        status: hostile.slice(0, 25),
        created: { type: "absolute", from: "2024-01-01", to: "2025-01-01" },
      },
    },
    hostile,
    newId(),
    Date.now(),
    signal,
    pictures,
  ).finally(() => pictures.close());
  const unavailable = report?.parts.find(
    (p) => p.kind === "text" && p.text === "This question is in the trash.",
  );
  if (!report || unavailable?.kind !== "text") throw new Error("Missing unavailable card");
  // The catalog supplies fixed words. Exercise the channel with hostile text in this slot too.
  unavailable.text = hostile;
  const message = emailMessage(
    { report, id: newId(), token: "secret", origin: services.config.site.origin },
    "reports@example.org",
  );
  expect(message.html).not.toMatch(/<script|<img src=x|<image|<svg|href="https:\/\/evil/);
  expect(message.html.match(/&lt;script&gt;/g)?.length).toBeGreaterThanOrEqual(5);
  expect(message.html).toContain("</a> (destination.example.org)");
  expect(message.subject).toContain("Jan 1, 2024");
});

test("editors see only known people and groups and cannot distinguish unknown ids", async ({
  admin,
  analyst,
  spec,
  reader,
  viewer,
}) => {
  const secret = await admin.ok(groupRoutes.create, { body: { name: "Hidden staff" } });
  const options = await analyst.ok(routes.options, { body: spec.item });
  expect(options).not.toHaveProperty("people");
  expect(options).not.toHaveProperty("groups");
  for (const [type, id, q] of [
    ["people", reader, (await viewer.me()).user.name],
    ["groups", secret.id, "Hidden"],
  ] as const) {
    const body = { item: spec.item, type, q };
    expect((await analyst.ok(routes.choices, { body })).items.map((p) => p.id)).not.toContain(id);
    expect((await admin.ok(routes.choices, { body })).items.map((p) => p.id)).toContain(id);
    await viewer.fails(routes.choices, { body }, "forbidden");
    const refuse = async (value: string) =>
      analyst.fails(
        routes.save,
        await confirmed(analyst, null, { ...spec, people: [], [type]: [value] }),
        "invalid-request",
      );
    expect((await refuse(id)).message).toBe((await refuse(newId())).message);
  }
  const me = (await analyst.me()).user;
  expect(
    (
      await analyst.ok(routes.choices, {
        body: { item: spec.item, type: "people", q: me.name.slice(0, 1) },
      })
    ).items,
  ).toContainEqual({ id: me.id, name: me.name });
});
test("lists page through authorized summaries and fetch a definition only on edit", async ({
  admin,
  viewer,
  save,
  spec,
  owner,
  reader,
  server,
}) => {
  const ids = [await save(), await save(), await save({ people: [owner] })].sort();
  for (const route of [routes.all, routes.list]) {
    const page = await admin.ok(route, { query: { limit: 1 } });
    expect(page.subscriptions).toHaveLength(1);
    expect(page.subscriptions[0]).not.toHaveProperty("spec");
    expect(page.nextCursor).toBeTruthy();
    const rest = await admin.ok(route, { query: { cursor: page.nextCursor ?? "" } });
    expect([...page.subscriptions, ...rest.subscriptions].map((r) => r.id)).toEqual(ids);
    expect(rest.nextCursor).toBeNull();
  }
  const { subscriptions: theirs } = await viewer.ok(routes.list, { query: {} });
  expect(theirs).toHaveLength(2);
  const id = theirs[0]?.id ?? "";
  await viewer.fails(routes.definition, { params: { id } }, "not-found");
  expect((await admin.ok(routes.definition, { params: { id } })).spec).toEqual(spec);
  await changePerson(admin, reader, { active: false });
  const edit = await admin.ok(routes.definition, { params: { id } });
  expect(edit.spec.people).toContain(reader);
  expect(edit.people.map((p) => p.id)).not.toContain(reader);
  const next = await admin.ok(routes.preview, {
    body: { schedule: spec.schedule, edit: null },
  });
  expect(new Date(next.nextAt).getTime()).toBeGreaterThan(server.clock.now().getTime());
});
test("names the tab a subscription sends to whoever may open the dashboard", async ({
  admin,
  analyst,
  save,
  ids,
  db,
}) => {
  const tabs = ["East", "West"].map((name, position) => ({
    id: newId(),
    dashboardId: ids.dashboard,
    position,
    name,
  }));
  await db.insert(dashboardTabs).values(tabs);
  const item = { kind: "dashboard" as const, id: ids.dashboard };
  const me = (await analyst.me()).user.id;
  for (const { id } of tabs) await save({ item, tabId: id, people: [me] }, analyst);
  const names = async (route: typeof routes.list | typeof routes.all, client = analyst) =>
    (await client.ok(route, { query: {} })).subscriptions.map((row) => [row.name, row.tab]);
  const [{ name } = { name: "" }] = await db
    .select({ name: dashboards.name })
    .from(dashboards)
    .where(eq(dashboards.id, ids.dashboard));
  const both = [
    [name, "East"],
    [name, "West"],
  ];
  expect(await names(routes.list)).toEqual(both);
  expect(await names(routes.all, admin)).toEqual(both);
  // An owner who can no longer open the dashboard learns neither name.
  await db
    .update(dashboards)
    .set({ collectionId: (await admin.me()).user.personalCollectionId })
    .where(eq(dashboards.id, ids.dashboard));
  expect(await names(routes.list)).toEqual([
    ["Unavailable item", null],
    ["Unavailable item", null],
  ]);
  await db.delete(dashboardTabs).where(eq(dashboardTabs.name, "East"));
  expect(await names(routes.all, admin)).toEqual([
    [name, null],
    [name, "West"],
  ]);
});
test("both signed-out stop endpoints share the address limit", async ({ server }) => {
  const token = "x".repeat(43);
  for (let i = 0; i < 60; i++)
    await server.client().fails(routes.unsubscribe, { body: { token, undo: false } }, "not-found");
  const response = await server.app.request(
    `/unsubscribe?token=${token}`,
    {
      method: "POST",
      body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
    },
    { incoming: { socket: { remoteAddress: "203.0.113.5" } } },
  );
  expect(response.status).toBe(429);
  await server.client().fails(routes.unsubscribe, { body: { token, undo: false } }, "rate-limited");
});

test("a second interrupted handoff stays unknown and both stop links work across key rotation", async ({
  db,
  admin,
  save,
  send,
  owner,
  options,
  services,
  relay,
  jobs,
}) => {
  const id = await save({ people: [owner] });
  // Each server is lost with its message on the way, and never hears what became of it.
  options.dropAnswer = true;
  options.received = async () => {
    await db
      .update(jobRows)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(jobRows.kind, "subscription"));
  };
  await send(id);
  const [receipt] = await db.select().from(deliveries);
  if (!receipt) throw new Error();
  const stop = () =>
    Buffer.from(services.secrets.digest("unsubscribe", receipt.id), "hex").toString("base64url");
  const first = stop();
  services.secrets = createSecretBox([Buffer.alloc(32, 0x23)]);
  const retry = stop();
  for (let i = 0; i < 2; i++) {
    await db
      .update(jobRows)
      .set({ runAt: new Date(0) })
      .where(eq(jobRows.id, receipt.jobId));
    await jobs.runNext();
  }
  expect(relay.messages).toHaveLength(3);
  expect((await db.select().from(deliveries))[0]).toMatchObject({
    outcome: "unknown",
    finishedAt: expect.any(Date),
  });
  for (const token of [first, retry]) {
    expect(relay.messages.some((m) => m.replaceAll("=\r\n", "").includes(token))).toBe(true);
    expect(await admin.ok(routes.unsubscribe, { body: { token, undo: false } })).toEqual({
      name: "question",
      canUndo: true,
    });
  }
});
test("a failed drawing speaks for itself beside a successful answer", async ({
  db,
  owner,
  services,
  spec,
  ids,
}) => {
  const person = await loadUserSubject(db, owner, null);
  if (!person) throw new Error();
  const { signal } = new AbortController();
  class MissingDrawing extends Pictures {
    first = true;
    override answer(input: PictureRequest) {
      if (this.first) {
        this.first = false;
        return Promise.reject(new Error("private path"));
      }
      return super.answer(input);
    }
  }
  const pictures = new MissingDrawing(signal);
  const { report } = await reportMessage(
    services,
    person,
    { ...spec, item: { kind: "dashboard", id: ids.dashboard } },
    "Owner",
    newId(),
    Date.now(),
    signal,
    pictures,
  ).finally(() => pictures.close());
  expect(report?.parts).toContainEqual({
    kind: "text",
    text: expect.stringMatching(/picture could not be drawn/i),
  });
  expect(JSON.stringify(report?.parts.filter((p) => p.kind === "text"))).not.toContain(
    "private path",
  );
});

test("prefix searches page only peers, group names follow the collection even on a personal item", async ({
  admin,
  analyst,
  spec,
  ids,
  db,
}) => {
  const { groups } = await admin.ok(groupRoutes.list, {});
  const team = groups.find((g) => g.name === "Analysts");
  const builders = groups.find((g) => g.name === "Builders");
  if (!team || !builders) throw new Error();
  for (const name of ["Peer one", "Peer two", "Other Peer"]) {
    await admin.ok(userRoutes.create, {
      body: {
        email: `${name.replaceAll(" ", "").toLowerCase()}@example.org`,
        name,
        groupIds: [team.id],
      },
    });
  }
  const find = (q: string, type: "people" | "groups", cursor?: string) =>
    analyst.ok(routes.choices, { body: { item: spec.item, type, q, cursor, limit: 1 } });
  const first = await find("pE", "people");
  expect(first.items.map((p) => p.name)).toEqual(["Peer one"]);
  const second = await find("pE", "people", first.nextCursor ?? "");
  expect(second.items.map((p) => p.name)).toEqual(["Peer two"]);
  expect(second.nextCursor).toBeNull();
  expect((await find("%", "people")).items).toEqual([]);
  expect((await find("Builder", "groups")).items).toContainEqual({
    id: builders.id,
    name: builders.name,
  });
  const me = await analyst.me();
  await db
    .update(questions)
    .set({ collectionId: me.user.personalCollectionId })
    .where(eq(questions.id, ids.questions.byStatus));
  expect((await find("Builder", "groups")).items).toEqual([]);
  expect((await find("Analyst", "groups")).items).toContainEqual({ id: team.id, name: team.name });
});

test("an edited schedule that comes due before the first handoff ends also skips once", async ({
  admin,
  clock,
  options,
  db,
  save,
  spec,
  send,
  jobs,
  relay,
  services,
}) => {
  const id = await save();
  options.received = async () => {
    options.received = undefined;
    await admin.ok(routes.save, await confirmed(admin, { id, revision: 1 }, spec));
    clock.advance(6 * 60_000);
  };
  await send(id);
  await dueSubscriptions(services);
  await jobs.runDue();
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(events.filter((e) => String(e.details.result).includes("Skipped"))).toHaveLength(1);
  expect(relay.messages).toHaveLength(2);
});

test("a departed, deleted or unknown stop link gives one response", async ({
  admin,
  server,
  save,
  send,
  db,
  reader,
  owner,
  spec,
  services,
}) => {
  const id = await save({ people: [reader] });
  await send(id);
  const [receipt] = await db.select().from(deliveries);
  if (!receipt) throw new Error();
  const token = Buffer.from(services.secrets.digest("unsubscribe", receipt.id), "hex").toString(
    "base64url",
  );
  const response = async (key: string) => {
    const { status, body, headers } = await server
      .client()
      .call(routes.unsubscribe, { body: { token: key, undo: false } });
    headers.delete("x-request-id");
    return { status, body, headers: Object.fromEntries(headers) };
  };
  const unknown = await response("x".repeat(43));
  expect(unknown.status).toBe(404);
  const alone = { ...spec, people: [owner] };
  await admin.ok(routes.save, await confirmed(admin, { id, revision: 1 }, alone));
  expect.soft(await response(token)).toEqual(unknown);
  await admin.ok(routes.change, { params: { id }, body: { revision: 2, action: "stop" } });
  expect(await response(token)).toEqual(unknown);
});

for (const [when, from, to, hour, minute, expected] of [
  ["2026-03-02T09:00:50Z", "UTC", "Asia/Kolkata", 14, 31, 1],
  ["2026-03-02T09:00:50Z", "Asia/Kolkata", "UTC", 9, 1, 1],
  ["2026-03-02T09:01:10Z", "UTC", "Asia/Kolkata", 14, 31, 0],
  ["2026-03-02T09:01:10Z", "Asia/Kolkata", "UTC", 14, 31, 1],
  ["2026-03-02T23:59:50Z", "UTC", "Asia/Tokyo", 9, 0, 1],
  ["2026-03-08T06:59:50Z", "UTC", "America/New_York", 2, 30, 1],
] as const)
  test(`zone change ${from} to ${to} at ${when} settles the promised minute`, async ({
    admin,
    clock,
    save,
    services,
    jobs,
    relay,
    owner,
  }) => {
    const zone = async (reportTimeZone: string) => {
      const { revision } = await admin.ok(settingsRoutes.get, {});
      await admin.ok(settingsRoutes.update, { body: { revision, reportTimeZone } });
    };
    clock.set(new Date(Date.parse(when) - 30000));
    await zone(from);
    const schedule = { frequency: "daily" as const, hour, minute };
    await save({ people: [owner], schedule });
    const preview = () => admin.ok(routes.preview, { body: { schedule, edit: null } });
    const previous = await preview();
    clock.advance(30000);
    await zone(to);
    const current = await preview();
    clock.advance(20000);
    expect(
      Number(
        Date.parse(previous.nextAt) <= Date.parse(when) ||
          Date.parse(current.nextAt) <= clock.now().getTime(),
      ),
    ).toBe(expected);
    await dueSubscriptions(services);
    await dueSubscriptions(services);
    await jobs.runDue();
    expect(relay.messages).toHaveLength(1 + expected);
  });

test("two zone changes between sweeps settle an overlap while delivery is in flight", async ({
  admin,
  clock,
  save,
  send,
  db,
  options,
  owner,
}) => {
  const id = await save({
    people: [owner],
    schedule: { frequency: "daily", hour: 14, minute: 31 },
  });
  options.received = async () => {
    for (const reportTimeZone of ["Asia/Kolkata", "UTC"]) {
      clock.advance(40000);
      const { revision } = await admin.ok(settingsRoutes.get, {});
      await admin.ok(settingsRoutes.update, { body: { revision, reportTimeZone } });
    }
  };
  await send(id);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(events.map((e) => e.details.result)).toContainEqual(expect.stringMatching(/Skipped/));
});
test("missing SQL tables count as statement failures and pause with a safe remedy", async ({
  analyst,
  admin,
  save,
  send,
  db,
  native,
  ids,
}) => {
  const me = (await analyst.me()).user.id;
  const q = await analyst.ok(questionRoutes.create, {
    body: {
      name: "History",
      collectionId: ids.shared,
      query: native("select n from old_quarter"),
      visualization: { type: "table", settings: {} },
    },
  });
  const item = { kind: "question" as const, id: q.id };
  const id = await save({ people: [me], item }, analyst);
  for (let i = 0; i < 5; i++) await send(id);
  for (const list of [
    await analyst.ok(routes.list, { query: {} }),
    await admin.ok(routes.all, { query: {} }),
  ]) {
    const [row] = list.subscriptions;
    expect(row?.result).toMatch(/could not run/i);
    expect(row?.result).not.toMatch(/could not open|old_quarter/i);
    expect(row?.paused).toMatch(/five/i);
  }
  expect((await analyst.ok(routes.options, { body: item })).failure).toMatch(/could not run/i);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(events).toHaveLength(5);
  for (const event of events)
    expect(event.details).toMatchObject({ denied: 0, failed: 1, query: 1 });
});

test("a private recipient outcome never marks an item failed for its owner", async ({
  admin,
  save,
  send,
  spec,
  clients,
}) => {
  const reader = (await clients.nobody.me()).user.id;
  const id = await save({ people: [reader] });
  for (let i = 0; i < 5; i++) await send(id);
  expect((await admin.ok(routes.list, { query: {} })).subscriptions[0]).toMatchObject({
    result: "0 of 1 sent.",
    paused: null,
  });
  expect((await admin.ok(routes.status, {})).failed).toEqual([]);
  expect((await admin.ok(routes.options, { body: spec.item })).failure).toBeNull();
  expect((await admin.ok(routes.all, { query: {} })).subscriptions[0]?.result).toMatch(
    /could not open/,
  );
});

test("a removed filter is a definition fault before any rows are read", async ({
  admin,
  db,
  save,
  send,
  owner,
  ids,
  relay,
}) => {
  const id = await save({
    people: [owner],
    item: { kind: "dashboard", id: ids.dashboard },
    parameters: { status: "Paid" },
  });
  await db.update(dashboards).set({ parameters: [] }).where(eq(dashboards.id, ids.dashboard));
  await send(id);
  expect(relay.messages).toHaveLength(1);
  expect((await admin.ok(routes.all, { query: {} })).subscriptions[0]?.result).toMatch(
    /edit the subscription/i,
  );
  expect(
    (await db.select().from(auditEvents).where(eq(auditEvents.action, "subscription.send")))[0]
      ?.details,
  ).toMatchObject({ denied: 0, definition: 1 });
  expect(
    await db.select().from(queryExecutions).where(eq(queryExecutions.context, "subscription")),
  ).toHaveLength(0);
});

test("a drawing failure has its own safe count and remedy", async ({
  admin,
  db,
  save,
  send,
  owner,
}) => {
  const drawing = vi
    .spyOn(Pictures.prototype, "answer")
    .mockRejectedValue(new Error("private error"));
  try {
    await send(await save({ people: [owner] }));
  } finally {
    drawing.mockRestore();
  }
  const [event] = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(event?.details).toMatchObject({ denied: 0, failed: 1, drawing: 1 });
  const [row] = (await admin.ok(routes.list, { query: {} })).subscriptions;
  expect(row?.result).toMatch(/could not be drawn/i);
  expect(row?.result).not.toContain("private error");
});

test("an email that cannot fit stops reading and drawing the remaining cards", async ({
  db,
  owner,
  save,
  send,
  ids,
  relay,
}) => {
  const picture = vi.spyOn(Pictures.prototype, "answer").mockResolvedValue({
    kind: "picture",
    title: "Report",
    summary: "",
    description: "",
    content: Buffer.alloc(8 * 1024 * 1024),
  });
  try {
    await send(await save({ people: [owner], item: { kind: "dashboard", id: ids.dashboard } }));
    expect(picture).toHaveBeenCalledTimes(1);
    expect(
      await db.select().from(queryExecutions).where(eq(queryExecutions.context, "subscription")),
    ).toHaveLength(1);
    expect(relay.messages[1]?.replaceAll("=\r\n", "")).toMatch(
      /This part and the rest of the report did not fit/,
    );
  } finally {
    picture.mockRestore();
  }
});
test("a last part that cannot fit does not claim to leave others out", async ({
  owner,
  save,
  send,
  relay,
}) => {
  const picture = vi.spyOn(Pictures.prototype, "answer").mockResolvedValue({
    kind: "picture",
    title: "Report",
    summary: "",
    description: "",
    content: Buffer.alloc(8 * 1024 * 1024),
  });
  try {
    await send(await save({ people: [owner] }));
    expect(relay.messages[1]).toMatch(/This part did not fit/);
    await send(await save({ people: [owner], csv: true }));
    expect(relay.messages[2]?.replaceAll("=\r\n", "")).toMatch(/This part and the rest/);
  } finally {
    picture.mockRestore();
  }
});

test("two cards keep their names beside a title their charts share, and a shared name is said once", async ({
  admin,
  db,
  owner,
  services,
  spec,
  ids,
}) => {
  const person = await loadUserSubject(db, owner, null);
  if (!person) throw new Error();
  const board = await admin.ok(dashboardRoutes.create, {
    body: { name: "Sales", collectionId: ids.shared },
  });
  let { revision } = board;
  const read = async (cards: { name: string; title: string }[]) => {
    const saved = await admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        name: board.name,
        description: null,
        revision,
        parameters: [],
        tabs: [],
        questions: [],
        cards: cards.map(({ name, title }, i) => ({
          id: newId(),
          kind: "question" as const,
          questionId: ids.questions.byStatus,
          tabId: null,
          wiring: [],
          x: 0,
          y: i * 7,
          w: 12,
          h: 7,
          overrides: { title: name, visualization: { type: "bar", settings: { title } } },
        })),
      },
    });
    revision = saved.revision;
    const { signal } = new AbortController();
    const pictures = new Pictures(signal);
    const { report } = await reportMessage(
      services,
      person,
      { ...spec, item: { kind: "dashboard", id: board.id } },
      "Owner",
      newId(),
      Date.now(),
      signal,
      pictures,
    ).finally(() => pictures.close());
    if (!report) throw new Error("There is no report.");
    const { text, html } = emailMessage(
      { id: newId(), report, token: "token", origin: "http://127.0.0.1" },
      "reports@example.org",
    );
    const times = (body: string, words: string) => body.split(words).length - 1;
    return {
      kinds: report.parts.map((part) => part.kind),
      said: (words: string) => [times(text, words), times(html, words)],
    };
  };
  // The packaged fonts lack this title, so both charts are told as tables.
  const tables = await read([
    { name: "Wholesale", title: "東京" },
    { name: "Retail", title: "東京" },
  ]);
  expect(tables.kinds).toEqual(["heading", "table", "heading", "table"]);
  expect(tables.said("Wholesale")).toEqual([1, 1]);
  expect(tables.said("Retail")).toEqual([1, 1]);
  expect(tables.said("東京")).toEqual([2, 2]);
  // A picture says its chart's title in itself, and as its text alternative.
  const drawn = await read([
    { name: "Wholesale", title: "Paid orders" },
    { name: "Retail", title: "Paid orders" },
  ]);
  expect(drawn.kinds).toEqual(["heading", "picture", "heading", "picture"]);
  expect(drawn.said("Wholesale")).toEqual([1, 1]);
  expect(drawn.said("Paid orders")).toEqual([2, 2]);
  const equal = await read([
    { name: "東京", title: " 東京 " },
    { name: "Retail", title: "Retail" },
    { name: "Refunds", title: "" },
  ]);
  expect(equal.kinds).toEqual(["table", "picture", "picture"]);
  for (const words of ["東京", "Retail", "Refunds"]) expect(equal.said(words)).toEqual([1, 1]);
});

test("a channel's own form names the secret a changed connection needs again", async ({
  services,
  admin,
}) => {
  services.channels = new Map([
    [
      "example",
      {
        id: "example",
        name: "Example",
        form: {
          sections: [
            {
              controls: [
                { key: "place", kind: "text", label: "Place" },
                { key: "address", kind: "secret", label: "Webhook address" },
              ],
            },
          ],
        },
        resetOn: ["place"],
        check: (v) => v,
        destination: (person) => person.userId,
        async test() {},
        open: () => ({ async send() {}, close() {} }),
      },
    ],
  ]);
  const body = { id: "example", revision: 0, value: { place: "one", address: "https://a" } };
  await admin.ok(routes.test, { body });
  const { message } = await admin.fails(
    routes.test,
    { body: { ...body, revision: 1, value: { place: "two" } } },
    "invalid-request",
  );
  expect(message).toContain("Webhook address");
  expect(message).not.toMatch(/password/i);
});

for (const proof of ["invitation", "replacement invitation", "password reset", "recovery"] as const)
  test(`an edited address needs its own evidence after ${proof}`, async ({
    admin,
    server,
    services,
    save,
    send,
    relay,
  }) => {
    const { groups } = await admin.ok(groupRoutes.list, {});
    const group = groups.find((g) => g.name === "Viewers");
    if (!group) throw new Error();
    const { user, invitation } = await admin.ok(userRoutes.create, {
      body: { name: "Invited", email: "original@example.org", groupIds: [group.id] },
    });
    const email = "replacement@example.org";
    await changePerson(admin, user.id, { email });
    const params = { id: user.id };
    const link =
      proof === "invitation"
        ? invitation
        : proof === "replacement invitation"
          ? await admin.ok(userRoutes.invite, { params })
          : proof === "password reset"
            ? await admin.ok(userRoutes.passwordReset, { params })
            : await recoveryLink(services, email);
    const password = "a good password";
    if (proof === "invitation") {
      expect(
        (
          await server.client().call(authRoutes.completeLink, {
            body: { token: link?.url.split("#token=")[1] ?? "", password },
          })
        ).status,
      ).toBe(404);
      const id = await save({ people: [user.id] });
      await send(id);
      expect(relay.messages).toHaveLength(1);
      return;
    }
    await server.client().ok(authRoutes.completeLink, {
      body: { token: link?.url.split("#token=")[1] ?? "", password },
    });
    const id = await save({ people: [user.id] });
    await send(id);
    expect(relay.messages).toHaveLength(proof === "replacement invitation" ? 2 : 1);
    await server.client().ok(authRoutes.signIn, { body: { email, password } });
    await send(id);
    expect(relay.messages).toHaveLength(proof === "replacement invitation" ? 3 : 2);
  });

test("recipient decisions return the reserved place without telling the owner which one", async ({
  admin,
  viewer,
  reader,
  clients,
  save,
  send,
  db,
  spec,
}) => {
  const denied = (await clients.nobody.me()).user.id;
  const invited = await admin.ok(userRoutes.create, {
    body: { email: "pending@example.org", name: "Pending" },
  });
  const count = async () =>
    (await db.select().from(rateLimits)).find((r) => r.key.startsWith("outgoing-message:"))?.count;
  const used = await count();
  expect(used).toBe(1);
  for (const person of [denied, invited.user.id, reader]) {
    const id = await save({ people: [person] });
    if (person === reader)
      await viewer.ok(routes.change, { params: { id }, body: { action: "leave", revision: 1 } });
    await send(id);
    const list = await admin.ok(routes.list, { query: {} });
    expect(list.subscriptions.find((s) => s.id === id)).toMatchObject({
      result: "0 of 1 sent.",
      paused: null,
    });
    expect((await admin.ok(routes.status, {})).failed).toEqual([]);
    expect((await admin.ok(routes.options, { body: spec.item })).failure).toBeNull();
    expect(await count()).toBe(used);
  }
});

test("a saved zone awaiting its first sweep uses the setting's own timestamp", async ({
  clock,
  db,
  owner,
  save,
  services,
  jobs,
  relay,
}) => {
  clock.set(new Date("2026-03-02T09:00:50Z"));
  await save({ people: [owner], schedule: { frequency: "daily", hour: 14, minute: 31 } });
  // An installation can start with a setting saved but no matching sweep.
  await writeInstanceSettings(
    db,
    { reportTimeZone: "Asia/Kolkata" },
    { userId: owner, at: clock.now() },
  );
  clock.advance(20000);
  await dueSubscriptions(services);
  await jobs.runDue();
  expect(relay.messages).toHaveLength(2);
});

test("refuses a question when the run did not record its source access", async ({
  save,
  send,
  reader,
  relay,
}) => {
  const capture = vi.spyOn(ReportAccess.prototype, "source").mockResolvedValue(undefined);
  try {
    await send(await save({ people: [reader] }));
    expect(relay.messages).toHaveLength(1);
  } finally {
    capture.mockRestore();
  }
});

test("a failed CSV statement counts as a query fault beside a delivered answer", async ({
  admin,
  save,
  send,
  reader,
  relay,
  db,
}) => {
  const attachment = vi
    .spyOn(download, "subscriptionCsv")
    .mockRejectedValue(new Error("secret statement text"));
  try {
    await send(await save({ people: [reader], csv: true }));
    expect(relay.messages).toHaveLength(2);
    expect(relay.messages[1]).not.toContain("secret statement text");
    const [row] = (await admin.ok(routes.list, { query: {} })).subscriptions;
    expect(row?.result).toMatch(/check its data source/i);
    expect(row?.result).not.toContain("secret statement text");
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "subscription.send"));
    expect(event?.details).toMatchObject({ delivered: 1, query: 1, denied: 0 });
  } finally {
    attachment.mockRestore();
  }
});
