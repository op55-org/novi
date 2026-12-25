import { isDeepStrictEqual } from "node:util";
import {
  type Dashboard,
  EVERYONE_GROUP_ID,
  type NativeQuery,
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
  /** The next time promised, in milliseconds. One that has passed is due until a sending starts. */
  nextAt: number;
  stops: Set<string>;
  /** Whether a sending is in progress; `finish` ends it. */
  running: boolean;
  /** The revision the last sending started from. */
  startedFrom: number;
  failures: number;
  /** What Admin is told of the last sending, and what its owner is. */
  result: string | null;
  ownerResult: string | null;
  lastAt: string | null;
};
/** What an item holds that a subscription chooses from. */
type Held = Pick<Dashboard, "parameters" | "tabs" | "cards"> & { tags: NativeQuery["tags"] };
const gone = () => refuse(404, "not-found", "This subscription is unavailable.");
const limited = () => refuse(400, "invalid-request", "Choose fewer recipients or subscriptions.");
const conflict = (
  message = "The subscription changed. Reload it and try again.",
  details?: Record<string, unknown>,
) => refuse(409, "conflict", message, details);
const notReady = () =>
  refuse(400, "invalid-request", "Ask an administrator to set up and test delivery in Admin.");

/** Account, lists and subscription editing over Wire, with Everyone as the only group. */
export class FakeReports {
  #api: FakeBrowserNovi;
  constructor(api: FakeBrowserNovi) {
    this.#api = api;
  }
  ready = false;
  zone = "UTC";
  #items = new Map<string, Held>();
  rows = new Map<string, Saved>();
  tokens = new Map<string, { id: string; userId: string }>();
  sizes: number[] = [];
  /**
   * When each person sent by hand, in milliseconds, by the person's id: those
   * of one hour, which begins with the first of them, as the server counts.
   */
  byHand = new Map<string, number[]>();
  /** The one copy of what an item holds: the page and the editor read it, and saving is judged by it. */
  item(id: string): Held {
    let held = this.#items.get(id);
    if (!held) {
      held = { parameters: [], tabs: [], cards: [], tags: [] };
      this.#items.set(id, held);
    }
    return held;
  }
  #next(schedule: SubscriptionSpec["schedule"], now = Date.now()) {
    return nextOccurrence(schedule, this.zone, now);
  }
  /** What saving a schedule at `now` leads to: a preview says it, and a save is held to it. */
  #foreseen(row: Saved | null, schedule: SubscriptionSpec["schedule"], now: number) {
    const passed = !!row && row.nextAt <= now;
    const kept = row && !passed && isDeepStrictEqual(schedule, row.spec.schedule);
    return {
      zone: this.zone,
      nextAt: new Date(kept ? row.nextAt : this.#next(schedule, now)).toISOString(),
      due: passed && !row.running && !this.#pauseReason(row),
    };
  }
  add(ownerId: string, spec: SubscriptionSpec) {
    const id = newId();
    this.rows.set(id, {
      ownerId,
      spec: structuredClone(spec),
      revision: 1,
      paused: false,
      nextAt: this.#next(spec.schedule),
      stops: new Set(),
      running: false,
      startedFrom: 1,
      failures: 0,
      result: null,
      ownerResult: null,
      lastAt: null,
    });
    return id;
  }
  #pauseReason({ paused, failures, spec }: Saved) {
    if (paused)
      return failures >= REPORT_LIMITS.failures ? "Paused after five failed sendings." : "Paused";
    return (this.#api.things.get(spec.item.id)?.archived ?? true)
      ? "Paused because the item is in the trash."
      : null;
  }
  #start(row: Saved, revision: number) {
    row.running = true;
    row.startedFrom = revision;
  }
  /**
   * Ends a sending as the server records it: five in a row that reached
   * nobody pause it. One that an edit or a pause overtook says nothing of
   * the next, so it leaves the count as it was.
   */
  finish(id: string, result = "Sent", { ownerResult = result, failed = false } = {}) {
    const row = this.rows.get(id);
    if (!row?.running) throw new Error("No sending is in progress.");
    row.running = false;
    Object.assign(row, { result, ownerResult, lastAt: new Date().toISOString() });
    if (row.revision !== row.startedFrom || this.#pauseReason(row)) return;
    row.failures = failed ? row.failures + 1 : 0;
    if (row.failures >= REPORT_LIMITS.failures) {
      row.paused = true;
      row.revision++;
    }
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
    const failing = [...this.rows.values()].filter((r) => r.ownerId === who && r.failures > 0);
    if (route === "/status")
      return ok({ ready: this.ready, failed: failing.map((r) => r.spec.item) });
    if (route === "/preview") {
      const asked = routes.preview.body?.parse(body);
      if (!asked) return gone();
      const row = asked.edit === null ? null : this.rows.get(asked.edit);
      if (row === undefined || (row && !manage(row))) return gone();
      return ok(this.#foreseen(row, asked.schedule, Date.now()));
    }
    const values = /^\/api\/v1\/dashboards\/([^/]+)\/parameters\/([^/]+)\/values$/.exec(path);
    if (values) {
      const id = values[1] ?? "";
      if (level(id) === "none") return gone();
      const filters = this.item(id).parameters;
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
        failure: failing.find((r) => r.spec.item.id === body.id)?.ownerResult ?? null,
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
        const { ownerId, spec, revision, stops, running } = s;
        const owner = api.people.get(ownerId);
        const manager = all || ownerId === who;
        const member = eligible(s, who);
        const thing = api.things.get(spec.item.id);
        const visible = level(spec.item.id) !== "none";
        const tab = this.item(spec.item.id).tabs.find((t) => t.id === spec.tabId);
        if (!owner || (!manager && (!member || !visible))) return [];
        return [
          {
            id,
            revision,
            item: spec.item,
            name: visible ? thing?.name : "Unavailable item",
            tab: visible ? (tab?.name ?? null) : null,
            owner: { id: owner.id, name: owner.name },
            schedule: spec.schedule,
            recipients: manager ? [...api.people.keys()].filter((id) => eligible(s, id)).length : 1,
            // A recipient is told of their own copy only, which this fake sends to nobody.
            lastAt: manager ? s.lastAt : null,
            result: manager ? (all ? s.result : s.ownerResult) : null,
            paused: this.#pauseReason(s),
            canResume: s.paused,
            running,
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
      if (!save) return gone();
      const { spec, edit, expected } = save;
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
      const held = this.item(spec.item.id);
      const filters = dashboard
        ? held.parameters.map((p) => p.id)
        : held.tags.map((tag) => tag.name);
      const tabs = dashboard ? held.tabs : [];
      if (Object.keys(spec.parameters).some((id) => !filters.includes(id)))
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
        held.cards.filter((card) => card.tabId === spec.tabId).length > REPORT_LIMITS.cards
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
        (spec.groups.length && api.people.size > REPORT_LIMITS.recipients)
      )
        return limited();
      if (!this.ready || spec.channel !== "test") return notReady();
      const now = Date.now();
      const foreseen = this.#foreseen(before ?? null, spec.schedule, now);
      if (
        foreseen.due !== expected.due ||
        Date.parse(foreseen.nextAt) !== Date.parse(expected.nextAt)
      )
        return conflict("The next delivery changed. Check it and save again.", foreseen);
      if (before && edit) {
        // What is due under the old schedule goes first, as saved now.
        if (!isDeepStrictEqual(spec.schedule, before.spec.schedule)) {
          if (foreseen.due) this.#start(before, edit.revision + 1);
          before.nextAt = this.#next(spec.schedule, now);
        }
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
        if (!this.ready) return notReady();
        const reason = this.#pauseReason(row);
        if (reason || row.running)
          return conflict(reason ?? "This subscription is already sending.");
        const now = Date.now();
        const sent = this.byHand.get(who) ?? [];
        const left = (sent[0] ?? now) + 3_600_000 - now;
        const hour = left > 0 ? sent : [];
        const max = REPORT_LIMITS.byHandPerHour;
        if (hour.length >= max) {
          const retryAfterSeconds = Math.max(1, Math.ceil(left / 1000));
          const minutes = Math.ceil(retryAfterSeconds / 60);
          return refuse(
            429,
            "rate-limited",
            `You can send ${max} reports an hour with Send now. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`,
            { retryAfterSeconds },
          );
        }
        this.byHand.set(who, [...hour, now]);
        this.#start(row, row.revision);
      } else {
        const pause = body.action === "pause";
        // Times passed while it was paused were promised to nobody.
        if (pause ? row.nextAt <= Date.now() : row.paused)
          row.nextAt = this.#next(row.spec.schedule);
        row.paused = pause;
        row.failures = 0;
        row.revision++;
      }
      return ok({ ok: true });
    }
    return gone();
  }
}
