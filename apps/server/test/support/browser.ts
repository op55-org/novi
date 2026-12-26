import {
  type ErrorBody,
  type RouteContract,
  type RouteInput,
  type RouteResponse,
  routeUrl,
} from "@novi/core";
import type { NoviApp } from "../../src/app.ts";
import { ORIGIN } from "./server.ts";

/**
 * A browser for sign-in tests: a jar of cookies kept by name and path as a
 * browser keeps them, Novi's routes called through `app.request`, and the
 * test provider's pages fetched over the network, redirects followed by
 * hand so each step can be seen.
 */

interface Cookie {
  value: string;
  path: string;
  /** In lower case; `lax` when absent. */
  sameSite?: string;
  /** How long it was set to last, in seconds. */
  maxAge?: number;
}

export interface Visit {
  status: number;
  location: string | null;
  body: string;
}

export class Browser {
  readonly jar = new Map<string, Cookie>();
  /** The address its connections come from: its own, or the proxy's in front of Novi. */
  ip: string;
  /** Headers added to every request on its way, as such a proxy adds them. */
  added: Record<string, string>;
  readonly #novi: Pick<NoviApp, "app">;
  readonly #origin: string;

  /** `origin` is where Novi is, when its site address is not the tests' own. */
  constructor(
    novi: Pick<NoviApp, "app">,
    options: { ip?: string; origin?: string; added?: Record<string, string> } = {},
  ) {
    this.#novi = novi;
    this.ip = options.ip ?? "203.0.113.20";
    this.#origin = options.origin ?? ORIGIN;
    this.added = options.added ?? {};
  }

  /**
   * The cookies a request to `path` carries: every one when it is opened or
   * led to, and only those marked `SameSite=None` when a page of another
   * site posts it.
   */
  cookieHeader(path: string, postedFromElsewhere = false): string | null {
    const sent = [...this.jar.entries()]
      .filter(
        ([, cookie]) =>
          path === cookie.path ||
          path.startsWith(`${cookie.path.replace(/\/$/, "")}/`) ||
          cookie.path === "/",
      )
      .filter(([, cookie]) => !postedFromElsewhere || cookie.sameSite === "none")
      .map(([name, cookie]) => `${name}=${cookie.value}`);
    return sent.length === 0 ? null : sent.join("; ");
  }

  /** Every cookie whose name starts with `prefix`. */
  cookies(prefix: string): string[] {
    return [...this.jar.keys()].filter((name) => name.startsWith(prefix));
  }

  #keep(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(";");
      const at = (pair ?? "").indexOf("=");
      const name = (pair ?? "").slice(0, at).trim();
      const value = (pair ?? "").slice(at + 1).trim();
      const attribute = (key: string) =>
        attributes
          .map((a) => a.trim())
          .find((a) => a.toLowerCase().startsWith(`${key}=`))
          ?.slice(key.length + 1);
      const path = attribute("path") ?? "/";
      const sameSite = attribute("samesite")?.toLowerCase() ?? "lax";
      const secure = attributes.some((a) => a.trim().toLowerCase() === "secure");
      // A browser takes neither over plain http, nor `SameSite=None` without `Secure`.
      if (secure && !this.#origin.startsWith("https:")) continue;
      if (sameSite === "none" && !secure) continue;
      const gone = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
      if (gone) this.jar.delete(name);
      else {
        const maxAge = attribute("max-age");
        this.jar.set(name, {
          value,
          path,
          sameSite,
          ...(maxAge === undefined ? {} : { maxAge: Number(maxAge) }),
        });
      }
    }
  }

  async #request(path: string, init: RequestInit, postedFromElsewhere = false): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = this.cookieHeader(new URL(path, this.#origin).pathname, postedFromElsewhere);
    if (cookie) headers.set("cookie", cookie);
    for (const [name, value] of Object.entries(this.added)) headers.set(name, value);
    const response = await this.#novi.app.request(
      path,
      { ...init, headers },
      { incoming: { socket: { remoteAddress: this.ip } } },
    );
    this.#keep(response);
    return response;
  }

  /** Calls one of Novi's routes as the web app does. */
  async call<R extends RouteContract>(
    route: R,
    input: RouteInput<R>,
  ): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = {};
    if (route.method !== "GET") {
      headers.origin = this.#origin;
      headers["x-novi-request"] = "1";
    }
    if (input.body !== undefined) headers["content-type"] = "application/json";
    const response = await this.#request(
      routeUrl(
        route.path,
        input.params as Record<string, string> | undefined,
        input.query as Record<string, unknown> | undefined,
      ),
      {
        method: route.method,
        headers,
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      },
    );
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON.
    }
    return { status: response.status, body };
  }

  async ok<R extends RouteContract>(route: R, input: RouteInput<R>): Promise<RouteResponse<R>> {
    const answer = await this.call(route, input);
    if (answer.status !== 200) {
      throw new Error(
        `${route.method} ${route.path} answered ${answer.status}: ${JSON.stringify(answer.body)}`,
      );
    }
    return answer.body as RouteResponse<R>;
  }

  async fails<R extends RouteContract>(
    route: R,
    input: RouteInput<R>,
  ): Promise<ErrorBody["error"]> {
    const answer = await this.call(route, input);
    if (answer.status === 200) throw new Error(`${route.method} ${route.path} succeeded.`);
    return (answer.body as ErrorBody).error;
  }

  /** Opens an address: Novi's through the app, anyone else's over the network. Follows no redirect. */
  async visit(url: string): Promise<Visit> {
    const target = new URL(url, this.#origin);
    const response =
      target.origin === this.#origin
        ? await this.#request(`${target.pathname}${target.search}`, { method: "GET" })
        : await fetch(target, { redirect: "manual" });
    return {
      status: response.status,
      location: response.headers.get("location"),
      body: await response.text(),
    };
  }

  /**
   * Posts a form to an address of Novi's, as a page at `from` has the
   * browser do: another site's when absent. The same host is the same
   * site, whatever the port. A body that is text is sent as it is.
   */
  async post(
    url: string,
    form: Record<string, string> | string,
    options: { from?: string; contentType?: string } = {},
  ): Promise<Visit> {
    const target = new URL(url, this.#origin);
    if (target.origin !== this.#origin) throw new Error("Only Novi's addresses are posted to.");
    const from = new URL(options.from ?? "https://login.elsewhere.test");
    const elsewhere = from.protocol !== target.protocol || from.hostname !== target.hostname;
    const response = await this.#request(
      `${target.pathname}${target.search}`,
      {
        method: "POST",
        headers: {
          "content-type": options.contentType ?? "application/x-www-form-urlencoded",
          origin: from.origin,
          "sec-fetch-site": elsewhere ? "cross-site" : "same-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
        body: typeof form === "string" ? form : new URLSearchParams(form).toString(),
      },
      elsewhere,
    );
    return {
      status: response.status,
      location: response.headers.get("location"),
      body: await response.text(),
    };
  }

  /**
   * Follows redirects from `url` until one leads to a page (or back to
   * Novi's own pages, which the web app would draw); returns the last
   * step and where it was.
   */
  async follow(url: string, limit = 10): Promise<Visit & { url: string }> {
    let current = new URL(url, this.#origin).href;
    for (let step = 0; step < limit; step++) {
      const visit = await this.visit(current);
      if (visit.location === null || visit.status < 300 || visit.status >= 400) {
        return { ...visit, url: current };
      }
      const next = new URL(visit.location, current);
      // The web app's pages (not the callback) are where a browser would stop and draw.
      if (next.origin === this.#origin && !/^\/auth\/[^/]+\/callback$/.test(next.pathname)) {
        return { ...visit, url: next.href };
      }
      current = next.href;
    }
    throw new Error("Too many redirects.");
  }
}
