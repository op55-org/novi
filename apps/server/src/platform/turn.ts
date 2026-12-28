/** What one holder has at a time in this process: the others wait for it, in the order they asked. */
export interface Turn {
  /**
   * Waits for the turn, and returns what gives it back, which may be called
   * more than once. Throws the signal's reason if that aborts first: whoever
   * waited then has no turn, and holds up none.
   */
  take(signal: AbortSignal): Promise<() => void>;
}

export function createTurn(): Turn {
  /** Settles once everyone who asked so far has given it back, or stopped waiting. */
  let free: Promise<void> = Promise.resolve();
  return {
    async take(signal) {
      const before = free;
      let giveBack = () => {};
      const over = new Promise<void>((resolve) => {
        giveBack = resolve;
      });
      free = before.then(() => over);
      let stop = () => {};
      try {
        await new Promise<void>((resolve, reject) => {
          stop = () => reject(signal.reason);
          if (signal.aborted) stop();
          signal.addEventListener("abort", stop, { once: true });
          void before.then(resolve);
        });
        signal.throwIfAborted();
      } catch (error) {
        giveBack();
        throw error;
      } finally {
        signal.removeEventListener("abort", stop);
      }
      return giveBack;
    },
  };
}
