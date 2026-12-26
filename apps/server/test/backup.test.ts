import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { datasourceRoutes, questionRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  endSurroundings,
  expectAnswered,
  expectWhole,
  expectWithoutSecrets,
  type Filled,
  fill,
  Installation,
  newKey,
  restoreSendingNothing,
  saveLater,
  shown,
  startSurroundings,
} from "./support/backup.ts";
import type { TestClient } from "./support/server.ts";

/**
 * A backup of one server restores. The installation is a server of its own
 * process, backed up and restored by the guide's own commands
 * (`support/backup.ts`), and the restored server is asked what was asked of
 * the first. Each test goes on from the one before it, so none is run
 * without those before.
 */

beforeAll(startSurroundings);
afterAll(endSurroundings);

describe("a backup of one server", () => {
  let on: Installation;
  let made: Filled;
  let before: Awaited<ReturnType<typeof shown>>;
  /** A question saved once the backup was made. */
  let later: string;
  /** Another installation the backup is restored to. */
  let other: Installation;
  let key: string;

  beforeAll(async () => {
    on = await Installation.at("one");
    await on.start();
    made = await fill(on);
    before = await shown(await on.signIn(), made);
    expectAnswered(before);
  });

  it("leaves the server as it was", async () => {
    await on.makeReportsDue();
    await on.follow("Backing up one server");
    later = await saveLater(await expectWhole(on, made, before), made);
  });

  it("restores in place, sending nothing, without what came after it", async () => {
    await on.lose();
    await restoreSendingNothing(on, made, "Restoring one server");
    const restored: TestClient = await expectWhole(on, made, before);
    await restored.fails(questionRoutes.get, { params: { id: later } }, "not-found");
    await on.lose();
  });

  it("restores elsewhere, where a data source on a file still names the first folder", async () => {
    other = await Installation.at("elsewhere");
    await other.follow("Restoring one server");
    await other.follow("Opening a restored server");
    const admin = await other.signIn();
    const sample = { id: made.sources["Sample data"] ?? "" };
    expect(await shown(admin, made)).toEqual({ ...before, Orders: expect.any(String) });
    const { settingsVersion } = await admin.ok(datasourceRoutes.get, { params: sample });
    await admin.ok(datasourceRoutes.update, {
      params: sample,
      body: {
        settings: { path: join(other.data, "files", "sample.sqlite") },
        settingsVersion,
      },
    });
    await expectWhole(other, made, before);
  });

  it("does not start by itself without its key, and says what starting so costs", async () => {
    await other.stop();
    const keyFile = join(other.data, "secret.key");
    key = (await readFile(keyFile, "utf8")).trim();
    await rm(keyFile);
    const why = await other.refusal();
    expect(why).toContain("holds a database but no secret key");
    expect(why).toContain("the passwords of data sources");
    other.key = newKey();
    await other.start();
    await expectWithoutSecrets(other, made, before);
  });

  it("is whole again with the key found, after the new one", async () => {
    await other.stop();
    other.key = `${other.key},${key}`;
    await other.start();
    await expectWhole(other, made, before);
    await other.stop();
  });
});
