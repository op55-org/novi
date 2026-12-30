import {
  authRoutes,
  collectionRoutes,
  NoviError,
  ROOT_COLLECTION_ID,
  type RunEvent,
  searchRoutes,
} from "@novi/core";
import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createApiClient, isUnreachable, type RunStreamEvent } from "../src/api/client.ts";

const ID = "01a2463a-3f0b-7604-9d0d-922a74fd252d";

const collection = {
  id: ID,
  name: "Sales",
  description: null,
  parentId: ROOT_COLLECTION_ID,
  personalOwnerId: null,
  path: [{ id: ROOT_COLLECTION_ID, name: "Our analytics" }],
  archived: false,
  revision: 1,
  actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
  audience: { kind: "everyone" },
};

const me = {
  user: {
    id: ID,
    email: "ana@example.com",
    name: "Ana",
    attributes: {},
    personalCollectionId: ID,
    lastSignInAt: null,
  },
  groups: [],
  isAdmin: false,
  can: {
    manageDataSources: false,
    managePeople: false,
    managePermissions: false,
    manageSettings: false,
  },
  delivery: false,
  sessionExpiresAt: "2026-12-12T10:00:00.000Z",
  signIn: { canChangePassword: true, password: true, providers: [], sessionProvider: null },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A fetch that records what it was asked and answers with `answer`. */
function fakeFetch(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return answer(url, init ?? {});
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const headers = (init: RequestInit) => init.headers as Record<string, string>;

describe("call", () => {
  it("builds the URL from the contract's path, params, and query", async () => {
    const { fetch, calls } = fakeFetch(() => json(collection));
    const api = createApiClient({ fetch });
    await api.call(collectionRoutes.get, { params: { id: ID } });
    expect(calls[0]?.url).toBe(`/api/v1/collections/${ID}`);

    const search = fakeFetch(() => json({ items: [], nextCursor: null }));
    await createApiClient({ fetch: search.fetch }).call(searchRoutes.search, {
      query: { q: "rev & co", limit: 5 },
    });
    expect(search.calls[0]?.url).toBe("/api/v1/search?q=rev+%26+co&limit=5");
  });

  it("sends a read without the request header or a body", async () => {
    const { fetch, calls } = fakeFetch(() => json(collection));
    await createApiClient({ fetch }).call(collectionRoutes.get, { params: { id: ID } });
    const init = calls[0]?.init ?? {};
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("same-origin");
    expect(init.body).toBeUndefined();
    expect(headers(init)["X-Novi-Request"]).toBeUndefined();
    expect(headers(init)["Content-Type"]).toBeUndefined();
  });

  it("sends a change as JSON with X-Novi-Request: 1", async () => {
    const { fetch, calls } = fakeFetch(() => json(collection));
    await createApiClient({ fetch }).call(collectionRoutes.create, {
      body: { name: "Sales", parentId: ROOT_COLLECTION_ID },
    });
    const init = calls[0]?.init ?? {};
    expect(init.method).toBe("POST");
    expect(headers(init)["X-Novi-Request"]).toBe("1");
    expect(headers(init)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({ name: "Sales", parentId: ROOT_COLLECTION_ID });
  });

  it("adds the header to a change without a body too", async () => {
    const { fetch, calls } = fakeFetch(() => json({ ok: true }));
    await createApiClient({ fetch }).call(authRoutes.signOut);
    expect(headers(calls[0]?.init ?? {})["X-Novi-Request"]).toBe("1");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("returns the answer, parsed by the contract", async () => {
    const { fetch } = fakeFetch(() => json(collection));
    const answer = await createApiClient({ fetch }).call(collectionRoutes.get, {
      params: { id: ID },
    });
    expect(answer).toEqual(collection);
  });

  it("turns an error body into a NoviError with its code, message, and details", async () => {
    const { fetch } = fakeFetch(() =>
      json(
        {
          error: {
            code: "rate-limited",
            message: "Too many failed attempts.",
            details: { retryAfterSeconds: 60 },
          },
        },
        429,
      ),
    );
    const error = await createApiClient({ fetch })
      .call(authRoutes.signIn, { body: { email: "a@b.c", password: "x" } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NoviError);
    expect(error).toMatchObject({
      code: "rate-limited",
      message: "Too many failed attempts.",
      details: { retryAfterSeconds: 60 },
    });
  });

  it("says the server could not be reached when the request fails", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof globalThis.fetch;
    const error = await createApiClient({ fetch })
      .call(collectionRoutes.tree)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NoviError);
    expect((error as NoviError).code).toBe("unavailable");
    expect(isUnreachable(error)).toBe(true);
  });

  it("says the server is not reachable when a proxy answers instead of it", async () => {
    const { fetch } = fakeFetch(() => new Response("Bad gateway", { status: 502 }));
    const error = await createApiClient({ fetch })
      .call(collectionRoutes.tree)
      .catch((caught: unknown) => caught);
    expect(isUnreachable(error)).toBe(true);
  });

  it("refuses an answer that does not match the contract", async () => {
    const { fetch } = fakeFetch(() => json({ collections: [{ id: "not an id" }] }));
    const error = await createApiClient({ fetch })
      .call(collectionRoutes.tree)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "internal" });
  });

  it("rejects with the abort reason, not a NoviError, when aborted", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    ) as unknown as typeof globalThis.fetch;
    const pending = createApiClient({ fetch }).call(collectionRoutes.tree, undefined, {
      signal: controller.signal,
    });
    controller.abort();
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(NoviError);
    expect((error as DOMException).name).toBe("AbortError");
  });

  it("reports an ended session on a route that needs one", async () => {
    const onUnauthenticated = vi.fn();
    const { fetch } = fakeFetch(() =>
      json({ error: { code: "unauthenticated", message: "Sign in to continue." } }, 401),
    );
    const error = await createApiClient({ fetch, onUnauthenticated })
      .call(collectionRoutes.tree)
      .catch((caught: unknown) => caught);
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "unauthenticated" });
  });

  it("does not report an ended session for a public route such as sign-in", async () => {
    const onUnauthenticated = vi.fn();
    const { fetch } = fakeFetch(() =>
      json(
        { error: { code: "unauthenticated", message: "That email and password do not match." } },
        401,
      ),
    );
    const error = await createApiClient({ fetch, onUnauthenticated })
      .call(authRoutes.signIn, { body: { email: "a@b.c", password: "wrong" } })
      .catch((caught: unknown) => caught);
    expect(onUnauthenticated).not.toHaveBeenCalled();
    expect(error).toMatchObject({
      code: "unauthenticated",
      message: "That email and password do not match.",
    });
  });

  it("answers the signed-in person on sign-in", async () => {
    const { fetch } = fakeFetch(() => json(me));
    const answer = await createApiClient({ fetch }).call(authRoutes.signIn, {
      body: { email: "a@b.c", password: "x" },
    });
    expect(answer.user.email).toBe("ana@example.com");
  });
});

const result = {
  version: 1,
  runId: "run-1",
  timeZone: "UTC",
  columns: [
    {
      name: "count",
      displayName: "Count",
      baseType: "integer",
      kind: "aggregation",
      role: "measure",
      encoding: "f64",
    },
  ],
  data: [[42]],
  rowCount: 1,
  truncated: false,
  durationMs: 12,
  computedAt: "2026-03-02T09:00:00.000Z",
  fromCache: false,
};

/** A streaming answer that sends `chunks` one by one, and records whether it was cancelled. */
function streamOf(chunks: (string | Uint8Array)[], { hold = false } = {}) {
  const encoder = new TextEncoder();
  const state = { cancelled: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk !== undefined)
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      else if (!hold) controller.close();
      else return new Promise(() => {});
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    }),
    state,
  };
}

describe("runStream", () => {
  it("reads lines split across chunks, with heartbeats and blank lines between", async () => {
    const lines = [
      JSON.stringify({ type: "started", runId: "run-1" }),
      JSON.stringify({ type: "heartbeat" }),
      "",
      JSON.stringify({ type: "result", result }),
    ].join("\n");
    // Cut the text in awkward places: inside a line, between \n and the next line.
    const chunks = [
      lines.slice(0, 7),
      lines.slice(7, 40),
      lines.slice(40, 41),
      lines.slice(41, 90),
      lines.slice(90),
    ];
    const { response } = streamOf(chunks);
    const { fetch, calls } = fakeFetch(() => response);
    const events: RunEvent[] = [];
    await createApiClient({ fetch }).runStream(
      "/api/v1/run",
      { question: "q" },
      { onEvent: (event) => events.push(event) },
    );
    expect(events.map((event) => event.type)).toEqual(["started", "heartbeat", "result"]);
    const last = events[2];
    expect(last?.type === "result" ? last.result.data : null).toEqual([[42]]);
    expect(calls[0]?.init.method).toBe("POST");
    expect(headers(calls[0]?.init ?? {})["X-Novi-Request"]).toBe("1");
  });

  it("reads a last line that ends without a newline", async () => {
    const { response } = streamOf([
      `${JSON.stringify({ type: "started", runId: "r" })}\n${JSON.stringify({ type: "result", result })}`,
    ]);
    const { fetch } = fakeFetch(() => response);
    const events: RunEvent[] = [];
    await createApiClient({ fetch }).runStream(
      "/run",
      {},
      { onEvent: (event) => events.push(event) },
    );
    expect(events.map((event) => event.type)).toEqual(["started", "result"]);
  });

  it("reads a character whose bytes are split across chunks", async () => {
    const bytes = new TextEncoder().encode(
      `${JSON.stringify({ type: "error", error: { code: "query-failed", message: "Tablica “Narudžbe” ne postoji." } })}\n`,
    );
    const cut = bytes.indexOf(0xc5) + 1; // inside the two bytes of "ž"
    const { response } = streamOf([bytes.slice(0, cut), bytes.slice(cut)]);
    const { fetch } = fakeFetch(() => response);
    const events: RunEvent[] = [];
    await createApiClient({ fetch }).runStream(
      "/run",
      {},
      { onEvent: (event) => events.push(event) },
    );
    const event = events[0];
    expect(event?.type === "error" ? event.error.message : null).toBe(
      "Tablica “Narudžbe” ne postoji.",
    );
  });

  it("gives a result sent in pieces whole, each card's with its own values", async () => {
    const columns = [
      { ...result.columns[0], name: "label", baseType: "string", encoding: "dict" },
      { ...result.columns[0], name: "n" },
    ];
    const lines = [
      { type: "result-values", key: "a", column: 0, start: 0, dictionary: ["x", "y"] },
      { type: "result-values", key: "a", column: 0, start: 0, codes: [0, 1] },
      { type: "result-values", key: "b", column: 1, start: 0, values: [7] },
      { type: "result-values", key: "a", column: 0, start: 2, codes: [-1] },
      { type: "result-values", key: "a", column: 1, start: 0, values: [1, 2] },
      { type: "result-values", key: "a", column: 1, start: 2, values: [null] },
      { type: "result", key: "a", result: { ...result, columns, rowCount: 3, data: [] } },
      { type: "result-values", key: "b", column: 0, start: 0, dictionary: ["z"] },
      { type: "result-values", key: "b", column: 0, start: 0, codes: [0] },
      { type: "result", key: "b", result: { ...result, columns, rowCount: 1, data: [] } },
      { type: "done" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const { response } = streamOf([lines]);
    const { fetch } = fakeFetch(() => response);
    const events: RunStreamEvent[] = [];
    await createApiClient({ fetch }).runStream(
      "/run",
      {},
      { onEvent: (event) => events.push(event) },
    );
    expect(events.map((event) => event.type)).toEqual(["result", "result", "done"]);
    const data = events.map((event) => (event.type === "result" ? event.result.data : null));
    expect(data[0]).toEqual([{ codes: [0, 1, -1], dictionary: ["x", "y"] }, [1, 2, null]]);
    expect(data[1]).toEqual([{ codes: [0], dictionary: ["z"] }, [7]]);
  });

  it("waits for done when the runs are keyed", async () => {
    const lines = [
      { type: "result", key: "card-1", result },
      { type: "error", key: "card-2", error: { code: "query-failed", message: "No." } },
      { type: "done" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const { response } = streamOf([lines]);
    const { fetch } = fakeFetch(() => response);
    const events: RunEvent[] = [];
    await createApiClient({ fetch }).runStream(
      "/run",
      {},
      { onEvent: (event) => events.push(event) },
    );
    expect(events.map((event) => event.type)).toEqual(["result", "error", "done"]);
  });

  it("fails when the stream closes before the answer", async () => {
    const { response } = streamOf([`${JSON.stringify({ type: "started", runId: "r" })}\n`]);
    const { fetch } = fakeFetch(() => response);
    const error = await createApiClient({ fetch })
      .runStream("/run", {}, { onEvent: () => {} })
      .catch((caught: unknown) => caught);
    expect(isUnreachable(error)).toBe(true);
  });

  it("says the connection closed when it did in the middle of a line, after what came whole", async () => {
    const events: RunStreamEvent[] = [];
    const client = createApiClient({
      fetch: async () => new Response('{"type":"started","runId":"r","key":"a"}\n{"type":"resu'),
    });
    await expect(
      client.runStream("/run", {}, { onEvent: (event) => events.push(event) }),
    ).rejects.toSatisfy(isUnreachable);
    expect(events).toHaveLength(1);
  });

  it("closes the connection when the signal aborts", async () => {
    const { response, state } = streamOf([`${JSON.stringify({ type: "started", runId: "r" })}\n`], {
      hold: true,
    });
    const { fetch } = fakeFetch(() => response);
    const controller = new AbortController();
    const events: RunEvent[] = [];
    const pending = createApiClient({ fetch }).runStream(
      "/run",
      {},
      {
        signal: controller.signal,
        onEvent: (event) => {
          events.push(event);
          controller.abort();
        },
      },
    );
    const error = await pending.catch((caught: unknown) => caught);
    expect(events.map((event) => event.type)).toEqual(["started"]);
    expect((error as DOMException).name).toBe("AbortError");
    expect(state.cancelled).toBe(true);
  });

  it("turns an error answer before the stream into a NoviError", async () => {
    const onUnauthenticated = vi.fn();
    const { fetch } = fakeFetch(() =>
      json({ error: { code: "unauthenticated", message: "Sign in." } }, 401),
    );
    const error = await createApiClient({ fetch, onUnauthenticated })
      .runStream("/run", {}, { onEvent: () => {} })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "unauthenticated" });
    expect(onUnauthenticated).toHaveBeenCalled();
  });

  it("refuses a line that is not a run event", async () => {
    const { response } = streamOf([`${JSON.stringify({ type: "nonsense" })}\n`]);
    const { fetch } = fakeFetch(() => response);
    const error = await createApiClient({ fetch })
      .runStream("/run", {}, { onEvent: () => {} })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "internal" });
  });
});

describe("a file", () => {
  const csv = () =>
    new Response("id\n1\n", {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": "attachment; filename*=UTF-8''Order%20count.csv",
        "X-Novi-Download": "0193b000-0000-7000-8000-00000000d001",
      },
    });

  it("is read whole, with the name the server gives it and the id its end is asked for by", async () => {
    const { fetch, calls } = fakeFetch(csv);
    const client = createApiClient({ fetch });
    const file = await client.file("/api/v1/queries/download", { format: "csv" }, "text/csv");
    expect(file.name).toBe("Order count.csv");
    expect(file.download).toBe("0193b000-0000-7000-8000-00000000d001");
    expect(await file.blob?.text()).toBe("id\n1\n");
    expect(headers(calls[0]?.init ?? {})).toMatchObject({
      Accept: "text/csv",
      "X-Novi-Request": "1",
    });
  });

  it("is not handed over in part where it broke, which is no failure to reach the server", async () => {
    const { fetch } = fakeFetch(() => {
      const { headers } = csv();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("id\n1\n"));
        },
        pull(controller) {
          controller.error(new TypeError("network error"));
        },
      });
      return new Response(body, { headers });
    });
    const client = createApiClient({ fetch });
    const file = await client.file("/api/v1/queries/download", { format: "csv" }, "text/csv");
    expect(file).toMatchObject({
      blob: null,
      name: "Order count.csv",
      download: "0193b000-0000-7000-8000-00000000d001",
    });
  });

  it("is not handed over when its session ended while it was on its way", async () => {
    let release: (answer: Response) => void = () => {};
    const { fetch, calls } = fakeFetch(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const client = createApiClient({ fetch });
    const file = client.file("/api/v1/queries/download", { format: "csv" }, "text/csv");
    file.catch(() => undefined);
    await waitFor(() => expect(calls).toHaveLength(1));
    client.endRequests();
    // The request was told to stop; a server that answers anyway is not listened to.
    expect(calls[0]?.init.signal?.aborted).toBe(true);
    release(csv());
    await expect(file).rejects.toMatchObject({ name: "AbortError" });
  });

  it("fails with the server's own words", async () => {
    const { fetch } = fakeFetch(() =>
      json({ error: { code: "forbidden", message: "You may not download this." } }, 403),
    );
    const client = createApiClient({ fetch });
    await expect(
      client.file("/api/v1/queries/download", { format: "csv" }, "text/csv"),
    ).rejects.toMatchObject({ code: "forbidden", message: "You may not download this." });
  });
});
