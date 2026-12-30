import {
  isNoviError,
  NoviError,
  type Parameter,
  REPORT_LIMITS,
  type SubscriptionSpec,
  tagParameter,
  type Visualization,
} from "@novi/core";
import { filteredNeeds, unmetNeed, valueWords } from "@novi/query";
import { accessFor } from "../access/checker.ts";
import { ReportAccess } from "../access/report.ts";
import { reportSubject } from "../access/subscriptions.ts";
import type { Sending } from "../channels/registry.ts";
import { getDashboard } from "../content/dashboards.ts";
import { getQuestion } from "../content/questions.ts";
import { momentaryFailure } from "../db/errors.ts";
import type { UserSubject } from "../identity/subject.ts";
import { subscriptionCsv } from "../pipeline/download.ts";
import { wiringOf } from "../pipeline/operations.ts";
import { type RunEnvironment, type RunSpec, runHeld } from "../pipeline/run.ts";
import { QueryScope } from "../pipeline/scope.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { tooManyCards } from "./items.ts";
import type { Answer, Pictures } from "./pictures.ts";
import { messageContent, sameLine } from "./text.ts";

/** The authorized parts of one person's report, in reading order. */
export interface Report {
  name: string;
  title: string;
  owner: string;
  open: string;
  parts: (
    | Answer
    | { kind: "heading" | "text"; text: string }
    | { kind: "link"; url: string; label: string }
    | { kind: "csv"; content: Buffer }
  )[];
}

type Fault = "definition" | "query" | "drawing";
type Reading =
  | { kind: "read"; report: Report; access: ReportAccess; faults: Set<Fault> }
  | { kind: "denied"; report: null }
  /** Nothing could be read, with every fault met on the way, whichever came first. */
  | { kind: "failed"; report: null; faults: Set<Fault> };

function reason(error: unknown): "denied" | Fault {
  if (error instanceof NoviError) {
    switch (error.code) {
      case "forbidden":
      case "not-found":
      case "unauthenticated":
        return "denied";
      case "invalid-request":
      case "invalid-query":
      case "conflict":
      case "unsupported":
        return "definition";
    }
  }
  return "query";
}

/**
 * Only fixed kinds leave a reading. Cancellation belongs to the sending as
 * a whole, and so does a passing fault of the application database, which
 * says nothing of the item or of the person: both are thrown.
 */
export async function reportMessage(
  services: Services,
  person: UserSubject,
  spec: SubscriptionSpec,
  owner: string,
  sending: string,
  now: number,
  signal: AbortSignal,
  pictures: Pictures,
  attachments = new Map<string, Buffer>(),
  budget?: Sending["budget"],
): Promise<Reading> {
  const faults = new Set<Fault>();
  const failed = (fault: Fault) => {
    faults.add(fault);
    return { kind: "failed", report: null, faults } as const;
  };
  const passOn = (error: unknown) => {
    signal.throwIfAborted();
    if (momentaryFailure(error)) throw error;
  };
  try {
    const access = new ReportAccess();
    const missing = (parameters: Parameter[]) =>
      Object.keys(spec.parameters).some((id) => !parameters.some((p) => p.id === id));
    // Opening the item alone grants no runs. Freeze the revisions from its visible cards before reading any rows.
    const subject = reportSubject(person, sending, spec.item, [], spec, access);
    const checker = accessFor(services, subject);
    const forQuestions = (revisions: readonly (readonly [string, number])[]): RunEnvironment => {
      for (const [id, revision] of revisions) access.question(id, revision);
      const reader = reportSubject(person, sending, spec.item, revisions, spec, access);
      return {
        services,
        subject: reader,
        scope: new QueryScope(services.db, accessFor(services, reader)),
        now,
        signal,
      };
    };
    const url = new URL(`/${spec.item.kind}/${spec.item.id}`, services.config.site.origin);
    if (spec.tabId) url.searchParams.set("~tab", spec.tabId);
    if (Object.keys(spec.parameters).length)
      url.searchParams.set("~values", JSON.stringify(spec.parameters));
    const fits = budget?.(url.href);
    const parts: Report["parts"] = [];
    let full = false;
    const add = (part: Report["parts"][number]) => {
      if (full) return;
      full = part.kind === "omitted" || (!!fits && !fits(part));
      parts.push(full ? { kind: "omitted" } : part);
    };
    /** Something after the part that did not fit is left out with it. */
    const leaveRest = () => {
      parts[parts.length - 1] = { kind: "omitted", rest: true };
    };
    const say = (text: string) => add({ kind: "text", text });
    const title = (text: string) => add({ kind: "heading", text });
    const zone = (await readInstanceSettings(services.db)).reportTimeZone;
    let success = 0,
      attempts = 0;
    let parameters: Parameter[] = [];
    /** The filter of the item a refusal is about: named alone, as the refusal's own words may name what it reads. */
    const filterOf = (error: unknown) =>
      isNoviError(error) && error.code === "invalid-query"
        ? parameters.find((parameter) => parameter.id === error.details?.parameterId)
        : undefined;
    const answer = async (
      env: RunEnvironment,
      name: string,
      q: string,
      choice: Visualization,
      extra: Partial<Pick<RunSpec, "wiring" | "dashboardId">> = {},
    ) => {
      attempts++;
      try {
        const held = await runHeld(env, {
          kind: "subscription",
          origin: "saved",
          source: { type: "question", questionId: q },
          values: spec.parameters,
          ...extra,
        });
        try {
          const part = held.result.rowCount
            ? await pictures.answer({
                title: name,
                result: held.result,
                choice,
                locale: "en",
              })
            : null;
          // A card and its chart may have names of their own. Both are kept, and one they share is said once.
          const own = part && "title" in part ? (part.title ?? "") : "";
          if (spec.item.kind === "dashboard" && !sameLine(own, name)) title(name);
          if (part) add(part);
          else say("No rows match.");
          success++;
        } catch {
          signal.throwIfAborted();
          faults.add("drawing");
          title(name);
          say("This picture could not be drawn. Open the question in Novi to see the answer.");
        } finally {
          held.release();
        }
      } catch (error) {
        passOn(error);
        const kind = reason(error);
        if (kind === "denied") {
          say("This question is unavailable.");
          return;
        }
        faults.add(kind);
        title(name);
        const filter = filterOf(error);
        say(
          filter
            ? `The filter “${filter.name}” could not be applied to this question, so it did not run. The dashboard's owner can mend it.`
            : "This question could not run. Open it in Novi to try again.",
        );
      }
    };
    let name: string;

    if (spec.item.kind === "question") {
      const q = await getQuestion(services, checker, subject, spec.item.id, { remember: false });
      if (q.archived || spec.tabId !== null) return failed("definition");
      name = q.name;
      parameters = q.query.type === "native" ? q.query.tags.map((tag) => tagParameter(tag)) : [];
      if (missing(parameters)) return failed("definition");
      const env = forQuestions([[q.id, q.revision]]);
      await answer(env, q.name, q.id, q.visualization);
      if (spec.csv && full) leaveRest();
      else if (success && spec.csv) {
        try {
          const content = await subscriptionCsv(env, q.id, spec.parameters, attachments);
          if (content) add({ kind: "csv", content });
          else say("The CSV exceeds 5 MB. Download the rows in Novi.");
        } catch (error) {
          passOn(error);
          const kind = reason(error);
          if (kind !== "denied") faults.add(kind);
          say("The CSV could not be attached. Download the rows in Novi.");
        }
      }
    } else {
      const d = await getDashboard(services, checker, subject, spec.item.id, { remember: false });
      if (d.archived || missing(d.parameters)) return failed("definition");
      access.dashboard = d.revision;
      const tab = d.tabs.find((t) => t.id === spec.tabId);
      if (d.tabs.length ? !tab : spec.tabId !== null) return failed("definition");
      name = tab ? `${d.name} — ${tab.name}` : d.name;

      parameters = d.parameters;
      const byId = new Map(parameters.map((p) => [p.id, p]));
      const cards = d.cards
        .filter((c) => c.tabId === spec.tabId)
        .sort((a, b) => a.y - b.y || a.x - b.x);
      if (cards.length > REPORT_LIMITS.cards) throw tooManyCards();
      const env = forQuestions(
        cards.flatMap((c) =>
          c.kind === "question" && c.question.available
            ? [[c.questionId, c.question.revision] as const]
            : [],
        ),
      );
      for (const c of cards) {
        if (full) {
          leaveRest();
          break;
        }
        signal.throwIfAborted();
        if (c.kind === "question") {
          if (!c.question.available) {
            attempts++;
            if (c.question.message || !c.questionId) faults.add("definition");
            say(c.question.message ?? "This question is unavailable.");
            continue;
          }
          const cardName = c.overrides.title ?? c.question.name;
          // Without a value its SQL needs, its run could only be refused.
          const unmet = unmetNeed(
            filteredNeeds(c.question.needs ?? [], c.wiring, parameters),
            spec.parameters,
          );
          if (unmet) {
            attempts++;
            faults.add("definition");
            title(cardName);
            say(
              unmet.filter
                ? `“${unmet.filter.name}” needs a value for this question to run.`
                : "This question needs a value nobody set here.",
            );
            continue;
          }
          await answer(
            env,
            cardName,
            c.questionId,
            c.overrides.visualization ?? c.question.visualization,
            { dashboardId: d.id, wiring: wiringOf(c.wiring, byId) },
          );
        } else if (c.kind === "link") {
          add({ kind: "link", url: c.url, label: c.title ?? c.url });
        } else if (c.kind === "heading") title(c.text);
        else say(c.text);
      }
    }
    if (!success && attempts)
      return faults.size
        ? { kind: "failed", report: null, faults }
        : { kind: "denied", report: null };
    if (!parts.length) return failed("definition");
    const filters = parameters.flatMap((p) => {
      const v = Object.hasOwn(spec.parameters, p.id) ? spec.parameters[p.id] : p.default;
      if (v == null) return [];
      const words = valueWords(p, v, zone);
      return words ? [`${p.name} ${words}`] : [];
    });

    const subjectLine = [name, ...filters].join(" · ").slice(0, 300);
    return {
      kind: "read",
      access,
      faults,
      report: messageContent({ name, title: subjectLine, owner, open: url.href, parts }),
    };
  } catch (error) {
    passOn(error);
    const kind = reason(error);
    return kind === "denied" ? { kind, report: null } : failed(kind);
  }
}
