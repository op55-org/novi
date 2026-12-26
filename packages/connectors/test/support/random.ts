/**
 * Generated cases fixed by a seed, so a property that fails can be run
 * again with the same values: print the seed with the failure.
 */

/** A generator of numbers from 0 (included) to 1, the same sequence for the same seed. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The generator the row gates' packets are cut by: a linear congruential
 * one. Where a packet is split decides what a gate is shown at once, so
 * another generator, with the same seeds, tries other splits.
 */
export function splits(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}
