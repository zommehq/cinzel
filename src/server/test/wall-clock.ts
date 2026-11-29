/**
 * A wall-clock bound for a test. The CI runner runs the unit suite beside
 * the four e2e shards on shared machines and is several times slower than
 * a laptop, so a bound is five times larger there. Structural assertions
 * (call counts) carry the proof on CI; the local bound catches a time
 * regression.
 */
export function wallClockBudget(ms: number): number {
  return process.env.CI ? ms * 5 : ms
}
