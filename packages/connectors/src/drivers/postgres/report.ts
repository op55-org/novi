import { unavailable } from "../../errors.ts";
import { engineText, MESSAGE_BYTES, MessageHead } from "../../message.ts";

/** A failure of the protocol. No part of the bytes or a parser's exception is safe to log. */
export function unreadable() {
  return unavailable(
    "Novi could not read the database's reply. Try again, or check the database server and port.",
  );
}

/**
 * ErrorResponse and NoticeResponse are zero-terminated fields followed by
 * a final zero. Preserve small reports exactly. In a long one keep only
 * the primary text and the fields needed to classify it, in any order.
 * A detail or context can be as long as the primary text itself.
 */
export class Report {
  readonly #kind: number;
  readonly #size: number;
  readonly #small: Buffer | null;
  readonly #primary: MessageHead | null;
  #field = "";
  #severity = "";
  #code = "";
  #position = "";
  #ended = false;
  #received = 0;

  constructor(kind: number, size: number) {
    this.#kind = kind;
    this.#size = size;
    this.#primary = size > MESSAGE_BYTES ? new MessageHead() : null;
    this.#small = size <= MESSAGE_BYTES ? Buffer.allocUnsafe(size) : null;
  }

  get left(): number {
    return this.#size - this.#received;
  }

  add(piece: Buffer): void {
    if (this.#small) piece.copy(this.#small, this.#received);
    this.#received += piece.length;
    let i = 0;
    while (i < piece.length) {
      if (this.#ended) throw unreadable();
      if (this.#field === "") {
        if (piece[i] === 0) this.#ended = true;
        else this.#field = piece.toString("latin1", i, i + 1);
        i++;
        continue;
      }
      const zero = piece.indexOf(0, i);
      const end = zero === -1 ? piece.length : zero;
      if (this.#primary !== null) {
        const part = piece.subarray(i, end);
        switch (this.#field) {
          case "M":
            this.#primary.add(part);
            break;
          case "C":
            this.#code += part.toString("latin1", 0, 5 - this.#code.length);
            break;
          case "S":
            this.#severity += part.toString("utf8", 0, 24 - this.#severity.length);
            break;
          case "P":
            this.#position += part.toString("latin1", 0, 10 - this.#position.length);
            break;
        }
      }
      if (zero !== -1) this.#field = "";
      i = end + 1;
    }
  }

  /** Reframe before the parser. Even a partial secret must stay out of the shortened report. */
  frame(password?: string): Buffer {
    if (!this.#ended) throw unreadable();
    const body = this.#small ?? this.#shorten(password);
    const header = Buffer.allocUnsafe(5);
    header[0] = this.#kind;
    header.writeInt32BE(4 + body.length, 1);
    return Buffer.concat([header, body]);
  }

  #shorten(password?: string): Buffer {
    const primary = this.#primary;
    if (!primary) throw unreadable();
    // When detail alone overflowed, name the size of the entire report.
    const size = primary.bytes > MESSAGE_BYTES ? primary.bytes : this.#size;
    const text = engineText(primary.text(), [password], size);
    const position = this.#position ? `P${this.#position}\0` : "";
    return Buffer.from(`S${this.#severity}\0C${this.#code}\0M${text}\0${position}\0`);
  }
}
