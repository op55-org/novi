import {
  type AgentResultKind,
  type AgentScope,
  type AgentSettings,
  type ErrorCode,
  isNoviError,
  type Json,
  listedIssues,
  NoviError,
  type Query,
  type ToolRefusal,
  textProblems,
} from "@novi/core";
import { z } from "zod";
import { type AccessChecker, accessFor } from "../access/checker.ts";
import { momentaryFailure } from "../db/errors.ts";
import { callingTool, type Invocation } from "../identity/invocation.ts";
import type { UserSubject } from "../identity/subject.ts";
import { inOwnWords, isInOwnWords } from "../pipeline/words.ts";
import { audit } from "../services/audit.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";
import {
  ANSWER_BYTES_PER_CALL,
  ROW_BYTES_PER_CALL,
  type RowAllowance,
  WHOLE_BYTES_PER_CALL,
} from "./answers.ts";
import { BudgetSpent, firstRefusal, NO_USAGE, takeCall, type Usage } from "./budgets.ts";
import { unclassified, type Withheld, withhold } from "./disclosure.ts";

/**
 * The tools agents call, as a registry: an instance passed in `Services`,
 * which the MCP endpoint serves and the assistant inside the app will call
 * in a loop the server runs. A tool is its own file and one registration
 * (`builtinTools()`); it declares its name, its words for a model, its
 * input and output schemas, the scope it needs, and whether its results
 * hold rows. Shared code reads those, never a tool's name.
 *
 * A handler is called with the acting agent and its parsed input, never
 * with an HTTP request. Everything a handler does goes through the
 * server's services and the access checker it is given, which decides for
 * the agent as for its person and then narrows by what the person allowed:
 * no handler tests a scope, a role, or a limit.
 */

/** A part of a tool's name: lower-case words joined by underscores. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** What a tool's handler is given for one call. */
export interface ToolContext {
  services: Services;
  /** The person, with the agent's invocation for this call. */
  subject: UserSubject & { invocation: Invocation };
  /** Who acts, for audit events: the subject, and the request it came with. */
  actor: Actor & { subject: UserSubject };
  /** Decides everything for this call: the person's access narrowed by the invocation. */
  checker: AccessChecker;
  /** Aborted when the client cancels or goes away, or the server stops. */
  signal: AbortSignal;
  /** What results may hold for this caller. */
  results: AgentResultKind;
  /** The most rows the call's answer holds. */
  rowsPerCall: number;
  /** What is left of the rows and their bytes: `runForCall` takes from it what each read gives. */
  allowance: RowAllowance;
  /**
   * What the call may answer with, for a tool that gives a part where the
   * whole does not fit: the most bytes, and what an answer takes as it is
   * sent, without what results may not hold.
   */
  room: { bytes: number; takenBy(answer: unknown): number };
  /** What a refusal for size says to do: the tool's `askForLess`, or that it has no smaller part. */
  askForLess: string;
  /** The site's origin, for links. */
  site: string;
  /** One "now" for the call, in epoch milliseconds. */
  now: number;
  /**
   * Takes `count` statements of the day's budgets, before any of them runs
   * at a data source: all of them, or none, refusing the call when the
   * token's or the person's has fewer left.
   */
  takeStatements(count: number): Promise<void>;
  /**
   * Tells the registry what the call returned and read: rows and bytes. What
   * is known only once the call has ended is told then, and charged by itself.
   */
  used(usage: Partial<Usage>): void;
}

/** A tool, as registered. */
export interface ToolDefinition<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  /** Stable: clients and people's settings name it. Lower-case words joined by underscores. */
  name: string;
  /** A short title for people. */
  title: string;
  /** What it does and how to use it, written for a model. */
  description: string;
  /** The scope a token needs for it. */
  scope: AgentScope;
  /**
   * The queries an input composes, for a tool that takes any: one written
   * by hand, or built on a question that is, needs `data:sql` as well. The
   * checker decides that at the call, whatever is said here; from this an
   * app is told, before the call, what to ask its person for. A tool that
   * takes queries as they are stored too says which are not, by asking
   * what its handler will ask.
   */
  composes?(
    input: z.output<I>,
    context: Pick<ToolContext, "services" | "checker">,
  ): readonly Query[] | Promise<readonly Query[]>;
  /** `rows` when its results hold rows: it is offered only where results may hold them. */
  discloses: AgentResultKind;
  /** Whether it changes nothing (`readOnly`), and whether calling it twice does what once does. */
  effects: { readOnly: boolean; idempotent: boolean };
  /**
   * Answers with one whole thing kept in Novi, such as a dashboard, of
   * which there is no smaller part to ask for: its answer may take
   * `WHOLE_BYTES_PER_CALL` rather than `ANSWER_BYTES_PER_CALL`.
   */
  whole?: true;
  /**
   * How to ask it for a smaller answer, as a refusal for size ends, in
   * Novi's words: ways it has, its inputs named in backticks ("Ask for
   * fewer with a smaller `limit`."). One that has none leaves it out.
   */
  askForLess?: string;
  input: I;
  output: O;
  handler(context: ToolContext, input: z.output<I>): Promise<z.output<O>>;
}

/** Any tool, whatever its schemas. */
// biome-ignore lint/suspicious/noExplicitAny: a list of tools holds each with its own schemas.
export type AnyTool = ToolDefinition<any, any>;

/** Declares a tool; returns its argument, typed. */
export function defineTool<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  return tool;
}

/** What one call answered: the output, or a refusal; either way, the same as text. */
export type ToolOutcome =
  | { ok: true; output: Json; text: string }
  | { ok: false; refusal: ToolRefusal; text: string };

export interface ToolRegistry {
  /** Adds a tool; a second tool of the same name is refused. */
  register(tool: AnyTool): void;
  get(name: string): AnyTool | undefined;
  /** Every tool, in the order registered. */
  list(): readonly AnyTool[];
  /** The tools an agent with `scopes` may call, where results may hold `results`, in the order registered. */
  available(agent: Pick<Invocation, "scopes">, results: AgentResultKind): AnyTool[];
  /**
   * The JSON Schemas of a tool's input and output, derived from its zod
   * schemas once and kept: what a list of tools says of a tool never
   * changes while the server runs.
   */
  jsonSchemas(tool: AnyTool): ToolJsonSchemas;
}

/** A tool's input and output as JSON Schemas (draft 2020-12, as the protocol publishes them). */
export interface ToolJsonSchemas {
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

/** Draft 2020-12, the JSON Schema the protocol's tool lists are written in. */
const JSON_SCHEMA_TARGET = "draft-2020-12";

/** A registry of these tools; `builtinTools()` holds Novi's. */
export function createToolRegistry(tools: readonly AnyTool[] = []): ToolRegistry {
  const byName = new Map<string, AnyTool>();
  const schemas = new WeakMap<AnyTool, ToolJsonSchemas>();
  const registry: ToolRegistry = {
    register(tool) {
      if (!TOOL_NAME.test(tool.name)) {
        throw new Error(`A tool's name is lower-case words joined by underscores: "${tool.name}".`);
      }
      if (byName.has(tool.name)) throw new Error(`There is a tool named "${tool.name}" already.`);
      // A field nobody marked would be given out where results hold names and structure alone.
      const unmarked = unclassified(tool.output);
      if (unmarked.length > 0) {
        throw new Error(
          `The answer of the tool "${tool.name}" has fields the rule of what results hold cannot decide (mark each with \`holds\`): ${unmarked.join("; ")}.`,
        );
      }
      byName.set(tool.name, tool);
    },
    get: (name) => byName.get(name),
    list: () => [...byName.values()],
    available({ scopes }, results) {
      return [...byName.values()].filter(
        (tool) => scopes.has(tool.scope) && (tool.discloses === "metadata" || results === "rows"),
      );
    },
    jsonSchemas(tool) {
      let made = schemas.get(tool);
      if (!made) {
        const input: z.ZodType = tool.input;
        const output: z.ZodType = tool.output;
        made = {
          input: input["~standard"].jsonSchema.input({ target: JSON_SCHEMA_TARGET }),
          output: output["~standard"].jsonSchema.output({ target: JSON_SCHEMA_TARGET }),
        };
        schemas.set(tool, made);
      }
      return made;
    },
  };
  for (const tool of tools) registry.register(tool);
  return registry;
}

// ---------------------------------------------------------------------------
// Calling a tool
// ---------------------------------------------------------------------------

/**
 * A refusal in Novi's own words alone: nothing in `message` was written by
 * anyone else, so it is sent as it is (`inOwnWords`; the pipeline marks its
 * words when its server stops the same way). Any other error's message may
 * name things people or databases named, so it goes in `data.reason` and
 * the refusal says it in Novi's words.
 */
export function refuse(
  code: ErrorCode,
  message: string,
  details?: Record<string, Json>,
): NoviError {
  return inOwnWords(new NoviError(code, message, details ? { details } : undefined));
}

/** Novi's words for each code, when a refusal's own message may hold what others wrote. */
const SAID: Record<ErrorCode, string> = {
  unauthenticated: "The token is not valid any more. Its owner can make another.",
  forbidden:
    "This is not allowed for the person this token acts for, or for the token. The reason is in data.reason.",
  "not-found":
    "There is no such thing, or the person this token acts for may not see it. Check the id; find_content and list_tables list what may be read.",
  "invalid-request": "The input is not valid. data.reason and data.problems say what to correct.",
  conflict:
    "It changed since it was read, or something with the same name exists. Read it again, then try once more.",
  "rate-limited": "Too much at once. Wait, then try again.",
  "invalid-query":
    "The query is not valid. data.problems says where and what; correct the query and check it again with check_query.",
  "query-failed": "The data source could not run the query. Check the query, then try again.",
  "query-too-large":
    "The query reads or answers more than this installation allows. data.reason says what; summarize or filter it, in a question of its own where it is combined with others, or ask for fewer columns.",
  "query-timeout":
    "The query took longer than this installation allows. Ask for less, or narrow it.",
  "query-cancelled": "The call was cancelled.",
  "datasource-unavailable":
    "Novi could not reach the data source. Try again later, or ask an administrator to check it.",
  unsupported: "The data source or this installation does not support this. data.reason says what.",
  unavailable: "Novi is busy, starting, or stopping. Try again in a moment.",
  internal: "Something went wrong in Novi. Try again; if it happens again, tell an administrator.",
};

/** A diagnostic as the query library and the pipeline describe one. */
const diagnosticSchema = z.object({
  path: z.string(),
  message: z.string(),
  severity: z.enum(["error", "warning"]).optional(),
});

/**
 * An error as a tool's answer: Novi's code and words, with what others may
 * have written (the original message, a query's problems, and, where
 * results may hold rows, the database's own text that the pipeline left
 * for people who may write SQL) under `data`.
 */
function refusalOf(error: NoviError, results: AgentResultKind): ToolRefusal {
  const retry = error.details?.retryAfterSeconds;
  const own = isInOwnWords(error);
  const problems = z.array(diagnosticSchema).safeParse(error.details?.diagnostics);
  const issues = z.array(diagnosticSchema).safeParse(error.details?.issues);
  const listed = [
    ...(problems.success ? problems.data : []),
    ...(issues.success ? issues.data : []),
  ].map((problem) => ({
    path: problem.path,
    message: problem.message,
    severity: problem.severity ?? ("error" as const),
  }));
  const database =
    results === "rows" && typeof error.details?.databaseMessage === "string"
      ? error.details.databaseMessage
      : undefined;
  // Novi's own refusal may carry, as data, the words of the refusal it stands for.
  const told = typeof error.details?.reason === "string" ? error.details.reason : undefined;
  const data = {
    ...(own ? (told === undefined ? {} : { reason: told }) : { reason: error.message }),
    ...(listed.length > 0 ? { problems: listed.slice(0, 50) } : {}),
    ...(database !== undefined ? { reason: `${error.message} ${database}` } : {}),
  };
  return {
    error: {
      code: error.code,
      message: own ? error.message : SAID[error.code],
      ...(typeof retry === "number" ? { retryAfterSeconds: retry } : {}),
    },
    ...(Object.keys(data).length > 0 ? { data } : {}),
  };
}

/** What a refusal for size ends with where the tool has no words of its own for it. */
const nothingSmaller = (tool: AnyTool): string =>
  tool.effects.readOnly
    ? "This tool has no smaller part to ask for."
    : "What it was called to do is done: do not call it again for the same.";

/** An outcome as the text it is sent as, and the bytes that takes. */
function asSent(value: unknown): { text: string; bytes: number } {
  const text = JSON.stringify(value);
  return { text, bytes: Buffer.byteLength(text, "utf8") };
}

const kilobytes = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`;
/** The refusal of a tool's input: what is wrong, by path. */
const invalidInput = (
  problems: readonly { path: readonly PropertyKey[]; message: string }[],
): NoviError =>
  refuse("invalid-request", "The input is not valid. data.problems says where.", {
    issues: listedIssues(problems, { whole: "(input)" }),
  });

/** What a call needs besides the tool's name and input. */
export interface CallOptions {
  /** The settings read for this request. */
  settings: AgentSettings;
  signal: AbortSignal;
  request: RequestInfo | null;
}

/**
 * Calls one tool for an agent: the call is counted against the budgets; the
 * tool must be one the invocation may call where results may hold what the
 * settings say; its input is parsed, once its text is known to be text
 * Novi's database can hold; the handler runs with a checker and an
 * allowance of rows for the call; its output is checked against its schema.
 * An answer past what one call may answer with is refused, and a refusal
 * past it is told in fewer words. What the call used, and the bytes it is
 * answered or refused with, are charged; and one audit event records it
 * (the tool and how it ended, never its input or output), but for a call
 * refused because a budget is spent, which is recorded once in the budget's
 * window. Refusals come back as outcomes, never as throws.
 */
export async function callTool(
  services: Services,
  subject: UserSubject & { invocation: Invocation },
  name: string,
  input: unknown,
  options: CallOptions,
): Promise<ToolOutcome> {
  const { settings } = options;
  const tool = services.tools.get(name);
  const results = settings.results;
  const available =
    tool !== undefined &&
    services.tools.available(subject.invocation, results).some((each) => each === tool);
  const invocation = callingTool(subject.invocation, available ? name : "unknown");
  const caller: UserSubject & { invocation: Invocation } = { ...subject, invocation };
  const actor: Actor & { subject: UserSubject } = { subject: caller, request: options.request };
  let code: ErrorCode | "ok" = "ok";
  let spentBudget: BudgetSpent | null = null;
  const room = available && tool.whole ? WHOLE_BYTES_PER_CALL : ANSWER_BYTES_PER_CALL;
  const usage: Usage = { ...NO_USAGE };
  /** An error as the outcome, within what one answer may take. */
  const refused = (error: NoviError): ToolOutcome & { ok: false } => {
    code = error.code;
    let refusal = refusalOf(error, results);
    let sent = asSent(refusal);
    if (sent.bytes > room) {
      refusal = {
        error: {
          ...refusal.error,
          message: `This was refused, and why takes ${kilobytes(sent.bytes)}, more than one call may answer with. The code says what kind of refusal it is.`,
        },
      };
      sent = asSent(refusal);
    }
    usage.bytes += sent.bytes;
    return { ok: false, refusal, text: sent.text };
  };
  try {
    // Every call counts, one refused for its name or its input too: none goes unseen by the budgets.
    const counted = await takeCall(
      services,
      settings,
      { tokenId: invocation.tokenId, userId: subject.userId },
      available && tool.discloses === "rows",
    ).catch((error: unknown) => {
      // A spent budget is told in Novi's own words, with when to try again.
      if (!isNoviError(error)) throw error;
      if (error instanceof BudgetSpent) spentBudget = error;
      throw refuse(error.code, error.message, error.details);
    });
    let ended = false;
    try {
      if (!tool || !available) {
        throw refuse(
          "not-found",
          `There is no tool named “${name.slice(0, 64)}” for this token. List the tools to see those it may call.`,
        );
      }
      // Before the schema, as the router reads a request: no tool says of itself what text can be saved.
      const unstorable = textProblems(input, tool.input);
      if (unstorable.length > 0) throw invalidInput(unstorable);
      const parsed: z.ZodSafeParseResult<unknown> = tool.input.safeParse(input);
      if (!parsed.success) throw invalidInput(parsed.error.issues);
      // What names and structure alone leave out is decided here for every tool, not by any.
      const shownOf = (output: unknown) =>
        results === "metadata" ? withheldNote(withhold(tool.output, output)) : output;
      const askForLess = tool.askForLess ?? nothingSmaller(tool);
      const output = await tool.handler(
        {
          services,
          subject: caller,
          actor,
          checker: accessFor(services, caller),
          signal: options.signal,
          results,
          rowsPerCall: settings.rowsPerCall,
          allowance: { rows: settings.rowsPerCall, bytes: ROW_BYTES_PER_CALL },
          room: { bytes: room, takenBy: (answer) => asSent(shownOf(answer)).bytes },
          askForLess,
          site: services.config.site.origin,
          now: services.clock.now().getTime(),
          async takeStatements(count) {
            try {
              await counted.takeStatements(count);
            } catch (error) {
              // As a spent budget at the call's start: in Novi's words, recorded once in its day.
              if (!(error instanceof BudgetSpent)) throw error;
              spentBudget = error;
              throw refuse(error.code, error.message, error.details);
            }
          },
          used(more) {
            if (ended) {
              void counted.charge({ ...NO_USAGE, ...more });
              return;
            }
            usage.rows += more.rows ?? 0;
            usage.bytes += more.bytes ?? 0;
            usage.bytesRead += more.bytesRead ?? 0;
          },
        },
        parsed.data,
      );
      const checked: z.ZodSafeParseResult<unknown> = tool.output.safeParse(shownOf(output));
      if (!checked.success) {
        services.logger.error("A tool's answer does not match its contract.", {
          tool: name,
          issues: checked.error.issues.slice(0, 5).map((issue) => issue.path.join(".")),
        });
        throw refuse("internal", SAID.internal);
      }
      const { text, bytes } = asSent(checked.data);
      if (bytes > room) {
        throw refuse(
          "invalid-request",
          `The answer takes ${kilobytes(bytes)}, and one call may answer with ${kilobytes(room)}. ${askForLess}`,
        );
      }
      usage.bytes += bytes;
      return { ok: true, output: checked.data as Json, text };
    } catch (caught) {
      return refused(toNoviError(services, caught, name));
    } finally {
      // What ran, and what is sent, is charged whether or not the call ended well.
      ended = true;
      await counted.charge(usage);
    }
  } catch (caught) {
    // Not counted: the call was refused before it began.
    return refused(toNoviError(services, caught, name));
  } finally {
    try {
      // Refusals of a spent budget are recorded once in its window, however often the agent calls.
      const recorded = spentBudget === null || (await firstRefusal(services, spentBudget));
      if (recorded) {
        await audit(services, services.db, actor, {
          action: "agent.call",
          entityType: "tool",
          entityId: null,
          details: { outcome: code },
        });
      }
    } catch (error) {
      services.logger.warn("Recording an agent's call failed.", { tool: name, error });
    }
  }
}

/**
 * An answer with what was left out of it said in its note, in Novi's own
 * words: which fields, by their names alone.
 */
function withheldNote(withheld: Withheld<unknown>): unknown {
  const { value, paths } = withheld;
  if (paths.length === 0 || typeof value !== "object" || value === null) return value;
  const answer = value as Record<string, unknown>;
  if (typeof answer.note !== "string") return value;
  // By the field's own name, each once: `description`, `url`, `query`.
  const fields = [
    ...new Set(
      paths.map((path) =>
        path
          .replace(/\[\d+\]/g, "")
          .split(".")
          .at(-1),
      ),
    ),
  ];
  const said = `Left out, as results here hold names and structure alone: ${fields.join(", ")}.`;
  return { ...answer, note: answer.note === "" ? said : `${answer.note} ${said}` };
}

/**
 * Any error as a refusal: a momentary failure of the application database
 * as `unavailable` ("try again"); any other that is not Novi's is logged
 * (never its input) and is `internal`.
 */
function toNoviError(services: Services, caught: unknown, tool: string): NoviError {
  if (isNoviError(caught)) return caught;
  // A wait that ran out, two changes that met, a lost connection: try again, as the app says.
  const momentary = momentaryFailure(caught);
  if (momentary) return refuse(momentary.code, momentary.message);
  services.logger.error("A tool failed.", { tool, error: caught });
  return refuse("internal", SAID.internal);
}
