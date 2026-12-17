import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginConfig } from '../types.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';

const MAX_RPC_LINE_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

export class LarkAgentXWorkerError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 500) {
    super(message);
    this.name = 'LarkAgentXWorkerError';
    this.code = code;
    this.status = status;
  }
}

interface PendingRequest {
  child: ChildProcessWithoutNullStreams;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export interface LarkAgentXWorkerClientOptions {
  config: PluginConfig;
  pluginHome: string;
  registry?: SecretRegistry;
  requestTimeoutMs?: number;
  workerScriptPath?: string;
  pythonPath?: string;
  spawnImpl?: typeof spawn;
}

export function resolvePythonExecutable(config: PluginConfig, pathExists = existsSync): string {
  if (config.larkAgentX.pythonPath) return config.larkAgentX.pythonPath;
  const bundled = join(config.larkAgentX.larkAgentXDir, '.venv', 'bin', 'python');
  return pathExists(bundled) ? bundled : 'python3';
}

export function defaultWorkerScriptPath(): string {
  // Source: src/larkagentx/../python/worker.py. Bundled service/MCP entries are
  // likewise one directory below dist/, so the same relative URL resolves to
  // dist/python/worker.py without embedding a build-time absolute path.
  return fileURLToPath(new URL('../python/worker.py', import.meta.url));
}

/** A lazy, long-lived stdin/stdout JSON-RPC worker. No secret is put in argv or env. */
export class LarkAgentXWorkerClient {
  private readonly config: PluginConfig;
  private readonly pluginHome: string;
  private readonly registry: SecretRegistry;
  private readonly requestTimeoutMs: number;
  private readonly workerScriptPath: string;
  private readonly pythonPath: string;
  private readonly spawnImpl: typeof spawn;
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private stdoutBuffer = Buffer.alloc(0);
  private stderrTail = '';
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(opts: LarkAgentXWorkerClientOptions) {
    this.config = opts.config;
    this.pluginHome = opts.pluginHome;
    this.registry = opts.registry ?? defaultSecretRegistry;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.workerScriptPath = opts.workerScriptPath ?? defaultWorkerScriptPath();
    this.pythonPath = opts.pythonPath ?? resolvePythonExecutable(opts.config);
    this.spawnImpl = opts.spawnImpl ?? spawn;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, opts?: { timeoutMs?: number }): Promise<T> {
    if (this.closed) throw new LarkAgentXWorkerError('worker_closed', 'LarkAgentX worker client is closed.', 503);
    const timeoutMs = opts?.timeoutMs ?? this.requestTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    let startupTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.ensureStarted(),
        new Promise<never>((_resolve, reject) => {
          startupTimer = setTimeout(() => {
            if (this.child) this.terminateChild(this.child);
            reject(new LarkAgentXWorkerError('worker_start_timeout', `LarkAgentX worker startup timed out: ${method}`, 504));
          }, timeoutMs);
          startupTimer.unref?.();
        }),
      ]);
    } finally { if (startupTimer) clearTimeout(startupTimer); }
    const child = this.child;
    if (!child) throw new LarkAgentXWorkerError('unreachable', 'LarkAgentX worker did not start.', 503);
    const id = String(this.nextId++);
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const remaining = Math.max(1, deadline - Date.now());
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new LarkAgentXWorkerError('worker_timeout', `LarkAgentX worker request timed out: ${method}`, 504));
        // A wedged interpreter must not poison all later independent calls. Send
        // idempotency remains safe because clientRequestId is stable end-to-end.
        this.terminateChild(child);
      }, remaining);
      timer.unref?.();
      this.pending.set(id, {
        child,
        resolve: value => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });
      child.stdin.write(payload, 'utf8', error => {
        if (!error) return;
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        clearTimeout(request.timer);
        request.reject(new LarkAgentXWorkerError('unreachable', `Unable to write to LarkAgentX worker: ${error.message}`, 503));
      });
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startWorker();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async startWorker(): Promise<void> {
    this.stdoutBuffer = Buffer.alloc(0);
    this.stderrTail = '';
    const env: NodeJS.ProcessEnv = {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      LANG: process.env.LANG ?? 'C.UTF-8',
      LC_ALL: process.env.LC_ALL,
      TMPDIR: process.env.TMPDIR,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      LARKX_MARK_READ: '0',
      LARKX_NO_DOTENV: '1',
      LARKAGENTX_DIR: this.config.larkAgentX.larkAgentXDir,
      LARKAGENTX_ACCOUNT_ID: this.config.larkAgentX.accountId,
      LARKAGENTX_CACHE_PATH: join(this.pluginHome, 'larkagentx-cache.sqlite3'),
    };
    if (this.config.larkAgentX.larkxHome) env.LARKX_HOME = this.config.larkAgentX.larkxHome;
    // Do not inherit BOTMUX_* bearer tokens, cookies, proxy credentials, .env
    // values or unrelated daemon secrets into the Python process.
    const child = this.spawnImpl(this.pythonPath, ['-I', this.workerScriptPath], {
      cwd: this.pluginHome,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    child.stdout.on('data', chunk => this.onStdout(child, chunk as Buffer));
    child.stderr.on('data', chunk => this.onStderr(chunk as Buffer));
    child.once('error', error => this.onWorkerExit(child, error));
    child.once('exit', (code, signal) => {
      this.onWorkerExit(child, new Error(`worker exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`));
    });
    // A cheap protocol handshake proves the script is running before importing
    // larkx. Actual account initialization remains lazy inside each operation.
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const id = String(this.nextId++);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new LarkAgentXWorkerError('worker_start_timeout', 'LarkAgentX worker handshake timed out.', 503));
        this.terminateChild(child);
      }, Math.min(this.requestTimeoutMs, 10_000));
      timer.unref?.();
      this.pending.set(id, { child, resolve: () => resolvePromise(), reject: rejectPromise, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'rpc.ping', params: {} })}\n`, 'utf8', error => {
        if (error) rejectPromise(error);
      });
    });
  }

  private onStdout(child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (child !== this.child) return;
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    if (this.stdoutBuffer.length > MAX_RPC_LINE_BYTES && !this.stdoutBuffer.includes(10)) {
      this.onWorkerExit(child, new Error('worker stdout line exceeded the RPC size limit'));
      this.terminateChild(child);
      return;
    }
    while (true) {
      const newline = this.stdoutBuffer.indexOf(10);
      if (newline < 0) break;
      const line = this.stdoutBuffer.subarray(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      if (line.length > MAX_RPC_LINE_BYTES) {
        this.onWorkerExit(child, new Error('worker stdout line exceeded the RPC size limit'));
        this.terminateChild(child);
        return;
      }
      if (!line.length) continue;
      this.onRpcLine(line);
    }
  }

  private onRpcLine(line: Buffer): void {
    let message: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; status?: unknown } };
    try {
      message = JSON.parse(line.toString('utf8'));
    } catch {
      return this.rejectAll(new LarkAgentXWorkerError('invalid_worker_response', 'LarkAgentX worker returned invalid JSON.', 502));
    }
    if (typeof message.id !== 'string') return;
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) {
      const code = typeof message.error.code === 'string' ? message.error.code : 'worker_error';
      const detail = typeof message.error.message === 'string' ? message.error.message : 'LarkAgentX worker operation failed.';
      const status = typeof message.error.status === 'number' && Number.isInteger(message.error.status)
        ? Math.min(599, Math.max(400, message.error.status))
        : 500;
      request.reject(new LarkAgentXWorkerError(code, this.registry.redactString(detail), status));
      return;
    }
    request.resolve(message.result);
  }

  private onStderr(chunk: Buffer): void {
    // LarkAgentX and dependencies may print request context to stderr. Keep only
    // a bounded, redacted diagnostic tail and never mirror it to stdout/logs.
    this.stderrTail = this.registry.redactString(`${this.stderrTail}${chunk.toString('utf8')}`.slice(-MAX_STDERR_BYTES));
  }

  private onWorkerExit(child: ChildProcessWithoutNullStreams, cause: unknown): void {
    if (this.child === child) this.child = null;
    const suffix = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : '';
    this.rejectAll(new LarkAgentXWorkerError(
      'unreachable',
      this.registry.redactString(`LarkAgentX worker unavailable: ${formatSafeError(cause, this.registry)}${suffix}`),
      503,
    ), child);
  }

  private rejectAll(error: Error, child?: ChildProcessWithoutNullStreams): void {
    for (const [id, request] of this.pending) {
      if (child && request.child !== child) continue;
      this.pending.delete(id);
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  private terminateChild(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) this.child = null;
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, 1_000);
    timer.unref?.();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    this.rejectAll(new LarkAgentXWorkerError('worker_closed', 'LarkAgentX worker client closed.', 503));
    if (!child) return;
    this.terminateChild(child);
    await new Promise<void>(resolvePromise => {
      if (child.exitCode !== null || child.signalCode !== null) return resolvePromise();
      const timer = setTimeout(resolvePromise, 1_100);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }
}
