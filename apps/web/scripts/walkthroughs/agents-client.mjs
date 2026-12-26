// An agent's connection to a running Novi, for the preparations that need
// what an agent makes: drafts come through the Model Context Protocol
// endpoint alone, as an outside client sends them.

/** Sends one request with the headers a change needs; returns the JSON answer or throws. */
async function send(base, cookie, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      Origin: base,
      "X-Novi-Request": "1",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
  return { json, response };
}

/**
 * One JSON-RPC request to the agents' endpoint with a bearer token, as a
 * client of the 2025-11-25 revision sends it, statelessly; its answer comes
 * as JSON or as one event of a stream.
 */
async function mcp(base, token, id, method, params) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method}: ${response.status} ${text}`);
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(
        text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join(""),
      )
    : JSON.parse(text);
  if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
  return json.result;
}

/**
 * Turns agents on and makes a token of the administrator's
 * (NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD) with `scopes`.
 * Resolves with `tool(name, args)`, which calls a tool with it, and the
 * sample data source as the agent sees it.
 */
export async function connectAgent(base, scopes) {
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const signIn = await send(base, null, "POST", "/api/v1/auth/sign-in", { email, password });
  const cookie = signIn.response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const api = (method, path, body) =>
    send(base, cookie, method, path, body).then((answer) => answer.json);

  const read = await api("GET", "/api/v1/agents/settings");
  await api("PUT", "/api/v1/agents/settings", {
    revision: read.revision,
    settings: { ...read.settings, enabled: true },
  });
  // Making a token asks for the person's password again.
  const { secret } = await api("POST", "/api/v1/me/tokens", {
    password,
    name: "Walkthrough agent",
    scopes,
  });

  let id = 0;
  await mcp(base, secret, ++id, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "Walkthrough client", version: "1.0" },
  });
  const tool = async (name, args) => {
    const result = await mcp(base, secret, ++id, "tools/call", { name, arguments: args });
    if (result.isError) {
      throw new Error(`${name}: ${JSON.stringify(result.structuredContent ?? result.content)}`);
    }
    return result.structuredContent;
  };
  const sources = await tool("list_data_sources", {});
  const sample =
    sources.data.dataSources.find((source) => source.name === "Sample data") ??
    sources.data.dataSources[0];
  if (!sample) throw new Error("There is no data source to draft on.");
  return { tool, sample };
}
