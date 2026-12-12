import {
  AtomcodeCotCollector,
  batchAtomcodeCotEntries,
  normalizeAtomcodeCotMarker,
  type AtomcodeCotMarker,
} from './atomcode-cot.js';

export type FreeLoopCotMarker = AtomcodeCotMarker;
export const FreeLoopCotCollector = AtomcodeCotCollector;
export const batchFreeLoopCotEntries = batchAtomcodeCotEntries;

/** Validate an OSC `cot` control marker emitted by `freeloop-runner`. */
export function normalizeFreeLoopCotMarker(
  cliId: string | undefined,
  payload: unknown,
): FreeLoopCotMarker | undefined {
  if (cliId !== 'freeloop') return undefined;
  return normalizeAtomcodeCotMarker('atomcode', payload);
}
