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
/** The operator's rules a server's channels are made with, and hold every connection to. */
export interface ChannelRules {
  /** The hosts Novi may reach (`NOVI_ALLOWED_HOSTS`), for `createConnectContext`. */
  allowedHosts: readonly string[];
}
/** The channels made for each server's rules. */
const made = new WeakMap<ChannelRules, readonly Channel[]>();

/** The channels Novi ships, the same ones each time for the same `rules`. This is the one list a channel joins. */
export function builtinChannels(rules: ChannelRules): Channel[] {
  const channels = made.get(rules) ?? [email({ allowedHosts: rules.allowedHosts })];
  made.set(rules, channels);
  return [...channels];
}
/** Channels offered on this installation, by id. */
export type ChannelRegistry = ReadonlyMap<string, Channel>;
/** A server's registry of `channels`. An id used twice is a programming error. */
export function createChannelRegistry(channels: readonly Channel[]): ChannelRegistry {
  const byId = new Map<string, Channel>();
  for (const channel of channels) {
    if (byId.has(channel.id))
      throw new Error(`A channel with the id "${channel.id}" is already registered.`);
    byId.set(channel.id, channel);
  }
  return byId;
}
