/** True when the real-time SLO checks are switched on (REAL_REPO_CHECKS=1). */
export declare const REAL_TIMING: boolean;
/** The real-time budget `ms` when REAL_REPO_CHECKS=1, otherwise no limit. */
export declare const realBudget: (ms: number) => number;
/**
 * Runs `run` on a fake clock, stepping it forward until `run` settles, and returns the virtual
 * milliseconds that passed. Rethrows what `run` throws. Restores real timers afterwards.
 */
export declare function virtualElapsedMs(
  run: () => Promise<unknown>,
  capMs?: number
): Promise<number>;
//# sourceMappingURL=virtual-clock.d.ts.map
