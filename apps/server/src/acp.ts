import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { JsonLineParser } from './json-lines.js';

export interface AcpPermissionOption { optionId: string; kind: string; name: string }
export interface AcpPermissionParams { sessionId: string; toolCall: Record<string, unknown>; options: AcpPermissionOption[] }
export type PermissionAnswer = { optionId: string } | 'cancelled';

export interface AcpTurnOptions {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  maxLineBytes: number;
  sessionId: string | null;
  prompt: string;
  onSession(sessionId: string): void;
  onUpdate(update: Record<string, unknown>): void;
  onPermission(params: AcpPermissionParams): Promise<PermissionAnswer>;
  onStderr(text: string): void;
}

export interface AcpTurnResult { stopReason?: string; error?: string; exitCode: number | null; signal: NodeJS.Signals | null }

const CANCEL_GRACE_MS = 5_000;
const EXIT_GRACE_MS = 2_000;

// One prompt turn on a fresh `copilot --acp` process; later turns reload the session.
export class AcpTurn {
  readonly child: ChildProcess;
  readonly done: Promise<AcpTurnResult>;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private sessionId: string | null;
  private replaying = false;
  private cancelled = false;
  private exited = false;
  private killTimer?: NodeJS.Timeout;
  private readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(private readonly options: AcpTurnOptions) {
    this.sessionId = options.sessionId;
    this.child = spawn(options.executable, options.args, { cwd: options.cwd, detached: true,
      stdio: ['pipe', 'pipe', 'pipe'], env: options.env });
    this.child.stdin?.on('error', () => undefined);
    const parser = new JsonLineParser(options.maxLineBytes, (value) => this.handle(value));
    const stderr = new StringDecoder('utf8');
    this.child.stdout?.on('data', (chunk: Buffer) => parser.write(chunk));
    this.child.stderr?.on('data', (chunk: Buffer) => options.onStderr(stderr.write(chunk)));
    this.exit = new Promise((resolve) => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        this.exited = true;
        if (this.killTimer) clearTimeout(this.killTimer);
        parser.end();
        const trailing = stderr.end();
        if (trailing) options.onStderr(trailing);
        for (const { reject } of this.pending.values()) reject(new Error('Agent process exited'));
        this.pending.clear();
        resolve({ code, signal });
      };
      this.child.on('close', finish);
      this.child.on('error', (error) => {
        options.onStderr(`${error.message}\n`);
        if (this.child.pid === undefined) finish(null, null);
      });
    });
    this.done = this.run();
  }

  get pid(): number | undefined { return this.child.pid; }

  cancel(): void {
    if (this.cancelled || this.exited) return;
    this.cancelled = true;
    if (this.sessionId && !this.replaying) this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
    else this.kill('SIGKILL');
    this.killTimer = setTimeout(() => this.kill('SIGKILL'), CANCEL_GRACE_MS);
  }

  private async run(): Promise<AcpTurnResult> {
    let stopReason: string | undefined;
    let error: string | undefined;
    try {
      await this.request('initialize', { protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      if (this.sessionId) {
        this.replaying = true;
        await this.request('session/load', { sessionId: this.sessionId, cwd: this.options.cwd, mcpServers: [] });
        this.replaying = false;
      } else {
        const created = await this.request('session/new', { cwd: this.options.cwd, mcpServers: [] });
        if (typeof created.sessionId !== 'string') throw new Error('Agent returned no session id');
        this.sessionId = created.sessionId;
        this.options.onSession(created.sessionId);
      }
      if (this.cancelled) stopReason = 'cancelled';
      else {
        const result = await this.request('session/prompt', { sessionId: this.sessionId,
          prompt: [{ type: 'text', text: this.options.prompt }] });
        stopReason = typeof result.stopReason === 'string' ? result.stopReason : undefined;
      }
    } catch (reason) {
      error = (reason as Error).message;
    }
    if (!this.exited) {
      this.kill('SIGTERM');
      if (!this.killTimer) this.killTimer = setTimeout(() => this.kill('SIGKILL'), EXIT_GRACE_MS);
    }
    const { code, signal } = await this.exit;
    return { stopReason, error, exitCode: code, signal };
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.exited) return Promise.reject(new Error('Agent process exited'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private send(message: Record<string, unknown>): void {
    if (!this.exited) this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private kill(signal: NodeJS.Signals): void {
    if (!this.child.pid || this.exited) return;
    try { process.kill(-this.child.pid, signal); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  private handle(value: unknown): void {
    if (typeof value !== 'object' || value === null) return;
    const message = value as { id?: number | string; method?: string; params?: Record<string, unknown>;
      result?: Record<string, unknown>; error?: { message?: string } };
    if (message.method === undefined) {
      if (typeof message.id !== 'number') return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? 'Agent request failed'));
      else waiter.resolve(message.result ?? {});
      return;
    }
    if (message.method === 'session/update') {
      const update = message.params?.update;
      if (!this.replaying && typeof update === 'object' && update !== null) this.options.onUpdate(update as Record<string, unknown>);
      return;
    }
    if (message.id === undefined) return;
    if (message.method === 'session/request_permission') {
      void this.answerPermission(message.id, message.params as unknown as AcpPermissionParams);
      return;
    }
    this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${message.method} is not supported by Jarvis` } });
  }

  private async answerPermission(id: number | string, params: AcpPermissionParams): Promise<void> {
    let answer: PermissionAnswer = 'cancelled';
    if (!this.cancelled) {
      try { answer = await this.options.onPermission(params); } catch { answer = 'cancelled'; }
    }
    const outcome = answer === 'cancelled' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: answer.optionId };
    this.send({ jsonrpc: '2.0', id, result: { outcome } });
  }
}
