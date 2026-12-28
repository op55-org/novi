import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { openPostgresDatabase } from "../../src/db/database.ts";
import makeNewDatabase from "../../src/db/new-database.ts";

/**
 * Makes the application databases the run's tests copy, once for the run:
 * the files of a new embedded database, as an installation starts on them,
 * and a database on the run's PostgreSQL server where it has one, migrated
 * as a server migrates it. Making and
 * migrating a PGlite takes some 400 ms of the processor, and opening a copy
 * (`embedded.ts`) 70; the suite opens hundreds.
 *
 * A global setup, listed after the one that starts the PostgreSQL server.
 */
export default async function template(project: TestProject): Promise<() => Promise<void>> {
  const folder = await mkdtemp(join(tmpdir(), "novi-template-"));
  const file = join(folder, "database.tar");
  const made = join(folder, "database");
  await makeNewDatabase(made);
  const client = await PGlite.create(made);
  try {
    const files = await client.dumpDataDir("none");
    await writeFile(file, Buffer.from(await files.arrayBuffer()));
  } finally {
    await client.close();
  }
  const { url } = project.getProvidedContext().postgres;
  const name = url === null ? null : await postgresTemplate(url);
  project.provide("template", { file, postgres: name });
  return async () => {
    if (url !== null && name !== null) {
      await onServer(url, (admin) => admin.query(`drop database if exists "${name}" with (force)`));
    }
    await rm(folder, { recursive: true, force: true });
  };
}

/** A migrated database on the server at `url`, which nothing stays connected to; its name. */
async function postgresTemplate(url: string): Promise<string> {
  // Made here of letters and digits; quoted as an identifier all the same.
  const name = `novi_template_${randomBytes(6).toString("hex")}`;
  await onServer(url, (admin) => admin.query(`create database "${name}"`));
  const target = new URL(url);
  target.pathname = `/${name}`;
  const database = await openPostgresDatabase(target.toString(), { poolSize: 1, name });
  try {
    await database.migrate();
  } finally {
    await database.close();
  }
  return name;
}

async function onServer(url: string, work: (admin: pg.Client) => Promise<unknown>) {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await work(admin);
  } finally {
    await admin.end();
  }
}
