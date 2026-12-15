import { type ErrorBody, errorBodySchema, NoviError } from "@novi/core/engine";

import { EngineInterrupted, EngineRestarted } from "../errors.ts";

/** The two ends of the pipe run the same build. Only explicitly supplied methods can be called. */
export type Methods<T> = { [K in keyof T]: (...args: never[]) => unknown };

type Message =
  | { id: number; method: string; args: unknown[] }
  | { id: number; value: unknown }
  | { id: number; failure: ErrorBody; engine?: "restarted" | "interrupted" | undefined };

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
      if (!this.#send) return reject(restarted());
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
        this.#send?.({
          id,
          failure: failure.toBody(),
          engine:
            failure instanceof EngineRestarted
              ? "restarted"
              : failure instanceof EngineInterrupted
                ? "interrupted"
                : undefined,
        });
      }
      return;
    }
    const waiting = this.#waiting.get(id);
    if (!waiting) return;
    if ("failure" in message) {
      const { error } = errorBodySchema.parse(message.failure);
      if (message.engine === "restarted") waiting.reject(restarted());
      else if (message.engine === "interrupted") waiting.reject(new EngineInterrupted());
      else waiting.reject(new NoviError(error.code, error.message, { details: error.details }));
    } else {
      waiting.resolve(message.value);
    }
    this.#waiting.delete(id);
  }

  /** Reject every unanswered call, including those made while starting. Returns how many. */
  end(): number {
    this.#send = null;
    const unanswered = this.#waiting.size;
    for (const { reject } of this.#waiting.values()) reject(restarted());
    this.#waiting.clear();
    return unanswered;
  }
}
