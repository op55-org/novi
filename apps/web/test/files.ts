import {
  DOWNLOAD_ID_HEADER,
  type DownloadCut,
  type DownloadOutcome,
  downloadOutcomeSchema,
  type ErrorCode,
  newId,
} from "@novi/core";
import { type Answer, ok, refuse } from "./wire.ts";

/** What holds back the rest of a file until the test lets it go. */
interface Held {
  pass(signal?: AbortSignal | null): Promise<void>;
}

/** Who asked, as a fake knows people: null for no one signed in. */
type Person = { user: { id: string } } | null;

/**
 * The files a fake server writes, ending as the server's do: at the row
 * limit, or another the test names, with a valid file of the first rows
 * that says nothing of it; or broken before their end. How each ended is
 * told by the id its response named, once it has ended or broken, to
 * whoever downloaded it.
 */
export class FakeFiles {
  /** The most rows a file holds, as the server's settings say. */
  limit = 1_000_000;
  /** Set to end files at another limit than the row limit: after how many rows, and which. */
  endsAt: { rows: number; cut: DownloadCut } | null = null;
  /**
   * Set to break files after so many rows, and the code their downloads
   * failed with: null for a server that was killed, which recorded none.
   */
  breaksAt: { rows: number; code: ErrorCode | null } | null = null;
  /** Set to tell of files what a server says of ones longer than a test writes. */
  ended: DownloadOutcome | null = null;
  /** The rows of an answer, where the fake keeps none of its own. */
  rows: readonly string[] = ["1"];
  readonly #gate: Held;
  readonly #ended = new Map<string, { person: string | undefined; outcome: DownloadOutcome }>();

  /** `gate`: closed, a file sends its headings, and the rest once it is released. */
  constructor(gate: Held) {
    this.#gate = gate;
  }

  /** The file of an answer, as its headings and then its rows, a line each, named `name`. */
  answer(
    name: string,
    person: Person,
    signal: AbortSignal | null,
    [head = "", ...rows]: readonly string[] = ["id", ...this.rows],
  ): Response {
    const id = newId();
    const { limit, endsAt, breaksAt } = this;
    const most = Math.min(limit, endsAt?.rows ?? limit);
    const kept = rows.slice(0, most);
    const outcome: DownloadOutcome =
      kept.length === rows.length
        ? { state: "whole", rows: kept.length }
        : {
            state: "cut",
            rows: kept.length,
            cut: endsAt && endsAt.rows < limit ? endsAt.cut : "rows",
          };
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const end = (ended: DownloadOutcome) =>
          this.#ended.set(id, { person: person?.user.id, outcome: ended });
        controller.enqueue(encoder.encode(head));
        try {
          await this.#gate.pass(signal);
        } catch (error) {
          end({ state: "failed", rows: 0, code: "query-cancelled" });
          controller.error(error);
          return;
        }
        for (const row of kept.slice(0, breaksAt?.rows)) {
          controller.enqueue(encoder.encode(`\r\n${row}`));
        }
        // As the server: how it ended is kept before it ends or breaks.
        if (breaksAt !== null) {
          const { rows, code } = breaksAt;
          if (code !== null) end({ state: "failed", rows, code });
          controller.error(new TypeError("network error"));
          return;
        }
        end(this.ended ?? outcome);
        controller.close();
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        [DOWNLOAD_ID_HEADER]: id,
      },
    });
  }

  /** How a download ended, as the server's route answers it. */
  outcome(id: string, person: Person): Answer {
    const found = this.#ended.get(id);
    return found !== undefined && found.person === person?.user.id
      ? ok(downloadOutcomeSchema.parse(found.outcome))
      : refuse(404, "not-found", "There is no such download of yours, or it has not ended.");
  }
}

/** The limits a server on its defaults says it holds people's work to (`settingsRoutes.get`). */
export const LIMITS = {
  downloadRows: 1_000_000,
  downloadBytes: 1024 ** 3,
  downloadRowBytes: 64 * 1024 ** 2,
  downloadMs: 30 * 60_000,
  combineValues: 100_000,
};
