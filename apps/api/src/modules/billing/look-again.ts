/** Asks for another look at what was left open (#1697). What the look does: open-changes-look.ts. */
import { AsyncLocalStorage } from 'node:async_hooks';

/** By the second, a request without an answer cannot be on its way any more. */
const SOON_MS = [60_000, 6 * 60_000];

/** Set while the look runs: what it leaves open waits for the next one, and is not looked at in turn. */
export const looking = new AsyncLocalStorage<true>();
/** Set while this process looks at all. */
let lookIn: ((ms: number) => void) | undefined;

/** Returns its end. */
export function onLeftOpen(look: (ms: number) => void): () => void {
  lookIn = look;
  return () => {
    if (lookIn === look) lookIn = undefined;
  };
}

/** Something was left open that may be free in a moment. Nothing happens where nobody looks. */
export function lookAgainSoon(): void {
  if (!looking.getStore()) SOON_MS.forEach((ms) => lookIn?.(ms));
}
