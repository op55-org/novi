/**
 * Where the server reads the time. Everything that compares or stores times
 * (sessions, tokens, rate limits, jobs) takes a clock, so tests can move it.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
