import { type ExecutionFailure, NoviError } from "@novi/core/engine";

import { EngineRestarted, executionFailure, readExecutionFailure } from "../errors.ts";

/** The two ends of the pipe run the same build. Only explicitly supplied methods can be called. */
export type Methods<T> = { [K in keyof T]: (...args: never[]) => unknown };

type Message =
  | { id: number; method: string; args: unknown[] }
  | { id: number; value: unknown }
  | { id: number; failure: ExecutionFailure };

/** Failure of a whole host, including statements beside the one that made it fail. */
export function restarted(): EngineRestarted {
  return new EngineRestarted();
}

/**
 * Both peers can make calls, even while answering another call. In particular a
 * driver can await a file check (or permission to read more) in the middle of
 * opening a cursor. Each direction owns its own sequence of request numbers.
 */
export class Channel<Remote extends Methods<Remote>> {
  #next = 0;
  #waiting = new Map<number, { resolve(value: unknown): void; reject(error: NoviError): void }>();
  #send: ((message: Message) => void) | null;
  /** Why the process ended, for calls made after, where there is more to say than that it did. */
  #why: NoviError | undefined;

  constructor(send: (message: Message) => void) {
    this.#send = send;
  }

  /** A call owns its answer until it arrives or the process ends. */
  call<K extends keyof Remote & string>(
    method: K,
    ...args: Parameters<Remote[K]>
  ): Promise<Awaited<ReturnType<Remote[K]>>> {
    const id = ++this.#next;
    return new Promise<unknown>((resolve, reject) => {
      if (!this.#send) return reject(this.#why ?? restarted());
      this.#waiting.set(id, { resolve, reject });
      this.#send({ id, method, args });
    }) as Promise<Awaited<ReturnType<Remote[K]>>>;
  }

  /** Dispatch one message from the other end of this private channel. */
  async receive<Local extends Methods<Local>>(message: Message, local: Local): Promise<void> {
    const { id } = message;
    if ("method" in message) {
      const method = message.method as keyof Local;
      if (!Object.hasOwn(local, method)) throw restarted();
      try {
        const value = await local[method](...(message.args as never[]));
        this.#send?.({ id, value });
      } catch (error) {
        // Neither a binding's exception nor its stack belongs on the channel.
        const failure = error instanceof NoviError ? error : restarted();
        this.#send?.({ id, failure: executionFailure(failure) });
      }
      return;
    }
    const waiting = this.#waiting.get(id);
    if (!waiting) return;
    if ("failure" in message) {
      waiting.reject(readExecutionFailure(message.failure));
    } else {
      waiting.resolve(message.value);
    }
    this.#waiting.delete(id);
  }

  /** Reject every unanswered call, including those made while starting, and later ones, with `why`. Returns how many. */
  end(why?: NoviError): number {
    this.#send = null;
    this.#why = why;
    const unanswered = this.#waiting.size;
    for (const { reject } of this.#waiting.values()) reject(why ?? restarted());
    this.#waiting.clear();
    return unanswered;
  }
}
