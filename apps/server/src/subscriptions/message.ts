import { fileURLToPath } from "node:url";
import {
  NoviError,
  newId,
  type Parameter,
  REPORT_LIMITS,
  type ResultSet,
  type SubscriptionSpec,
  tagParameter,
  type Visualization,
} from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawPicture,
  drawsAsPicture,
  drawVisualization,
  escapeText,
  gridModelOptions,
  noticeTexts,
  pivotModelOptions,
  toHercegTable,
  upgradeSettings,
  type VisualizationRegistry,
} from "@novi/viz";
import { Resvg } from "@resvg/resvg-js";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import { accessFor } from "../access/checker.ts";
import { reportSubject } from "../access/subscriptions.ts";
import type { Message } from "../channels/registry.ts";
import { getDashboard } from "../content/dashboards.ts";
import { getQuestion } from "../content/questions.ts";
import type { UserSubject } from "../identity/subject.ts";
import { subscriptionCsv } from "../pipeline/download.ts";
import { wiringOf } from "../pipeline/operations.ts";
import { type RunEnvironment, type RunSpec, runHeld } from "../pipeline/run.ts";
import { QueryScope } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";
import { tooManyCards } from "./items.ts";

const fontFiles = ["latin", "latin-ext"].map((part) =>
  fileURLToPath(
    new URL(`../../fonts/atkinson-hyperlegible-next-${part}-wght-normal.ttf`, import.meta.url),
  ),
);
const paragraph = (s: string) => `<p>${escapeText(s)}</p>`;
const link = (url: string, text: string) =>
  `<a style="color:#0b5c66" href="${escapeText(url)}">${escapeText(text)}</a>`;

/** The same static picture and grid cells that the app writes, with local fonts only. */
export async function answerPart(
  registry: VisualizationRegistry,
  title: string,
  result: ResultSet,
  choice: Visualization,
) {
  if (!result.rowCount) return { text: "No rows match.", html: paragraph("No rows match.") };
  const context = {
    theme: "light" as const,
    locale: "en-US",
    width: 640,
    height: 360,
    timeZone: result.timeZone,
    mode: "static" as const,
  };
  const drawn = await drawVisualization(registry, result, choice, context);
  const { drawing, type } = drawn;
  if (drawsAsPicture(drawing)) {
    const impl = await registry.load(type);
    const picture = drawPicture(
      impl,
      type,
      result,
      upgradeSettings(impl, choice.settings, choice.version),
      { ...context, title },
      drawn.stats,
    );
    const font = "Atkinson Hyperlegible Next";
    const content = new Resvg(picture.svg, {
      font: { fontFiles, loadSystemFonts: false, defaultFontFamily: font, sansSerifFamily: font },
      logLevel: "off",
    })
      .render()
      .asPng();
    const cid = `${newId()}@novi.invalid`;
    const text = [
      drawing.kind === "tile" ? "" : `${result.rowCount} rows. Open in Novi to see the chart.`,
      picture.description,
    ]
      .filter(Boolean)
      .join("\n");
    return {
      text,
      html: `<img src="cid:${cid}" alt="${escapeText([title, text].join(" "))}" width="560" style="display:block;width:100%;height:auto">`,
      file: { cid, filename: "chart.png", contentType: "image/png", content },
    };
  }
  if (drawing.kind !== "grid" && drawing.kind !== "pivot")
    throw new NoviError("unsupported", "Open in Novi to see this visualization.");
  const table = toHercegTable(result);
  const model =
    drawing.kind === "grid"
      ? createGridModel(gridModelOptions(drawing, table))
      : createPivotGridModel(pivotModelOptions(drawing, table));
  try {
    const lines = [model.columnLayout.map((c) => c.title)];
    const shown = Math.min(model.rowCount, REPORT_LIMITS.tableRows);
    for (let row = 0; row < shown; row++)
      lines.push(model.columnLayout.map((_, i) => model.cellAt(row, i).text));
    const cells = lines
      .map((line, i) => {
        const tag = i ? "td" : "th";
        return `<tr>${line.map((t) => `<${tag} style="padding:6px;text-align:left;border-bottom:1px solid #d8dfde;overflow-wrap:anywhere">${escapeText(t)}</${tag}>`).join("")}</tr>`;
      })
      .join("");
    const notes = noticeTexts(drawn.notices);
    if (shown < model.rowCount) notes.unshift(`${model.rowCount - shown} more rows`);
    return {
      text: [...lines.map((l) => l.join(" | ")), ...notes].join("\n"),
      html: `<table style="border-collapse:collapse;width:100%;font-size:14px">${cells}</table>${notes.map(paragraph).join("")}`,
    };
  } finally {
    model.dispose();
  }
}

/** One recipient, one query scope. An unavailable question contributes no title. */
export async function reportMessage(
  services: Services,
  person: UserSubject,
  spec: SubscriptionSpec,
  owner: string,
  sending: string,
  id: string,
  token: string,
  now: number,
  signal: AbortSignal,
  registry = createVisualizationRegistry(builtinVisualizations()),
  attachments = new Map<string, Buffer>(),
): Promise<Message | null> {
  // Opening the item alone grants no runs. Freeze the revisions from its visible cards before reading any rows.
  const subject = reportSubject(person, sending, spec.item);
  const checker = accessFor(services, subject);
  const forQuestions = (revisions: readonly (readonly [string, number])[]): RunEnvironment => {
    const reader = reportSubject(person, sending, spec.item, revisions, spec);
    return {
      services,
      subject: reader,
      scope: new QueryScope(services.db, accessFor(services, reader)),
      now,
      signal,
    };
  };
  const files: Message["files"] = [];
  const text: string[] = [],
    html: string[] = [];
  const say = (s: string) => {
    text.push(s);
    html.push(paragraph(s));
  };
  const title = (s: string) => {
    text.push(s);
    html.push(`<h2 style="font-size:18px;margin:24px 0 8px">${escapeText(s)}</h2>`);
  };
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
        const part = await answerPart(registry, name, held.result, choice);
        if (part.file) text.push(name);
        else if (spec.item.kind === "dashboard") title(name);
        text.push(part.text);
        html.push(part.html);
        if (part.file) files.push(part.file);
        success++;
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
        if (content) files.push({ filename: "answer.csv", contentType: "text/csv", content });
        else say("The CSV exceeds 5 MB. Download the rows in Novi.");
      } catch {
        signal.throwIfAborted();
        say("The CSV could not be attached. Download the rows in Novi.");
      }
    }
  } else {
    const d = await getDashboard(services, checker, subject, spec.item.id, { remember: false });
    if (d.archived) return null;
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
        const label = c.title ?? c.url;
        if (/^(https?:|mailto:)/i.test(c.url)) {
          text.push(`${label} ${c.url}`);
          html.push(`<p>${link(c.url, label)}</p>`);
        } else say(label);
      } else if (c.kind === "heading") title(c.text);
      else say(c.text);
    }
  }
  if (!success && (attempts || !text.length)) return null;
  if (Object.keys(spec.parameters).some((id) => !parameters.some((p) => p.id === id))) return null;
  const filters = parameters.flatMap((p) => {
    const v = Object.hasOwn(spec.parameters, p.id) ? spec.parameters[p.id] : p.default;
    return v == null
      ? []
      : [
          `${p.name} ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v)}`,
        ];
  });
  if (Object.keys(spec.parameters).length)
    url.searchParams.set("~values", JSON.stringify(spec.parameters));
  const subjectLine = [name, ...filters]
    .join(" · ")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 300);
  const stop = `${services.config.site.origin}/unsubscribe#${token}`;
  const reason = `${owner} subscribed you to ${name}.`;
  const open = url.href;
  return {
    id,
    subject: subjectLine,
    files,
    unsubscribe: `${services.config.site.origin}/unsubscribe?token=${token}`,
    text: [subjectLine, ...text, `Open in Novi ${open}`, `${reason} Stop receiving ${stop}`].join(
      "\n\n",
    ),
    html: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;color:#10262b;background:white;font:16px/1.45 Arial,sans-serif"><main style="max-width:560px;margin:auto;padding:20px;overflow-wrap:anywhere"><h1 style="font-size:22px">${escapeText(subjectLine)}</h1>${html.join("")}<p>${link(open, "Open in Novi")}</p><p style="color:#51666b;font-size:13px">${escapeText(reason)} ${link(stop, "Stop receiving")}</p></main></body></html>`,
  };
}
