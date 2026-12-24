import type { Me } from "@novi/core";
import { hashKey, type QueryClient } from "@tanstack/react-query";
import { type RouterHistory, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { meQuery } from "../api/queries.ts";
import { safeNext } from "../features/auth/next.ts";
import { useLatest } from "../ui/refs.ts";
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
 *
 * A draft belongs to its person, not to the session. When the session ends
 * without their asking (it expired, or was ended elsewhere, and a request
 * found out), the tab's store keeps their drafts and whose they are, after
 * the pages showing unsaved work have put it there (`useKeepOnEnd`); the
 * rest goes at once. Signing in again as them goes back to where they
 * were. Anyone else's sign-in forgets the store before anything reads it,
 * and so does the person's own sign-out, in this tab or another.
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
  /**
   * Forgets what the browser keeps for whoever was signed in: their recent
   * choices, and their drafts with whose they are unless `drafts` is false.
   */
  forget: (options: { drafts: boolean }) => void;
  /**
   * What the browser keeps is `person`'s from now on: kept for anyone else,
   * it is forgotten first (someone else signing in after a session ended,
   * a tab restored after someone else signed in).
   */
  claim: (person: string) => void;
  /**
   * The session ended without the person's asking, and the pages have put
   * their unsaved work in the store: it waits for their next sign-in, which
   * the sign-in page says. `work` is whether a page held unsaved work.
   */
  wait: (work: boolean) => void;
  tabs: TabChannel;
}

/**
 * Puts a page's unsaved work in the tab's store as the session ends without
 * the person's asking; true when the page held unsaved work, which then
 * waits for their next sign-in.
 */
export type Keeper = () => boolean | undefined;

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
  /**
   * The session ended without the person's asking: the pages put their
   * unsaved work in the store, and the store keeps it for their next sign-in.
   */
  unasked?: boolean;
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
  /** What puts each page's unsaved work in the store when the session ends unasked. */
  readonly #keepers = new Set<Keeper>();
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

  /** This tab signed out, as the person asked: start clean at sign-in, their drafts forgotten. */
  signedOut(): Promise<void> {
    return this.#change({ person: null, to: "/auth/sign-in", tell: { kind: "signed-out" } });
  }

  /**
   * A request found the session over, which the person did not ask for:
   * start clean at sign-in, which comes back here, with their drafts kept.
   */
  ended(): Promise<void> {
    if (this.#person === null) return Promise.resolve();
    return this.#change({
      person: null,
      to: this.#signInHere(),
      tell: { kind: "ended" },
      unasked: true,
    });
  }

  /**
   * Has `keeper` put a page's unsaved work in the tab's store when the
   * session ends without the person's asking, while the page is still
   * drawn; until the returned function is called.
   */
  keepOnEnd(keeper: Keeper): () => void {
    this.#keepers.add(keeper);
    return () => {
      this.#keepers.delete(keeper);
    };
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
    if (change.unasked && !this.#view.leaving) {
      let work = false;
      for (const keeper of [...this.#keepers]) {
        try {
          if (keeper() === true) work = true;
        } catch {
          // A page that cannot keep its work does not stop the others, or the change.
        }
      }
      this.#options.wait(work);
    }
    if (!this.#view.leaving) this.#set({ ...this.#view, leaving: true });
    await this.#gone();
    if (number !== this.#changes) return;

    const old = this.#view;
    this.#unwatch();
    void old.queryClient.cancelQueries();
    this.#options.endRequests();
    old.queryClient.clear();
    // The drafts stay for the person whose session ended unasked, and for a sign-in, which
    // claims them: whose they are decides, and anyone else's are forgotten before anything reads.
    this.#options.forget({ drafts: change.person === null && !change.unasked });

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
    // The browser is signed in as someone else now, or as this tab's person again, and no tab
    // said so.
    void this.#change({ person, to: this.#whereFor(person) });
  }

  #heard(message: TabMessage): void {
    if (message.kind === "signed-out" || message.kind === "ended") {
      if (this.#person === null) {
        // At sign-in already, with drafts kept from a session that ended: the person's own
        // sign-out elsewhere forgets them too.
        if (message.kind === "signed-out") this.#options.forget({ drafts: true });
        return;
      }
      void this.#change({
        person: null,
        to: this.#signInHere(),
        unasked: message.kind === "ended",
      });
      return;
    }
    if (this.#person === message.person) return;
    void this.#change({ person: message.person, to: this.#whereFor(message.person) });
  }

  /**
   * Where a sign-in this tab did not make takes it: at sign-in, back to
   * where its own sign-in would have; anywhere else, home.
   */
  #whereFor(person: string): string {
    return this.#person === null && this.#last === person
      ? (safeNext(this.#nextOfSignIn()) ?? "/")
      : "/";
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

/**
 * For a page that holds unsaved work, kept in the tab's store or outside it
 * (a dashboard being edited): `keep` puts it there when the session ends
 * without the person's asking, so their next sign-in brings it back, and
 * says whether there was any. It is called with the page as it is then.
 */
export function useKeepOnEnd(keep: Keeper): void {
  const session = useRouter().options.context.session;
  const latest = useLatest(keep);
  useEffect(() => session.keepOnEnd(() => latest.current()), [session]);
}
