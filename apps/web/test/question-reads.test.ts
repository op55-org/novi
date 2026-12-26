import { questionRoutes } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey, createQueryClient, questionQuery } from "../src/api/index.ts";
import { type Call, ok, Wire } from "./wire.ts";

/** The page's entry of a question: one, however the id that names it is spelled. */

const ID = "0193a000-0000-7000-8000-0000000000ab";
const LOUD = ID.toUpperCase();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a question's id in another spelling", () => {
  it("names the same entry", () => {
    const key = (id: string) => apiKey(questionRoutes.get, { params: { id } });
    expect(key(LOUD)).toEqual(key(ID));
  });

  it("is asked for as the server spells it, and has the server's answer", async () => {
    const asked: unknown[] = [];
    const wire = new Wire((call: Call) => {
      const ids = (call.body?.ids ?? []) as string[];
      asked.push(ids);
      const error = { code: "not-found", message: "There is no such question." };
      return ok({ questions: ids.map((id) => ({ id: id.toLowerCase(), error })) });
    });
    vi.stubGlobal("fetch", wire.fetch);
    const client = createQueryClient();
    const read = (id: string) => client.fetchQuery(questionQuery(client, id));
    const answers = await Promise.allSettled([read(LOUD), read(ID)]);
    expect(asked).toEqual([[ID]]);
    for (const answer of answers) {
      expect(answer).toMatchObject({
        status: "rejected",
        reason: { code: "not-found", message: "There is no such question." },
      });
    }
  });
});
