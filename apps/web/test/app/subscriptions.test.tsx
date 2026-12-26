import {
  newId,
  type Parameter,
  REPORT_LIMITS,
  ROOT_COLLECTION_ID,
  subscriptionRoutes as routes,
  type SubscriptionSpec,
} from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { refuse } from "../wire.ts";
import { FakeBrowserNovi } from "./fake.ts";
import { openTab } from "./harness.tsx";

function example() {
  const api = new FakeBrowserNovi(),
    admin = api.addPerson("Ada", { isAdmin: true }),
    reader = api.addPerson("Nia");
  const item = {
    kind: "dashboard" as const,
    id: api.addThing("dashboard", "Sales", ROOT_COLLECTION_ID),
  };
  api.grantEveryone(ROOT_COLLECTION_ID, "view");
  api.reports.ready = true;
  api.signedIn = admin.id;
  const spec: SubscriptionSpec = {
    version: 1,
    item,
    channel: "test",
    people: [admin.id, reader.id],
    groups: [],
    csv: false,
    schedule: { frequency: "daily", hour: 8, minute: 0 },
    tabId: null,
    parameters: {},
  };
  const id = api.reports.add(admin.id, spec);
  const row = api.reports.rows.get(id);
  if (!row) throw new Error();
  return { api, id, admin, reader, item, spec, row, user: userEvent.setup() };
}
const areaAndZone = (): Parameter[] =>
  ["Area", "Zone"].map((name) => ({
    name,
    id: name,
    slug: name.toLowerCase(),
    type: "text",
    values: { source: "targets" },
  }));
const button = (name: string) => screen.findByRole("button", { name });
/** A button once it can be pressed: saving waits for what the preview says it leads to. */
async function ready(name: string) {
  const found = await button(name);
  await waitFor(() => expect(found.hasAttribute("disabled")).toBe(false));
  return found;
}
/** For a save that is refused before what it was expected to lead to is looked at. */
const expected = { nextAt: "2030-01-01T08:00:00.000Z", due: false };
it("a footer waits for confirmation and requires a click to stop", async () => {
  const { api, id, reader, row, user } = example();
  api.signedIn = null;
  const token = "a".repeat(43);
  api.reports.tokens.set(token, { id, userId: reader.id });
  const before = window.location.href;
  try {
    window.location.hash = token;
    openTab(api, "/unsubscribe");
    const confirm = await button("Stop receiving");
    expect(api.callsTo("POST", /unsubscribe$/)).toHaveLength(0);
    await user.click(confirm);
    expect(await screen.findByText(/stopped receiving this dashboard/)).toBeTruthy();
    expect(row.stops.has(reader.id)).toBe(true);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  } finally {
    window.history.replaceState(null, "", before);
  }
});
it("loads one part, retries a failed action and rejoins from Account", async () => {
  const { api, reader, row, user, spec, admin } = example();
  api.signedIn = reader.id;
  row.stops.add(reader.id);
  api.reports.sizes = [1];
  api.reports.add(admin.id, spec);
  openTab(api, "/account");
  await button("Receive again · Sales · Daily at 08:00 · Ada");
  expect(screen.queryAllByRole("article")).toHaveLength(1);
  await user.click(await button("Next"));
  await button("Stop receiving · Sales · Daily at 08:00 · Ada");
  await user.click(await button("Previous"));
  api.wire.interrupt("POST", /change$/, () => refuse(503, "unavailable", "Try that again."));
  await user.click(await button("Receive again · Sales · Daily at 08:00 · Ada"));
  await screen.findByText("Try that again.");
  const held = api.wire.hold("POST", /change$/);
  const receive = await button("Receive again · Sales · Daily at 08:00 · Ada");
  await user.dblClick(receive);
  await waitFor(() => expect(held.count()).toBe(1));
  held.end();
  await button("Stop receiving · Sales · Daily at 08:00 · Ada");
  expect(row.stops.has(reader.id)).toBe(false);
});
it("keeps an edit's revision through refetch and removes a deactivated choice", async () => {
  const { api, row, user, reader } = example();
  api.people.delete(reader.id);
  const tab = openTab(api, "/account");
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  await user.click(await screen.findByText("Unavailable person"));
  const dialog = within(await screen.findByRole("dialog", { name: "Edit subscription" }));
  row.revision++;
  await tab.app.queryClient().invalidateQueries({ queryKey: apiKey(routes.list) });
  await user.click(await ready("Save"));
  expect(await dialog.findByText(/subscription changed/)).toBeTruthy();
  expect(api.callsTo("POST", /subscriptions$/).at(-1)?.body).toMatchObject({
    edit: { revision: 1 },
    spec: { people: [api.signedIn] },
  });
});
it("only shows the current name search and next delivery, even after a late answer", async () => {
  const { api, user } = example();
  api.addPerson("Elena");
  api.addPerson("Erin");
  const tab = openTab(api, "/account");
  const search = api.wire.hold("POST", /choices$/);
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  const box = await screen.findByRole("searchbox");
  expect(search.count()).toBe(0);
  await user.type(box, "E");
  await waitFor(() => expect(search.count()).toBe(2));
  await user.type(box, "l");
  await waitFor(() => expect(api.callsTo("POST", /choices$/)).toHaveLength(4));
  // The previous search was abandoned, leaving only the two new requests.
  expect(search.count()).toBe(2);
  search.release(1);
  search.release();
  await screen.findByText("Elena");
  search.end();
  expect(screen.queryByText("Erin")).toBeNull();
  await screen.findByText(/Next delivery.*UTC/);
  api.reports.zone = "Asia/Tokyo";
  await tab.app.queryClient().invalidateQueries({ queryKey: apiKey(routes.preview) });
  await screen.findByText(/Next delivery.*Asia\/Tokyo/);
  await user.keyboard("{Escape}");
  expect(api.callsTo("POST", /subscriptions$/)).toHaveLength(0);
});
it("offers a fixed list by label without asking for dashboard or field values", async () => {
  const { api, user, item } = example();
  api.reports.item(item.id).parameters = [
    {
      name: "Status",
      slug: "status",
      id: "status",
      type: "text",
      values: { source: "list", options: [{ value: "Paid", label: "Paid orders" }] },
    },
  ];
  openTab(api, "/account");
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  await user.click(await button("Status"));
  await user.click(await screen.findByRole("radio", { name: "Paid orders" }));
  await user.click(await button("Apply"));
  expect(api.callsTo("POST", /\/values$/)).toHaveLength(0);
  expect(api.callsTo("GET", /\/values/)).toHaveLength(0);
});
it("says when a person who sent ten reports by hand may send again", async () => {
  const { api, user, row, admin } = example();
  api.reports.byHand.set(
    admin.id,
    Array.from({ length: REPORT_LIMITS.byHandPerHour }, () => Date.now()),
  );
  openTab(api, "/account");
  await user.click(await button("Send now · Sales · Daily at 08:00 · Ada"));
  await screen.findByText(/10 reports an hour.*Try again in 60 minutes\./);
  expect(row.running).toBe(false);
});
it("counts a person's hour from its first report by hand, as the server does", async () => {
  const { api, id, admin } = example();
  const pass = (minutes: number) => {
    const times = api.reports.byHand.get(admin.id) ?? [];
    const earlier = times.map((at) => at - minutes * 60_000);
    api.reports.byHand.set(admin.id, earlier);
  };
  const send = async () => {
    const answer = await api.fetch(`${routes.list.path}/${id}/change`, {
      method: "POST",
      body: JSON.stringify({ revision: 1, action: "send" }),
    });
    if (answer.status !== 200) return (await answer.json()).error;
    api.reports.finish(id);
    return "sent";
  };
  expect(await send()).toBe("sent");
  pass(55);
  for (let n = 1; n < REPORT_LIMITS.byHandPerHour; n++) expect(await send()).toBe("sent");
  const refused = await send();
  expect(refused.message).toMatch(/Try again in 5 minutes\.$/);
  expect(refused.details.retryAfterSeconds).toBeGreaterThan(290);
  expect(refused.details.retryAfterSeconds).toBeLessThanOrEqual(300);
  // The hour is over for all ten together.
  pass(6);
  expect([await send(), await send()]).toEqual(["sent", "sent"]);
});
it("saves what it showed, and asks again when a report came due meanwhile", async () => {
  const { api, user, row } = example();
  row.nextAt = Date.now() + 60_000;
  openTab(api, "/account");
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  await user.click(await screen.findByRole("combobox", { name: "Repeat" }));
  await user.click(await screen.findByRole("option", { name: "Hourly" }));
  await screen.findByText(/^Next delivery .*UTC/);
  await ready("Save");
  const before = structuredClone({ spec: row.spec, revision: row.revision });
  // Due before the page asks again: the save is the first to hear of it.
  row.nextAt = Date.now() - 1000;
  const held = api.wire.hold("POST", /preview$/);
  await user.click(await ready("Save"));
  await screen.findByText("The next delivery changed. Check it and save again.");
  await screen.findByText(/A report is due now and goes with the saved changes\. Next delivery/);
  expect({ spec: row.spec, revision: row.revision }).toEqual(before);
  expect(row.running).toBe(false);
  await user.click(await ready("Save"));
  await waitFor(() => expect(row.revision).toBe(2));
  expect(row).toMatchObject({
    running: true,
    startedFrom: 2,
    spec: { schedule: { frequency: "hourly" } },
  });
  const asked = api.callsTo("POST", /subscriptions$/).map((call) => call.body);
  expect(asked).toMatchObject([{ expected: { due: false } }, { expected: { due: true } }]);
  held.end();
});
it("saves only once it can say what saving leads to", async () => {
  const { api, user, row } = example();
  const held = api.wire.hold("POST", /preview$/);
  openTab(api, "/account");
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  await screen.findByText(/Checking next delivery/);
  expect((await button("Save")).hasAttribute("disabled")).toBe(true);
  held.end();
  await screen.findByText(/Next delivery .*UTC/);
  await user.click(await ready("Save"));
  await waitFor(() => expect(row.revision).toBe(2));
});
it("says that a report which is due goes with the saved changes, whatever the schedule becomes", async () => {
  const { api, user, row, id } = example();
  const due = /A report is due now and goes with the saved changes\. Next delivery .*UTC/;
  row.nextAt = Date.now() - 5000;
  const tab = openTab(api, "/account");
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  await screen.findByText(due);
  await user.click(screen.getByRole("combobox", { name: "Repeat" }));
  await user.click(await screen.findByRole("option", { name: "Hourly" }));
  await screen.findByText(due);
  await waitFor(() =>
    expect(api.callsTo("POST", /preview$/).at(-1)?.body).toMatchObject({
      schedule: { frequency: "hourly" },
      edit: id,
    }),
  );
  // Sent meanwhile, it is due no more.
  row.nextAt = Date.now() + 60_000;
  await tab.app.queryClient().invalidateQueries({ queryKey: apiKey(routes.preview) });
  await waitFor(() => expect(screen.queryByText(/due now/)).toBeNull());
  expect(screen.getByText(/Next delivery .*UTC/)).toBeTruthy();
});
it("offers dashboard choices using only the other filters still available when editing", async () => {
  const { api, user, item, row } = example();
  api.reports.item(item.id).parameters = areaAndZone();
  row.spec.parameters = { Area: "South", Zone: "North", Plan: "Free" };
  openTab(api, "/account");
  await user.click(await button("Edit · Sales · Daily at 08:00 · Ada"));
  await screen.findByText(/Unavailable filter.*Plan.*Free/);
  await user.click(await screen.findByRole("button", { name: /Area/ }));
  await waitFor(() => expect(api.callsTo("POST", /parameters\/Area\/values$/)).toHaveLength(1));
  expect(api.callsTo("POST", /parameters\/Area\/values$/)[0]?.body?.parameters).toEqual({
    Zone: "North",
  });
  await screen.findByRole("radio", { name: "North" });
  expect(row.spec.parameters).toEqual({ Area: "South", Zone: "North", Plan: "Free" });
});
it("says when delivery needs setup in the item menu", async () => {
  const { api, user, item } = example();
  api.reports.ready = false;
  openTab(api, `/dashboard/${item.id}`);
  await user.click((await screen.findAllByRole("button", { name: "More" }))[0] as HTMLElement);
  expect(await screen.findByRole("menuitem", { name: /Subscribe.*set up/ })).toBeTruthy();
});

it("refuses naming another as a viewer, managing their subscription and going over the limit", async () => {
  const { api, reader, spec, id } = example();
  api.signedIn = reader.id;
  const post = async (path: string, body: unknown) =>
    api.fetch(path, { method: "POST", body: JSON.stringify(body) });
  expect((await post(routes.save.path, { edit: null, spec, expected })).status).toBe(403);
  expect(
    (await post(`${routes.list.path}/${id}/change`, { revision: 1, action: "stop" })).status,
  ).toBe(404);
  const self = { ...spec, people: [reader.id] };
  for (let index = 0; index < REPORT_LIMITS.subscriptions; index++)
    api.reports.add(reader.id, self);
  expect((await post(routes.save.path, { edit: null, spec: self, expected })).status).toBe(400);
});

it("edits the same dashboard filters in a new dialog without applying them to the dashboard", async () => {
  const { api, item, user } = example();
  api.reports.item(item.id).parameters = areaAndZone();
  openTab(api, `/dashboard/${item.id}?zone=South`);
  const [more] = await screen.findAllByRole("button", { name: "More" });
  if (!more) throw new Error();
  await user.click(more);
  await user.click(await screen.findByRole("menuitem", { name: "Subscribe" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Subscribe" }));
  await user.click(await dialog.findByRole("button", { name: "Reset filters" }));
  await user.click(await dialog.findByRole("button", { name: /Area/ }));
  await waitFor(() =>
    expect(api.callsTo("POST", /parameters\/Area\/values$/).at(-1)?.body).toMatchObject({
      parameters: { Zone: null },
    }),
  );
  await user.keyboard("{Escape}{Escape}");
  expect(api.callsTo("POST", /subscriptions$/)).toHaveLength(0);
});

it.each(["/account", "/admin/subscriptions"])(
  "names each subscription and its actions on %s",
  async (path) => {
    const { api } = example();
    openTab(api, path);
    const row = await screen.findByRole("article", { name: /Sales.*Daily at 08:00/ });
    for (const action of ["Edit", "Pause", "Stop", "Send now", "Stop receiving"])
      expect(
        within(row).getByRole("button", { name: new RegExp(`^${action} · Sales.*Daily at 08:00`) }),
      ).toBeTruthy();
  },
);
it("asks before dropping the last saved filter and can finish the edit", async () => {
  const { api, row, user } = example();
  row.spec.parameters = { plan: "Free" };
  openTab(api, "/account");
  await user.click(await screen.findByRole("button", { name: /^Edit/ }));
  await screen.findByText(/Schedule time zone.*UTC/);
  await screen.findByText(/Unavailable filter.*plan.*Free/);
  const drop = await button("Remove filter");
  await user.click(drop);
  await screen.findByText(/may include more rows/);
  await user.keyboard("{Escape}");
  expect(row.spec.parameters).toEqual({ plan: "Free" });
  await user.click(await button("Remove filter"));
  await user.click(await button("Remove and continue"));
  await user.click(await ready("Save"));
  await waitFor(() => expect(row.spec.parameters).toEqual({}));
  expect(row.revision).toBe(2);
});
it.each([true, false])(
  "replaces a missing tab when the dashboard has tabs is %s",
  async (hasTabs) => {
    const { api, row, item, user } = example();
    row.spec.tabId = newId();
    const west = newId();
    if (hasTabs) api.reports.item(item.id).tabs = [{ id: west, name: "West" }];
    openTab(api, "/account");
    await user.click(await screen.findByRole("button", { name: /^Edit/ }));
    await screen.findByText(/Unavailable tab/);
    if (hasTabs) {
      await user.click(await screen.findByRole("combobox", { name: "Dashboard tab" }));
      await user.click(await screen.findByRole("option", { name: "West" }));
    } else await user.click(await button("Use the dashboard"));
    await user.click(await ready("Save"));
    await waitFor(() => expect(row.spec.tabId).toBe(hasTabs ? west : null));
  },
);
it("refuses unknown filters, a missing tab, a dashboard CSV and too many cards at save", async () => {
  const { api, item, spec } = example();
  const post = async (patch: Partial<SubscriptionSpec>) =>
    (
      await api.fetch(routes.save.path, {
        method: "POST",
        body: JSON.stringify({ edit: null, spec: { ...spec, ...patch }, expected }),
      })
    ).status;
  for (const change of [{ parameters: { removed: "Free" } }, { tabId: newId() }, { csv: true }])
    expect(await post(change)).toBe(400);
  api.reports.item(item.id).cards = Array.from({ length: REPORT_LIMITS.cards + 1 }, (_, y) => ({
    id: newId(),
    kind: "text" as const,
    tabId: null,
    x: 0,
    y,
    w: 4,
    h: 1,
    text: "Note",
  }));
  expect(await post({})).toBe(400);
});
it("asks an administrator again for a channel's password the server cannot read", async () => {
  const { api, user } = example();
  api.channels = [
    {
      id: "test",
      name: "Test",
      form: {
        sections: [
          {
            controls: [
              { key: "host", kind: "text", label: "Host", required: true },
              { key: "password", kind: "secret", label: "Password" },
            ],
          },
        ],
      },
      revision: 1,
      value: { host: "relay.example.com" },
      secrets: { password: { set: true, lost: true } },
      resetOn: ["host"],
      ready: false,
    },
  ];
  openTab(api, "/admin/subscriptions");
  await screen.findByText("Novi cannot read the saved value with its secret key. Enter it again.");
  await user.click(await button("Send a test"));
  expect(await screen.findByText("Enter Password again, or remove it.")).toBeTruthy();
  expect(api.callsTo("POST", /channels/)).toHaveLength(0);
});

it.each(["/account", "/admin/subscriptions"])(
  "tells two tabs of one dashboard apart on %s, down to what is stopped",
  async (path) => {
    const { api, admin, row, item, spec, user } = example();
    const [east, west] = [newId(), newId()];
    api.reports.item(item.id).tabs = [
      { id: east, name: "East" },
      { id: west, name: "West" },
    ];
    row.spec.tabId = east;
    api.reports.add(admin.id, { ...spec, tabId: west });
    openTab(api, path);
    for (const tab of ["East", "West"]) {
      const article = await screen.findByRole("article", {
        name: `Sales — ${tab} · Daily at 08:00 · Ada`,
      });
      expect(within(article).getByText(`Sales — ${tab}`)).toBeTruthy();
      for (const action of ["Edit", "Pause", "Stop", "Send now", "Stop receiving"])
        within(article).getByRole("button", {
          name: `${action} · Sales — ${tab} · Daily at 08:00 · Ada`,
        });
    }
    await user.click(await button("Stop · Sales — West · Daily at 08:00 · Ada"));
    await screen.findByRole("alertdialog", { name: "Stop “Sales — West”?" });
  },
);

/** Opens the editor of a subscription saved with Plan = Free and Region = North. */
async function narrowed() {
  const world = example();
  const { api, row, item, user } = world;
  api.reports.item(item.id).parameters = ["Plan", "Region"].map((name) => ({
    id: name.toLowerCase(),
    name,
    slug: name.toLowerCase(),
    type: "text",
  }));
  row.spec.parameters = { plan: "Free", region: "North" };
  openTab(api, "/account");
  await user.click(await screen.findByRole("button", { name: /^Edit/ }));
  await screen.findByRole("button", { name: /Plan.*Free/ });
  return world;
}

it("asks once, on saving, before saved filters are reset to nothing", async () => {
  const { api, row, user } = await narrowed();
  await user.click(await button("Reset filters"));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await user.click(await ready("Save"));
  const asked = within(await screen.findByRole("alertdialog"));
  asked.getByText(/Plan and Region/);
  asked.getByText(/may include more rows/);
  // Changing one's mind leaves the draft and the subscription as they were.
  await user.click(asked.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(row).toMatchObject({ revision: 1, spec: { parameters: { plan: "Free" } } });
  expect(api.callsTo("POST", /subscriptions$/)).toHaveLength(0);

  api.wire.interrupt("POST", /subscriptions$/, () => refuse(503, "unavailable", "Try that again."));
  await user.click(await ready("Save"));
  await user.click(await button("Save without them"));
  await screen.findByText("Try that again.");
  // It was answered: saving again after a failure does not ask again.
  await user.click(await ready("Save"));
  await waitFor(() => expect(row.revision).toBe(2));
  expect(row.spec.parameters).toEqual({ plan: null, region: null });
});

it("asks nothing where a filter keeps a value, or had none when it was saved", async () => {
  const { api, item, row, user } = await narrowed();
  await user.keyboard("{Escape}");
  const { parameters } = api.reports.item(item.id);
  api.reports.item(item.id).parameters = parameters.map((p) =>
    p.id === "plan" ? { ...p, default: "Paid" } : p,
  );
  row.spec.parameters = { plan: "Free", region: null };
  await user.click(await screen.findByRole("button", { name: /^Edit/ }));
  await screen.findByRole("button", { name: /Plan.*Free/ });
  await user.click(await button("Reset filters"));
  await user.click(await ready("Save"));
  await waitFor(() => expect(row.revision).toBe(2));
  expect(row.spec.parameters).toEqual({ plan: "Paid", region: null });
});

it("shows a sending in progress, then what became of it, in the item's menu too", async () => {
  const { api, id, item, row, user } = example();
  const tab = openTab(api, "/account");
  await user.click(await button("Send now · Sales · Daily at 08:00 · Ada"));
  await screen.findByText("Sending…");
  const send = async () =>
    (
      await api.fetch(`${routes.list.path}/${id}/change`, {
        method: "POST",
        body: JSON.stringify({ revision: 1, action: "send" }),
      })
    ).status;
  expect(await send()).toBe(409);
  const words = "Not sent. This report has more than 100 recipients. Choose a smaller group.";
  api.reports.finish(id, words, { failed: true });
  await tab.app.queryClient().invalidateQueries({ queryKey: apiKey(routes.list) });
  await screen.findByText(new RegExp(words));
  await user.click(await screen.findByRole("button", { name: /^Edit/ }));
  await screen.findByRole("alert");
  await user.keyboard("{Escape}");
  tab.view.unmount();
  // An edit overtakes a sending, whose end then says nothing of the next one.
  expect(await send()).toBe(200);
  row.revision++;
  api.reports.finish(id, words, { failed: true });
  expect(row).toMatchObject({ failures: 1, paused: false });
  row.revision = 1;
  for (let n = 1; n < REPORT_LIMITS.failures; n++) {
    expect(await send()).toBe(200);
    api.reports.finish(id, words, { failed: true });
  }
  expect(row).toMatchObject({ paused: true, revision: 2 });
  expect(await send()).toBe(409);
  openTab(api, `/dashboard/${item.id}`);
  await user.click((await screen.findAllByRole("button", { name: "More" }))[0] as HTMLElement);
  await screen.findByRole("menuitem", { name: /Subscribe.*Needs attention/ });
});
