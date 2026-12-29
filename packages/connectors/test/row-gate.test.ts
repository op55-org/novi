import { PassThrough } from "node:stream";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { ByteMeter } from "../src/batch-bytes.ts";
import { CsvRows } from "../src/drivers/postgres/csv-rows.ts";
import { ROW_VALUE_BYTES, RowGate, rowGate } from "../src/drivers/postgres/row-gate.ts";
import type { RunRoom } from "../src/room.ts";
import { splits } from "./support/random.ts";

/**
 * The gate that keeps a PostgreSQL client from taking in a row larger than
 * a run may still read, or one its room has no space for, fed what a
 * server sends split at every place a socket might split it.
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

/** The bytes of the values of every `DataRow` in `stream`. */
function valuesIn(stream: Buffer): number {
  let bytes = 0;
  for (let at = 0; at < stream.length; at += 1 + stream.readInt32BE(at + 1)) {
    if (stream[at] === 0x44)
      bytes += stream.readInt32BE(at + 1) - 6 - 4 * stream.readInt16BE(at + 5);
  }
  return bytes;
}

/** `PortalSuspended`: the server has sent the rows a read asked for, and there are more. */
const SUSPENDED = message("s", Buffer.alloc(0));

/**
 * A gate with what it passed on, whether its socket is stopped, what its
 * socket was ended with, and what it asked room for.
 */
function gated() {
  const out: Buffer[] = [];
  const socket = {
    paused: false,
    ended: [] as unknown[],
    pause: () => {},
    resume: () => {},
    destroy: (error?: Error) => {
      socket.ended.push(error);
    },
  };
  socket.pause = () => {
    socket.paused = true;
  };
  socket.resume = () => {
    socket.paused = false;
  };
  const gate = new RowGate(socket, (piece) => out.push(Buffer.from(piece)));
  const asked: number[] = [];
  const watch = (
    limit: number,
    room: RunRoom | null = null,
    parted = () => {},
    csv: CsvRows | null = null,
  ) => gate.watch({ limit, room, blocked: (bytes) => asked.push(bytes), parted, csv });
  const passed = () => {
    const all = Buffer.concat(out);
    out.length = 0;
    return all;
  };
  return { gate, socket, asked, watch, passed };
}

/** What writes a read's rows of texts, one unless `columns` says, as a CSV's, `most` of them. */
const csvOf = (most: number, columns = 1) =>
  new CsvRows(
    Array(columns).fill({
      file: { baseType: "string", time: null },
      kind: "text",
      parse: (text: string) => text,
    }),
    new ByteMeter(undefined),
    most,
  );

/** A room of `held` bytes that counts what is taken and can be given more. */
function room(held: number): RunRoom & { held: number; taken: number } {
  return {
    held,
    taken: 0,
    first: () => true,
    turn: async () => {},
    ask: async () => {},
    take(bytes) {
      if (bytes > 0 && this.taken + bytes > this.held) return false;
      this.taken += bytes;
      return true;
    },
  };
}

/** Feeds `bytes` to `gate` in pieces cut at random places. */
function feed(gate: RowGate, bytes: Buffer, next: () => number): void {
  let at = 0;
  while (at < bytes.length) {
    const size = Math.max(1, Math.floor(next() * (next() < 0.5 ? 8 : 300)));
    gate.feed(bytes.subarray(at, at + size));
    at += size;
  }
}

/** The bytes the gate counts for a row of `fields` as it passes. */
const counted = (fields: string[]) =>
  fields.reduce((sum, field) => sum + Buffer.byteLength(field) + ROW_VALUE_BYTES, 0);

describe("the PostgreSQL row gate", () => {
  it("passes everything through unchanged while it is not watching", () => {
    const stream = Buffer.concat([
      message("T", Buffer.from("columns")),
      dataRow(["a", "b".repeat(5000)]),
      message("C", Buffer.from("SELECT 1\0")),
    ]);
    for (let seed = 1; seed < 50; seed++) {
      const { gate, passed } = gated();
      feed(gate, stream, splits(seed));
      expect(passed().equals(stream)).toBe(true);
      expect(gate.take()).toEqual([]);
    }
  });

  it("keeps out rows past what the run may take in, whatever the pieces", () => {
    for (let seed = 1; seed < 300; seed++) {
      const next = splits(seed);
      const limit = 200 + Math.floor(next() * 400);
      const { gate, watch, passed } = gated();
      const out: Buffer[] = [];
      const sizes: number[] = [];
      // As the driver does: takes the part, counts it, and watches the next for what is left.
      const watched = (rest: number) =>
        watch(rest, null, () => {
          const part = passed();
          out.push(part);
          sizes.push(...gate.take().map((row) => row.bytes));
          watched(rest - valuesIn(part));
        });
      watched(limit);
      const input: Buffer[] = [message("T", Buffer.from("columns"))];
      const expected: Buffer[] = [input[0] as Buffer];
      const kept: number[] = [];
      let left = limit;
      for (let row = 0; row < 12; row++) {
        const fields = ["x".repeat(Math.floor(next() * 300)), "y", ""];
        const sent = dataRow(fields);
        input.push(sent);
        // Counted by the values' bytes, without the framing.
        const values = sent.length - 7 - 4 * fields.length;
        if (values > left) {
          expected.push(missing(fields.length));
          kept.push(values);
        } else {
          expected.push(sent);
          left -= values;
        }
      }
      const done = message("C", Buffer.from("SELECT 12\0"));
      input.push(done);
      expected.push(done);
      feed(gate, Buffer.concat(input), next);
      out.push(passed());
      expect({ seed, same: Buffer.concat(out).equals(Buffer.concat(expected)) }).toEqual({
        seed,
        same: true,
      });
      expect([...sizes, ...gate.take().map((row) => row.bytes)]).toEqual(kept);
    }
  });

  it("hands over a read's rows before they are more than two batches, or one row", () => {
    const { gate, watch, passed, socket } = gated();
    const parts: number[] = [];
    const watched = () =>
      watch(Number.MAX_SAFE_INTEGER - 1, null, () => {
        // Nothing more is read until the next part is watched.
        expect(socket.paused).toBe(true);
        parts.push(valuesIn(passed()));
        watched();
      });
    watched();
    const sizes = [3, 3, 3, 1, 5, 20, 1].map((size) => size * 1024 * 1024);
    for (const size of sizes) gate.feed(dataRow(["x".repeat(size)]));
    gate.feed(SUSPENDED);
    parts.push(valuesIn(passed()));
    expect(parts.map((bytes) => bytes / 1024 / 1024)).toEqual([6, 4, 5, 20, 1]);
    expect(socket.paused).toBe(false);
  });

  it("gives a CSV's rows to be written, each whole, and a part to those from the first it leaves", () => {
    for (let seed = 1; seed < 200; seed++) {
      const next = splits(seed);
      const { gate, watch, passed } = gated();
      const csv = csvOf(4);
      const rows = Array.from({ length: 7 }, (_, n) => [`${n}é`.repeat(Math.floor(next() * 90))]);
      const [taken, left] = [rows.slice(0, 4), rows.slice(4)];
      const [head, end] = [message("T", Buffer.from("columns")), SUSPENDED];
      let first = -1;
      const parted = () => {
        first = gate.settle();
        expect(passed().equals(head)).toBe(true);
        watch(Number.MAX_SAFE_INTEGER, null);
      };
      watch(Number.MAX_SAFE_INTEGER, null, parted, csv);
      feed(gate, Buffer.concat([head, ...rows.map(dataRow), end]), next);
      const text = taken.map((row) => `${row[0]}\r\n`).join("");
      expect({ seed, text: csv.end().text }).toEqual({ seed, text });
      const same = passed().equals(Buffer.concat([...left.map(dataRow), end]));
      expect({ seed, same }).toEqual({ seed, same: true });
      const counts = [taken, left].map((part) => part.reduce((sum, row) => sum + counted(row), 0));
      expect([first, gate.counted]).toEqual(counts);
    }
  });

  // A row of two columns whose first value is copied, and one whose first is read, as are those after it.
  describe.each(["a", '"'])("ends the connection at a CSV's row that begins %s and", (first) => {
    it.each<[string, number, string[]]>([
      ["says a value is one byte longer than its row", 1, ["b"]],
      ["says a value is far longer than its row", 2 ** 31 - 2, ["b"]],
      ["says a value is shorter than its row's", -1, ["bb"]],
      ["says a value is of less than no bytes", -2, [""]],
      ["has too few values", 0, []],
      ["has too many values", 0, ["b", "c"]],
    ])("%s", (_, more, rest) => {
      const { gate, socket, watch, passed } = gated();
      const csv = csvOf(9, 2);
      watch(Number.MAX_SAFE_INTEGER, null, () => {}, csv);
      const row = dataRow([first, ...rest]);
      if (more !== 0) row.writeInt32BE((rest[0]?.length ?? 0) + more, 12);
      gate.receive(Buffer.concat([row, dataRow(["another's", "x".repeat(200)])]));
      expect(socket.ended).toEqual([expect.objectContaining({ code: "datasource-unavailable" })]);
      expect([csv.end().rows, passed().length]).toEqual([0, 0]);
    });
  });

  it("lets a row for a CSV go as missing values when it is drained with the row half arrived", () => {
    const { gate, watch, passed } = gated();
    const csv = csvOf(9);
    watch(Number.MAX_SAFE_INTEGER, null, () => {}, csv);
    const row = dataRow(["x".repeat(500)]);
    gate.feed(Buffer.concat([row, row.subarray(0, 100)]));
    gate.drain();
    gate.unwatch();
    gate.feed(Buffer.concat([row.subarray(100), row, SUSPENDED]));
    expect(passed().equals(Buffer.concat([missing(1), missing(1), SUSPENDED]))).toBe(true);
    // The read has ended: what the connection does next is another's.
    gate.feed(row);
    expect(passed().equals(row)).toBe(true);
    expect(csv.end().rows).toBe(1);
  });

  it("lets the rest of a read go where nobody waits for its next part", () => {
    const { gate, watch, passed } = gated();
    const row = dataRow(["x".repeat(3 * 1024 * 1024)]);
    const parted = () => {
      throw new Error("Nobody takes it");
    };
    watch(Number.MAX_SAFE_INTEGER - 1, null, parted);
    gate.feed(row);
    passed();
    gate.unwatch();
    for (let n = 0; n < 4; n++) gate.feed(row);
    gate.feed(SUSPENDED);
    expect(passed().equals(Buffer.concat([...Array(4).fill(missing(1)), SUSPENDED]))).toBe(true);
  });

  it("counts rows afresh, and passes everything again, once it stops watching", () => {
    const { gate, watch, passed } = gated();
    watch(9);
    const row = dataRow(["0123456789"]);
    gate.feed(Buffer.concat([row, SUSPENDED]));
    expect(passed().equals(Buffer.concat([missing(1), SUSPENDED]))).toBe(true);
    expect(gate.take()).toEqual([{ row: 0, bytes: 10 }]);
    gate.unwatch();
    gate.feed(row);
    expect(passed().equals(row)).toBe(true);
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
        const next = splits(seed);
        const { gate, watch, passed } = gated();
        watch(16);
        feed(gate, dataRow(["ab"]), next);
        const first = passed();
        gate.unwatch();
        feed(gate, Buffer.concat([large, end]), next);
        const rest = passed();
        feed(gate, large, next);
        const after = passed();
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
    const { gate, watch, passed } = gated();
    const large = dataRow(["x".repeat(4096)]);
    watch(16);
    gate.feed(Buffer.concat([dataRow(["ab"]), SUSPENDED]));
    gate.unwatch();
    passed();
    gate.feed(large);
    expect(passed().equals(large)).toBe(true);
  });

  it("holds a row the room has no space for at the server, and passes it once there is", () => {
    for (let seed = 1; seed < 200; seed++) {
      const next = splits(seed);
      const rows = Array.from({ length: 10 }, () => ["x".repeat(Math.floor(next() * 600)), "y"]);
      const space = room(400 + Math.floor(next() * 800));
      const { gate, socket, asked, watch, passed } = gated();
      watch(Number.MAX_SAFE_INTEGER, space);
      const input = Buffer.concat([...rows.map(dataRow), SUSPENDED]);
      let at = 0;
      const out: Buffer[] = [];
      let waits = 0;
      while (at < input.length || gate.waiting) {
        if (gate.waiting) {
          // Nothing of the waiting row passed, the socket is stopped, and it asked for the row's bytes.
          expect(socket.paused).toBe(true);
          expect(space.held - space.taken).toBeLessThan(asked.at(-1) ?? 0);
          waits++;
          // The reader takes what passed, giving its room back, and the room grows if it must.
          space.take(-space.taken);
          space.held = Math.max(space.held, asked.at(-1) ?? 0);
          gate.resume();
          continue;
        }
        const size = Math.max(1, Math.floor(next() * 300));
        gate.feed(input.subarray(at, at + size));
        at += size;
        out.push(passed());
        // What passed is never more than the room was given.
        expect(space.taken).toBeLessThanOrEqual(space.held);
      }
      out.push(passed());
      expect({ seed, same: Buffer.concat(out).equals(input) }).toEqual({ seed, same: true });
      expect(asked.length).toBe(waits);
    }
  });

  it("lets a waiting row and the rest of its read go as missing values when it is drained", () => {
    const space = room(100);
    const { gate, socket, asked, watch, passed } = gated();
    watch(Number.MAX_SAFE_INTEGER, space);
    const small = dataRow(["ab"]);
    const large = dataRow(["x".repeat(500)]);
    gate.feed(Buffer.concat([small, large, small, SUSPENDED]));
    expect(passed().equals(small)).toBe(true);
    expect(asked).toEqual([counted(["x".repeat(500)])]);
    expect(socket.paused).toBe(true);
    const before = space.taken;
    gate.drain();
    expect(passed().equals(Buffer.concat([missing(1), missing(1), SUSPENDED]))).toBe(true);
    // Rows let go count nothing, and nothing is kept out as too large.
    expect(space.taken).toBe(before);
    expect(gate.take()).toEqual([]);
    expect(socket.paused).toBe(false);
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
        const { gate, passed } = gated();
        feed(gate, Buffer.concat([packet, next]), splits(seed));
        const output = passed();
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
      expect(() => gated().gate.feed(header)).toThrow(/database/i);
    }
  });

  it("ends the connection, and throws nothing at the driver, where what waited cannot be read", () => {
    const { gate, socket, watch, asked } = gated();
    const impossible = Buffer.from("S0000");
    impossible.writeInt32BE(3, 1);
    watch(1024, room(0));
    gate.receive(dataRow(["waits for room"]));
    gate.receive(impossible);
    expect(asked).toHaveLength(1);
    expect(socket.ended).toEqual([]);
    expect(() => gate.resume()).not.toThrow();
    expect(socket.ended).toMatchObject([{ code: "datasource-unavailable" }]);
  });
});

it("ends only the connection if its parser throws on a data event", async () => {
  const stream = new PassThrough();
  stream.on("data", () => {
    throw new RangeError("parser failed");
  });
  const failed = new Promise<unknown>((resolve) => stream.on("error", resolve));
  rowGate({ connection: { stream } } as unknown as pg.Client);
  expect(() => stream.write(SUSPENDED)).not.toThrow();
  await expect(failed).resolves.toMatchObject({ code: "datasource-unavailable" });
  expect(stream.destroyed).toBe(true);
});
