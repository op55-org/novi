import { describe, expect, it } from "vitest";
import {
  newId,
  publicationSchema,
  publicLinkRoutes,
  publicSettingsSchema,
  visitorRoutes,
} from "../src/index.ts";

describe("public link contracts", () => {
  const settings = {
    version: 1,
    revision: 0,
    enabled: true,
    origins: ["https://wall.example:9443", "http://localhost"],
  };
  it("only accepts origins that can each be one CSP source", () => {
    expect(publicSettingsSchema.parse(settings)).toEqual(settings);
    for (const site of [
      "*",
      "https://*.example",
      "https://example.org;upgrade-insecure-requests",
      "data:text/html,hi",
      "https://a/path",
      "https://x@y",
      "https://a https://b",
      "https://a; script-src *",
      "https://a\r\nx: y",
      "https://a?x",
      "'self'",
    ])
      expect(publicSettingsSchema.safeParse({ ...settings, origins: [site] }).success, site).toBe(
        false,
      );
  });
  it("refuses unknown versions, queries and a shorter public lifetime", () => {
    const target = { kind: "question", id: newId() };
    const copy = {
      version: 1,
      target,
      revision: 1,
      contentHash: "a".repeat(64),
      questionParameters: [],
      questions: [],
      omitted: [],
      tables: [],
      nativeSources: [],
      dashboard: null,
    };
    expect(publicationSchema.parse(copy)).toEqual(copy);
    expect(publicationSchema.safeParse({ ...copy, version: 2 }).success).toBe(false);
    const request = { parameters: {}, publicationId: newId(), cardId: newId() };
    expect(visitorRoutes.run.body?.parse(request)).toEqual(request);
    expect(visitorRoutes.run.body?.safeParse({ ...request, query: {} }).success).toBe(false);
    expect(
      publicLinkRoutes.make.body?.safeParse({
        target,
        revision: 1,
        seal: "0".repeat(64),
        ends: null,
        label: "Screen",
        lifetime: 59,
      }).success,
    ).toBe(false);
  });
});
