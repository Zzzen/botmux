/** ACP v1 stdio transport for one FreeLoop turn, preserving exact native session IDs across turns. */
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';

type JsonObject = Record<string, unknown>;

export interface FreeLoopUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface FreeLoopAcpController {
  /** Attempt to steer the active ACP prompt via `session/steer`. Returns true only when accepted by the running turn. */
  steer(content: string): Promise<boolean>;
}

export interface FreeLoopAcpOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  content: string;
  sessionsDir?: string;
  nativeSessionId?: string;
  model?: string;
  onSession: (id: string) => void;
  onController?: (controller: FreeLoopAcpController) => void;
  onText?: (text: string) => void;
  onTool?: (title: string) => void;
}

export interface FreeLoopAcpResult {
  content: string;
  usage?: FreeLoopUsage;
}

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const CONTROL_RPC_TIMEOUT_MS = 30_000;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function extractFreeLoopUsage(result: JsonObject): FreeLoopUsage | undefined {
  const meta = isObject(result._meta) ? result._meta : undefined;
  const raw = meta && isObject(meta.usage) ? meta.usage : undefined;
  if (!raw) return undefined;
  const inputTokens = nonNegativeInt(raw.inputTokens);
  const outputTokens = nonNegativeInt(raw.outputTokens);
  const cacheReadTokens = nonNegativeInt(raw.cachedInputTokens ?? raw.cacheReadTokens ?? 0);
  const cacheCreateTokens = nonNegativeInt(raw.cacheWriteTokens ?? raw.cacheCreateTokens ?? 0);
  if (inputTokens === undefined || outputTokens === undefined
    || cacheReadTokens === undefined || cacheCreateTokens === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens };
}

/** Byte-safe NDJSON line decoder that preserves multi-byte UTF-8 across chunk boundaries. */
export function createFreeLoopFrameReader(onLine: (line: string) => void | boolean) {
  let frameBytes = 0;
  let fragments: Buffer[] = [];
  return (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0x0a, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      frameBytes += part.length;
      if (frameBytes > MAX_FRAME_BYTES) throw new Error('FreeLoop ACP frame exceeds limit');
      if (part.length) fragments.push(part);
      if (end < 0) return;
      const line = Buffer.concat(fragments, frameBytes).toString('utf8');
      fragments = [];
      frameBytes = 0;
      start = end + 1;
      if (line.trim() && onLine(line) === false) return;
    }
  };
}

/** Drive `freeloop acp` over NDJSON stdio for one turn; reap only the owned process group on exit or abort. */
export async function runFreeLoopAcp(opts: FreeLoopAcpOptions, signal: AbortSignal): Promise<FreeLoopAcpResult> {
  signal.throwIfAborted();
  const env = { ...opts.env };
  applySessionOwnerEnv(env, opts.env.BOTMUX_OWNER_OPEN_ID);

  const acpArgs = ['acp'];
  if (opts.sessionsDir) acpArgs.push('--sessions-dir', opts.sessionsDir);
  if (opts.model?.trim()) acpArgs.push('--model', opts.model.trim());

  const child = spawnOwnedModelProcess(opts.executable, acpArgs, { cwd: opts.cwd, env });
  const pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();

  let sequence = 0;
  let sessionId: string | undefined;
  let steerCapabilityKnown = false;
  let steerSupported = false;
  let prompting = false;
  let closing = false;
  let failure: Error | undefined;
  let content = '';
  let contentBytes = 0;
  let toolSinceText = false;
  const bufferedSteers: Array<{ content: string; resolve: (accepted: boolean) => void }> = [];

  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));

  const rejectBufferedSteers = (): void => {
    while (bufferedSteers.length) {
      bufferedSteers.shift()!.resolve(false);
    }
  };

  const fail = (error: Error): void => {
    failure ??= error;
    rejectBufferedSteers();
    for (const req of pending.values()) {
      clearTimeout(req.timer);
      req.reject(failure);
    }
    pending.clear();
  };

  const write = (message: JsonObject): void => {
    if (failure || closing || signal.aborted) throw failure ?? new Error('FreeLoop ACP cancelled');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  const rpc = (method: string, params: JsonObject, timed = true, fatalOnTimeout = true): Promise<JsonObject> => {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = timed
        ? setTimeout(() => {
            const timeoutErr = new Error(`FreeLoop ACP ${method} timed out`);
            if (fatalOnTimeout) {
              fail(timeoutErr);
            } else {
              const req = pending.get(id);
              if (req) {
                pending.delete(id);
                req.reject(timeoutErr);
              }
            }
          }, CONTROL_RPC_TIMEOUT_MS)
        : undefined;
      pending.set(id, { resolve, reject, timer });
      try {
        write({ id, method, params });
      } catch (error) {
        const writeErr = error instanceof Error ? error : new Error('FreeLoop ACP write failed');
        if (fatalOnTimeout) {
          fail(writeErr);
        } else {
          pending.delete(id);
          clearTimeout(timer);
          reject(writeErr);
        }
      }
    });
  };

  const sendSteerNow = async (text: string): Promise<boolean> => {
    if (!steerSupported || !prompting || !sessionId || closing || failure || signal.aborted) return false;
    try {
      const result = await rpc('session/steer', {
        sessionId,
        prompt: [{ type: 'text', text }],
      }, true, false);
      return result.steered === true;
    } catch {
      return false;
    }
  };

  const flushBufferedSteers = (): void => {
    if (!steerSupported) {
      rejectBufferedSteers();
      return;
    }
    while (bufferedSteers.length) {
      const next = bufferedSteers.shift()!;
      void sendSteerNow(next.content).then(next.resolve, () => next.resolve(false));
    }
  };

  opts.onController?.({
    steer(text: string): Promise<boolean> {
      if (!text.trim() || closing || failure || signal.aborted) return Promise.resolve(false);
      if (steerCapabilityKnown && !steerSupported) return Promise.resolve(false);
      if (prompting) return sendSteerNow(text);
      return new Promise<boolean>(resolve => {
        bufferedSteers.push({ content: text, resolve });
      });
    },
  });

  const receive = (message: unknown): void => {
    if (!isObject(message) || message.jsonrpc !== '2.0') throw new Error('FreeLoop ACP invalid protocol');

    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        write({ id: message.id, error: { code: -32601, message: 'Client method unsupported' } });
        throw new Error(`FreeLoop ACP requested unsupported client method: ${message.method}`);
      }
      if (message.method !== 'session/update') return;
      const params = message.params;
      if (!isObject(params) || !isObject(params.update)) {
        if (!prompting) return;
        throw new Error('FreeLoop ACP update invalid');
      }
      if (!sessionId || params.sessionId !== sessionId) {
        // session/load may replay history before its response settles sessionId.
        if (!prompting) return;
        throw new Error('FreeLoop ACP session mismatch');
      }
      if (!prompting) return;

      const update = params.update;
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (!isObject(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string') {
          throw new Error('FreeLoop ACP invalid message chunk');
        }
        if (toolSinceText) {
          content = '';
          contentBytes = 0;
        }
        toolSinceText = false;
        content += update.content.text;
        contentBytes += Buffer.byteLength(update.content.text, 'utf8');
        if (contentBytes > MAX_CONTENT_BYTES) throw new Error('FreeLoop ACP response exceeds limit');
        opts.onText?.(update.content.text);
      } else if (update.sessionUpdate === 'tool_call') {
        toolSinceText = true;
        opts.onTool?.(typeof update.title === 'string' && update.title ? update.title : 'bash');
      } else if (update.sessionUpdate === 'user_message_chunk') {
        toolSinceText = true;
      }
      return;
    }

    if (typeof message.id !== 'number') throw new Error('FreeLoop ACP invalid response id');
    const request = pending.get(message.id);
    if (!request) throw new Error('FreeLoop ACP unknown response id');
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (isObject(message.error)) {
      const detail = typeof message.error.message === 'string' ? message.error.message : String(message.error.code);
      request.reject(new Error(`FreeLoop ACP: ${detail}`));
    } else if (isObject(message.result)) {
      request.resolve(message.result);
    } else {
      request.reject(new Error('FreeLoop ACP invalid response'));
    }
  };

  const readFrames = createFreeLoopFrameReader(line => {
    receive(JSON.parse(line));
    return !failure && !closing;
  });

  child.stdout.on('data', (chunk: Buffer) => {
    if (closing || failure) return;
    try {
      readFrames(chunk);
    } catch (error) {
      fail(error instanceof Error ? error : new Error('FreeLoop ACP invalid JSON'));
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => fail(new Error('FreeLoop ACP input closed')));
  child.once('error', () => fail(new Error('FreeLoop ACP spawn failed')));
  child.once('close', () => {
    if (!closing) fail(new Error('FreeLoop ACP process exited'));
  });

  const abort = (): void => {
    if (sessionId && prompting && !closing) {
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`);
      } catch { /* process group kill follows */ }
    }
    fail(new Error('FreeLoop ACP cancelled'));
  };
  signal.addEventListener('abort', abort, { once: true });

  try {
    const initialized = await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'botmux', version: '1' },
    });
    if (initialized.protocolVersion !== 1) throw new Error('FreeLoop ACP protocol version unsupported');
    if (opts.nativeSessionId && (!isObject(initialized.agentCapabilities) || initialized.agentCapabilities.loadSession !== true)) {
      throw new Error('FreeLoop ACP exact session restore unsupported');
    }
    steerCapabilityKnown = true;
    steerSupported = isObject(initialized.agentCapabilities)
      && isObject(initialized.agentCapabilities._meta)
      && initialized.agentCapabilities._meta.steer === true;
    if (!steerSupported) rejectBufferedSteers();

    const control = await rpc(opts.nativeSessionId ? 'session/load' : 'session/new', {
      cwd: opts.cwd,
      mcpServers: [],
      ...(opts.nativeSessionId ? { sessionId: opts.nativeSessionId } : {}),
    });
    sessionId = opts.nativeSessionId ?? (typeof control.sessionId === 'string' ? control.sessionId : undefined);
    if (!sessionId || (control.sessionId !== undefined && control.sessionId !== sessionId)) {
      throw new Error('FreeLoop ACP native session identity invalid');
    }
    opts.onSession(sessionId);

    prompting = true;
    const promptPromise = rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: opts.content }],
    }, false);
    flushBufferedSteers();
    const result = await promptPromise;
    if (result.stopReason !== 'end_turn') {
      throw new Error(`FreeLoop ACP turn stopped: ${String(result.stopReason)}`);
    }
    const usage = extractFreeLoopUsage(result);
    return { content, ...(usage ? { usage } : {}) };
  } finally {
    closing = true;
    signal.removeEventListener('abort', abort);
    fail(new Error('FreeLoop ACP closed'));
    child.stdin.end();
    const kill = (sig: NodeJS.Signals): void => {
      if (child.pid) {
        try { process.kill(-child.pid, sig); } catch { /* already exited */ }
      }
    };
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1_000);
    try {
      await closed;
    } finally {
      kill('SIGKILL');
      clearTimeout(timer);
    }
  }
}
