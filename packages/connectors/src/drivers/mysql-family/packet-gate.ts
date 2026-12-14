import type { RunRoom } from "../../room.ts";

/**
 * Keeps `mysql2` from taking in a packet its run has no room for. `mysql2`
 * reads a whole protocol packet before it decodes the row in it, so a row
 * of one 1 GB value would be held whole before the driver could measure it.
 * The gate sits between the connection's socket and `mysql2`'s parser, sees
 * each packet by its header (three bytes of length, little-endian, and one
 * of sequence), and passes everything on as it arrives, holding at most the
 * four bytes of a header and, while it waits, the rest of the socket's read.
 *
 * - **A packet is counted as it passes**, in its run's room, by its length,
 *   while a statement's answer is watched (`watch`). It stays counted until
 *   the driver counts the row it carries in its place (`settle`), or the
 *   next packet begins. A row longer than a packet arrives in parts of
 *   `MAX_PACKET` bytes, counted together until the last.
 * - **A packet the room has no space for waits at the server.** The gate
 *   stops reading the socket at its header and tells the driver (`blocked`),
 *   which asks for its room; the server meanwhile waits to send. Once the
 *   room is there the driver lets the gate go on (`admit`), and the packet
 *   is taken in without being measured against the room again: a room is
 *   granted only as far as its result's limit, and past it what is taken
 *   is counted all the same. If the run cannot have it, the driver ends
 *   the connection, which a result read in part cannot be left on.
 * - **A packet longer than the run may still read** (`limit`) is not
 *   taken in: the gate stops at its header and tells the driver
 *   (`tooLong`), which ends the rows there and the connection with them.
 * - **The reader stops the socket here too** (`pause`), at a packet's
 *   start, so no packet is parsed while it is stopped: `mysql2`'s own pause
 *   would keep the rest of a read, parsed and uncounted.
 * - **A connection being ended is read to the end and nothing kept**
 *   (`drain`): the server is asked to stop the statement while the gate
 *   reads on and drops what arrives, and the connection is closed after.
 *   A server left writing a row to a socket nobody reads, and then cut off
 *   or told to stop, can fail itself (MariaDB 10.6 ends with signal 11).
 */

/** The longest packet; a longer payload goes on in further packets. */
const MAX_PACKET = 0xffffff;
const HEADER = 4;

/** What a statement's answer is watched for. */
export interface PacketWatch {
  room: RunRoom;
  /** The most bytes one row may arrive in now: what the run may still read, and `READ_SLACK`. */
  limit(): number;
  /** Told that a row of `bytes` is longer than `limit`: the gate has stopped reading the socket for good. */
  tooLong(bytes: number): void;
  /**
   * Told that a packet of `bytes` waits for room: the gate has stopped
   * reading the socket, and goes on once `resume` is called.
   */
  blocked(bytes: number): void;
}

/** How the gate reaches the socket it reads, to stop and go on reading it. */
export interface GateSocket {
  pause(): void;
  resume(): void;
}

export class PacketGate {
  #watch: PacketWatch | null = null;
  /** Bytes of the packets passing, counted in the room until their row is. */
  #passing = 0;
  /** Whether the packet passing is a part of a longer payload, whose next part follows. */
  #part = false;
  /** While a packet waits, for room or for the reader: what arrived from its header on. */
  #waiting: Buffer[] | null = null;
  /** Whether the reader stopped the socket. */
  #paused = false;
  /** Whether everything from here on is read and dropped. */
  #draining = false;
  /** Whether the gate waits for room for the packet at its header. */
  #wantsRoom = false;
  /** Whether the packet at its header waited for room, and was granted it. */
  #granted = false;
  readonly #header = Buffer.alloc(HEADER);
  #have = 0;
  /** How many of the header's bytes arrived in earlier pieces and wait to be passed on. */
  #carried = 0;
  /** Bytes of the current packet still to pass on. */
  #pass = 0;
  readonly #socket: GateSocket;
  readonly #deliver: (bytes: Buffer) => void;

  constructor(socket: GateSocket, deliver: (bytes: Buffer) => void) {
    this.#socket = socket;
    this.#deliver = deliver;
  }

  /** Counts the packets of a statement's answer from here on, as `watch` says. */
  watch(watch: PacketWatch): void {
    this.#watch = watch;
    this.#passing = 0;
    this.#part = false;
  }

  /**
   * Stops counting, and lets the socket go on for whatever the connection
   * is asked next; what was counted and not settled is given back.
   */
  unwatch(): void {
    this.settle();
    this.#watch = null;
    this.#wantsRoom = false;
    this.#granted = false;
    this.#paused = false;
    this.#flow();
  }

  /** Whether a packet waits at its header for room the run asked for. */
  get wantsRoom(): boolean {
    return this.#wantsRoom;
  }

  /** Gives back what the packets passing were counted, now that their row is. */
  settle(): void {
    this.#watch?.room.take(-this.#passing);
    this.#passing = 0;
  }

  /** Bytes counted for packets passing whose row is not counted yet. */
  get passing(): number {
    return this.#passing;
  }

  /** Stops the socket at the next packet's start, for the reader. */
  pause(): void {
    this.#paused = true;
  }

  /** Goes on reading for the reader. */
  resume(): void {
    this.#paused = false;
    this.#flow();
  }

  /**
   * Reads everything the server sends from here on and drops it, for a
   * connection that is being ended: what waited is dropped, what was
   * counted is given back, and nothing reaches `mysql2` again.
   */
  drain(): void {
    this.settle();
    this.#watch = null;
    this.#draining = true;
    this.#waiting = null;
    this.#paused = false;
    this.#wantsRoom = false;
    this.#socket.resume();
  }

  /** Goes on after a packet waited for room that the run now has. */
  admit(): void {
    if (!this.#wantsRoom) return;
    this.#wantsRoom = false;
    this.#granted = true;
    this.#flow();
  }

  /** Feeds on what arrived while a packet waited, unless it still waits; then reads the socket again. */
  #flow(): void {
    const waiting = this.#waiting;
    if (waiting === null || this.#paused || this.#wantsRoom || this.#draining) return;
    this.#waiting = null;
    this.#have = 0;
    this.#carried = 0;
    this.feed(waiting.length === 1 ? (waiting[0] as Buffer) : Buffer.concat(waiting));
    if (this.#waiting === null) this.#socket.resume();
  }

  /** Reads one piece of what the server sent, and passes on what `mysql2` may see. */
  feed(chunk: Buffer): void {
    if (this.#draining) return;
    if (this.#waiting !== null) {
      // The socket was stopped; what it had read already waits with the rest.
      this.#waiting.push(chunk);
      this.#socket.pause();
      return;
    }
    const deliver = this.#deliver;
    let from = 0;
    let i = 0;
    while (i < chunk.length) {
      if (this.#pass > 0) {
        const n = Math.min(this.#pass, chunk.length - i);
        i += n;
        this.#pass -= n;
        continue;
      }
      // A header: its bytes in this piece start here, unless some were carried.
      const start = i - (this.#have - this.#carried);
      while (this.#have < HEADER && i < chunk.length) {
        this.#header[this.#have++] = chunk[i] as number;
        i++;
      }
      if (this.#have < HEADER) break;
      const length = this.#header.readUIntLE(0, 3);
      const watch = this.#watch;
      if (watch !== null || this.#paused) {
        // A packet that ends a payload's last part is done with: its row is counted by now.
        if (!this.#part) this.settle();
        const room = watch?.room;
        const long = watch !== null && this.#passing + length > watch.limit();
        const short = room !== undefined && !this.#granted && room.held - room.taken < length;
        if (this.#paused || short || long) {
          // Waits: what came before passes on, the header and the rest wait.
          if (start > from) deliver(chunk.subarray(from, start));
          this.#waiting = [Buffer.from(this.#header.subarray(0, this.#have)), chunk.subarray(i)];
          this.#socket.pause();
          if (this.#paused) return;
          this.#wantsRoom = true;
          if (long) watch?.tooLong(this.#passing + length);
          else watch?.blocked(length);
          return;
        }
        this.#granted = false;
        if (room !== undefined) {
          room.take(length);
          this.#passing += length;
        }
        this.#part = length === MAX_PACKET;
      }
      if (this.#carried > 0) {
        if (start > from) deliver(chunk.subarray(from, start));
        deliver(Buffer.from(this.#header.subarray(0, this.#carried)));
        from = start;
      }
      this.#have = 0;
      this.#carried = 0;
      this.#pass = length;
    }
    // A header the piece ends inside is held, and passed on once it is decided.
    const end = chunk.length - (this.#have - this.#carried);
    if (end > from) deliver(chunk.subarray(from, end));
    this.#carried = this.#have;
  }
}

/** The socket a `mysql2` connection reads, and its listeners. */
interface Streamed {
  stream: NodeJS.EventEmitter & GateSocket;
}

/** `mysql2`'s parser, as far as the gate reaches into it. */
interface Parsed {
  packetParser?: { _reusablePacket?: { buffer?: unknown } };
}

const NOTHING = Buffer.alloc(0);

/**
 * Lets go of the last packet `mysql2` parsed. Its parser hands every
 * packet to its handlers in one object of its own, which keeps the
 * packet's bytes until the next packet arrives: the bytes of a row
 * handed over would stay held, counted nowhere, for as long as the next
 * row waits at the server. A packet's handlers are done with it when they
 * return (`mysql2` copies one it keeps), so it is let go once they have.
 */
function forget(connection: object): void {
  const packet = (connection as Parsed).packetParser?._reusablePacket;
  if (packet !== undefined && Buffer.isBuffer(packet.buffer)) packet.buffer = NOTHING;
}

const gates = new WeakMap<object, PacketGate>();

/**
 * The gate between `connection`'s socket and its parser, put there the
 * first time it is asked for: the gate takes the place of the socket's
 * `data` listeners (`mysql2` feeds its packet parser from one) and hands
 * them what it lets through.
 */
export function packetGate(connection: object): PacketGate {
  const existing = gates.get(connection);
  if (existing !== undefined) return existing;
  const stream = (connection as Streamed).stream;
  const listeners = stream.listeners("data") as ((chunk: Buffer) => void)[];
  stream.removeAllListeners("data");
  const gate = new PacketGate(stream, (bytes) => {
    for (const listener of listeners) listener.call(stream, bytes);
    forget(connection);
  });
  stream.on("data", (chunk: Buffer) => gate.feed(chunk));
  gates.set(connection, gate);
  return gate;
}
