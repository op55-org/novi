import { PassThrough } from "node:stream";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { RowGate, rowGate } from "../src/drivers/postgres/row-gate.ts";

/**
 * The gate that keeps a PostgreSQL client from taking in a row larger than
 * a run may still read, fed what a server sends split at every place a
 * socket might split it.
 */

/** A protocol message of `type` with `body`. */
function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

/** A `DataRow` of text fields. */
function dataRow(fields: string[]): Buffer {
  const parts = [Buffer.alloc(2)];
  parts[0]?.writeInt16BE(fields.length, 0);
  for (const field of fields) {
    const length = Buffer.alloc(4);
    length.writeInt32BE(Buffer.byteLength(field), 0);
    parts.push(length, Buffer.from(field));
  }
  return message("D", Buffer.concat(parts));
}

/** A `DataRow` of `fields` missing values. */
function missing(fields: number): Buffer {
  const body = Buffer.alloc(2 + 4 * fields);
  body.writeInt16BE(fields, 0);
  for (let field = 0; field < fields; field++) body.writeInt32BE(-1, 2 + 4 * field);
  return message("D", body);
}

/** `PortalSuspended`: the server has sent the rows a read asked for, and there are more. */
const SUSPENDED = message("s", Buffer.alloc(0));

/** A small random number generator, so a failure can be run again. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

/** Feeds `bytes` to `gate` in pieces cut at random places; what the client was handed. */
function feed(gate: RowGate, bytes: Buffer, next: () => number): Buffer {
  const out: Buffer[] = [];
  let at = 0;
  while (at < bytes.length) {
    const size = Math.max(1, Math.floor(next() * (next() < 0.5 ? 8 : 300)));
    gate.feed(bytes.subarray(at, at + size), (piece) => out.push(Buffer.from(piece)));
    at += size;
  }
  return Buffer.concat(out);
}

describe("the PostgreSQL row gate", () => {
  it("passes everything through unchanged while it is not watching", () => {
    const stream = Buffer.concat([
      message("T", Buffer.from("columns")),
      dataRow(["a", "b".repeat(5000)]),
      message("C", Buffer.from("SELECT 1\0")),
    ]);
    for (let seed = 1; seed < 50; seed++) {
      const gate = new RowGate();
      expect(feed(gate, stream, random(seed)).equals(stream)).toBe(true);
      expect(gate.take()).toEqual([]);
    }
  });

  it("keeps out rows past what the read may take in, whatever the pieces", () => {
    for (let seed = 1; seed < 300; seed++) {
      const next = random(seed);
      const limit = 200 + Math.floor(next() * 400);
      const gate = new RowGate();
      gate.watch(limit);
      const input: Buffer[] = [message("T", Buffer.from("columns"))];
      const expected: Buffer[] = [input[0] as Buffer];
      const kept: { row: number; bytes: number }[] = [];
      let left = limit;
      for (let row = 0; row < 12; row++) {
        const fields = ["x".repeat(Math.floor(next() * 300)), "y", ""];
        const sent = dataRow(fields);
        input.push(sent);
        // Counted by the values' bytes, without the framing.
        const values = sent.length - 7 - 4 * fields.length;
        if (values > left) {
          expected.push(missing(fields.length));
          kept.push({ row, bytes: values });
        } else {
          expected.push(sent);
          left -= values;
        }
      }
      const done = message("C", Buffer.from("SELECT 12\0"));
      input.push(done);
      expected.push(done);
      const out = feed(gate, Buffer.concat(input), next);
      expect({ seed, same: out.equals(Buffer.concat(expected)) }).toEqual({ seed, same: true });
      expect(gate.take()).toEqual(kept);
    }
  });

  it("counts rows afresh, and passes everything again, once it stops watching", () => {
    const gate = new RowGate();
    gate.watch(9);
    const row = dataRow(["0123456789"]);
    const out: Buffer[] = [];
    gate.feed(Buffer.concat([row, SUSPENDED]), (piece) => out.push(Buffer.from(piece)));
    expect(Buffer.concat(out).equals(Buffer.concat([missing(1), SUSPENDED]))).toBe(true);
    expect(gate.take()).toEqual([{ row: 0, bytes: 10 }]);
    gate.unwatch();
    out.length = 0;
    gate.feed(row, (piece) => out.push(Buffer.from(piece)));
    expect(Buffer.concat(out).equals(row)).toBe(true);
    expect(gate.take()).toEqual([]);
  });

  it("keeps out what a read still sends after it was told to stop watching", () => {
    // A run is stopped while a read is on its way: the rows already sent still arrive.
    const large = dataRow(["x".repeat(4096)]);
    for (const [name, end] of [
      ["the portal suspended", SUSPENDED],
      ["the command complete", message("C", Buffer.from("SELECT 2\0"))],
      ["an error", message("E", Buffer.from("SERROR\0C57014\0\0"))],
    ] as const) {
      for (let seed = 1; seed <= 20; seed++) {
        const next = random(seed);
        const gate = new RowGate();
        gate.watch(16);
        const first = feed(gate, dataRow(["ab"]), next);
        gate.unwatch();
        const rest = feed(gate, Buffer.concat([large, end]), next);
        const after = feed(gate, large, next);
        expect({
          name,
          seed,
          first: first.equals(dataRow(["ab"])),
          rest: rest.equals(Buffer.concat([missing(1), end])),
          // The read has ended: the connection's next use is not watched.
          after: after.equals(large),
        }).toEqual({ name, seed, first: true, rest: true, after: true });
      }
    }
  });

  it("stops watching at once when no read is on its way", () => {
    const gate = new RowGate();
    const large = dataRow(["x".repeat(4096)]);
    gate.watch(16);
    const out: Buffer[] = [];
    gate.feed(Buffer.concat([dataRow(["ab"]), SUSPENDED]), (piece) => out.push(Buffer.from(piece)));
    gate.unwatch();
    out.length = 0;
    gate.feed(large, (piece) => out.push(Buffer.from(piece)));
    expect(Buffer.concat(out).equals(large)).toBe(true);
  });
});

describe("the other messages on the PostgreSQL connection", () => {
  it.each(["E", "N"])(
    "shortens %s while preserving the next frame across arbitrary splits",
    (kind) => {
      const next = dataRow(["42"]);
      const words = `bad ${"é".repeat(60_000)}`;
      const packet = message(kind, Buffer.from(`SERROR\0C22003\0M${words}\0D${words}\0\0`));
      for (const seed of [1, 2, 3]) {
        const output = feed(new RowGate(), Buffer.concat([packet, next]), random(seed));
        const size = output.readInt32BE(1) + 1;
        expect(size).toBeLessThanOrEqual(16 * 1024 + 64);
        expect(output.subarray(size)).toEqual(next);
        const body = output.toString("utf8", 5, size);
        expect(body).toContain("C22003\0Mbad é");
        expect(body).toMatch(/cut.*120004 bytes.*\0\0$/);
        expect(body).not.toContain("�");
      }
    },
  );
  it("refuses impossible lengths and oversized control messages before the parser", () => {
    for (const length of [0, -1, 3, 20_000_000]) {
      const header = Buffer.from("S0000");
      header.writeInt32BE(length, 1);
      expect(() => new RowGate().feed(header, () => undefined)).toThrow(/database/i);
    }
  });
});

it("ends only the connection if its parser throws on a data event", async () => {
  const stream = new PassThrough();
  stream.on("data", () => {
    throw new RangeError("parser failed");
  });
  const failed = new Promise<unknown>((resolve) => stream.on("error", resolve));
  rowGate({ connection: { stream } } as unknown as pg.PoolClient);
  expect(() => stream.write(SUSPENDED)).not.toThrow();
  await expect(failed).resolves.toMatchObject({ code: "datasource-unavailable" });
  expect(stream.destroyed).toBe(true);
});
