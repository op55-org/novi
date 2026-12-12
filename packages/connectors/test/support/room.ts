import { NoviError } from "@novi/core";
import type { RunRoom } from "../../src/room.ts";

/** How a recording room answers a run that wants more than it holds. */
export type Grant =
  /** Grows at once to what was asked, and to take what is in hand, as a server with memory free does. */
  | "grow"
  /** Waits until what is taken is given back; refuses a take past what it holds. */
  | "wait"
  /** Refuses at once with `RoomOptions.refusal`, and a take past what it holds. */
  | "refuse";

export interface RoomOptions {
  grant?: Grant;
  refusal?: Error;
}

/**
 * A run's room for tests, which records what it was asked and what was
 * taken in: the counts a driver's and a reader's rules are checked by.
 */
export class RecordingRoom implements RunRoom {
  held: number;
  taken = 0;
  /** The most taken at once. */
  peak = 0;
  /** Bytes asked for, beyond what was taken, in order. */
  readonly asks: number[] = [];
  /** Takes refused for want of room: rows dropped where they were measured. */
  refusedTakes = 0;
  /** Takes it grew for at once. */
  grownTakes = 0;
  /** Whether `ready` was called, and how many times. */
  readied = 0;
  /** Takes of more than the room had (never, for a room that refuses them). */
  overdrawn = 0;
  readonly #grant: Grant;
  readonly #refusal: Error;
  #waiters: { bytes: number; resolve: () => void }[] = [];

  constructor(held: number, options: RoomOptions = {}) {
    this.held = held;
    this.#grant = options.grant ?? "grow";
    this.#refusal = options.refusal ?? new NoviError("rate-limited", "no room");
  }

  async ready(): Promise<void> {
    this.readied++;
  }

  ask(bytes: number): Promise<void> {
    this.asks.push(bytes);
    if (this.held - this.taken >= bytes) return Promise.resolve();
    switch (this.#grant) {
      case "grow":
        this.held = this.taken + bytes;
        return Promise.resolve();
      case "refuse":
        return Promise.reject(this.#refusal);
      default:
        return new Promise((resolve) => this.#waiters.push({ bytes, resolve }));
    }
  }

  take(bytes: number): boolean {
    if (bytes > 0 && this.taken + bytes > this.held) {
      if (this.#grant !== "grow") {
        this.refusedTakes++;
        return false;
      }
      this.grownTakes++;
      this.held = this.taken + bytes;
    }
    this.taken += bytes;
    if (this.taken > this.held) this.overdrawn++;
    this.peak = Math.max(this.peak, this.taken);
    if (bytes < 0) {
      const waiters = this.#waiters;
      this.#waiters = [];
      for (const waiter of waiters) {
        if (this.held - this.taken >= waiter.bytes) waiter.resolve();
        else this.#waiters.push(waiter);
      }
    }
    return true;
  }
}
