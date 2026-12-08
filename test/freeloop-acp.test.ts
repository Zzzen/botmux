import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createFreeLoopFrameReader, extractFreeLoopUsage, FreeLoopAcpSession, normalizeFreeLoopAcpMcpServers, runFreeLoopAcp, type FreeLoopAcpController } from '../src/services/freeloop-acp.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDirs: string[] = [];

function makeFakeFreeLoopBin(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-freeloop-acp-'));
  tempDirs.push(dir);
  const bin = join(dir, 'fake-freeloop.mjs');
  writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('FreeLoop ACP transport', () => {
  it('extracts 4-bucket usage from standard _meta.usage', () => {
    expect(extractFreeLoopUsage({
      _meta: { usage: { inputTokens: 120, outputTokens: 45, cachedInputTokens: 30, cacheWriteTokens: 10 } },
    })).toEqual({ inputTokens: 120, outputTokens: 45, cacheReadTokens: 30, cacheCreateTokens: 10 });
    expect(extractFreeLoopUsage({ _meta: { usage: { inputTokens: -1, outputTokens: 5 } } })).toBeUndefined();
    expect(extractFreeLoopUsage({})).toBeUndefined();
  });

  it('decodes multi-byte UTF-8 frames split across chunks', () => {
    const lines: string[] = [];
    const feed = createFreeLoopFrameReader(line => { lines.push(line); });
    const buf = Buffer.from('{"ok":"你好世界"}\n{"ok":"第二行"}\n', 'utf8');
    feed(buf.subarray(0, 9));
    feed(buf.subarray(9, 14));
    feed(buf.subarray(14));
    expect(lines).toEqual(['{"ok":"你好世界"}', '{"ok":"第二行"}']);
  });

  it('runs initialize -> session/new -> session/prompt, keeps post-tool text and usage', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'fl-s-1' } });
        } else if (msg.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'checking...' } } } });
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'tool_call', title: 'bash: ls' } } });
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final ' } } } });
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer.' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 40, cacheWriteTokens: 5 } } } });
        }
      });
    `);

    const sessions: string[] = [];
    const tools: string[] = [];
    const chunks: string[] = [];
    const res = await runFreeLoopAcp({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      content: 'hi',
      onSession: id => sessions.push(id),
      onTool: title => tools.push(title),
      onText: text => chunks.push(text),
    }, new AbortController().signal);

    expect(sessions).toEqual(['fl-s-1']);
    expect(tools).toEqual(['bash: ls']);
    expect(chunks.join('')).toBe('checking...Final answer.');
    expect(res).toEqual({
      content: 'Final answer.',
      usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheCreateTokens: 5 },
    });
  });

  it('uses session/load on resume and ignores replayed history before prompt', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/load') {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY' } } } });
          send({ id: msg.id, result: { sessionId: msg.params.sessionId } });
        } else if (msg.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed ok' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const sessions: string[] = [];
    const res = await runFreeLoopAcp({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      content: 'follow up',
      nativeSessionId: 'fl-existing-9',
      onSession: id => sessions.push(id),
    }, new AbortController().signal);

    expect(sessions).toEqual(['fl-existing-9']);
    expect(res.content).toBe('Resumed ok');
  });

  it('freeloop-runner emits OSC 777 thread/final, blocks prompt spoofing, and enforces turn timeout', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let sid = 'fl-runner-1';
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/load') {
          sid = msg.params.sessionId;
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          if (text === 'SLOW') {
            return; // hang until turn timeout
          }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '›\\nHello from runner' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, cacheWriteTokens: 0 } } } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(tsxBin, [runnerEntry, '--freeloop-bin', bin, '--turn-timeout-ms', '400'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let waitForFinalsResolve: (() => void) | undefined;
    const twoFinals = new Promise<void>(r => { waitForFinalsResolve = r; });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
        records.push({ kind, payload });
      });
      if (records.filter(r => r.kind === 'final').length >= 2) {
        waitForFinalsResolve?.();
      }
    });

    // Send junk line (must be ignored), then normal turn, then SLOW turn that hits turn budget.
    child.stdin.write('not a frame\n');
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('HI', undefined, 'turn-1', undefined, undefined, 1)}\n`);
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('SLOW', undefined, 'turn-2', undefined, undefined, 1)}\n`);

    await Promise.race([
      twoFinals,
      new Promise((_, reject) => setTimeout(() => reject(new Error('runner test timeout')), 10_000)),
    ]);
    child.kill('SIGTERM');
    await new Promise<void>(r => child.once('close', () => r()));

    const threads = records.filter(r => r.kind === 'thread');
    const finals = records.filter(r => r.kind === 'final');
    expect(threads).toHaveLength(1);
    expect(threads[0]!.payload.threadId).toBe('fl-runner-1');

    expect(finals).toHaveLength(2);
    expect(finals[0]!.payload).toMatchObject({
      content: '›\nHello from runner',
      turnId: 'turn-1',
      dispatchAttempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreateTokens: 0 },
    });
    expect(finals[1]!.payload).toMatchObject({
      turnId: 'turn-2',
      dispatchAttempt: 1,
      errorCode: 'turn_budget_exhausted',
    });
    // Displayed model output must be prefixed with `│ ` so a lone `›` in content cannot spoof the ready prompt.
    expect(stdout).toContain('│ ›\n');
    expect(stdout).toContain('[FreeLoop] ignoring non-frame input');
  });

  it('runFreeLoopAcp supports mid-turn session/steer and returns false when unsupported', async () => {
    const steerBin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let promptId = null;
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { steer: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'fl-steer-acp' } });
        } else if (msg.method === 'session/prompt') {
          promptId = msg.id;
          send({ method: 'session/update', params: { sessionId: 'fl-steer-acp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'initial draft' } } } });
        } else if (msg.method === 'session/steer') {
          const text = msg.params.prompt[0].text;
          send({ id: msg.id, result: { steered: true, active: true } });
          send({ method: 'session/update', params: { sessionId: 'fl-steer-acp', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } } } });
          send({ method: 'session/update', params: { sessionId: 'fl-steer-acp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered: ' + text } } } });
          send({ id: promptId, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    let acpController: FreeLoopAcpController | undefined;
    let sawDraft!: () => void;
    const waitDraft = new Promise<void>(r => { sawDraft = r; });

    const runPromise = runFreeLoopAcp({
      executable: steerBin,
      cwd: process.cwd(),
      env: process.env,
      content: 'start',
      onSession: () => {},
      onController: c => { acpController = c; },
      onText: text => { if (text.includes('initial draft')) sawDraft(); },
    }, new AbortController().signal);

    await waitDraft;
    expect(await acpController!.steer('switch plan')).toBe(true);
    const res = await runPromise;
    expect(res.content).toBe('steered: switch plan');

    // Older server without _meta.steer must return false immediately without hanging
    const legacyBin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'fl-legacy' } });
        } else if (msg.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 'fl-legacy', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'legacy ok' } } } });
          setTimeout(() => send({ id: msg.id, result: { stopReason: 'end_turn' } }), 40);
        }
      });
    `);

    let legacyController: FreeLoopAcpController | undefined;
    const legacyPromise = runFreeLoopAcp({
      executable: legacyBin,
      cwd: process.cwd(),
      env: process.env,
      content: 'hi',
      onSession: () => {},
      onController: c => { legacyController = c; },
    }, new AbortController().signal);
    expect(await legacyController!.steer('too early or unsupported')).toBe(false);
    expect((await legacyPromise).content).toBe('legacy ok');
  });

  it('freeloop-runner steers active turn via session/steer and emits steer_accepted + steeredTurns on final', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let promptId = null;
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { steer: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'fl-steer-1' } });
        } else if (msg.method === 'session/prompt') {
          promptId = msg.id;
          send({ method: 'session/update', params: { sessionId: 'fl-steer-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } } });
        } else if (msg.method === 'session/steer') {
          const text = msg.params.prompt[0].text;
          send({ id: msg.id, result: { steered: true, active: true } });
          send({ method: 'session/update', params: { sessionId: 'fl-steer-1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } } } });
          send({ method: 'session/update', params: { sessionId: 'fl-steer-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'merged answer: ' + text } } } });
          send({ id: promptId, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(tsxBin, [runnerEntry, '--freeloop-bin', bin], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let onStarted!: () => void;
    const waitStarted = new Promise<void>(r => { onStarted = r; });
    let onFinal!: () => void;
    const waitFinal = new Promise<void>(r => { onFinal = r; });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
        records.push({ kind, payload });
        if (kind === 'turn_started') onStarted();
        if (kind === 'final') onFinal();
      });
    });

    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('FIRST', undefined, 'turn-1', undefined, undefined, 1)}\n`);
    await Promise.race([
      waitStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('waitStarted timeout')), 10_000)),
    ]);
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('SECOND STEER', undefined, 'turn-2', undefined, undefined, 2)}\n`);

    await Promise.race([
      waitFinal,
      new Promise((_, reject) => setTimeout(() => reject(new Error('waitFinal timeout')), 10_000)),
    ]);
    child.kill('SIGTERM');
    await new Promise<void>(r => child.once('close', () => r()));

    const steerAccepted = records.filter(r => r.kind === 'steer_accepted');
    expect(steerAccepted).toHaveLength(1);
    expect(steerAccepted[0]!.payload).toEqual({
      turnId: 'turn-2',
      dispatchAttempt: 2,
      hostTurnId: 'turn-1',
      hostDispatchAttempt: 1,
      nativeSessionId: 'fl-steer-1',
    });

    const finals = records.filter(r => r.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload).toMatchObject({
      content: 'merged answer: SECOND STEER',
      turnId: 'turn-1',
      dispatchAttempt: 1,
      steeredTurns: [{ turnId: 'turn-2', dispatchAttempt: 2 }],
    });
  });

  it('freeloop-runner falls back to sequential execution when session/steer returns steered:false', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let sid = 'fl-fallback-1';
      let promptId = null;
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { steer: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/load') {
          sid = msg.params.sessionId;
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          if (text === 'TURN1') {
            promptId = msg.id;
            send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-1' } } } });
          } else {
            send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-2:' + text } } } });
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
          }
        } else if (msg.method === 'session/steer') {
          // Simulate turn-1 finishing just before steer could land
          send({ id: msg.id, result: { steered: false, active: false } });
          send({ id: promptId, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(tsxBin, [runnerEntry, '--freeloop-bin', bin], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let onStarted1!: () => void;
    const waitStarted1 = new Promise<void>(r => { onStarted1 = r; });
    let onTwoFinals!: () => void;
    const waitTwoFinals = new Promise<void>(r => { onTwoFinals = r; });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
        records.push({ kind, payload });
        if (kind === 'turn_started' && payload.turnId === 'turn-1') onStarted1();
        if (records.filter(r => r.kind === 'final').length >= 2) onTwoFinals();
      });
    });

    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('TURN1', undefined, 'turn-1', undefined, undefined, 1)}\n`);
    await Promise.race([
      waitStarted1,
      new Promise((_, reject) => setTimeout(() => reject(new Error('waitStarted1 timeout')), 10_000)),
    ]);
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('TURN2', undefined, 'turn-2', undefined, undefined, 1)}\n`);

    await Promise.race([
      waitTwoFinals,
      new Promise((_, reject) => setTimeout(() => reject(new Error('waitTwoFinals timeout')), 10_000)),
    ]);
    child.kill('SIGTERM');
    await new Promise<void>(r => child.once('close', () => r()));

    expect(records.filter(r => r.kind === 'steer_accepted')).toHaveLength(0);
    const started = records.filter(r => r.kind === 'turn_started');
    expect(started.map(r => r.payload.turnId)).toEqual(['turn-1', 'turn-2']);
    const finals = records.filter(r => r.kind === 'final');
    expect(finals).toHaveLength(2);
    expect(finals[0]!.payload).toMatchObject({ content: 'done-1', turnId: 'turn-1' });
    expect(finals[0]!.payload.steeredTurns).toBeUndefined();
    expect(finals[1]!.payload).toMatchObject({ content: 'done-2:TURN2', turnId: 'turn-2' });
  });

  it('normalizeFreeLoopAcpMcpServers normalizes array/map formats, skips disabled and sse, and rejects invalid shapes', () => {
    expect(normalizeFreeLoopAcpMcpServers(undefined)).toEqual([]);
    expect(normalizeFreeLoopAcpMcpServers({
      mcpServers: {
        figma: { serverUrl: 'https://mcp.figma.com/mcp', headers: { Authorization: 'Bearer tok_123' } },
        local: { command: 'node', args: ['srv.js'], env: { FOO: 'bar' } },
        off: { url: 'https://off.example', disabled: true },
        legacySse: { type: 'sse', url: 'https://sse.example/sse' },
      },
    })).toEqual([
      {
        name: 'figma',
        type: 'http',
        url: 'https://mcp.figma.com/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer tok_123' }],
      },
      {
        name: 'local',
        command: 'node',
        args: ['srv.js'],
        env: [{ name: 'FOO', value: 'bar' }],
      },
    ]);

    expect(() => normalizeFreeLoopAcpMcpServers([
      { name: 'bad', command: 'node', url: 'https://both.example' },
    ])).toThrow(/ambiguous_server/);
    expect(() => normalizeFreeLoopAcpMcpServers([
      { name: 'dup', url: 'https://a.example' },
      { name: 'dup', url: 'https://b.example' },
    ])).toThrow(/duplicate_name/);
  });

  it('FreeLoopAcpSession reuses one persistent freeloop acp subprocess across turns and recovers after crash', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'botmux-freeloop-persist-'));
    tempDirs.push(logDir);
    const logPath = join(logDir, 'events.jsonl');

    const bin = makeFakeFreeLoopBin(`
      import { appendFileSync } from 'node:fs';
      import readline from 'node:readline';
      const log = (ev) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, ...ev }) + '\\n');
      log({ type: 'spawn', argv: process.argv.slice(2) });
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let sid = 'fl-persist-1';
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        log({ type: 'rpc', method: msg.method, params: msg.params });
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false }, _meta: { steer: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/load') {
          sid = msg.params.sessionId;
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } } });
          send({ id: msg.id, result: { sessionId: sid, loaded: true } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          if (text === 'crash-now') {
            process.exit(1);
          }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + text + ':pid=' + process.pid } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const session = new FreeLoopAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      mcpServers: [{ name: 'figma', type: 'http', url: 'https://mcp.figma.com/mcp', headers: [] }],
    });

    try {
      const r1 = await session.prompt('one', {}, new AbortController().signal);
      const r2 = await session.prompt('two', {}, new AbortController().signal);
      const r3 = await session.prompt('three', {}, new AbortController().signal);

      expect(session.sessionId).toBe('fl-persist-1');
      // All 3 turns ran in the exact same persistent freeloop acp child process
      const pid1 = r1.content.split('pid=')[1];
      const pid2 = r2.content.split('pid=')[1];
      const pid3 = r3.content.split('pid=')[1];
      expect(pid1).toBeTruthy();
      expect(pid2).toBe(pid1);
      expect(pid3).toBe(pid1);

      const eventsBeforeCrash = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(eventsBeforeCrash.filter(e => e.type === 'spawn')).toHaveLength(1);
      expect(eventsBeforeCrash.filter(e => e.method === 'initialize')).toHaveLength(1);
      expect(eventsBeforeCrash.filter(e => e.method === 'session/new')).toHaveLength(1);
      expect(eventsBeforeCrash.filter(e => e.method === 'session/load')).toHaveLength(0);
      expect(eventsBeforeCrash.find(e => e.method === 'session/new').params.mcpServers).toEqual([
        { name: 'figma', type: 'http', url: 'https://mcp.figma.com/mcp', headers: [] },
      ]);

      // Mid-turn crash -> fails current turn, then next turn automatically respawns and restores via session/load
      await expect(session.prompt('crash-now', {}, new AbortController().signal)).rejects.toThrow(/exited/);
      const r4 = await session.prompt('recovered', {}, new AbortController().signal);
      const pid4 = r4.content.split('pid=')[1];
      expect(pid4).toBeTruthy();
      expect(pid4).not.toBe(pid1);
      expect(r4.content).toContain('reply:recovered:');
      expect(r4.content).not.toContain('replayed');

      const eventsAfter = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(eventsAfter.filter(e => e.type === 'spawn')).toHaveLength(2);
      const loadEv = eventsAfter.find(e => e.method === 'session/load');
      expect(loadEv.params.sessionId).toBe('fl-persist-1');
      expect(loadEv.params.mcpServers).toEqual([
        { name: 'figma', type: 'http', url: 'https://mcp.figma.com/mcp', headers: [] },
      ]);
    } finally {
      await session.close();
    }
  });

  it('freeloop-runner keeps one persistent freeloop acp child across turns, forwards MCP configs, scrubs env secrets, and auto-injects Botmux gateway MCP', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'botmux-freeloop-runner-mcp-'));
    tempDirs.push(workDir);
    const logPath = join(workDir, 'runner-acp.jsonl');
    const mcpCfgPath = join(workDir, 'mcp.json');
    const oauthPath = join(workDir, 'oauth.json');
    writeFileSync(mcpCfgPath, '{"mcpServers":{}}');
    writeFileSync(oauthPath, '{}');

    const bin = makeFakeFreeLoopBin(`
      import { appendFileSync } from 'node:fs';
      import readline from 'node:readline';
      const log = (ev) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, ...ev }) + '\\n');
      log({
        type: 'spawn',
        argv: process.argv.slice(2),
        hasSecretEnv: 'BOTMUX_FREELOOP_MCP_SERVERS_JSON' in process.env,
      });
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      const sid = 'fl-runner-mcp-1';
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        log({ type: 'rpc', method: msg.method, params: msg.params });
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false }, _meta: { steer: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + text } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(
      tsxBin,
      [
        runnerEntry,
        '--freeloop-bin', bin,
        '--mcp-config', mcpCfgPath,
        '--mcp-oauth-tokens', oauthPath,
      ],
      {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          BOTMUX_FREELOOP_MCP_SERVERS_JSON: JSON.stringify({
            figma: { serverUrl: 'https://mcp.figma.com/mcp', headers: { Authorization: 'Bearer top_secret_val' } },
          }),
          BOTMUX_MCP_GATEWAY_REQUIRED: '1',
          BOTMUX_MCP_GATEWAY_INSTALL_ENTRY: JSON.stringify({
            command: '/usr/local/bin/botmux',
            args: ['mcp', 'serve'],
            maxToolTimeoutMs: 60_000,
          }),
        },
      },
    );

    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let readyCount = 0;
    const readyWaiters: Array<() => void> = [];
    const waitReady = (target: number) => new Promise<void>(r => {
      if (readyCount >= target) r();
      else readyWaiters.push(() => { if (readyCount >= target) r(); });
    });

    child.stdout.on('data', (chunk: Buffer) => {
      const cleaned = decoder.push(chunk.toString('utf8'), true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
        records.push({ kind, payload });
      });
      for (const line of cleaned.split('\n')) {
        if (line.trim() === '›') {
          readyCount += 1;
          for (const w of readyWaiters.slice()) w();
        }
      }
    });

    await waitReady(1);
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('turn-a', undefined, 't1', undefined, undefined, 0)}\n`);
    await waitReady(2);
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('turn-b', undefined, 't2', undefined, undefined, 0)}\n`);
    await waitReady(3);
    child.stdin.end();
    await new Promise<void>(r => child.once('close', () => r()));

    const finals = records.filter(r => r.kind === 'final');
    const started = records.filter(r => r.kind === 'turn_started');
    expect(started.map(r => r.payload.turnId)).toEqual(['t1', 't2']);
    expect(finals.map(r => r.payload.content)).toEqual(['ok:turn-a', 'ok:turn-b']);

    const events = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const spawns = events.filter(e => e.type === 'spawn');
    expect(spawns).toHaveLength(1);
    expect(spawns[0].hasSecretEnv).toBe(false);
    expect(spawns[0].argv).toContain('--mcp-config');
    expect(spawns[0].argv).toContain(mcpCfgPath);
    expect(spawns[0].argv).toContain('--mcp-oauth-tokens');
    expect(spawns[0].argv).toContain(oauthPath);

    const newEv = events.find(e => e.method === 'session/new');
    expect(newEv.params.mcpServers).toEqual([
      {
        name: 'figma',
        type: 'http',
        url: 'https://mcp.figma.com/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer top_secret_val' }],
      },
      {
        name: 'botmux',
        command: '/usr/local/bin/botmux',
        args: ['mcp', 'serve'],
        env: [{ name: 'BOTMUX_MCP_GATEWAY', value: '1' }],
      },
    ]);
  });
});
