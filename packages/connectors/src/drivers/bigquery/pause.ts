/** Resolves after `ms`, or as soon as `signal` aborts; whoever waits checks which. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Waits for `work`, but no longer than `ms`, nor once `signal` aborts: whoever waits checks which it was. */
export async function atMost(
  ms: number,
  work: Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  await Promise.race([work, pause(ms, signal)]);
}
