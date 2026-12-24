import { isNotNull } from "drizzle-orm";
import { channelConfigs, dataSources, signInProviders } from "../db/schema.ts";
import type { Services } from "../services.ts";

/**
 * Whether the server can read every secret the application database keeps:
 * looked at once as it starts, since a database restored without its key,
 * or beside another, looks whole until someone needs a password.
 */

/** Names listed before the rest are counted. */
const NAMED = 10;

/** `the password of the data source Shop`, `the passwords of 12 data sources (Shop, …, and 2 more)`. */
function said(one: string, many: string, names: readonly string[]): string {
  if (names.length === 1) return `${one} ${names[0]}`;
  const rest = names.length - NAMED;
  const listed = names.slice(0, NAMED).join(", ");
  return `${many.replace("#", String(names.length))} (${listed}${rest > 0 ? `, and ${rest} more` : ""})`;
}

/**
 * What the server's keys cannot read, and what to do, for whoever runs it;
 * null when they read everything. It names what each secret belongs to,
 * as administrators named it, and nothing of the secrets.
 */
export async function unreadableSecrets(
  services: Pick<Services, "db" | "secrets" | "channels">,
): Promise<string | null> {
  const { db, secrets } = services;
  const lost = (sealed: readonly string[]) => sealed.some((each) => !secrets.hasKeyFor(each));

  const sources = await db
    .select({ name: dataSources.name, secrets: dataSources.secrets })
    .from(dataSources)
    .orderBy(dataSources.name);
  const providers = await db
    .select({ name: signInProviders.name, secret: signInProviders.secret })
    .from(signInProviders)
    .where(isNotNull(signInProviders.secret))
    .orderBy(signInProviders.name);
  const channels = await db.select().from(channelConfigs).orderBy(channelConfigs.id);

  const found = [
    {
      one: "the password of the data source",
      many: "the passwords of # data sources",
      names: sources.filter((row) => lost(Object.values(row.secrets))).map((row) => row.name),
    },
    {
      one: "the secret of the sign-in provider",
      many: "the secrets of # sign-in providers",
      names: providers.filter((row) => lost([row.secret ?? ""])).map((row) => row.name),
    },
    {
      one: "the password of the delivery channel",
      many: "the passwords of # delivery channels",
      names: channels
        .filter((row) => lost(Object.values(row.settings.secrets)))
        .map((row) => services.channels.get(row.id)?.name ?? row.id),
    },
  ].filter(({ names }) => names.length > 0);
  if (found.length === 0) return null;
  const what = found.map(({ one, many, names }) => said(one, many, names)).join("; ");
  return `This server does not have the secret key some stored secrets were saved with, so it cannot read them: ${what}. What needs them is refused until it can; everything else works. Add the key they were saved with to NOVI_SECRET_KEY, after the one there, separated by a comma. If that key is lost, so are they: an administrator enters each again.`;
}
