import type { FormSpec } from "@novi/core";
import { and, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { today } from "../access/public-links.ts";
import { savedChannel } from "../channels/settings.ts";
import { noteLeftOut } from "../content/unreadable.ts";
import { secretControlKeys } from "../datasources/forms.ts";
import { readsAs } from "../db/documents.ts";
import { dataSources, publicLinks, signInProviders } from "../db/schema.ts";
import type { Services } from "../services.ts";

/**
 * Whether the server can read every secret the application database keeps:
 * looked at once as it starts, since a database restored without its key,
 * or beside another, looks whole until someone needs a password.
 */

/** Names listed before the rest are counted. */
const NAMED = 10;

/** `the data source Shop`, `12 data sources (Shop, …, and 2 more)`. */
function owners(what: string, names: readonly string[]): string {
  if (names.length === 1) return `the ${what} ${names[0]}`;
  const rest = names.length - NAMED;
  const listed = names.slice(0, NAMED).join(", ");
  return `${names.length} ${what}s (${listed}${rest > 0 ? `, and ${rest} more` : ""})`;
}

/** Secrets lost, by what they belong to and then by what its form calls them (Password, Token). */
class Lost {
  readonly #byKind = new Map<string, { what: string; label: string; names: string[] }>();

  /** `keys` of what `name` names, a `what`, cannot be read: each is called as its form calls it. */
  add(what: string, name: string, form: FormSpec | undefined, keys: readonly string[]): void {
    const controls = form?.sections.flatMap((section) => section.controls) ?? [];
    this.addAs(
      what,
      name,
      keys.map((key) => controls.find((each) => each.key === key)?.label ?? "Secret"),
    );
  }

  /** The secrets called `labels` of what `name` names, a `what`, cannot be read. */
  addAs(what: string, name: string, labels: readonly string[]): void {
    for (const label of new Set(labels)) {
      const kind = `${what}/${label}`;
      const found = this.#byKind.get(kind) ?? { what, label, names: [] };
      found.names.push(name);
      this.#byKind.set(kind, found);
    }
  }

  /** `Password of the data source Shop; Client secret of the sign-in provider Acme`, or null for none. */
  said(): string | null {
    const all = [...this.#byKind.values()];
    if (all.length === 0) return null;
    return all.map(({ what, label, names }) => `${label} of ${owners(what, names)}`).join("; ");
  }
}

const sealedByKey = z.record(z.string(), z.string());

/**
 * What the server's keys cannot read, and what to do, for whoever runs it;
 * null when they read everything. It names each kind of secret as its form
 * does and what it belongs to, as administrators named it, and nothing of
 * the secrets. A record it cannot read is left out and logged: it is
 * refused where it is used, and stops nothing else.
 */
export async function unreadableSecrets(
  services: Pick<Services, "db" | "secrets" | "channels" | "engines" | "signIn" | "logger">,
): Promise<string | null> {
  const { db, secrets } = services;
  const lost = new Lost();
  const lostKeys = (sealed: Record<string, string>) =>
    Object.keys(sealed).filter((key) => !secrets.hasKeyFor(sealed[key] ?? ""));

  const sources = await db
    .select({
      id: dataSources.id,
      name: dataSources.name,
      engine: dataSources.engine,
      // As stored: read by its column, one damaged record would fail them all.
      sealed: sql<unknown>`${dataSources.secrets}`,
    })
    .from(dataSources)
    .orderBy(dataSources.name);
  for (const { id, name, engine, sealed } of sources) {
    if (readsAs(sealedByKey, sealed))
      lost.add("data source", name, services.engines.get(engine)?.driver.form, lostKeys(sealed));
    else noteLeftOut(services.logger, "data source", id);
  }

  const providers = await db
    .select({
      name: signInProviders.name,
      type: signInProviders.type,
      secret: signInProviders.secret,
    })
    .from(signInProviders)
    .where(isNotNull(signInProviders.secret))
    .orderBy(signInProviders.name);
  for (const { name, type, secret } of providers) {
    if (secret === null || secrets.hasKeyFor(secret)) continue;
    const form = services.signIn.kind(type)?.form;
    // Sealed together: any of its form's secrets.
    lost.add("sign-in provider", name, form, form ? secretControlKeys(form) : ["secret"]);
  }

  for (const channel of services.channels.values()) {
    const saved = await savedChannel(services, db, channel);
    if (saved.state !== "saved") continue;
    const keys = Object.keys(saved.secrets).filter((key) => saved.secrets[key]?.lost);
    lost.add("delivery channel", channel.name, channel.form, keys);
  }

  // Nobody can enter one of these again, so what to do about them is another thing.
  const links = await db
    .select({ label: publicLinks.label, sealed: publicLinks.sealedToken })
    .from(publicLinks)
    .where(
      and(
        isNotNull(publicLinks.sealedToken),
        or(isNull(publicLinks.ends), gt(publicLinks.ends, today)),
      ),
    )
    .orderBy(publicLinks.number);
  const lostLinks = links.filter(({ sealed }) => sealed !== null && !secrets.hasKeyFor(sealed));
  for (const { label } of lostLinks) lost.addAs("public link", label, ["Address"]);

  const said = lost.said();
  if (said === null) return null;
  const instead =
    lostLinks.length > 0
      ? " A public link goes on working, and one whose address is needed again is stopped and made anew."
      : "";
  return `This server does not have the secret key some stored secrets were saved with, so it cannot read them: ${said}. What needs one of them is refused. Add the key they were saved with to NOVI_SECRET_KEY, after the one there, separated by a comma. If that key is lost, so are they: an administrator enters each again.${instead}`;
}
