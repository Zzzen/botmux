import type { CotEntry } from '../types.js';
import {
  AtomcodeCotCollector,
  batchAtomcodeCotEntries,
  normalizeAtomcodeCotMarker,
  type AtomcodeCotMarker,
} from './atomcode-cot.js';

export type FreeLoopCotMarker = AtomcodeCotMarker;
export const batchFreeLoopCotEntries = batchAtomcodeCotEntries;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Explicit public-event contract for FreeLoop ACP `agent_thought_chunk` updates.
 * FreeLoop's raw `reasoning_delta` stream can mix private reasoning with public
 * summaries; only chunks explicitly tagged `_meta: { visibility: 'public' }` may
 * be displayed on the shared-chat `cot` channel.
 */
export function isPublicFreeLoopThoughtUpdate(update: unknown): boolean {
  if (!isRecord(update) || update.sessionUpdate !== 'agent_thought_chunk') return false;
  return isRecord(update._meta) && update._meta.visibility === 'public';
}

/** Per-turn FreeLoop ACP CoT collector that fail-closes unannotated/private thoughts. */
export class FreeLoopCotCollector {
  private readonly inner = new AtomcodeCotCollector();

  observe(update: unknown): CotEntry[] {
    if (isRecord(update) && update.sessionUpdate === 'agent_thought_chunk' && !isPublicFreeLoopThoughtUpdate(update)) {
      return [];
    }
    return this.inner.observe(update);
  }

  flush(): CotEntry[] {
    return this.inner.flush();
  }
}

/** Validate an OSC `cot` control marker emitted by `freeloop-runner`. */
export function normalizeFreeLoopCotMarker(
  cliId: string | undefined,
  payload: unknown,
): FreeLoopCotMarker | undefined {
  if (cliId !== 'freeloop') return undefined;
  return normalizeAtomcodeCotMarker('atomcode', payload);
}
