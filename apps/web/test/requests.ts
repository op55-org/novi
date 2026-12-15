import { z } from "zod";

const request = z.object({
  actor: z.string(),
  method: z.string(),
  path: z.string(),
  body: z.record(z.string(), z.unknown()).optional(),
  bytes: z.string().optional(),
  capture: z.record(z.string(), z.string()).optional(),
});
const reply = z.object({
  status: z.number(),
  code: z.string().nullable(),
  empty: z.boolean(),
  stage: z.string().optional(),
  allowed: z.boolean().optional(),
});

/** Requests plus the real server's replies, checked again by pnpm fixtures:check. */
export const recordedRequests = z.array(request.extend({ reply }));

/** Run the same requests on either side. Bind ids, tokens and other
 * per-run values from replies so the recording contains none of them. */
export async function runRequests(
  steps: readonly z.infer<typeof request>[],
  send: (actor: string, path: string, init: RequestInit) => Promise<Response>,
  initial: Record<string, unknown> = {},
) {
  const bindings = new Map(Object.entries(initial));
  const expand = (key: string) => {
    if (!bindings.has(key)) throw Error(`No value for ${key}`);
    return bindings.get(key);
  };
  const recorded = [];
  for (const raw of steps) {
    const step = request.parse(raw);
    const path = step.path.replace(/\$\w+/g, (key) => encodeURIComponent(String(expand(key))));
    const json =
      step.body === undefined
        ? undefined
        : JSON.stringify(step.body, (_, v) =>
            typeof v === "string" && v.startsWith("$") ? expand(v) : v,
          );
    const response = await send(step.actor, path, {
      method: step.method,
      ...(step.bytes !== undefined
        ? { body: new Blob([step.bytes]) }
        : json !== undefined
          ? { body: json }
          : {}),
    });
    const value: unknown = await response.json();
    const fields = z.record(z.string(), z.unknown()).nullable().parse(value);
    for (const [key, field] of Object.entries(step.capture ?? {})) {
      if (!fields || !Object.hasOwn(fields, field))
        throw Error(`Cannot capture ${field} from ${step.path} (${response.status})`);
      bindings.set(key, fields[field]);
    }
    const code = response.ok ? null : z.object({ code: z.string() }).parse(fields?.error).code;
    recorded.push({
      ...step,
      reply: reply.parse({
        status: response.status,
        code,
        empty: value === null,
        ...(fields?.stage !== undefined ? { stage: fields.stage } : {}),
        ...(typeof fields?.allowed === "boolean" ? { allowed: fields.allowed } : {}),
      }),
    });
  }
  return recorded;
}
