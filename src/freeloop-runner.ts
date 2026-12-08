#!/usr/bin/env node
/** Long-lived Botmux framed stdin/OSC bridge around a persistent FreeLoop ACP v1 server (`freeloop acp`). */
import { delimiter, dirname, resolve } from 'node:path';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { resolveFrozenAcpGatewayServer } from './core/plugins/mcp/gateway-installer.js';
import {
  FreeLoopAcpSession,
  normalizeFreeLoopAcpMcpServers,
  type FreeLoopAcpController,
  type FreeLoopAcpMcpServer,
  type FreeLoopMcpServersInput,
} from './services/freeloop-acp.js';

const FRAME_PREFIX = '::botmux-freeloop:';
const MAX_MCP_SERVERS_JSON_BYTES = 512 * 1024;
const ALLOWED_FLAGS = new Set([
  '--freeloop-bin',
  '--node-bin',
  '--sessions-dir',
  '--cwd',
  '--native-session-id',
  '--model',
  '--turn-timeout-ms',
  '--mcp-config',
  '--mcp-oauth-tokens',
  '--mcp-servers-json',
]);

const output = new RunnerControlWriter();
const values = new Map<string, string>();
const offset = process.argv[2] === '__freeloop-runner' ? 3 : 2;
for (let i = offset; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const value = process.argv[i + 1];
  if (!key || !ALLOWED_FLAGS.has(key) || !value) {
    output.error('Invalid FreeLoop runner arguments\n');
    process.exit(2);
  }
  values.set(key, value);
}

const rawTimeout = values.get('--turn-timeout-ms');
let timeoutMs: number | undefined;
if (rawTimeout !== undefined) {
  const parsed = Number(rawTimeout);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
    output.error('FreeLoop runner: invalid --turn-timeout-ms\n');
    process.exit(2);
  }
  timeoutMs = parsed;
}

const executable = values.get('--freeloop-bin');
if (!executable) {
  output.error('FreeLoop runner requires --freeloop-bin\n');
  process.exit(2);
}

const rawMcpServersJson = values.get('--mcp-servers-json') ?? process.env.BOTMUX_FREELOOP_MCP_SERVERS_JSON;
// Scrub immediately so no helper or child process in this runner can inherit dynamic MCP secrets.
delete process.env.BOTMUX_FREELOOP_MCP_SERVERS_JSON;

let mcpServers: FreeLoopAcpMcpServer[] = [];
if (rawMcpServersJson !== undefined && rawMcpServersJson.trim() !== '') {
  if (Buffer.byteLength(rawMcpServersJson, 'utf8') > MAX_MCP_SERVERS_JSON_BYTES) {
    output.error('FreeLoop runner: --mcp-servers-json exceeds limit\n');
    process.exit(2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMcpServersJson);
  } catch {
    // Do not echo SyntaxError.message: V8/Bun include raw JSON snippets that may contain headers/tokens.
    output.error('FreeLoop runner: invalid --mcp-servers-json (invalid JSON)\n');
    process.exit(2);
  }
  if (!parsed || typeof parsed !== 'object') {
    output.error('FreeLoop runner: invalid --mcp-servers-json (expected JSON object or array)\n');
    process.exit(2);
  }
  try {
    mcpServers = normalizeFreeLoopAcpMcpServers(parsed as FreeLoopMcpServersInput);
  } catch (err) {
    output.error(`FreeLoop runner: invalid --mcp-servers-json (${err instanceof Error ? err.message : String(err)})\n`);
    process.exit(2);
  }
}

const cwd = resolve(values.get('--cwd') ?? process.cwd());
const sessionsDir = values.get('--sessions-dir');
const mcpConfig = values.get('--mcp-config')?.trim() || undefined;
const mcpOAuthTokens = values.get('--mcp-oauth-tokens')?.trim() || undefined;
const nativeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...(values.has('--node-bin')
    ? { PATH: [dirname(values.get('--node-bin')!), process.env.PATH ?? ''].filter(Boolean).join(delimiter) }
    : {}),
};
delete nativeEnv.BOTMUX_FREELOOP_MCP_SERVERS_JSON;

// Auto-inject Botmux's frozen session MCP gateway into ACP `mcpServers` when enabled for this session.
const gatewayServer = resolveFrozenAcpGatewayServer(nativeEnv);
if (gatewayServer && !mcpServers.some(s => s.name === gatewayServer.name)) {
  mcpServers = [...mcpServers, gatewayServer];
}

interface QueuedTurn {
  content: string;
  turnId?: string;
  dispatchAttempt?: number;
}

interface SteeredTurnRecord {
  turnId: string;
  dispatchAttempt?: number;
}

interface ActiveTurnState {
  turn: QueuedTurn;
  controller: AbortController;
  acp?: FreeLoopAcpController;
  steeredTurns: SteeredTurnRecord[];
  steerChain: Promise<void>;
}

let nativeSessionId = values.get('--native-session-id');
let active: ActiveTurnState | undefined;
let processing = false;
let closing = false;
let buffer = '';
const queue: QueuedTurn[] = [];

const session = new FreeLoopAcpSession({
  executable,
  cwd,
  env: nativeEnv,
  sessionsDir,
  nativeSessionId,
  model: values.get('--model'),
  mcpConfig,
  mcpOAuthTokens,
  mcpServers,
});

let displayLineStart = true;

/** Prefix every displayed line so untrusted model/tool output cannot spoof the standalone `›` ready prompt. */
function displayChunk(text: string): void {
  for (const piece of text.replace(/\r\n?/g, '\n').split(/(\n|\u2028|\u2029)/)) {
    if (!piece) continue;
    if (piece === '\n' || piece === '\u2028' || piece === '\u2029') {
      output.display('\n');
      displayLineStart = true;
      continue;
    }
    if (displayLineStart) output.display('│ ');
    output.display(piece.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ch => ch === '\x1b' ? '␛' : ''));
    displayLineStart = false;
  }
}

function finishDisplay(): void {
  if (!displayLineStart) output.line();
  displayLineStart = true;
}

async function drain(): Promise<void> {
  if (processing || closing) return;
  processing = true;
  try {
    while (queue.length && !closing) {
      const turn = queue.shift()!;
      const startedAtMs = Date.now();
      const controller = new AbortController();
      const currentTurn: ActiveTurnState = {
        turn,
        controller,
        steeredTurns: [],
        steerChain: Promise.resolve(),
      };
      active = currentTurn;
      const turnTimer = timeoutMs
        ? setTimeout(() => controller.abort('turn_budget_exhausted'), timeoutMs)
        : undefined;
      output.line('[FreeLoop] running…');
      try {
        const result = await session.prompt(
          turn.content,
          {
            onController(acp) {
              currentTurn.acp = acp;
            },
            onSession(id) {
              if (nativeSessionId !== id) {
                nativeSessionId = id;
                output.marker('thread', { threadId: id });
              }
              if (turn.turnId) {
                output.marker('turn_started', {
                  turnId: turn.turnId,
                  ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
                  nativeSessionId: id,
                });
              }
            },
            onTool(title) {
              finishDisplay();
              displayChunk(`[tool] ${title}`);
              finishDisplay();
            },
            onText(text) {
              displayChunk(text);
            },
          },
          controller.signal,
        );
        await currentTurn.steerChain;
        finishDisplay();
        output.marker('final', {
          content: result.content,
          ...(turn.turnId ? { turnId: turn.turnId } : {}),
          ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
          ...(currentTurn.steeredTurns.length > 0 ? { steeredTurns: currentTurn.steeredTurns } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          startedAtMs,
          completedAtMs: Date.now(),
        });
      } catch (error) {
        await currentTurn.steerChain.catch(() => {});
        if (!closing) {
          const errorCode = controller.signal.reason === 'turn_budget_exhausted'
            ? 'turn_budget_exhausted'
            : controller.signal.aborted
              ? 'cancelled'
              : 'execution_failed';
          const content = errorCode === 'turn_budget_exhausted'
            ? `FreeLoop 单轮总预算已耗尽（${timeoutMs}ms）。可在机器人设置中调大或清空单轮总预算后重试。`
            : controller.signal.aborted
              ? 'FreeLoop 本轮执行已中断。'
              : `FreeLoop ACP 执行失败：${(error instanceof Error ? error.message : String(error)).slice(0, 16_384)}`;
          finishDisplay();
          displayChunk(content);
          finishDisplay();
          output.marker('final', {
            content,
            errorCode,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
            ...(currentTurn.steeredTurns.length > 0 ? { steeredTurns: currentTurn.steeredTurns } : {}),
            startedAtMs,
            completedAtMs: Date.now(),
          });
        }
      } finally {
        if (turnTimer) clearTimeout(turnTimer);
        if (active === currentTurn) active = undefined;
      }
      finishDisplay();
      if (!closing) output.line('›');
    }
  } finally {
    processing = false;
    if (closing) {
      await session.close().catch(() => {});
      process.exit(0);
    } else if (queue.length) {
      void drain();
    }
  }
}

function receive(line: string): void {
  if (!line.trim() || closing) return;
  if (!line.startsWith(FRAME_PREFIX)) {
    output.line('[FreeLoop] ignoring non-frame input');
    return;
  }
  try {
    const encoded = line.slice(FRAME_PREFIX.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('invalid base64');
    const frame: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!frame || typeof frame !== 'object'
      || !('type' in frame) || frame.type !== 'message'
      || !('content' in frame) || typeof frame.content !== 'string'
      || queue.length >= 16) {
      throw new Error('invalid frame');
    }
    const replyTurnId = 'replyTurnId' in frame && typeof frame.replyTurnId === 'string' && frame.replyTurnId
      ? frame.replyTurnId : undefined;
    const dispatchAttempt = 'replyDispatchAttempt' in frame && typeof frame.replyDispatchAttempt === 'number'
      ? frame.replyDispatchAttempt : undefined;
    const incoming: QueuedTurn = {
      content: frame.content,
      ...(replyTurnId ? { turnId: replyTurnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    };
    const target = active;
    if (target && !target.controller.signal.aborted && target.acp) {
      target.steerChain = target.steerChain.then(async () => {
        if (closing) return;
        const accepted = active === target && !target.controller.signal.aborted && target.acp
          ? await target.acp.steer(incoming.content)
          : false;
        if (accepted && active === target && !closing) {
          if (incoming.turnId) {
            target.steeredTurns.push({
              turnId: incoming.turnId,
              ...(incoming.dispatchAttempt !== undefined ? { dispatchAttempt: incoming.dispatchAttempt } : {}),
            });
            if (target.turn.turnId) {
              output.marker('steer_accepted', {
                turnId: incoming.turnId,
                ...(incoming.dispatchAttempt !== undefined ? { dispatchAttempt: incoming.dispatchAttempt } : {}),
                hostTurnId: target.turn.turnId,
                ...(target.turn.dispatchAttempt !== undefined ? { hostDispatchAttempt: target.turn.dispatchAttempt } : {}),
                ...(nativeSessionId ? { nativeSessionId } : {}),
              });
            }
          }
          finishDisplay();
          displayChunk('[steer] injected follow-up into active turn');
          finishDisplay();
          return;
        }
        if (!closing && queue.length < 16) {
          queue.push(incoming);
          void drain();
        }
      });
      return;
    }
    queue.push(incoming);
    void drain();
  } catch {
    output.line('[FreeLoop] invalid input frame');
  }
}

function close(): void {
  if (closing) return;
  closing = true;
  queue.length = 0;
  active?.controller.abort();
  if (!processing) {
    void session.close().catch(() => {}).finally(() => process.exit(0));
  }
}

process.on('SIGTERM', close);
process.on('SIGHUP', close);
process.on('SIGINT', () => {
  if (active) active.controller.abort();
  else close();
});

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  for (const ch of chunk) {
    if (ch === '\x03') {
      active?.controller.abort();
      buffer = '';
    } else if (ch === '\r' || ch === '\n') {
      const line = buffer;
      buffer = '';
      receive(line);
    } else if (ch === '\x7f' || ch === '\b') {
      buffer = buffer.slice(0, -1);
    } else {
      buffer += ch;
      if (buffer.length > 4 * 1024 * 1024) {
        output.error('FreeLoop input frame exceeds limit\n');
        close();
        break;
      }
    }
  }
});
process.stdin.on('end', close);
process.stdin.resume();

if (nativeSessionId) output.marker('thread', { threadId: nativeSessionId });
output.line('FreeLoop ACP runner ready.');
output.line('›');
