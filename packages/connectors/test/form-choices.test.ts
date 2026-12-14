import { once } from "node:events";
import { createServer } from "node:http";
import { type Socket, createServer as tcpServer } from "node:net";
import type { FormValue } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  amazonDynamoDb,
  azureDevOpsBoards,
  createConnectContext,
  createServiceFetch,
  postgresDriver,
} from "../src/index.ts";
import { STAND_IN_KEY } from "./support/dynamodb-standin.ts";
import { closeNetwork, throughFetch } from "./support/no-network.ts";

describe("closing a form's list", () => {
  it("closes the schema connection during TLS negotiation", async () => {
    const list = postgresDriver().listChoices;
    if (!list) throw new Error("No schema list");
    const controller = new AbortController();
    const sockets = new Set<Socket>();
    const server = tcpServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      // Accept PostgreSQL's SSLRequest, then hold the TLS handshake.
      socket.once("data", () => {
        socket.write("S");
        socket.once("data", () => controller.abort());
      });
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No listening port");
      await expect(
        list(
          {
            host: "127.0.0.1",
            port: address.port,
            database: "postgres",
            user: "reader",
            tls: "require",
          },
          createConnectContext(),
          {
            list: "schemas",
            search: "",
            limit: 1,
            signal: controller.signal,
            heldSecret: () => {},
          },
        ),
      ).rejects.toThrow();
      expect(controller.signal.aborted).toBe(true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      for (const socket of sockets) socket.destroy();
      if (server.listening) server.close();
    }
  });

  it.each(["tables", "projects"])(
    "disconnects while the service is answering for %s",
    async (list) => {
      const controller = new AbortController();
      let requests = 0;
      let closed = () => {};
      const disconnected = new Promise<void>((resolve) => {
        closed = resolve;
      });
      const server = createServer((request, response) => {
        request.resume();
        requests++;
        if (list === "tables" && requests === 1) {
          response.end(JSON.stringify({ TableNames: ["Shop"], LastEvaluatedTableName: "Shop" }));
          return;
        }
        response.once("close", closed);
        response.write("{", () => controller.abort());
      });
      const restore = closeNetwork();
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("No listening port");
        const origin = `http://127.0.0.1:${address.port}`;
        const tables = list === "tables";
        const kind = tables
          ? amazonDynamoDb({ dynamoEndpoint: origin })
          : azureDevOpsBoards({ analyticsOrigin: origin });
        const config: FormValue = tables
          ? {
              region: "eu-west-1",
              signIn: "keys",
              accessKeyId: STAND_IN_KEY.accessKeyId,
              secretAccessKey: STAND_IN_KEY.secretAccessKey,
              endpoint: origin,
            }
          : { organization: "fabrikam", signIn: "pat", token: "pat-right" };
        const context = throughFetch({
          fetch: createServiceFetch(createConnectContext(), { loopbackHttp: "any" }),
        });
        if (!kind.listChoices) throw new Error("No list");
        await expect(
          kind.listChoices(config, context, {
            list,
            search: "",
            signal: controller.signal,
            limit: 100,
            heldSecret: () => {},
          }),
        ).rejects.toThrow();
        expect(requests).toBe(tables ? 2 : 1);
        await disconnected;
      } finally {
        restore();
        server.closeAllConnections();
        server.close();
      }
    },
  );
});

it("stops waiting for a service address and never sends to a late one", async () => {
  const controller = new AbortController();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sent = 0;
  const fetch = createServiceFetch(
    createConnectContext({
      lookup: async () => {
        queueMicrotask(() => controller.abort());
        await held;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    }),
    { loopbackHttp: "any", onRequest: () => sent++ },
  );
  try {
    await expect(
      fetch("http://localhost:1234/", { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "query-cancelled" });
  } finally {
    release();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sent).toBe(0);
});
