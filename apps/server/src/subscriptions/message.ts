import {
  NoviError,
  type Parameter,
  REPORT_LIMITS,
  type SubscriptionSpec,
  tagParameter,
  type Visualization,
} from "@novi/core";
import { valueWords } from "@novi/query";
import { accessFor } from "../access/checker.ts";
import { ReportAccess } from "../access/report.ts";
import { reportSubject } from "../access/subscriptions.ts";
import { getDashboard } from "../content/dashboards.ts";
import { getQuestion } from "../content/questions.ts";
import type { UserSubject } from "../identity/subject.ts";
import { subscriptionCsv } from "../pipeline/download.ts";
import { wiringOf } from "../pipeline/operations.ts";
import { type RunEnvironment, type RunSpec, runHeld } from "../pipeline/run.ts";
import { QueryScope } from "../pipeline/scope.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { tooManyCards } from "./items.ts";
import type { Answer, Pictures } from "./pictures.ts";
import { messageContent } from "./text.ts";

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

/** One recipient, one query scope. An unavailable question contributes no title. */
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
  access = new ReportAccess(),
): Promise<Report | null> {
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
  const parts: Report["parts"] = [];
  const say = (text: string) => parts.push({ kind: "text", text });
  const title = (text: string) => parts.push({ kind: "heading", text });
  const zone = (await readInstanceSettings(services.db)).reportTimeZone;
  let success = 0,
    attempts = 0;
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
          ? await pictures.answer({ title: name, result: held.result, choice, locale: "en" })
          : null;
        if (part?.kind !== "picture" && spec.item.kind === "dashboard") title(name);
        if (part) parts.push(part);
        else say("No rows match.");
        success++;
      } catch {
        signal.throwIfAborted();
        title(name);
        say("This picture could not be drawn. Open the question in Novi to see the answer.");
      } finally {
        held.release();
      }
    } catch (error) {
      signal.throwIfAborted();
      title(name);
      say(
        error instanceof NoviError && error.code === "unsupported"
          ? error.message
          : "This question could not run. Open it in Novi to try again.",
      );
    }
  };
  let name: string, parameters: Parameter[];
  const url = new URL(`/${spec.item.kind}/${spec.item.id}`, services.config.site.origin);
  if (spec.item.kind === "question") {
    const q = await getQuestion(services, checker, subject, spec.item.id, { remember: false });
    if (q.archived) return null;
    name = q.name;
    parameters = q.query.type === "native" ? q.query.tags.map((tag) => tagParameter(tag)) : [];
    const env = forQuestions([[q.id, q.revision]]);
    await answer(env, q.name, q.id, q.visualization);
    if (success && spec.csv) {
      try {
        const content = await subscriptionCsv(env, q.id, spec.parameters, attachments);
        if (content) parts.push({ kind: "csv", content });
        else say("The CSV exceeds 5 MB. Download the rows in Novi.");
      } catch {
        signal.throwIfAborted();
        say("The CSV could not be attached. Download the rows in Novi.");
      }
    }
  } else {
    const d = await getDashboard(services, checker, subject, spec.item.id, { remember: false });
    if (d.archived) return null;
    access.dashboard = d.revision;
    const tab = d.tabs.find((t) => t.id === spec.tabId);
    if (spec.tabId && !tab) throw new NoviError("invalid-request", "The chosen tab was removed.");
    name = tab ? `${d.name} — ${tab.name}` : d.name;
    if (tab) url.searchParams.set("~tab", tab.id);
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
      signal.throwIfAborted();
      if (c.kind === "question") {
        if (!c.question.available) {
          attempts++;
          say(c.question.message ?? "This question is unavailable.");
          continue;
        }
        await answer(
          env,
          c.overrides.title ?? c.question.name,
          c.questionId,
          c.overrides.visualization ?? c.question.visualization,
          { dashboardId: d.id, wiring: wiringOf(c.wiring, byId) },
        );
      } else if (c.kind === "link") {
        parts.push({ kind: "link", url: c.url, label: c.title ?? c.url });
      } else if (c.kind === "heading") title(c.text);
      else say(c.text);
    }
  }
  if (!success && (attempts || !parts.length)) return null;
  if (Object.keys(spec.parameters).some((id) => !parameters.some((p) => p.id === id))) return null;
  const filters = parameters.flatMap((p) => {
    const v = Object.hasOwn(spec.parameters, p.id) ? spec.parameters[p.id] : p.default;
    if (v == null) return [];
    const words = valueWords(p, v, zone);
    return words ? [`${p.name} ${words}`] : [];
  });
  if (Object.keys(spec.parameters).length)
    url.searchParams.set("~values", JSON.stringify(spec.parameters));
  const subjectLine = [name, ...filters].join(" · ").slice(0, 300);
  return messageContent({ name, title: subjectLine, owner, open: url.href, parts });
}
