import {
  type Dashboard,
  EVERYONE_GROUP_ID,
  newId,
  nextOccurrence,
  REPORT_LIMITS,
  subscriptionRoutes as routes,
  runRoutes,
  type SubscriptionSpec,
} from "@novi/core";
import { type Call, ok, partOf, refuse } from "../wire.ts";
import type { FakeBrowserNovi } from "./fake.ts";

type Saved = {
  spec: SubscriptionSpec;
  ownerId: string;
  revision: number;
  paused: boolean;
  stops: Set<string>;
};
const gone = () => refuse(404, "not-found", "This subscription is unavailable.");
const limited = () => refuse(400, "invalid-request", "Choose fewer recipients or subscriptions.");
const conflict = () =>
  refuse(409, "conflict", "The subscription changed. Reload it and try again.");

/** Account, lists and subscription editing over Wire, with Everyone as the only group. */
export class FakeReports {
  ready = false;
  zone = "UTC";
  parameters = new Map<string, Dashboard["parameters"]>();
  tabs = new Map<string, Dashboard["tabs"]>();
  cardTabs = new Map<string, (string | null)[]>();
  rows = new Map<string, Saved>();
  tokens = new Map<string, { id: string; userId: string }>();
  sizes: number[] = [];
  add(ownerId: string, spec: SubscriptionSpec) {
    const id = newId();
    this.rows.set(id, {
      ownerId,
      spec: structuredClone(spec),
      revision: 1,
      paused: false,
      stops: new Set(),
    });
    return id;
  }
  answer(api: FakeBrowserNovi, { method, path, body = {}, query }: Call) {
    const who = api.signedIn;
    const person = who ? api.people.get(who) : null;
    const eligible = (s: Saved, id: string) =>
      s.spec.people.includes(id) || s.spec.groups.includes(EVERYONE_GROUP_ID);
    if (path === "/api/v1/unsubscribe") {
      const link = this.tokens.get(String(body.token));
      const row = link && this.rows.get(link.id);
      if (
        !row ||
        !link ||
        !eligible(row, link.userId) ||
        !api.people.has(link.userId) ||
        (body.undo && link.userId !== who)
      )
        return gone();
      if (body.undo) row.stops.delete(link.userId);
      else row.stops.add(link.userId);
      return ok({ name: row.spec.item.kind, canUndo: who === link.userId });
    }
    if (!person || !who) return refuse(401, "unauthenticated", "Sign in.");
    const level = (id: string) => {
      const thing = api.things.get(id);
      return thing && !thing.archived ? api.level(who, thing.collectionId) : "none";
    };
    const manage = (row: Saved) => row.ownerId === who || person.isAdmin;
    const nameable = (id: string) => api.people.has(id) && (person.isAdmin || id === who);
    const groups = [{ id: EVERYONE_GROUP_ID, name: "Everyone" }];
    const route = path.slice("/api/v1/subscriptions".length);
    if (route === "/status") return ok({ ready: this.ready, failed: [] });
    if (route === "/preview") {
      const schedule = routes.preview.body?.parse(body);
      if (!schedule) return gone();
      return ok({
        zone: this.zone,
        nextAt: new Date(nextOccurrence(schedule, this.zone, Date.now())).toISOString(),
      });
    }
    const values = /^\/api\/v1\/dashboards\/([^/]+)\/parameters\/([^/]+)\/values$/.exec(path);
    if (values) {
      const id = values[1] ?? "";
      if (level(id) === "none") return gone();
      const filters = this.parameters.get(id) ?? [];
      const filter = filters.find((p) => p.id === values[2]);
      if (!filter) return refuse(404, "not-found", "This dashboard has no such filter.");
      const request = runRoutes.parameterValues.body?.parse(body);
      const unknown = Object.keys(request?.parameters ?? {}).find(
        (key) => !filters.some((p) => p.id === key),
      );
      if (unknown !== undefined)
        return refuse(400, "invalid-request", `This dashboard has no filter "${unknown}".`);
      return ok({
        values:
          filter.values?.source === "list"
            ? filter.values.options
            : filter.values
              ? [{ value: "North" }, { value: "South" }]
              : [],
        truncated: false,
        timedOut: false,
        someFailed: false,
      });
    }
    if (route === "/options") {
      const access = level(String(body.id));
      if (access === "none") return gone();
      return ok({
        channels: this.ready ? [{ name: "Test", id: "test" }] : [],
        zone: this.zone,
        failure: null,
        others: access === "edit" && this.ready,
      });
    }
    if (route === "/choices") {
      const search = routes.choices.body?.parse(body);
      if (!search || level(search.item.id) !== "edit")
        return refuse(403, "forbidden", "Editing requires permission.");
      const names =
        search.type === "people"
          ? [...api.people.values()]
              .filter((p) => nameable(p.id))
              .map(({ name, id }) => ({ name, id }))
          : groups;
      const q = new URLSearchParams({ limit: String(search.limit ?? 20) });
      if (search.cursor) q.set("cursor", search.cursor);
      const part = partOf(
        names.filter((n) => n.name.toLowerCase().startsWith(search.q.toLowerCase())),
        q,
        search.type + search.q,
      );
      return part ? ok(part) : gone();
    }
    if (method === "GET" && (!route || route === "/all")) {
      const all = route === "/all";
      if (all && !person.isAdmin)
        return refuse(403, "forbidden", "You cannot manage subscriptions.");
      const summaries = [...this.rows].flatMap(([id, s]) => {
        const { ownerId, spec, revision, paused, stops } = s;
        const owner = api.people.get(ownerId);
        const manager = all || ownerId === who;
        const member = eligible(s, who);
        const visible = level(spec.item.id) !== "none";
        if (!owner || (!manager && (!member || !visible))) return [];
        return [
          {
            id,
            revision,
            item: spec.item,
            name: visible ? api.things.get(spec.item.id)?.name : "Unavailable item",
            owner: { id: owner.id, name: owner.name },
            schedule: spec.schedule,
            recipients: manager ? [...api.people.keys()].filter((id) => eligible(s, id)).length : 1,
            lastAt: null,
            result: null,
            paused: paused ? "Paused" : null,
            canResume: paused,
            running: false,
            manage: manager,
            receiving: member && !stops.has(who),
            stopped: member && stops.has(who),
            editable: manager && visible,
            ready: this.ready,
          },
        ];
      });
      const page = partOf(summaries, query, route, { sizes: this.sizes });
      return page ? ok({ subscriptions: page.items, nextCursor: page.nextCursor }) : gone();
    }
    if (method === "POST" && !route) {
      const save = routes.save.body?.parse(body);
      if (!save || !this.ready) return gone();
      const { spec, edit } = save;
      const before = edit && this.rows.get(edit.id);
      if (
        edit &&
        (!before ||
          !manage(before) ||
          before.spec.item.id !== spec.item.id ||
          before.spec.item.kind !== spec.item.kind)
      )
        return gone();
      if (edit && before?.revision !== edit.revision) return conflict();
      const access = level(spec.item.id);
      if (access === "none" || api.things.get(spec.item.id)?.type !== spec.item.kind) return gone();
      if (
        access !== "edit" &&
        (spec.groups.length || spec.people.some((id) => id !== (before?.ownerId ?? who)))
      )
        return refuse(403, "forbidden", "You need edit access to subscribe other people.");
      const dashboard = spec.item.kind === "dashboard";
      const filters = dashboard ? (this.parameters.get(spec.item.id) ?? []) : [];
      const tabs = dashboard ? (this.tabs.get(spec.item.id) ?? []) : [];
      if (Object.keys(spec.parameters).some((id) => !filters.some((p) => p.id === id)))
        return refuse(
          400,
          "invalid-request",
          "The filters changed. Reopen the item to choose them again.",
        );
      if (
        (dashboard && spec.csv) ||
        (tabs.length ? !tabs.some((tab) => tab.id === spec.tabId) : spec.tabId !== null)
      )
        return refuse(400, "invalid-request", "Choose a valid tab and attachment.");
      if (
        dashboard &&
        (this.cardTabs.get(spec.item.id) ?? []).filter((tab) => tab === spec.tabId).length >
          REPORT_LIMITS.cards
      )
        return refuse(400, "invalid-request", "Choose a smaller dashboard tab.");
      if (
        !edit &&
        [...this.rows.values()].filter((r) => r.ownerId === who).length >=
          REPORT_LIMITS.subscriptions
      )
        return limited();
      if (
        new Set(spec.people).size !== spec.people.length ||
        new Set(spec.groups).size !== spec.groups.length ||
        spec.people.some((id) => !nameable(id)) ||
        spec.groups.some((id) => id !== EVERYONE_GROUP_ID) ||
        (!spec.people.length && !spec.groups.length) ||
        spec.channel !== "test" ||
        (spec.groups.length && api.people.size > REPORT_LIMITS.recipients)
      )
        return limited();
      if (before && edit) {
        before.spec = spec;
        before.revision++;
        return ok({ id: edit.id });
      }
      return ok({ id: this.add(who, spec) });
    }
    const [, id, action] = route.split("/");
    const row = id && this.rows.get(id);
    if (!id || !row) return gone();
    if (action === "edit" && manage(row) && level(row.spec.item.id) !== "none") {
      const people = [...api.people.values()]
        .filter((p) => nameable(p.id) && row.spec.people.includes(p.id))
        .map(({ id, name }) => ({ id, name }));
      return ok({
        spec: row.spec,
        revision: row.revision,
        people,
        groups: groups.filter((g) => row.spec.groups.includes(g.id)),
      });
    }
    if (action === "change") {
      const personal = body.action === "leave" || body.action === "join";
      if (personal ? !eligible(row, who) : !manage(row)) return gone();
      if (body.revision !== row.revision) return conflict();
      if (body.action === "leave") row.stops.add(who);
      else if (body.action === "join") row.stops.delete(who);
      else if (body.action === "stop") this.rows.delete(id);
      else if (body.action === "send") {
        if (row.paused || !this.ready) return conflict();
      } else {
        row.paused = body.action === "pause";
        row.revision++;
      }
      return ok({ ok: true });
    }
    return gone();
  }
}
