import {
  type HistoryTarget,
  publicLinkRoutes as manage,
  type ParameterValues,
  ResultAssembler,
  runEventSchema,
  visitorRoutes as visit,
} from "@novi/core";
import { expect } from "vitest";
import type { TestClient } from "./server.ts";

/** Enable or suspend all public pages, preserving frame sites. */
export async function sharing(admin: TestClient, enabled = true) {
  const policy = await admin.ok(manage.settings, {});
  return admin.ok(manage.configure, { body: { ...policy, enabled } });
}

/** Publish exactly the version the administrator saw. */
export async function makeLink(
  admin: TestClient,
  target: HistoryTarget,
  reviewValues?: Record<string, ParameterValues>,
) {
  const preview = await admin.ok(manage.preview, { body: { ...target, reviewValues } });
  const { seal, revision } = preview;
  const made = await admin.ok(manage.make, {
    body: { target, seal, revision, reviewValues, label: "Website", lifetime: 60, ends: null },
  });
  const link = { ...made, ...(await admin.ok(manage.address, { params: { id: made.id } })) };
  return { ...link, preview, options: { headers: { "x-novi-link": link.token } } };
}

/** Repeated names can be reviewed, but no address can be issued for them. */
export async function refuseRepeatedLink(admin: TestClient, id: string) {
  const target = { kind: "question" as const, id };
  const { seal, revision } = await admin.ok(manage.preview, { body: target });
  const error = await admin.fails(
    manage.make,
    { body: { target, seal, revision, label: "Website", lifetime: 60, ends: null } },
    "invalid-query",
  );
  expect(error.message).toContain("more than once");
}

/** Read a visitor's answer just as a browser does, including streamed failures. */
export async function answer(
  client: TestClient,
  link: Awaited<ReturnType<typeof makeLink>>,
  publicationId: string,
  cardId: string,
  parameters: ParameterValues = {},
) {
  const response = await client.call(
    visit.run,
    { body: { publicationId, cardId, parameters } },
    link.options,
  );
  if (response.status !== 200 || typeof response.body !== "string")
    throw new Error("No visitor stream");
  const assembler = new ResultAssembler();
  for (const line of response.body.trim().split("\n")) {
    const event = runEventSchema.parse(JSON.parse(line));
    if (event.type === "error") return event.error.message;
    const result = assembler.add(event);
    if (result) return result;
  }
  throw new Error("Incomplete visitor stream");
}
