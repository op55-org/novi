import {
  AGENT_SCOPES,
  activityRoutes,
  historyRoutes,
  isNoviError,
  publicLinkRoutes as links,
  newId,
  visitorRoutes as visit,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openPublicLink } from "../src/access/public-links.ts";
import { auditEvents, publicLinks } from "../src/db/schema.ts";
import { loadUserSubject, type UserSubject } from "../src/identity/subject.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { hashToken } from "../src/platform/tokens.ts";
import { linkAddress } from "../src/sharing/manage.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { TEST_KEY } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The address of a public link, the one stored secret Novi gives again: who
 * is given it, of which links, and that nothing else holds it.
 */

let w: World;
let target: { kind: "dashboard"; id: string };
let link: Awaited<ReturnType<typeof makeLink>>;
beforeAll(async () => {
  w = await buildWorld({ rows: true });
  target = { kind: "dashboard", id: w.ids.dashboard };
});
afterAll(async () => w?.server.stop());
beforeEach(async () => {
  await sharing(w.admin);
  link = await makeLink(w.admin, target);
});

const ask = (id = link.id) => ({ params: { id } });
const stored = async (id = link.id) => {
  const [row] = await w.server.services.db.select().from(publicLinks).where(eq(publicLinks.id, id));
  if (!row) throw new Error("No link.");
  return row;
};
const change = (set: Partial<typeof publicLinks.$inferInsert>, id = link.id) =>
  w.server.services.db.update(publicLinks).set(set).where(eq(publicLinks.id, id));

describe("the address of a public link", () => {
  it("is given to an administrator as often as asked, and to nobody else", async () => {
    const { server, admin, analyst, viewer } = w;
    const first = await admin.ok(links.address, ask());
    expect(first).toEqual({ token: link.token });
    expect(hashToken(first.token)).toBe((await stored()).digest);
    const page = await server.client().ok(visit.page, {}, link.options);
    expect(page.name).toBe(link.preview.name);

    const { services } = server;
    const person = await loadUserSubject(services.db, (await admin.me()).user.id, null);
    if (!person) throw new Error("No administrator.");
    const agent: UserSubject = {
      ...person,
      invocation: {
        tokenId: newId(),
        client: { kind: "personal", id: newId(), name: null },
        scopes: new Set(AGENT_SCOPES),
        dataSourceIds: null,
        collectionIds: null,
        tool: null,
      },
    };
    const { subject: visitor } = await openPublicLink(services, link.token, null);
    const code = (subject: UserSubject) =>
      linkAddress(services, { subject, request: null }, link.id).then(
        () => "given",
        (error: unknown) => (isNoviError(error) ? error.code : error),
      );
    expect({
      builder: (await analyst.fails(links.address, ask(), "forbidden")).code,
      reader: (await viewer.fails(links.address, ask(), "forbidden")).code,
      visitor: (await server.client().fails(links.address, ask(), "unauthenticated", link.options))
        .code,
      agent: await code(agent),
      link: await code(visitor),
      administrator: await code(person),
    }).toEqual({
      builder: "forbidden",
      reader: "forbidden",
      visitor: "unauthenticated",
      agent: "forbidden",
      link: "forbidden",
      administrator: "given",
    });
    // Not for a refusal to say which links there are.
    await analyst.fails(links.address, ask(newId()), "forbidden");
  });

  it("is given to nobody while public links are off", async () => {
    await sharing(w.admin, false);
    await w.admin.fails(links.address, ask(), "forbidden");
    await sharing(w.admin);
    expect(await w.admin.ok(links.address, ask())).toEqual({ token: link.token });
  });

  it("goes as the link is stopped, in the same step", async () => {
    await w.admin.ok(links.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
    expect(await stored()).toMatchObject({ sealedToken: null, stoppedAt: expect.any(Date) });
    await w.admin.fails(links.address, ask(), "not-found");
    await w.admin.fails(links.address, ask(newId()), "not-found");
  });

  it("is given of links that work alone, which the list says", async () => {
    const { admin } = w;
    const listed = async () => {
      const { links: rows } = await admin.ok(links.list, { query: target });
      return rows.find(({ id }) => id === link.id)?.hasAddress;
    };
    expect(await listed()).toBe(true);
    await change({ ends: "2020-01-01" });
    expect(await listed()).toBeUndefined();
    expect((await admin.fails(links.address, ask(), "conflict")).message).toBe(
      "This link does not work now, so its address is not given.",
    );
    // One made before Novi kept addresses.
    await change({ ends: null, sealedToken: null });
    expect(await listed()).toBeUndefined();
    expect((await admin.fails(links.address, ask(), "conflict")).message).toBe(
      "Novi does not have the address of this link. To send it again, stop this link and make another.",
    );
  });

  it("says what to do where its key is gone or it is another link's, and opens all the same", async () => {
    const { services } = w.server;
    const subject = await loadUserSubject(services.db, (await w.admin.me()).user.id, null);
    if (!subject) throw new Error("No administrator.");
    const actor = { subject, request: null };
    const other = Buffer.alloc(32, 9);
    const with_ = (...keys: Buffer[]) => ({ ...services, secrets: createSecretBox(keys) });
    // The key replaced, the old one still listed.
    expect(await linkAddress(with_(other, TEST_KEY), actor, link.id)).toEqual({
      token: link.token,
    });
    await expect(linkAddress(with_(other), actor, link.id)).rejects.toMatchObject({
      code: "conflict",
      message:
        "This server does not have the secret key this address was saved with. Add that key to NOVI_SECRET_KEY, after the one there, or stop this link and make another.",
    });
    expect((await openPublicLink(with_(other), link.token, null)).subject.link?.id).toBe(link.id);

    const second = await makeLink(w.admin, target);
    await change({ sealedToken: (await stored(second.id)).sealedToken });
    expect((await w.admin.fails(links.address, ask(), "conflict")).message).toBe(
      "The saved address of this link is damaged. Stop this link and make another.",
    );
  });

  it("is in Activity each time it is given, and only then", async () => {
    const { admin, analyst } = w;
    const events = async () =>
      (await admin.ok(activityRoutes.list, { query: { kind: "public-link.copy" } })).events.filter(
        ({ details }) => details.linkId === link.id,
      );
    // Making it asked once.
    expect(await events()).toHaveLength(1);
    await admin.ok(links.address, ask());
    const [event, ...before] = await events();
    expect(before).toHaveLength(1);
    expect(event).toMatchObject({
      actor: { id: (await admin.me()).user.id },
      entityType: "dashboard",
      entity: { id: target.id },
      details: { label: "Website", reference: link.reference, linkId: link.id },
    });
    await analyst.fails(links.address, ask(), "forbidden");
    await change({ ends: "2020-01-01" });
    await admin.fails(links.address, ask(), "conflict");
    expect(await events()).toHaveLength(2);
  });

  it("stays when the link is published again or taken over", async () => {
    const { admin } = w;
    const { sealedToken } = await stored();
    for (const [route, linkRevision] of [
      [links.publish, 1],
      [links.takeOver, 2],
    ] as const) {
      const { seal, revision } = await admin.ok(links.preview, {
        body: { ...target, linkId: link.id },
      });
      await admin.ok(route, {
        params: { id: link.id },
        body: { target, seal, revision, linkRevision },
      });
    }
    expect(await stored()).toMatchObject({ sealedToken, revision: 3 });
    expect(await admin.ok(links.address, ask())).toEqual({ token: link.token });
  });

  it("is in no other answer, in no event, and in no line of the log", async () => {
    const { admin, server } = w;
    const { sealedToken } = await stored();
    if (!sealedToken) throw new Error("No address kept.");
    const { seal, revision } = await admin.ok(links.preview, { body: target });
    const response = await admin.call(links.address, ask());
    expect(response.headers.get("cache-control")).toBe("no-store");
    const said = JSON.stringify([
      await admin.ok(links.make, {
        body: { target, seal, revision, label: "Second", lifetime: 60, ends: null },
      }),
      await admin.ok(links.list, { query: target }),
      await admin.ok(links.list, { query: {} }),
      await admin.ok(links.preview, { body: { ...target, linkId: link.id } }),
      await admin.ok(historyRoutes.list, { params: target, query: {} }),
      // Not its mark of the next part, which is sealed too.
      (await admin.ok(activityRoutes.list, { query: {} })).events,
      await server.services.db.select().from(auditEvents),
      server.logs.lines,
    ]);
    expect(said).toContain(link.reference);
    expect(said).not.toContain(link.token);
    expect(said).not.toContain(sealedToken);
    expect(said).not.toMatch(/novi_pub_|nv1\./);
  });
});
