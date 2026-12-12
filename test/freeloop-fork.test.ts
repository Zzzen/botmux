import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FreeLoopAcpSession } from '../src/services/freeloop-acp.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeFakeFreeLoop(dir: string, supportsFork = true): string {
  const bin = join(dir, 'fake-freeloop.mjs');
  writeFileSync(bin, `#!/usr/bin/env node
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const logPath = process.env.FAKE_LOG;
const supportsFork = ${JSON.stringify(supportsFork)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        ...(supportsFork ? { sessionCapabilities: { fork: {} } } : {}),
        _meta: { steer: true, ...(supportsFork ? { fork: true } : {}) },
      },
    });
  } else if (msg.method === 'session/fork') {
    reply({ sessionId: 'fl_child_fork_1', forkedFrom: msg.params.sessionId });
  } else if (msg.method === 'session/load') {
    reply({ sessionId: msg.params.sessionId, loaded: true });
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'forked ok' } } },
    }) + '\\n');
    reply({ stopReason: 'end_turn' });
    if (process.env.CRASH_AFTER_FIRST === '1' && msg.params.prompt[0]?.text === 'turn1') {
      process.exit(1);
    }
  }
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('FreeLoop ACP session/fork support', () => {
  it('calls session/fork once on startup, adopts child sessionId, and resumes child via session/load after crash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-fl-fork-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'rpc.jsonl');
    const bin = makeFakeFreeLoop(dir, true);
    const seenSessions: string[] = [];

    const session = new FreeLoopAcpSession({
      executable: bin,
      cwd: dir,
      env: { ...process.env, FAKE_LOG: logPath, CRASH_AFTER_FIRST: '1' },
      forkFromSessionId: 'fl_parent_99',
      onSession: id => seenSessions.push(id),
    });

    const r1 = await session.prompt('turn1', {}, new AbortController().signal);
    expect(r1.content).toBe('forked ok');
    expect(session.sessionId).toBe('fl_child_fork_1');
    expect([...new Set(seenSessions)]).toEqual(['fl_child_fork_1']);

    await new Promise(r => setTimeout(r, 150));
    const r2 = await session.prompt('turn2', {}, new AbortController().signal);
    expect(r2.content).toBe('forked ok');
    await session.close();

    const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params: Record<string, unknown> });
    const forkCalls = entries.filter(e => e.method === 'session/fork');
    const loadCalls = entries.filter(e => e.method === 'session/load');
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]?.params.sessionId).toBe('fl_parent_99');
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.params.sessionId).toBe('fl_child_fork_1');
  });

  it('fails closed when FreeLoop ACP does not advertise session/fork capability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-fl-nofork-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'rpc.jsonl');
    const bin = makeFakeFreeLoop(dir, false);
    const session = new FreeLoopAcpSession({
      executable: bin,
      cwd: dir,
      env: { ...process.env, FAKE_LOG: logPath },
      forkFromSessionId: 'fl_parent_99',
    });
    await expect(session.prompt('turn1', {}, new AbortController().signal)).rejects.toThrow(/session\/fork unsupported/i);
    await session.close();
  });
});
