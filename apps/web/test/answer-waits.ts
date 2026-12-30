import { act } from "@testing-library/react";
import { vi } from "vitest";
import { ANSWER_WAIT_MS } from "../src/app/saving.tsx";

/** From here on, a wait for an answer is over when the returned function is called, not by the clock. */
export function answerWaits() {
  const real = globalThis.setTimeout;
  const waits: (() => void)[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
    if (ms !== ANSWER_WAIT_MS) return real(run, ms);
    waits.push(run);
    return real(() => {}, 0);
  }) as typeof setTimeout);
  return () =>
    act(() => {
      for (const over of waits.splice(0)) over();
    });
}
