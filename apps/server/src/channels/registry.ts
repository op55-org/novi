import type { FormSpec, FormValue } from "@novi/core";
import { email } from "./email.ts";

/** One message for one person, with no references to files on the server. */
export interface Message {
  id: string;
  subject: string;
  text: string;
  html: string;
  files: { filename: string; content: Buffer; contentType: string; cid?: string }[];
  unsubscribe?: string;
}
/** Only identity-backed facts are available to choose a destination. */
export interface DeliveryPerson {
  userId: string;
  name: string;
  address: string | null;
}

/** Opened for a sending and closed even on cancellation. */
export interface Sending {
  send(
    target: string,
    delivery: { id: string; report: Message; token: string; origin: string },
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
