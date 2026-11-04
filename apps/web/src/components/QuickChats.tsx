import { useState } from 'react';
import { ArrowRight, Trash2 } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { elapsed } from '../hooks';
import { formatBytes } from '../metrics';
import { TaskStatusBadge } from './Status';
import type { QuickChat } from '../types';

const ACTIVE = ['queued', 'starting', 'running', 'stopping'];

export function sizeLabel(bytes: number): string {
  return bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : formatBytes(bytes);
}

export function isQuickChatActive(chat: QuickChat): boolean {
  return Boolean(chat.task && ACTIVE.includes(chat.task.status));
}

// Returns true when the chat was deleted.
export async function confirmAndDeleteQuickChat(chat: QuickChat): Promise<boolean> {
  const active = isQuickChatActive(chat);
  const message = [
    active ? 'The agent is still running. Deleting stops it, removes the conversation, and deletes the sandbox:' : 'Delete this quick chat and its sandbox?',
    `${chat.path} (${sizeLabel(chat.sizeBytes)})`,
    'Changes made outside the sandbox stay, for example an installed skill.',
  ].join('\n\n');
  if (!confirm(message)) return false;
  await api.deleteQuickChat(chat.id, active);
  return true;
}

export function QuickChatComposer({ onCreated }: { onCreated?: (chat: QuickChat) => void }) {
  const navigate = useNavigate();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const prompt = new FormData(form).get('prompt')?.toString().trim();
    if (!prompt) return;
    setSending(true);
    setError('');
    try {
      const chat = await api.createQuickChat(prompt);
      form.reset();
      onCreated?.(chat);
      navigate(`/quick/${chat.id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to start a quick chat');
    } finally { setSending(false); }
  }
  return <form className="quick-composer" onSubmit={submit} data-testid="quick-composer">
    <div className="quick-composer-row">
      <label htmlFor="quick-prompt" className="sr-only">Quick chat prompt</label>
      <input id="quick-prompt" name="prompt" autoComplete="off" placeholder="Ask Jarvis to do something…" disabled={sending} />
      <button className="button primary compact" type="submit" disabled={sending}><ArrowRight size={15} />{sending ? 'Starting…' : 'Go'}</button>
    </div>
    <p className="quick-hint">Runs in a fresh sandbox with your skills and wiki. Anything outside the sandbox asks you first.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
  </form>;
}

export function QuickChatRow({ chat, onDeleted }: { chat: QuickChat; onDeleted: (id: string) => void }) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const needsYou = chat.pendingApprovals > 0;
  async function remove() {
    setDeleting(true);
    setError('');
    try { if (await confirmAndDeleteQuickChat(chat)) onDeleted(chat.id); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Delete failed'); }
    finally { setDeleting(false); }
  }
  return <article className="repo-row quick-row" data-testid={`quick-chat-${chat.id}`}>
    <Link className="repo-main" to={`/quick/${chat.id}`}>
      <div className="repo-title"><h2>{chat.name}</h2></div>
      <div className="git-facts"><span>sandbox · {sizeLabel(chat.sizeBytes)}</span><span>{elapsed(chat.createdAt)} ago</span></div>
      {chat.task && (needsYou || isQuickChatActive(chat)) && <div className="activity">
        {needsYou ? <span className="status status-needs-you">Needs you</span> : <TaskStatusBadge status={chat.task.status} />}
        <strong>{chat.task.latestAction ?? 'Agent is working'}</strong>
        <time>{elapsed(chat.task.startedAt ?? chat.task.createdAt)}</time>
      </div>}
    </Link>
    <button className="button stop compact delete" aria-label={`Delete quick chat ${chat.name}`} disabled={deleting} onClick={() => void remove()}><Trash2 size={14} />{deleting ? 'Deleting…' : 'Delete'}</button>
    {error && <span className="pull-feedback error" role="status">{error}</span>}
  </article>;
}
