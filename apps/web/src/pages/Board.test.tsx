import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Board } from './Board';
import type { Board as BoardData } from '../types';

afterEach(() => { vi.unstubAllGlobals(); });

function board(overrides: Partial<BoardData> = {}): BoardData {
  return {
    title: 'Work board',
    repo: 'owner/name',
    jira: 'https://acme.atlassian.net',
    wiki: '/home/u/wiki',
    prsRefreshed: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    workUpdated: new Date(Date.now() - 4 * 86_400_000).toISOString(),
    stale: { prs: false, work: true },
    sections: [
      { title: 'Agent work', columns: [{ title: 'Queued', cards: [] }, { title: 'Waiting on Liz', cards: ['**Review #12** · next step: try it'] }] },
      { title: 'Pull requests', columns: [{ title: 'In review', cards: ['#1 First · `a-branch` · CI failing'] }] },
    ],
    path: '/home/u/.jarvis/board.md',
    tool: '/repo/tools/board.py',
    ...overrides,
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

test('renders columns, inline markdown, PR links, and staleness', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(board())));
  render(<MemoryRouter><Board /></MemoryRouter>);

  const waiting = await screen.findByRole('region', { name: 'Waiting on Liz' });
  expect(within(waiting).getByText('Review', { exact: false }).tagName).toBe('STRONG');
  expect(within(waiting).getByRole('link', { name: '#12' })).toHaveAttribute('href', 'https://github.com/owner/name/pull/12');
  expect(within(screen.getByRole('region', { name: 'Queued' })).getByText('none')).toBeVisible();
  const review = screen.getByRole('region', { name: 'In review' });
  expect(within(review).getByText('a-branch').tagName).toBe('CODE');
  expect(within(review).getByRole('listitem')).toHaveClass('ci-failing');
  expect(screen.getByText('PRs 2h ago')).not.toHaveClass('stale');
  expect(screen.getByText('Agent work 4d ago · stale')).toHaveClass('stale');
});

function routed() {
  return <MemoryRouter initialEntries={['/board']}><Routes>
    <Route path="/board" element={<Board />} />
    <Route path="/quick/:id" element={<p>chat page</p>} />
  </Routes></MemoryRouter>;
}

const created = json({ id: 'chat-9', name: 'x', path: '/p', createdAt: '', sizeBytes: 0, pendingApprovals: 0, task: null }, 201);
const sentPrompt = (fetch: ReturnType<typeof vi.fn>) =>
  JSON.parse(fetch.mock.calls.find(([url]) => String(url) === '/api/quick-chats')![1]!.body as string).prompt as string;

test('resync refreshes pull requests, then opens a quick chat that checks every card', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(json(board()))
    .mockResolvedValueOnce(json(board({ prsRefreshed: '2026-11-09T10:00:00-08:00' })))
    .mockResolvedValueOnce(created);
  vi.stubGlobal('fetch', fetch);
  render(routed());
  await screen.findByRole('region', { name: 'In review' });

  await userEvent.click(screen.getByRole('button', { name: 'Resync board' }));
  expect(await screen.findByText('chat page')).toBeVisible();
  expect(fetch.mock.calls[1]).toEqual(['/api/board/refresh', expect.objectContaining({ method: 'POST' })]);
  const prompt = sentPrompt(fetch);
  expect(prompt.split('\n')[0]).toContain('Resync my work board');
  expect(prompt).toContain('- Pull requests were just refreshed from GitHub (2026-11-09T10:00:00-08:00).');
  expect(prompt).toContain('read /home/u/wiki/index.md');
  expect(prompt).toContain('`python3 /repo/tools/board.py jira` lists my open issues');
  expect(prompt).toContain('gh pr view N -R owner/name');
  expect(prompt).toContain('Do not edit anything until I approve.');
});

test('resync still opens the chat when the GitHub refresh fails, and reports chat failures', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(json(board()))
    .mockResolvedValueOnce(json({ error: 'Board refresh failed: gh: not logged in' }, 502))
    .mockResolvedValueOnce(json({ error: 'Quick chats are unavailable' }, 503));
  vi.stubGlobal('fetch', fetch);
  render(routed());
  await screen.findByRole('region', { name: 'In review' });

  await userEvent.click(screen.getByRole('button', { name: 'Resync board' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Quick chats are unavailable');
  const prompt = sentPrompt(fetch);
  expect(prompt).toContain('Refreshing pull requests from GitHub failed (');
  expect(prompt).toContain('gh: not logged in');
  expect(prompt).toContain('so the PR block may be stale.');
  expect(screen.getByRole('button', { name: 'Resync board' })).toBeEnabled();
});

test('right-clicking a card starts a quick chat with the card as context', async () => {
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(String(input) === '/api/quick-chats' && init?.method === 'POST'
    ? json({ id: 'chat-9', name: 'x', path: '/p', createdAt: '', sizeBytes: 0, pendingApprovals: 0, task: null }, 201)
    : json(board())));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter initialEntries={['/board']}><Routes>
    <Route path="/board" element={<Board />} />
    <Route path="/quick/:id" element={<p>chat page</p>} />
  </Routes></MemoryRouter>);

  const card = within(await screen.findByRole('region', { name: 'Waiting on Liz' })).getByRole('listitem');
  fireEvent.contextMenu(card, { clientX: 50, clientY: 60 });
  const menu = screen.getByRole('dialog', { name: 'Quick chat about this card' });
  await userEvent.keyboard('{Escape}');
  expect(menu).not.toBeInTheDocument();

  fireEvent.contextMenu(card, { clientX: 50, clientY: 60 });
  await userEvent.type(screen.getByLabelText('Ask about or act on this card'), 'Move this to Done{Enter}');
  expect(await screen.findByText('chat page')).toBeVisible();
  const prompt = JSON.parse(fetch.mock.calls.find(([url]) => String(url) === '/api/quick-chats')![1]!.body as string).prompt as string;
  expect(prompt.split('\n')[0]).toBe('Move this to Done');
  expect(prompt).toContain('- Board file: /home/u/.jarvis/board.md');
  expect(prompt).toContain('- Location: Agent work › Waiting on Liz');
  expect(prompt).toContain('- Card: **Review #12** · next step: try it');
  expect(prompt).toContain('python3 /repo/tools/board.py touch');
});

test('only Waiting on Liz cards have a dismiss button, which deletes the card', async () => {
  const dismissed = board({ sections: [{ title: 'Agent work', columns: [{ title: 'Queued', cards: [] }, { title: 'Waiting on Liz', cards: [] }] }] });
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(init?.method === 'DELETE' ? json(dismissed) : json(board())));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><Board /></MemoryRouter>);

  const waiting = await screen.findByRole('region', { name: 'Waiting on Liz' });
  expect(within(screen.getByRole('region', { name: 'In review' })).queryByRole('button', { name: 'Dismiss card' })).toBeNull();
  await userEvent.click(within(waiting).getByRole('button', { name: 'Dismiss card' }));
  expect(await within(waiting).findByText('none')).toBeVisible();
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
  expect(call[0]).toBe('/api/board/cards');
  expect(JSON.parse(call[1]!.body as string)).toEqual({ section: 'Agent work', column: 'Waiting on Liz', card: '**Review #12** · next step: try it' });
});

test('renders a column subsection whose cards carry the subsection in chat and dismiss requests', async () => {
  const grouped = board({ sections: [{ title: 'Agent work', columns: [
    { title: 'Waiting on Liz', cards: [], groups: [{ title: 'Waiting for review', cards: ['**Ask Lila** · #7'] }] },
  ] }] });
  const fetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(json(grouped)));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><Board /></MemoryRouter>);

  const waiting = await screen.findByRole('region', { name: 'Waiting on Liz' });
  expect(within(waiting).getByRole('heading', { level: 3 })).toHaveTextContent('Waiting on Liz1');
  const review = within(waiting).getByRole('region', { name: 'Waiting for review' });
  await userEvent.click(within(review).getByRole('button', { name: 'Dismiss card' }));
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({ section: 'Agent work', column: 'Waiting on Liz', group: 'Waiting for review', card: '**Ask Lila** · #7' });
});

test('explains a missing board', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'No work board at /x/board.md' }, 404)));
  render(<MemoryRouter><Board /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('No work board at /x/board.md');
});
