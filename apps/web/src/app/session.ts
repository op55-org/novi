import type { Me } from "@novi/core";
import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { RouterHistory } from "@tanstack/react-router";
import { meQuery } from "../api/queries.ts";
import { safeNext } from "../features/auth/next.ts";
import type { Toaster, ToastOptions } from "../ui/Toast.tsx";
import type { AppRouter } from "./router.tsx";
import type { TabChannel, TabMessage } from "./tabs.ts";

/**
 * Everything a page holds belongs to one session: the answers it cached,
 * the requests on their way, drafts kept in the browser, toasts and their
 * actions, what the router loaded, and what is drawn. When the session
 * ends or changes, in this tab or another (a sign out, a sign in, a request
 * that finds the session over, the browser signed in as someone else), the
 * page draws nothing, drops all of it, and starts clean at the right place
 * with a new cache and router. Tabs tell each other (`tabs.ts`), and a tab
 * that sees a different person answer for "me" starts clean as well.
 */

/** One session's own cache and router, made new each time the page starts clean. */
export interface SessionParts {
  queryClient: QueryClient;
  router: AppRouter;
}

/** What the page draws. */
export interface SessionView extends SessionParts {
  /** Raised each time the page starts clean: what was drawn for one is not drawn for the next. */
  epoch: number;
  /** Between sessions: draw nothing, so nothing of the last one acts. */
  leaving: boolean;
}

export interface SessionOptions {
  history: RouterHistory;
  /** Makes a session's cache and router. */
  start: (session: Session) => SessionParts;
  toaster: Toaster;
  /** Stops every request on its way and disowns its answer. */
  endRequests: () => void;
  /** Forgets what the browser keeps for whoever was signed in: drafts, recent choices. */
  forget: () => void;
  /**
   * What the browser keeps is `person`'s from now on: kept for anyone else,
   * it is forgotten (a tab restored after someone else signed in).
   */
  claim: (person: string) => void;
  tabs: TabChannel;
}

/** A change of session, and where the page starts after it. */
interface Change {
  /** Whom the page holds things for after it; null for no one. */
  person: string | null;
  /** Their answer for "me", when it is known already. */
  me?: Me;
  to: string;
  /** What to tell the other tabs. */
  tell?: TabMessage;
  /** A toast to show once the page has started clean. */
  notice?: ToastOptions | undefined;
}

/** The longest the page waits for what it drew to go before it starts clean anyway, in milliseconds. */
const LEAVE_WAIT_MS = 100;

const ME_HASH = hashKey(meQuery().queryKey);

export class Session {
  readonly #options: SessionOptions;
  #view: SessionView;
  readonly #listeners = new Set<() => void>();
  /** Whose things the page holds: a person's id, null for no one, undefined until known. */
  #person: string | null | undefined = undefined;
  /** Whom this tab last held things for, so a sign-in by them may go back where they were. */
  #last: string | undefined;
  /** Whether nothing is drawn now. */
  #left = false;
  #waiting: (() => void)[] = [];
  /** Raised by each change; a change that another followed gives way to it. */
  #changes = 0;
  #unwatch: () => void;
  readonly #unlisten: () => void;

  constructor(options: SessionOptions) {
    this.#options = options;
    const parts = options.start(this);
    this.#view = { ...parts, epoch: 0, leaving: false };
    this.#unwatch = this.#watch(parts.queryClient);
    this.#unlisten = options.tabs.listen((message) => this.#heard(message));
    options.toaster.setScope(0);
  }

  /** What the page draws now; the same object until it changes. */
  readonly view = (): SessionView => this.#view;

  /** Hears each change of what the page draws. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * Where `me`, signing in from a page that asked to go to `next`, goes:
   * there, unless this tab last held someone else's things.
   */
  whereAfterSignIn(me: Me, next: string | undefined): string {
    const safe = safeNext(next);
    if (safe === undefined) return "/";
    return this.#last === undefined || this.#last === me.user.id ? safe : "/";
  }

  /** This tab signed `me` in: start clean as them at `to`, with `notice` shown there. */
  signedIn(me: Me, to: string, notice?: ToastOptions): Promise<void> {
    return this.#change({
      person: me.user.id,
      me,
      to,
      tell: { kind: "signed-in", person: me.user.id },
      notice,
    });
  }

  /** This tab signed out: start clean at sign-in. */
  signedOut(): Promise<void> {
    return this.#change({ person: null, to: "/auth/sign-in", tell: { kind: "signed-out" } });
  }

  /** A request found the session over: start clean at sign-in, which comes back here. */
  ended(): Promise<void> {
    if (this.#person === null) return Promise.resolve();
    return this.#change({ person: null, to: this.#signInHere(), tell: { kind: "signed-out" } });
  }

  /** The server says no one is signed in: if the page held someone's things, their session ended. */
  foundNoOne(): void {
    if (typeof this.#person === "string") void this.ended();
    else this.#person = null;
  }

  /** What the page drew is gone; called by the page once it draws nothing. */
  readonly left = (): void => {
    this.#left = true;
    for (const done of this.#waiting.splice(0)) done();
  };

  /** Stops hearing other tabs. */
  close(): void {
    this.#unlisten();
    this.#unwatch();
    this.#options.tabs.close();
  }

  #set(view: SessionView): void {
    this.#view = view;
    for (const listener of [...this.#listeners]) listener();
  }

  /** Waits until the page draws nothing, or a short while when nothing draws it. */
  #gone(): Promise<void> {
    if (this.#left) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(() => {
        this.#waiting = this.#waiting.filter((each) => each !== done);
        resolve();
      }, LEAVE_WAIT_MS);
      this.#waiting.push(done);
    });
  }

  async #change(change: Change): Promise<void> {
    const number = ++this.#changes;
    if (!this.#view.leaving) this.#set({ ...this.#view, leaving: true });
    await this.#gone();
    if (number !== this.#changes) return;

    const old = this.#view;
    this.#unwatch();
    void old.queryClient.cancelQueries();
    this.#options.endRequests();
    old.queryClient.clear();
    this.#options.forget();

    this.#person = change.person;
    if (change.person !== null) {
      this.#last = change.person;
      this.#options.claim(change.person);
    }
    // Nothing that could block leaving is drawn now; the new router starts at `to`.
    this.#options.history.replace(change.to, undefined, { ignoreBlocker: true });
    const parts = this.#options.start(this);
    if (change.me) parts.queryClient.setQueryData(meQuery().queryKey, change.me);
    this.#unwatch = this.#watch(parts.queryClient);
    const epoch = old.epoch + 1;
    this.#options.toaster.setScope(epoch);
    this.#left = false;
    this.#set({ ...parts, epoch, leaving: false });
    if (change.tell) this.#options.tabs.post(change.tell);
    if (change.notice) this.#options.toaster.show(change.notice, epoch);
  }

  /** Notices whose answer "me" is, each time the cache gets one. */
  #watch(queryClient: QueryClient): () => void {
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      if (event.query.queryHash !== ME_HASH) return;
      const me = event.query.state.data as Me | undefined;
      if (me) this.#saw(me.user.id);
    });
  }

  #saw(person: string): void {
    if (this.#person === undefined) {
      this.#person = person;
      this.#last = person;
      this.#options.claim(person);
      return;
    }
    if (this.#person === person) return;
    // The browser is signed in as someone else now, and no tab said so.
    void this.#change({ person, to: "/" });
  }

  #heard(message: TabMessage): void {
    if (message.kind === "signed-out") {
      if (this.#person !== null) void this.#change({ person: null, to: this.#signInHere() });
      return;
    }
    if (this.#person === message.person) return;
    // At sign-in, go where this tab's own sign-in would have; anywhere else, start at home.
    const to =
      this.#person === null && this.#last === message.person
        ? (safeNext(this.#nextOfSignIn()) ?? "/")
        : "/";
    void this.#change({ person: message.person, to });
  }

  /** The sign-in page, asked to come back to where the page is now. */
  #signInHere(): string {
    const { router } = this.#view;
    const here = this.#options.history.location;
    const next = safeNext(here.pathname === "/setup" ? undefined : here.href);
    return router.buildLocation({ to: "/auth/sign-in", search: { next } }).href;
  }

  /** Where the sign-in page this tab shows was asked to go after. */
  #nextOfSignIn(): string | undefined {
    const { location } = this.#view.router.state;
    if (location.pathname !== "/auth/sign-in") return undefined;
    const next = (location.search as { next?: unknown }).next;
    return typeof next === "string" ? next : undefined;
  }
}
