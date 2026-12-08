import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PushSubscription } from 'web-push';
import { BoardRefresher, deleteBoardCard, readBoard, type CardLocation } from './board.js';
import { Store } from './database.js';
import { DeploymentError, DeploymentManager, type DeploymentAction } from './deployments.js';
import { EventHub } from './events.js';
import { pullOrigin, pullRequest, previewCandidates, repositoryDiff, repositoryStatus, repositoryStatusFiles, validateGitRoot } from './git.js';
import { CopilotUsageFetcher } from './copilot.js';
import { HostMetricsSampler } from './metrics.js';
import { ensureLanding, readPreviewFile, rewritePreviewHtml } from './previews.js';
import { PortForwarder } from './port-forwarding.js';
import { PushService } from './push.js';
import { createSandbox, listSandboxIds, removeSandbox, sandboxSize } from './quick-chats.js';
import { TaskManager, type ApprovalChoice } from './tasks.js';
import { TerminalManager } from './terminals.js';
import { ACTIVE_TASK_STATES, type Repository, type ServerConfig, type TaskOrigin } from './types.js';
import { registerVoiceRoutes } from './voice-routes.js';
import { WorkerManager } from './workers.js';

interface IdParams { id: string }

export async function createApp(config: ServerConfig): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const store = new Store(join(config.dataDir, 'jarvis.sqlite3'));
  const interrupted = store.interruptActiveTasks();
  const hub = new EventHub();
  hub.setMaxListeners(0);
  const push = new PushService(store);
  const workers = new WorkerManager();
  const tasks = new TaskManager(store, hub, push, config, workers);
  const terminals = new TerminalManager(join(config.dataDir, 'terminal-host.sock'), config.terminalHostScript!, config.terminalHostExternal);
  const metrics = new HostMetricsSampler();
  const copilot = new CopilotUsageFetcher();
  const portForwarder = new PortForwarder(config.tailscaleExecutable);
  const deployments = new DeploymentManager(config.deploymentRegistryFile ?? join(config.dataDir, 'deployments.json'),
    config.systemctlExecutable, config.systemdRunExecutable, config.tailscaleExecutable);
  await app.register(websocket);

  app.addHook('onClose', async () => { await tasks.shutdown(); workers.close(); hub.removeAllListeners(); store.close(); metrics.close(); });
  app.get('/api/health', async () => ({ ok: true, interruptedOnStartup: interrupted }));
  app.get('/api/metrics', async () => metrics.current());
  app.get('/api/copilot-usage', async () => copilot.current());
  app.get('/api/settings/port-forwards', async (request, reply) => {
    try { return await portForwarder.list(); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.post<{ Body: { port?: number } }>('/api/settings/port-forwards', async (request, reply) => {
    try { return await portForwarder.expose(request.body?.port as number); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.delete<{ Params: { port: string } }>('/api/settings/port-forwards/:port', async (request, reply) => {
    try { await portForwarder.close(Number(request.params.port)); return reply.code(204).send(); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.get('/api/deployments', async (_request, reply) => {
    try { return await deployments.list(); }
    catch (error) { return sendDeploymentError(reply, error); }
  });
  app.post<{ Params: IdParams; Body: { action?: DeploymentAction } }>('/api/deployments/:id/actions', async (request, reply) => {
    if (!request.body?.action || !['start', 'stop', 'restart'].includes(request.body.action)) {
      return reply.code(400).send({ error: 'action must be start, stop, or restart' });
    }
    try {
      const result = await deployments.act(request.params.id, request.body.action);
      return reply.code(result.scheduled ? 202 : 200).send(result);
    } catch (error) { return sendDeploymentError(reply, error); }
  });
  app.get('/api/config', async () => ({ agentExecutable: config.agentExecutable, policy: config.policy,
    vapidPublicKey: push.publicKey, terminalPersistence: 'node-pty-detached-host' }));
  app.get('/api/workers', async () => workers.list());

  const boardFile = config.boardFile ?? join(config.dataDir, 'board.md');
  const boardRefresher = config.boardScript ? new BoardRefresher(boardFile, config.boardScript, config.pythonExecutable) : undefined;
  const servedBoard = async () => {
    const board = await readBoard(boardFile);
    return board && { ...board, path: boardFile, tool: config.boardScript ?? null };
  };
  app.get('/api/board', async (_request, reply) => {
    const board = await servedBoard();
    return board ?? reply.code(404).send({ error: `No work board at ${boardFile}` });
  });
  app.post('/api/board/refresh', async (_request, reply) => {
    if (!boardRefresher) return reply.code(501).send({ error: 'Board refresh is not configured' });
    try { await boardRefresher.refresh(); }
    catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
      return reply.code(502).send({ error: `Board refresh failed: ${detail}` });
    }
    return (await servedBoard()) ?? reply.code(404).send({ error: `No work board at ${boardFile}` });
  });
  app.delete<{ Body: Partial<CardLocation> }>('/api/board/cards', async (request, reply) => {
    const { section, column, group, card } = request.body ?? {};
    if (typeof section !== 'string' || typeof column !== 'string' || typeof card !== 'string') {
      return reply.code(400).send({ error: 'section, column, and card are required' });
    }
    if (group !== undefined && typeof group !== 'string') return reply.code(400).send({ error: 'group must be a string' });
    try {
      if (!await deleteBoardCard(boardFile, { section, column, group, card })) return reply.code(404).send({ error: 'Card not found; the board may have changed' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reply.code(404).send({ error: `No work board at ${boardFile}` });
      throw error;
    }
    return servedBoard();
  });

  const quickRoot = join(config.dataDir, 'quick-chats');
  const latestTask = (repository: Repository) => {
    const [task] = store.listTasks(repository.id);
    if (!task) return null;
    const summary = taskSummary(store, tasks, task);
    return { state: summary.state, title: summary.title ?? null, latestAction: summary.latestAction ?? null,
      updatedAt: summary.updatedAt, pendingApprovals: tasks.pendingApprovalCount(task.id) };
  };
  const voice = registerVoiceRoutes(app, config, () => ({
    repositories: store.listRepositories().map((repository) => ({ name: repository.name, latestTask: latestTask(repository) })),
    quickChats: store.listRepositories('quick').map((repository) => ({ name: repository.name, latestTask: latestTask(repository) })),
  }));
  app.addHook('onClose', async () => voice.close());
  await sweepQuickChats(store, quickRoot);
  const quickChatSummary = async (repository: Repository) => {
    const [latest] = store.listTasks(repository.id);
    return { id: repository.id, name: repository.name, path: repository.path, createdAt: repository.createdAt,
      sizeBytes: await sandboxSize(repository.path),
      pendingApprovals: latest ? tasks.pendingApprovalCount(latest.id) : 0,
      task: latest ? taskSummary(store, tasks, latest) : null };
  };
  app.get('/api/quick-chats', async () => Promise.all(store.listRepositories('quick').map(quickChatSummary)));
  app.get<{ Params: IdParams }>('/api/quick-chats/:id', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    if (repository?.kind !== 'quick') return reply.code(404).send({ error: 'Quick chat not found' });
    return quickChatSummary(repository);
  });
  app.post<{ Body: { prompt?: string; modelId?: string } }>('/api/quick-chats', async (request, reply) => {
    const prompt = request.body?.prompt?.trim();
    if (!prompt) return reply.code(400).send({ error: 'prompt is required' });
    const id = randomUUID();
    let path: string;
    try { path = await createSandbox(quickRoot, id, config.quickChatClaudeSkillsDir); }
    catch (error) {
      await rm(join(quickRoot, id), { recursive: true, force: true }).catch(() => undefined);
      return reply.code(500).send({ error: `Could not create the sandbox: ${(error as Error).message}` });
    }
    const now = new Date().toISOString();
    const repository: Repository = { id, name: quickChatName(prompt), path, defaultBranch: 'main', kind: 'quick', createdAt: now, updatedAt: now };
    store.insertRepository(repository);
    try { tasks.create(repository, prompt, request.body?.modelId?.trim() || 'auto'); }
    catch (error) { return sendKnownError(reply, error); }
    return reply.code(201).send(await quickChatSummary(repository));
  });
  app.delete<{ Params: IdParams; Querystring: { stop?: string } }>('/api/quick-chats/:id', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    if (repository?.kind !== 'quick') return reply.code(404).send({ error: 'Quick chat not found' });
    const active = store.listTasks(repository.id).filter((task) => ACTIVE_TASK_STATES.includes(task.state));
    if (active.length && request.query.stop !== 'true') return reply.code(409).send({ error: 'Quick chat is still running; pass stop=true' });
    try {
      for (const task of active) await tasks.stop(task.id, 'quick-chat-delete');
      await removeSandbox(quickRoot, repository.id, repository.path);
    } catch (error) { return reply.code(500).send({ error: (error as Error).message }); }
    store.deleteRepository(repository.id);
    return reply.code(204).send();
  });

  app.get('/api/repositories', async () => {
    const activeTasks = store.listAllActiveTasks();
    const activeTasksByRepository = new Map<string, import('./types.js').Task>();
    for (const task of activeTasks) {
      if (!activeTasksByRepository.has(task.repositoryId)) activeTasksByRepository.set(task.repositoryId, task);
    }
    const eventsByTaskId = store.listSummaryEventsForTasks(activeTasks.map((task) => task.id));
    return store.listRepositories().map((repository) => {
      const activeTask = activeTasksByRepository.get(repository.id);
      return { ...repository, previewUrl: `/previews/${repository.id}`,
        copilotActive: workers.hasWorker(repository.path),
        activeTask: activeTask ? taskSummary(store, tasks, activeTask, eventsByTaskId.get(activeTask.id)) : null };
    });
  });
  app.post<{ Body: { name?: string; path?: string; defaultBranch?: string | null } }>('/api/repositories', async (request, reply) => {
    if (!request.body?.name?.trim() || !request.body.path) return reply.code(400).send({ error: 'name and path are required' });
    try {
      const gitRoot = await validateGitRoot(request.body.path);
      const now = new Date().toISOString();
      const repository: Repository = { id: randomUUID(), name: request.body.name.trim(), path: gitRoot.path,
        defaultBranch: request.body.defaultBranch ?? gitRoot.branch, createdAt: now, updatedAt: now };
      store.insertRepository(repository);
      await ensureLanding(join(config.dataDir, 'previews'), repository.id, repository.name);
      return reply.code(201).send({ ...repository, previewUrl: `/previews/${repository.id}` });
    } catch (error) { return sendKnownError(reply, error); }
  });
  app.get<{ Params: IdParams }>('/api/repositories/:id', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    return repository ? { ...repository, previewUrl: `/previews/${repository.id}` } : reply.code(404).send({ error: 'Repository not found' });
  });
  app.put<{ Params: IdParams; Body: { name?: string; defaultBranch?: string | null } }>('/api/repositories/:id', async (request, reply) => {
    const current = store.getRepository(request.params.id);
    if (!current) return reply.code(404).send({ error: 'Repository not found' });
    return store.updateRepository(current.id, { name: request.body.name?.trim() || current.name,
      defaultBranch: request.body.defaultBranch === undefined ? current.defaultBranch : request.body.defaultBranch });
  });
  app.delete<{ Params: IdParams }>('/api/repositories/:id', async (request, reply) => {
    if (store.getRepository(request.params.id)?.kind === 'quick') return reply.code(400).send({ error: 'Delete quick chats through /api/quick-chats' });
    if (store.listTasks(request.params.id).some((task) => ACTIVE_TASK_STATES.includes(task.state))) {
      return reply.code(409).send({ error: 'Repository has an active task' });
    }
    return store.deleteRepository(request.params.id) ? reply.code(204).send() : reply.code(404).send({ error: 'Repository not found' });
  });
  app.get<{ Params: IdParams }>('/api/repositories/:id/status', async (request, reply) => withRepository(store, request.params.id, reply, repositoryStatus));
  app.post<{ Params: IdParams }>('/api/repositories/:id/pull', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    if (!repository) return reply.code(404).send({ error: 'Repository not found' });
    if (store.listTasks(repository.id).some((task) => ACTIVE_TASK_STATES.includes(task.state))) {
      return reply.code(409).send({ error: 'Repository has an active task' });
    }
    try { return await pullOrigin(repository.path); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.post<{ Params: IdParams }>('/api/repositories/:id/copilot', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    if (!repository) return reply.code(404).send({ error: 'Repository not found' });
    if (workers.hasWorker(repository.path)) return { started: false, active: true };
    try {
      await launchEditor(config.editorExecutable, repository.path);
      return reply.code(202).send({ started: true, active: false });
    } catch (error) { return sendKnownError(reply, error); }
  });
  app.get<{ Params: IdParams; Querystring: { staged?: string } }>('/api/repositories/:id/diff', async (request, reply) =>
    withRepository(store, request.params.id, reply, (path) => repositoryDiff(path, request.query.staged === 'true')));
  app.get<{ Params: IdParams }>('/api/repositories/:id/status-files', async (request, reply) => withRepository(store, request.params.id, reply, repositoryStatusFiles));
  app.get<{ Params: IdParams }>('/api/repositories/:id/preview-files', async (request, reply) => withRepository(store, request.params.id, reply, previewCandidates));
  app.get<{ Params: IdParams }>('/api/repositories/:id/pull-request', async (request, reply) => withRepository(store, request.params.id, reply, pullRequest));
  app.get<{ Params: IdParams }>('/api/repositories/:id/models', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    if (!repository) return reply.code(404).send({ error: 'Repository not found' });
    const workerModels = workers.modelsFor(repository.path);
    if (workerModels.length > 0 || config.agentBackend === 'worker') return workerModels;
    // CLI / auto-with-no-worker: expose a single auto entry so the UI can submit.
    return [{ id: 'auto', name: 'Auto', vendor: 'cli', family: 'auto', version: '1', maxInputTokens: 0 }];
  });

  app.get<{ Querystring: { repositoryId?: string } }>('/api/tasks', async (request) =>
    store.listTasks(request.query.repositoryId).map((task) => taskSummary(store, tasks, task)));
  app.get<{ Params: IdParams }>('/api/repositories/:id/tasks', async (request, reply) => {
    if (!store.getRepository(request.params.id)) return reply.code(404).send({ error: 'Repository not found' });
    return store.listTasks(request.params.id).map((task) => taskSummary(store, tasks, task));
  });
  app.post<{ Params: IdParams; Body: { prompt?: string; modelId?: string; origin?: TaskOrigin; clientConversationId?: string } }>('/api/repositories/:id/tasks', async (request, reply) => {
    const repository = store.getRepository(request.params.id);
    if (!repository) return reply.code(404).send({ error: 'Repository not found' });
    if (repository.kind === 'quick') return reply.code(409).send({ error: 'A quick chat has one conversation; send a message instead' });
    if (!request.body?.prompt?.trim()) return reply.code(400).send({ error: 'prompt is required' });
    const origin = request.body.origin === 'vscode-chat' ? 'vscode-chat' : 'jarvis-pwa';
    const clientConversationId = origin === 'vscode-chat' && request.body.clientConversationId?.trim()
      ? request.body.clientConversationId.trim() : null;
    try { return reply.code(201).send(taskSummary(store, tasks, tasks.create(repository, request.body.prompt,
      request.body.modelId?.trim() || 'auto', { origin, clientConversationId }))); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.get<{ Params: IdParams }>('/api/tasks/:id', async (request, reply) => {
    const task = store.getTask(request.params.id);
    return task ? taskSummary(store, tasks, task) : reply.code(404).send({ error: 'Task not found' });
  });
  app.put<{ Params: IdParams; Body: { enabled?: boolean } }>('/api/tasks/:id/allow-all', async (request, reply) => {
    const task = store.getTask(request.params.id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    if (typeof request.body?.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled must be a boolean' });
    if (!tasks.usesAcp(store.getRepository(task.repositoryId)!)) return reply.code(409).send({ error: 'This task does not use Jarvis approvals' });
    return taskSummary(store, tasks, tasks.setAllowAll(task.id, request.body.enabled));
  });
  app.get<{ Params: IdParams; Querystring: { after?: string } }>('/api/tasks/:id/events', async (request, reply) => {
    if (!store.getTask(request.params.id)) return reply.code(404).send({ error: 'Task not found' });
    const after = parseInt(request.query.after ?? '0', 10);
    return store.listEvents(request.params.id, isNaN(after) ? 0 : after);
  });
  app.post<{ Params: IdParams; Body: { prompt?: string; kind?: string; questionId?: string; choice?: string } }>('/api/tasks/:id/messages', async (request, reply) => {
    const task = store.getTask(request.params.id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const repository = store.getRepository(task.repositoryId)!;
    if (request.body?.kind === 'approval' && tasks.usesAcp(repository)) {
      const choice = approvalChoice(request.body.choice ?? request.body.prompt);
      if (!choice || !request.body.questionId?.trim()) return reply.code(400).send({ error: 'questionId and a choice of once, chat or deny are required' });
      try { return taskSummary(store, tasks, tasks.answerApproval(task.id, request.body.questionId.trim(), choice)); }
      catch (error) { return sendKnownError(reply, error); }
    }
    if (!request.body?.prompt?.trim()) return reply.code(400).send({ error: 'prompt is required' });
    try { return taskSummary(store, tasks, await tasks.followUp(task, repository, request.body.prompt,
      { kind: request.body.kind?.trim() || 'follow_up', questionId: request.body.questionId?.trim() || undefined })); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.post<{ Params: IdParams; Body: { confirmed?: boolean; stoppedBy?: string } }>('/api/tasks/:id/stop', async (request, reply) => {
    if (request.body?.confirmed !== true) return reply.code(400).send({ error: 'confirmed must be true' });
    if (!store.getTask(request.params.id)) return reply.code(404).send({ error: 'Task not found' });
    try { return taskSummary(store, tasks, await tasks.stop(request.params.id, request.body.stoppedBy?.trim() || 'user')); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.delete<{ Params: IdParams }>('/api/tasks/:id', async (request, reply) => {
    const task = store.getTask(request.params.id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    if (ACTIVE_TASK_STATES.includes(task.state)) return reply.code(409).send({ error: 'Task is still active' });
    return store.deleteTask(request.params.id) ? reply.code(204).send() : reply.code(404).send({ error: 'Task not found' });
  });

  app.get('/ws/tasks', { websocket: true }, (socket, request) => {
    const taskId = (request.query as { taskId?: string }).taskId;
    const listener = (event: { taskId: string }) => { if (!taskId || taskId === event.taskId) socket.send(JSON.stringify(event)); };
    hub.on('task-event', listener);
    socket.on('close', () => hub.off('task-event', listener));
  });
  app.get('/ws/workers', { websocket: true }, (socket) => workers.accept(socket));

  app.get<{ Params: IdParams }>('/api/repositories/:id/terminals', async (request, reply) => {
    if (!store.getRepository(request.params.id)) return reply.code(404).send({ error: 'Repository not found' });
    return store.listTerminals(request.params.id);
  });
  app.post<{ Params: IdParams; Body: { name?: string } }>('/api/repositories/:id/terminals', async (request, reply) => {
    if (!store.getRepository(request.params.id)) return reply.code(404).send({ error: 'Repository not found' });
    try { return reply.code(201).send(store.createTerminal(randomUUID(), request.params.id, request.body?.name?.trim() || 'shell')); }
    catch (error) { return sendKnownError(reply, error); }
  });
  app.get<{ Params: IdParams }>('/ws/terminals/:id', { websocket: true }, (socket, request) => {
    const terminal = store.getTerminal(request.params.id);
    const repository = terminal && store.getRepository(terminal.repositoryId);
    if (!terminal || !repository) { socket.close(1008, 'Terminal not found'); return; }
    if (terminal.status === 'exited') { socket.close(1008, 'Terminal has exited'); return; }
    void terminals.bridge(socket, terminal.id, repository.path, terminal.status === 'new',
      () => store.setTerminalStatus(terminal.id, 'running'), () => store.setTerminalStatus(terminal.id, 'exited'))
      .catch((error) => socket.close(1011, error.message));
  });

  app.post<{ Body: PushSubscription }>('/api/push/subscriptions', async (request, reply) => {
    try { push.subscribe(request.body); return reply.code(204).send(); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
  });
  app.delete<{ Body: { endpoint?: string } }>('/api/push/subscriptions', async (request, reply) => {
    if (!request.body?.endpoint) return reply.code(400).send({ error: 'endpoint is required' });
    store.deletePushSubscription(request.body.endpoint); return reply.code(204).send();
  });

  app.get<{ Params: IdParams }>('/previews/:id', async (request, reply) => servePreview(store, config, request.params.id, '', reply, true));
  app.get<{ Params: IdParams & { '*': string } }>('/previews/:id/repo/*', async (request, reply) =>
    servePreview(store, config, request.params.id, request.params['*'], reply, false));

  if (config.webRoot && existsSync(config.webRoot)) {
    await app.register(fastifyStatic, { root: config.webRoot, prefix: '/' });
    app.setNotFoundHandler((request, reply) => request.raw.url?.startsWith('/api/') || request.raw.url?.startsWith('/ws/')
      ? reply.code(404).send({ error: 'Not found' }) : reply.sendFile('index.html'));
  }
  return app;
}

function launchEditor(executable: string, repositoryPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--new-window', repositoryPath], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function withRepository(store: Store, id: string, reply: FastifyReply, operation: (path: string) => Promise<unknown>): Promise<unknown> {
  const repository = store.getRepository(id);
  if (!repository) return reply.code(404).send({ error: 'Repository not found' });
  try { return await operation(repository.path); } catch (error) { return sendKnownError(reply, error); }
}

async function servePreview(store: Store, config: ServerConfig, id: string, requestedPath: string,
  reply: FastifyReply, landing: boolean): Promise<unknown> {
  const repository = store.getRepository(id);
  if (!repository) return reply.code(404).send({ error: 'Repository not found' });
  try {
    const root = landing ? join(config.dataDir, 'previews', id) : repository.path;
    const file = await readPreviewFile(root, landing ? 'index.html' : requestedPath);
    const body = !landing && file.contentType.startsWith('text/html') ? rewritePreviewHtml(file.body, id) : file.body;
    return reply.type(file.contentType).send(body);
  } catch (error) { return sendKnownError(reply, error); }
}

function sendDeploymentError(reply: FastifyReply, error: unknown): unknown {
  if (error instanceof DeploymentError) return reply.code(error.statusCode).send({ error: error.message });
  return sendKnownError(reply, error);
}

function quickChatName(prompt: string): string {
  const line = prompt.split('\n')[0].trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

// Drops rows whose sandbox vanished and removes marked sandboxes that lost their row.
async function sweepQuickChats(store: Store, root: string): Promise<void> {
  for (const repository of store.listRepositories('quick')) {
    if (!existsSync(repository.path)) store.deleteRepository(repository.id);
  }
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { return; }
  for (const id of await listSandboxIds(realRoot)) {
    if (store.getRepository(id)) continue;
    await removeSandbox(realRoot, id, join(realRoot, id)).catch(() => undefined);
  }
}

function sendKnownError(reply: FastifyReply, error: unknown): unknown {
  const known = error as NodeJS.ErrnoException & { statusCode?: number };
  const status = known.statusCode ?? (known.code?.startsWith('SQLITE_CONSTRAINT') ? 409 : 400);
  return reply.code(status).send({ error: known.message || 'Request failed' });
}

// Accepts the explicit choice or the label of the button the existing timeline sends as the prompt.
function approvalChoice(value: string | undefined): ApprovalChoice | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (text === 'once' || text === 'Allow once' || text === 'Approved') return 'once';
  if (text === 'deny' || text === 'Deny' || text === 'Denied') return 'deny';
  if (text === 'chat' || /^Allow .+ here$/.test(text)) return 'chat';
  return undefined;
}

function taskSummary(store: Store, tasks: TaskManager, task: import('./types.js').Task, loadedEvents?: import('./types.js').TaskEvent[]):
  Omit<import('./types.js').Task, 'allowAll'> & { title?: string; latestAction?: string; allowAll: boolean | null } {
  const events = loadedEvents ?? store.listSummaryEventsForTasks([task.id]).get(task.id) ?? [];
  const firstMessage = events.find((event) => event.kind === 'user_message');
  const latestAction = [...events].reverse().map(eventAction).find(Boolean);
  const repository = store.getRepository(task.repositoryId);
  // null: approvals are not gated by Jarvis for this backend, so the toggle does not apply.
  const allowAll = repository && tasks.usesAcp(repository) ? task.allowAll ?? false : null;
  return { ...task, title: eventText(firstMessage?.payload), latestAction, allowAll };
}

function eventAction(event: import('./types.js').TaskEvent): string | undefined {
  const payload = record(event.payload);
  const nested = record(payload.event);
  return eventText(payload) ?? eventText(nested) ?? stringValue(payload.command) ?? stringValue(payload.toolName)
    ?? stringValue(payload.summary) ?? stringValue(nested.type) ?? (event.kind === 'lifecycle' ? stringValue(payload.state) : undefined);
}

function eventText(value: unknown): string | undefined {
  const payload = record(value);
  return stringValue(payload.text) ?? stringValue(payload.message) ?? stringValue(payload.prompt);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
