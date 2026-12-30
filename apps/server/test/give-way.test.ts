import { setImmediate as nextRound } from "node:timers/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { givingWay } from "../src/services/give-way.ts";

/** Work beside others: who else waits for a turn, and a clock that goes on only when it is told to. */
describe("work that gives way to others", () => {
  let clock: number;
  /** Another's request, waiting for a turn; whether it has had one. */
  const another = () => {
    const request = { served: false };
    setImmediate(() => {
      request.served = true;
    });
    return request;
  };
  beforeEach(() => {
    clock = 0;
  });

  it("lets them in once 5 ms have gone, however many steps those were", async () => {
    const giveWay = givingWay(() => clock);
    const other = another();
    for (let step = 0; step < 100; step++) await giveWay();
    expect(other.served).toBe(false);
    clock += 5;
    await giveWay();
    expect(other.served).toBe(true);
    // From then on the time is counted anew.
    const next = another();
    await giveWay();
    expect(next.served).toBe(false);
  });

  it("gives no turn after a step that waited, when they had theirs", async () => {
    const giveWay = givingWay(() => clock);
    await giveWay();
    await nextRound();
    clock += 50;
    const other = another();
    await giveWay();
    expect(other.served).toBe(false);
    clock += 5;
    await giveWay();
    expect(other.served).toBe(true);
  });
});
