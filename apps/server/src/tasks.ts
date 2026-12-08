import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AcpTurn, type AcpPermissionParams, type PermissionAnswer } from './acp.js';
import { classify, describeRule, extractUrls, suggestRule, type ApprovalRule, type PermissionRequest,
  type PolicyContext } from './approval-policy.js';
import type { Store } from './database.js';
import type { EventHub } from './events.js';
import { JsonLineParser } from './json-lines.js';
import type { PushService } from './push.js';
import { ACTIVE_TASK_STATES, type Repository, type ServerConfig, type Task, type TaskEvent } from './types.js';
import type { WorkerManager } from './workers.js';

export { JsonLineParser };

export type ApprovalChoice = 'once' | 'chat' | 'deny';

interface RunningTurn {
  backend: 'cli' | 'worker' | 'acp';
  child?: ChildProcess;
  acp?: AcpTurn;
  shellCwd?: string;
  text?: string;
  cancel?: () => void;
  release?: () => void;
  timeout?: NodeJS.Timeout;
  timeoutHandler?: () => void;
  taskId: string;
  stopRequested: boolean;
  shutdownRequested: boolean;
  replacement?: { repository: Repository; prompt: string };
  close: Promise<void>;
}

interface PendingApproval {
  taskId: string;
  questionId: string;
  turn: RunningTurn;
  repository: Repository;
  request: PermissionRequest;
  suggestion?: ApprovalRule;
  allowOptionId: string;
  rejectOptionId: string;
  resolve: (answer: PermissionAnswer) => void;
}

export class TaskManager {
  private readonly running = new Map<string, RunningTurn>();
  private readonly approvals = new Map<string, PendingApproval>();

  constructor(private readonly store: Store, private readonly hub: EventHub,
    private readonly push: PushService, private readonly config: ServerConfig,
    private readonly workers?: WorkerManager) {}

  create(repository: Repository, prompt: string, modelId = 'auto',
    provenance: Pick<Task, 'origin' | 'clientConversationId'> = { origin: 'jarvis-pwa', clientConversationId: null }): Task {
    this.assertBackendAvailable(repository);
    this.assertModelAvailable(repository, modelId);
    const now = new Date().toISOString();
    const task: Task = { id: randomUUID(), repositoryId: repository.id, sessionId: randomUUID(), ...provenance, state: 'starting',
      createdAt: now, updatedAt: now, stoppedBy: null, stoppedAt: null, exitCode: null, modelId };
    this.store.insertTask(task);
    this.emit(task.id, 'user_message', { text: prompt });
    try { this.launch(task, repository, prompt); }
    catch (error) {
      this.store.setTaskState(task.id, 'interrupted');
      this.emit(task.id, 'lifecycle', { state: 'interrupted', reason: (error as Error).message });
      throw error;
    }
    return this.store.getTask(task.id)!;
  }

  async followUp(task: Task, repository: Repository, prompt: string,
    metadata: { kind?: string; questionId?: string } = {}): Promise<Task> {
    const conflicting = this.store.listTasks(repository.id).find((candidate) => candidate.id !== task.id && ACTIVE_TASK_STATES.includes(candidate.state));
    if (conflicting) throw conflict('Repository already has an active task');
    if (ACTIVE_TASK_STATES.includes(task.state)) {
      const turn = this.running.get(task.id);
      if (!turn || turn.stopRequested || turn.shutdownRequested) throw new Error('Task turn cannot accept a follow-up');
      if (turn.replacement) throw conflict('Task already has a follow-up pending');
      turn.replacement = { repository, prompt };
      try { this.cancel(turn); }
      catch (error) { turn.replacement = undefined; throw error; }
      this.emit(task.id, 'user_message', { text: prompt, followUp: true, ...metadata });
      this.emit(task.id, 'lifecycle', { state: 'starting', reason: 'follow_up' });
      await turn.close;
      return this.store.getTask(task.id)!;
    }
    this.assertBackendAvailable(repository);
    this.assertModelAvailable(repository, task.modelId);
    this.emit(task.id, 'user_message', { text: prompt, followUp: true, ...metadata });
    this.store.setTaskState(task.id, 'starting');
    try { this.launch(this.store.getTask(task.id)!, repository, prompt); }
    catch (error) {
      this.store.setTaskState(task.id, 'interrupted');
      this.emit(task.id, 'lifecycle', { state: 'interrupted', reason: (error as Error).message });
      throw error;
    }
    return this.store.getTask(task.id)!;
  }

  async stop(taskId: string, stoppedBy: string): Promise<Task> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (task.state === 'stopped' || task.state === 'stopping') {
      const running = this.running.get(taskId);
      if (running) await running.close;
      return this.store.getTask(taskId)!;
    }
    if (!ACTIVE_TASK_STATES.includes(task.state)) return task;
    const turn = this.running.get(taskId);
    if (!turn) {
      this.store.setTaskState(taskId, 'interrupted', { stoppedBy });
      this.emit(taskId, 'lifecycle', { state: 'interrupted', stoppedBy });
      return this.store.getTask(taskId)!;
    }
    turn.stopRequested = true;
    this.store.setTaskState(taskId, 'stopping', { stoppedBy });
    this.emit(taskId, 'lifecycle', { state: 'stopping', stoppedBy });
    try { this.cancel(turn); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        this.running.delete(taskId);
        this.store.setTaskState(taskId, 'interrupted', { stoppedBy });
        this.emit(taskId, 'lifecycle', { state: 'interrupted', stoppedBy });
        return this.store.getTask(taskId)!;
      }
    }
    await turn.close;
    return this.store.getTask(taskId)!;
  }

  async shutdown(): Promise<void> {
    const turns = [...this.running.values()];
    for (const turn of turns) {
      turn.shutdownRequested = true;
      try { this.cancel(turn); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          this.running.delete(turn.taskId);
          this.store.setTaskState(turn.taskId, 'interrupted');
        }
      }
    }
    await Promise.all(turns.map((turn) => turn.close));
  }

  private launch(task: Task, repository: Repository, prompt: string): void {
    if (this.usesAcp(repository)) { this.launchAcp(task, repository, prompt); return; }
    if (this.config.agentBackend !== 'cli' && this.launchWorker(task, repository, prompt)) return;
    if (this.config.agentBackend === 'worker') throw new Error(`No connected VS Code worker for ${repository.path}`);
    const effectivePrompt = [this.config.policy, prompt].filter(Boolean).join('\n\n');
    const args = ['-C', repository.path, '--session-id', task.sessionId, '-p', effectivePrompt, '--allow-all',
      '--output-format', 'json', '--stream', 'on', '--no-color', '--no-auto-update', '--no-remote-export',
      ...(task.modelId === 'auto' ? [] : ['--model', task.modelId])];
    const child = spawn(this.config.agentExecutable, args, {
      cwd: repository.path,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    let resolveClose!: () => void;
    const close = new Promise<void>((resolve) => { resolveClose = resolve; });
    const turn: RunningTurn = { backend: 'cli', child, taskId: task.id, stopRequested: false, shutdownRequested: false, close };
    this.running.set(task.id, turn);
    this.store.setTaskState(task.id, 'running');
    this.emit(task.id, 'lifecycle', { state: 'running', pid: child.pid, executable: this.config.agentExecutable, args });

    const parser = new JsonLineParser(this.config.maxJsonLineBytes, (value) => this.handleJson(task.id, value));
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => parser.write(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.handleStderr(task.id, stderrDecoder.write(chunk)));
    child.on('error', (error) => this.emit(task.id, 'process_error', { message: error.message, code: (error as NodeJS.ErrnoException).code }));
    child.on('close', (code, signal) => {
      if (this.running.get(task.id) !== turn) { resolveClose(); return; }
      parser.end();
      const trailingStderr = stderrDecoder.end();
      if (trailingStderr) this.handleStderr(task.id, trailingStderr);
      this.running.delete(task.id);
      if (turn.replacement && !turn.stopRequested && !turn.shutdownRequested) {
        this.store.setTaskState(task.id, 'starting');
        try {
          this.launch(this.store.getTask(task.id)!, turn.replacement.repository, turn.replacement.prompt);
        } catch (error) {
          this.store.setTaskState(task.id, 'interrupted');
          this.emit(task.id, 'lifecycle', { state: 'interrupted', reason: (error as Error).message });
        }
        resolveClose();
        return;
      }
      const state = turn.shutdownRequested ? 'interrupted' : turn.stopRequested ? 'stopped' : code === 0 ? 'completed' : 'failed';
      this.store.setTaskState(task.id, state, { exitCode: code });
      this.emit(task.id, 'lifecycle', { state, exitCode: code, signal });
      void this.push.send({ title: `Agent ${state}`, body: repository.name, url: taskUrl(repository, task.id) });
      resolveClose();
    });
  }

  usesAcp(repository: Repository): boolean {
    return this.config.agentBackend === 'acp' || repository.kind === 'quick';
  }

  private assertBackendAvailable(repository: Repository): void {
    if (this.usesAcp(repository)) return;
    if (this.config.agentBackend === 'worker' && !this.workers?.hasWorker(repository.path)) {
      throw new Error(`No connected VS Code worker for ${repository.path}. Open that repository in VS Code and connect Jarvis Copilot Worker.`);
    }
  }

  private assertModelAvailable(repository: Repository, modelId: string): void {
    if (this.config.agentBackend === 'cli' || this.usesAcp(repository)) return;
    const models = this.workers?.modelsFor(repository.path) ?? [];
    if (this.config.agentBackend === 'worker' && models.length === 0) {
      throw new Error(`No Copilot model is available for ${repository.path}`);
    }
    if (modelId !== 'auto' && models.length > 0 && !models.some((model) => model.id === modelId)) {
      throw new Error(`Model ${modelId} is not available for ${repository.path}`);
    }
  }

  private launchWorker(task: Task, repository: Repository, prompt: string): boolean {
    if (!this.workers) return false;
    let resolveClose!: () => void;
    const close = new Promise<void>((resolve) => { resolveClose = resolve; });
    const turn: RunningTurn = { backend: 'worker', taskId: task.id, stopRequested: false,
      shutdownRequested: false, close };
    turn.timeoutHandler = () => this.finishWorker(turn, repository, 'interrupted',
      'Worker cancellation timed out', resolveClose);
    const dispatched = this.workers.dispatch(task, repository, this.config.policy, prompt,
      this.store.listEvents(task.id), {
        event: (event) => this.handleJson(task.id, event),
        terminal: (state, error) => this.finishWorker(turn, repository, state, error, resolveClose),
        disconnected: () => this.finishWorker(turn, repository, 'interrupted', 'Worker disconnected', resolveClose),
      });
    if (!dispatched) return false;
    turn.cancel = dispatched.cancel;
    turn.release = dispatched.release;
    this.running.set(task.id, turn);
    this.store.setTaskState(task.id, 'running');
    this.emit(task.id, 'lifecycle', { state: 'running', backend: 'vscode-worker', workerId: dispatched.workerId });
    return true;
  }

  private finishWorker(turn: RunningTurn, repository: Repository,
    outcome: 'completed' | 'failed' | 'stopped' | 'interrupted', error: string | undefined, resolveClose: () => void,
    backend = 'vscode-worker'): void {
    if (this.running.get(turn.taskId) !== turn) return;
    if (turn.timeout) clearTimeout(turn.timeout);
    turn.release?.();
    this.cancelApprovals(turn.taskId);
    this.running.delete(turn.taskId);
    if (turn.replacement && !turn.stopRequested && !turn.shutdownRequested) {
      this.store.setTaskState(turn.taskId, 'starting');
      try {
        this.launch(this.store.getTask(turn.taskId)!, turn.replacement.repository, turn.replacement.prompt);
      } catch (error) {
        this.store.setTaskState(turn.taskId, 'interrupted');
        this.emit(turn.taskId, 'lifecycle', { state: 'interrupted', reason: (error as Error).message });
      }
      resolveClose();
      return;
    }
    const state = turn.shutdownRequested || outcome === 'interrupted' ? 'interrupted' : turn.stopRequested ? 'stopped' : outcome;
    if (error) this.emit(turn.taskId, 'process_error', { message: error, backend });
    this.store.setTaskState(turn.taskId, state);
    this.emit(turn.taskId, 'lifecycle', { state, backend });
    void this.push.send({ title: `Agent ${state}`, body: repository.name,
      url: taskUrl(repository, turn.taskId) });
    resolveClose();
  }

  private cancel(turn: RunningTurn): void {
    if (turn.backend === 'acp') {
      this.cancelApprovals(turn.taskId);
      turn.acp?.cancel();
      return;
    }
    if (turn.backend === 'worker') {
      turn.cancel?.();
      if (!turn.timeout) {
        turn.timeout = setTimeout(turn.timeoutHandler!, 5_000);
      }
      return;
    }
    if (!turn.child?.pid) return;
    try { process.kill(-turn.child.pid, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  private handleJson(taskId: string, value: unknown): void {
    this.emit(taskId, 'agent_event', value);
    if (requiresUserInput(value)) {
      const task = this.store.getTask(taskId);
      void this.push.send({ title: 'Agent needs input', body: 'Open Jarvis to respond',
        url: task ? `/repositories/${task.repositoryId}?task=${taskId}` : '/' });
    }
  }

  private handleStderr(taskId: string, text: string): void {
    for (let offset = 0; offset < text.length; offset += this.config.maxStderrChunkBytes) {
      const slice = text.slice(offset, offset + this.config.maxStderrChunkBytes);
      this.emit(taskId, 'stderr', { text: slice });
      this.diagnosePolicy(taskId, slice);
    }
  }

  private diagnosePolicy(taskId: string, text: string): void {
    if (/permission denied|not allowed|policy (?:denied|violation)|requires? (?:approval|permission)/i.test(text)) {
      this.emit(taskId, 'policy_denial', { diagnosis: 'The agent reported a permission or policy denial.', excerpt: text.slice(0, 1000) });
    }
  }

  private emit(taskId: string, kind: string, payload: unknown): TaskEvent {
    const event = this.store.appendEvent(taskId, kind, payload);
    this.hub.publish(event);
    return event;
  }

  pendingApprovalCount(taskId: string): number {
    return [...this.approvals.values()].filter((pending) => pending.taskId === taskId).length;
  }

  answerApproval(taskId: string, questionId: string, choice: ApprovalChoice): Task {
    const pending = this.approvals.get(approvalKey(taskId, questionId));
    if (!pending) throw conflict('Approval is no longer pending');
    if (choice === 'chat' && !pending.suggestion) throw badRequest('This request has no chat-wide rule');
    this.approvals.delete(approvalKey(taskId, questionId));
    if (choice === 'chat') this.store.addApprovalRule(taskId, pending.suggestion!);
    this.emit(taskId, 'approval', { questionId, decision: choice === 'deny' ? 'deny' : 'allow', by: 'user',
      ...(choice === 'chat' ? { rule: pending.suggestion } : {}) });
    pending.resolve({ optionId: choice === 'deny' ? pending.rejectOptionId : pending.allowOptionId });
    if (choice === 'chat') {
      for (const other of [...this.approvals.values()].filter((candidate) => candidate.taskId === taskId)) {
        const decision = classify(other.request, this.policyContext(other.turn, other.repository));
        if (decision.action !== 'allow') continue;
        this.approvals.delete(approvalKey(taskId, other.questionId));
        this.emit(taskId, 'approval', { questionId: other.questionId, decision: 'allow', by: 'policy', auto: decision.reason });
        other.resolve({ optionId: other.allowOptionId });
      }
    }
    return this.store.getTask(taskId)!;
  }

  setAllowAll(taskId: string, enabled: boolean): Task {
    this.store.setAllowAll(taskId, enabled);
    if (enabled) {
      for (const pending of [...this.approvals.values()].filter((candidate) => candidate.taskId === taskId)) {
        this.approvals.delete(approvalKey(taskId, pending.questionId));
        this.emit(taskId, 'approval', { questionId: pending.questionId, decision: 'allow', by: 'policy', auto: 'allow all' });
        pending.resolve({ optionId: pending.allowOptionId });
      }
    }
    return this.store.getTask(taskId)!;
  }

  private cancelApprovals(taskId: string): void {
    for (const pending of [...this.approvals.values()].filter((candidate) => candidate.taskId === taskId)) {
      this.approvals.delete(approvalKey(taskId, pending.questionId));
      this.emit(taskId, 'approval', { questionId: pending.questionId, decision: 'cancelled', by: 'system' });
      pending.resolve('cancelled');
    }
  }

  private launchAcp(task: Task, repository: Repository, prompt: string): void {
    const firstTurn = !task.agentSessionId;
    const quick = repository.kind === 'quick';
    const text = firstTurn ? [this.config.policy, prompt].filter(Boolean).join('\n\n') : prompt;
    const readable = quick ? (this.config.quickChatReadableDirs ?? []).filter((dir) => existsSync(dir)) : [];
    const instructionDirs = quick ? (this.config.quickChatInstructionDirs ?? []).filter((dir) => existsSync(dir)) : [];
    const args = ['--acp', '--no-auto-update', '--no-remote-export', '--no-color',
      ...(quick ? ['--disallow-temp-dir', ...readable.flatMap((dir) => ['--add-dir', dir])] : []),
      ...(task.modelId === 'auto' ? [] : ['--model', task.modelId])];
    // The CLI trusts the system temp dir for reads unless TMPDIR points elsewhere.
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1',
      ...(quick ? { TMPDIR: join(repository.path, '.tmp') } : {}),
      ...(instructionDirs.length ? { COPILOT_CUSTOM_INSTRUCTIONS_DIRS: instructionDirs.join(',') } : {}) };
    let resolveClose!: () => void;
    const close = new Promise<void>((resolve) => { resolveClose = resolve; });
    const turn: RunningTurn = { backend: 'acp', taskId: task.id, stopRequested: false, shutdownRequested: false, close,
      shellCwd: repository.path, text: '' };
    const acp = new AcpTurn({ executable: this.config.agentExecutable, args, cwd: repository.path,
      env, maxLineBytes: this.config.maxJsonLineBytes,
      sessionId: task.agentSessionId ?? null, prompt: text,
      onSession: (sessionId) => this.store.setAgentSessionId(task.id, sessionId),
      onUpdate: (update) => this.handleAcpUpdate(turn, update),
      onPermission: (params) => this.handleAcpPermission(turn, repository, params),
      onStderr: (chunk) => this.handleStderr(task.id, chunk) });
    turn.acp = acp;
    this.running.set(task.id, turn);
    this.store.setTaskState(task.id, 'running');
    this.emit(task.id, 'lifecycle', { state: 'running', backend: 'acp', pid: acp.pid, executable: this.config.agentExecutable, args });
    void acp.done.then((result) => {
      this.flushText(turn);
      const quiet = turn.stopRequested || turn.shutdownRequested;
      this.finishWorker(turn, repository, result.error ? 'failed' : 'completed', quiet ? undefined : result.error, resolveClose, 'acp');
    });
  }

  private handleAcpUpdate(turn: RunningTurn, update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const content = update.content as { text?: unknown } | undefined;
      if (typeof content?.text === 'string') turn.text = (turn.text ?? '') + content.text;
      return;
    }
    if (kind === 'tool_call') {
      this.flushText(turn);
      const request = permissionRequest(update);
      const name = request.kind === 'execute' ? 'run_command' : request.kind === 'edit' ? 'write_file' : request.kind === 'read' ? 'read_file'
        : request.title || request.kind;
      this.emit(turn.taskId, 'agent_event', { type: 'tool-started', toolCallId: update.toolCallId, name, title: update.title,
        toolKind: update.kind, input: { command: request.command, path: request.paths[0] }, paths: request.paths });
      return;
    }
    if (kind === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) {
      const rawOutput = (update.rawOutput ?? {}) as { contents?: { type?: string; cwd?: unknown }[]; content?: unknown; message?: unknown };
      const exit = rawOutput.contents?.find((content) => content.type === 'shell_exit' && typeof content.cwd === 'string');
      if (exit) turn.shellCwd = exit.cwd as string;
      const output = typeof rawOutput.content === 'string' ? rawOutput.content : typeof rawOutput.message === 'string' ? rawOutput.message : undefined;
      this.emit(turn.taskId, 'agent_event', { type: update.status === 'failed' ? 'tool-failed' : 'tool-completed', toolCallId: update.toolCallId,
        ...(output ? { output: output.slice(0, 4000) } : {}) });
      return;
    }
    if (kind === 'plan') this.emit(turn.taskId, 'agent_event', { type: 'plan', entries: update.entries });
  }

  private flushText(turn: RunningTurn): void {
    if (!turn.text?.trim()) { turn.text = ''; return; }
    this.emit(turn.taskId, 'agent_event', { type: 'text', text: turn.text });
    turn.text = '';
  }

  private handleAcpPermission(turn: RunningTurn, repository: Repository, params: AcpPermissionParams): Promise<PermissionAnswer> {
    this.flushText(turn);
    const toolCall = params.toolCall ?? {};
    const request = permissionRequest(toolCall);
    const questionId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : randomUUID();
    const allowOptionId = params.options?.find((option) => option.kind === 'allow_once')?.optionId;
    const rejectOptionId = params.options?.find((option) => option.kind === 'reject_once')?.optionId;
    const summary = { questionId, title: request.title, toolKind: request.kind, command: request.command, paths: request.paths };
    if (!allowOptionId || !rejectOptionId || this.running.get(turn.taskId) !== turn || turn.stopRequested || turn.shutdownRequested) {
      this.emit(turn.taskId, 'approval', { ...summary, decision: 'cancelled', by: 'system' });
      return Promise.resolve('cancelled');
    }
    const decision = classify(request, this.policyContext(turn, repository));
    if (decision.action === 'reject') {
      this.emit(turn.taskId, 'policy_denial', { diagnosis: decision.reason, command: request.command });
      this.emit(turn.taskId, 'approval', { ...summary, decision: 'deny', by: 'policy', reason: decision.reason });
      return Promise.resolve({ optionId: rejectOptionId });
    }
    if (decision.action === 'allow' || this.store.getTask(turn.taskId)?.allowAll) {
      const auto = decision.action === 'allow' ? decision.reason : 'allow all';
      this.emit(turn.taskId, 'approval', { ...summary, decision: 'allow', by: 'policy', auto });
      return Promise.resolve({ optionId: allowOptionId });
    }
    const suggestion = suggestRule(request, {});
    const choices = ['Allow once', ...(suggestion ? [describeRule(suggestion)] : []), 'Deny'];
    const subject = request.command ?? (request.paths.join('\n') || request.title);
    this.emit(turn.taskId, 'question', { ...summary, requiresApproval: true, reason: decision.reason, choices,
      suggestion, diff: request.diff, prompt: `${decision.reason}\n${subject}`, text: `${decision.reason}\n${subject}` });
    void this.push.send({ title: 'Agent needs approval', body: decision.reason,
      url: `${taskUrl(repository, turn.taskId)}#pending` });
    return new Promise((resolve) => {
      this.approvals.set(approvalKey(turn.taskId, questionId), { taskId: turn.taskId, questionId, turn, repository, request,
        suggestion, allowOptionId, rejectOptionId, resolve });
    });
  }

  private policyContext(turn: RunningTurn, repository: Repository): PolicyContext {
    return { mode: repository.kind === 'quick' ? 'sandbox' : 'repository', root: repository.path,
      shellCwd: turn.shellCwd ?? repository.path,
      userUrls: this.store.listUserMessageTexts(turn.taskId).flatMap(extractUrls),
      rules: this.store.listApprovalRules(turn.taskId),
      readOnlyCommands: boardReadCommands(this.config.boardScript, this.config.pythonExecutable) };
  }
}

function boardReadCommands(script: string | undefined, python = 'python3'): string[][] {
  if (!script) return [];
  return [...new Set(['python3', python])].flatMap((executable) =>
    ['age', 'path', 'jira'].map((subcommand) => [executable, script, subcommand]));
}

function approvalKey(taskId: string, questionId: string): string { return `${taskId}\0${questionId}`; }

function taskUrl(repository: Repository, taskId: string): string {
  return repository.kind === 'quick' ? `/quick/${repository.id}?task=${taskId}` : `/repositories/${repository.id}?task=${taskId}`;
}

function permissionRequest(toolCall: Record<string, unknown>): PermissionRequest & { diff?: string } {
  const rawInput = (typeof toolCall.rawInput === 'object' && toolCall.rawInput !== null ? toolCall.rawInput : {}) as Record<string, unknown>;
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations as { path?: unknown }[] : [];
  const paths = [...new Set([...locations.map((location) => location.path), rawInput.path, rawInput.fileName]
    .filter((path): path is string => typeof path === 'string' && path.length > 0))];
  const content = Array.isArray(toolCall.content) ? toolCall.content as { type?: unknown; path?: unknown; newText?: unknown }[] : [];
  const diff = typeof rawInput.diff === 'string' ? rawInput.diff
    : content.find((item) => item.type === 'diff' && typeof item.newText === 'string')?.newText as string | undefined;
  return { kind: typeof toolCall.kind === 'string' ? toolCall.kind : 'other', title: typeof toolCall.title === 'string' ? toolCall.title : '',
    command: typeof rawInput.command === 'string' ? rawInput.command : undefined, paths,
    url: typeof rawInput.url === 'string' ? rawInput.url : undefined, ...(diff ? { diff: diff.slice(0, 20_000) } : {}) };
}

function badRequest(message: string): Error {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = 400;
  return error;
}

function conflict(message: string): Error {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = 409;
  return error;
}

function requiresUserInput(value: unknown): boolean {
  const event = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const data = typeof event.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : {};
  const eventType = [event.type, data.type].find((candidate): candidate is string => typeof candidate === 'string') ?? '';
  return /(?:^|[._-])(question|approval|required[_-]?input)(?:$|[._-])/i.test(eventType);
}

