import { randomUUID } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import type { DriverValue, RunEnd, RunHandle } from "@novi/connectors";
import { NoviError } from "@novi/core";
import type { SecretBox } from "../platform/secret-box.ts";

const unavailable = () =>
  new NoviError(
    "unavailable",
    "Novi could not hold this download while checking its columns. Try a smaller download, or ask an administrator to check temporary storage.",
  );

/**
 * No bytes of a download built on SQL can leave until the final description.
 * Keep a batch at a time in memory. Unlink the private file before writing
 * any values, and bind each sealed batch to this download and its position.
 */
export async function checkedDownload(
  handle: RunHandle,
  verify: () => Promise<void>,
  secrets: SecretBox,
  maxRows: number,
  maxBytes: number,
  checkpoint: () => void,
) {
  const gib = maxBytes / 2 ** 30;
  const limit = Number.isInteger(gib) ? `${gib} GiB` : `${maxBytes} bytes`;
  const tooLarge = () =>
    new NoviError(
      "query-too-large",
      `This download exceeds the limit of ${limit} for checking its columns. Choose fewer rows or columns.`,
    );
  const rows = handle.batches[Symbol.asyncIterator]();
  const id = randomUUID();
  const path = join(tmpdir(), `novi-download-${id}`);
  const binding = (i: number) => ({ entity: "download", id, field: String(i) });
  let file: FileHandle | undefined;
  let linked = false;
  const sizes: number[] = [];
  let end: RunEnd;
  try {
    const opened = await open(path, "wx+", 0o600).catch(() => {
      throw unavailable();
    });
    file = opened;
    linked = true;
    await unlink(path).catch(() => {
      throw unavailable();
    });
    linked = false;
    let count = 0;
    let bytes = 0;
    // The driver is asked for one extra row. A batch ending exactly at
    // the cap still needs its next step to tell a complete file from a cut.
    for (;;) {
      checkpoint();
      const step = await rows.next();
      if (step.done) {
        end = step.value;
        if (!end.complete && end.cut === "bytes") throw tooLarge();
        break;
      }
      const batch = step.value.slice(0, maxRows - count);
      if (batch.length) {
        count += batch.length;
        const sealed = secrets.sealBytes(serialize(batch), binding(sizes.length));
        // The driver's estimate excludes serialization and sealing overhead.
        bytes += sealed.length;
        if (bytes > maxBytes) throw tooLarge();
        await opened.writeFile(sealed).catch(() => {
          throw unavailable();
        });
        sizes.push(sealed.length);
      }
      if (step.value.length > batch.length) {
        await rows.return?.();
        end = { complete: false, cut: "rows" };
        break;
      }
    }
    await verify();
    async function* replay(): AsyncGenerator<DriverValue[][], RunEnd> {
      let offset = 0;
      for (const [i, size] of sizes.entries()) {
        checkpoint();
        const sealed = Buffer.allocUnsafe(size);
        let read = 0;
        while (read < size) {
          const { bytesRead } = await opened
            .read(sealed, read, size - read, offset + read)
            .catch(() => {
              throw unavailable();
            });
          if (!bytesRead) throw unavailable();
          read += bytesRead;
        }
        offset += size;
        yield deserialize(secrets.openBytes(sealed, binding(i))) as DriverValue[][];
      }
      return end;
    }
    return {
      handle: { ...handle, batches: replay() },
      close: () => opened.close(),
    };
  } catch (error) {
    await rows.return?.().catch(() => undefined);
    await file?.close().catch(() => undefined);
    // Some filesystems refuse to remove an open file. Retry only the
    // entry this request created and never wrote to.
    if (linked) await unlink(path).catch(() => undefined);
    throw error;
  }
}
