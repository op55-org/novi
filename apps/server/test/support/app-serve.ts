/**
 * An agent's app on the person's own computer, for the walkthrough of
 * connecting one (`agents-connect.steps`): it knows Novi by its address
 * alone, and does the rest with the protocol's maintained client, over
 * HTTP, as an app people use would.
 *
 *   node test/support/app-serve.ts --base <Novi's address>
 *
 * | Path | What it does |
 * | --- | --- |
 * | `/` | Offers to connect Novi, as a link |
 * | `/connect` | Sends the browser to Novi, to be allowed; `?as=stranger` asks for the answer at an address it never registered |
 * | `/callback` | Takes Novi's answer, and says what came of it |
 * | `/ask` | Calls a tool that reads with what it holds, and says whether Novi answered |
 * | `/draft` | Calls the tool that drafts; where Novi says to ask for that first, sends the browser there |
 *
 * Once it listens it prints its address as `NOVI_WALKTHROUGH_APP`, then
 * `ready`.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { Kept } from "./sdk-app.ts";

const NAME = "Desk app";

const at = process.argv.indexOf("--base");
const base = at === -1 ? undefined : process.argv[at + 1];
if (!base) throw new Error("Give --base, Novi's address.");
const endpoint = new URL("/mcp", base);

interface Asked {
  kept: Kept;
  transport: StreamableHTTPClientTransport;
}

/** The app's connection, which it has until its person allows it another. */
let connection: Asked | null = null;
/** What its person was last sent to Novi for. */
let asking: Asked | null = null;

const clientOf = (kept: Kept) => ({
  client: new Client({ name: NAME, version: "1.0" }),
  transport: new StreamableHTTPClientTransport(endpoint, { authProvider: kept }),
});

/**
 * Asks Novi for a way in, as the app it registered as the first time;
 * returns where the person is to be sent.
 */
async function begin(callback: string): Promise<URL> {
  const kept = new Kept(NAME, callback);
  kept.info = asking?.kept.info;
  const { client, transport } = clientOf(kept);
  const refused = await client.connect(transport).then(
    () => null,
    (error: unknown) => error,
  );
  if (!(refused instanceof UnauthorizedError) || !kept.sent) {
    throw new Error("Novi did not ask for a sign-in.", { cause: refused });
  }
  asking = { kept, transport };
  return kept.sent;
}

/** Takes the answer Novi sent the browser back with; returns what to tell the person. */
async function finish(answer: URLSearchParams): Promise<string> {
  if (!asking) return "Nobody was asked.";
  const { kept, transport } = asking;
  if (answer.get("state") !== kept.lastState) return "This is the answer to another question.";
  if (answer.get("error") === "access_denied") return "You declined.";
  await transport.finishAuth(answer);
  connection = asking;
  return `Connected to Novi for: ${kept.held?.scope}.`;
}

/** Calls a tool as the app would for its person; returns what to tell them. */
async function ask(): Promise<string> {
  if (!connection) return "Not connected.";
  const { client, transport } = clientOf(connection.kept);
  try {
    await client.connect(transport);
    const answer = await client.callTool({ name: "list_data_sources", arguments: {} });
    return answer.isError ? "Novi answered with an error." : "Novi answered.";
  } catch (error) {
    if (error instanceof UnauthorizedError) return "Novi refused: it has to ask again.";
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Calls the tool that drafts, with nothing to draft: returns where Novi has
 * the person sent to allow it, or, once they have, that Novi answered.
 */
async function draft(): Promise<URL | string> {
  if (!connection) return "Not connected.";
  const { kept } = connection;
  const { client, transport } = clientOf(kept);
  try {
    await client.connect(transport);
    await client.callTool({ name: "draft_question", arguments: {} });
    await client.close();
    return "Novi answered.";
  } catch (error) {
    if (!(error instanceof UnauthorizedError) || !kept.sent) throw error;
    asking = { kept, transport };
    return kept.sent;
  }
}

const page = (text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${NAME}</title><link rel="icon" href="data:,"></head><body><h1>${NAME}</h1><p>${text}</p></body></html>`;

const server = createServer((request, response) => {
  const { port } = server.address() as AddressInfo;
  const own = `http://127.0.0.1:${port}`;
  const url = new URL(request.url ?? "/", own);
  const say = (text: string, status = 200) =>
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page(text));
  const answer = async () => {
    if (url.pathname === "/") return say('<a href="/connect">Connect Novi</a>');
    if (url.pathname === "/callback") return say(await finish(url.searchParams));
    if (url.pathname === "/ask") return say(await ask());
    if (url.pathname === "/draft") {
      const came = await draft();
      return typeof came === "string"
        ? say(came)
        : response.writeHead(302, { location: came.href }).end();
    }
    if (url.pathname !== "/connect") return say("There is nothing here.", 404);
    const to = await begin(`${own}/callback`);
    if (url.searchParams.get("as") === "stranger") {
      to.searchParams.set("redirect_uri", "https://desk-app.example/callback");
    }
    return response.writeHead(302, { location: to.href }).end();
  };
  answer().catch((error: unknown) => {
    console.error(error);
    say("Something went wrong.", 500);
  });
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  console.log(`export NOVI_WALKTHROUGH_APP=http://127.0.0.1:${port}`);
  console.log("ready");
});

const stop = () => {
  server.close(() => process.exit(0));
  server.closeAllConnections();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
