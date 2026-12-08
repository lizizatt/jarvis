import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App';

class SocketMock {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = SocketMock.CONNECTING;
  addEventListener = vi.fn();
  send = vi.fn();
}

const now = new Date().toISOString();
const chat = (overrides: Record<string, unknown> = {}) => ({ id: 'chat-1', name: 'Empty my trash', path: '/home/u/.jarvis/quick-chats/chat-1',
  createdAt: now, sizeBytes: 4096, pendingApprovals: 0,
  task: { id: 'task-1', repositoryId: 'chat-1', state: 'completed', title: 'Empty my trash', createdAt: now }, ...overrides });
const event = (sequence: number, kind: string, payload: Record<string, unknown>) => ({ id: sequence, taskId: 'task-1', sequence, kind, payload, createdAt: now });

beforeEach(() => {
  vi.stubGlobal('WebSocket', SocketMock);
  vi.stubGlobal('confirm', vi.fn(() => true));
});
afterEach(() => { history.pushState({}, '', '/'); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test('starts a quick chat from the home screen and opens it', async () => {
  history.pushState({}, '', '/');
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/repositories') return new Response('[]');
    if (url === '/api/quick-chats' && init?.method === 'POST') return new Response(JSON.stringify(chat({ task: { ...chat().task, state: 'running' } })), { status: 201 });
    if (url === '/api/quick-chats') return new Response('[]');
    if (url === '/api/quick-chats/chat-1') return new Response(JSON.stringify(chat()));
    if (url.startsWith('/api/tasks/task-1/events')) return new Response('[]');
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  await userEvent.type(await screen.findByLabelText('Quick chat prompt'), 'Empty my trash');
  await userEvent.click(screen.getByRole('button', { name: 'Go' }));
  expect(fetchMock).toHaveBeenCalledWith('/api/quick-chats', expect.objectContaining({ method: 'POST', body: JSON.stringify({ prompt: 'Empty my trash' }) }));
  expect(await screen.findByTestId('quick-chat-detail')).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Empty my trash' })).toBeVisible();
  expect(screen.getByText('/home/u/.jarvis/quick-chats/chat-1')).toBeVisible();
});

test('lists quick chats that need approval and stops a running chat when deleting it', async () => {
  history.pushState({}, '', '/');
  let deleted = false;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/repositories') return new Response('[]');
    if (url === '/api/quick-chats') return new Response(JSON.stringify(deleted ? [] : [chat({ pendingApprovals: 1,
      task: { ...chat().task, state: 'running', latestAction: 'Runs `gio`' } })]));
    if (url === '/api/quick-chats/chat-1?stop=true' && init?.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }); }
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const row = await screen.findByTestId('quick-chat-chat-1');
  expect(within(row).getByText('Needs you')).toBeVisible();
  expect(within(row).getByText('sandbox · 4 KB')).toBeVisible();
  await userEvent.click(within(row).getByRole('button', { name: 'Delete quick chat Empty my trash' }));
  expect(vi.mocked(confirm).mock.calls[0][0]).toContain('The agent is still running');
  expect(vi.mocked(confirm).mock.calls[0][0]).toContain('Changes made outside the sandbox stay');
  expect(fetchMock).toHaveBeenCalledWith('/api/quick-chats/chat-1?stop=true', expect.objectContaining({ method: 'DELETE' }));
  expect(screen.queryByTestId('quick-chat-chat-1')).toBeNull();
});

test('pins pending approvals above the composer and folds auto approvals into tool activity', async () => {
  history.pushState({}, '', '/quick/chat-1');
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/quick-chats/chat-1') return new Response(JSON.stringify(chat({ pendingApprovals: 1, task: { ...chat().task, state: 'running' } })));
    if (url.startsWith('/api/tasks/task-1/events')) return new Response(JSON.stringify([
      event(1, 'user_message', { text: 'Empty my trash' }),
      event(2, 'agent_event', { type: 'tool-started', toolCallId: 'a', name: 'run_command', input: { command: 'ls -a' } }),
      event(3, 'agent_event', { type: 'tool-started', toolCallId: 'b', name: 'run_command', input: { command: 'gio trash --empty' } }),
      event(4, 'approval', { questionId: 'a', decision: 'allow', by: 'policy', auto: 'sandbox' }),
      event(5, 'question', { questionId: 'b', requiresApproval: true, title: 'Empty trash', command: 'gio trash --empty',
        reason: 'Runs `gio`, which is not on the sandbox list', choices: ['Allow once', 'Allow gio trash here', 'Deny'], prompt: 'Runs `gio`' }),
      event(6, 'agent_event', { type: 'tool-completed', toolCallId: 'a', output: '.\n..' }),
    ]));
    if (url === '/api/tasks/task-1/messages' && init?.method === 'POST') return new Response(JSON.stringify({ ...chat().task, state: 'running' }));
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const timeline = await screen.findByTestId('task-timeline');
  expect(within(timeline).getByText('Ran ls -a · auto · sandbox')).toBeVisible();
  expect(within(timeline).getByText('Running gio trash --empty…')).toBeVisible();
  expect(within(timeline).getByText('Waiting for your answer below')).toBeVisible();
  const pending = screen.getByTestId('pending-approvals');
  expect(within(pending).getByText('Runs `gio`, which is not on the sandbox list')).toBeVisible();
  await userEvent.click(within(pending).getByRole('button', { name: 'Allow gio trash here' }));
  expect(fetchMock).toHaveBeenCalledWith('/api/tasks/task-1/messages', expect.objectContaining({ method: 'POST',
    body: JSON.stringify({ prompt: 'Allow gio trash here', kind: 'approval', questionId: 'b' }) }));
});

test('keeps an approval pending when the CLI reuses an auto-approved tool call id', async () => {
  history.pushState({}, '', '/quick/chat-1');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/quick-chats/chat-1') return new Response(JSON.stringify(chat({ pendingApprovals: 1, task: { ...chat().task, state: 'running' } })));
    if (url.startsWith('/api/tasks/task-1/events')) return new Response(JSON.stringify([
      event(1, 'agent_event', { type: 'tool-started', toolCallId: 'c', name: 'write_file', input: { path: '/x/board.md' } }),
      event(2, 'approval', { questionId: 'c', toolKind: 'read', decision: 'allow', by: 'policy', auto: 'rule' }),
      event(3, 'question', { questionId: 'c', requiresApproval: true, title: 'Edit file', toolKind: 'edit', paths: ['/x/board.md'],
        reason: 'Writes outside the sandbox', choices: ['Allow once', 'Deny'], prompt: 'Writes outside the sandbox' }),
    ]));
    return new Response('{}');
  }));
  render(<App />);
  const pending = await screen.findByTestId('pending-approvals');
  expect(within(pending).getAllByRole('region', { name: 'Approval needed' })).toHaveLength(1);
  expect(within(pending).getByText('Writes outside the sandbox')).toBeVisible();
});
