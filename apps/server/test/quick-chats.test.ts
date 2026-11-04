import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createSandbox, removeSandbox, SANDBOX_MARKER } from '../src/quick-chats.js';
import type { ServerConfig } from '../src/types.js';

type App = Awaited<ReturnType<typeof createApp>>;
interface Event { sequence: number; kind: string; payload: Record<string, unknown> }
interface QuickChat { id: string; name: string; path: string; sizeBytes: number; pendingApprovals: number; task: { id: string; state: string } }

const execFileAsync = promisify(execFile);
const acpAgent = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/acp-agent.mjs');
const apps: App[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('quick chats', () => {
  it('creates a sandbox and runs the chat on ACP in sandbox mode even when the default backend is the VS Code worker', async () => {
    const env = await setup();
    const chat = await create(env.app, 'ENV\nSAY hi there');
    expect(chat.name).toBe('ENV');
    expect(chat.path).toBe(join(await realpath(join(env.dataDir, 'quick-chats')), chat.id));
    expect((await stat(chat.path)).mode & 0o777).toBe(0o700);
    expect(await readFile(join(chat.path, SANDBOX_MARKER), 'utf8')).toBe(`${chat.id}\n`);
    expect(await readFile(join(chat.path, 'AGENTS.md'), 'utf8')).toContain('disposable Jarvis sandbox');
    expect(await readlink(join(chat.path, '.claude/skills'))).toBe(env.claudeSkills);
    expect((await execFileAsync('git', ['-C', chat.path, 'status', '--porcelain'])).stdout).toBe('');

    await waitForState(env.app, chat.task.id, 'completed');
    const agentEnv = JSON.parse(agentText(await eventsOf(env.app, chat.task.id)).replace(/hi there$/, '')) as { args: string[]; cwd: string; tmpdir: string };
    expect(agentEnv.cwd).toBe(chat.path);
    expect(agentEnv.tmpdir).toBe(join(chat.path, '.tmp'));
    expect(agentEnv.args).toEqual(expect.arrayContaining(['--acp', '--disallow-temp-dir', '--add-dir', env.readable]));
    expect(agentEnv.args).not.toContain(join(env.root, 'missing'));
    expect(agentEnv.args).not.toContain('--allow-all');

    const repositories = (await env.app.inject({ method: 'GET', url: '/api/repositories' })).json() as unknown[];
    expect(repositories).toHaveLength(0);
    const listed = (await env.app.inject({ method: 'GET', url: '/api/quick-chats' })).json() as QuickChat[];
    expect(listed.map((item) => item.id)).toEqual([chat.id]);
    expect(listed[0].sizeBytes).toBeGreaterThan(0);
  });

  it('allows sandbox work, asks for anything outside, and tracks the shell directory', async () => {
    const env = await setup();
    const chat = await create(env.app, [
      'SHELL ls -la', 'WRITE $CWD/notes.txt', `WRITE ${env.outside}/x.txt`, `SHELL cd ${env.outside}`, 'SHELL ls',
    ].join('\n'));
    const first = await pendingQuestion(env.app, chat.task.id, 1);
    expect(first.payload).toMatchObject({ toolKind: 'edit', reason: expect.stringContaining('Writes outside the sandbox') });
    const listed = (await env.app.inject({ method: 'GET', url: `/api/quick-chats/${chat.id}` })).json() as QuickChat;
    expect(listed.pendingApprovals).toBe(1);
    await answer(env.app, chat.task.id, String(first.payload.questionId), 'deny');

    const cd = await pendingQuestion(env.app, chat.task.id, 2);
    expect(cd.payload).toMatchObject({ command: `cd ${env.outside}` });
    await answer(env.app, chat.task.id, String(cd.payload.questionId), 'once');

    const ls = await pendingQuestion(env.app, chat.task.id, 3);
    expect(ls.payload).toMatchObject({ command: 'ls', reason: 'The shell is not in the sandbox' });
    await answer(env.app, chat.task.id, String(ls.payload.questionId), 'once');
    await waitForState(env.app, chat.task.id, 'completed');

    const approvals = (await eventsOf(env.app, chat.task.id)).filter((event) => event.kind === 'approval').map((event) => event.payload);
    expect(approvals.map((approval) => [approval.command ?? approval.paths, approval.by, approval.decision])).toEqual([
      ['ls -la', 'policy', 'allow'],
      [[join(chat.path, 'notes.txt')], 'policy', 'allow'],
      [undefined, 'user', 'deny'],
      [undefined, 'user', 'allow'],
      [undefined, 'user', 'allow'],
    ]);
  });

  it('deletes an idle chat and its sandbox without following the skills symlink', async () => {
    const env = await setup();
    const chat = await create(env.app, 'SAY done');
    await waitForState(env.app, chat.task.id, 'completed');
    expect((await env.app.inject({ method: 'DELETE', url: `/api/quick-chats/${chat.id}` })).statusCode).toBe(204);
    expect(existsSync(chat.path)).toBe(false);
    expect(await readFile(join(env.claudeSkills, 'keep/SKILL.md'), 'utf8')).toBe('keep');
    expect((await env.app.inject({ method: 'GET', url: `/api/tasks/${chat.task.id}` })).statusCode).toBe(404);
    expect((await env.app.inject({ method: 'GET', url: '/api/quick-chats' })).json()).toEqual([]);
  });

  it('requires stop=true to delete a running chat and cancels its pending approval', async () => {
    const env = await setup();
    const chat = await create(env.app, 'HANG-ASK');
    await pendingQuestion(env.app, chat.task.id, 1);
    expect((await env.app.inject({ method: 'DELETE', url: `/api/quick-chats/${chat.id}` })).statusCode).toBe(409);
    expect(existsSync(chat.path)).toBe(true);
    expect((await env.app.inject({ method: 'DELETE', url: `/api/quick-chats/${chat.id}?stop=true` })).statusCode).toBe(204);
    expect(existsSync(chat.path)).toBe(false);
  });

  it('refuses to delete a sandbox whose marker does not match and keeps the chat', async () => {
    const env = await setup();
    const chat = await create(env.app, 'SAY done');
    await waitForState(env.app, chat.task.id, 'completed');
    await writeFile(join(chat.path, SANDBOX_MARKER), 'someone-else\n');
    const response = await env.app.inject({ method: 'DELETE', url: `/api/quick-chats/${chat.id}` });
    expect(response.statusCode).toBe(500);
    expect(response.json().error).toContain('marker');
    expect(existsSync(join(chat.path, 'AGENTS.md'))).toBe(true);
    expect((await env.app.inject({ method: 'GET', url: `/api/quick-chats/${chat.id}` })).statusCode).toBe(200);
  });

  it('keeps quick chats out of repository task creation and deletion', async () => {
    const env = await setup();
    const chat = await create(env.app, 'SAY done');
    await waitForState(env.app, chat.task.id, 'completed');
    expect((await env.app.inject({ method: 'POST', url: `/api/repositories/${chat.id}/tasks`, payload: { prompt: 'x' } })).statusCode).toBe(409);
    expect((await env.app.inject({ method: 'DELETE', url: `/api/repositories/${chat.id}` })).statusCode).toBe(400);
  });

  it('sweeps orphans on startup: marked sandboxes without a row and rows without a sandbox', async () => {
    const env = await setup();
    const kept = await create(env.app, 'SAY kept');
    const lost = await create(env.app, 'SAY lost');
    await waitForState(env.app, kept.task.id, 'completed');
    await waitForState(env.app, lost.task.id, 'completed');
    await apps.pop()!.close();
    const quickRoot = await realpath(join(env.dataDir, 'quick-chats'));
    const orphan = await createSandbox(quickRoot, '11111111-1111-4111-8111-111111111111');
    const unmarked = join(quickRoot, '22222222-2222-4222-8222-222222222222');
    await mkdir(unmarked);
    await rm(lost.path, { recursive: true });

    const app = await createApp(env.config);
    apps.push(app);
    const listed = (await app.inject({ method: 'GET', url: '/api/quick-chats' })).json() as QuickChat[];
    expect(listed.map((item) => item.id)).toEqual([kept.id]);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(unmarked)).toBe(true);
    expect(existsSync(kept.path)).toBe(true);
  });
});

describe('removeSandbox guards', () => {
  it('refuses symlinks, paths outside the root, and invalid ids', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-sandbox-guard-')));
    roots.push(root);
    const quickRoot = join(root, 'quick-chats');
    const id = '33333333-3333-4333-8333-333333333333';
    const target = join(root, 'precious');
    await mkdir(target);
    await writeFile(join(target, SANDBOX_MARKER), `${id}\n`);
    await mkdir(quickRoot);
    await symlink(target, join(quickRoot, id));
    await expect(removeSandbox(quickRoot, id, join(quickRoot, id))).rejects.toThrow('not a directory');
    await expect(removeSandbox(quickRoot, id, target)).rejects.toThrow('not under the quick chat root');
    await expect(removeSandbox(quickRoot, '../precious', join(quickRoot, '../precious'))).rejects.toThrow('invalid quick chat id');
    expect((await lstat(target)).isDirectory()).toBe(true);
    expect(existsSync(join(target, SANDBOX_MARKER))).toBe(true);
  });
});

async function setup() {
  await chmod(acpAgent, 0o755);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-quick-')));
  roots.push(root);
  const claudeSkills = join(root, 'claude-skills');
  const readable = join(root, 'skills');
  const outside = join(root, 'outside');
  await mkdir(join(claudeSkills, 'keep'), { recursive: true });
  await writeFile(join(claudeSkills, 'keep/SKILL.md'), 'keep');
  await mkdir(readable);
  await mkdir(outside);
  const dataDir = join(root, 'data');
  const config: ServerConfig = { dataDir, host: '127.0.0.1', port: 0, agentExecutable: acpAgent, editorExecutable: 'code',
    agentBackend: 'worker', policy: 'TEST POLICY', maxJsonLineBytes: 1024 * 1024, maxStderrChunkBytes: 64 * 1024,
    quickChatReadableDirs: [readable, join(root, 'missing')], quickChatInstructionDirs: [], quickChatClaudeSkillsDir: claudeSkills };
  const app = await createApp(config);
  apps.push(app);
  return { app, root, dataDir, config, claudeSkills, readable, outside };
}

async function create(app: App, prompt: string): Promise<QuickChat> {
  const response = await app.inject({ method: 'POST', url: '/api/quick-chats', payload: { prompt } });
  expect(response.statusCode).toBe(201);
  return response.json() as QuickChat;
}
async function eventsOf(app: App, id: string): Promise<Event[]> { return (await app.inject({ method: 'GET', url: `/api/tasks/${id}/events` })).json() as Event[]; }
function agentText(events: Event[]): string {
  return events.filter((event) => event.kind === 'agent_event' && event.payload.type === 'text').map((event) => String(event.payload.text)).join('');
}
async function answer(app: App, taskId: string, questionId: string, choice: string): Promise<void> {
  const response = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/messages`, payload: { kind: 'approval', questionId, choice } });
  expect(response.statusCode).toBe(200);
}
async function pendingQuestion(app: App, taskId: string, count: number): Promise<Event> {
  await waitFor(async () => (await eventsOf(app, taskId)).filter((event) => event.kind === 'question').length >= count);
  return (await eventsOf(app, taskId)).filter((event) => event.kind === 'question')[count - 1];
}
async function waitForState(app: App, taskId: string, state: string): Promise<void> {
  await waitFor(async () => ((await app.inject({ method: 'GET', url: `/api/tasks/${taskId}` })).json() as { state: string }).state === state);
}
async function waitFor(predicate: () => Promise<boolean>, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await new Promise((resolvePromise) => setTimeout(resolvePromise, 20)); }
  throw new Error('Timed out waiting for condition');
}
