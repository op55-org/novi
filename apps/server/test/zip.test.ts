import { expect, it } from "vitest";
import { dataDescriptor, directory, zipStream } from "../src/platform/zip.ts";

/** What only a file past 4 GB shows is read here from its records; a smaller one is read whole (`spreadsheet.test.ts`). */

const GB = 1024 ** 3;

it("says sizes past 4 GB in 64 bits, and only the fields that need it", () => {
  const small = { name: "a", offset: 0, crc: 1, compressed: 5, size: 5, streamed: false };
  const large = { name: "b", offset: 40, crc: 2, compressed: 3 * GB, size: 5 * GB, streamed: true };
  const sizes = dataDescriptor(large);
  expect([sizes.length, sizes.readBigUInt64LE(8), sizes.readBigUInt64LE(16)]).toEqual([
    24,
    BigInt(3 * GB),
    BigInt(5 * GB),
  ]);
  const records = directory([small, large], 3 * GB + 100);
  const second = 46 + 1;
  // Needs version 4.5, as its header says; its size is in the extra field, alone.
  expect(records.readUInt16LE(second + 6)).toBe(45);
  expect(records.readUInt32LE(second + 20)).toBe(3 * GB);
  expect(records.readUInt32LE(second + 24)).toBe(0xffffffff);
  expect(records.readUInt16LE(second + 30)).toBe(12);
  expect(records.readBigUInt64LE(second + 46 + 1 + 4)).toBe(BigInt(5 * GB));
  // The directory begins within 32 bits: the plain record at the end says all.
  expect(records.length).toBe(second + 46 + 1 + 12 + 22);
});

it("says where a directory past 4 GB begins in the 64-bit record at its end", () => {
  const start = 6 * GB;
  const records = directory(
    [{ name: "b", offset: 5 * GB, crc: 2, compressed: 9, size: 9, streamed: true }],
    start,
  );
  const locator = records.length - 22 - 20;
  expect(records.readUInt32LE(locator)).toBe(0x07064b50);
  const record = Number(records.readBigUInt64LE(locator + 8)) - start;
  expect(records.readUInt32LE(record)).toBe(0x06064b50);
  expect(records.readBigUInt64LE(record + 48)).toBe(BigInt(start));
  expect(records.readUInt32LE(records.length - 6)).toBe(0xffffffff);
});

it("refuses to go on once it is let go, rather than waiting", async () => {
  const zip = zipStream(1);
  zip.open("a");
  const writing = zip.write(Buffer.alloc(1024));
  zip.close();
  await expect(writing).rejects.toThrow();
  await expect(zip.write(Buffer.alloc(1))).rejects.toThrow();
  await expect(zip.end()).rejects.toThrow();
});
