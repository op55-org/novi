import { describe, expect, it } from "vitest";
import {
  AGENT_SCOPES,
  type AgentScope,
  appMayConnect,
  CONNECT_PATH,
  completeScopes,
  connectRequestSchema,
  isThisComputer,
  MAX_CONNECT_QUERY,
  MAX_REDIRECT_ADDRESS,
  redirectAddressProblem,
  safeReturnPath,
  sameRedirectAddress,
  withNeededScopes,
} from "../src/index.ts";

/**
 * Where an app may be sent back to: `https`, or the person's own computer;
 * one spelling, compared character for character, a port of that computer
 * apart. And that a request to connect fits the path a sign-in returns to.
 */

describe("an address an app may be sent back to", () => {
  it.each([
    "https://claude.example/callback",
    "https://claude.example",
    "https://claude.example:8443/callback?tenant=1&x=%2F",
    "https://xn--80ak6aa92e.example/callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.1:33418",
    "http://127.0.0.1:33418/",
    "http://localhost:3118/callback",
    "http://[::1]:9000/callback",
  ])("is %s", (address) => {
    expect(redirectAddressProblem(address)).toBeNull();
  });

  it.each([
    ["plain http elsewhere", "http://claude.example/callback"],
    ["plain http on a private address", "http://192.168.1.5/callback"],
    ["another loopback address, which no app is told to use", "http://127.0.0.2/callback"],
    ["a name that only begins like this computer", "http://localhost.evil.test/callback"],
    ["this computer as a user name", "http://127.0.0.1:80@evil.test/callback"],
    ["this computer's name with a dot at its end", "http://localhost./callback"],
    ["an app's own scheme", "cursor://anysphere/callback"],
    ["a script", "javascript:alert(1)"],
    ["a scheme in capitals", "HTTPS://claude.example/callback"],
    ["a fragment", "https://claude.example/callback#x"],
    ["an empty fragment", "https://claude.example/callback#"],
    ["a user name", "https://ana@claude.example/callback"],
    ["an empty user name", "https://@claude.example/callback"],
    ["a password", "https://ana:pw@claude.example/callback"],
    ["a backslash", "https://claude.example\\@evil.test/callback"],
    ["a blank", "https://claude.example/call back"],
    ["a line break", "https://claude.example/call\nback"],
    ["a letter outside ASCII", "https://clаude.example/callback"],
    ["no host", "https:///callback"],
    ["a port there is none of", "https://claude.example:99999/callback"],
    ["a path alone", "/callback"],
    ["nothing", ""],
    ["more than is read", `https://claude.example/${"a".repeat(MAX_REDIRECT_ADDRESS)}`],
  ])("is not one with %s", (_, address) => {
    expect(redirectAddressProblem(address)).not.toBeNull();
  });
});

describe("the same address", () => {
  const known = "https://claude.example/callback";
  it("is the same text", () => {
    expect(sameRedirectAddress(known, known)).toBe(true);
  });

  it.each([
    ["the host's case", "https://Claude.example/callback"],
    ["the path's case", "https://claude.example/Callback"],
    ["a dot after the host", "https://claude.example./callback"],
    ["the port it has anyway", "https://claude.example:443/callback"],
    ["another port", "https://claude.example:8443/callback"],
    ["a slash after it", "https://claude.example/callback/"],
    ["a longer path", "https://claude.example/callback/../evil"],
    ["a query", "https://claude.example/callback?next=https://evil.test"],
    ["an empty query", "https://claude.example/callback?"],
    ["a fragment", "https://claude.example/callback#evil"],
    ["a user name", "https://claude.example@evil.test/callback"],
    ["an encoded character", "https://claude.example/%63allback"],
    ["a subdomain", "https://evil.claude.example/callback"],
    ["plain http", "http://claude.example/callback"],
  ])("differs by %s", (_, asked) => {
    expect(sameRedirectAddress(known, asked)).toBe(false);
  });

  it("on the person's own computer is any port of it, and nothing else that differs", () => {
    const here = "http://127.0.0.1:3000/callback";
    expect(sameRedirectAddress(here, "http://127.0.0.1:49152/callback")).toBe(true);
    expect(sameRedirectAddress(here, "http://127.0.0.1/callback")).toBe(true);
    expect(sameRedirectAddress("http://[::1]/callback", "http://[::1]:49152/callback")).toBe(true);
    expect(sameRedirectAddress("http://localhost/x", "http://localhost:1/x")).toBe(true);
    for (const other of [
      "http://localhost:3000/callback",
      "http://[::1]:3000/callback",
      "http://127.0.0.1:3000/other",
      "http://127.0.0.1:3000/callback?x=1",
      "http://127.0.0.1:3000/callback#x",
      "http://127.0.0.1:99999/callback",
      "http://127.0.0.1:3000@evil.test/callback",
      "https://127.0.0.1:3000/callback",
    ]) {
      expect(sameRedirectAddress(here, other), other).toBe(false);
    }
  });

  it("is not another port anywhere but there", () => {
    expect(sameRedirectAddress("https://127.0.0.1:1/x", "https://127.0.0.1:2/x")).toBe(false);
  });

  it("tells this computer's addresses from every other", () => {
    expect(isThisComputer("http://localhost:3118/callback")).toBe(true);
    expect(isThisComputer("https://localhost:3118/callback")).toBe(false);
    expect(isThisComputer("http://localhost.evil.test/")).toBe(false);
  });
});

describe("a request to connect", () => {
  it("at its longest still fits the path a sign-in comes back to", () => {
    const request = `r.${"A".repeat(Math.ceil((MAX_CONNECT_QUERY * 4) / 3))}`;
    expect(connectRequestSchema.safeParse(request).success).toBe(true);
    const path = `${CONNECT_PATH}?request=${request}`;
    expect(safeReturnPath(path)).toBe(path);
  });
});

describe("the scopes an app asks for", () => {
  it("bring those they need, so what is offered is always a set a token can hold", () => {
    expect(withNeededScopes([])).toEqual(["content:read"]);
    expect(withNeededScopes(["data:sql"])).toEqual(["content:read", "data:read", "data:sql"]);
    expect(withNeededScopes(["content:publish"])).toEqual([
      "content:read",
      "drafts:write",
      "content:publish",
    ]);
    for (const scope of AGENT_SCOPES) {
      const held: AgentScope[] = withNeededScopes([scope]);
      expect(completeScopes(held)).toEqual({ ok: true, scopes: held });
    }
  });
});

describe("which apps may connect", () => {
  it.each([
    [{ documents: true, registration: true }, [true, true, true]],
    [{ documents: false, registration: true }, [false, true, true]],
    [{ documents: true, registration: false }, [true, false, true]],
    [{ documents: false, registration: false }, [false, false, true]],
  ])("with %o are, by document, by themselves, and by hand, %o", (ways, may) => {
    expect(
      (["document", "dynamic", "registered"] as const).map((kind) => appMayConnect(kind, ways)),
    ).toEqual(may);
  });
});
