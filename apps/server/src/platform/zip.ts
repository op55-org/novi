import { crc32, createDeflateRaw, type DeflateRaw } from "node:zlib";

/**
 * A ZIP file written as it is made: small entries whole, then one entry of
 * any length, compressed as its bytes come. Nothing of it is held but what
 * the compressor holds. The layout is that of PKWARE's APPNOTE (6.3), the
 * container ISO/IEC 29500-2 gives an Office document.
 *
 * The streamed entry's sizes follow its data (a data descriptor), and past
 * 4 GB are written in 64 bits. Whether they will be is not known when the
 * entry's header is written, and Excel offers to repair a file whose sizes
 * take 64 bits where that header names a version before 4.5. So the header
 * names 4.5 always, and the directory the same.
 */
export interface ZipStream {
  /** A small entry, whole and uncompressed. All of them come before `open`. */
  entry(name: string, content: string): Uint8Array;
  /** Begins the streamed entry. */
  open(name: string): Uint8Array;
  /**
   * Compresses the streamed entry's next bytes, off the event loop. Gives
   * what has come out, which may be nothing yet. One at a time.
   */
  write(bytes: Uint8Array): Promise<Uint8Array[]>;
  /** The rest of the streamed entry, and the file's directory. */
  end(): Promise<Uint8Array[]>;
  /** Lets go of the compressor, where the file is not written to its end. */
  close(): void;
}

/** What the directory says of an entry. */
export interface ZipEntry {
  name: string;
  /** Where its header begins in the file. */
  offset: number;
  crc: number;
  compressed: number;
  size: number;
  streamed: boolean;
}

/** The largest number a field of 32 bits says itself: this one says that the 64-bit field has it. */
const MAX_32 = 0xffffffff;
/** Versions of the format an entry needs: 2.0 for one written whole, 4.5 for 64-bit sizes. */
const WHOLE = 20;
const STREAMED = 45;
/** Flags: sizes follow the data (bit 3); names are UTF-8 (bit 11). */
const flagsOf = (streamed: boolean): number => (streamed ? 0x0808 : 0x0800);
const methodOf = (streamed: boolean): number => (streamed ? 8 : 0);
const versionOf = (streamed: boolean): number => (streamed ? STREAMED : WHOLE);
/** 1980-01-01, the first day the format can write: a file says nothing of when it was made. */
const DATE = 0x0021;

/** Numbers in the format's byte order, each as `[its bytes, itself]`. */
function fields(...values: readonly (readonly [2 | 4 | 8, number])[]): Buffer<ArrayBuffer> {
  const out = Buffer.alloc(values.reduce((sum, [bytes]) => sum + bytes, 0));
  let at = 0;
  for (const [bytes, value] of values) {
    if (bytes === 8) out.writeBigUInt64LE(BigInt(value), at);
    else out.writeUIntLE(value, at, bytes);
    at += bytes;
  }
  return out;
}

function header(entry: ZipEntry): Buffer {
  const name = Buffer.from(entry.name);
  const { streamed } = entry;
  return Buffer.concat([
    fields(
      [4, 0x04034b50],
      [2, versionOf(streamed)],
      [2, flagsOf(streamed)],
      [2, methodOf(streamed)],
      [2, 0],
      [2, DATE],
      [4, entry.crc],
      [4, entry.compressed],
      [4, entry.size],
      [2, name.length],
      [2, 0],
    ),
    name,
  ]);
}

/** The sizes that follow a streamed entry's data: in 64 bits where one of them needs it. */
export function dataDescriptor(entry: ZipEntry): Buffer {
  const bytes = entry.size >= MAX_32 || entry.compressed >= MAX_32 ? 8 : 4;
  return fields([4, 0x08074b50], [4, entry.crc], [bytes, entry.compressed], [bytes, entry.size]);
}

/** The directory of `entries`, which begins at `start`, and the records that end the file. */
export function directory(entries: readonly ZipEntry[], start: number): Buffer {
  const listed = entries.map((entry) => {
    const name = Buffer.from(entry.name);
    // Only the fields too large for 32 bits, in this order.
    const large = [entry.size, entry.compressed, entry.offset].filter((value) => value >= MAX_32);
    const extra =
      large.length === 0
        ? Buffer.alloc(0)
        : fields([2, 1], [2, 8 * large.length], ...large.map((value) => [8, value] as const));
    return Buffer.concat([
      fields(
        [4, 0x02014b50],
        [2, STREAMED],
        [2, versionOf(entry.streamed)],
        [2, flagsOf(entry.streamed)],
        [2, methodOf(entry.streamed)],
        [2, 0],
        [2, DATE],
        [4, entry.crc],
        [4, Math.min(entry.compressed, MAX_32)],
        [4, Math.min(entry.size, MAX_32)],
        [2, name.length],
        [2, extra.length],
        // No comment, disk 0, no attributes.
        [2, 0],
        [2, 0],
        [2, 0],
        [4, 0],
        [4, Math.min(entry.offset, MAX_32)],
      ),
      name,
      extra,
    ]);
  });
  const length = listed.reduce((sum, each) => sum + each.length, 0);
  const count = entries.length;
  if (start >= MAX_32) {
    listed.push(
      fields(
        [4, 0x06064b50],
        // The bytes of this record after this field.
        [8, 44],
        [2, STREAMED],
        [2, STREAMED],
        [4, 0],
        [4, 0],
        [8, count],
        [8, count],
        [8, length],
        [8, start],
      ),
      fields([4, 0x07064b50], [4, 0], [8, start + length], [4, 1]),
    );
  }
  listed.push(
    fields(
      [4, 0x06054b50],
      [2, 0],
      [2, 0],
      [2, count],
      [2, count],
      [4, length],
      [4, Math.min(start, MAX_32)],
      [2, 0],
    ),
  );
  return Buffer.concat(listed);
}

/** Starts a ZIP file whose streamed entry is compressed at `level` (zlib's, 1 to 9). */
export function zipStream(level: number): ZipStream {
  const entries: ZipEntry[] = [];
  /** Where the next byte of the file goes. */
  let at = 0;
  let streamed: ZipEntry | null = null;
  let deflate: DeflateRaw | null = null;
  let out: Uint8Array[] = [];
  /** Settles the write or the end under way when the compressor fails or is let go. */
  let fail: (error: Error) => void = () => undefined;

  const begun = (): { entry: ZipEntry; stream: DeflateRaw } => {
    if (streamed === null || deflate === null || deflate.destroyed) {
      throw new Error("The ZIP file has no open entry.");
    }
    return { entry: streamed, stream: deflate };
  };
  /** Does `work`, and gives what the compressor put out by then. */
  const step = async (work: (done: () => void) => void): Promise<Uint8Array[]> => {
    await new Promise<void>((resolve, reject) => {
      fail = reject;
      work(resolve);
    });
    const pieces = out;
    out = [];
    if (streamed) for (const piece of pieces) streamed.compressed += piece.byteLength;
    return pieces;
  };

  return {
    entry(name, content) {
      const bytes = Buffer.from(content);
      const entry: ZipEntry = {
        name,
        offset: at,
        crc: crc32(bytes),
        compressed: bytes.length,
        size: bytes.length,
        streamed: false,
      };
      entries.push(entry);
      const whole = Buffer.concat([header(entry), bytes]);
      at += whole.length;
      return whole;
    },
    open(name) {
      streamed = { name, offset: at, crc: 0, compressed: 0, size: 0, streamed: true };
      entries.push(streamed);
      deflate = createDeflateRaw({ level });
      deflate.on("data", (piece: Uint8Array) => out.push(piece));
      deflate.on("error", (error) => fail(error));
      deflate.on("close", () => fail(new Error("The ZIP file was let go before its end.")));
      const opening = header(streamed);
      at += opening.length;
      return opening;
    },
    async write(bytes) {
      const { entry, stream } = begun();
      entry.crc = crc32(bytes, entry.crc);
      entry.size += bytes.byteLength;
      return step((done) => stream.write(bytes, (error) => (error ? fail(error) : done())));
    },
    async end() {
      const { entry, stream } = begun();
      const rest = await step((done) => stream.end().once("end", done));
      const sizes = dataDescriptor(entry);
      at += entry.compressed + sizes.length;
      return [...rest, sizes, directory(entries, at)];
    },
    close() {
      deflate?.destroy();
    },
  };
}
