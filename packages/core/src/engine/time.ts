/** The runtime's unit steps: an author declares seconds, the engine keeps ms, and every boundary goes through these. */
export function secondsToMs(seconds: number): number {
  return seconds * 1000;
}

/** One count of engine milliseconds as seconds, exact — the text a shell's `sleep` reads. */
export function msToS(ms: number): number {
  return ms / 1000;
}

/** Whole seconds between two engine timestamps, floored: a wire row's `waited_s` reports what it completed, not the fraction it was
 * woken early by. */
export function elapsedS(fromMs: number, toMs: number): number {
  return Math.floor(msToS(toMs - fromMs));
}
