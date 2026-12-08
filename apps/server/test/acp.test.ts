import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { ServerConfig, Task } from '../src/types.js';

type App = Awaited<ReturnType<typeof createApp>>;
interface Event { sequence: number; kind: string; payload: Record<string, unknown> }

const execFileAsync = promisify(execFile);
const acpAgent = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/acp-agent.mjs');
const apps: App[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('ACP backend', () => {
  it('runs a turn without allow flags, stores the agent session, and reloads it for a follow-up', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SAY hello\nENV');
    await waitForState(app, task.id, 'completed');
    const events = await eventsOf(app, task.id);
    const texts = events.filter((event) => event.kind === 'agent_event' && event.payload.type === 'text').map((event) => String(event.payload.text));
    expect(texts.join('')).toContain('hello');
    const env = JSON.parse(texts.find((text) => text.includes('"args"'))!.replace(/^hello/, '')) as { args: string[] };
    expect(env.args).toEqual(expect.arrayContaining(['--acp', '--no-auto-update', '--no-remote-export']));
    expect(env.args).not.toContain('--allow-all');
    const stored = await taskOf(app, task.id);
    expect(stored.agentSessionId).toMatch(/^fake-session-/);

    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/messages`, payload: { prompt: 'SAY again' } })).statusCode).toBe(200);
    await waitFor(async () => (await eventsOf(app, task.id)).some((event) => event.payload.text === 'again'));
    await waitForState(app, task.id, 'completed');
    expect((await taskOf(app, task.id)).agentSessionId).toBe(stored.agentSessionId);
    expect((await eventsOf(app, task.id)).some((event) => String(event.payload.text ?? '').includes('REPLAYED'))).toBe(false);
  });

  it('asks before a shell command, offers a chat rule, and lets only the first answer win', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SHELL gio trash --empty');
    const question = await pendingQuestion(app, task.id);
    expect(question.payload).toMatchObject({ requiresApproval: true, command: 'gio trash --empty', toolKind: 'execute',
      choices: ['Allow once', 'Allow gio trash here', 'Deny'] });
    const questionId = String(question.payload.questionId);
    expect((await answer(app, task.id, questionId, 'Allow once')).statusCode).toBe(200);
    expect((await answer(app, task.id, questionId, 'Deny')).statusCode).toBe(409);
    await waitForState(app, task.id, 'completed');
    const events = await eventsOf(app, task.id);
    expect(agentText(events)).toContain(`perm ${questionId} allow_once`);
    expect(events.filter((event) => event.kind === 'approval')).toHaveLength(1);
  });

  it('sends reject_once when the user denies', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SHELL gio trash --empty');
    const questionId = String((await pendingQuestion(app, task.id)).payload.questionId);
    expect((await answer(app, task.id, questionId, 'deny')).statusCode).toBe(200);
    await waitForState(app, task.id, 'completed');
    const events = await eventsOf(app, task.id);
    expect(agentText(events)).toContain(`perm ${questionId} reject_once`);
    expect(events.find((event) => event.kind === 'approval')?.payload).toMatchObject({ decision: 'deny', by: 'user' });
  });

  it('rejects force pushes without asking', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SHELL git push --force origin main');
    await waitForState(app, task.id, 'completed');
    const events = await eventsOf(app, task.id);
    expect(events.some((event) => event.kind === 'question')).toBe(false);
    expect(events.some((event) => event.kind === 'policy_denial')).toBe(true);
    expect(agentText(events)).toMatch(/perm \S+ reject_once/);
  });

  it('applies "Allow for this chat" to later commands, including in a follow-up turn', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SHELL gio trash --list\nSHELL gio trash --empty');
    const questionId = String((await pendingQuestion(app, task.id)).payload.questionId);
    expect((await answer(app, task.id, questionId, 'Allow gio trash here')).statusCode).toBe(200);
    await waitForState(app, task.id, 'completed');
    let events = await eventsOf(app, task.id);
    expect(events.filter((event) => event.kind === 'question')).toHaveLength(1);
    expect(events.filter((event) => event.kind === 'approval').map((event) => event.payload)).toEqual([
      expect.objectContaining({ decision: 'allow', by: 'user', rule: { kind: 'shell', pattern: 'gio trash' } }),
      expect.objectContaining({ decision: 'allow', by: 'policy', auto: 'rule' }),
    ]);

    await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/messages`, payload: { prompt: 'SHELL gio trash --empty' } });
    await waitFor(async () => agentText(await eventsOf(app, task.id)).split('allow_once').length === 4);
    await waitForState(app, task.id, 'completed');
    events = await eventsOf(app, task.id);
    expect(events.filter((event) => event.kind === 'question')).toHaveLength(1);
  });

  it('resolves other pending requests that a new chat rule covers', async () => {
    const { app, repositoryId } = await setup();
    const folder = join(homedir(), `.jarvis-acp-test-${process.pid}`, 'skill');
    const task = await start(app, repositoryId, `PARALLEL-WRITE ${folder}/a.md ${folder}/b.md`);
    await waitFor(async () => (await eventsOf(app, task.id)).filter((event) => event.kind === 'question').length === 2);
    const [first] = (await eventsOf(app, task.id)).filter((event) => event.kind === 'question');
    expect(first.payload.choices).toContain(`Allow ~/.jarvis-acp-test-${process.pid}/skill/ here`);
    expect((await answer(app, task.id, String(first.payload.questionId), 'chat')).statusCode).toBe(200);
    await waitForState(app, task.id, 'completed');
    const events = await eventsOf(app, task.id);
    expect(agentText(events).match(/allow_once/g)).toHaveLength(2);
    expect(events.filter((event) => event.kind === 'approval').map((event) => event.payload.by)).toEqual(['user', 'policy']);
  });

  it('allow all is off by default, resolves pending requests when turned on, and still blocks force pushes', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SHELL gio trash --list\nSHELL gio trash --empty\nSHELL git push --force origin main');
    expect(task).toMatchObject({ allowAll: false });
    const questionId = String((await pendingQuestion(app, task.id)).payload.questionId);
    const toggled = await app.inject({ method: 'PUT', url: `/api/tasks/${task.id}/allow-all`, payload: { enabled: true } });
    expect(toggled.json()).toMatchObject({ allowAll: true });
    await waitForState(app, task.id, 'completed');
    const events = await eventsOf(app, task.id);
    expect(events.filter((event) => event.kind === 'question')).toHaveLength(1);
    expect(events.filter((event) => event.kind === 'approval').map((event) => event.payload)).toEqual([
      expect.objectContaining({ questionId, decision: 'allow', by: 'policy', auto: 'allow all' }),
      expect.objectContaining({ decision: 'allow', by: 'policy', auto: 'allow all' }),
      expect.objectContaining({ decision: 'deny', by: 'policy' }),
    ]);

    const off = await app.inject({ method: 'PUT', url: `/api/tasks/${task.id}/allow-all`, payload: { enabled: false } });
    expect(off.json()).toMatchObject({ allowAll: false });
    await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/messages`, payload: { prompt: 'SHELL gio trash --empty' } });
    await waitFor(async () => (await eventsOf(app, task.id)).filter((event) => event.kind === 'question').length === 2);
    expect((await app.inject({ method: 'PUT', url: `/api/tasks/${task.id}/allow-all`, payload: {} })).statusCode).toBe(400);
  });

  it('cancels pending approvals when the task is stopped', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'HANG-ASK');
    const questionId = String((await pendingQuestion(app, task.id)).payload.questionId);
    const stopped = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/stop`, payload: { confirmed: true } });
    expect(stopped.json()).toMatchObject({ state: 'stopped' });
    const events = await eventsOf(app, task.id);
    expect(events.find((event) => event.kind === 'approval')?.payload).toMatchObject({ questionId, decision: 'cancelled' });
    expect((await answer(app, task.id, questionId, 'once')).statusCode).toBe(409);
  });

  it('marks the task failed when the agent process dies mid-turn', async () => {
    const { app, repositoryId } = await setup();
    const task = await start(app, repositoryId, 'SAY partial\nCRASH');
    await waitForState(app, task.id, 'failed');
    expect((await eventsOf(app, task.id)).some((event) => event.kind === 'process_error' && event.payload.backend === 'acp')).toBe(true);
  });
});

async function setup(): Promise<{ app: App; repositoryId: string }> {
  await chmod(acpAgent, 0o755);
  const root = await mkdtemp(join(tmpdir(), 'jarvis-acp-'));
  roots.push(root);
  const repository = join(root, 'repository');
  await execFileAsync('git', ['init', '--initial-branch=main', repository]);
  await writeFile(join(repository, 'README.md'), 'fixture\n');
  const config: ServerConfig = { dataDir: join(root, 'data'), host: '127.0.0.1', port: 0, agentExecutable: acpAgent,
    editorExecutable: 'code', agentBackend: 'acp', policy: 'TEST POLICY', maxJsonLineBytes: 1024 * 1024, maxStderrChunkBytes: 64 * 1024 };
  const app = await createApp(config);
  apps.push(app);
  const registered = await app.inject({ method: 'POST', url: '/api/repositories', payload: { name: 'Sandbox', path: repository } });
  expect(registered.statusCode).toBe(201);
  return { app, repositoryId: (registered.json() as { id: string }).id };
}

async function start(app: App, repositoryId: string, prompt: string): Promise<Task> {
  const created = await app.inject({ method: 'POST', url: `/api/repositories/${repositoryId}/tasks`, payload: { prompt } });
  expect(created.statusCode).toBe(201);
  return created.json() as Task;
}

async function taskOf(app: App, id: string): Promise<Task> { return (await app.inject({ method: 'GET', url: `/api/tasks/${id}` })).json() as Task; }
async function eventsOf(app: App, id: string): Promise<Event[]> { return (await app.inject({ method: 'GET', url: `/api/tasks/${id}/events` })).json() as Event[]; }
function agentText(events: Event[]): string {
  return events.filter((event) => event.kind === 'agent_event' && event.payload.type === 'text').map((event) => String(event.payload.text)).join('');
}
async function answer(app: App, taskId: string, questionId: string, choice: string) {
  return app.inject({ method: 'POST', url: `/api/tasks/${taskId}/messages`, payload: { kind: 'approval', questionId, prompt: choice } });
}
async function pendingQuestion(app: App, taskId: string): Promise<Event> {
  await waitFor(async () => (await eventsOf(app, taskId)).some((event) => event.kind === 'question'));
  return (await eventsOf(app, taskId)).find((event) => event.kind === 'question')!;
}
async function waitForState(app: App, taskId: string, state: string): Promise<void> {
  await waitFor(async () => (await taskOf(app, taskId)).state === state);
}
async function waitFor(predicate: () => Promise<boolean>, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await new Promise((resolvePromise) => setTimeout(resolvePromise, 20)); }
  throw new Error('Timed out waiting for condition');
}
