import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { useTaskStream } from '../useTaskStream';
import { TaskPanel } from './TaskPanel';

vi.mock('../useTaskStream', () => ({ useTaskStream: vi.fn() }));

const scrollIntoView = vi.fn();

afterEach(() => {
  vi.mocked(useTaskStream).mockReset();
  scrollIntoView.mockReset();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
});

test('opens initial task history at the top', () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  vi.mocked(useTaskStream).mockReturnValue({ taskId: 'task-1', initialHistoryLoaded: true, events: [{ id: 'event-1', sequence: 1, type: 'message', timestamp: '2026-08-10T12:00:00Z', message: 'Latest task history' }] });

  render(<TaskPanel task={{ id: 'task-1', status: 'completed', origin: 'jarvis-pwa', modelId: 'auto', createdAt: '2026-08-10T12:00:00Z' }} onTaskChange={vi.fn()} />);

  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
  expect(scrollIntoView).not.toHaveBeenCalledWith({ behavior: 'smooth', block: 'end' });
});

test('enter sends a follow-up and shift+enter inserts a newline when enterSends is set', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  vi.mocked(useTaskStream).mockReturnValue({ taskId: 'task-1', initialHistoryLoaded: true, events: [] });
  const task = { id: 'task-1', status: 'completed', origin: 'jarvis-pwa', modelId: 'auto', createdAt: '2026-08-10T12:00:00Z' } as const;
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ...task, status: 'running' })));
  vi.stubGlobal('fetch', fetchMock);

  render(<TaskPanel task={task} onTaskChange={vi.fn()} enterSends />);
  const box = screen.getByLabelText('Follow-up message');
  await userEvent.type(box, 'first{Shift>}{Enter}{/Shift}second');
  expect(box).toHaveValue('first\nsecond');
  expect(fetchMock).not.toHaveBeenCalled();

  await userEvent.type(box, '{Enter}');
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/tasks/task-1/messages',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ prompt: 'first\nsecond', kind: 'follow_up' }) })));
  vi.unstubAllGlobals();
});

test('enter inserts a newline by default', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  vi.mocked(useTaskStream).mockReturnValue({ taskId: 'task-1', initialHistoryLoaded: true, events: [] });
  render(<TaskPanel task={{ id: 'task-1', status: 'completed', origin: 'jarvis-pwa', modelId: 'auto', createdAt: '2026-08-10T12:00:00Z' }} onTaskChange={vi.fn()} />);
  const box = screen.getByLabelText('Follow-up message');
  await userEvent.type(box, 'a{Enter}b');
  expect(box).toHaveValue('a\nb');
});

test('allow all checkbox starts unchecked, toggles through the API, and is hidden when approvals are not Jarvis-gated', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  vi.mocked(useTaskStream).mockReturnValue({ taskId: 'task-1', initialHistoryLoaded: true, events: [] });
  const task = { id: 'task-1', status: 'running', origin: 'jarvis-pwa', modelId: 'auto', createdAt: '2026-08-10T12:00:00Z', allowAll: false } as const;
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ...task, allowAll: true })));
  vi.stubGlobal('fetch', fetchMock);
  const onTaskChange = vi.fn();

  const { rerender } = render(<TaskPanel task={task} onTaskChange={onTaskChange} />);
  const box = screen.getByRole('checkbox', { name: 'Allow all' });
  expect(box).not.toBeChecked();
  await userEvent.click(box);
  await waitFor(() => expect(box).toBeChecked());
  expect(fetchMock).toHaveBeenCalledWith('/api/tasks/task-1/allow-all', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: true }) }));
  expect(onTaskChange).toHaveBeenCalledWith(expect.objectContaining({ allowAll: true }));

  rerender(<TaskPanel task={{ ...task, allowAll: null }} onTaskChange={onTaskChange} />);
  expect(screen.queryByRole('checkbox', { name: 'Allow all' })).toBeNull();
  vi.unstubAllGlobals();
});
