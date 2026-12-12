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
  /**
   * The result's limit, as the server's room has one: it grows no further,
   * an ask past it is answered once it holds the limit, and a take past it
   * is counted, never refused.
   */
  cap?: number;
}

/** Asks in a row, with nothing taken between them, past which a driver is taken to ask again and again for room it was given. */
export const ASKS_IN_A_ROW = 100;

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
  /** The most asks in a row with nothing taken between them. */
  mostAsksInARow = 0;
  #asksInARow = 0;
  readonly #cap: number;
  readonly #grant: Grant;
  readonly #refusal: Error;
  #waiters: { bytes: number; resolve: () => void }[] = [];

  constructor(held: number, options: RoomOptions = {}) {
    this.held = held;
    this.#grant = options.grant ?? "grow";
    this.#cap = options.cap ?? Number.POSITIVE_INFINITY;
    this.#refusal = options.refusal ?? new NoviError("rate-limited", "no room");
  }

  async ready(): Promise<void> {
    this.readied++;
  }

  ask(bytes: number): Promise<void> {
    this.asks.push(bytes);
    this.mostAsksInARow = Math.max(this.mostAsksInARow, ++this.#asksInARow);
    // Refused rather than answered for ever: a driver that asks again for what it was given would never end.
    if (this.#asksInARow > ASKS_IN_A_ROW) {
      return Promise.reject(new Error(`asked ${this.#asksInARow} times in a row`));
    }
    const want = Math.min(this.#cap, this.taken + bytes);
    if (this.held >= want) return Promise.resolve();
    switch (this.#grant) {
      case "grow":
        this.held = want;
        return Promise.resolve();
      case "refuse":
        return Promise.reject(this.#refusal);
      default:
        return new Promise((resolve) => this.#waiters.push({ bytes, resolve }));
    }
  }

  take(bytes: number): boolean {
    this.#asksInARow = 0;
    // Past the result's limit: a driver's slack, which its meter ends the rows at.
    if (bytes > 0 && this.taken + bytes > this.#cap) {
      this.taken += bytes;
      this.peak = Math.max(this.peak, this.taken);
      return true;
    }
    if (bytes > 0 && this.taken + bytes > this.held) {
      if (this.#grant !== "grow") {
        this.refusedTakes++;
        return false;
      }
      this.grownTakes++;
      this.held = this.taken + bytes;
    }
    this.taken += bytes;
    if (bytes > 0 && this.taken > this.held) this.overdrawn++;
    this.peak = Math.max(this.peak, this.taken);
    if (bytes < 0) {
      const waiters = this.#waiters;
      this.#waiters = [];
      for (const waiter of waiters) {
        if (this.held >= Math.min(this.#cap, this.taken + waiter.bytes)) waiter.resolve();
        else this.#waiters.push(waiter);
      }
    }
    return true;
  }
}
