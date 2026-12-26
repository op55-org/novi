/**
 * A step of starting Novi that failed, said for whoever runs it: what Novi
 * was doing and to what, why (the common causes in words), what it left,
 * and what to do. Never a password or a whole connection string.
 *
 * It is a file of its own, which imports nothing: the thread that draws a
 * report's charts makes one too (`offered.ts`), and is stopped when it takes
 * too long. A driver's native module loading there as it is stopped would
 * end the whole server.
 */
export class StartError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StartError";
  }
}
