import type { RunState } from "@novi/core";

/** Every run starts here, before it can take a preparation turn. */
export const WAITING = "waiting";

/** A dashboard or a question over several sources is running while any part is with an engine. */
export function together(states: Iterable<RunState>): RunState {
  for (const state of states) if (state === "running") return "running";
  return WAITING;
}

/**
 * One execution's state, shared by its starter, joiners and other servers.
 * Waiting is independent of the run clock. A connection turn and growth
 * wait on the clock, a source place and first room wait with it stopped.
 */
export class RunProgress {
  #state: RunState = WAITING;
  readonly #tell: (state: RunState) => void;

  constructor(tell: (state: RunState) => void) {
    this.#tell = tell;
  }

  get state(): RunState {
    return this.#state;
  }

  /** A source or memory wait, or the statement leaving the engine. */
  readonly onWait = () => this.follow(WAITING);
  /** Neither keeping an answer nor preparing another attempt is time with the engine. */
  readonly onEnd = this.onWait;
  /** A dispatch, or the engine able to continue after growth. */
  readonly onRun = () => this.follow("running");

  /** Follow another execution while joined to it. */
  follow(state: RunState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#tell(state);
  }
}
