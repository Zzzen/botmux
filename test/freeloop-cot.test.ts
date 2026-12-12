import { describe, expect, it } from 'vitest';
import {
  FreeLoopCotCollector,
  batchFreeLoopCotEntries,
  normalizeFreeLoopCotMarker,
} from '../src/services/freeloop-cot.js';

describe('FreeLoop ACP CoT collector & marker normalizer', () => {
  it('collects agent_thought_chunk, tool_call, tool_call_update, and pre-tool text without leaking final reply', () => {
    const cot = new FreeLoopCotCollector();
    const emitted = [
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting repo' } }),
      ...cot.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running tests...' } }),
      ...cot.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_1',
        title: 'Run vitest',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'pnpm test' },
      }),
      ...cot.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_1',
        status: 'completed',
        rawOutput: { exitCode: 0, output: 'all passed' },
      }),
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Preparing summary' } }),
      ...cot.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer' } }),
      ...cot.flush(),
    ];

    expect(emitted.some(e => e.kind === 'thinking' && e.text.includes('Inspecting repo'))).toBe(true);
    expect(emitted.some(e => e.kind === 'text' && e.text.includes('Running tests...'))).toBe(true);
    expect(emitted.some(e => e.kind === 'tool_call' && e.id === 'tc_1')).toBe(true);
    expect(emitted.some(e => e.kind === 'tool_result' && e.id === 'tc_1')).toBe(true);
    expect(emitted.some(e => e.kind === 'thinking' && e.text.includes('Preparing summary'))).toBe(true);
    expect(emitted.some(e => e.kind === 'text' && e.text.includes('Final answer'))).toBe(false);

    for (const batch of batchFreeLoopCotEntries(emitted)) {
      const normalized = normalizeFreeLoopCotMarker('freeloop', {
        entries: batch,
        turnId: 'turn_1',
        dispatchAttempt: 0,
      });
      expect(normalized?.entries).toEqual(batch);
      expect(normalized?.turnId).toBe('turn_1');
      expect(normalized?.dispatchAttempt).toBe(0);
    }
  });

  it('rejects non-freeloop cliIds and malformed payloads', () => {
    const valid = { entries: [{ kind: 'thinking', text: 'hello' }] };
    expect(normalizeFreeLoopCotMarker('atomcode', valid)).toBeUndefined();
    expect(normalizeFreeLoopCotMarker('codex', valid)).toBeUndefined();
    expect(normalizeFreeLoopCotMarker(undefined, valid)).toBeUndefined();
    expect(normalizeFreeLoopCotMarker('freeloop', { entries: [] })).toBeUndefined();
    expect(normalizeFreeLoopCotMarker('freeloop', { entries: [{ kind: 'thinking', text: 'ok' }], extra: 1 })).toBeUndefined();
  });
});
