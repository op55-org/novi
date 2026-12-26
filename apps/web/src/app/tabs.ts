/**
 * How tabs of one browser tell each other that its session ended or
 * changed: they share one cookie, so what happens in one happens to all.
 * A `BroadcastChannel` where the browser has one; otherwise a key in local
 * storage, whose changes other tabs hear as `storage` events.
 */

/**
 * What a tab tells the others: the person signed out, their session ended
 * without their asking (a request found it over), or someone signed in.
 */
export type TabMessage =
  | { kind: "signed-out" }
  | { kind: "ended" }
  | { kind: "signed-in"; person: string };

export interface TabChannel {
  /** Tells every other tab of this browser. */
  post(message: TabMessage): void;
  /** Hears what other tabs tell; returns what stops listening. */
  listen(handler: (message: TabMessage) => void): () => void;
  close(): void;
}

const NAME = "novi.session";

declare global {
  interface Window {
    /**
     * The channel `public/first.js` listened on before it asked who is
     * signed in, until the app goes on with it. What another tab told since
     * is heard by one or the other: a channel of the app's own would miss
     * what was told before it was opened.
     */
    noviTabs?: BroadcastChannel | undefined;
  }
}

/** A message as another tab sent it, or null when it is not one. */
function read(data: unknown): TabMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const { kind, person } = data as Record<string, unknown>;
  if (kind === "signed-out" || kind === "ended") return { kind };
  if (kind === "signed-in" && typeof person === "string" && person !== "") return { kind, person };
  return null;
}

/** The channel between this browser's tabs. */
export function browserTabs(): TabChannel {
  if (typeof BroadcastChannel === "function") {
    const channel = window.noviTabs ?? new BroadcastChannel(NAME);
    window.noviTabs = undefined;
    return {
      post: (message) => channel.postMessage(message),
      listen(handler) {
        const hear = (event: MessageEvent) => {
          const message = read(event.data);
          if (message) handler(message);
        };
        channel.addEventListener("message", hear);
        return () => channel.removeEventListener("message", hear);
      },
      close: () => channel.close(),
    };
  }
  const listeners = new Set<() => void>();
  return {
    post(message) {
      try {
        // A new value each time, so the same message twice is heard twice;
        // removed at once, since only the change is the message.
        localStorage.setItem(
          NAME,
          JSON.stringify({ ...message, at: Date.now(), n: Math.random() }),
        );
        localStorage.removeItem(NAME);
      } catch {
        // Storage is off: other tabs learn from their next request.
      }
    },
    listen(handler) {
      const hear = (event: StorageEvent) => {
        if (event.key !== NAME || event.newValue === null) return;
        try {
          const message = read(JSON.parse(event.newValue));
          if (message) handler(message);
        } catch {
          // Not a message.
        }
      };
      window.addEventListener("storage", hear);
      const stop = () => window.removeEventListener("storage", hear);
      listeners.add(stop);
      return () => {
        listeners.delete(stop);
        stop();
      };
    },
    close() {
      for (const stop of [...listeners]) stop();
      listeners.clear();
    },
  };
}
