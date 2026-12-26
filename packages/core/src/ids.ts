import { z } from "zod";

/**
 * Ids of everything the application database holds: UUIDs, version 7 when
 * Novi makes them. An id once checked is in lower case, as the database
 * gives it, so whatever is kept by id is found by any spelling of it.
 */
export const idSchema = z.uuid().toLowerCase();
export type Id = string;

/** An id as `idSchema` spells it, for a key made of one not checked yet; any other text as it is. */
export function spelledId(text: string): string {
  const read = idSchema.safeParse(text);
  return read.success ? read.data : text;
}

/**
 * A new UUIDv7: 48 bits of the time in milliseconds, then random bits, so ids
 * sort by when they were made and index well.
 */
export function newId(now: number = Date.now()): Id {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const time = BigInt(Math.max(0, Math.floor(now)));
  for (let i = 0; i < 6; i++) bytes[i] = Number((time >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
