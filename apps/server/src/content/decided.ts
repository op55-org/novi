/** Thrown by a move asked only to decide, once everything is decided and before anything is written. */
export class Decided extends Error {
  constructor() {
    super("The move was decided and not made.");
    this.name = "Decided";
  }
}
