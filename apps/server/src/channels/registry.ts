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
/** All destinations for a person come from the installation. */
export interface Destination {
  userId: string;
  email: string;
  name: string;
}
/** Channels validate their own forms, and return only safe errors. */
export interface Channel {
  id: string;
  name: string;
  form: FormSpec;
  /** Changes requiring every saved credential to be supplied again. */
  resetOn: string[];
  check(value: FormValue): FormValue;
  send(value: FormValue, to: Destination, message: Message, signal: AbortSignal): Promise<void>;
}
/** Channels offered on this installation. */
export type ChannelRegistry = ReadonlyMap<string, Channel>;
/** Registration is local to one server. */
export function builtinChannels(allowedHosts: readonly string[]): ChannelRegistry {
  const channels = [email({ allowedHosts })];
  return new Map(channels.map((c) => [c.id, c]));
}
