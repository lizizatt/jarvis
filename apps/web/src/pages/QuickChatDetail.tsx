import { useState } from 'react';
import { ArrowLeft, GitCompare, MessageSquare, Trash2 } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { useLoad, useVisiblePolling } from '../hooks';
import { TaskPanel } from '../components/TaskPanel';
import { DiffPanel } from '../components/DiffPanel';
import { AmbientSigil } from '../components/Sigil';
import { confirmAndDeleteQuickChat } from '../components/QuickChats';
import type { TaskSummary } from '../types';

type Tab = 'chat' | 'files';

export function QuickChatDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const chat = useLoad(() => api.quickChat(id), [id]);
  const [tab, setTab] = useState<Tab>('chat');
  const [deleteError, setDeleteError] = useState('');
  useVisiblePolling(() => void chat.reload(false), 5_000);

  async function remove() {
    if (!chat.data) return;
    setDeleteError('');
    try { if (await confirmAndDeleteQuickChat(chat.data)) navigate('/'); }
    catch (reason) { setDeleteError(reason instanceof Error ? reason.message : 'Delete failed'); }
  }
  function updateTask(updated: TaskSummary) { if (chat.data) chat.setData({ ...chat.data, task: updated }); }

  if (chat.loading) return <main className="page"><div className="empty">Loading quick chat…</div></main>;
  if (chat.error || !chat.data) return <main className="page"><Link to="/" className="back-link"><ArrowLeft />Home</Link><div className="notice error">{chat.error || 'Quick chat not found'}</div></main>;
  const data = chat.data;
  return <main className="detail-page quick-detail" data-testid="quick-chat-detail">
    <AmbientSigil />
    <header className="detail-header quick-header">
      <Link to="/" className="icon-button" aria-label="Back to home"><ArrowLeft /></Link>
      <div><h1>{data.name}</h1><p>{data.path}</p></div>
      <button className="icon-button danger" aria-label="Delete quick chat" onClick={() => void remove()} data-testid="delete-quick-chat"><Trash2 /></button>
    </header>
    <nav className="tabs quick-tabs" aria-label="Quick chat views">{([['chat', MessageSquare, 'Chat'], ['files', GitCompare, 'Files']] as const).map(([value, Icon, label]) =>
      <button key={value} className={tab === value ? 'active' : ''} onClick={() => setTab(value)} data-testid={`tab-${value}`}><Icon size={18} />{label}</button>)}</nav>
    <div className="detail-content">
      {deleteError && <div className="notice error" role="alert">{deleteError}</div>}
      {tab === 'chat' && (data.task ? <TaskPanel task={data.task} onTaskChange={updateTask} pinApprovals enterSends /> : <div className="empty">This chat has no conversation.</div>)}
      {tab === 'files' && <DiffPanel repositoryId={id} />}
    </div>
  </main>;
}
