import type { FormSpec, FormValue } from "@novi/core";
import type { Report } from "../subscriptions/message.ts";
import { email } from "./email.ts";
/** Only identity-backed facts are available to choose a destination. */
export interface DeliveryPerson {
  userId: string;
  name: string;
  address: string | null;
}

/** Opened for a sending and closed even on cancellation. */
export interface Sending {
  /** A fresh encoded-size allowance, charged in reading order until the first omission. */
  budget?(open: string): (part: Report["parts"][number]) => boolean;
  /**
   * Returns once the message is accepted. A failure is a `NoviError` whose
   * `details.kind` is `unknown` when the message may have been taken all the
   * same, also when the signal ended the wait for an answer. Any other says
   * it was not, and the same copy may be sent again.
   */
  send(
    target: string,
    delivery: { id: string; report: Report; token: string; origin: string },
  ): Promise<void>;
  close(): void;
}
/** Channels validate their own forms, and return only safe errors. */
export interface Channel {
  id: string;
  name: string;
  form: FormSpec;
  /** Changes requiring every saved credential to be supplied again. */
  resetOn: string[];
  check(value: FormValue): FormValue;
  destination(person: DeliveryPerson): string | null;
  test(value: FormValue, person: DeliveryPerson, signal: AbortSignal): Promise<void>;
  open(value: FormValue, signal: AbortSignal): Sending;
}
/** Channels offered on this installation. */
export type ChannelRegistry = ReadonlyMap<string, Channel>;
/** Registration is local to one server. */
export function builtinChannels(allowedHosts: readonly string[]): ChannelRegistry {
  const channels = [email({ allowedHosts })];
  return new Map(channels.map((c) => [c.id, c]));
}
